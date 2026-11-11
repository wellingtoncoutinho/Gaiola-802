import { getChoresFromBlob, saveChoresToBlob } from '../chores.ts';

function sendResponse(res: any, status: number, data: any) {
  res.setHeader('Content-Type', 'application/json');
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(status).json(data);
  }
  res.statusCode = status;
  res.end(JSON.stringify(data));
}

const CLEANING_ROOMS = [
  { moradorId: 'pedro', room: 'Quarto 1', name: 'Pedro' },
  { moradorId: 'yan', room: 'Quarto 2', name: 'Yan' },
  { moradorId: 'wellington', room: 'Quarto 3', name: 'Wellington' },
  { moradorId: 'fabio', room: 'Quarto 4 (Suíte)', name: 'Fabio' },
  { moradorId: 'thaciane', room: 'Quarto 5', name: 'Thaciane' },
];

function getISOWeekNumber(d: Date): number {
  const target = new Date(d.valueOf());
  const dayNr = (d.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNr + 3);
  const firstThursday = target.valueOf();
  target.setMonth(0, 1);
  if (target.getDay() !== 4) {
    target.setMonth(0, 1 + ((4 - target.getDay() + 7) % 7));
  }
  return 1 + Math.ceil((firstThursday - target.valueOf()) / 604800000);
}

