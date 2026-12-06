import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { getBenefitsConfig } from "@/actions/benefits";
import { SecullumApiClient } from "@/lib/secullum";
import { spDateParts } from "@/lib/punch-time";

export const dynamic = "force-dynamic";

const ALLOWED_ACTIONS = ["approve_secullum", "discard"] as const;
type PunchAdjustmentAgentAction = (typeof ALLOWED_ACTIONS)[number];

const COLS = ["Entrada1", "Saida1", "Entrada2", "Saida2", "Entrada3", "Saida3"] as const;
type SecullumCol = (typeof COLS)[number];

function normalizeTime(raw: string): string | null {
    const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function toMinutes(hhmm: string): number {
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
}

function createSortKeyFn(allTimes: string[]): (hhmm: string) => number {
    const mins = allTimes.map(toMinutes);
    const hasEvening = mins.some((m) => m >= 18 * 60);
    const hasEarlyMorning = mins.some((m) => m < 10 * 60);
    const hasMidday = mins.some((m) => m >= 10 * 60 && m < 17 * 60);
    const isNightShift = hasEvening && hasEarlyMorning && !hasMidday;

    return (hhmm: string) => {
        const m = toMinutes(hhmm);
        return isNightShift && m < 10 * 60 ? m + 1440 : m;
    };
}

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
            return NextResponse.json({ error: "ID do ajuste de ponto é obrigatório." }, { status: 400 });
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

        const action = rawAction as PunchAdjustmentAgentAction;
        const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

        const adj = await prisma.attendancePunchAdjustment.findUnique({
            where: { id },
            include: { employee: true, client: true },
        });

        if (!adj) {
            return NextResponse.json({ error: "Ajuste de ponto não encontrado." }, { status: 404 });
        }

        // ── ACTION 1: DISCARD ───────────────────────────────────────────────
        if (action === "discard") {
            const finalReason = reason || "Descartado via agent-api";
            const nextStatus = finalReason === "OFFLINE_FOUND" ? "DISCARDED_OFFLINE_FOUND" : "REJECTED";

            await prisma.attendancePunchAdjustment.update({
                where: { id: adj.id },
                data: {
                    status: nextStatus,
                    resolvedAt: new Date(),
                    notes: finalReason,
                    updatedAt: new Date(),
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_PUNCH_ADJUSTMENT_DISCARD",
                    details: `[actor: agent-api] Ajuste ${adj.code} (${adj.employee.name}) descartado (${nextStatus}). Motivo: ${finalReason}`,
                    employeeId: adj.employeeId,
                },
            });

            return NextResponse.json({
                success: true,
                id: adj.id,
                code: adj.code,
                action,
                actor: "agent-api",
                status: nextStatus,
                reason: finalReason,
            });
        }

        // ── ACTION 2: APPROVE_SECULLUM ──────────────────────────────────────
        if (!adj.employee.cpf) {
            return NextResponse.json(
                { success: false, error: "Colaborador não possui CPF cadastrado." },
                { status: 400 }
            );
        }

        const client = await createSecullumClient();
        const { dateStr } = spDateParts(adj.date);
        const obs = reason
            ? `${reason} | agent-api`.slice(0, 200)
            : `Ajuste via Hub (${adj.code}) | agent-api`.slice(0, 200);

        // Validar/extrair punches enviados no body
        const rawPunchesInput: string[] = Array.isArray(body?.punches)
            ? body.punches.map((p: any) => String(p || "").trim()).filter(Boolean)
            : [];

        const normalizedInputPunches: string[] = [];
        for (const p of rawPunchesInput) {
            const norm = normalizeTime(p);
            if (!norm) {
                return NextResponse.json(
                    { error: `Horário inválido em punches: "${p}". Use formato HH:MM.` },
                    { status: 400 }
                );
            }
            normalizedInputPunches.push(norm);
        }

        // Caso seja ABONO ou FALTA sem punches explícitos
        const reasonUpper = (reason || adj.secullumReasonId || "").toUpperCase();
        const isAbono = normalizedInputPunches.length === 0 && reasonUpper.includes("ABONO");
        const isFalta = normalizedInputPunches.length === 0 && reasonUpper === "FALTA";

        if (isAbono || isFalta) {
            const cols = await client.getBatidasColunasDoDia(adj.employee.cpf, dateStr);
            const registro = await client.getRegistroDoDia(adj.employee.cpf, dateStr).catch(() => null);
            const hasG1 = !!(cols.Entrada1 || cols.Saida1);
            const hasG2 = !!(cols.Entrada2 || cols.Saida2);
            const hasG3 = !!(cols.Entrada3 || cols.Saida3);

            const allowedGroups: number[] = [];
            if (!hasG1) allowedGroups.push(1);
            if (!hasG2) allowedGroups.push(2);
            if (!hasG3 && (registro?.MemoriaEntrada3 || registro?.MemoriaSaida3)) allowedGroups.push(3);

            if (allowedGroups.length === 0) {
                const failMsg = `Não é possível lançar ${isFalta ? "FALTA" : "ABONO"}: todas as jornadas já possuem batidas no Secullum.`;
                await prisma.attendancePunchAdjustment.update({
                    where: { id: adj.id },
                    data: { secullumStatus: "ERRO", secullumResponseLog: failMsg },
                });
                return NextResponse.json(
                    { success: false, id: adj.id, actor: "agent-api", error: failMsg },
                    { status: 422 }
                );
            }

            const justRes = await client.lancarJustificativaPonto({
                cpf: adj.employee.cpf,
                data: dateStr,
                justificativa: isFalta ? "FALTA" : (adj.secullumReasonId || "ABONO").slice(0, 7),
                observacoes: obs,
                abonar: !isFalta,
                grupos: allowedGroups,
            });

            if (!justRes.success) {
                await prisma.attendancePunchAdjustment.update({
                    where: { id: adj.id },
                    data: { secullumStatus: "ERRO", secullumResponseLog: justRes.message },
                });
                return NextResponse.json(
                    {
                        success: false,
                        id: adj.id,
                        actor: "agent-api",
                        secullum_status: "ERRO",
                        secullum_response: justRes.message,
                    },
                    { status: 422 }
                );
            }

            await prisma.attendancePunchAdjustment.update({
                where: { id: adj.id },
                data: {
                    status: "APPROVED_SYNCED",
                    resolvedAt: new Date(),
                    secullumStatus: "SUCESSO",
                    secullumResponseLog: JSON.stringify({ actor: "agent-api", message: justRes.message }),
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_PUNCH_ADJUSTMENT_APPROVE",
                    details: `[actor: agent-api] Ajuste ${adj.code} (${adj.employee.name}, ${dateStr}) lançado como ${isFalta ? "FALTA" : "ABONO"} no Secullum (grupos ${allowedGroups.join(",")}).`,
                    employeeId: adj.employeeId,
                },
            });

            return NextResponse.json({
                success: true,
                id: adj.id,
                code: adj.code,
                action,
                actor: "agent-api",
                status: "APPROVED_SYNCED",
                secullum_status: "SUCESSO",
                secullum_response: justRes.message,
            });
        }

        // Caso padrão: gravação de batidas com reordenação cronológica (existentes + novas)
        let requestedPunches = [...normalizedInputPunches];
        if (requestedPunches.length === 0) {
            const fallbackText = adj.requestedTime || adj.expectedTime || "";
            const extracted = fallbackText.match(/\b\d{1,2}:\d{2}\b/g) || [];
            requestedPunches = extracted.map(normalizeTime).filter((t): t is string => t !== null);
        }

        if (requestedPunches.length === 0) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Nenhuma batida informada em punches e o ajuste não possui horários solicitados.",
                },
                { status: 400 }
            );
        }

        // 1. Ler batidas atuais do dia no Secullum
        const existingCols = await client.getBatidasColunasDoDia(adj.employee.cpf, dateStr);
        const currentBoard: Record<SecullumCol, string | null> = {
            Entrada1: existingCols.Entrada1 ? normalizeTime(existingCols.Entrada1) : null,
            Saida1: existingCols.Saida1 ? normalizeTime(existingCols.Saida1) : null,
            Entrada2: existingCols.Entrada2 ? normalizeTime(existingCols.Entrada2) : null,
            Saida2: existingCols.Saida2 ? normalizeTime(existingCols.Saida2) : null,
            Entrada3: existingCols.Entrada3 ? normalizeTime(existingCols.Entrada3) : null,
            Saida3: existingCols.Saida3 ? normalizeTime(existingCols.Saida3) : null,
        };

        interface PunchSlot {
            time: string;
            sourceCol: SecullumCol | null;
            isExisting: boolean;
        }

        const merged: PunchSlot[] = [];
        for (const col of COLS) {
            const t = currentBoard[col];
            if (t) {
                merged.push({ time: t, sourceCol: col, isExisting: true });
            }
        }

        // 2. Mesclar novas batidas evitando duplicatas (<= 1 minuto de diferença)
        for (const newTime of requestedPunches) {
            const newMin = toMinutes(newTime);
            const alreadyPresent = merged.some((slot) => {
                const diff = Math.abs(toMinutes(slot.time) - newMin);
                return diff <= 1 || Math.abs(diff - 1440) <= 1;
            });
            if (!alreadyPresent) {
                merged.push({ time: newTime, sourceCol: null, isExisting: false });
            }
        }

        // 3. Reordenar cronologicamente (suporta turno noturno)
        const sortKey = createSortKeyFn(merged.map((m) => m.time));
        merged.sort((a, b) => sortKey(a.time) - sortKey(b.time));

        if (merged.length > COLS.length) {
            return NextResponse.json(
                {
                    success: false,
                    error: `Total de batidas mescladas (${merged.length}) excede o limite de 6 colunas do Secullum.`,
                },
                { status: 400 }
            );
        }

        const planned = merged.map((slot, idx) => ({
            ...slot,
            targetIdx: idx,
            targetCol: COLS[idx],
        }));

        // 4. Reposicionar batidas existentes deslocadas (direita->esquerda para shifts à direita, esquerda->direita para shifts à esquerda)
        const moves: string[] = [];
        const errors: string[] = [];

        const rightShifts = planned
            .filter((p) => p.isExisting && p.sourceCol && COLS.indexOf(p.sourceCol) < p.targetIdx)
            .sort((a, b) => b.targetIdx - a.targetIdx);

        for (const item of rightShifts) {
            const fromCol = item.sourceCol!;
            const toCol = item.targetCol;
            const swap = await client.trocarColunaBatida({
                cpf: adj.employee.cpf,
                data: dateStr,
                colunaOrigem: fromCol,
                colunaDestino: toCol,
            });
            if (!swap.success) {
                errors.push(`Troca ${fromCol}->${toCol} (${item.time}): ${swap.message}`);
            } else {
                moves.push(`${fromCol}->${toCol} (${item.time})`);
                currentBoard[toCol] = currentBoard[fromCol];
                currentBoard[fromCol] = null;
                item.sourceCol = toCol;
            }
        }

        const leftShifts = planned
            .filter((p) => p.isExisting && p.sourceCol && COLS.indexOf(p.sourceCol) > p.targetIdx)
            .sort((a, b) => a.targetIdx - b.targetIdx);

        for (const item of leftShifts) {
            const fromCol = item.sourceCol!;
            const toCol = item.targetCol;
            const swap = await client.trocarColunaBatida({
                cpf: adj.employee.cpf,
                data: dateStr,
                colunaOrigem: fromCol,
                colunaDestino: toCol,
            });
            if (!swap.success) {
                errors.push(`Troca ${fromCol}->${toCol} (${item.time}): ${swap.message}`);
            } else {
                moves.push(`${fromCol}->${toCol} (${item.time})`);
                currentBoard[toCol] = currentBoard[fromCol];
                currentBoard[fromCol] = null;
                item.sourceCol = toCol;
            }
        }

        // 5. Inserir novas batidas nas colunas já liberadas
        const inserted: string[] = [];
        const newItems = planned.filter((p) => !p.isExisting);

        if (errors.length === 0) {
            for (const item of newItems) {
                const res = await client.lancarBatidaManual({
                    cpf: adj.employee.cpf,
                    data: dateStr,
                    hora: item.time,
                    coluna: item.targetCol,
                    motivo: obs,
                });
                if (res.success) {
                    inserted.push(`${item.targetCol} ${item.time}`);
                    currentBoard[item.targetCol] = item.time;
                } else {
                    errors.push(`${item.targetCol} ${item.time}: ${res.message}`);
                }
            }
        }

        if (errors.length > 0) {
            const failMsg = errors.join(" ; ");
            await prisma.attendancePunchAdjustment.update({
                where: { id: adj.id },
                data: {
                    secullumStatus: "ERRO",
                    secullumResponseLog: JSON.stringify({ actor: "agent-api", moves, inserted, errors }),
                },
            });

            await prisma.log.create({
                data: {
                    action: "AGENT_PUNCH_ADJUSTMENT_FAIL",
                    details: `[actor: agent-api] Falha no ajuste ${adj.code} (${adj.employee.name}, ${dateStr}): ${failMsg}`,
                    employeeId: adj.employeeId,
                },
            });

            return NextResponse.json(
                {
                    success: false,
                    id: adj.id,
                    code: adj.code,
                    action,
                    actor: "agent-api",
                    secullum_status: "ERRO",
                    moves,
                    inserted,
                    errors,
                },
                { status: 422 }
            );
        }

        const finalTimeline = COLS.filter((c) => currentBoard[c]).map(
            (c) => `${c.replace("Entrada", "E").replace("Saida", "S")} ${currentBoard[c]}`
        );
        const summaryMsg =
            inserted.length > 0
                ? `Incluídas: ${inserted.join(", ")}${moves.length ? ` | Reordenadas: ${moves.join(", ")}` : ""}`
                : `Marcações já constavam no Secullum (${finalTimeline.join(" | ")}).`;

        await prisma.attendancePunchAdjustment.update({
            where: { id: adj.id },
            data: {
                status: "APPROVED_SYNCED",
                resolvedAt: new Date(),
                secullumStatus: "SUCESSO",
                requestedTime: finalTimeline.join(" | ") || adj.requestedTime,
                secullumResponseLog: JSON.stringify({
                    actor: "agent-api",
                    message: summaryMsg,
                    moves,
                    inserted,
                    final_columns: currentBoard,
                }),
            },
        });

        await prisma.log.create({
            data: {
                action: "AGENT_PUNCH_ADJUSTMENT_APPROVE",
                details: `[actor: agent-api] Ajuste ${adj.code} (${adj.employee.name}, ${dateStr}) gravado no Secullum. ${summaryMsg}`,
                employeeId: adj.employeeId,
            },
        });

        return NextResponse.json({
            success: true,
            id: adj.id,
            code: adj.code,
            action,
            actor: "agent-api",
            status: "APPROVED_SYNCED",
            secullum_status: "SUCESSO",
            secullum_response: summaryMsg,
            moves,
            inserted,
            final_columns: currentBoard,
        });
    } catch (error: any) {
        console.error("[POST /api/agent/punch-adjustments/[id]/action] Error:", error);
        return NextResponse.json(
            { error: "Erro ao processar ação no ajuste de ponto." },
            { status: 500 }
        );
    }
}
