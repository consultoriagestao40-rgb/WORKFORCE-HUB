import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAgentApiKey } from "@/lib/agent-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
    const authError = verifyAgentApiKey(request);
    if (authError) return authError;

    try {
        const { searchParams } = new URL(request.url);
        const groupIdParam = searchParams.get("groupId")?.trim();
        const limitRaw = parseInt(searchParams.get("limit") || "30", 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 30;

        const where: any = {};
        if (groupIdParam) {
            const baseId = groupIdParam
                .replace(/@g\.us$/i, "")
                .replace(/-group$/i, "")
                .trim();

            where.OR = [
                { groupId: groupIdParam },
                { groupId: `${baseId}-group` },
                { groupId: `${baseId}@g.us` },
                { groupId: { startsWith: baseId } }
            ];
        }

        const rows = await prisma.whatsAppIncomingMessage.findMany({
            where,
            select: {
                id: true,
                groupId: true,
                groupName: true,
                isGroup: true,
                isFromMe: true,
                senderPhone: true,
                senderName: true,
                messageType: true,
                text: true,
                timestamp: true
            },
            orderBy: { timestamp: "desc" },
            take: limit
        });

        const messages = rows.map(m => ({
            id: m.id,
            group_id: m.groupId,
            group_name: m.groupName,
            is_group: m.isGroup,
            is_from_me: m.isFromMe,
            sender_phone: m.senderPhone,
            sender_name: m.senderName,
            message_type: m.messageType,
            text: m.text,
            timestamp: m.timestamp.toISOString()
        }));

        return NextResponse.json(
            {
                count: messages.length,
                group_id_filter: groupIdParam || null,
                limit,
                messages
            },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (err: any) {
        console.error("[GET /api/agent/whatsapp-messages] Error:", err?.message);
        return NextResponse.json(
            { error: "Failed to fetch WhatsApp messages" },
            { status: 500 }
        );
    }
}
