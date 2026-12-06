"use server";

import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import type {
    AccountingStatus,
    SaveDismissalAccountingInput,
} from "@/lib/dismissal-accounting-constants";

export async function saveDismissalAccountingAndAdvance(input: SaveDismissalAccountingInput) {
    try {
        const user = await getCurrentUser();
        if (!user) {
            return { success: false, error: "Não autorizado." };
        }

        const missing: string[] = [];
        if (!input.motivo_desligamento?.trim()) missing.push("Motivo do desligamento");
        if (!input.tipo_aviso?.trim()) missing.push("Tipo de aviso");
        if (!input.ultimo_dia_trabalhado || !/^\d{4}-\d{2}-\d{2}$/.test(input.ultimo_dia_trabalhado)) {
            missing.push("Último dia trabalhado");
        }
        if (!input.data_limite_pagamento || !/^\d{4}-\d{2}-\d{2}$/.test(input.data_limite_pagamento)) {
            missing.push("Data limite de pagamento");
        }
        if (input.desconto_va === null || input.desconto_va === undefined || Number.isNaN(Number(input.desconto_va)) || Number(input.desconto_va) < 0) {
            missing.push("Desconto VA");
        }
        if (input.desconto_vt === null || input.desconto_vt === undefined || Number.isNaN(Number(input.desconto_vt)) || Number(input.desconto_vt) < 0) {
            missing.push("Desconto VT");
        }
        if (!input.sem_outros_eventos && !input.outros_eventos_contabilidade?.trim()) {
            missing.push("Outros eventos para contabilidade (ou marque 'Sem outros eventos')");
        }
        if (!input.chave_pix_colaborador?.trim()) {
            missing.push("Chave PIX / dados bancários do colaborador");
        }

        if (missing.length > 0) {
            return {
                success: false,
                error: `Preencha todos os campos obrigatórios antes de avançar: ${missing.join(", ")}.`
            };
        }

        const employee = await prisma.employee.findUnique({
            where: { id: input.employeeId },
            select: { id: true, name: true, extraFields: true }
        });

        if (!employee) {
            return { success: false, error: "Colaborador não encontrado." };
        }

        const nowIso = new Date().toISOString();
        const extraFields = (employee.extraFields as Record<string, any>) || {};
        const prevProc = extraFields.dismissalProcess || {};
        const prevAccounting = prevProc.accounting || {};
        const prevHistory = Array.isArray(prevAccounting.history) ? prevAccounting.history : [];

        const descontoVa = Math.round(Number(input.desconto_va) * 100) / 100;
        const descontoVt = Math.round(Number(input.desconto_vt) * 100) / 100;
        const outrosEventos = input.sem_outros_eventos
            ? "Sem outros eventos"
            : input.outros_eventos_contabilidade.trim();

        const updatedAccounting = {
            ...prevAccounting,
            motivo_desligamento: input.motivo_desligamento.trim(),
            tipo_aviso: input.tipo_aviso.trim(),
            ultimo_dia_trabalhado: input.ultimo_dia_trabalhado,
            data_limite_pagamento: input.data_limite_pagamento,
            desconto_va: descontoVa,
            desconto_vt: descontoVt,
            sem_outros_eventos: Boolean(input.sem_outros_eventos),
            outros_eventos_contabilidade: outrosEventos,
            chave_pix_colaborador: input.chave_pix_colaborador.trim(),
            accounting_status: "PENDENTE_ENVIO" as AccountingStatus,
            accounting_sent_at: prevAccounting.accounting_sent_at || null,
            trct_net_amount: prevAccounting.trct_net_amount ?? null,
            conta_azul_payable_id: prevAccounting.conta_azul_payable_id || null,
            updated_at: nowIso,
            updated_by: user.name || user.email || "RH",
            history: [
                ...prevHistory,
                {
                    status: "PENDENTE_ENVIO",
                    at: nowIso,
                    by: user.name || user.email || "RH",
                    notes: `Dados para Contabilidade conferidos e liberados para envio (VA: R$ ${descontoVa.toFixed(2)}, VT: R$ ${descontoVt.toFixed(2)}).`
                }
            ]
        };

        const updatedProc = {
            ...prevProc,
            lastWorkingDay: `${input.ultimo_dia_trabalhado}T12:00:00.000Z`,
            paymentDeadline: `${input.data_limite_pagamento}T12:00:00.000Z`,
            accounting: updatedAccounting
        };

        await prisma.employee.update({
            where: { id: employee.id },
            data: {
                extraFields: {
                    ...extraFields,
                    dismissalProcess: updatedProc
                }
            }
        });

        await prisma.log.create({
            data: {
                action: "DISMISSAL_ACCOUNTING_READY",
                details: `Card de demissão de ${employee.name} avançado para Contabilidade (PENDENTE_ENVIO). Motivo: ${updatedAccounting.motivo_desligamento} | Aviso: ${updatedAccounting.tipo_aviso} | Último dia: ${input.ultimo_dia_trabalhado} | Limite Pgto: ${input.data_limite_pagamento} | VA: R$ ${descontoVa.toFixed(2)} | VT: R$ ${descontoVt.toFixed(2)}`,
                employeeId: employee.id,
                userId: user.id
            }
        });

        // Sincroniza o card correspondente em /admin/aprovacoes (se houver solicitação de DESLIGAMENTO aprovada)
        const latestApproval = await prisma.approvalRequest.findFirst({
            where: {
                employeeId: employee.id,
                type: "DESLIGAMENTO",
                status: "APROVADO"
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, executionPayload: true }
        });

        if (latestApproval) {
            const payload = ((latestApproval.executionPayload as Record<string, any>) || {});
            await prisma.approvalRequest.update({
                where: { id: latestApproval.id },
                data: {
                    executionPayload: {
                        ...payload,
                        agentWorkflow: {
                            ...(payload.agentWorkflow || {}),
                            accounting_status: "PENDENTE_ENVIO",
                            accounting_sent_at: updatedAccounting.accounting_sent_at,
                            trct_net_amount: updatedAccounting.trct_net_amount,
                            conta_azul_payable_id: updatedAccounting.conta_azul_payable_id,
                            updated_at: nowIso,
                            updated_by: user.name || user.email || "RH",
                            history: updatedAccounting.history
                        }
                    }
                }
            });
        }

        revalidatePath("/admin/dismissal-monitor");
        revalidatePath("/admin/aprovacoes");
        return {
            success: true,
            accounting: updatedAccounting
        };
    } catch (err: any) {
        console.error("[saveDismissalAccountingAndAdvance] Error:", err);
        return { success: false, error: err?.message || "Erro ao salvar dados para contabilidade." };
    }
}
