import crypto from "crypto";
import { NextResponse } from "next/server";
import { spDateParts } from "@/lib/punch-time";

/**
 * Valida o header `x-api-key` contra `process.env.AGENT_API_KEY` usando comparação em tempo constante.
 * Retorna `NextResponse` (401 Unauthorized) se inválido/ausente, ou `null` se autorizado.
 */
export function verifyAgentApiKey(request: Request): NextResponse | null {
    const expectedKey = process.env.AGENT_API_KEY?.trim();
    const providedKey = request.headers.get("x-api-key")?.trim();

    if (!expectedKey || !providedKey) {
        return NextResponse.json(
            { error: "Unauthorized" },
            { status: 401, headers: { "Cache-Control": "no-store" } }
        );
    }

    const expectedBuf = Buffer.from(expectedKey, "utf8");
    const providedBuf = Buffer.from(providedKey, "utf8");

    if (
        expectedBuf.length !== providedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
        return NextResponse.json(
            { error: "Unauthorized" },
            { status: 401, headers: { "Cache-Control": "no-store" } }
        );
    }

    return null;
}

/**
 * Valida string YYYY-MM-DD.
 */
export function isValidIsoDate(val: string | null): val is string {
    return Boolean(val && /^\d{4}-\d{2}-\d{2}$/.test(val));
}

/**
 * Retorna o período padrão de competência de ponto (dia 21 do mês anterior até dia 20 do mês atual/seguinte),
 * baseado na data atual de São Paulo.
 */
export function getDefaultPunchCompetenceRange(): { startDate: string; endDate: string } {
    const { dateStr } = spDateParts(new Date());
    const [year, month, day] = dateStr.split("-").map(Number);

    // Se hoje >= 21, competência corrente vai de dia 21 deste mês até dia 20 do próximo mês
    // Se hoje <= 20, competência corrente vai de dia 21 do mês anterior até dia 20 deste mês
    let startYear = year;
    let startMonth = month;
    let endYear = year;
    let endMonth = month;

    if (day >= 21) {
        endMonth = month + 1;
        if (endMonth > 12) {
            endMonth = 1;
            endYear += 1;
        }
    } else {
        startMonth = month - 1;
        if (startMonth <= 0) {
            startMonth = 12;
            startYear -= 1;
        }
    }

    const startDate = `${startYear}-${String(startMonth).padStart(2, "0")}-21`;
    const endDate = `${endYear}-${String(endMonth).padStart(2, "0")}-20`;
    return { startDate, endDate };
}
