"use server";

import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { getBenefitsCalculation } from "./benefits";
import {
    resolveEmployeeAssignment,
    getCltDsrLostCount,
    getOccurrenceAbsenceMinutes,
    getNetShiftMinutesForDate
} from "@/lib/payroll";
import { getHolidaysForYear } from "@/lib/business-days";

export interface PayrollOccurrenceDetail {
    id: string;
    date: string;
    type: string;
    notes?: string;
    rawType?: string;
    hours?: number;
}

export interface PayrollPreviewItem {
    employeeId: string;
    employeeName: string;
    employeeCpf: string;
    companyName: string;
    clientName: string;
    hasInssRetention?: boolean;
    postoName: string;
    workload?: number;
    dailyShiftHours?: number;
    baseSalary: number;
    insalubridade: number;
    periculosidade: number;
    gratificacao: number;
    outrosAdicionais: number;
    totalGrossSalary: number;
    
    // Occurrences
    faltasCount: number;
    faltasHours: number;
    atestadosCount: number;
    occurrencesList: PayrollOccurrenceDetail[];
    faltaDeduction: number;
    dsrDeductionsCount: number;
    dsrHours: number;
    dsrDeduction: number;
    
    // Benefits Discounts & Bases
    vtBaseValue: number;
    vtNetValue: number;
    vtPayrollDiscount: number;
    vtDiscountPercentage: number;
    vaBaseValue: number;
    vaDeductionValue: number;
    vaNetValue: number;
    vaPayrollDiscount: number;
    vaDiscountPercentage: number;
    
    // Taxes
    inssDeduction: number;
    irrfDeduction: number;

    // Proventos e Descontos Avulsos / Secullum
    ajudaCusto: number;
    adicionalViagem: number;
    adicionalSobreaviso: number;
    dependentsCount: number;
    salarioFamilia: number;
    absenteismoAward: number;
    atrasosHours: number;
    atrasosDeduction: number;
    extras50Hours: number;
    horasExtras50Value: number;
    extras100Hours: number;
    horasExtras100Value: number;
    adicionalNoturnoHours: number;
    adicionalNoturnoValue: number;
    
    // Custom Deductions (Lançamento manual)
    diversosDescontos: number;
    emprestimos: number;
    convenios: number;
    sindicato: number;
    hourlyRate: number;
    observacoes: string;
    fieldNotes?: Record<string, string>;
    
    // Net
    totalDeductions: number;
    netSalary: number;

    // Proration detail
    isAdmittedThisMonth: boolean;
    admissionDate: string;
    daysWorked: number;
    totalDaysInMonth: number;
    originalSalary: number;

    // Situation & Dismissal detail
    situationName: string;
    situationColor?: string;

    // Vacations detail
    vacationDays: number;
    vacationDatesStr: string;

    // Dismissal / Payroll Exclusion detail
    isDismissalProcess?: boolean;
    lastWorkingDay?: string | null;
    paymentDeadline?: string | null;
    excludedFromPayroll?: boolean;

    // VT opt-in flag (for contabilidade export)
    vtOptIn?: boolean;

    // Audit: Quem criou/alterou o lançamento na folha
    monthlyAdjustmentsCreatedBy?: string | null;
    monthlyAdjustmentsCreatedAt?: string | null;
    monthlyAdjustmentsUpdatedBy?: string | null;
    monthlyAdjustmentsUpdatedAt?: string | null;
}


