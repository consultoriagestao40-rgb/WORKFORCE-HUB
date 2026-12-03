/**
 * Payroll calculation engine for Gestão de QL
 * Based on Brazilian labor laws (CLT)
 */

export interface PayrollInput {
    baseSalary: number;
    insalubridade: number;
    periculosidade: number;
    gratificacao: number;
    otherAdditions: number;
    workload: number; // e.g. 220
    isNightShift: boolean;
    nightShiftHoursPerDay?: number; // Estimated or calculated
}

export interface PayrollResult {
    totalBase: number; // Base + Fixed additions
    hourlyRate: number;
    nightShiftPremium: number;
    dsrPremium: number;
    totalGross: number;
}

export function calculateMonthlyPayroll(input: PayrollInput): PayrollResult {
    const {
        baseSalary,
        insalubridade,
        periculosidade,
        gratificacao,
        otherAdditions,
        workload,
        isNightShift,
        nightShiftHoursPerDay = 7 // Default for 12x36 night shift usually covers 7 hours of night reduction
    } = input;

    // 1. Total Base (Fixed items that compose the basis for other premiums)
    // Note: Periculosidade is usually 30% of base salary. 
    // Insalubridade is usually % of minimum wage, but here we receive absolute values for flexibility.
    const totalBase = baseSalary + insalubridade + periculosidade + gratificacao + otherAdditions;

    // 2. Hourly Rate
    const hourlyRate = totalBase / workload;

    // 3. Night Shift Premium (Adicional Noturno)
    // Standard: 20% premium. Night hour reduction: 52min 30sec.
    // For simplicity, if isNightShift is true, we calculate 20% over the estimated hours.
    let nightShiftPremium = 0;
    if (isNightShift) {
        // Assume 15 days of work for 12x36 or average for 5x2
        // Let's estimate monthly night hours = nightShiftHoursPerDay * (workload / dailyHours)
        // Average daily hours for 220h month is ~7.33
        const avgDaysPerMonth = workload / 7.33;
        const monthlyNightHours = nightShiftHoursPerDay * (avgDaysPerMonth / 2); // /2 because of 12x36 usually

        // Accurate way: nightShiftPremium = (Total Base / Workload) * 20% * (Night Hours)
        // For 12x36 Night: 15 days * 8 hours (with reduction) = 120 hours.
        const effectiveNightHours = 120; // Hardcoded for 12x36 for now as it's the most common
        nightShiftPremium = hourlyRate * 0.20 * effectiveNightHours;
    }

    // 4. DSR (Descanso Semanal Remunerado)
    // Formula: (Variable Premiums / Work Days) * Days Off
    // For premiums like Night Shift, Overtime.
    const workDays = 25; // Average
    const offDays = 5;  // Average
    const dsrPremium = (nightShiftPremium / workDays) * offDays;

    // 5. Total Gross
    const totalGross = totalBase + nightShiftPremium + dsrPremium;

    return {
        totalBase,
        hourlyRate,
        nightShiftPremium,
        dsrPremium,
        totalGross
    };
}

/**
 * Resolves the effective contractual Posto and Client for an employee during a payroll/benefits competence window.
 * Properly accounts for vacations (where employee was temporarily placed in ROTATIVO with originPostoId),
 * and assignments active during the historical window [windowStart, windowEnd].
 */
export function resolveEmployeeAssignment(assignments: any[], windowStart: Date, windowEnd: Date) {
    if (!assignments || assignments.length === 0) return null;

    // 1. Look for assignments active DURING the calculation window [windowStart, windowEnd]
    const activeInPeriod = assignments.filter(a => {
        const start = new Date(a.startDate);
        const end = a.endDate ? new Date(a.endDate) : null;
        return start <= windowEnd && (end === null || end >= windowStart);
    });

    // 1a. Prioritize non-ROTATIVO assignment from the period (e.g. employee worked at JVS Facilities in September)
    const nonRotativoInPeriod = activeInPeriod.find(a => a.posto?.client?.name && a.posto.client.name !== 'ROTATIVO');
    if (nonRotativoInPeriod) {
        return {
            posto: nonRotativoInPeriod.posto,
            assignment: nonRotativoInPeriod
        };
    }

    // 1b. If they were in ROTATIVO during period but had originPosto (e.g. on vacation), use originPosto!
    const rotativoWithOriginInPeriod = activeInPeriod.find(a => a.originPosto && a.originPosto?.client);
    if (rotativoWithOriginInPeriod) {
        return {
            posto: rotativoWithOriginInPeriod.originPosto,
            assignment: rotativoWithOriginInPeriod
        };
    }

    // 2. Fallback to current active assignment (endDate === null)
    const currentActive = assignments.find(a => a.endDate === null);
    if (currentActive) {
        // If current is ROTATIVO and has originPosto, use originPosto (employee currently on vacation)
        if (currentActive.originPosto && currentActive.originPosto?.client) {
            return {
                posto: currentActive.originPosto,
                assignment: currentActive
            };
        }
        if (currentActive.posto?.client?.name !== 'ROTATIVO') {
            return {
                posto: currentActive.posto,
                assignment: currentActive
            };
        }
    }

    // 3. Fallback to any past non-rotativo assignment
    const anyNonRotativo = assignments.find(a => a.posto?.client?.name && a.posto.client.name !== 'ROTATIVO');
    if (anyNonRotativo) {
        return {
            posto: anyNonRotativo.posto,
            assignment: anyNonRotativo
        };
    }

    // 4. Fallback
    const fallback = assignments[0];
    return {
        posto: fallback.originPosto || fallback.posto,
        assignment: fallback
    };
}

