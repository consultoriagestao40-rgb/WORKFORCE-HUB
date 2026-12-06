import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const statusParam = searchParams.get("status")?.trim();

        const where: any = {};
        if (statusParam) {
            const norm = statusParam.toLowerCase();
            if (norm === "ativo" || norm === "ativos") {
                where.status = { equals: "Ativo", mode: "insensitive" };
                where.OR = [
                    { situationId: null },
                    { situation: { name: { notIn: ["Desligado", "Demitido"] } } }
                ];
            } else {
                where.OR = [
                    { status: { equals: statusParam, mode: "insensitive" } },
                    { situation: { name: { equals: statusParam, mode: "insensitive" } } }
                ];
            }
        }

        const employees = await prisma.employee.findMany({
            where,
            select: {
                id: true,
                name: true,
                cpf: true,
                status: true,
                admissionDate: true,
                salary: true,
                insalubridade: true,
                extraFields: true,
                company: { select: { name: true } },
                role: { select: { name: true } },
                situation: { select: { name: true } },
                assignments: {
                    where: { endDate: null },
                    select: {
                        posto: {
                            select: {
                                schedule: true,
                                baseSalary: true,
                                insalubridade: true,
                                isNightShift: true,
                                role: { select: { name: true } },
                                client: {
                                    select: {
                                        name: true,
                                        company: { select: { name: true } }
                                    }
                                }
                            }
                        },
                        originPosto: {
                            select: {
                                schedule: true,
                                baseSalary: true,
                                insalubridade: true,
                                isNightShift: true,
                                role: { select: { name: true } },
                                client: {
                                    select: {
                                        name: true,
                                        company: { select: { name: true } }
                                    }
                                }
                            }
                        }
                    },
                    orderBy: { startDate: "desc" },
                    take: 1
                }
            },
            orderBy: { name: "asc" }
        });

        const data = employees.map(emp => {
            const activeAsg = emp.assignments[0];
            const activePosto =
                activeAsg?.posto?.client?.name === "ROTATIVO" && activeAsg?.originPosto
                    ? activeAsg.originPosto
                    : activeAsg?.posto || null;

            const ef = (emp.extraFields as Record<string, any>) || {};
            const secullumId =
                ef.secullumId ??
                ef.secullum_id ??
                ef.numeroFolha ??
                ef.matricula ??
                null;

            return {
                id: emp.id,
                name: emp.name,
                cpf: emp.cpf,
                status: emp.situation?.name || emp.status,
                company: emp.company?.name || activePosto?.client?.company?.name || null,
                site_name: activePosto?.client?.name || null,
                post_role: activePosto?.role?.name || emp.role?.name || null,
                schedule: activePosto?.schedule || null,
                admission_date: emp.admissionDate ? emp.admissionDate.toISOString().slice(0, 10) : null,
                base_salary: emp.salary > 0 ? emp.salary : (activePosto?.baseSalary || 0),
                insalubridade: emp.salary > 0 ? emp.insalubridade : (activePosto?.insalubridade || 0),
                is_night_shift: Boolean(activePosto?.isNightShift),
                secullum_id: secullumId !== null ? String(secullumId) : null
            };
        });

        return NextResponse.json(
            {
                count: data.length,
                status_filter: statusParam || null,
                employees: data
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/employees] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to fetch employees" },
            { status: 500 }
        );
    }
}
