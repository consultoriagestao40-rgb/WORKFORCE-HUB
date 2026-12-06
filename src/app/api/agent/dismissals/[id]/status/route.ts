import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import {
    AGENT_UPDATABLE_ACCOUNTING_STATUSES,
    isAccountingCompleted,
    type AgentUpdatableAccountingStatus,
} from "@/lib/dismissal-accounting-constants";

export const dynamic = "force-dynamic";

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { id } = await context.params;
        if (!id) {
            return NextResponse.json({ error: "ID da demissão é obrigatório." }, { status: 400 });
        }

        let body: any;
        try {
            body = await request.json();
        } catch {
            return NextResponse.json({ error: "Body JSON inválido." }, { status: 400 });
        }

        const rawStatus = typeof body?.accounting_status === "string"
            ? body.accounting_status.trim().toUpperCase()
            : "";

        if (!(AGENT_UPDATABLE_ACCOUNTING_STATUSES as readonly string[]).includes(rawStatus)) {
            return NextResponse.json(
                {
                    error: `accounting_status inválido. Valores aceitos: ${AGENT_UPDATABLE_ACCOUNTING_STATUSES.join(", ")}`,
                },
                { status: 400 }
            );
        }

        const nextStatus = rawStatus as AgentUpdatableAccountingStatus;

        const employee = await prisma.employee.findUnique({
            where: { id },
            select: {
                id: true,
                name: true,
                cpf: true,
                extraFields: true,
            },
        });

        if (!employee) {
            return NextResponse.json({ error: "Card de demissão não encontrado." }, { status: 404 });
        }

        const nowIso = new Date().toISOString();
        const extraFields = (employee.extraFields as Record<string, any>) || {};
        const prevProc = extraFields.dismissalProcess || {};
        const prevAcc = prevProc.accounting || {};
        const prevHistory = Array.isArray(prevAcc.history) ? prevAcc.history : [];

        // Metadados opcionais
        let accountingSentAt = prevAcc.accounting_sent_at || null;
        if (body.accounting_sent_at !== undefined) {
            accountingSentAt = body.accounting_sent_at ? String(body.accounting_sent_at) : null;
        } else if (nextStatus === "ENVIADO_CONTABILIDADE" && !accountingSentAt) {
            accountingSentAt = nowIso;
        }

        let trctNetAmount: number | null =
            prevAcc.trct_net_amount !== undefined && prevAcc.trct_net_amount !== null
                ? Number(prevAcc.trct_net_amount)
                : null;
        if (body.trct_net_amount !== undefined && body.trct_net_amount !== null && body.trct_net_amount !== "") {
            const parsed = Number(body.trct_net_amount);
            if (Number.isNaN(parsed)) {
                return NextResponse.json({ error: "trct_net_amount deve ser numérico." }, { status: 400 });
            }
            trctNetAmount = Math.round(parsed * 100) / 100;
        }

        const contaAzulPayableId =
            body.conta_azul_payable_id !== undefined
                ? (body.conta_azul_payable_id ? String(body.conta_azul_payable_id).trim() : null)
                : (prevAcc.conta_azul_payable_id || null);

        const completedNow = isAccountingCompleted(nextStatus);
        const paidAt =
            body.paid_at !== undefined
                ? (body.paid_at ? String(body.paid_at) : null)
                : (completedNow ? (prevAcc.paid_at || nowIso) : (prevAcc.paid_at || null));
        const completedAt = completedNow ? (prevAcc.completed_at || nowIso) : (prevAcc.completed_at || null);

        const notes = typeof body.notes === "string" && body.notes.trim() ? body.notes.trim() : null;

        const historyEntry = {
            status: nextStatus,
            at: nowIso,
            by: "Agente IA RH/DP",
            ...(notes ? { notes } : {}),
            ...(trctNetAmount !== null && body.trct_net_amount !== undefined ? { trct_net_amount: trctNetAmount } : {}),
            ...(contaAzulPayableId && body.conta_azul_payable_id !== undefined ? { conta_azul_payable_id: contaAzulPayableId } : {}),
            ...(paidAt && completedNow ? { paid_at: paidAt } : {}),
        };

        const updatedAccounting = {
            ...prevAcc,
            accounting_status: nextStatus,
            accounting_sent_at: accountingSentAt,
            trct_net_amount: trctNetAmount,
            conta_azul_payable_id: contaAzulPayableId,
            paid_at: paidAt,
            completed_at: completedAt,
            updated_at: nowIso,
            updated_by: "Agente IA RH/DP",
            history: [...prevHistory, historyEntry],
        };

        await prisma.employee.update({
            where: { id: employee.id },
            data: {
                extraFields: {
                    ...extraFields,
                    dismissalProcess: {
                        ...prevProc,
                        accounting: updatedAccounting,
                    },
                },
            },
        });

        // Sincroniza o card correspondente no Menu de Aprovações (/admin/aprovacoes)
        const latestApproval = await prisma.approvalRequest.findFirst({
            where: {
                employeeId: employee.id,
                type: "DESLIGAMENTO",
                status: "APROVADO",
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, executionPayload: true },
        });

        if (latestApproval) {
            const payload = (latestApproval.executionPayload as Record<string, any>) || {};
            const prevWf = payload.agentWorkflow || {};
            const prevWfHistory = Array.isArray(prevWf.history) ? prevWf.history : [];
            await prisma.approvalRequest.update({
                where: { id: latestApproval.id },
                data: {
                    executionPayload: {
                        ...payload,
                        agentWorkflow: {
                            ...prevWf,
                            accounting_status: nextStatus,
                            accounting_sent_at: accountingSentAt,
                            trct_net_amount: trctNetAmount,
                            conta_azul_payable_id: contaAzulPayableId,
                            paid_at: paidAt,
                            completed_at: completedAt,
                            completed_by: completedNow ? "Agente IA RH/DP" : (prevWf.completed_by || null),
                            notes: notes ?? prevWf.notes ?? null,
                            updated_at: nowIso,
                            updated_by: "Agente IA RH/DP",
                            history: [...prevWfHistory, historyEntry],
                        },
                    },
                },
            });
        }

        const logParts = [
            `[Agente IA] Status contabilidade de ${employee.name} atualizado para ${nextStatus}`,
            trctNetAmount !== null ? `TRCT líquido: R$ ${trctNetAmount.toFixed(2)}` : null,
            contaAzulPayableId ? `Conta Azul ID: ${contaAzulPayableId}` : null,
            paidAt && completedNow ? `Pago em: ${paidAt}` : null,
            notes ? `Obs: ${notes}` : null,
        ].filter(Boolean);

        await prisma.log.create({
            data: {
                action: "AGENT_DISMISSAL_STATUS_UPDATE",
                details: logParts.join(" | "),
                employeeId: employee.id,
            },
        });

        return NextResponse.json({
            success: true,
            id: employee.id,
            employee_name: employee.name,
            cpf: employee.cpf,
            accounting_status: updatedAccounting.accounting_status,
            accounting_sent_at: updatedAccounting.accounting_sent_at,
            trct_net_amount: updatedAccounting.trct_net_amount,
            conta_azul_payable_id: updatedAccounting.conta_azul_payable_id,
            paid_at: updatedAccounting.paid_at,
            completed_at: updatedAccounting.completed_at,
            moved_to_completed: completedNow,
            updated_at: updatedAccounting.updated_at,
            history_count: updatedAccounting.history.length,
        });
    } catch (error: any) {
        console.error("[POST /api/agent/dismissals/[id]/status] Error:", error);
        return NextResponse.json(
            { error: "Erro ao atualizar status da demissão." },
            { status: 500 }
        );
    }
}