const FIXED_NATIONAL_HOLIDAYS = new Set([
    "01-01", // Confraternização Universal
    "04-21", // Tiradentes
    "05-01", // Dia do Trabalho
    "09-07", // Independência
    "10-12", // N. Sra. Aparecida
    "11-02", // Finados
    "11-15", // Proclamação da República
    "11-20", // Dia da Consciência Negra (Lei 14.759/2023)
    "12-25", // Natal
]);

/**
 * Converte string HH:MM em total de minutos.
 */
export function parseTimeStrToMinutes(timeStr?: string | null): number | null {
    if (!timeStr || typeof timeStr !== "string" || !timeStr.includes(":")) return null;
    const clean = timeStr.trim();
    const parts = clean.split(":");
    if (parts.length < 2) return null;
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
}

/**
 * Formata horas decimais (ou minutos) no padrão sexagesimal de relógio HH:MM exigido pelo Onvio (Domínio).
 * Ex: 98.0 -> "98:00", 7.3333 -> "07:20", 105.6 -> "105:36"
 */
export function formatMinutesToHHMM(totalMinutes: number): string {
    if (!totalMinutes || totalMinutes <= 0) return "00:00";
    const rounded = Math.round(totalMinutes);
    const h = Math.floor(rounded / 60);
    const m = rounded % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatDecimalHoursToHHMM(decimalHours: number): string {
    if (!decimalHours || decimalHours <= 0) return "00:00";
    return formatMinutesToHHMM(Math.round(decimalHours * 60));
}

/**
 * Calcula a jornada líquida diária (em minutos) de um posto/escala descontando o intervalo intrajornada
 * (horário de almoço/refeição conforme Art. 71 da CLT: > 6h desconta 1h; > 4h até 6h desconta 15min).
 */
export function getNetShiftMinutesForDate(
    posto?: { startTime?: string | null; endTime?: string | null; schedule?: string | null; requiredWorkload?: number | null } | null,
    workload: number = 220,
    targetDate?: Date | null
): number {
    const effectiveWorkload = workload > 0 ? workload : (posto?.requiredWorkload && posto.requiredWorkload > 0 ? posto.requiredWorkload : 220);

    if (posto?.startTime && posto?.endTime) {
        const start = parseTimeStrToMinutes(posto.startTime);
        const end = parseTimeStrToMinutes(posto.endTime);

        // Ignora placeholders genéricos como 00:00 - 23:59 (escala Variável)
        if (start !== null && end !== null && !(start === 0 && end >= 23 * 60 + 50)) {
            let span = end - start;
            if (span <= 0) span += 24 * 60;

            if (span > 0 && span < 23 * 60) {
                let mealBreakMinutes = 0;
                if (span > 6 * 60) {
                    mealBreakMinutes = 60; // Art. 71 CLT: jornada > 6h -> mínimo 1h de almoço/repouso
                } else if (span > 4 * 60) {
                    mealBreakMinutes = 15; // Art. 71 §1º CLT: jornada de 4h a 6h -> 15min de intervalo
                }

                const netShiftMinutes = Math.max(0, span - mealBreakMinutes);

                // Ajuste para Sábado em escalas Seg a Sáb de 44h semanais onde Seg-Sex é 07:48 líquido (ex: 07:00-15:48 com 1h almoço -> Sáb 05:00 ou 04:00)
                if (targetDate) {
                    const dow = targetDate.getUTCDay(); // 6 = Sábado
                    const schedNorm = (posto.schedule || "").replace(/\s+/g, "").toLowerCase();
                    if (dow === 6 && schedNorm.includes("segasab") && netShiftMinutes === 468) {
                        // 5 dias x 7h48 (39h) + 5h sábado = 44h semanais
                        return 300;
                    }
                }

                return netShiftMinutes;
            }
        }
    }

    // Fallback padrão CLT: Carga Horária Mensal / 30 (ex: 220h -> 7h20 = 440 min; 180h -> 6h00 = 360 min)
    return Math.round((effectiveWorkload / 30) * 60);
}

/**
 * Apura os minutos líquidos de falta de uma ocorrência:
 * 1º Prioriza a Carga diária real importada do Cartão Ponto Secullum (já descontado o horário de almoço do ponto).
 * 2º Caso não haja carga gravada na ocorrência, calcula pela jornada do posto (Fim - Início - Almoço CLT).
 * 3º Fallback pela carga mensal contratual / 30.
 */
export function getOccurrenceAbsenceMinutes(
    occ: { date: Date | string; description?: string | null; title?: string | null },
    posto?: { startTime?: string | null; endTime?: string | null; schedule?: string | null; requiredWorkload?: number | null } | null,
    workload: number = 220
): number {
    const text = `${occ.description || ""} ${occ.title || ""}`;
    const cargaMatch = /Carga:\s*(\d{1,2}):(\d{2})/i.exec(text);
    if (cargaMatch) {
        const h = parseInt(cargaMatch[1], 10) || 0;
        const m = parseInt(cargaMatch[2], 10) || 0;
        if (h > 0 || m > 0) {
            return h * 60 + m;
        }
    }

    const occDate = occ.date instanceof Date ? occ.date : new Date(occ.date);
    return getNetShiftMinutesForDate(posto, workload, occDate);
}

export interface CltDsrCalculationOptions {
    schedule?: string | null;
    extraHolidayDates?: Set<string>;
    windowStart?: Date | null;
    windowEnd?: Date | null;
}

/**
 * Calcula a quantidade de DSRs perdidos conforme a CLT (Lei nº 605/49, Art. 6º e Decreto nº 27.048/49, Art. 11 § 4º):
 * - Semana oficial de apuração: Segunda-feira a Domingo (usando UTC para evitar desvios de fuso horário).
 * - Cada semana (Seg-Dom) com falta injustificada acarreta a perda de 1 DSR semanal.
 * - Além do descanso semanal (domingo/folga), perde também os feriados oficiais (Seg-Sáb) daquela semana
 *   dentro da janela de apuração (exceto em escala 12x36, onde os feriados já são compensados conforme Art. 59-A da CLT,
 *   e exceto se o próprio feriado já tiver sido apontado como dia de falta).
 */
export function getCltDsrLostCount(dates: Date[], options: CltDsrCalculationOptions = {}): number {
    if (!dates || dates.length === 0) return 0;

    const schedNorm = (options.schedule || "").replace(/\s+/g, "").toLowerCase();
    const is12x36 = schedNorm.includes("12x36") || schedNorm.includes("12*36");
    const extraHolidays = options.extraHolidayDates || new Set<string>();

    // Conjunto de dias que já possuem falta registrada (YYYY-MM-DD) para não duplicar caso o feriado já esteja como falta
    const faltaDayKeys = new Set<string>();
    // Mapa de semanas (chave = YYYY-MM-DD da Segunda-feira daquela semana CLT)
    const faultyWeeks = new Map<string, Date>();

    for (const rawDate of dates) {
        const d = new Date(rawDate);
        if (isNaN(d.getTime())) continue;
        const y = d.getUTCFullYear();
        const m = d.getUTCMonth();
        const day = d.getUTCDate();

        const dayKey = `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        faltaDayKeys.add(dayKey);

        const utcDate = new Date(Date.UTC(y, m, day));
        const dow = utcDate.getUTCDay(); // 0 = Domingo, 1 = Segunda ... 6 = Sábado
        const diffToMonday = dow === 0 ? -6 : 1 - dow;
        const monday = new Date(Date.UTC(y, m, day + diffToMonday));
        const weekKey = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;

        if (!faultyWeeks.has(weekKey)) {
            faultyWeeks.set(weekKey, monday);
        }
    }

    let dsrLostCount = 0;

    for (const monday of faultyWeeks.values()) {
        // 1 DSR semanal perdido pela semana sem assiduidade integral
        dsrLostCount += 1;

        // Perda de feriados oficiais na semana (Segunda a Sábado; Domingo já é contado como o DSR semanal acima)
        if (!is12x36) {
            for (let offset = 0; offset < 6; offset++) {
                const cur = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + offset));
                if (options.windowStart && cur < options.windowStart) continue;
                if (options.windowEnd && cur > options.windowEnd) continue;

                const yyyy = cur.getUTCFullYear();
                const mm = String(cur.getUTCMonth() + 1).padStart(2, "0");
                const dd = String(cur.getUTCDate()).padStart(2, "0");
                const mmdd = `${mm}-${dd}`;
                const fullDate = `${yyyy}-${mmdd}`;

                if ((FIXED_NATIONAL_HOLIDAYS.has(mmdd) || extraHolidays.has(fullDate)) && !faltaDayKeys.has(fullDate)) {
                    dsrLostCount += 1;
                }
            }
        }
    }

    return dsrLostCount;
}

/**
 * Mantida por retrocompatibilidade: retorna o número de semanas CLT (Segunda a Domingo) distintas com ocorrências.
 */
export function getUniqueWeeksCount(dates: Date[], options?: CltDsrCalculationOptions): number {
    return getCltDsrLostCount(dates, options);
}