export async function getPayrollPreview(year: number, month: number, targetEmployeeId?: string, bypassAuth = false) {
    let user: { id: string } | null = null;
    if (!bypassAuth) {
        user = await getCurrentUser();
        if (!user) return { items: [], currentUserId: null };
    }

    // Occurrences window: 26 of (month-1) to 25 of (month)
    let startMonth = month - 1;
    let startYear = year;
    if (startMonth <= 0) {
        startMonth += 12;
        startYear -= 1;
    }
    const windowStart = new Date(startYear, startMonth - 1, 26, 0, 0, 0, 0);
    const windowEnd = new Date(year, month - 1, 25, 23, 59, 59, 999);

    const whereEmployees: any = {
        status: "Ativo",
        OR: [
            { situationId: null },
            { situation: { name: { notIn: ["Desligado", "Demitido"] } } }
        ],
        assignments: {
            some: {
                OR: [
                    { endDate: null },
                    { endDate: { gte: windowStart } }
                ]
            }
        },
        // Do NOT include employees admitted after the cutoff date (25th of the month)
        // They will be computed in the next month's payroll window (26th to 25th)
        admissionDate: {
            lte: windowEnd
        }
    };
    if (targetEmployeeId) {
        whereEmployees.id = targetEmployeeId;
    }

    const totalDaysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthEnd = new Date(Date.UTC(year, month - 1, totalDaysInMonth, 23, 59, 59, 999));

    // Fetch quarterly occurrences for absenteismo evaluation (last 3 months)
    const quarterlyStart = new Date(year, month - 3, 26, 0, 0, 0, 0);
    const quarterlyEnd = new Date(year, month - 1, 25, 23, 59, 59, 999);
    const quarterlyWhere: any = {
        date: { gte: quarterlyStart, lte: quarterlyEnd },
        type: { in: ["FALTA", "FALTA_INJUSTIFICADA", "ATESTADO"] }
    };
    if (targetEmployeeId) {
        quarterlyWhere.employeeId = targetEmployeeId;
    }

    // Parallel fetch: Active employees (with filtered vacations) + quarterly occurrences + benefits calculation + holidays
    const [employees, quarterlyOccurrences, benefitsRes, holidaysStartYear, holidaysEndYear] = await Promise.all([
        prisma.employee.findMany({
            where: whereEmployees,
            include: {
                company: true,
                role: true,
                situation: true,
                assignments: {
                    where: {
                        OR: [
                            { endDate: null },
                            { endDate: { gte: windowStart } }
                        ]
                    },
                    include: {
                        posto: {
                            include: {
                                client: {
                                    include: { company: true }
                                },
                                role: true
                            }
                        },
                        originPosto: {
                            include: {
                                client: {
                                    include: { company: true }
                                },
                                role: true
                            }
                        }
                    },
                    orderBy: { startDate: 'desc' }
                },
                occurrences: {
                    where: {
                        date: {
                            gte: windowStart,
                            lte: windowEnd
                        },
                        type: { in: ["FALTA", "FALTA_INJUSTIFICADA", "ATESTADO"] }
                    },
                    orderBy: { date: "asc" }
                },
                vacations: {
                    where: {
                        startDate: { lte: monthEnd },
                        endDate: { gte: windowStart }
                    }
                },
                monthlyCalculations: {
                    where: { year, month }
                }
            },
            orderBy: { name: "asc" }
        }),
        prisma.occurrence.findMany({
            where: quarterlyWhere,
            select: { employeeId: true }
        }),
        getBenefitsCalculation(year, month, targetEmployeeId, bypassAuth).catch(err => {
            console.error("Erro ao obter cálculo de benefícios para a folha:", err);
            return { items: [], config: null, currentUserId: null };
        }),
        getHolidaysForYear(startYear).catch(() => new Set<string>()),
        startYear !== year ? getHolidaysForYear(year).catch(() => new Set<string>()) : Promise.resolve(new Set<string>())
    ]);

    const extraHolidayDates = new Set<string>([
        ...Array.from(holidaysStartYear || []),
        ...Array.from(holidaysEndYear || [])
    ]);

    const quarterlyFailsSet = new Set(quarterlyOccurrences.map(o => o.employeeId).filter(Boolean) as string[]);
    const benefitsMap = new Map((benefitsRes?.items || []).map(b => [b.employeeId, b]));

    const items: PayrollPreviewItem[] = employees.map(emp => {
        const resolvedAssignment = resolveEmployeeAssignment(emp.assignments, windowStart, windowEnd);
        const posto = resolvedAssignment?.posto;
        const effectiveWorkload = emp.workload > 0 ? emp.workload : (posto?.requiredWorkload || 220);
        const dailyShiftMinutes = getNetShiftMinutesForDate(posto, effectiveWorkload);
        const dailyShiftHours = Math.round((dailyShiftMinutes / 60) * 100) / 100;

        // Resolução sistêmica da empresa: prioriza o cliente do posto alocado (ex: EMPRESA VIAÇÃO PENHA -> JVS FACILITIES)
        // se o funcionário estiver sem empresa cadastrada diretamente no perfil
        const effectiveCompany = emp.company || posto?.client?.company;
        const companyName = effectiveCompany?.name || "Sem Empresa";
        const clientName = posto?.client ? posto.client.name : "Interno";
        const hasInssRetention = Boolean(posto?.client?.hasInssRetention);
        const postoName = posto ? (posto.role?.name || "Posto") : "Sem Posto";

        // Pro-rata based on admission date (using UTC to avoid timezone shifts)
        const admissionDateObj = new Date(emp.admissionDate);
        const admissionYear = admissionDateObj.getUTCFullYear();
        const admissionMonth = admissionDateObj.getUTCMonth() + 1;
        const admissionDayVal = admissionDateObj.getUTCDate();
        const isAdmittedThisMonth = (admissionYear === year && admissionMonth === month);

        // ── Afastado INSS ─────────────────────────────────────────────────────
        // Regras:
        //  1. Se o afastamento começou ANTES desta competência → salário = R$ 0,00
        //  2. Se o afastamento começou DENTRO desta competência → salário proporcional
        //     aos dias trabalhados antes do afastamento (ex: afastou dia 10/set →
        //     recebe 1 a 9/set de forma proporcional).
        //  A data de início é lida de extraFields.afastadoDesde (gravada quando a
        //  situação é alterada para INSS).
        const situationNameRaw = emp.situation?.name || "Ativo";
        const isAfastadoInss =
            situationNameRaw.toLowerCase().includes("inss") ||
            situationNameRaw.toLowerCase().includes("afastad");

        if (isAfastadoInss) {
            const efInss = (emp.extraFields as any) || {};
            const afastadoDesdeStr: string | null = efInss.afastadoDesde || null;

            // Robust parsing of afastamento date (avoids timezone day-shift)
            let afastadoAno = 0;
            let afastadoMes = 0;
            let afastadoDay = 0;

            if (afastadoDesdeStr) {
                const isoMatch = afastadoDesdeStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
                if (isoMatch) {
                    afastadoAno = parseInt(isoMatch[1], 10);
                    afastadoMes = parseInt(isoMatch[2], 10);
                    afastadoDay = parseInt(isoMatch[3], 10);
                } else {
                    const brMatch = afastadoDesdeStr.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
                    if (brMatch) {
                        afastadoDay = parseInt(brMatch[1], 10);
                        afastadoMes = parseInt(brMatch[2], 10);
                        afastadoAno = parseInt(brMatch[3], 10);
                    } else {
                        const d = new Date(afastadoDesdeStr);
                        if (!isNaN(d.getTime())) {
                            afastadoAno = d.getUTCFullYear();
                            afastadoMes = d.getUTCMonth() + 1;
                            afastadoDay = d.getUTCDate();
                        }
                    }
                }
            }

            // Determinar se houve dias trabalhados nesta competência antes do afastamento
            // Exemplo: se afastou no dia 10 de setembro, trabalhou de 1 a 9 de setembro (afastadoDay > 1)
            const afastouNestaCompetencia =
                afastadoAno === year && afastadoMes === month && afastadoDay > 1;

            if (!afastouNestaCompetencia) {
                // Afastamento pré-existente (competência seguinte em diante) ou sem data registrada → zero total
                const dataFmt = (afastadoDay > 0 && afastadoMes > 0 && afastadoAno > 0)
                    ? `${String(afastadoDay).padStart(2, '0')}/${String(afastadoMes).padStart(2, '0')}/${afastadoAno}`
                    : null;
                return {
                    employeeId: emp.id,
                    employeeName: emp.name,
                    employeeCpf: emp.cpf,
                    companyName,
                    clientName,
                    hasInssRetention,
                    postoName,
                    workload: effectiveWorkload,
                    dailyShiftHours,
                    baseSalary: 0,
                    insalubridade: 0,
                    periculosidade: 0,
                    gratificacao: 0,
                    outrosAdicionais: 0,
                    totalGrossSalary: 0,
                    faltasCount: 0,
                    faltasHours: 0,
                    atestadosCount: 0,
                    occurrencesList: [],
                    faltaDeduction: 0,
                    dsrDeductionsCount: 0,
                    dsrHours: 0,
                    dsrDeduction: 0,
                    vtBaseValue: 0,
                    vtNetValue: 0,
                    vtPayrollDiscount: 0,
                    vtDiscountPercentage: 6.0,
                    vaBaseValue: 0,
                    vaDeductionValue: 0,
                    vaNetValue: 0,
                    vaPayrollDiscount: 0,
                    vaDiscountPercentage: 20.0,
                    inssDeduction: 0,
                    irrfDeduction: 0,
                    ajudaCusto: 0,
                    adicionalViagem: 0,
                    adicionalSobreaviso: 0,
                    dependentsCount: emp.dependentsCount || 0,
                    salarioFamilia: 0,
                    absenteismoAward: 0,
                    atrasosHours: 0,
                    atrasosDeduction: 0,
                    extras50Hours: 0,
                    horasExtras50Value: 0,
                    extras100Hours: 0,
                    horasExtras100Value: 0,
                    adicionalNoturnoHours: 0,
                    adicionalNoturnoValue: 0,
                    diversosDescontos: 0,
                    emprestimos: 0,
                    convenios: 0,
                    sindicato: 0,
                    hourlyRate: 0,
                    observacoes: dataFmt
                        ? `Afastado(a) INSS desde ${dataFmt} — ${situationNameRaw}`
                        : `Afastado(a) INSS — ${situationNameRaw}`,
                    fieldNotes: {},
                    totalDeductions: 0,
                    netSalary: 0,
                    isAdmittedThisMonth,
                    admissionDate: new Date(emp.admissionDate).toLocaleDateString('pt-BR'),
                    daysWorked: 0,
                    totalDaysInMonth,
                    originalSalary: emp.salary,
                    situationName: situationNameRaw,
                    situationColor: emp.situation?.color || '#ef4444',
                    vacationDays: 0,
                    vacationDatesStr: "-",
                    vtOptIn: Boolean(emp.vtOptIn)
                };
            }

            // Afastou neste mês → continua o cálculo proporcional com daysWorked = afastadoDay - 1
            // Injetamos um override sintético com lastWorkingDay = dia anterior ao afastamento (usando UTC exato)
            const efInssOverride = {
                ...efInss,
                afastadoDesde: afastadoDesdeStr,
                afastadoAno,
                afastadoMes,
                afastadoDay,
                dismissalProcess: {
                    ...efInss.dismissalProcess,
                    lastWorkingDay: new Date(Date.UTC(afastadoAno, afastadoMes - 1, afastadoDay - 1)).toISOString()
                }
            };
            (emp as any)._afastadoInssOverrideExtraFields = efInssOverride;
        }
        // ─────────────────────────────────────────────────────────────────────

        // Check if employee has a dismissal process with lastWorkingDay (e.g. Processo de abandono)
        // Note: if this employee was flagged as afastado INSS this month, we use the override
        // extraFields injected by the INSS block above (lastWorkingDay = day before afastamento).
        const extraFields = (emp as any)._afastadoInssOverrideExtraFields || (emp.extraFields as any) || {};
        const dismissalProc = extraFields.dismissalProcess;
        const lastWorkingDayStr = dismissalProc?.lastWorkingDay;
        const lastWorkingDayObj = lastWorkingDayStr ? new Date(lastWorkingDayStr) : null;

        const situationNameLower = (emp.situation?.name || "").toLowerCase();
        const isCurrentlyDismissedOrInDismissal = Boolean(
            emp.status === "DISMISSED" ||
            emp.status === "Desligado" ||
            emp.dismissalReason ||
            situationNameLower.includes("rescis") ||
            situationNameLower.includes("demit") ||
            situationNameLower.includes("deslig")
        );
        const isDismissalProcess = isCurrentlyDismissedOrInDismissal || Boolean(
            dismissalProc?.lastWorkingDay && emp.situation?.name !== "Ativo" && situationNameLower.includes("abandono")
        );

        let daysWorked = totalDaysInMonth;
        const initialSalary = emp.salary > 0 ? emp.salary : (posto?.baseSalary || 0);
        const initialInsalubridade = emp.salary > 0 ? (emp.insalubridade || 0) : (posto?.insalubridade || 0);
        const initialPericulosidade = emp.salary > 0 ? (emp.periculosidade || 0) : (posto?.periculosidade || 0);
        const initialGratificacao = emp.salary > 0 ? (emp.gratificacao || 0) : (posto?.gratificacao || 0);
        const initialOutrosAdicionais = emp.salary > 0 ? (emp.outrosAdicionais || 0) : (posto?.outrosAdicionais || 0);

        let baseSalary = initialSalary;
        let insalubridade = initialInsalubridade;
        let periculosidade = initialPericulosidade;
        let gratificacao = initialGratificacao;
        let outrosAdicionais = initialOutrosAdicionais;

        // If employee was admitted and/or stopped working this month (due to active abandonment / dismissal)
        if (lastWorkingDayObj && isDismissalProcess) {
            const lwdYear = lastWorkingDayObj.getUTCFullYear();
            const lwdMonth = lastWorkingDayObj.getUTCMonth() + 1;
            const lwdDay = lastWorkingDayObj.getUTCDate();

            // If last working day is in this month or earlier
            if (lwdYear === year && lwdMonth === month) {
                const startDay = isAdmittedThisMonth ? admissionDayVal : 1;
                daysWorked = Math.max(0, lwdDay - startDay + 1);
            } else if (lastWorkingDayObj < new Date(year, month - 1, 1)) {
                // Stopped working in a previous month
                daysWorked = 0;
            }
            baseSalary = Math.round(((initialSalary / totalDaysInMonth) * daysWorked) * 100) / 100;
            insalubridade = Math.round(((initialInsalubridade / totalDaysInMonth) * daysWorked) * 100) / 100;
            periculosidade = Math.round(((initialPericulosidade / totalDaysInMonth) * daysWorked) * 100) / 100;
            gratificacao = Math.round(((initialGratificacao / totalDaysInMonth) * daysWorked) * 100) / 100;
            outrosAdicionais = Math.round(((initialOutrosAdicionais / totalDaysInMonth) * daysWorked) * 100) / 100;
        } else if (isAdmittedThisMonth) {
            daysWorked = totalDaysInMonth - admissionDayVal + 1;
            baseSalary = Math.round(((initialSalary / totalDaysInMonth) * daysWorked) * 100) / 100;
            insalubridade = Math.round(((initialInsalubridade / totalDaysInMonth) * daysWorked) * 100) / 100;
            periculosidade = Math.round(((initialPericulosidade / totalDaysInMonth) * daysWorked) * 100) / 100;
            gratificacao = Math.round(((initialGratificacao / totalDaysInMonth) * daysWorked) * 100) / 100;
            outrosAdicionais = Math.round(((initialOutrosAdicionais / totalDaysInMonth) * daysWorked) * 100) / 100;
        }

        // Vacation check for this reference month (usando UTC estrito para evitar vazamento de fuso de início no dia 1 do mês seguinte)
        const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
        const monthEnd = new Date(Date.UTC(year, month - 1, totalDaysInMonth, 23, 59, 59, 999));
        let vacationDaysInMonth = 0;
        const vacationDatesList: string[] = [];

        for (const vac of emp.vacations || []) {
            const vStart = new Date(vac.startDate);
            const vEnd = new Date(vac.endDate);
            if (vStart <= monthEnd && vEnd >= monthStart) {
                const cStart = new Date(Math.max(vStart.getTime(), monthStart.getTime()));
                const cEnd = new Date(Math.min(vEnd.getTime(), monthEnd.getTime()));
                const dTime = Math.abs(cEnd.getTime() - cStart.getTime());
                const days = Math.ceil(dTime / (1000 * 60 * 60 * 24)) + 1;
                vacationDaysInMonth += days;
                
                const fmtStart = `${String(vStart.getUTCDate()).padStart(2, '0')}/${String(vStart.getUTCMonth() + 1).padStart(2, '0')}`;
                const fmtEnd = `${String(vEnd.getUTCDate()).padStart(2, '0')}/${String(vEnd.getUTCMonth() + 1).padStart(2, '0')}`;
                vacationDatesList.push(`${fmtStart} a ${fmtEnd} (${days}d)`);
            }
        }
        const vacationDatesStr = vacationDatesList.length > 0 ? vacationDatesList.join(", ") : "-";

        // Ajuste proporcional por férias: se o colaborador teve férias neste mês, deduz os dias de férias
        // No caso de férias o mês todo iniciando no dia 1, paga-se apenas os dias da janela do corte anterior (dias 26 a 31 = 6 dias)
        if (vacationDaysInMonth > 0 && !lastWorkingDayObj) {
            if (vacationDaysInMonth >= totalDaysInMonth) {
                const firstVac = (emp.vacations || []).find(v => {
                    const vS = new Date(v.startDate);
                    return vS <= monthEnd && new Date(v.endDate) >= monthStart;
                });
                const vStartDay = firstVac ? new Date(firstVac.startDate).getUTCDate() : 1;
                if (vStartDay === 1) {
                    daysWorked = 6; // Proporcional aos dias 26 a 31 do mês anterior
                } else {
                    daysWorked = Math.max(0, vStartDay - 1);
                }
            } else {
                daysWorked = Math.max(0, totalDaysInMonth - vacationDaysInMonth);
            }

            baseSalary = Math.round(((initialSalary / totalDaysInMonth) * daysWorked) * 100) / 100;
            insalubridade = Math.round(((initialInsalubridade / totalDaysInMonth) * daysWorked) * 100) / 100;
            periculosidade = Math.round(((initialPericulosidade / totalDaysInMonth) * daysWorked) * 100) / 100;
            gratificacao = Math.round(((initialGratificacao / totalDaysInMonth) * daysWorked) * 100) / 100;
            outrosAdicionais = Math.round(((initialOutrosAdicionais / totalDaysInMonth) * daysWorked) * 100) / 100;
        }

        const totalGrossSalaryBase = baseSalary + insalubridade + periculosidade + gratificacao;

        // Filter occurrences to only include dates on or after the employee's admission date (using UTC)
        // and ignore occurrences during vacation periods
        const filteredOccurrences = (emp.occurrences || []).filter(occ => {
            const occurrenceDate = new Date(occ.date);
            const occurrenceDay = new Date(
                occurrenceDate.getUTCFullYear(),
                occurrenceDate.getUTCMonth(),
                occurrenceDate.getUTCDate()
            );
            const admissionDay = new Date(
                admissionDateObj.getUTCFullYear(),
                admissionDateObj.getUTCMonth(),
                admissionDateObj.getUTCDate()
            );
            if (occurrenceDay < admissionDay) return false;

            // Férias: dias de férias nunca geram falta/desconto na folha!
            for (const vac of emp.vacations || []) {
                const vStart = new Date(vac.startDate);
                const vEnd = new Date(vac.endDate);
                const vacStartDay = new Date(vStart.getUTCFullYear(), vStart.getUTCMonth(), vStart.getUTCDate());
                const vacEndDay = new Date(vEnd.getUTCFullYear(), vEnd.getUTCMonth(), vEnd.getUTCDate(), 23, 59, 59, 999);
                if (occurrenceDay >= vacStartDay && occurrenceDay <= vacEndDay) {
                    return false;
                }
            }

            return true;
        });

        // Occurrences list & count in payroll window
        let totalFaltasMinutes = 0;
        const occurrencesList = filteredOccurrences.map(occ => {
            const d = new Date(occ.date);
            const dateStr = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
            const isFalta = occ.type === "FALTA" || occ.type === "FALTA_INJUSTIFICADA";
            const occMinutes = isFalta ? getOccurrenceAbsenceMinutes(occ, posto, effectiveWorkload) : 0;
            if (isFalta) {
                totalFaltasMinutes += occMinutes;
            }
            return {
                id: occ.id,
                date: dateStr,
                type: occ.type === "ATESTADO" ? "Atestado Médico" : (occ.type === "FALTA_INJUSTIFICADA" ? "Falta Injustificada" : "Falta"),
                notes: occ.description || occ.title || undefined,
                rawType: occ.type,
                hours: isFalta ? Math.round((occMinutes / 60) * 100) / 100 : undefined
            };
        });
        const faltasCount = occurrencesList.filter(o => o.rawType === "FALTA" || o.rawType === "FALTA_INJUSTIFICADA").length;
        const faltasHours = Math.round((totalFaltasMinutes / 60) * 10000) / 10000;
        const atestadosCount = occurrencesList.filter(o => o.rawType === "ATESTADO").length;

        // DSR Deduction conforme CLT (Lei nº 605/49 Art. 6º & Decreto nº 27.048/49 Art. 11 § 4º):
        // Semana oficial Segunda a Domingo + perda de feriados da semana quando houver falta injustificada
        const faltaDates = filteredOccurrences
            .filter(occ => occ.type === "FALTA" || occ.type === "FALTA_INJUSTIFICADA")
            .map(occ => new Date(occ.date));
        const dsrDeductionsCount = getCltDsrLostCount(faltaDates, {
            schedule: posto?.schedule,
            extraHolidayDates,
            windowStart,
            windowEnd
        });

        // Horas de DSR perdido conforme CLT: cada DSR equivale a 1/30 da carga horária mensal contratual (ex: 220h/30 = 7h20; 180h/30 = 6h00)
        const dailyContractMinutes = Math.round((effectiveWorkload / 30) * 60);
        const totalDsrMinutes = dsrDeductionsCount * dailyContractMinutes;
        const dsrHours = Math.round((totalDsrMinutes / 60) * 10000) / 10000;

        // Absence and DSR deductions based on full fixed salary + additionals / 30 (ou valor-hora contratual * horas)
        const fullFixedSalary = initialSalary + initialInsalubridade + initialPericulosidade + initialGratificacao;
        const dailyRate = fullFixedSalary / 30;
        const faltaDeduction = Math.round((dailyRate * faltasCount) * 100) / 100;
        const dsrDeduction = Math.round((dailyRate * dsrDeductionsCount) * 100) / 100;

        // Secullum Calculations (Atrasos, Horas Extras, Adicional Noturno)
        const calc = emp.monthlyCalculations && emp.monthlyCalculations.length > 0 ? emp.monthlyCalculations[0] : null;
        const atrasosHours = Math.round((calc?.atrasosHours || 0) * 100) / 100;
        const extras50Hours = Math.round((calc?.extras50Hours || 0) * 100) / 100;
        const extras100Hours = Math.round((calc?.extras100Hours || 0) * 100) / 100;
        const adicionalNoturnoHours = Math.round((calc?.adicionalNoturnoHours || 0) * 100) / 100;
        const diversosDescontos = Math.round((calc?.diversosDescontos || 0) * 100) / 100;
        const emprestimos = Math.round((calc?.emprestimos || 0) * 100) / 100;

        // Load custom adjustments from extraFields.monthlyAdjustments for this year-month
        const monthlyAdj = extraFields.monthlyAdjustments?.[`${year}-${month}`] || {};
        const convenios = monthlyAdj.convenios || 0;
        const sindicato = monthlyAdj.sindicato || 0;
        const customAjudaCusto = monthlyAdj.ajudaCusto !== undefined && monthlyAdj.ajudaCusto !== null 
            ? parseFloat(monthlyAdj.ajudaCusto) 
            : null;
        const fieldNotes: Record<string, string> = monthlyAdj.fieldNotes || {};
        let observacoes = monthlyAdj.observacoes || "";
        if (!observacoes && Object.keys(fieldNotes).length > 0) {
            const labels: Record<string, string> = {
                geral: "Nota Geral",
                emprestimos: "Empréstimos",
                diversos: "Descontos Diversos",
                ajudaCusto: "Ajuda de Custo",
                convenios: "Convênios",
                sindicato: "Sindicato",
                extras50: "H. Extras 50%",
                extras100: "H. Extras 100%",
                noturnas: "Adic. Noturno"
            };
            observacoes = Object.entries(fieldNotes)
                .filter(([_, note]) => !!note && typeof note === "string" && note.trim().length > 0)
                .map(([k, n]) => `${labels[k] || k}: ${n.trim()}`)
                .join(" | ");
        }

        // Se o funcionário afastou INSS este mês, acrescenta nota na observação
        if ((emp as any)._afastadoInssOverrideExtraFields) {
            const inssOverride = (emp as any)._afastadoInssOverrideExtraFields;
            const aDay = inssOverride?.afastadoDay;
            const aMes = inssOverride?.afastadoMes;
            const aAno = inssOverride?.afastadoAno;
            const dataFmt = (aDay && aMes && aAno)
                ? `${String(aDay).padStart(2, '0')}/${String(aMes).padStart(2, '0')}/${aAno}`
                : null;
            const afastadoNota = dataFmt
                ? `Afastado(a) INSS em ${dataFmt} — salário proporcional`
                : `Afastado(a) INSS neste mês — salário proporcional`;
            observacoes = observacoes ? `${observacoes} | ${afastadoNota}` : afastadoNota;
        }

        // Se o funcionário tem férias este mês, acrescenta nota na observação
        if (vacationDaysInMonth > 0) {
            const vacNota = `Férias ${vacationDatesStr} — Proporcional a ${daysWorked} dias trabalhados`;
            observacoes = observacoes ? `${observacoes} | ${vacNota}` : vacNota;
        }

        const hourlyRate = fullFixedSalary / (emp.workload || 220);
        const atrasosDeduction = Math.round((hourlyRate * atrasosHours) * 100) / 100;
        const horasExtras50Value = Math.round((hourlyRate * 1.5 * extras50Hours) * 100) / 100;
        const horasExtras100Value = Math.round((hourlyRate * 2.0 * extras100Hours) * 100) / 100;
        const adicionalNoturnoValue = Math.round((hourlyRate * 0.2 * adicionalNoturnoHours) * 100) / 100;

        // Proventos avulsos (pagos em folha — nunca incluir Assiduidade Cartão VA / outrosAdicionais aqui)
        const ajudaCusto = customAjudaCusto !== null ? customAjudaCusto : (emp.ajudaCusto || 0);
        const adicionalViagem = emp.adicionalViagem || 0;
        const adicionalSobreaviso = monthlyAdj.adicionalSobreaviso ? Math.round((parseFloat(monthlyAdj.adicionalSobreaviso) || 0) * 100) / 100 : 0;
        const dependentsCount = emp.dependentsCount || 0;
        const salarioFamilia = (totalGrossSalaryBase <= 1819.26 && dependentsCount > 0) ? Math.round((62.15 * dependentsCount) * 100) / 100 : 0;

        // Prêmio de Absenteísmo (Assiduidade)
        let absenteismoAward = 0;
        const absenteismoPeriod = posto?.absenteismoAwardPeriod || "mensal";
        if (posto && posto.absenteismoAwardValue > 0) {
            const minDays = posto.absenteismoMinDays || 0;
            const daysSinceAdmission = Math.floor((windowEnd.getTime() - admissionDateObj.getTime()) / (1000 * 60 * 60 * 24));
            
            // Check experience period (probation limit)
            const meetsExperience = minDays === 0 || daysSinceAdmission >= minDays;

            // Check full month worked
            const isFullMonth = !isAdmittedThisMonth || posto.absenteismoAwardType === "prorrata";

            if (meetsExperience && isFullMonth) {
                let baseValue = posto.absenteismoAwardValue;
                
                // Pro-rata calculation
                if (isAdmittedThisMonth && posto.absenteismoAwardType === "prorrata") {
                    const totalDaysInMonth = new Date(year, month, 0).getDate();
                    const daysWorkedThisMonth = totalDaysInMonth - admissionDateObj.getDate() + 1;
                    baseValue = Math.round(((posto.absenteismoAwardValue / totalDaysInMonth) * daysWorkedThisMonth) * 100) / 100;
                }

                if (absenteismoPeriod === "mensal") {
                    if (faltasCount === 0 && atestadosCount === 0) {
                        absenteismoAward = baseValue;
                    }
                } else if (absenteismoPeriod === "trimestral") {
                    if (!quarterlyFailsSet.has(emp.id)) {
                        absenteismoAward = baseValue;
                    }
                }
            }
        }

        const totalGrossSalary = Math.round((totalGrossSalaryBase + horasExtras50Value + horasExtras100Value + adicionalNoturnoValue + salarioFamilia + ajudaCusto + adicionalViagem) * 100) / 100;

        const benefitInfo = benefitsMap.get(emp.id);

        let vtBaseValue = 0;
        let vtNetValue = 0;
        let vtPayrollDiscount = 0;
        let vtDiscountPercentage = 6.0;

        let vaBaseValue = 0;
        let vaDeductionValue = 0;
        let vaNetValue = 0;
        let vaPayrollDiscount = 0;
        let vaDiscountPercentage = 20.0;

        if (emp.vtOptIn) {
            vtDiscountPercentage = emp.vtDiscountPercentage !== null && emp.vtDiscountPercentage !== undefined
                ? emp.vtDiscountPercentage
                : (posto?.vtDiscountPercentage !== null && posto?.vtDiscountPercentage !== undefined ? posto.vtDiscountPercentage : 6.0);

            if (benefitInfo && ((benefitInfo.vtBaseValue || 0) + (benefitInfo.vtBaseValue2 || 0)) > 0) {
                vtBaseValue = Math.round(((benefitInfo.vtBaseValue || 0) + (benefitInfo.vtBaseValue2 || 0)) * 100) / 100;
            } else {
                const rawVt = emp.valeTransporte > 0 ? emp.valeTransporte : (posto?.valeTransporte || 0);
                vtBaseValue = rawVt > 50 ? rawVt : Math.round((rawVt * 25) * 100) / 100;
            }

            const vtDailyRate = (emp.valeTransporte && emp.valeTransporte > 0)
                ? (emp.valeTransporte > 50 ? Math.round((emp.valeTransporte / 25) * 100) / 100 : emp.valeTransporte)
                : ((posto?.valeTransporte && posto.valeTransporte > 50) ? Math.round((posto.valeTransporte / 25) * 100) / 100 : (posto?.valeTransporte || 12.0));

            const totalVtAbsences = (faltasCount + atestadosCount);
            const vtDeductionValue = Math.round((totalVtAbsences * vtDailyRate) * 100) / 100;
            vtNetValue = Math.max(0, Math.round((vtBaseValue - vtDeductionValue) * 100) / 100);

            // A base do VT (6%) é o salário bruto base deduzido das faltas e DSR (regra padrão da contabilidade/holerite)
            const effectiveSalaryForVt = (isAdmittedThisMonth || daysWorked < totalDaysInMonth)
                ? baseSalary
                : Math.max(0, (emp.salary || initialSalary) - faltaDeduction - dsrDeduction);
            const rawDiscount = Math.round((effectiveSalaryForVt * (vtDiscountPercentage / 100)) * 100) / 100;
            vtPayrollDiscount = Math.min(rawDiscount, vtNetValue > 0 ? vtNetValue : vtBaseValue);
        }

        // VA Calculation: REGRA DE OURO - Atestados NÃO abatem VA, SOMENTE Faltas abatem VA!
        // Atestados abatem VT, mas o colaborador mantém o benefício de VA nos dias de atestado médico.
        vaDiscountPercentage = emp.vaDiscountPercentage !== null && emp.vaDiscountPercentage !== undefined
            ? emp.vaDiscountPercentage
            : (posto?.vaDiscountPercentage !== null && posto?.vaDiscountPercentage !== undefined ? posto.vaDiscountPercentage : 20.0);

        const rawBaseVaValue = (posto?.valeAlimentacao && posto.valeAlimentacao > 0)
            ? posto.valeAlimentacao
            : (emp.valeAlimentacao !== null && emp.valeAlimentacao !== undefined && emp.valeAlimentacao > 0
                ? emp.valeAlimentacao
                : (benefitInfo?.vaBaseValue || 0));

        const baseVaValue = (rawBaseVaValue > 0 && posto?.vaMealsProvidedOnSite) ? 494.00 : rawBaseVaValue;
        vaBaseValue = baseVaValue;

        if (vaBaseValue > 0) {
            const isVaDiario = posto?.vaType === "diario";
            const dailyRateVa = isVaDiario
                ? (emp.valeAlimentacao > 0 && emp.valeAlimentacao <= 50 ? emp.valeAlimentacao : (vaBaseValue / 22))
                : (vaBaseValue / 30);

            // Somente FALTAS (faltasCount) abatem VA. Atestados (atestadosCount) NÃO abatem VA!
            vaDeductionValue = Math.round((faltasCount * dailyRateVa) * 100) / 100;
            vaNetValue = Math.max(0, Math.round((vaBaseValue - vaDeductionValue) * 100) / 100);
            vaPayrollDiscount = Math.round((vaNetValue * (vaDiscountPercentage / 100)) * 100) / 100;
        } else {
            vaBaseValue = 0;
            vaDeductionValue = 0;
            vaNetValue = 0;
            vaPayrollDiscount = 0;
        }

        // Garante: não-optante de VT nunca tem desconto de VT na folha e onde tem ajuda de custo o desconto de VT também sai zerado
        if (!emp.vtOptIn || ajudaCusto > 0) {
            vtPayrollDiscount = 0;
            vtDiscountPercentage = 0;
            if (!emp.vtOptIn) {
                vtBaseValue = 0;
                vtNetValue = 0;
            }
        }

        // Progressive INSS calculation
        const inssBase = Math.max(0, (totalGrossSalaryBase + horasExtras50Value + horasExtras100Value + adicionalNoturnoValue) - faltaDeduction - dsrDeduction - atrasosDeduction);
        const inssDeduction = calculateINSS(inssBase);

        // Progressive IRRF calculation
        const irrfBaseA = Math.max(0, inssBase - inssDeduction);
        const irrfBaseB = Math.max(0, inssBase - 564.80); // simplified deduction
        const irrfBase = Math.min(irrfBaseA, irrfBaseB);
        const irrfDeduction = calculateIRRF(irrfBase);

        const totalDeductions = Math.round((faltaDeduction + dsrDeduction + atrasosDeduction + vtPayrollDiscount + vaPayrollDiscount + inssDeduction + irrfDeduction + diversosDescontos + emprestimos + convenios + sindicato) * 100) / 100;
        const netSalary = Math.max(0, Math.round((totalGrossSalary - totalDeductions) * 100) / 100);

        const excludedFromPayroll = Boolean(monthlyAdj.excludedFromPayroll);

        let finalBaseSalary = baseSalary;
        let finalInsalubridade = insalubridade;
        let finalPericulosidade = periculosidade;
        let finalGratificacao = gratificacao;
        let finalOutrosAdicionais = outrosAdicionais;
        let finalTotalGrossSalary = totalGrossSalary;
        let finalTotalDeductions = totalDeductions;
        let finalNetSalary = netSalary;

        if (excludedFromPayroll) {
            finalBaseSalary = 0;
            finalInsalubridade = 0;
            finalPericulosidade = 0;
            finalGratificacao = 0;
            finalOutrosAdicionais = 0;
            finalTotalGrossSalary = 0;
            finalTotalDeductions = 0;
            finalNetSalary = 0;
            const resNota = "Removido da folha mensal — verbas quitadas na Rescisão (TRCT)";
            observacoes = observacoes ? `${observacoes} | ${resNota}` : resNota;
        }

        return {
            employeeId: emp.id,
            employeeName: emp.name,
            employeeCpf: emp.cpf,
            companyName,
            clientName,
            hasInssRetention,
            postoName,
            workload: effectiveWorkload,
            dailyShiftHours,
            baseSalary: finalBaseSalary,
            insalubridade: finalInsalubridade,
            periculosidade: finalPericulosidade,
            gratificacao: finalGratificacao,
            outrosAdicionais: finalOutrosAdicionais,
            totalGrossSalary: finalTotalGrossSalary,
            faltasCount,
            faltasHours,
            atestadosCount,
            occurrencesList,
            faltaDeduction,
            dsrDeductionsCount,
            dsrHours,
            dsrDeduction,
            vtBaseValue,
            vtNetValue,
            vtPayrollDiscount,
            vtDiscountPercentage,
            vaBaseValue,
            vaDeductionValue,
            vaNetValue,
            vaPayrollDiscount,
            vaDiscountPercentage,
            inssDeduction,
            irrfDeduction,
            ajudaCusto,
            adicionalViagem,
            adicionalSobreaviso,
            dependentsCount,
            salarioFamilia,
            absenteismoAward,
            atrasosHours,
            atrasosDeduction,
            extras50Hours,
            horasExtras50Value,
            extras100Hours,
            horasExtras100Value,
            adicionalNoturnoHours,
            adicionalNoturnoValue,
            diversosDescontos,
            emprestimos,
            convenios,
            sindicato,
            hourlyRate: Math.round(hourlyRate * 100) / 100,
            observacoes,
            fieldNotes,
            totalDeductions: finalTotalDeductions,
            netSalary: finalNetSalary,
            isAdmittedThisMonth,
            admissionDate: new Date(emp.admissionDate).toLocaleDateString('pt-BR'),
            daysWorked,
            totalDaysInMonth,
            originalSalary: emp.salary || initialSalary || 0,
            situationName: (emp.situation?.name?.toLowerCase() === 'férias' && vacationDaysInMonth === 0) ? "Ativo" : (emp.situation?.name || "Ativo"),
            situationColor: (emp.situation?.name?.toLowerCase() === 'férias' && vacationDaysInMonth === 0) ? "#10b981" : (emp.situation?.color || undefined),
            vacationDays: vacationDaysInMonth,
            vacationDatesStr,
            isDismissalProcess,
            lastWorkingDay: lastWorkingDayStr || null,
            paymentDeadline: dismissalProc?.paymentDeadline || null,
            excludedFromPayroll,
            vtOptIn: emp.vtOptIn || false,
            monthlyAdjustmentsCreatedBy: monthlyAdj.createdByName || null,
            monthlyAdjustmentsCreatedAt: monthlyAdj.createdAt || null,
            monthlyAdjustmentsUpdatedBy: monthlyAdj.updatedByName || null,
            monthlyAdjustmentsUpdatedAt: monthlyAdj.updatedAt || null
        };
    });

    return { items, currentUserId: user?.id || null };
}

