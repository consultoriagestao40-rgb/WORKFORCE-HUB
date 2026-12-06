import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { ACCOUNTING_STATUSES } from "@/lib/dismissal-accounting-constants";

export const dynamic = "force-dynamic";

function toIsoDate(d: any): string | null {
    if (!d) return null;
    if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return null;
    return dt.toISOString().slice(0, 10);
}

function inferMotivo(proc: any, situationName?: string | null): string | null {
    if (proc?.accounting?.motivo_desligamento) return proc.accounting.motivo_desligamento;
    const sub = proc?.dismissalSubType || "";
    if (sub === "DISPENSA_COM_AVISO" || sub === "DISPENSA_SEM_AVISO") return "Dispensa sem justa causa";
    if (sub === "PEDIDO_COM_AVISO" || sub === "PEDIDO_SEM_AVISO") return "Pedido de demissão";
    if (sub === "TERMINO_EXP_PRAZO_EMPRESA" || sub === "TERMINO_EXP_PRAZO_COLABORADOR") return "Término de experiência";
    if (sub === "TERMINO_EXP_ANTECIPADO_EMPRESA" || sub === "TERMINO_EXP_ANTECIPADO_COLABORADOR") return "Antecipação de experiência";
    if (sub === "ABANDONO" || situationName === "Processo de abandono") return "Justa causa";
    return proc?.type || null;
}

function inferTipoAviso(proc: any): string | null {
    if (proc?.accounting?.tipo_aviso) return proc.accounting.tipo_aviso;
    const sub = proc?.dismissalSubType || "";
    if (sub === "DISPENSA_SEM_AVISO") return "Indenizado";
    if (sub === "DISPENSA_COM_AVISO" || sub === "PEDIDO_COM_AVISO") return "Trabalhado";
    if (sub === "PEDIDO_SEM_AVISO") return "Descontado/Não cumprido";
    if (sub.startsWith("TERMINO_EXP") || sub === "ABANDONO") return "Não se aplica";
    return null;
}

export async function GET(request: NextRequest) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const accountingStatusParam = searchParams.get("accountingStatus")?.trim().toUpperCase() || "";

        if (
            accountingStatusParam &&
            !(ACCOUNTING_STATUSES as readonly string[]).includes(accountingStatusParam)
        ) {
            return NextResponse.json(
                {
                    error: `accountingStatus inválido. Valores aceitos: ${ACCOUNTING_STATUSES.join(", ")}`,
                },
                { status: 400 }
            );
        }

        const situationFilter = accountingStatusParam
            ? ["Aviso Prévio", "Processo de Rescisão", "Processo de abandono", "Desligado"]
            : ["Aviso Prévio", "Processo de Rescisão", "Processo de abandono"];

        const employees = await prisma.employee.findMany({
            where: {
                situation: {
                    name: {
                        in: situationFilter,
                    },
                },
                ...(accountingStatusParam ? {} : { status: "Ativo" }),
            },
            select: {
                id: true,
                name: true,
                cpf: true,
                admissionDate: true,
                updatedAt: true,
                extraFields: true,
                company: { select: { name: true } },
                role: { select: { name: true } },
                situation: { select: { name: true } },
                assignments: {
                    orderBy: { startDate: "desc" },
                    take: 1,
                    include: {
                        posto: {
                            select: {
                                role: { select: { name: true } },
                                client: { select: { name: true } },
                            },
                        },
                    },
                },
            },
            orderBy: { updatedAt: "desc" },
        });

        const mapped = employees
            .map((emp) => {
                const extra = (emp.extraFields as Record<string, any>) || {};
                const proc = extra.dismissalProcess || {};
                const acc = proc.accounting || {};

                // Se for "Desligado", só entra na listagem se tiver tracking de contabilidade preenchido
                if (emp.situation?.name === "Desligado" && !acc.accounting_status) {
                    return null;
                }

                const lastAssignment = emp.assignments?.[0];
                const siteName = lastAssignment?.posto?.client?.name || null;
                const postRole = lastAssignment?.posto?.role?.name || emp.role?.name || null;

                return {
                    id: emp.id,
                    employee_name: emp.name,
                    cpf: emp.cpf,
                    company: emp.company?.name || null,
                    site_name: siteName,
                    post_role: postRole,
                    admission_date: toIsoDate(emp.admissionDate),
                    motivo_desligamento: inferMotivo(proc, emp.situation?.name),
                    tipo_aviso: inferTipoAviso(proc),
                    ultimo_dia_trabalhado: acc.ultimo_dia_trabalhado || toIsoDate(proc.lastWorkingDay || proc.endDate),
                    data_limite_pagamento: acc.data_limite_pagamento || toIsoDate(proc.paymentDeadline),
                    desconto_va: acc.desconto_va !== undefined && acc.desconto_va !== null ? Number(acc.desconto_va) : null,
                    desconto_vt: acc.desconto_vt !== undefined && acc.desconto_vt !== null ? Number(acc.desconto_vt) : null,
                    outros_eventos_contabilidade: acc.outros_eventos_contabilidade ?? null,
                    chave_pix_colaborador: acc.chave_pix_colaborador ?? null,
                    accounting_status: acc.accounting_status || null,
                    accounting_sent_at: acc.accounting_sent_at || null,
                    trct_net_amount:
                        acc.trct_net_amount !== undefined && acc.trct_net_amount !== null
                            ? Number(acc.trct_net_amount)
                            : null,
                    conta_azul_payable_id: acc.conta_azul_payable_id || null,
                    updated_at: acc.updated_at || emp.updatedAt.toISOString(),
                };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .filter((item) => {
                if (!accountingStatusParam) return true;
                return item.accounting_status === accountingStatusParam;
            });

        return NextResponse.json({
            count: mapped.length,
            filter: accountingStatusParam || "OPEN",
            dismissals: mapped,
        });
    } catch (error: any) {
        console.error("[GET /api/agent/dismissals] Error:", error);
        return NextResponse.json(
            { error: "Erro ao consultar demissões." },
            { status: 500 }
        );
    }
}
