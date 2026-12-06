import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { getBenefitsConfig } from "@/actions/benefits";
import { SecullumApiClient } from "@/lib/secullum";

export const dynamic = "force-dynamic";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{1,2}:\d{2}$/;

function isValidTime(val: any): boolean {
    return typeof val === "string" && TIME_RE.test(val.trim());
}

function normalizeTime(val: string): string {
    const [h, m] = val.trim().split(":");
    return `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
}

function extractIsoDate(raw: any): string | null {
    if (!raw) return null;
    const s = String(raw).trim();
    const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) return isoMatch[1];
    const brMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (brMatch) return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
    return null;
}

function enumerateDates(startDate: string, endDate: string): string[] {
    const dates: string[] = [];
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [ey, em, ed] = endDate.split("-").map(Number);
    const cur = new Date(Date.UTC(sy, sm - 1, sd));
    const end = new Date(Date.UTC(ey, em - 1, ed));
    let guard = 0;
    while (cur <= end && guard < 120) {
        dates.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
        guard++;
    }
    return dates;
}

function getDefaultRange(): { startDate: string; endDate: string } {
    const now = new Date();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 14);
    return {
        startDate: start.toISOString().slice(0, 10),
        endDate: end.toISOString().slice(0, 10),
    };
}

export async function GET(request: NextRequest) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const cpfParam = (searchParams.get("cpf") || "").replace(/\D/g, "");
        const secullumIdParam = (searchParams.get("secullumId") || "").trim();
        const defaults = getDefaultRange();
        const startDate = (searchParams.get("startDate") || defaults.startDate).trim();
        const endDate = (searchParams.get("endDate") || defaults.endDate).trim();

        if (!cpfParam && !secullumIdParam) {
            return NextResponse.json(
                { error: "Informe cpf ou secullumId para consultar o cartão ponto." },
                { status: 400 }
            );
        }

        if (!ISO_DATE_RE.test(startDate) || !ISO_DATE_RE.test(endDate)) {
            return NextResponse.json(
                { error: "startDate e endDate devem estar no formato YYYY-MM-DD." },
                { status: 400 }
            );
        }

        if (startDate > endDate) {
            return NextResponse.json(
                { error: "startDate não pode ser maior que endDate." },
                { status: 400 }
            );
        }

        const config = await getBenefitsConfig();
        const token = config?.secullumApiToken?.trim();
        const bankId = (config?.secullumCompanyId || "85740").trim();
        let apiUrl = (config?.secullumApiUrl || "https://pontowebintegracaoexterna.secullum.com.br").trim();
        if (apiUrl.includes("pontoweb.secullum.com.br") && !apiUrl.includes("pontowebintegracaoexterna")) {
            apiUrl = "https://pontowebintegracaoexterna.secullum.com.br";
        }

        if (!token) {
            return NextResponse.json(
                { error: "Integração Secullum não configurada." },
                { status: 503 }
            );
        }

        const client = new SecullumApiClient(token, bankId, apiUrl);

        // Resolver colaborador no Secullum (por CPF ou secullumId)
        let resolvedCpf = cpfParam;
        const parsedSecullumId = secullumIdParam && /^\d+$/.test(secullumIdParam) ? Number(secullumIdParam) : undefined;

        if (!resolvedCpf && secullumIdParam) {
            // Tenta localizar localmente por id ou extraFields.secullumId para obter CPF
            const localEmp = await prisma.employee.findFirst({
                where: {
                    OR: [
                        { id: secullumIdParam },
                    ],
                },
                select: { cpf: true },
            }).catch(() => null);
            if (localEmp?.cpf) {
                resolvedCpf = localEmp.cpf.replace(/\D/g, "");
            }
        }

        const func = await client.getFuncionarioDetalhado({
            cpf: resolvedCpf || undefined,
            secullumId: parsedSecullumId,
        });

        if (!func?.Id) {
            return NextResponse.json(
                { error: "Colaborador não encontrado no Secullum para o cpf/secullumId informado." },
                { status: 404 }
            );
        }

        const funcCpf = String(func.Cpf || resolvedCpf || "").replace(/\D/g, "");
        const funcPis = String(func.NumeroPis || "").replace(/\D/g, "");
        const scheduleName: string | null = func.Horario?.Descricao || null;
        const department: string | null = func.Departamento?.Descricao || null;

        // Buscar Batidas, Afastamentos e Calcular (enriquecimento de justificativas) em paralelo
        const [allBatidas, allAfastamentos, calcData] = await Promise.all([
            client.getBatidas(startDate, endDate).catch(() => []),
            client.getAfastamentos(startDate, endDate).catch(() => []),
            funcCpf ? client.getCalculos(funcCpf, startDate, endDate).catch(() => null) : Promise.resolve(null),
        ]);

        // Indexar batidas do funcionário por YYYY-MM-DD
        const batidaByDate = new Map<string, any>();
        for (const b of allBatidas as any[]) {
            if (Number(b.FuncionarioId) !== Number(func.Id)) continue;
            const d = extractIsoDate(b.Data);
            if (d) batidaByDate.set(d, b);
        }

        // Indexar linhas do endpoint Calcular por YYYY-MM-DD
        const calcByDate = new Map<string, { punches: Array<{ column: string; time: string }>; justifications: string[] }>();
        if (Array.isArray(calcData?.Linhas) && Array.isArray(calcData?.Colunas)) {
            const colunas: string[] = calcData.Colunas.map((c: any) => String(c || "").trim());
            for (const linha of calcData.Linhas) {
                const d = extractIsoDate(linha.Key);
                if (!d || !Array.isArray(linha.Value)) continue;
                const dayPunches: Array<{ column: string; time: string }> = [];
                const dayJusts: string[] = [];

                colunas.forEach((colName, idx) => {
                    const rawVal = linha.Value[idx];
                    if (rawVal === null || rawVal === undefined) return;
                    const val = String(rawVal).trim();
                    if (!val || val === "-" || val === "00:00") return;

                    const punchColMatch = /^(Entrada|Sa[ií]da)\s*([123])$/i.exec(colName);
                    if (punchColMatch) {
                        const label = `${/^entrada/i.test(punchColMatch[1]) ? "Entrada" : "Saída"} ${punchColMatch[2]}`;
                        if (isValidTime(val)) {
                            dayPunches.push({ column: label, time: normalizeTime(val) });
                        } else if (val.length >= 2 && /[A-Za-zÀ-ÿ]/.test(val)) {
                            dayJusts.push(val);
                        }
                    } else if (/justificativa|ocorr[eê]ncia|abono/i.test(colName) && /[A-Za-zÀ-ÿ]/.test(val)) {
                        dayJusts.push(val);
                    }
                });

                calcByDate.set(d, { punches: dayPunches, justifications: dayJusts });
            }
        }

        // Afastamentos aplicáveis ao colaborador
        const empAfastamentos = (allAfastamentos as any[]).filter((a) => {
            const aCpf = String(a.Cpf || "").replace(/\D/g, "");
            const aPis = String(a.NumeroPis || "").replace(/\D/g, "");
            if (funcCpf && aCpf && aCpf === funcCpf) return true;
            if (funcPis && aPis && aPis === funcPis) return true;
            return false;
        });

        const COL_MAP: Array<{ key: string; label: string }> = [
            { key: "Entrada1", label: "Entrada 1" },
            { key: "Saida1", label: "Saída 1" },
            { key: "Entrada2", label: "Entrada 2" },
            { key: "Saida2", label: "Saída 2" },
            { key: "Entrada3", label: "Entrada 3" },
            { key: "Saida3", label: "Saída 3" },
        ];

        const dates = enumerateDates(startDate, endDate);
        const days = dates.map((dateStr) => {
            const b = batidaByDate.get(dateStr);
            const c = calcByDate.get(dateStr);

            const punches: Array<{ column: string; time: string }> = [];
            const justSet = new Set<string>();

            if (b) {
                for (const { key, label } of COL_MAP) {
                    const raw = b[key];
                    if (typeof raw !== "string" || !raw.trim()) continue;
                    const val = raw.trim();
                    if (isValidTime(val)) {
                        punches.push({ column: label, time: normalizeTime(val) });
                    } else if (/[A-Za-zÀ-ÿ]/.test(val)) {
                        justSet.add(val);
                    }
                }
                if (b.Folga) justSet.add("FOLGA");
                if (b.Compensado) justSet.add("COMPENSADO");
            }

            if (c) {
                // Se Batidas não trouxe marcações para este dia, usa as do Calcular
                if (punches.length === 0 && c.punches.length > 0) {
                    punches.push(...c.punches);
                }
                for (const j of c.justifications) {
                    justSet.add(j);
                }
            }

            // Afastamentos cobrindo esta data
            for (const af of empAfastamentos) {
                const afStart = extractIsoDate(af.Inicio);
                const afEnd = extractIsoDate(af.Fim);
                if (afStart && afEnd && dateStr >= afStart && dateStr <= afEnd) {
                    const label = String(af.JustificativaNome || af.Motivo || "AFASTAM").trim();
                    if (label) justSet.add(label);
                }
            }

            return {
                date: dateStr,
                punches,
                justifications: Array.from(justSet),
                schedule_name: scheduleName,
                department,
                ...(b?.Observacoes ? { observations: String(b.Observacoes).trim() } : {}),
            };
        });

        return NextResponse.json({
            employee: {
                secullum_id: func.Id,
                name: func.Nome || null,
                cpf: func.Cpf || funcCpf || null,
                schedule_name: scheduleName,
                department,
            },
            period: { startDate, endDate },
            days_count: days.length,
            days,
        });
    } catch (error: any) {
        console.error("[GET /api/agent/secullum/timesheet] Error:", error);
        return NextResponse.json(
            { error: "Erro ao consultar cartão ponto no Secullum." },
            { status: 500 }
        );
    }
}