export default async function handler(req: any, res: any) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const periodParam = url.searchParams.get('period');
    const forceSend = url.searchParams.get('force') === 'true';

    const today = new Date();
    const brazilTimeStr = today.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' });
    const brazilDate = new Date(brazilTimeStr);

    const weekday = brazilDate.getDay();
    const brazilHour = brazilDate.getHours();
    const isEvening = periodParam === 'evening' || (!periodParam && brazilHour >= 17);

    // Only send on Friday (5)
    if (weekday !== 5) {
      return sendResponse(res, 200, {
        status: 'skipped',
        message: 'Lembrete de manutenção da limpeza é disparado nas sextas-feiras.',
        weekday,
      });
    }

    const weekNumber = getISOWeekNumber(brazilDate);
    const year = brazilDate.getFullYear();
    const weekId = `${year}-W${String(weekNumber).padStart(2, '0')}`;

    const chores = await getChoresFromBlob();
    const existing = chores.cleaningRecords[weekId];

    const rotationIndex = Math.abs((weekNumber + (chores.rotationOffset || 0)) % CLEANING_ROOMS.length);
    const assigned = CLEANING_ROOMS[rotationIndex];

    // If already confirmed in the app or via WhatsApp button, do not send at 18:00 (or 10:00)
    if (existing?.confirmed) {
      return sendResponse(res, 200, {
        status: 'already_confirmed',
        period: isEvening ? 'evening' : 'morning',
        message: `A manutenção de limpeza da semana (${weekId}) já foi confirmada por ${existing.confirmedBy || assigned.name}. Nenhum lembrete adicional enviado.`,
      });
    }

    // Prevent duplicate dispatches within the same window (morning 10:00 vs evening 18:00)
    if (!forceSend && existing) {
      const wasMorningSent = Boolean(
        existing.morningSent ||
          (existing.whatsappSent &&
            existing.whatsappSentAt &&
            (() => {
              const sentBr = new Date(
                new Date(existing.whatsappSentAt).toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })
              );
              return sentBr.getHours() < 17;
            })())
      );

      const wasEveningSent = Boolean(
        existing.eveningSent ||
          (existing.whatsappSent &&
            existing.whatsappSentAt &&
            (() => {
              const sentBr = new Date(
                new Date(existing.whatsappSentAt).toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })
              );
              return sentBr.getHours() >= 17;
            })())
      );

      if (!isEvening && wasMorningSent) {
        return sendResponse(res, 200, {
          status: 'already_sent_morning',
          period: 'morning',
          weekId,
          message: `O lembrete das 10:00 da manutenção de limpeza (${weekId}) já foi enviado para ${assigned.name}. Disparo duplicado bloqueado.`,
        });
      }

      if (isEvening && wasEveningSent) {
        return sendResponse(res, 200, {
          status: 'already_sent_evening',
          period: 'evening',
          weekId,
          message: `O lembrete das 18:00 da manutenção de limpeza (${weekId}) já foi enviado para ${assigned.name}. Disparo duplicado bloqueado.`,
        });
      }
    }

    const phone = chores.phones[assigned.moradorId] || '';
    let cleanPhone = phone.replace(/[^\d]/g, '');
    if (cleanPhone.length === 10 || cleanPhone.length === 11) {
      cleanPhone = `55${cleanPhone}`;
    }

    // Direct concise message requested by user (no external links)
    const messageText = `Olá, ${assigned.name}, hoje é sexta-feira e é dia da manutenção de limpeza do apartamento.

Checklist:
• Checar se as bancadas e as pias estão limpas
• Verificar lixeiras e reposição de sacos
• Manutenção do chão das áreas comuns`;

    const buttonTitle = 'Limpeza concluída';
    const buttonId = `CONFIRM_CLEANING_${weekId}`;

    const phoneNumberId =
      process.env.META_WA_PHONE_NUMBER_ID ||
      chores.metaConfig?.phoneNumberId ||
      '1261779623696198';
    const accessToken =
      process.env.META_WA_ACCESS_TOKEN || chores.metaConfig?.accessToken || '';

    let metaResult: any = null;
    let sentSuccess = false;

    if (phoneNumberId && accessToken && cleanPhone) {
      const metaApiUrl = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;

      // Strategy 1: Send official template (works both inside and outside 24h window)
      const templatePayload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone,
        type: 'template',
        template: {
          name: 'gaiola_aviso_limpeza',
          language: { code: 'pt_BR' },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: assigned.name }],
            },
          ],
        },
      };

      let metaRes = await fetch(metaApiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(templatePayload),
      });

      metaResult = await metaRes.json();

      // Fallback 1: Try interactive button (works if inside active 24h window)
      if (!metaRes.ok) {
        console.warn('[Cleaning Cron] Template send failed, trying interactive button...', metaResult);
        const interactivePayload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'interactive',
          interactive: {
            type: 'button',
            body: {
              text: messageText,
            },
            action: {
              buttons: [
                {
                  type: 'reply',
                  reply: {
                    id: buttonId,
                    title: buttonTitle,
                  },
                },
              ],
            },
          },
        };

        const interactiveRes = await fetch(metaApiUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(interactivePayload),
        });

        if (interactiveRes.ok) {
          metaRes = interactiveRes;
          metaResult = await interactiveRes.json();
        }
      }

      // Fallback 2: Plain text with reply instructions
      if (!metaRes.ok) {
        console.warn('[Cleaning Cron] Interactive/Template failed, attempting text fallback...', metaResult);
        const fallbackRes = await fetch(metaApiUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: cleanPhone,
            type: 'text',
            text: {
              body: `${messageText}\n\n👉 Responda "Limpeza concluída" nesta conversa para registrar a conclusão.`,
            },
          }),
        });
        if (fallbackRes.ok) {
          metaRes = fallbackRes;
          metaResult = await fallbackRes.json();
        }
      }

      sentSuccess = metaRes.ok && !metaResult.error;

      if (sentSuccess) {
        const now = new Date().toISOString();
        const existingRecord = chores.cleaningRecords[weekId] || {};
        chores.cleaningRecords[weekId] = {
          ...existingRecord,
          weekId,
          weekNumber,
          year,
          startDate: existingRecord.startDate || '',
          fridayDate: existingRecord.fridayDate || '',
          endDate: existingRecord.endDate || '',
          moradorId: assigned.moradorId,
          room: assigned.room,
          confirmed: existingRecord.confirmed ?? false,
          whatsappSent: true,
          whatsappSentAt: now,
          ...(isEvening
            ? { eveningSent: true, eveningSentAt: now }
            : { morningSent: true, morningSentAt: now }),
        };
        chores.updatedAt = now;
        await saveChoresToBlob(chores);
      }
    }

    return sendResponse(res, 200, {
      status: sentSuccess ? 'sent' : 'scheduled_ready',
      period: isEvening ? 'evening' : 'morning',
      weekId,
      assigned: assigned.name,
      room: assigned.room,
      phone: cleanPhone || 'nao_cadastrado',
      metaResult,
    });
  } catch (err: any) {
    console.error('[Cleaning Reminder Cron Error]:', err);
    return sendResponse(res, 500, { error: err.message || 'Internal Server Error' });
  }
}
