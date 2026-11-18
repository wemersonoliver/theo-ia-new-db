// Evolution API ADORMECIDA.
// Importe este módulo no topo de qualquer função que ainda faça fetch direto
// para EVOLUTION_API_URL. Ele intercepta essas chamadas:
//  - envios (sendText / sendMedia / sendWhatsAppAudio / sendSticker / presence)
//    são redirecionados para o provedor real (WAHA) via _wa_provider;
//  - qualquer outra rota da Evolution responde 503 localmente, sem rede.
// Para reativar a Evolution: EVOLUTION_DISABLED = false em _evolution.ts.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { EVOLUTION_DISABLED, normalizeEvolutionUrl } from "./_evolution.ts";
import {
  resolveInstanceContext, sendWhatsAppText, sendWhatsAppMedia, setWhatsAppPresence,
} from "./_wa_provider.ts";

const g = globalThis as any;
if (EVOLUTION_DISABLED && !g.__evolutionBridgeInstalled) {
  g.__evolutionBridgeInstalled = true;
  const origFetch: typeof fetch = g.fetch.bind(globalThis);
  const evoBase = normalizeEvolutionUrl(Deno.env.get("EVOLUTION_API_URL"));
  let svc: any = null;
  const db = () => (svc ??= createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!));
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  async function route(path: string, body: any): Promise<Response> {
    const m = path.match(/^\/(message\/(sendText|sendMedia|sendWhatsAppAudio|sendSticker)|chat\/(sendPresence|presence))\/([^/?]+)/);
    if (!m) return json(503, { error: "Evolution API desativada" });
    const instanceName = decodeURIComponent(m[4]);
    const supabase = db();
    const { data: inst } = await supabase.from("whatsapp_instances")
      .select("id, account_id, user_id").eq("instance_name", instanceName).maybeSingle();
    let ctx = await resolveInstanceContext(supabase, { instanceName });
    if (!inst) {
      const { data: sys } = await supabase.from("system_whatsapp_instance").select("instance_name").maybeSingle();
      if (sys?.instance_name === instanceName || !ctx) ctx = await resolveInstanceContext(supabase, { system: true });
    }
    if (!ctx) return json(404, { error: "instance_not_found" });
    const phone = String(body?.number || "").replace(/@.*/, "").replace(/\D/g, "");
    let waChatId: string | null = null;
    if (inst) {
      const { data: conv } = await supabase.from("whatsapp_conversations")
        .select("wa_chat_id").eq("user_id", inst.user_id).eq("phone", phone).maybeSingle();
      waChatId = conv?.wa_chat_id ?? null;
    }
    if (m[3]) {
      await setWhatsAppPresence(ctx, { phone, presence: body?.presence || "composing", delayMs: body?.delay, waChatId });
      return json(200, { ok: true });
    }
    let res;
    if (m[2] === "sendText") {
      res = await sendWhatsAppText(ctx, phone, String(body?.text ?? body?.textMessage?.text ?? ""), { waChatId });
    } else {
      const raw = String(body?.media ?? body?.audio ?? body?.sticker ?? "");
      const isUrl = /^https?:\/\//i.test(raw);
      const mediaType = m[2] === "sendWhatsAppAudio" ? "audio" : m[2] === "sendSticker" ? "image" : (body?.mediatype || "document");
      res = await sendWhatsAppMedia(ctx, {
        phone, mediaType, waChatId,
        mediaUrl: isUrl ? raw : undefined,
        mediaBase64: isUrl ? undefined : raw.replace(/^data:[^,]*,/, ""),
        mimetype: body?.mimetype, filename: body?.fileName, caption: body?.caption,
      });
    }
    if (res.ok && res.messageId && inst) {
      await supabase.from("wa_outgoing_messages").insert({
        message_id: res.messageId, instance_id: inst.id, account_id: inst.account_id,
        user_id: inst.user_id, phone, origin: "ai", sender_user_id: null,
      }).then(() => {}, () => {});
    }
    return json(res.ok ? 200 : (res.status || 500), res.ok
      ? { key: { id: res.messageId, remoteJid: res.waChatId }, status: "PENDING" }
      : (res.errorPayload || { error: "send_failed" }));
  }

  g.fetch = async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (evoBase && typeof url === "string" && url.startsWith(evoBase)) {
      try {
        let body: any = null;
        const b = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
        if (typeof b === "string") { try { body = JSON.parse(b); } catch { body = null; } }
        return await route(url.slice(evoBase.length), body);
      } catch (e) {
        console.error("[evolution-bridge]", e);
        return json(500, { error: String(e) });
      }
    }
    return origFetch(input, init);
  };
}
