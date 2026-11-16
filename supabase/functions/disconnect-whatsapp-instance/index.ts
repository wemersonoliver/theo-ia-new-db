import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { resolveInstanceContext, waDelete, waLogout } from "../_wa_provider.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const jsonResponse = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const token = authHeader.replace("Bearer ", "");
    const { data: claimsData, error: claimsError } = await supabase.auth.getUser(token);
    
    if (claimsError || !claimsData.user) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const userId = claimsData.user.id;

    // Optional instanceId in body
    let bodyInstanceId: string | null = null;
    let forceProvider: "evolution" | "waha" | null = null;
    try {
      const body = await req.json();
      bodyInstanceId = body?.instanceId || null;
      if (body?.forceProvider === "evolution" || body?.forceProvider === "waha") forceProvider = body.forceProvider;
    } catch { /* no body */ }
    const { data: isSuper } = await supabase.rpc("has_role", { _user_id: userId, _role: "super_admin" });
    if (!isSuper) forceProvider = null;

    // Get target instance
    let instance: any = null;
    if (bodyInstanceId) {
      const { data: ownedAccount } = await supabase
        .from("accounts").select("id").eq("owner_user_id", userId).maybeSingle();
      const { data } = await supabase
        .from("whatsapp_instances")
        .select("id, instance_name, account_id, status, is_primary, provider, waha_session_name")
        .eq("id", bodyInstanceId)
        .maybeSingle();
      if (!data || (!isSuper && ownedAccount?.id && data.account_id !== ownedAccount.id)) {
        return jsonResponse({ error: "Instância não encontrada" }, 404);
      }
      instance = data;
    } else {
      const { data } = await supabase
        .from("whatsapp_instances")
        .select("id, instance_name, status, is_primary, provider, waha_session_name")
        .eq("user_id", userId)
        .maybeSingle();
      instance = data;
    }

    if (!instance) {
      return jsonResponse({ error: "Nenhuma instância encontrada" }, 404);
    }

    const ctx = await resolveInstanceContext(supabase, { instanceId: instance.id });
    if (!ctx) {
      return jsonResponse({ error: "Provedor não configurado" }, 500);
    }
    // A sessão vive no provedor onde a instância foi criada.
    ctx.provider = forceProvider || (instance.provider === "waha" ? "waha" : "evolution");

    const wasConnected = instance.status === "connected";

    await waLogout(ctx);

    // Sempre excluir a instância ao desconectar (tanto no provedor quanto no banco).
    await waDelete(ctx);
    await supabase.from("whatsapp_instances").delete().eq("id", instance.id);

    return jsonResponse({ success: true, deleted: true, wasConnected });

  } catch (error) {
    console.error("Error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return jsonResponse({ error: message }, 500);
  }
});
