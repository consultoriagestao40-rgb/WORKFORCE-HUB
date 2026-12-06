export const MOTIVOS_DESLIGAMENTO = [
    "Dispensa sem justa causa",
    "Pedido de demissão",
    "Término de experiência",
    "Antecipação de experiência",
    "Acordo",
    "Justa causa",
] as const;

export const TIPOS_AVISO = [
    "Indenizado",
    "Trabalhado",
    "Descontado/Não cumprido",
    "Não se aplica",
] as const;

export const ACCOUNTING_STATUSES = [
    "PENDENTE_ENVIO",
    "ENVIADO_CONTABILIDADE",
    "TRCT_RECEBIDO",
    "LANCADO_CONTA_AZUL",
    "ENVIADO_APP_PAGAMENTO",
    "PAGO",
    "CONCLUIDO",
] as const;

export const AGENT_UPDATABLE_ACCOUNTING_STATUSES = [
    "ENVIADO_CONTABILIDADE",
    "TRCT_RECEBIDO",
    "LANCADO_CONTA_AZUL",
    "ENVIADO_APP_PAGAMENTO",
    "PAGO",
    "CONCLUIDO",
] as const;

export const COMPLETED_ACCOUNTING_STATUSES = ["PAGO", "CONCLUIDO"] as const;

export function isAccountingCompleted(status?: string | null): boolean {
    if (!status) return false;
    return (COMPLETED_ACCOUNTING_STATUSES as readonly string[]).includes(status.toUpperCase());
}

export type AccountingStatus = (typeof ACCOUNTING_STATUSES)[number];
export type AgentUpdatableAccountingStatus = (typeof AGENT_UPDATABLE_ACCOUNTING_STATUSES)[number];

export interface SaveDismissalAccountingInput {
    employeeId: string;
    motivo_desligamento: string;
    tipo_aviso: string;
    ultimo_dia_trabalhado: string; // YYYY-MM-DD
    data_limite_pagamento: string; // YYYY-MM-DD
    desconto_va: number;
    desconto_vt: number;
    sem_outros_eventos: boolean;
    outros_eventos_contabilidade: string;
    chave_pix_colaborador: string;
}

export const ACCOUNTING_STATUS_META: Record<
    string,
    { label: string; bg: string; text: string; border: string }
> = {
    PENDENTE_ENVIO: {
        label: "Pendente Envio Contab.",
        bg: "bg-amber-50",
        text: "text-amber-800",
        border: "border-amber-300",
    },
    ENVIADO_CONTABILIDADE: {
        label: "Enviado Contabilidade",
        bg: "bg-blue-50",
        text: "text-blue-800",
        border: "border-blue-300",
    },
    TRCT_RECEBIDO: {
        label: "TRCT Recebido",
        bg: "bg-indigo-50",
        text: "text-indigo-800",
        border: "border-indigo-300",
    },
    LANCADO_CONTA_AZUL: {
        label: "Lançado Conta Azul",
        bg: "bg-cyan-50",
        text: "text-cyan-800",
        border: "border-cyan-300",
    },
    ENVIADO_APP_PAGAMENTO: {
        label: "Enviado App Pgto",
        bg: "bg-purple-50",
        text: "text-purple-800",
        border: "border-purple-300",
    },
    PAGO: {
        label: "Pago / Concluído",
        bg: "bg-emerald-50",
        text: "text-emerald-800",
        border: "border-emerald-300",
    },
    CONCLUIDO: {
        label: "Concluído",
        bg: "bg-emerald-50",
        text: "text-emerald-800",
        border: "border-emerald-300",
    },
};
