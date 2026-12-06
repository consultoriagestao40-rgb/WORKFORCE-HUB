import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { processWhatsAppMedicalCertificate } from "@/lib/medical-ocr";

const ZAPI_INSTANCE_ID = process.env.ZAPI_INSTANCE_ID || "3F1993DFB59E83474F059E648AE68DF9";
const ZAPI_TOKEN = process.env.ZAPI_TOKEN || "81087A6B5C1CAB8AAAC801C4";
const ZAPI_CLIENT_TOKEN = process.env.ZAPI_CLIENT_TOKEN || "F5c1b8f27f6b049c98c4e779d00f67552S";

async function fetchZapiProfilePic(phone: string): Promise<string | null> {
    try {
        const cleanPhone = phone.replace(/\D/g, "");
        const finalPhone = cleanPhone.startsWith("55") ? cleanPhone : `55${cleanPhone}`;
        const url = `https://api.z-api.io/instances/${ZAPI_INSTANCE_ID}/token/${ZAPI_TOKEN}/profile-picture?phone=${finalPhone}`;
        const res = await fetch(url, {
            headers: { "Content-Type": "application/json", "Client-Token": ZAPI_CLIENT_TOKEN },
            next: { revalidate: 0 }
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.link && data.link !== "null") return data.link;
        return data.profilePictureUrl || data.picture || data.url || null;
    } catch {
        return null;
    }
}


const lidCache = new Map<string, string>();
let lastLidSync = 0;

async function resolveLidToPhone(phoneOrLid: string): Promise<string> {
    const clean = phoneOrLid.replace(/\D/g, "");
    if (!clean) return clean;
    if (clean.startsWith("120363") || (clean.startsWith("55") && clean.length <= 13)) {
        return clean;
    }

    if (lidCache.has(clean)) {
        return lidCache.get(clean)!;
    }

    const now = Date.now();
    if (now - lastLidSync > 60000) {
        lastLidSync = now;
        try {
            for (let page = 1; page <= 5; page++) {
                const res = await fetch(`https://api.z-api.io/instances/${ZAPI_INSTANCE_ID}/token/${ZAPI_TOKEN}/chats?page=${page}&pageSize=100`, {
                    headers: { "Content-Type": "application/json", "Client-Token": ZAPI_CLIENT_TOKEN },
                    next: { revalidate: 0 }
                });
                if (!res.ok) break;
                const chats = await res.json();
                if (!Array.isArray(chats) || chats.length === 0) break;
                for (const c of chats) {
                    if (c.phone && c.lid) {
                        lidCache.set(c.lid.replace(/\D/g, ""), c.phone.replace(/\D/g, ""));
                    }
                }
            }
        } catch (e) {
            console.error("[LID Resolve Error]", e);
        }
    }

    return lidCache.get(clean) || clean;
}

const recentZapiMessages = new Map<string, number>();

function isDuplicateZapiMessage(id?: string | null): boolean {
    if (!id) return false;
    const now = Date.now();
    for (const [key, time] of recentZapiMessages.entries()) {
        if (now - time > 10 * 60 * 1000) recentZapiMessages.delete(key);
    }
    if (recentZapiMessages.has(id)) {
        return true;
    }
    recentZapiMessages.set(id, now);
    return false;
}

/**
 * WEBHOOK Z-API — Central de Atendimento RH + Recrutamento
 * Recebe todas as mensagens (enviadas e recebidas)
 */
export async function POST(req: Request) {
    try {
        const body = await req.json();
        console.log("[Z-API Webhook]:", JSON.stringify(body).slice(0, 500));

        // Ignorar presenças simples (digitando, gravando áudio)
        const eventType = (body.type || body.event || "").toString();
        if (eventType === "presence" || body.presence) {
            return NextResponse.json({ status: "presence_ignored" });
        }

        const isFromMe = body.fromMe === true || 
                         body.fromMe === "true" || 
                         body.from === "me" || 
                         body.isSentByMe === true || 
                         body.isSentByMe === "true" || 
                         body.key?.fromMe === true ||
                         eventType === "on-message-send" ||
                         eventType === "MessageSent";

        const rawPhone = isFromMe
            ? (body.phone || body.to || body.recipient || body.chatId || body.remoteJid || body.key?.remoteJid || "")
            : (body.phone || body.from || body.sender || body.senderPhone || body.chatId || body.remoteJid || body.key?.remoteJid || "");

        if (!rawPhone) {
            return NextResponse.json({ status: "ignored_no_phone" });
        }

        // Tratar mensagens recebidas em Grupos (ex: "RH - ATESTADO & FALTA")
        const isGroup = Boolean(
            body.isGroup === true ||
            body.isGroup === "true" ||
            body.chatId?.includes("@g.us") ||
            body.remoteJid?.includes("@g.us") ||
            body.phone?.includes("-group") ||
            body.phone?.includes("@g.us")
        );

        if (isGroup) {
            const { messageType, content, mediaUrl, msgId } = parseMessageBody(body);
            const participantRaw = body.participantPhone || body.participant || body.author || body.senderPhone || body.phone || "";
            const participantPhone = participantRaw ? participantRaw.toString().replace(/\D/g, "").replace(/@.+$/, "") : "";
            const participantName = body.senderName || body.pushName || "Líder";
            const rawGroup = (body.phone || body.chatId || body.remoteJid || "").toString();
            const groupPhone = rawGroup.includes("@g.us") ? rawGroup : (rawGroup.includes("-group") ? rawGroup : (rawGroup.startsWith("120363") ? `${rawGroup}-group` : rawGroup));

            // Deduplicação pelo ID único da mensagem do WhatsApp (UMA única vez por mensagem)
            if (msgId && isDuplicateZapiMessage(msgId)) {
                return NextResponse.json({ status: "duplicate_group_message_ignored" });
            }

            // Persistir mensagem recebida de grupo para consulta via API interna (/api/agent/whatsapp-messages)
            try {
                const rawTs = body.momment ?? body.timestamp ?? body.messageTimestamp;
                let msgDate = new Date();
                if (typeof rawTs === "number" && rawTs > 0) {
                    msgDate = new Date(rawTs > 1e12 ? rawTs : rawTs * 1000);
                }
                const normalizedGroupId = groupPhone.replace(/@g\.us$/i, "-group");
                const groupNameVal = (body.groupName || body.chatName || null) ? String(body.groupName || body.chatName) : null;

                if (msgId) {
                    await prisma.whatsAppIncomingMessage.upsert({
                        where: { messageId: String(msgId) },
                        update: {},
                        create: {
                            messageId: String(msgId),
                            groupId: normalizedGroupId,
                            groupName: groupNameVal,
                            isGroup: true,
                            isFromMe,
                            senderPhone: participantPhone || normalizedGroupId,
                            senderName: participantName || null,
                            messageType: messageType || "TEXT",
                            text: content || null,
                            timestamp: msgDate
                        }
                    });
                } else if (content) {
                    await prisma.whatsAppIncomingMessage.create({
                        data: {
                            groupId: normalizedGroupId,
                            groupName: groupNameVal,
                            isGroup: true,
                            isFromMe,
                            senderPhone: participantPhone || normalizedGroupId,
                            senderName: participantName || null,
                            messageType: messageType || "TEXT",
                            text: content,
                            timestamp: msgDate
                        }
                    });
                }
            } catch (logErr: any) {
                console.warn("[Z-API] Non-fatal error saving WhatsAppIncomingMessage:", logErr?.message);
            }

            // 1. Respostas de Ajuste de Ponto: somente no grupo "Ajuste de ponto" ou com código #AJ explícito.
            //    Mensagens do próprio bot NUNCA são processadas aqui (evita loops infinitos).
            const isAjusteDePontoGroup = groupPhone.includes("120363412937009664");
            const isPunchAdjustmentRelated = !isFromMe && !!content && (
                isAjusteDePontoGroup || /\bAJ\d+/i.test(content)
            );

            if (isPunchAdjustmentRelated) {
                try {
                    const { tryParsePunchAdjustmentReply, sendZapiWithMentions } = await import("@/lib/punch-whatsapp");
                    const replyRes = await tryParsePunchAdjustmentReply({
                        messageText: content,
                        senderPhone: participantPhone,
                        senderName: participantName,
                        groupPhone
                    });

                    if (replyRes.handled) {
                        if (replyRes.replyText) {
                            await sendZapiWithMentions({
                                target: groupPhone,
                                message: replyRes.replyText,
                                mentionedPhones: participantPhone ? [participantPhone] : []
                            });
                        }
                        console.log(`[Z-API] ✅ Resposta de ajuste processada no grupo ${groupPhone}: ${content}`);
                        return NextResponse.json({ status: "punch_adjustment_command_handled" });
                    }
                } catch (punchErr) {
                    console.error("[Z-API] Falha ao processar comando de ajuste de ponto:", punchErr);
                }
            }

            // 1.1 GRUPO DE BENEFÍCIOS JVS: Abertura automática de Tickets e SLA
            const rawGroupNameCheck = (body.groupName || body.chatName || "").toString().toUpperCase();
            const isBenefitsGroup = groupPhone.includes("120363432997278870") || 
                                    rawGroupNameCheck.includes("BENEFÍCIOS") || 
                                    rawGroupNameCheck.includes("BENEFICIOS");

            if (!isFromMe && isBenefitsGroup && !!content) {
                try {
                    const { tryProcessBenefitGroupMessage } = await import("@/lib/benefit-tickets-parser");
                    const { sendZapiWithMentions } = await import("@/lib/punch-whatsapp");

                    const ticketRes = await tryProcessBenefitGroupMessage({
                        messageText: content,
                        senderPhone: participantPhone,
                        senderName: participantName,
                        groupPhone,
                        groupName: body.groupName || body.chatName || "GRUPO DE BENEFÍCIOS JVS",
                        messageId: msgId || undefined
                    });

                    if (ticketRes.handled && ticketRes.replyText) {
                        await sendZapiWithMentions({
                            target: groupPhone,
                            message: ticketRes.replyText,
                            mentionedPhones: participantPhone ? [participantPhone] : []
                        });
                        console.log(`[Z-API] 🎫 Mensagem do Grupo de Benefícios processada e respondida!`);
                        return NextResponse.json({ status: "benefit_ticket_created_and_answered" });
                    }
                } catch (bTicketErr) {
                    console.error("[Z-API] Erro ao processar mensagem do Grupo de Benefícios:", bTicketErr);
                }
            }

            // 2. VERIFICAÇÃO RIGOROSA DE ATESTADOS: Apenas captura se for estritamente o grupo de ATESTADOS & FALTAS
            const rawGroupName = (body.groupName || body.chatName || "").toString().toUpperCase();
            const isAtestadoGroup = rawGroupName.includes("ATESTADO") || rawGroupName.includes("FALTA");

            if (!isAtestadoGroup) {
                // Outros grupos (Operações, escalas, chats de equipe) NUNCA são capturados como atestados!
                return NextResponse.json({ status: "ignored_non_atestado_group" });
            }

            // Ignorar apenas o eco de envio próprio (o mesmo arquivo chega também como mensagem do grupo)
            if (isFromMe && (eventType === "on-message-send" || eventType === "MessageSent")) {
                return NextResponse.json({ status: "ignored_sent_group_echo" });
            }

            if (mediaUrl && (messageType === "IMAGE" || messageType === "DOCUMENT")) {
                const participantRaw = body.participantPhone || body.participant || body.author || body.senderPhone || body.phone || "";
                const participantPhone = participantRaw ? participantRaw.toString().replace(/\D/g, "").replace(/@.+$/, "") : undefined;
                const participantName = body.senderName || body.pushName || (isFromMe ? "Gestor / RH" : "Colaborador");
                const groupName = body.groupName || body.chatName || "RH - ATESTADO & FALTA";

                try {
                    await processWhatsAppMedicalCertificate({
                        mediaUrl,
                        caption: content,
                        senderPhone: participantPhone,
                        senderName: participantName,
                        isGroup: true,
                        groupName,
                        messageId: msgId || undefined
                    });
                } catch (err) {
                    console.error("[Z-API] Falha ao processar atestado do grupo WhatsApp:", err);
                }

                return NextResponse.json({ status: "group_certificate_captured" });
            }

            return NextResponse.json({ status: "group_message_ignored" });
        }

        let cleanPhone = rawPhone.toString().replace(/\D/g, "").replace(/@.+$/, "");
        // Resolver LID para Telefone Real
        cleanPhone = await resolveLidToPhone(cleanPhone);

        const { messageType, content, msgId: msgId0 } = parseMessageBody(body);

        // Interceptar Respostas de Ajuste de Ponto (#AJ...) no privado (ex: quando o gestor clica no link wa.me)
        const isPrivatePunchReply = !!content && (
            /#AJ\d+/i.test(content) ||
            /\bAJ\d+(?:_\d+)?_(ajustar|falta|MOT_\w+|ESC_\w+)/i.test(content)
        );
        if (!isFromMe && isPrivatePunchReply) {
            if (msgId0 && isDuplicateZapiMessage(msgId0)) {
                return NextResponse.json({ status: "duplicate_private_punch_ignored" });
            }
            try {
                const { tryParsePunchAdjustmentReply, sendZapiWithMentions, DEFAULT_OPERATIONS_GROUP } = await import("@/lib/punch-whatsapp");
                const replyRes = await tryParsePunchAdjustmentReply({
                    messageText: content,
                    senderPhone: cleanPhone,
                    senderName: body.senderName || body.pushName || "Gestor",
                    // Mantém a Etapa 2 (menu de motivos) no privado do gestor
                    groupPhone: cleanPhone
                });

                if (replyRes.handled) {
                    if (replyRes.replyText) {
                        await sendZapiWithMentions({
                            target: cleanPhone,
                            message: replyRes.replyText
                        });
                        // Espelha a decisão final no grupo de Ajuste de Ponto
                        const code = content.match(/AJ\d+(?:_\d+)?/i)?.[0]?.toUpperCase();
                        const adj = code ? await prisma.attendancePunchAdjustment.findUnique({ where: { code }, select: { whatsappGroupId: true } }) : null;
                        await sendZapiWithMentions({
                            target: adj?.whatsappGroupId || DEFAULT_OPERATIONS_GROUP,
                            message: replyRes.replyText,
                            mentionedPhones: [cleanPhone]
                        });
                    }
                    console.log(`[Z-API] ✅ Resposta de ajuste processada no privado (${cleanPhone}): ${content}`);
                    return NextResponse.json({ status: "punch_adjustment_private_handled" });
                }
            } catch (punchErr) {
                console.error("[Z-API] Falha ao processar comando de ajuste no privado:", punchErr);
            }
        }

        const phoneShort = cleanPhone.startsWith("55") ? cleanPhone.slice(2) : cleanPhone;
        const phoneSearch = phoneShort.slice(-9);

        // 1. Verificar se o número pertence a um Candidato do Recrutamento
        const candidates = await prisma.recruitmentCandidate.findMany({
            where: {
                OR: [
                    { phone: { contains: phoneSearch } },
                    { phone: { contains: cleanPhone } },
                    { phone: { contains: phoneShort } }
                ]
            },
            take: 1
        });

        if (candidates.length > 0) {
            const candidate = candidates[0];
            return await processCandidateMessage(candidate, body, isFromMe);
        }

        // 2. Se NÃO for candidato, tratar como Atendimento de Funcionário/RH
        return await processHrAttendanceMessage(cleanPhone, phoneSearch, phoneShort, body, isFromMe);

    } catch (e: any) {
        console.error("[Z-API Webhook Exception]:", e.message);
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

/** Processa mensagem de Candidato no Recrutamento */
async function processCandidateMessage(candidate: any, body: any, isFromMe: boolean) {
    const { messageType, content, mediaUrl, mediaFileName, mediaMimeType, msgId } = parseMessageBody(body);

    if (msgId) {
        const exists = await prisma.recruitmentWhatsAppMessage.findFirst({ where: { zapiMessageId: msgId } });
        if (exists) return NextResponse.json({ status: "duplicate_candidate_ignored" });
    }

    await prisma.recruitmentWhatsAppMessage.create({
        data: {
            candidateId: candidate.id,
            senderType: isFromMe ? "RECRUITER" : "CANDIDATE",
            senderName: isFromMe ? "RH WorkForce Hub" : candidate.name,
            messageType,
            content,
            mediaUrl,
            mediaFileName,
            mediaMimeType,
            status: isFromMe ? "SENT" : "RECEIVED",
            zapiMessageId: msgId
        }
    });

    // Também salvar no Ticket de Atendimento RH para aparecer no /admin/atendimento
    const cleanPhone = candidate.phone.replace(/\D/g, "");
    const phoneSearch = cleanPhone.slice(-9);

    let ticket = await prisma.hrTicket.findFirst({
        where: {
            OR: [
                { contactPhone: { contains: phoneSearch } },
                { contactPhone: { contains: cleanPhone } }
            ]
        }
    });

    if (!ticket) {
        let inboxStage = await prisma.hrPipelineStage.findFirst({ where: { isDefault: true } })
            || await prisma.hrPipelineStage.findFirst({ orderBy: { order: "asc" } });
        ticket = await prisma.hrTicket.create({
            data: {
                title: `Atendimento: ${candidate.name}`,
                contactPhone: cleanPhone,
                contactName: candidate.name,
                stageId: inboxStage?.id || "",
                status: "OPEN",
                unreadCount: isFromMe ? 0 : 1
            }
        });
    } else {
        await prisma.hrTicket.update({
            where: { id: ticket.id },
            data: { updatedAt: new Date(), unreadCount: isFromMe ? ticket.unreadCount : { increment: 1 } }
        });
    }

    await prisma.hrTicketMessage.create({
        data: {
            ticketId: ticket.id,
            senderType: isFromMe ? "ATTENDANT" : "EMPLOYEE",
            senderName: isFromMe ? "Atendente RH" : candidate.name,
            messageType,
            content,
            mediaUrl,
            mediaFileName,
            mediaMimeType,
            status: isFromMe ? "SENT" : "RECEIVED",
            zapiMessageId: msgId
        }
    });

    if (!isFromMe) {
        await prisma.recruitmentCandidate.update({
            where: { id: candidate.id },
            data: { unreadWhatsAppCount: { increment: 1 } }
        });
    }

    return NextResponse.json({ status: "candidate_success", candidateId: candidate.id });
}

/** Processa mensagem da Central de Atendimento RH */
async function processHrAttendanceMessage(cleanPhone: string, phoneSearch: string, phoneShort: string, body: any, isFromMe: boolean) {
    const { messageType, content, mediaUrl, mediaFileName, mediaMimeType, msgId } = parseMessageBody(body);

    // Buscar se o remetente é um funcionário cadastrado no sistema
    const employees = await prisma.employee.findMany({
        where: {
            OR: [
                { phone: { contains: phoneSearch } },
                { phone: { contains: cleanPhone } },
                { phone: { contains: phoneShort } }
            ]
        },
        take: 1
    });

    const employee = employees.length > 0 ? employees[0] : null;
    let contactName = employee ? employee.name : null;
    if (!isFromMe && (body.senderName || body.pushName)) {
        const rawName = body.senderName || body.pushName;
        if (rawName !== "Recursos Humanos" && rawName !== "RH" && rawName !== "Workforce") {
            contactName = rawName;
        }
    }
    if (!contactName) {
        contactName = `Contato (${cleanPhone.slice(-4)})`;
    }

    // Buscar foto de perfil no Z-API se o remetente for o funcionário
    let contactPhotoUrl: string | null = null;
    if (!isFromMe) {
        contactPhotoUrl = await fetchZapiProfilePic(cleanPhone);
    }

    // Buscar se já existe um ticket para esse telefone
    let ticket = await prisma.hrTicket.findFirst({
        where: {
            OR: [
                { contactPhone: { contains: phoneSearch } },
                { contactPhone: { contains: cleanPhone } },
                { contactPhone: { contains: phoneShort } }
            ]
        },
        orderBy: { updatedAt: "desc" }
    });

    // Se não existir ticket aberto, criar um novo ticket
    if (!ticket) {
        // Garantir etapa padrão
        let defaultStage = await prisma.hrPipelineStage.findFirst({ where: { isDefault: true } });
        if (!defaultStage) {
            defaultStage = await prisma.hrPipelineStage.findFirst({ orderBy: { order: "asc" } });
        }

        if (!defaultStage) {
            // Criar etapa padrão caso não exista
            defaultStage = await prisma.hrPipelineStage.create({
                data: { name: "Novo", color: "#6366f1", order: 0, isDefault: true }
            });
        }

        ticket = await prisma.hrTicket.create({
            data: {
                title: content ? `Atendimento: ${content.slice(0, 30)}...` : "Novo Atendimento",
                employeeId: employee?.id || null,
                contactPhone: cleanPhone,
                contactName,
                contactPhotoUrl,
                stageId: defaultStage.id,
                status: "OPEN",
                isPrivate: false,
                unreadCount: isFromMe ? 0 : 1
            }
        });
    } else {
        // Atualizar foto e contadores no ticket existente
        const updateData: any = { updatedAt: new Date() };
        if (contactPhotoUrl) updateData.contactPhotoUrl = contactPhotoUrl;
        if (!isFromMe) updateData.unreadCount = { increment: 1 };
        await prisma.hrTicket.update({ where: { id: ticket.id }, data: updateData });
    }

    // Verificar duplicação por msgId
    if (msgId) {
        const exists = await prisma.hrTicketMessage.findFirst({ where: { zapiMessageId: msgId } });
        if (exists) return NextResponse.json({ status: "duplicate_hr_ignored" });
    }

    // Salvar mensagem no ticket
    await prisma.hrTicketMessage.create({
        data: {
            ticketId: ticket.id,
            senderType: isFromMe ? "ATTENDANT" : "EMPLOYEE",
            senderName: isFromMe ? "Atendente RH" : contactName,
            messageType,
            content,
            mediaUrl,
            mediaFileName,
            mediaMimeType,
            status: isFromMe ? "SENT" : "RECEIVED",
            zapiMessageId: msgId
        }
    });



    console.log(`[Z-API HR Webhook] ✅ Mensagem salva no ticket ${ticket.id} | ${contactName}: ${content.slice(0, 50)}`);
    return NextResponse.json({ status: "hr_ticket_success", ticketId: ticket.id });
}

/** Helper para extrair tipo e conteúdo do body da mensagem do Z-API */
function parseMessageBody(body: any) {
    let messageType = "TEXT";
    let content = "";
    let mediaUrl: string | undefined;
    let mediaFileName: string | undefined;
    let mediaMimeType: string | undefined;

    // 1. Extração de texto de múltiplos formatos Z-API / Baileys
    if (typeof body.text === "string") content = body.text;
    else if (body.text?.message) content = body.text.message;
    else if (typeof body.message === "string") content = body.message;
    else if (typeof body.body === "string") content = body.body;
    else if (typeof body.caption === "string") content = body.caption;
    else if (typeof body.content === "string") content = body.content;
    else if (body.message?.conversation) content = body.message.conversation;
    else if (body.message?.extendedTextMessage?.text) content = body.message.extendedTextMessage.text;
    else if (body.message?.imageMessage?.caption) content = body.message.imageMessage.caption;
    else if (body.message?.documentMessage?.caption) content = body.message.documentMessage.caption;
    else if (body.message?.videoMessage?.caption) content = body.message.videoMessage.caption;
    else if (body.message?.buttonsResponseMessage?.selectedDisplayText) content = body.message.buttonsResponseMessage.selectedDisplayText;
    else if (body.buttonsResponseMessage?.selectedDisplayText) content = body.buttonsResponseMessage.selectedDisplayText;
    else if (body.message?.listResponseMessage?.title) content = body.message.listResponseMessage.title;
    else if (body.listResponseMessage?.title) content = body.listResponseMessage.title;
    else if (body.listResponse?.title) content = body.listResponse.title;
    else if (body.message?.templateButtonReplyMessage?.selectedDisplayText) content = body.message.templateButtonReplyMessage.selectedDisplayText;

    // Capturar ID do botão ou item da lista clicado (ex: #AJ1001_ajustar ou #AJ1001_MOT_xxx)
    const buttonOrRowId = body.buttonId || 
        body.buttonsResponseMessage?.buttonId || 
        body.buttonsResponseMessage?.selectedButtonId || 
        body.message?.buttonsResponseMessage?.selectedButtonId ||
        body.listResponseMessage?.singleSelectReply?.selectedRowId ||
        body.listResponseMessage?.selectedRowId ||
        body.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
        body.message?.listResponseMessage?.selectedRowId ||
        body.listResponse?.id ||
        body.selectedRowId ||
        body.rowId ||
        body.selectedButtonId ||
        body.templateButtonReplyMessage?.selectedId ||
        body.message?.templateButtonReplyMessage?.selectedId;

    if (buttonOrRowId && typeof buttonOrRowId === "string") {
        content = `${buttonOrRowId} ${content}`.trim();
    }

    // Varredura profunda de emergência para tokens de ajuste (#AJ, _ajustar, _falta, _MOT_)
    if (!content.includes("#AJ") && !content.includes("#aj") && !content.includes("_MOT_") && !content.includes("_ajustar") && !content.includes("_falta")) {
        const rawJson = JSON.stringify(body);
        const codeFound = rawJson.match(/#(AJ\d+(?:_\w+)?)/i);
        if (codeFound) {
            content = `${codeFound[0]} ${content}`.trim();
        }
    }

    // 2. Tratar Notificações de Grupo (Entrou, Saiu, Removido, Convidado, etc.)
    const eventType = body.type || body.event || body.notificationType || "";
    const action = body.action || body.subType || "";
    const participantName = body.senderName || body.pushName || body.participantPhone || body.author || "Um participante";

    if (eventType === "GroupNotification" || eventType === "group_notification" || eventType === "group-update" || action) {
        messageType = "SYSTEM";
        if (action === "leave" || action === "remove" || eventType.toLowerCase().includes("leave") || eventType.toLowerCase().includes("remove")) {
            content = `🚪 ${participantName} saiu do grupo`;
        } else if (action === "add" || action === "invite" || eventType.toLowerCase().includes("add")) {
            content = `➕ ${participantName} entrou no grupo`;
        } else if (action === "promote" || action === "admin") {
            content = `⭐ ${participantName} agora é administrador do grupo`;
        } else if (action === "demote") {
            content = `👤 ${participantName} não é mais administrador`;
        } else if (body.groupInviteMessage || body.inviteCode) {
            content = `✉️ Convite enviado para o grupo`;
        }
    }

    // 3. Mídias
    if (body.image || body.message?.imageMessage || body.imageUrl || body.photo) {
        messageType = "IMAGE";
        const img = body.image || body.message?.imageMessage;
        mediaUrl = img?.imageUrl || img?.url || img?.base64 || body.imageUrl || body.photo || body.mediaUrl || (typeof img === "string" ? img : undefined);
        content = img?.caption || body.caption || content || "📷 Imagem";
    } else if (body.document || body.message?.documentMessage || body.documentUrl) {
        messageType = "DOCUMENT";
        const doc = body.document || body.message?.documentMessage;
        mediaUrl = doc?.documentUrl || doc?.url || body.documentUrl || body.mediaUrl;
        mediaFileName = doc?.fileName || doc?.name || doc?.title || body.fileName || "documento";
        mediaMimeType = doc?.mimeType || doc?.mimetype || body.mimeType || "application/pdf";
        content = doc?.caption || body.caption || content || `📎 ${mediaFileName}`;
    } else if (body.audio || body.ptt || body.type === "audio" || body.type === "ptt" || body.message?.audioMessage) {
        messageType = "AUDIO";
        const aud = body.audio || body.ptt || body.message?.audioMessage;
        mediaUrl = aud?.audioUrl || aud?.url || (typeof aud === "string" ? aud : undefined) || body.mediaUrl || body.url || body.file;
        content = "🎙️ Mensagem de Voz";
    } else if (body.sticker || body.message?.stickerMessage) {
        messageType = "IMAGE";
        const stk = body.sticker || body.message?.stickerMessage;
        mediaUrl = stk.stickerUrl || stk.url;
        content = "🎨 Figurinha";
    } else if (body.video || body.message?.videoMessage) {
        messageType = "VIDEO";
        const vid = body.video || body.message?.videoMessage;
        mediaUrl = vid.videoUrl || vid.url;
        content = vid.caption || "🎥 Vídeo";
    } else if (body.contact || body.vcard || body.message?.contactMessage) {
        messageType = "CONTACT";
        const cName = body.contact?.displayName || body.contact?.name || body.vcard?.displayName || "Contato";
        content = `👤 ${cName} (Contato compartilhado)`;
    } else if (body.reaction || body.message?.reactionMessage) {
        messageType = "SYSTEM";
        const emoji = body.reaction?.text || body.message?.reactionMessage?.text || "👍";
        content = `Reação: ${emoji}`;
    }

    // 4. Tratar Mensagem Citada (Quoted Message)
    const quoted = body.quotedMessage || 
                   body.contextInfo?.quotedMessage || 
                   body.message?.extendedTextMessage?.contextInfo?.quotedMessage ||
                   body.message?.contextInfo?.quotedMessage;
    if (quoted) {
        const quotedText = quoted.text || quoted.body || quoted.caption || quoted.content || 
                           quoted.conversation || quoted.extendedTextMessage?.text || "";
        if (quotedText) {
            content = `> ${quotedText}\n${content}`;
        }
    }

    const msgId = body.messageId || body.id || body.msgId || body.zaapId || null;

    if (!content) {
        content = messageType === "IMAGE" ? "📷 Imagem" : messageType === "AUDIO" ? "🎙️ Áudio" : messageType === "DOCUMENT" ? "📎 Documento" : "💬 Mensagem";
    }

    return { messageType, content, mediaUrl, mediaFileName, mediaMimeType, msgId };
}


export async function GET() {
    return NextResponse.json({
        status: "active",
        endpoint: "Z-API Webhook Receiver — HR Attendance & Recruitment",
        version: "3.1-deploy-check",
        timestamp: new Date().toISOString()
    });
}
