import { getChoresFromBlob, saveChoresToBlob } from '../chores.ts';

function sendResponse(res: any, status: number, data: any) {
  res.setHeader('Content-Type', 'application/json');
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(status).json(data);
  }
  res.statusCode = status;
  res.end(JSON.stringify(data));
}

const ASSIGNED_PLANTS = {
  moradorId: 'fabio',
  name: 'Fabio',
  room: 'Quarto 4 (Suíte)',
};

// Last valid date: end of first week of 2027 (covers Wednesdays 2026-12-16, 2026-12-23, 2026-12-30, 2027-01-06)
const END_DATE_KEY = '2027-01-10';

export default async function handler(req: any, res: any) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const forceSend = url.searchParams.get('force') === 'true';

    const today = new Date();
    // Brazil timezone (UTC-3)
    const brazilTimeStr = today.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' });
    const brazilDate = new Date(brazilTimeStr);

    const weekday = brazilDate.getDay();
    const y = brazilDate.getFullYear();
    const m = String(brazilDate.getMonth() + 1).padStart(2, '0');
    const d = String(brazilDate.getDate()).padStart(2, '0');
    const dateKey = `${y}-${m}-${d}`;

    // Stop sending after the first week of 2027
    if (!forceSend && dateKey > END_DATE_KEY) {
      return sendResponse(res, 200, {
        status: 'expired',
        date: dateKey,
        endDate: END_DATE_KEY,
        message: 'Lembrete temporário de regar as plantas encerrado após a primeira semana de 2027.',
      });
    }

    // Only send on Wednesdays (3)
    if (!forceSend && weekday !== 3) {
      return sendResponse(res, 200, {
        status: 'skipped',
        date: dateKey,
        weekday,
        message: 'O lembrete de regar as plantas é disparado apenas às quartas-feiras.',
      });
    }

    const chores = await getChoresFromBlob();
    const plantRecords = chores.plantRecords || {};
    const existing = plantRecords[dateKey];

    if (existing?.confirmed) {
      return sendResponse(res, 200, {
        status: 'already_confirmed',
        date: dateKey,
        message: `A rega das plantas de hoje (${dateKey}) já foi confirmada por ${existing.confirmedBy || ASSIGNED_PLANTS.name}.`,
      });
    }

    if (!forceSend && existing?.whatsappSent) {
      return sendResponse(res, 200, {
        status: 'already_sent',
        date: dateKey,
        message: `O lembrete de regar as plantas de hoje (${dateKey}) já foi enviado para ${ASSIGNED_PLANTS.name}.`,
      });
    }

    const phone = chores.phones[ASSIGNED_PLANTS.moradorId] || '';
    let cleanPhone = phone.replace(/[^\d]/g, '');
    if (cleanPhone.length === 10 || cleanPhone.length === 11) {
      cleanPhone = `55${cleanPhone}`;
    }

    const messageText = `Olá, ${ASSIGNED_PLANTS.name}, hoje é quarta-feira e é dia de regar as plantas do apartamento. Clique em 'Plantas regadas' somente quando terminar.`;
    const buttonTitle = 'Plantas regadas';
    const buttonId = `CONFIRM_PLANTS_${dateKey}`;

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

      // Strategy 1: Send official approved template (works outside 24h window)
      const templatePayload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone,
        type: 'template',
        template: {
          name: 'gaiola_regar_plantas',
          language: { code: 'pt_BR' },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: ASSIGNED_PLANTS.name }],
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

      // Fallback 1: Interactive button (works inside active 24h window)
      if (!metaRes.ok) {
        console.warn('[Plants Cron] Template send failed, trying interactive button...', metaResult);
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
        console.warn('[Plants Cron] Interactive/Template failed, attempting text fallback...', metaResult);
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
              body: `${messageText}\n\n👉 Responda "Plantas regadas" nesta conversa para registrar a conclusão.`,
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
        if (!chores.plantRecords) {
          chores.plantRecords = {};
        }
        const existingRecord = chores.plantRecords[dateKey] || {};
        chores.plantRecords[dateKey] = {
          ...existingRecord,
          date: dateKey,
          moradorId: ASSIGNED_PLANTS.moradorId,
          room: ASSIGNED_PLANTS.room,
          confirmed: existingRecord.confirmed ?? false,
          whatsappSent: true,
          whatsappSentAt: now,
        };
        chores.updatedAt = now;
        await saveChoresToBlob(chores);
      }
    }

    return sendResponse(res, 200, {
      status: sentSuccess ? 'sent' : 'scheduled_ready',
      date: dateKey,
      assigned: ASSIGNED_PLANTS.name,
      room: ASSIGNED_PLANTS.room,
      phone: cleanPhone || 'nao_cadastrado',
      metaResult,
    });
  } catch (err: any) {
    console.error('[Plants Reminder Cron Error]:', err);
    return sendResponse(res, 500, { error: err.message || 'Internal Server Error' });
  }
}