function calculateINSS(inssBase: number): number {
    if (inssBase <= 0) return 0;
    const limits = [1412.00, 2666.68, 4000.03, 7786.02];
    const rates = [0.075, 0.09, 0.12, 0.14];
    
    let inss = 0;
    let prevLimit = 0;
    
    for (let i = 0; i < limits.length; i++) {
        const limit = limits[i];
        const rate = rates[i];
        
        if (inssBase > limit) {
            inss += (limit - prevLimit) * rate;
            prevLimit = limit;
        } else {
            inss += (inssBase - prevLimit) * rate;
            return Math.round(inss * 100) / 100;
        }
    }
    
    return 908.86;
}

function calculateIRRF(irrfBase: number): number {
    if (irrfBase <= 2259.20) return 0;
    
    let rate = 0;
    let deduction = 0;
    
    if (irrfBase <= 2826.65) {
        rate = 0.075;
        deduction = 169.44;
    } else if (irrfBase <= 3751.05) {
        rate = 0.15;
        deduction = 381.44;
    } else if (irrfBase <= 4664.68) {
        rate = 0.225;
        deduction = 662.77;
    } else {
        rate = 0.275;
        deduction = 896.00;
    }
    
    const irrf = (irrfBase * rate) - deduction;
    return irrf > 0 ? Math.round(irrf * 100) / 100 : 0;
}

