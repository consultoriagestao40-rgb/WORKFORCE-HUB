import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const clients = await prisma.client.findMany({
            select: {
                id: true,
                name: true,
                isActive: true,
                hasInssRetention: true,
                company: { select: { name: true } },
                accountManager: { select: { name: true } },
                postos: {
                    select: {
                        id: true,
                        schedule: true,
                        startTime: true,
                        endTime: true,
                        requiredWorkload: true,
                        baseSalary: true,
                        insalubridade: true,
                        periculosidade: true,
                        isNightShift: true,
                        valeAlimentacao: true,
                        outrosAdicionais: true,
                        valeTransporte: true,
                        valeTransporte2: true,
                        status: true,
                        role: { select: { name: true } }
                    },
                    orderBy: { createdAt: "asc" }
                }
            },
            orderBy: { name: "asc" }
        });

        const data = clients.map(client => ({
            company: client.company?.name || null,
            site_name: client.name,
            account_manager: client.accountManager?.name || null,
            status: client.isActive ? "ATIVO" : "INATIVO",
            inss_retention: Boolean(client.hasInssRetention),
            posts: client.postos.map(p => ({
                post_id: p.id,
                role: p.role?.name || null,
                schedule: p.schedule,
                start_time: p.startTime,
                end_time: p.endTime,
                monthly_hours: p.requiredWorkload,
                base_salary: p.baseSalary,
                insalubridade: p.insalubridade,
                periculosidade: p.periculosidade,
                is_night_shift: Boolean(p.isNightShift),
                va_amount: p.valeAlimentacao,
                assiduidade_va: p.outrosAdicionais,
                vt1_amount: p.valeTransporte,
                vt2_amount: p.valeTransporte2
            }))
        }));

        return NextResponse.json(
            {
                count: data.length,
                clients: data
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/clients-posts] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to fetch clients and posts" },
            { status: 500 }
        );
    }
}
