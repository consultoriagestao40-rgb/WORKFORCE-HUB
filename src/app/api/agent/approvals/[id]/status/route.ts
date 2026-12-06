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
            return NextResponse.json({ error: "ID da aprovação é obrigatório." }, { status: 400 });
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

        const approval = await prisma.approvalRequest.findUnique({
            where: { id },
            select: {
                id: true,
                type: true,
                status: true,
                title: true,
                employeeId: true,
                employeeName: true,
                executionPayload: true,
            },
        });

        if (!approval) {
            return NextResponse.json({ error: "Aprovação não encontrada." }, { status: 404 });
        }

        const nowIso = new Date().toISOString();
        const payload = (approval.executionPayload as Record<string, any>) || {};
        const prevWf = payload.agentWorkflow || {};
        const prevHistory = Array.isArray(prevWf.history) ? prevWf.history : [];

        let accountingSentAt = prevWf.accounting_sent_at || null;
        if (body.accounting_sent_at !== undefined) {
            accountingSentAt = body.accounting_sent_at ? String(body.accounting_sent_at) : null;
        } else if (nextStatus === "ENVIADO_CONTABILIDADE" && !accountingSentAt) {
            accountingSentAt = nowIso;
        }

        let trctNetAmount: number | null =
            prevWf.trct_net_amount !== undefined && prevWf.trct_net_amount !== null
                ? Number(prevWf.trct_net_amount)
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
                : (prevWf.conta_azul_payable_id || null);

        const completedNow = isAccountingCompleted(nextStatus);
        const paidAt =
            body.paid_at !== undefined
                ? (body.paid_at ? String(body.paid_at) : null)
                : (completedNow ? (prevWf.paid_at || nowIso) : (prevWf.paid_at || null));

        const completedAt = completedNow ? (prevWf.completed_at || nowIso) : (prevWf.completed_at || null);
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

        const updatedWf = {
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
            history: [...prevHistory, historyEntry],
        };

        await prisma.approvalRequest.update({
            where: { id: approval.id },
            data: {
                executionPayload: {
                    ...payload,
                    agentWorkflow: updatedWf,
                },
            },
        });

        // Se for DESLIGAMENTO com employeeId, sincroniza também no Employee.extraFields.dismissalProcess.accounting
        if (approval.type === "DESLIGAMENTO" && approval.employeeId) {
            const emp = await prisma.employee.findUnique({
                where: { id: approval.employeeId },
                select: { id: true, extraFields: true },
            });
            if (emp) {
                const extraFields = (emp.extraFields as Record<string, any>) || {};
                const prevProc = extraFields.dismissalProcess || {};
                const prevAcc = prevProc.accounting || {};
                const prevAccHistory = Array.isArray(prevAcc.history) ? prevAcc.history : [];
                await prisma.employee.update({
                    where: { id: emp.id },
                    data: {
                        extraFields: {
                            ...extraFields,
                            dismissalProcess: {
                                ...prevProc,
                                accounting: {
                                    ...prevAcc,
                                    accounting_status: nextStatus,
                                    accounting_sent_at: accountingSentAt,
                                    trct_net_amount: trctNetAmount,
                                    conta_azul_payable_id: contaAzulPayableId,
                                    paid_at: paidAt,
                                    completed_at: completedAt,
                                    updated_at: nowIso,
                                    updated_by: "Agente IA RH/DP",
                                    history: [...prevAccHistory, historyEntry],
                                },
                            },
                        },
                    },
                });
            }
        }

        const logParts = [
            `[Agente IA] Aprovação "${approval.title}" atualizada para ${nextStatus}`,
            trctNetAmount !== null ? `Valor líquido: R$ ${trctNetAmount.toFixed(2)}` : null,
            contaAzulPayableId ? `Conta Azul ID: ${contaAzulPayableId}` : null,
            paidAt ? `Pago em: ${paidAt}` : null,
            notes ? `Obs: ${notes}` : null,
        ].filter(Boolean);

        await prisma.log.create({
            data: {
                action: completedNow ? "AGENT_APPROVAL_COMPLETED" : "AGENT_APPROVAL_STATUS_UPDATE",
                details: logParts.join(" | "),
                employeeId: approval.employeeId || null,
            },
        });

        return NextResponse.json({
            success: true,
            id: approval.id,
            type: approval.type,
            employee_name: approval.employeeName,
            accounting_status: updatedWf.accounting_status,
            accounting_sent_at: updatedWf.accounting_sent_at,
            trct_net_amount: updatedWf.trct_net_amount,
            conta_azul_payable_id: updatedWf.conta_azul_payable_id,
            paid_at: updatedWf.paid_at,
            completed_at: updatedWf.completed_at,
            moved_to_completed: completedNow,
            updated_at: updatedWf.updated_at,
        });
    } catch (error: any) {
        console.error("[POST /api/agent/approvals/[id]/status] Error:", error);
        return NextResponse.json({ error: "Erro ao atualizar status da aprovação." }, { status: 500 });
    }
}