export interface InstallmentPlan {
    totalInstallments: number;
    mode: 'divide' | 'repeat';
    totalValue?: number;
    installmentValue: number;
}

function formatCombinedNotes(fieldNotes: Record<string, string>): string {
    const labels: Record<string, string> = {
        geral: "Nota Geral",
        emprestimos: "Empréstimos",
        diversos: "Descontos Diversos",
        ajudaCusto: "Ajuda de Custo",
        convenios: "Convênios",
        sindicato: "Sindicato",
        extras50: "H. Extras 50%",
        extras100: "H. Extras 100%",
        noturnas: "Adic. Noturno"
    };
    return Object.entries(fieldNotes || {})
        .filter(([_, n]) => !!n && typeof n === "string" && n.trim().length > 0)
        .map(([k, n]) => `${labels[k] || k}: ${n.trim()}`)
        .join(" | ");
}

export async function updateMonthlyDeductions(
    employeeId: string, 
    year: number, 
    month: number, 
    diversosDescontos: number, 
    emprestimos: number,
    extras50Hours: number,
    extras100Hours: number,
    adicionalNoturnoHours: number,
    convenios: number,
    sindicato: number,
    ajudaCusto: number,
    observacoes: string = "",
    fieldNotes: Record<string, string> = {},
    installments: Record<string, InstallmentPlan> = {}
) {
    const user = await getCurrentUser();
    if (!user) throw new Error("Não autorizado");

    const activeNotes = { ...fieldNotes };

    // Support standalone general note passed in observacoes or fieldNotes.geral
    if (observacoes?.trim() && !activeNotes.geral) {
        activeNotes.geral = observacoes.trim();
    }

    // Format current month notes with installment tag if installment is active
    for (const [field, inst] of Object.entries(installments)) {
        if (inst && inst.totalInstallments > 1) {
            const baseNote = (activeNotes[field] || "").replace(/ \(Parcela \d+\/\d+\)/g, "").trim();
            activeNotes[field] = baseNote 
                ? `${baseNote} (Parcela 1/${inst.totalInstallments})` 
                : `Parcela 1/${inst.totalInstallments}`;
        }
    }

    // Clean empty/whitespace-only notes
    const cleanActiveNotes: Record<string, string> = {};
    for (const [k, v] of Object.entries(activeNotes)) {
        if (v && typeof v === "string" && v.trim().length > 0) {
            cleanActiveNotes[k] = v.trim();
        }
    }

    const finalObservacoes = formatCombinedNotes(cleanActiveNotes) || observacoes?.trim() || "";

    // 1. Save standard hours fields into EmployeeMonthlyCalculus for current month
    const roundedExtras50 = Math.round((extras50Hours || 0) * 100) / 100;
    const roundedExtras100 = Math.round((extras100Hours || 0) * 100) / 100;
    const roundedNoturno = Math.round((adicionalNoturnoHours || 0) * 100) / 100;
    const roundedDiversos = Math.round((diversosDescontos || 0) * 100) / 100;
    const roundedEmprestimos = Math.round((emprestimos || 0) * 100) / 100;

    await prisma.employeeMonthlyCalculus.upsert({
        where: {
            employeeId_year_month: { employeeId, year, month }
        },
        create: {
            employeeId,
            year,
            month,
            diversosDescontos: roundedDiversos,
            emprestimos: roundedEmprestimos,
            extras50Hours: roundedExtras50,
            extras100Hours: roundedExtras100,
            adicionalNoturnoHours: roundedNoturno
        },
        update: {
            diversosDescontos: roundedDiversos,
            emprestimos: roundedEmprestimos,
            extras50Hours: roundedExtras50,
            extras100Hours: roundedExtras100,
            adicionalNoturnoHours: roundedNoturno
        }
    });

    // 2. Save into Employee.extraFields.monthlyAdjustments
    const emp = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (emp) {
        const extra = (emp.extraFields as any) || {};
        const monthlyAdjustments = { ...(extra.monthlyAdjustments || {}) };
        const prevMonthAdj = monthlyAdjustments[`${year}-${month}`] || {};
        const creatorName = prevMonthAdj.createdByName || user.name || user.email || "Sistema";
        const creatorId = prevMonthAdj.createdById || user.id;
        const createdDate = prevMonthAdj.createdAt || new Date().toISOString();

        monthlyAdjustments[`${year}-${month}`] = {
            ...prevMonthAdj,
            convenios,
            sindicato,
            ajudaCusto,
            fieldNotes: cleanActiveNotes,
            observacoes: finalObservacoes,
            createdByName: creatorName,
            createdById: creatorId,
            createdAt: createdDate,
            updatedByName: user.name || user.email || "Sistema",
            updatedById: user.id,
            updatedAt: new Date().toISOString()
        };

        // 3. Process future installments if any
        for (const [field, inst] of Object.entries(installments)) {
            if (inst && inst.totalInstallments > 1) {
                const total = inst.totalInstallments;
                const monthlyVal = inst.installmentValue;
                const baseNote = (fieldNotes[field] || "").replace(/ \(Parcela \d+\/\d+\)/g, "").trim();

                for (let i = 1; i < total; i++) {
                    let futureMonth = month + i;
                    let futureYear = year;
                    while (futureMonth > 12) {
                        futureMonth -= 12;
                        futureYear += 1;
                    }
                    const futureKey = `${futureYear}-${futureMonth}`;

                    // Update EmployeeMonthlyCalculus for future month if field is emprestimos or diversos
                    if (field === "emprestimos" || field === "diversos") {
                        await prisma.employeeMonthlyCalculus.upsert({
                            where: {
                                employeeId_year_month: { employeeId, year: futureYear, month: futureMonth }
                            },
                            create: {
                                employeeId,
                                year: futureYear,
                                month: futureMonth,
                                emprestimos: field === "emprestimos" ? monthlyVal : 0,
                                diversosDescontos: field === "diversos" ? monthlyVal : 0
                            },
                            update: {
                                ...(field === "emprestimos" ? { emprestimos: monthlyVal } : {}),
                                ...(field === "diversos" ? { diversosDescontos: monthlyVal } : {})
                            }
                        });
                    }

                    // Update monthlyAdjustments for future month
                    if (!monthlyAdjustments[futureKey]) {
                        monthlyAdjustments[futureKey] = {};
                    }
                    if (!monthlyAdjustments[futureKey].fieldNotes) {
                        monthlyAdjustments[futureKey].fieldNotes = {};
                    }

                    if (field === "ajudaCusto") monthlyAdjustments[futureKey].ajudaCusto = monthlyVal;
                    if (field === "convenios") monthlyAdjustments[futureKey].convenios = monthlyVal;
                    if (field === "sindicato") monthlyAdjustments[futureKey].sindicato = monthlyVal;

                    const noteText = baseNote 
                        ? `${baseNote} (Parcela ${i + 1}/${total})` 
                        : `Parcela ${i + 1}/${total}`;
                    monthlyAdjustments[futureKey].fieldNotes[field] = noteText;
                    monthlyAdjustments[futureKey].observacoes = formatCombinedNotes(monthlyAdjustments[futureKey].fieldNotes);
                }
            }
        }

        await prisma.employee.update({
            where: { id: employeeId },
            data: {
                extraFields: {
                    ...extra,
                    monthlyAdjustments
                }
            }
        });
    }

    revalidatePath("/admin/payroll-preview");
    return { success: true };
}

