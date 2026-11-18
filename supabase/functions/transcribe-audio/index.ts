import "../_evolution_bridge.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { logAudioUsage } from "../_shared/ai-usage.ts";
import { reportApiFailure, reportApiSuccess } from "../_health.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { messageKey, instanceName, userId, phone, mediaBase64, mimeType } = await req.json();

    const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
    const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
    const groqApiKey = Deno.env.get("GROQ_API_KEY");

    if (!groqApiKey) {
      console.error("Missing GROQ_API_KEY");
      return new Response(JSON.stringify({ error: "Missing GROQ_API_KEY" }), { 
        status: 500, 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    let base64Audio: string | null = null;
    let audioMime: string = mimeType || "audio/ogg";

    if (mediaBase64) {
      console.log("Using provided mediaBase64 (WAHA path), mime:", audioMime);
      base64Audio = mediaBase64;
    } else {
      if (!evolutionUrl || !evolutionKey) {
        console.error("Missing Evolution API configuration and no mediaBase64 provided");
        return new Response(JSON.stringify({ error: "Missing Evolution API configuration" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      console.log("Downloading audio from Evolution API for instance:", instanceName);
      const mediaResponse = await fetch(
        `${evolutionUrl}/chat/getBase64FromMediaMessage/${instanceName}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", apikey: evolutionKey },
          body: JSON.stringify({ message: { key: messageKey }, convertToMp4: false }),
        },
      );
      if (!mediaResponse.ok) {
        const errorText = await mediaResponse.text();
        console.error("Evolution media error:", mediaResponse.status, errorText);
        return new Response(JSON.stringify({ error: "Failed to download audio from Evolution API" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const mediaData = await mediaResponse.json();
      base64Audio = mediaData.base64;
      audioMime = mediaData.mimetype || audioMime;
    }

    if (!base64Audio) {
      console.error("No audio data received from Evolution API");
      return new Response(JSON.stringify({ error: "No audio data received" }), { 
        status: 400, 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    console.log("Audio downloaded, size:", base64Audio.length, "characters");

    // 2. Convert Base64 to Buffer (strip data URI prefix if present)
    const cleanB64 = base64Audio.includes(",") ? base64Audio.split(",")[1] : base64Audio;
    const binaryString = atob(cleanB64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    console.log("Sending audio to Groq Whisper API...");

    // 3. Send to Groq Whisper API
    const baseMime = (audioMime || "audio/ogg").split(";")[0].trim().toLowerCase();
    const extMap: Record<string, string> = {
      "audio/ogg": "ogg",
      "audio/opus": "ogg",
      "audio/mpeg": "mp3",
      "audio/mp3": "mp3",
      "audio/mp4": "m4a",
      "audio/x-m4a": "m4a",
      "audio/wav": "wav",
      "audio/webm": "webm",
    };
    const ext = extMap[baseMime] || "ogg";
    const formData = new FormData();
    formData.append("file", new Blob([bytes], { type: baseMime }), `audio.${ext}`);
    formData.append("model", "whisper-large-v3-turbo");
    formData.append("language", "pt");
    formData.append("response_format", "verbose_json");

    let transcribeResponse: Response;
    try {
      transcribeResponse = await fetch(
        "https://api.groq.com/openai/v1/audio/transcriptions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${groqApiKey}` },
          body: formData,
        }
      );
    } catch (e) {
      reportApiFailure("groq", e instanceof Error ? e.message : "fetch failed").catch(() => {});
      throw e;
    }

    if (!transcribeResponse.ok) {
      const errorText = await transcribeResponse.text();
      console.error("Groq transcription error:", transcribeResponse.status, errorText);
      if (transcribeResponse.status >= 500 || transcribeResponse.status === 401 || transcribeResponse.status === 403) {
        reportApiFailure("groq", `HTTP ${transcribeResponse.status}: ${errorText.slice(0, 200)}`).catch(() => {});
      }
      return new Response(JSON.stringify({ error: "Transcription failed", details: errorText }), { 
        status: 500, 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }
    reportApiSuccess("groq").catch(() => {});

    const transcription = await transcribeResponse.json();
    console.log("Transcription successful:", transcription.text?.slice(0, 100));

    // Registra custo de áudio (Groq Whisper) por usuário
    try {
      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const seconds = Number(transcription.duration) || 0;
      if (userId && supabaseUrl && serviceKey && seconds > 0) {
        const sb = createClient(supabaseUrl, serviceKey);
        await logAudioUsage(sb, {
          userId,
          source: "transcribe-audio",
          seconds,
          referenceId: phone || instanceName,
        });
      }
    } catch (e) {
      console.error("logAudioUsage failed:", e);
    }

    return new Response(JSON.stringify({ 
      success: true, 
      text: transcription.text,
      duration: transcription.duration,
    }), { 
      headers: { ...corsHeaders, "Content-Type": "application/json" } 
    });

  } catch (error) {
    console.error("Transcription error:", error);
    return new Response(JSON.stringify({ 
      error: error instanceof Error ? error.message : "Unknown error" 
    }), { 
      status: 500, 
      headers: { ...corsHeaders, "Content-Type": "application/json" } 
    });
  }
});
