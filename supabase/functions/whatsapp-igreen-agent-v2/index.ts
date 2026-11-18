import "../_evolution_bridge.ts";
// whatsapp-igreen-agent-v2 — Edge function principal da vertical Igreen V2.
//
// FASE 1 (Fundação):
//   - roteamento estrito por accounts.is_igreen (D13)
//   - cria/carrega state via state-engine (D9 + D14)
//   - emite trace minimal (D5)
//   - resposta de eco para validar o pipeline
//
// As fases seguintes plugam: fast-path, supervisor, specialists, tools,
// automações, RAG, document validator, humanização, failsafe.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { isIgreenAccount } from "../_igreen_v2/routing/is-igreen.ts";
import { applyPatch, ensureState, loadState } from "../_igreen_v2/state-engine/update.ts";
import { trace, emitEvents } from "../_igreen_v2/observability/trace.ts";
import { decideFastPath } from "../_igreen_v2/fast-path/decide.ts";
import { decideSupervisor } from "../_igreen_v2/supervisor/decide.ts";
import { registerAllTools } from "../_igreen_v2/tools/_register-all.ts";
import { executeTool } from "../_igreen_v2/tool-router/execute.ts";
import { resolveSpecialist } from "../_igreen_v2/specialist-router/resolve.ts";
import { runAgent } from "../_igreen_v2/agents/_run.ts";
import { runFailsafe } from "../_igreen_v2/agents/failsafe/run.ts";
import { validateAgentResult } from "../_igreen_v2/guardrails/validate.ts";
import { prepareMessages } from "../_igreen_v2/behavior-engine/prepare.ts";
import { sendOrchestrated } from "../_igreen_v2/transport/send-orchestrator.ts";
import { newCorrelationId } from "../_igreen_v2/observability/correlation.ts";
import { dispatchAutomations } from "../_igreen_v2/automation-router/dispatch.ts";
import { CURRENT_VALIDATION_VERSION } from "../_igreen_v2/document-rules-engine/version.ts";
import { withTimeout, DEFAULT_TIMEOUTS, TimeoutError } from "../_igreen_v2/cost-governor/timeout-orchestrator.ts";
import { appendMessage, getWindow } from "../_igreen_v2/memory/short-term.ts";
import { getLatestSummary } from "../_igreen_v2/memory/summarizer.ts";
import { retrieve as ragRetrieve } from "../_igreen_v2/rag/retriever.ts";
import { buildContext } from "../_igreen_v2/rag/context-builder.ts";
import { checkPhoneRate } from "../_igreen_v2/cost-governor/rate-limiter.ts";
import { isCancelled } from "../_igreen_v2/cost-governor/cancel-registry.ts";
// Phase 6 — Optimization / Scalability / Operational Intelligence
import { measurePressure } from "../_igreen_v2/queue-pressure/monitor.ts";
import { shouldShed } from "../_igreen_v2/queue-pressure/shed-load.ts";
import { degradedOpts } from "../_igreen_v2/queue-pressure/degraded-mode.ts";
import { scoreAndPersist } from "../_igreen_v2/conversation-priority/scorer.ts";
import { loadProfile } from "../_igreen_v2/adaptive-cost/profile-loader.ts";
import { adjustForPressure } from "../_igreen_v2/adaptive-cost/adjuster.ts";
import { selectModel, type TaskType } from "../_igreen_v2/model-router/selector.ts";
import { compressPrompt } from "../_igreen_v2/prompt-compression/compressor.ts";
import { recordProviderResult } from "../_igreen_v2/provider-health/recorder.ts";
import { recordBreakerOutcome } from "../_igreen_v2/provider-health/circuit-breaker.ts";
import { trackTurnCost } from "../_igreen_v2/analytics/cost-tracker.ts";
import { recordMetric } from "../_igreen_v2/analytics/recorder.ts";
import { timed } from "../_igreen_v2/operational-metrics/emitter.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Cliente service-role para resolver instance_name a partir da account.
const _svcClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

// Resolve o instance_name real para a account. Prioriza:
//   1) state.whatsapp_instance (se já fixado)
//   2) instância conectada (status=connected) marcada como is_primary
//   3) qualquer instância conectada da account
async function resolveInstanceName(
  accountId: string,
  stateHint: string | null,
): Promise<string> {
  if (stateHint && stateHint !== "default") return stateHint;
  try {
    const { data } = await _svcClient
      .from("whatsapp_instances")
      .select("instance_name, status, is_primary")
      .eq("account_id", accountId)
      .order("is_primary", { ascending: false })
      .order("updated_at", { ascending: false });
    const connected = (data ?? []).find((i: any) => i.status === "connected");
    if (connected?.instance_name) return connected.instance_name as string;
    if ((data ?? [])[0]?.instance_name) return (data as any)[0].instance_name;
  } catch (e) {
    console.error("[igreen-v2] resolveInstanceName error", e);
  }
  return "default";
}

