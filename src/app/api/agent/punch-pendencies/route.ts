import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey, isValidIsoDate, getDefaultPunchCompetenceRange } from "@/lib/agent-auth";
import { scanPunchInconsistencies } from "@/actions/punch-inconsistencies";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const defaultRange = getDefaultPunchCompetenceRange();
        const startDate = isValidIsoDate(searchParams.get("startDate"))
            ? searchParams.get("startDate")!
            : defaultRange.startDate;
        const endDate = isValidIsoDate(searchParams.get("endDate"))
            ? searchParams.get("endDate")!
            : defaultRange.endDate;

        const rangeStart = new Date(`${startDate}T00:00:00.000Z`);
        const rangeEnd = new Date(`${endDate}T23:59:59.999Z`);

        const [scanRes, adjustments] = await Promise.all([
            scanPunchInconsistencies({ startDate, endDate, bypassAuth: true }).catch(err => {
                console.error("[GET /api/agent/punch-pendencies] Secullum scan error:", err?.message);
                return { success: false, message: "Secullum scan unavailable", rows: [], unmatched: 0 };
            }),
            prisma.attendancePunchAdjustment.findMany({
                where: {
                    date: { gte: rangeStart, lte: rangeEnd }
                },
                select: {
                    id: true,
                    code: true,
                    date: true,
                    punchType: true,
                    expectedTime: true,
                    requestedTime: true,
                    punchScope: true,
                    secullumReasonName: true,
                    notes: true,
                    status: true,
                    requestedByName: true,
                    employee: { select: { name: true } },
                    client: {
                        select: {
                            name: true,
                            accountManager: { select: { name: true } }
                        }
                    },
                    posto: {
                        select: {
                            client: {
                                select: {
                                    name: true,
                                    accountManager: { select: { name: true } }
                                }
                            }
                        }
                    }
                },
                orderBy: [{ date: "desc" }, { createdAt: "desc" }]
            })
        ]);

        const inconsistencies = (scanRes.rows || []).map(row => ({
            key: row.key,
            date: row.date,
            employee_id: row.employeeId,
            employee_name: row.employeeName,
            site_name: row.clientName || null,
            post_role: row.postoName || null,
            manager: row.managerName || null,
            kind: row.kind,
            status: row.status,
            pending: row.pending,
            pending_kind: row.pendingKind,
            expected_punches: row.expected,
            actual_punches: row.actual,
            missing_columns: row.missing,
            adjustment_code: row.adjustment?.code || null,
            adjustment_status: row.adjustment?.status || null
        }));

        const adjustmentQueue = adjustments.map(adj => {
            const siteName = adj.client?.name || adj.posto?.client?.name || null;
            const manager =
                adj.client?.accountManager?.name ||
                adj.posto?.client?.accountManager?.name ||
                adj.requestedByName ||
                null;

            return {
                id: adj.id,
                code: adj.code,
                date: adj.date.toISOString().slice(0, 10),
                employee_name: adj.employee?.name || null,
                site_name: siteName,
                manager,
                status: adj.status,
                type: adj.punchScope || adj.punchType,
                requested_punches: adj.requestedTime || adj.expectedTime || null,
                reason: adj.secullumReasonName || adj.notes || null
            };
        });

        return NextResponse.json(
            {
                period: { startDate, endDate },
                secullum_scan_ok: Boolean(scanRes.success),
                inconsistencies_count: inconsistencies.length,
                adjustments_count: adjustmentQueue.length,
                inconsistencies,
                adjustments: adjustmentQueue
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/punch-pendencies] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to fetch punch pendencies" },
            { status: 500 }
        );
    }
}
