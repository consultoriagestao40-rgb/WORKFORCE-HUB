import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { isAccountingCompleted } from "@/lib/dismissal-accounting-constants";
import { ApprovalStatus, ApprovalType } from "@prisma/client";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const tabParam = (searchParams.get("tab") || "APROVADO").trim().toUpperCase();
        const typeParam = searchParams.get("type")?.trim().toUpperCase() || "";
        const accountingStatusParam = searchParams.get("accountingStatus")?.trim().toUpperCase() || "";

        if (!["APROVADO", "CONCLUIDO", "ALL"].includes(tabParam)) {
            return NextResponse.json(
                { error: "Parâmetro tab inválido. Valores aceitos: APROVADO, CONCLUIDO, ALL." },
                { status: 400 }
            );
        }

        const where: any = {
            status: ApprovalStatus.APROVADO,
        };

        if (typeParam && Object.values(ApprovalType).includes(typeParam as ApprovalType)) {
            where.type = typeParam as ApprovalType;
        }

        const rows = await prisma.approvalRequest.findMany({
            where,
            orderBy: { createdAt: "desc" },
            include: {
                employee: {
                    select: {
                        id: true,
                        name: true,
                        cpf: true,
                        admissionDate: true,
                        extraFields: true,
                        company: { select: { name: true } },
                        role: { select: { name: true } },
                    },
                },
                client: { select: { name: true } },
            },
        });

        const accountingAgentTypes = new Set<string>([ApprovalType.DESLIGAMENTO, ApprovalType.FERIAS]);

        const mapped = rows
            .map((req) => {
                const payload = (req.executionPayload as Record<string, any>) || {};
                const wf = payload.agentWorkflow || {};
                const empExtra = (req.employee?.extraFields as Record<string, any>) || {};
                const dismissalAcc = empExtra.dismissalProcess?.accounting || {};

                const accountingStatus =
                    wf.accounting_status ||
                    (req.type === "DESLIGAMENTO" ? dismissalAcc.accounting_status || null : null);

                const paidAt = wf.paid_at || dismissalAcc.paid_at || null;
                const completedAt = wf.completed_at || dismissalAcc.completed_at || null;
                const isInternalDone = !accountingAgentTypes.has(req.type) && Boolean(payload.rhConclusion);
                const isCompleted =
                    isAccountingCompleted(accountingStatus) || Boolean(paidAt) || Boolean(completedAt) || isInternalDone;

                return {
                    id: req.id,
                    employee_id: req.employeeId,
                    type: req.type,
                    title: req.title,
                    employee_name: req.employeeName || req.employee?.name || null,
                    cpf: req.employee?.cpf || null,
                    company: req.employee?.company?.name || null,
                    site_name: req.clientName || req.client?.name || null,
                    post_role: req.employee?.role?.name || null,
                    requester_name: req.requesterName,
                    approved_at: req.n2ApprovedAt?.toISOString() || req.appliedAt?.toISOString() || req.createdAt.toISOString(),
                    rh_concluded: Boolean(payload.rhConclusion),
                    rh_note: payload.rhConclusion?.note || null,
                    accounting_status: accountingStatus,
                    accounting_sent_at: wf.accounting_sent_at || dismissalAcc.accounting_sent_at || null,
                    trct_net_amount:
                        wf.trct_net_amount !== undefined && wf.trct_net_amount !== null
                            ? Number(wf.trct_net_amount)
                            : dismissalAcc.trct_net_amount !== undefined && dismissalAcc.trct_net_amount !== null
                            ? Number(dismissalAcc.trct_net_amount)
                            : null,
                    conta_azul_payable_id: wf.conta_azul_payable_id || dismissalAcc.conta_azul_payable_id || null,
                    paid_at: paidAt,
                    completed_at: completedAt,
                    is_completed: isCompleted,
                    dismissal_accounting: req.type === "DESLIGAMENTO" ? dismissalAcc : null,
                    updated_at: wf.updated_at || req.updatedAt.toISOString(),
                };
            })
            .filter((item) => {
                // Na aba APROVADO entram somente processos monitorados pelo Agente (Férias e Rescisão/Desligamento)
                if (tabParam === "APROVADO" && (item.is_completed || !accountingAgentTypes.has(item.type))) return false;
                if (tabParam === "CONCLUIDO" && !item.is_completed) return false;
                if (accountingStatusParam && item.accounting_status !== accountingStatusParam) return false;
                return true;
            });

        return NextResponse.json({
            count: mapped.length,
            tab: tabParam,
            approvals: mapped,
        });
    } catch (error: any) {
        console.error("[GET /api/agent/approvals] Error:", error);
        return NextResponse.json({ error: "Erro ao consultar aprovações." }, { status: 500 });
    }
}
