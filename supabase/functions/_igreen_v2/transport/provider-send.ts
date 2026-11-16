// Envio do atendimento iGreen pelo provedor real da instância (WAHA ou Evolution).
// Resolve credenciais/roteamento via _wa_provider e registra o id enviado em
// wa_outgoing_messages (origin "ai") para o eco fromMe não pausar a IA.
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  resolveInstanceContext, sendWhatsAppText, sendWhatsAppMedia, setWhatsAppPresence,
  type WaInstanceContext,
} from "../../_wa_provider.ts";

let _c: SupabaseClient | null = null;
const svc = () => (_c ??= createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
));

interface Target { ctx: WaInstanceContext; instanceId: string | null; accountId: string | null; userId: string | null; waChatId: string | null }

async function resolveTarget(instance: string, phone: string, accountId?: string | null): Promise<Target | null> {
  const client = svc();
  const ctx = await resolveInstanceContext(client, { instanceName: instance, accountId: accountId ?? null });
  if (!ctx) return null;
  const { data: inst } = await client.from("whatsapp_instances")
    .select("id, account_id, user_id").eq("instance_name", ctx.instanceName).limit(1).maybeSingle();
  const accId = accountId ?? (inst as any)?.account_id ?? null;
  let waChatId: string | null = null;
  if (accId) {
    const { data: conv } = await client.from("whatsapp_conversations")
      .select("wa_chat_id").eq("account_id", accId).eq("phone", phone).limit(1).maybeSingle();
    waChatId = (conv as any)?.wa_chat_id ?? null;
  }
  return { ctx, instanceId: (inst as any)?.id ?? null, accountId: accId, userId: (inst as any)?.user_id ?? null, waChatId };
}

async function trackOutgoing(t: Target, phone: string, messageId: string | null | undefined) {
  if (!messageId) return;
  await svc().from("wa_outgoing_messages").insert({
    message_id: messageId, instance_id: t.instanceId, account_id: t.accountId,
    user_id: t.userId, phone, origin: "ai", sender_user_id: null,
  }).then(() => {}, (e: any) => console.error("[igreen provider-send] track:", e?.message || e));
}

export type SendOut = { ok: boolean; provider_message_id: string | null; error?: string };

export async function igreenSendText(a: { instance: string; phone: string; text: string; accountId?: string | null }): Promise<SendOut> {
  const t = await resolveTarget(a.instance, a.phone, a.accountId);
  if (!t) return { ok: false, provider_message_id: null, error: "instance_not_found" };
  const r = await sendWhatsAppText(t.ctx, a.phone, a.text, { waChatId: t.waChatId });
  if (!r.ok) return { ok: false, provider_message_id: null, error: `${t.ctx.provider}_send ${r.status}` };
  await trackOutgoing(t, a.phone, r.messageId);
  return { ok: true, provider_message_id: r.messageId ?? null };
}

export async function igreenSendMedia(a: {
  instance: string; phone: string; mediaUrl: string; mediaType: "image" | "video" | "audio" | "document";
  caption?: string; mimetype?: string; accountId?: string | null;
}): Promise<SendOut> {
  const t = await resolveTarget(a.instance, a.phone, a.accountId);
  if (!t) return { ok: false, provider_message_id: null, error: "instance_not_found" };
  const r = await sendWhatsAppMedia(t.ctx, {
    phone: a.phone, mediaUrl: a.mediaUrl, mediaType: a.mediaType, caption: a.caption,
    mimetype: a.mimetype, waChatId: t.waChatId,
  });
  if (!r.ok) return { ok: false, provider_message_id: null, error: `${t.ctx.provider}_send ${r.status}` };
  await trackOutgoing(t, a.phone, r.messageId);
  return { ok: true, provider_message_id: r.messageId ?? null };
}

export async function igreenPresence(a: { instance: string; phone: string; presence: "composing" | "recording"; durationMs: number; accountId?: string | null }) {
  try {
    const t = await resolveTarget(a.instance, a.phone, a.accountId);
    if (!t) return;
    await setWhatsAppPresence(t.ctx, { phone: a.phone, presence: a.presence, delayMs: a.durationMs, waChatId: t.waChatId });
  } catch (e) {
    console.error("[igreen provider-send] presence failed (non-blocking)", e);
  }
}
