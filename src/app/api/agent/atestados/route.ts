import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey, isValidIsoDate } from "@/lib/agent-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const startDateParam = searchParams.get("startDate");
        const endDateParam = searchParams.get("endDate");
        const statusParam = searchParams.get("status")?.trim();

        const where: any = {};

        if (statusParam) {
            where.status = { equals: statusParam, mode: "insensitive" };
        }

        if (isValidIsoDate(startDateParam) && isValidIsoDate(endDateParam)) {
            const start = new Date(`${startDateParam}T00:00:00.000Z`);
            const end = new Date(`${endDateParam}T23:59:59.999Z`);
            where.AND = [
                { startDate: { lte: end } },
                { endDate: { gte: start } }
            ];
        } else if (isValidIsoDate(startDateParam)) {
            where.endDate = { gte: new Date(`${startDateParam}T00:00:00.000Z`) };
        } else if (isValidIsoDate(endDateParam)) {
            where.startDate = { lte: new Date(`${endDateParam}T23:59:59.999Z`) };
        }

        const certificates = await prisma.medicalCertificate.findMany({
            where,
            select: {
                id: true,
                extractedName: true,
                employeeName: true,
                cpf: true,
                startDate: true,
                endDate: true,
                daysCount: true,
                cid: true,
                doctorName: true,
                doctorCrm: true,
                status: true,
                source: true,
                createdAt: true,
                documentUrl: true,
                employee: {
                    select: {
                        name: true,
                        cpf: true,
                        company: { select: { name: true } },
                        assignments: {
                            where: { endDate: null },
                            select: {
                                posto: {
                                    select: {
                                        client: { select: { company: { select: { name: true } } } }
                                    }
                                }
                            },
                            take: 1
                        }
                    }
                }
            },
            orderBy: { createdAt: "desc" }
        });

        const data = certificates.map(c => ({
            id: c.id,
            employee_name: c.employeeName || c.employee?.name || c.extractedName,
            cpf: c.cpf || c.employee?.cpf || null,
            company:
                c.employee?.company?.name ||
                c.employee?.assignments?.[0]?.posto?.client?.company?.name ||
                null,
            start_date: c.startDate.toISOString().slice(0, 10),
            end_date: c.endDate.toISOString().slice(0, 10),
            days: c.daysCount,
            cid: c.cid || null,
            doctor_name: c.doctorName || null,
            crm: c.doctorCrm || null,
            status: c.status,
            origin: c.source,
            created_at: c.createdAt.toISOString(),
            document_url: c.documentUrl
        }));

        return NextResponse.json(
            {
                count: data.length,
                filters: {
                    startDate: isValidIsoDate(startDateParam) ? startDateParam : null,
                    endDate: isValidIsoDate(endDateParam) ? endDateParam : null,
                    status: statusParam || null
                },
                atestados: data
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/atestados] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to fetch medical certificates" },
            { status: 500 }
        );
    }
}
