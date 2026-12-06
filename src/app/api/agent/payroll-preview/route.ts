import { NextResponse } from "next/server";
import { verifyAgentApiKey } from "@/lib/agent-auth";
import { getPayrollPreview } from "@/actions/payroll";
import { formatDecimalHoursToHHMM } from "@/lib/payroll";
import { spDateParts } from "@/lib/punch-time";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const competenceParam = searchParams.get("competence")?.trim();

        let year: number;
        let month: number;

        if (competenceParam && /^\d{4}-\d{2}$/.test(competenceParam)) {
            const [yStr, mStr] = competenceParam.split("-");
            year = parseInt(yStr, 10);
            month = parseInt(mStr, 10);
            if (month < 1 || month > 12) {
                return NextResponse.json(
                    { error: "Invalid competence format. Expected YYYY-MM." },
                    { status: 400 }
                );
            }
        } else {
            const { dateStr } = spDateParts(new Date());
            const [spYear, spMonth, spDay] = dateStr.split("-").map(Number);
            year = spYear;
            month = spMonth;
            // Até dia 6 do mês, competência padrão de fechamento é o mês anterior
            if (spDay < 7) {
                month -= 1;
                if (month <= 0) {
                    month = 12;
                    year -= 1;
                }
            }
        }

        const preview = await getPayrollPreview(year, month, undefined, true);
        const items = preview?.items || [];

        const data = items.map(item => {
            const absencesDates = (item.occurrencesList || [])
                .filter(o => o.rawType === "FALTA" || o.rawType === "FALTA_INJUSTIFICADA")
                .map(o => o.date);

            return {
                employee_name: item.employeeName,
                cpf: item.employeeCpf,
                company: item.companyName,
                absences_days: item.faltasCount,
                absences_dates: absencesDates,
                dsr_days: item.dsrDeductionsCount,
                delays_hours: item.atrasosHours,
                overtime_50: item.extras50Hours,
                overtime_100: item.extras100Hours,
                night_hours: item.adicionalNoturnoHours,
                insalubridade: item.insalubridade,
                other_events: {
                    absences_hours_hhmm: formatDecimalHoursToHHMM(item.faltasHours),
                    dsr_hours_hhmm: formatDecimalHoursToHHMM(item.dsrHours),
                    delays_hours_hhmm: formatDecimalHoursToHHMM(item.atrasosHours),
                    night_hours_hhmm: formatDecimalHoursToHHMM(item.adicionalNoturnoHours),
                    periculosidade: item.periculosidade,
                    gratificacao: item.gratificacao,
                    ajuda_custo: item.ajudaCusto,
                    adicional_viagem: item.adicionalViagem,
                    adicional_sobreaviso: item.adicionalSobreaviso,
                    premio_assiduidade: item.absenteismoAward,
                    va_payroll_discount: item.vaPayrollDiscount,
                    vt_payroll_discount: item.vtPayrollDiscount,
                    emprestimos: item.emprestimos,
                    convenios: item.convenios,
                    sindicato: item.sindicato,
                    diversos_descontos: item.diversosDescontos,
                    atestados_days: item.atestadosCount,
                    vacation_days: item.vacationDays,
                    excluded_from_payroll: Boolean(item.excludedFromPayroll),
                    observacoes: item.observacoes || null
                }
            };
        });

        const competenceStr = `${year}-${String(month).padStart(2, "0")}`;

        return NextResponse.json(
            {
                competence: competenceStr,
                count: data.length,
                items: data
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/payroll-preview] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to compute payroll preview" },
            { status: 500 }
        );
    }
}
