import nodemailer from 'nodemailer';
import { notify, publishEvent, type TenantDb } from '@transfinity/database';

export interface DeliveryResult {
  status: 'sent' | 'simulated';
  provider: string;
  providerRef?: string;
}

interface OutboundRow {
  id: string;
  channel: 'email' | 'whatsapp' | 'sms';
  to_address: string;
  to_name: string | null;
  subject: string | null;
  body: string;
  status: string;
}

async function sendEmail(msg: OutboundRow): Promise<DeliveryResult> {
  const env = process.env;
  if (!env.SMTP_HOST) return { status: 'simulated', provider: 'local_outbox' };
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT ?? 587),
    secure: Number(env.SMTP_PORT ?? 587) === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD ?? '' } : undefined,
  });
  const info = await transport.sendMail({
    from: env.SMTP_FROM ?? env.SMTP_USER,
    to: msg.to_name ? `"${msg.to_name.replace(/"/g, '')}" <${msg.to_address}>` : msg.to_address,
    subject: msg.subject ?? '(no subject)',
    text: msg.body,
  });
  return { status: 'sent', provider: 'smtp', providerRef: info.messageId };
}

async function sendWhatsApp(msg: OutboundRow): Promise<DeliveryResult> {
  const env = process.env;
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) return { status: 'simulated', provider: 'local_outbox' };
  const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: msg.to_address.replace(/[^\d]/g, ''), type: 'text', text: { body: msg.body } }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${data?.error?.message ?? 'request failed'}`);
  return { status: 'sent', provider: 'whatsapp_cloud', providerRef: data?.messages?.[0]?.id };
}

/**
 * `message.send` job: deliver one approved outbound message. The row can only exist if a
 * Founder approval was executing when it was queued (database trigger), so this function
 * never needs to re-check approval — it only delivers.
 */
export async function deliverOutboundMessage(db: TenantDb, messageId: string): Promise<DeliveryResult | { status: 'skipped' } | { status: 'failed'; error: string }> {
  const msg = await db.maybeOne<OutboundRow>('SELECT * FROM outbound_messages WHERE id = $1 FOR UPDATE', [messageId]);
  if (!msg || msg.status !== 'queued') return { status: 'skipped' };
  const company = await db.one<{ emergency_stop: boolean }>('SELECT emergency_stop FROM companies WHERE id = $1', [db.companyId]);
  if (company.emergency_stop) throw new Error('Emergency Stop is active — message held in the queue');
  try {
    const result = msg.channel === 'email' ? await sendEmail(msg) : msg.channel === 'whatsapp' ? await sendWhatsApp(msg) : ({ status: 'simulated', provider: 'local_outbox' } as DeliveryResult);
    await db.exec('UPDATE outbound_messages SET status = $2, provider = $3, provider_ref = $4, sent_at = now(), error = NULL WHERE id = $1', [
      messageId,
      result.status,
      result.provider,
      result.providerRef ?? null,
    ]);
    await publishEvent(db, { companyId: db.companyId, type: 'message.delivered', data: { id: messageId, status: result.status } });
    return result;
  } catch (err) {
    // Recorded as failed (not retried blindly): the Founder is told and can decide what to do next.
    const error = (err as Error).message.slice(0, 500);
    await db.exec("UPDATE outbound_messages SET status = 'failed', error = $2 WHERE id = $1", [messageId, error]);
    await notify(db, {
      kind: 'message.failed',
      severity: 'warning',
      title: `A ${msg.channel} message could not be delivered`,
      body: `To ${msg.to_address}: ${error}`,
      link: '/app/approvals?tab=outbox',
      data: { messageId },
    });
    return { status: 'failed', error };
  }
}

export function activeChannelProviders(): { email: string; whatsapp: string } {
  return {
    email: process.env.SMTP_HOST ? 'smtp' : 'local_outbox',
    whatsapp: process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID ? 'whatsapp_cloud' : 'local_outbox',
  };
}
