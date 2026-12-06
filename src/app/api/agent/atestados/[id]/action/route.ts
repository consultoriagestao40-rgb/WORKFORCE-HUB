import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { getBenefitsConfig } from "@/actions/benefits";
import { SecullumApiClient } from "@/lib/secullum";
import { getCidDescription, normalizeCidCode } from "@/lib/cid10";

export const dynamic = "force-dynamic";

const ALLOWED_ACTIONS = ["launch_secullum", "mark_already_launched", "reject"] as const;
type AtestadoAgentAction = (typeof ALLOWED_ACTIONS)[number];

async function createSecullumClient() {
    const config = await getBenefitsConfig();
    const token = config?.secullumApiToken?.trim();
    const bankId = (config?.secullumCompanyId || "85740").trim();
    let apiUrl = (config?.secullumApiUrl || "https://pontowebintegracaoexterna.secullum.com.br").trim();
    if (apiUrl.includes("pontoweb.secullum.com.br") && !apiUrl.includes("pontowebintegracaoexterna")) {
        apiUrl = "https://pontowebintegracaoexterna.secullum.com.br";
    }
    if (!token) {
        throw new Error("Credenciais do Secullum Ponto Web não configuradas no sistema.");
    }
    return new SecullumApiClient(token, bankId, apiUrl);
}

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { id } = await context.params;
        if (!id) {
            return NextResponse.json({ error: "ID do atestado é obrigatório." }, { status: 400 });
        }

        let body: any;
        try {
            body = await request.json();
        } catch {
            return NextResponse.json({ error: "Body JSON inválido." }, { status: 400 });
        }

        const rawAction = typeof body?.action === "string" ? body.action.trim() : "";
        if (!(ALLOWED_ACTIONS as readonly string[]).includes(rawAction)) {
            return NextResponse.json(
                { error: `action inválida. Valores aceitos: ${ALLOWED_ACTIONS.join(", ")}` },
                { status: 400 }
            );
        }

        const action = rawAction as AtestadoAgentAction;
        const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

        const atestado = await prisma.medicalCertificate.findUnique({
            where: { id },
            include: {
                employee: {
                    include: { company: true },
                },
            },
        });

        if (!atestado) {
            return NextResponse.json({ error: "Atestado não encontrado." }, { status: 404 });
        }

        // ── ACTION 1: REJECT ────────────────────────────────────────────────
        if (action === "reject") {
            const finalReason = reason || "Rejeitado via agent-api";
            await prisma.medicalCertificate.update({
                where: { id: atestado.id },
                data: {
                    status: "REJEITADO",
                    rejectionReason: finalReason,
                    validatedByName: "agent-api",
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_ATESTADO_REJECT",
                    details: `[actor: agent-api] Atestado ${atestado.id} (${atestado.employee?.name || atestado.employeeName || "Colaborador"}) rejeitado. Motivo: ${finalReason}`,
                    employeeId: atestado.employeeId || null,
                },
            });

            return NextResponse.json({
                success: true,
                id: atestado.id,
                action,
                actor: "agent-api",
                status: "REJEITADO",
                rejection_reason: finalReason,
            });
        }

        // ── ACTION 2: MARK ALREADY LAUNCHED ─────────────────────────────────
        if (action === "mark_already_launched") {
            const responseText =
                reason || "Atestado validado e marcado como já abonado no Secullum via agent-api.";
            const now = new Date();

            await prisma.medicalCertificate.update({
                where: { id: atestado.id },
                data: {
                    status: "LANCADO",
                    secullumStatus: "SUCESSO",
                    secullumResponse: responseText,
                    secullumLancadoEm: now,
                    validatedByName: "agent-api",
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_ATESTADO_MARK_LAUNCHED",
                    details: `[actor: agent-api] Atestado ${atestado.id} (${atestado.employee?.name || atestado.employeeName || "Colaborador"}) marcado como JÁ LANÇADO no Secullum. Obs: ${responseText}`,
                    employeeId: atestado.employeeId || null,
                },
            });

            return NextResponse.json({
                success: true,
                id: atestado.id,
                action,
                actor: "agent-api",
                status: "LANCADO",
                secullum_status: "SUCESSO",
                secullum_response: responseText,
                launched_at: now.toISOString(),
            });
        }

        // ── ACTION 3: LAUNCH SECULLUM ───────────────────────────────────────
        const targetEmployeeId = (typeof body?.employeeId === "string" && body.employeeId.trim())
            ? body.employeeId.trim()
            : atestado.employeeId;

        if (!targetEmployeeId) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Atestado sem colaborador vinculado. Informe employeeId ou vincule antes de lançar no Secullum.",
                },
                { status: 400 }
            );
        }

        const employee = await prisma.employee.findUnique({
            where: { id: targetEmployeeId },
            include: { company: true },
        });

        if (!employee || !employee.cpf) {
            return NextResponse.json(
                { success: false, error: "Colaborador não encontrado ou sem CPF cadastrado." },
                { status: 400 }
            );
        }

        const startDateStr =
            (typeof body?.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate))
                ? body.startDate
                : atestado.startDate
                ? atestado.startDate.toISOString().split("T")[0]
                : null;
        const endDateStr =
            (typeof body?.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.endDate))
                ? body.endDate
                : atestado.endDate
                ? atestado.endDate.toISOString().split("T")[0]
                : startDateStr;

        if (!startDateStr || !endDateStr) {
            return NextResponse.json(
                { success: false, error: "Datas de início e término do atestado são obrigatórias." },
                { status: 400 }
            );
        }

        const days = typeof body?.days === "number" && body.days > 0 ? body.days : (atestado.daysCount ?? 1);
        const rawCid = typeof body?.cid === "string" ? body.cid : atestado.cid;
        const resolvedCid = rawCid ? normalizeCidCode(rawCid) : null;
        const resolvedCidDesc = resolvedCid ? getCidDescription(resolvedCid) : atestado.cidDescription;
        const notes = reason || (typeof body?.notes === "string" ? body.notes.trim() : atestado.notes) || undefined;
        const justNome =
            typeof body?.justificativaNome === "string" && body.justificativaNome.trim().length > 0 && body.justificativaNome.trim().length <= 7
                ? body.justificativaNome.trim()
                : atestado.justificativa && atestado.justificativa.length <= 7
                ? atestado.justificativa
                : "AT. MED";

        const client = await createSecullumClient();
        const empExtra = employee.extraFields as Record<string, any> | null;
        const matricula = empExtra?.matricula?.toString() || empExtra?.codigo?.toString() || undefined;

        const secullumRes = await client.lancarAtestadoMedico({
            cpf: employee.cpf,
            employeeName: employee.name,
            numeroFolha: matricula,
            dataInicioStr: startDateStr,
            dataFimStr: endDateStr,
            dias: days,
            justificativaNome: justNome,
            cid: resolvedCid || undefined,
            observacoes: notes || (resolvedCidDesc ? `CID ${resolvedCid}: ${resolvedCidDesc}` : undefined),
        });

        if (secullumRes.resolvedCpf && secullumRes.resolvedCpf.replace(/\D/g, "") !== employee.cpf.replace(/\D/g, "")) {
            await prisma.employee.update({
                where: { id: employee.id },
                data: { cpf: secullumRes.resolvedCpf },
            }).catch(console.error);
        }

        if (!secullumRes.success) {
            const isAlreadyInSecullum =
                Boolean(secullumRes.message?.includes("existem marcações de ponto dentro do período selecionado")) ||
                Boolean(secullumRes.message?.includes("já constam marcações"));

            await prisma.medicalCertificate.update({
                where: { id: atestado.id },
                data: {
                    employeeId: employee.id,
                    employeeName: employee.name,
                    cpf: employee.cpf,
                    secullumStatus: isAlreadyInSecullum ? "AVISO" : "ERRO",
                    secullumResponse: secullumRes.message,
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_ATESTADO_LAUNCH_SECULLUM_FAIL",
                    details: `[actor: agent-api] Falha ao lançar atestado ${atestado.id} (${employee.name}, ${startDateStr} a ${endDateStr}) no Secullum: ${secullumRes.message}`,
                    employeeId: employee.id,
                },
            });

            return NextResponse.json(
                {
                    success: false,
                    id: atestado.id,
                    action,
                    actor: "agent-api",
                    status: atestado.status,
                    secullum_status: isAlreadyInSecullum ? "AVISO" : "ERRO",
                    is_already_in_secullum: isAlreadyInSecullum,
                    secullum_response: secullumRes.message,
                },
                { status: 422 }
            );
        }

        const now = new Date();
        await prisma.medicalCertificate.update({
            where: { id: atestado.id },
            data: {
                employeeId: employee.id,
                employeeName: employee.name,
                cpf: employee.cpf,
                startDate: new Date(startDateStr + "T12:00:00Z"),
                endDate: new Date(endDateStr + "T12:00:00Z"),
                daysCount: days,
                cid: resolvedCid,
                cidDescription: resolvedCidDesc,
                justificativa: justNome,
                notes: notes ?? atestado.notes,
                status: "LANCADO",
                validatedByName: "agent-api",
                secullumStatus: "SUCESSO",
                secullumResponse: secullumRes.message,
                secullumLancadoEm: now,
            },
        });

        await prisma.log.create({
            data: {
                action: "AGENT_ATESTADO_LAUNCH_SECULLUM",
                details: `[actor: agent-api] Atestado ${atestado.id} (${employee.name}, ${startDateStr} a ${endDateStr}, ${days}d, ${justNome}) lançado com sucesso no Secullum. Retorno: ${secullumRes.message}`,
                employeeId: employee.id,
            },
        });

        return NextResponse.json({
            success: true,
            id: atestado.id,
            action,
            actor: "agent-api",
            status: "LANCADO",
            secullum_status: "SUCESSO",
            secullum_response: secullumRes.message,
            launched_at: now.toISOString(),
        });
    } catch (error: any) {
        console.error("[POST /api/agent/atestados/[id]/action] Error:", error);
        return NextResponse.json(
            { error: "Erro ao processar ação no atestado." },
            { status: 500 }
        );
    }
}