function intentToTaskType(intent: string): TaskType {
  const i = (intent ?? "").toLowerCase();
  if (i.includes("confirm") || i.includes("sim_nao") || i.includes("soft")) return "simple_confirm";
  if (i.includes("small_talk") || i.includes("saudacao") || i.includes("greeting")) return "small_talk";
  if (i.includes("classif")) return "classification";
  if (i.includes("resum") || i.includes("summary")) return "summary";
  if (i.includes("objec") || i.includes("duvida_pesada") || i.includes("negoc")) return "objection_handling";
  if (i.includes("analise") || i.includes("long")) return "long_analysis";
  return "rag_synthesis";
}

// Boot: registra todas as tools (D4 — duplicado quebra o boot).
registerAllTools();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface IncomingPayload {
  account_id?: string;
  phone?: string;
  message?: string;
  ping?: boolean;
  /** Quando presente, roda apenas a tool informada (debug/teste do tool-router). */
  tool?: string;
  tool_args?: unknown;
  /** Quando presente, roda specialist isolado sem supervisor (debug). */
  agent?: string;
  /** Mídia anexada (Fase 4) — usada para validate_green_invoice. */
  media?: { url: string; mime_type: string; byte_size: number };
  /** Correlation id externo (debug); senão é gerado. */
  correlation_id?: string;
  /**
   * Modo simulador: força dryRun no transporte (não chama Evolution),
   * evitando que qualquer envio real saia para o WhatsApp quando o
   * pipeline é exercitado pelo simulador interno do dashboard.
   * State/memory continuam sendo gravados, mas sob um phone namespaced
   * (ex.: "sim<userId>") que não conflita com clientes reais.
   */
  sandbox?: boolean;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  let body: IncomingPayload = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (body.ping) {
    return json({ ok: true, service: "whatsapp-igreen-agent-v2", phase: 6, validation_version: CURRENT_VALIDATION_VERSION });
  }

  const account_id = (body.account_id ?? "").trim();
  const phone = (body.phone ?? "").trim();
  const correlation_id = body.correlation_id || newCorrelationId();
  const media = body.media ?? null;

  if (!account_id || !phone) {
    return json({ error: "account_id and phone are required" }, 400);
  }

  // D13 — roteamento estrito
  const isIgreen = await isIgreenAccount(account_id);
  if (!isIgreen) {
    return json(
      {
        routed: false,
        reason: "account_not_igreen",
        hint: "Esta edge atende apenas contas com accounts.is_igreen = true.",
      },
      403,
    );
  }

  // Modo debug: dispara apenas uma tool isolada.
  if (body.tool) {
    const state = await ensureState(account_id, phone);
    const result = await executeTool({
      ctx: { account_id, phone, state, message: body.message, correlation_id, media },
      tool_name: body.tool,
      args: body.tool_args ?? {},
    });
    // Dispara automações também em modo tool/debug (mesmo contrato do main path).
    let automations: unknown = [];
    if (result?.events?.length) {
      const refreshed = (await loadState(account_id, phone)) ?? state;
      automations = await dispatchAutomations({
        account_id, phone, correlation_id, state: refreshed, events: result.events,
      });
    }
    return json({ ok: true, phase: 4, mode: "tool", correlation_id, tool: body.tool, result, automations });
  }

  // Modo debug: roda specialist isolado (sem supervisor).
  if (body.agent) {
    const state = await ensureState(account_id, phone);
    const resolved = resolveSpecialist(body.agent);
    const agentResult = await runAgent({
      specialist: resolved.specialist,
      runner: resolved.runner,
      ctx: { account_id, phone, state, message: body.message ?? "", correlation_id, media },
    });
    return json({ ok: true, phase: 4, mode: "agent", correlation_id, agent: resolved.specialist, agentResult });
  }

  const t0 = Date.now();
  const message = (body.message ?? "").trim();

  await trace({
    account_id,
    phone,
    step: "agent.received",
    level: "minimal",
    payload: { has_message: !!message, has_media: !!media },
    correlation_id,
  });

  // Phase 5 — rate limit por phone (8/min) e checagem de cancelamento prévio.
  const rate = await checkPhoneRate(account_id, phone, 8);
  if (!rate.allowed) {
    await trace({ account_id, phone, step: "agent.rate_limited", level: "minimal", payload: { scope: "phone" }, correlation_id });
    return json({ ok: false, reason: "rate_limited", correlation_id }, 429);
  }
  if (await isCancelled(correlation_id)) {
    return json({ ok: false, reason: "cancelled", correlation_id }, 200);
  }

  // Phase 6 — queue pressure + adaptive cost + conversation priority (before heavy work).
  const [pressure, profileBase] = await Promise.all([
    measurePressure(account_id),
    loadProfile(account_id),
  ]);
  const profile = adjustForPressure(profileBase, pressure.pressure_level);
  const degraded = degradedOpts(pressure.mode);
  const priorState = await ensureState(account_id, phone);
  const priority = await scoreAndPersist({
    account_id, phone, state: priorState,
    last_message_at: (priorState as any)?.last_user_message_at ?? new Date().toISOString(),
  });
  const shed = shouldShed(pressure, priority.tier);
  if (shed.shed) {
    await trace({ account_id, phone, step: "queue.shed", level: "minimal",
      payload: { tier: priority.tier, pressure: pressure.pressure_level, reason: shed.reason }, correlation_id });
    await recordMetric({ account_id, correlation_id, metric: "queue.shed", value: 1,
      dims: { tier: priority.tier, pressure: pressure.pressure_level } });
    return json({ ok: false, reason: "shed_load", retry_after_ms: shed.retry_after_ms,
      correlation_id, pressure: pressure.pressure_level, tier: priority.tier }, 503);
  }

  // Phase 5 — registra mensagem do usuário na memória curta (com PII mask interno).
  if (message) {
    await appendMessage({ account_id, phone, role: "user", content: message, correlation_id });
  }

  // D8 — FAST PATH antes de qualquer carga pesada (sem histórico, sem LLM)
  const state = priorState;
  const fp = decideFastPath({ state, message });
  if (fp.bypass) {
    await emitEvents(account_id, phone, [
      { type: "fast_path_bypass", priority: fp.action === "handoff_now" ? "high" : "low",
        source: "fast_path", payload: { action: fp.action, reason: fp.reason } },
    ], correlation_id);
    // Soft-confirm "sim" → aplica patch de aprovação direto (D14).
    if (fp.action === "soft_confirm_yes") {
      await applyPatch({
        account_id, phone,
        patch: {
          etapa_funil: "fatura_validada",
          document_status: "validated",
          fatura_valida: true,
          extras: {
            ...((state.extras ?? {}) as Record<string, unknown>),
            identity_requested: true,
            invoice_validated_match: true,
          },
        } as any,
        events: [{ type: "invoice_approved", priority: "high", source: "fast_path", payload: { via: "soft_confirm_yes" } }],
        source: "fast_path:soft_confirm_yes",
        correlation_id,
      });
      const refreshed = (await loadState(account_id, phone)) ?? state;
      await dispatchAutomations({
        account_id, phone, correlation_id, state: refreshed,
        events: [{ type: "invoice_approved", priority: "high", source: "fast_path" }],
      });
      const nome = (((refreshed as any).extras ?? {}) as Record<string, unknown>).client_name as string | undefined;
      const instance = await resolveInstanceName(account_id, (refreshed as any).whatsapp_instance ?? null);
      await sendOrchestrated({
        account_id, phone, correlation_id, instance,
        text: `${nome ? nome + ", " : ""}fatura confirmada! ✅ Pra prosseguir com seu cadastro, me manda agora uma foto do RG ou CNH do titular da conta, por favor.`,
      });
    } else if (fp.action === "handoff_now") {
      await dispatchAutomations({
        account_id, phone, correlation_id, state,
        events: [{ type: "handoff_requested", priority: "critical", source: "fast_path",
          payload: { reason: fp.reason } }],
      });
    }
    await trace({ account_id, phone, step: "agent.fast_path.bypass",
      level: "minimal", duration_ms: Date.now() - t0,
      payload: { action: fp.action, reason: fp.reason }, correlation_id });
    return json({ ok: true, phase: 4, correlation_id, routed: true, fast_path: fp });
  }

  // Marca recebimento (passa pelo state-engine = único writer, D14)
  await applyPatch({
    account_id, phone,
    events: [{ type: "message_received", priority: "low", source: "supervisor",
      payload: { message_preview: message.slice(0, 80), has_media: !!media } }],
    source: "agent",
    correlation_id,
  });

  // D1 — supervisor classifica intent + specialist (timeout determinístico Phase 5)
  // Busca a última pergunta da IA para dar contexto ao supervisor (evita
  // baixa-confiança em respostas curtas como "Wemerson", "Sim", "Tenho").
  let lastAiQuestion: string | null = null;
  try {
    const { data: convRow } = await _svcClient
      .from("whatsapp_conversations")
      .select("messages")
      .eq("account_id", account_id)
      .eq("phone", phone)
      .maybeSingle();
    const msgs = (convRow?.messages as any[] | null) ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.from_me === true && (m?.type ?? "text") === "text" && typeof m?.content === "string") {
        lastAiQuestion = m.content as string;
        break;
      }
    }
  } catch (_) { /* non-blocking */ }

  const sup = await withTimeout(
    "supervisor",
    DEFAULT_TIMEOUTS.agentMs,
    () => decideSupervisor({ account_id, phone, message, state, last_ai_question: lastAiQuestion }),
    () => ({ intent: "unknown", specialist: "failsafe", confidence: 0, source: "timeout" as const }),
  );

  // D14 — única escrita em state via state-engine
  const afterSupervisor = await applyPatch({
    account_id, phone,
    patch: { intent: sup.intent, specialist: sup.specialist },
    events: [{
      type: sup.source === "timeout" ? "supervisor_timeout" : "supervisor_decided",
      priority: sup.source === "timeout" ? "high" : "medium",
      source: "supervisor",
      payload: { intent: sup.intent, specialist: sup.specialist, confidence: sup.confidence, decision_source: sup.source },
    }],
    source: "supervisor",
    correlation_id,
  }) ?? state;

  // Specialist Router + Agent
  const resolved = resolveSpecialist(sup.specialist);
  await trace({
    account_id, phone, step: "specialist_selected", level: "standard",
    payload: { specialist: resolved.specialist, reason: resolved.reason },
    correlation_id,
  });

  // Phase 5/6 — memory + RAG (RAG é suprimido sob degraded/shed_load).
  const skipRag = degraded.skip_rag || profile.rag_top_k === 0;
  const [memWindow, memSummaryRow, ragOut] = await Promise.all([
    getWindow(account_id, phone),
    getLatestSummary(account_id, phone),
    (!skipRag && message)
      ? timed("rag.retrieve", account_id, correlation_id,
          () => ragRetrieve({ query: message, account_id, correlation_id }))
      : Promise.resolve({ chunks: [], cache_hit: false, latency_ms: 0, query_hash: "" }),
  ]);
  const memSummary = memSummaryRow?.summary ?? null;

  // Phase 6 — Model routing decision (task_type derivado do intent).
  const taskType = intentToTaskType(sup.intent);
  const routeDecision = await selectModel({
    account_id, correlation_id, phone,
    task_type: taskType,
    profile: profile.profile,
    tokens_in_estimate: 1500,
    tokens_out_estimate: 400,
  });

  // Phase 6 — Prompt compression (telemetria + redução real do payload contextual).
  const compression = await compressPrompt({
    correlation_id, account_id,
    guardrails: "igreen-guardrails-v6",
    conversation: memWindow.map((m) => ({ role: m.role as any, content: m.content })),
    tool_outputs: [],
    rag_chunks: ragOut.chunks.map((c) => c.content),
  });

  // Context Budget Allocator — registra alocações context.* mesmo quando o specialist
  // não consome o prompt agregado (specialists Igreen têm seus próprios prompts curtos).
  await buildContext({
    correlation_id,
    account_id,
    system: "igreen-guardrails",
    conversation: compression.conversation,
    memorySummary: memSummary,
    toolOutputs: compression.tool_outputs,
    ragChunks: ragOut.chunks
      .slice(0, compression.rag_chunks.length)
      .map((c, i) => ({ id: c.id, content: compression.rag_chunks[i] ?? c.content, score: c.score })),
  });

  const specialistT0 = Date.now();
  let specialistOk = true;
  let agentResult = await withTimeout(
    "specialist",
    DEFAULT_TIMEOUTS.agentMs,
    () => timed("specialist.run", account_id, correlation_id, () => runAgent({
      specialist: resolved.specialist,
      runner: resolved.runner,
      ctx: {
        account_id, phone, state: afterSupervisor, message, intent: sup.intent, correlation_id, media,
        memory_window: memWindow, memory_summary: memSummary, rag_chunks: ragOut.chunks,
        route: routeDecision, compression: { ratio: compression.ratio, tokens_in: compression.tokens_in, tokens_out: compression.tokens_out },
      } as any,
    })),
    () => { specialistOk = false; return runFailsafe({ account_id, phone, state: afterSupervisor, message, correlation_id }); },
  );
  // Phase 6 — provider health + circuit breaker outcome.
  const specialistLatency = Date.now() - specialistT0;
  await Promise.all([
    recordProviderResult({ provider: "google", model: routeDecision.selected_model,
      outcome: specialistOk ? "success" : "timeout", latency_ms: specialistLatency,
      error: specialistOk ? undefined : "specialist_timeout" }),
    recordBreakerOutcome({ provider: "google", model: routeDecision.selected_model,
      success: specialistOk, reason: specialistOk ? undefined : "specialist_timeout", correlation_id }),
    trackTurnCost({ account_id, correlation_id,
      estimated_cost_cents: routeDecision.estimated_cost_cents,
      estimated_savings_cents: routeDecision.estimated_savings_cents,
      model: routeDecision.selected_model }),
  ]);

  // Guardrails
  const recent = await loadRecentSent(account_id, phone);
  let guard = validateAgentResult({ result: agentResult, state: afterSupervisor, recentMessages: recent });
  if (guard.events.length) await emitEvents(account_id, phone, guard.events, correlation_id);
  await trace({
    account_id, phone, step: "guardrails_applied", level: "standard",
    payload: { applied: guard.applied, degrade: guard.degrade_to_failsafe }, correlation_id,
  });
  if (guard.degrade_to_failsafe) {
    agentResult = await runFailsafe({ account_id, phone, state: afterSupervisor, message, correlation_id });
    guard = validateAgentResult({ result: agentResult, state: afterSupervisor });
  } else {
    agentResult = guard.result;
  }

  // Tool calls solicitadas pelo specialist (state-engine é o único writer)
  const toolResults: any[] = [];
  // Tools que DEVEM rodar após o envio do texto (para evitar que mídia
  // saia antes da explicação textual no WhatsApp).
  const DEFERRED_AFTER_TEXT = new Set(["send_discovery_video"]);
  const preTextTools = agentResult.tool_calls.filter((t) => !DEFERRED_AFTER_TEXT.has(t.name));
  const postTextTools = agentResult.tool_calls.filter((t) => DEFERRED_AFTER_TEXT.has(t.name));
  await trace({
    account_id, phone, step: "tools_requested", level: "standard",
    payload: {
      count: agentResult.tool_calls.length,
      tools: agentResult.tool_calls.map((t) => t.name),
      pre_text: preTextTools.map((t) => t.name),
      post_text: postTextTools.map((t) => t.name),
    },
    correlation_id,
  });
  for (const tc of preTextTools) {
    const currentState = (await loadState(account_id, phone)) ?? afterSupervisor;
    const r = await withTimeout(
      `tool:${tc.name}`,
      DEFAULT_TIMEOUTS.toolMs,
      () => executeTool({
        ctx: { account_id, phone, state: currentState, message, correlation_id, media },
        tool_name: tc.name,
        args: tc.args,
      }),
      () => ({ ok: false, error: "tool_timeout", events: [] } as any),
    );
    toolResults.push({ name: tc.name, ...r });
  }
  await trace({
    account_id, phone, step: "tools_executed", level: "standard",
    payload: { count: toolResults.length }, correlation_id,
  });

  // Post-tool deterministic rewrite — quando validate_green_invoice rodou,
  // gera a próxima fala (aprovação+pede RG OU rejeição) no MESMO turno
  // para evitar "tô conferindo" e silêncio prolongado.
  const validateResult = toolResults.find((r) => r.name === "validate_green_invoice");
  if (validateResult) {
    const refreshedState: any = (await loadState(account_id, phone)) ?? afterSupervisor;
    const extras = (refreshedState?.extras ?? {}) as Record<string, unknown>;
    const nome = (extras.client_name as string | undefined) ?? "";
    const final = String(
      (validateResult.data?.final as string | undefined)
        ?? (validateResult.result?.data?.final as string | undefined)
        ?? "",
    );
    const mediaReason = String(
      (validateResult.data?.reason as string | undefined)
        ?? (validateResult.result?.data?.reason as string | undefined)
        ?? "",
    );
    // Trace de diagnóstico — sem isso ficamos cegos quando agentResult.messages
    // continua vazio após validate_green_invoice.
    await trace({
      account_id, phone, step: "post_validate_invoice.inspect", level: "standard",
      payload: {
        has_data: !!validateResult.data,
        success: validateResult.success ?? null,
        skipped: validateResult.skipped ?? null,
        final: final || null,
        media_reason: mediaReason || null,
        classification: validateResult.data?.classification ?? null,
        confidence: validateResult.data?.confidence ?? null,
      },
      correlation_id,
    });
    const prefix = nome ? `${nome}, ` : "";
    let postText = "";
    if (final === "approve") {
      postText = `${prefix}fatura confirmada! ✅ Pra prosseguir com seu cadastro, me manda agora uma foto do RG ou CNH do titular da conta, por favor.`;
      // marca identity_requested para não repetir o pedido no próximo turno.
      await applyPatch({
        account_id, phone,
        patch: { extras: { ...extras, identity_requested: true } },
        events: [],
        source: "post_validate_invoice",
        correlation_id,
      });
    } else if (final === "soft_confirm") {
      const holderName = String(
        (validateResult.data?.holder_name as string | undefined)
          ?? (validateResult.result?.data?.holder_name as string | undefined)
          ?? (extras.invoice_holder_name as string | undefined)
          ?? "",
      ).trim();
      postText = holderName
        ? `${prefix}consegui identificar a fatura, mas confirma pra mim: o titular da conta é ${holderName}?`
        : `${prefix}consegui identificar a fatura, mas preciso confirmar: ela está em seu nome?`;
    } else if (final.startsWith("reject_") || mediaReason) {
      const reason = final || `media_${mediaReason}`;
      let body = "não consegui ler sua fatura aqui. Pode reenviar como PDF ou uma foto bem nítida da última conta, por favor?";
      if (reason === "media_invalid_mime" || mediaReason === "invalid_mime") {
        body = "esse formato não abre aqui. Pode mandar a fatura como PDF ou foto (jpg/png)?";
      } else if (reason === "media_too_small" || mediaReason === "too_small") {
        body = "o arquivo chegou muito pequeno e não consegui abrir. Pode reenviar a fatura em PDF ou uma foto nítida?";
      } else if (reason === "media_too_large" || mediaReason === "too_large") {
        body = "o arquivo ficou muito pesado. Pode reenviar uma foto da fatura ou um PDF menor (até 10MB)?";
      } else if (final === "reject_unreadable" || final === "reject_low_confidence") {
        body = "a foto da fatura ficou um pouco baixa. Pode mandar de novo mostrando o nome do titular e o consumo em kWh, por favor?";
      } else if (final === "reject_not_invoice") {
        body = "o arquivo que recebi não parece ser a fatura de energia. Pode me enviar a última conta de luz (PDF ou foto)?";
      } else if (final === "reject_holder_mismatch") {
        body = "vi que a fatura está em nome de outra pessoa. Você é da família e tem autorização do titular pra seguir com o cadastro?";
      }
      postText = `${prefix}${body}`;
      // marca invoice_rejected_notified para evitar duplicar no próximo turno.
      await applyPatch({
        account_id, phone,
        patch: { extras: { ...extras, invoice_rejected_notified: true, invoice_rejected_notified_at: new Date().toISOString() } },
        events: [],
        source: "post_validate_invoice",
        correlation_id,
      });
    } else if (validateResult.success !== false) {
      // FAIL-SAFE — tool rodou mas não devolveu `final` reconhecido (ex.: data
      // undefined ou shape inesperado). Em vez de silenciar o cliente, pedimos
      // reenvio e marcamos como rejeitado para destravar o próximo turno.
      postText = `${prefix}não consegui processar sua fatura agora. Pode reenviar como PDF ou uma foto bem nítida da última conta, por favor?`;
      await applyPatch({
        account_id, phone,
        patch: {
          extras: {
            ...extras,
            invoice_rejected_notified: true,
            invoice_rejected_notified_at: new Date().toISOString(),
            last_media_reject_reason: "no_validator_result",
          },
          document_status: "rejected" as any,
        },
        events: [{ type: "invoice_rejected", priority: "high", source: "automation",
          payload: { reason: "no_validator_result" } }],
        source: "post_validate_invoice",
        correlation_id,
      });
    }
    if (postText) {
      agentResult = { ...agentResult, messages: [postText] };
    }
  }

  // Post-tool deterministic rewrite — validate_green_identity:
  // aprovação → confirma e inicia cadastro (handoff já marcado pela tool).
  // rejeição (não é doc OU titular diferente) → pede reenvio do RG/CNH do titular.
  const identityResult = toolResults.find((r) => r.name === "validate_green_identity");
  if (identityResult) {
    const refreshedState: any = (await loadState(account_id, phone)) ?? afterSupervisor;
    const extras = (refreshedState?.extras ?? {}) as Record<string, unknown>;
    const nome = (extras.client_name as string | undefined) ?? "";
    const data = (identityResult.data ?? identityResult.result?.data ?? {}) as Record<string, unknown>;
    const match = Boolean(data.match);
    const isIdDoc = Boolean(data.is_id_document);
    const expectedName = (data.expected_name as string | undefined) ?? (extras.invoice_holder_name as string | undefined) ?? "";
    await trace({
      account_id, phone, step: "post_validate_identity.inspect", level: "standard",
      payload: {
        match, is_id_document: isIdDoc,
        classification: data.classification ?? null,
        confidence: data.confidence ?? null,
        doc_name: data.extracted_name ?? null,
        expected_name: expectedName || null,
      },
      correlation_id,
    });
    const prefix = nome ? `${nome}, ` : "";
    let postText = "";
    if (match) {
      postText = `${prefix}documento confirmado! ✅ Vou iniciar seu cadastro agora e já retorno por aqui em instantes. 🚀\n\nEm seguida um especialista da nossa equipe vai assumir o atendimento para finalizar com você.`;
    } else if (isIdDoc && expectedName) {
      const firstExp = expectedName.split(/\s+/)[0];
      postText = `${prefix}o documento que recebi parece estar em outro nome. Pra prosseguir preciso do RG ou CNH de ${firstExp}, que é o titular da fatura. Pode me enviar?`;
    } else if (!isIdDoc) {
      postText = `${prefix}o arquivo que recebi não parece ser RG ou CNH. Pode me enviar uma foto nítida do RG ou da CNH do titular da fatura, por favor?`;
    } else {
      postText = `${prefix}não consegui ler bem o documento. Pode reenviar uma foto nítida do RG ou da CNH do titular, por favor?`;
    }
    agentResult = { ...agentResult, messages: [postText] };
  }

  // Patch sugerido pelo specialist (não-tool) via state-engine
  if (Object.keys(agentResult.suggested_state_patch).length || agentResult.events.length) {
    await applyPatch({
      account_id, phone,
      patch: agentResult.suggested_state_patch,
      events: agentResult.events,
      source: `specialist:${resolved.specialist}`,
      correlation_id,
    });
  }

  // Automation router — agrega events do specialist + tools e dispara automações.
  const allEvents = [
    ...agentResult.events,
    ...toolResults.flatMap((r) => (r.events ?? []) as any[]),
  ];
  const refreshed = (await loadState(account_id, phone)) ?? afterSupervisor;
  // No modo sandbox (simulador interno), pulamos o automation router para evitar
  // efeitos colaterais externos (notificações para contatos cadastrados, CRM,
  // follow-ups, handoff para humano, etc.).
  const automations = body.sandbox
    ? []
    : await dispatchAutomations({
        account_id, phone, correlation_id, state: refreshed, events: allEvents,
      });

  // Behavior engine → transport
  const prepared = prepareMessages(agentResult.messages);
  // Phase 6 — degraded mode limita número de chunks enviados.
  const chunkLimited = prepared.slice(0, Math.max(1, degraded.chunk_limit));
  await trace({
    account_id, phone, step: "behavior_chunks_generated", level: "standard",
    payload: { count: chunkLimited.length, original: prepared.length, degraded_mode: pressure.mode }, correlation_id,
  });

  // Phase 5 — transport orchestrator (lock → typing → send → record).
  const instance = await resolveInstanceName(account_id, (state as any)?.whatsapp_instance ?? null);
  const dryRun = !!body.sandbox
    || !Deno.env.get("EVOLUTION_API_URL")
    || !Deno.env.get("EVOLUTION_API_KEY");
  const sent = await withTimeout(
    "transport",
    // Cada parte inclui "digitando", pausa humana e busca do contato no provedor (WAHA).
    25_000 * Math.max(chunkLimited.length, 1),
    () => timed("transport.send", account_id, correlation_id, () => sendOrchestrated({
      account_id, correlation_id, phone, instance, textChunks: chunkLimited.map((p) => p.text), dryRun,
    })),
    () => ({ delivered: false, chunks: 0, events: [], lock_acquired: false } as any),
  );

  // Resiliência: quando o transporte falha (ex.: Evolution 502 persistente),
  // re-enfileira o turno para que process-pending-ai chame o agent de novo
  // em ~20s. Limite máximo de 2 reenfileiramentos para evitar loop.
  try {
    if (chunkLimited.length > 0 && !sent.delivered && !dryRun) {
      const latestState = (await loadState(account_id, phone)) ?? afterSupervisor;
      const latestExtras = ((latestState as any)?.extras ?? {}) as Record<string, unknown>;
      const retryCount = Number(latestExtras.send_retry_count ?? 0);
      if (retryCount < 2) {
        const failedChunks = (sent.events ?? []).filter((e: any) => e.status === "failed").length;
        await trace({
          account_id, phone, step: "transport.send_failed_requeue", level: "minimal",
          payload: { failed_chunks: failedChunks, retry_count: retryCount + 1 },
          correlation_id,
        });
        await applyPatch({
          account_id, phone,
          patch: { extras: { ...latestExtras, send_retry_count: retryCount + 1, last_send_failed_at: new Date().toISOString() } },
          events: [],
          source: "transport.send_failed",
          correlation_id,
        });
        await _svcClient.from("whatsapp_pending_responses").insert({
          account_id,
          phone,
          scheduled_at: new Date(Date.now() + 20_000).toISOString(),
          processed: false,
        });
      } else {
        await trace({
          account_id, phone, step: "transport.send_failed_permanent", level: "minimal",
          payload: { retry_count: retryCount }, correlation_id,
        });
      }
    } else if (chunkLimited.length > 0 && sent.delivered) {
      // Reset contador quando o envio sai com sucesso.
      const latestState = (await loadState(account_id, phone)) ?? afterSupervisor;
      const latestExtras = ((latestState as any)?.extras ?? {}) as Record<string, unknown>;
      if (Number(latestExtras.send_retry_count ?? 0) > 0) {
        await applyPatch({
          account_id, phone,
          patch: { extras: { ...latestExtras, send_retry_count: 0 } },
          events: [], source: "transport.send_recovered", correlation_id,
        });
      }
    }
  } catch (e) {
    console.error("[agent-v2] send_failed_requeue error", e);
  }

  // Tools diferidas (mídia) — rodam APÓS o envio do texto.
  for (const tc of postTextTools) {
    const currentState = (await loadState(account_id, phone)) ?? afterSupervisor;
    const r = await withTimeout(
      `tool:${tc.name}`,
      DEFAULT_TIMEOUTS.toolMs,
      () => executeTool({
        ctx: { account_id, phone, state: currentState, message, correlation_id, media },
        tool_name: tc.name,
        args: tc.args,
      }),
      () => ({ ok: false, error: "tool_timeout", events: [] } as any),
    );
    toolResults.push({ name: tc.name, ...r });
  }

  // Phase 5 — registra mensagens do assistant na memória curta.
  if (chunkLimited.length) {
    const joined = chunkLimited.map((p) => p.text).join("\n\n");
    await appendMessage({ account_id, phone, role: "assistant", content: joined, correlation_id });
  }

  await trace({
    account_id, phone, step: "agent.completed",
    level: "minimal", duration_ms: Date.now() - t0,
    payload: {
      phase: 6, specialist: resolved.specialist, intent: sup.intent,
      chunks: chunkLimited.length, rag_cache_hit: ragOut.cache_hit,
      model: routeDecision.selected_model, escalated_from: routeDecision.escalated_from ?? null,
      compression_ratio: compression.ratio, pressure: pressure.pressure_level,
      tier: priority.tier, cost_cents: routeDecision.estimated_cost_cents,
      savings_cents: routeDecision.estimated_savings_cents,
    },
    correlation_id,
  });

  await recordMetric({ account_id, correlation_id, metric: "turn.total_ms",
    value: Date.now() - t0, dims: { phase: 6, specialist: resolved.specialist } });

  return json({
    ok: true, phase: 6, correlation_id, routed: true,
    fast_path: { bypass: false },
    supervisor: sup,
    specialist: resolved.specialist,
    messages: chunkLimited.map((p) => p.text),
    tool_results: toolResults,
    automations,
    transport: sent,
    rag: { cache_hit: ragOut.cache_hit, chunks: ragOut.chunks.length, latency_ms: ragOut.latency_ms },
    phase6: {
      pressure: pressure.pressure_level, mode: pressure.mode,
      tier: priority.tier, score: priority.score,
      profile: profile.profile, model: routeDecision.selected_model,
      escalated_from: routeDecision.escalated_from ?? null,
      compression_ratio: compression.ratio,
      cost_cents: routeDecision.estimated_cost_cents,
      savings_cents: routeDecision.estimated_savings_cents,
    },
    note: "Fase 6 v2 (model router + compression + queue pressure + adaptive cost + analytics).",
  });
});

async function loadRecentSent(_account_id: string, _phone: string): Promise<string[]> {
  // Stub Fase 3: histórico real virá quando o transport for plugado.
  return [];
}

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}