export interface SecullumImportRow {
    employeeIdentifier: string; // CPF, RE/NumeroFolha, or Full Name
    adicionalNoturnoHours: number;
    extras50Hours: number;
    extras100Hours: number;
    atrasosHours: number;
}

export async function importPayrollSecullumCalculations(
    year: number,
    month: number,
    rows: SecullumImportRow[],
    companyNameOrId?: string
) {
    const user = await getCurrentUser();
    if (!user) throw new Error("Não autorizado.");

    const whereClause: any = {};
    if (companyNameOrId && companyNameOrId !== "all") {
        whereClause.OR = [
            { companyId: companyNameOrId },
            { company: { name: companyNameOrId } }
        ];
    }

    const dbEmployees = await prisma.employee.findMany({
        where: whereClause,
        select: { id: true, name: true, cpf: true }
    });

    function normalizeName(name: string) {
        return name
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9\s]/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    let updatedCount = 0;

    for (const row of rows) {
        const rawId = (row.employeeIdentifier || "").trim();
        const cleanCpf = rawId.replace(/\D/g, "");
        const normName = normalizeName(rawId);

        let employee = null;

        // 1. Try matching by CPF if valid
        if (cleanCpf.length === 11) {
            employee = dbEmployees.find(e => e.cpf && e.cpf.replace(/\D/g, "") === cleanCpf);
        }

        // 2. Try matching by normalized full name
        if (!employee) {
            employee = dbEmployees.find(e => normalizeName(e.name) === normName);
        }

        // 3. Try matching by partial name (first 2 words + last word)
        if (!employee) {
            const parts = normName.split(" ");
            if (parts.length >= 2) {
                employee = dbEmployees.find(e => {
                    const eNorm = normalizeName(e.name);
                    return eNorm.startsWith(parts[0]) && eNorm.includes(parts[parts.length - 1]);
                });
            }
        }

        if (employee) {
            const roundedNoturno = Math.round((row.adicionalNoturnoHours || 0) * 100) / 100;
            const rounded50 = Math.round((row.extras50Hours || 0) * 100) / 100;
            const rounded100 = Math.round((row.extras100Hours || 0) * 100) / 100;
            const roundedAtrasos = Math.round((row.atrasosHours || 0) * 100) / 100;

            await prisma.employeeMonthlyCalculus.upsert({
                where: {
                    employeeId_year_month: {
                        employeeId: employee.id,
                        year,
                        month
                    }
                },
                update: {
                    adicionalNoturnoHours: roundedNoturno,
                    extras50Hours: rounded50,
                    extras100Hours: rounded100,
                    atrasosHours: roundedAtrasos
                },
                create: {
                    employeeId: employee.id,
                    year,
                    month,
                    adicionalNoturnoHours: roundedNoturno,
                    extras50Hours: rounded50,
                    extras100Hours: rounded100,
                    atrasosHours: roundedAtrasos
                }
            });
            updatedCount++;
        }
    }

    revalidatePath("/admin/payroll-preview");
    return { success: true, updatedCount, totalProcessed: rows.length };
}

export async function togglePayrollInclusion(
    employeeId: string,
    year: number,
    month: number,
    excluded: boolean
) {
    const user = await getCurrentUser();
    if (!user) throw new Error("Não autorizado.");

    const emp = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: { id: true, extraFields: true }
    });
    if (!emp) throw new Error("Colaborador não encontrado.");

    const extraFields = (emp.extraFields as any) || {};
    const monthlyAdjustments = extraFields.monthlyAdjustments || {};
    const key = `${year}-${month}`;
    const currentAdj = monthlyAdjustments[key] || {};

    monthlyAdjustments[key] = {
        ...currentAdj,
        excludedFromPayroll: excluded
    };

    await prisma.employee.update({
        where: { id: employeeId },
        data: {
            extraFields: {
                ...extraFields,
                monthlyAdjustments
            }
        }
    });

    revalidatePath("/admin/payroll-preview");
    return { success: true, excluded };
}

