import "../_evolution_bridge.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { resolveAccountId } from "../_account.ts";
import { cleanAIText } from "../_ai_text.ts";
import { extractIntroducedName, extractPersonName } from "../_person-name.ts";
import { getBrazilianPhoneVariant, normalizeBrazilianPhone, resolveExistingWhatsappJid, resolvePreferredWhatsappChatNumber } from "../_phone.ts";
import { logTextUsage, extractGeminiTokens } from "../_shared/ai-usage.ts";
import { retrieveRelevantContext } from "../_shared/rag.ts";
import { reportApiFailure, reportApiSuccess } from "../_health.ts";
import { buildAgentSystemPrompt, buildCalendarBlock } from "../_ai_system_prompt.ts";
import { getBrtNowParts, buildIgreenProductsPromptBlock, buildGreenSimulationReply, buildGreenKnownDiscountBlock, buildGreenDistributorStateReply } from "../_igreen_flow.ts";
import { openAIGeminiShapeFallback, markProviderOutOfCredits, isProviderOutOfCredits, detectCreditError } from "../_shared/ai-fallback/index.ts";
import { getPrimaryProvider } from "../_shared/ai-provider/primary.ts";
import { resolveInstanceContext, sendWhatsAppText as providerSendText, sendWhatsAppMedia as providerSendMedia } from "../_wa_provider.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// Detecta se a resposta contém código de function call ao invés de texto natural
function containsFunctionCallCode(text: string): boolean {
  const codePatterns = [
    /print\s*\(/i,
    /default_api\./i,
    /check_available_slots\s*\(/i,
    /create_appointment\s*\(/i,
    /cancel_appointment\s*\(/i,
    /reschedule_appointment\s*\(/i,
    /list_appointments\s*\(/i,
    /confirm_appointment\s*\(/i,
    /update_appointment_tags\s*\(/i,
    /\w+_api\.\w+\s*\(/i,
    /```[\s\S]*```/,
  ];
  return codePatterns.some(pattern => pattern.test(text));
}

// Tenta extrair uma chamada de função do texto com código
function extractFunctionCallFromText(text: string): { name: string; args: Record<string, string> } | null {
  const pattern = /(check_available_slots|create_appointment|cancel_appointment|reschedule_appointment|list_appointments|confirm_appointment|update_appointment_tags)\s*\(\s*([^)]*)\)/i;
  
  const match = text.match(pattern);
  if (match) {
    const funcName = match[1];
    const argsStr = match[2];
    const args: Record<string, string> = {};
    
    const argMatches = argsStr.matchAll(/(\w+)\s*=\s*['"]?([^'",)]+)['"]?/g);
    for (const argMatch of argMatches) {
      args[argMatch[1]] = argMatch[2].trim();
    }
    
    return { name: funcName, args };
  }
  return null;
}

// Tool definitions for function calling
const schedulingTools = {
  function_declarations: [
    {
      name: "check_available_slots",
      description: "Verifica horários disponíveis para agendamento em uma data específica. Use quando o cliente perguntar sobre disponibilidade ou quiser agendar.",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "Data para verificar disponibilidade no formato YYYY-MM-DD"
          }
        },
        required: ["date"]
      }
    },
    {
      name: "create_appointment",
      description: "Cria um novo agendamento após confirmar data, horário e serviço com o cliente.",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "Data do agendamento no formato YYYY-MM-DD"
          },
          time: {
            type: "string",
            description: "Horário do agendamento no formato HH:MM"
          },
          title: {
            type: "string",
            description: "Tipo de serviço ou título do agendamento"
          },
          description: {
            type: "string",
            description: "Detalhes adicionais ou observações"
          },
          client_name: {
            type: "string",
            description: "Nome do cliente informado durante a conversa"
          }
        },
        required: ["date", "time", "title"]
      }
    },
    {
      name: "cancel_appointment",
      description: "Cancela um agendamento existente do cliente. O telefone do cliente é detectado automaticamente pelo contexto da conversa — se o cliente tiver apenas 1 agendamento ativo, você NÃO precisa informar date/time (deixe vazio) e o sistema cancela o próximo agendamento dele. Só informe date/time quando o cliente tiver vários agendamentos e quiser cancelar um específico.",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "OPCIONAL. Data do agendamento a cancelar (YYYY-MM-DD). Deixe vazio para cancelar o próximo agendamento do cliente."
          },
          time: {
            type: "string",
            description: "OPCIONAL. Horário do agendamento a cancelar (HH:MM). Deixe vazio para cancelar o próximo agendamento do cliente."
          }
        },
        required: []
      }
    },
    {
      name: "reschedule_appointment",
      description: "Reagenda o agendamento existente do cliente. O telefone do cliente é detectado automaticamente — você NÃO precisa perguntar qual agendamento reagendar quando ele só tem 1 ativo; o sistema encontra sozinho pelo telefone. Basta informar a nova data e horário.",
      parameters: {
        type: "object",
        properties: {
          appointmentId: {
            type: "string",
            description: "ID do agendamento existente a reagendar, se disponível no contexto"
          },
          date: {
            type: "string",
            description: "Nova data do agendamento no formato YYYY-MM-DD"
          },
          time: {
            type: "string",
            description: "Novo horário do agendamento no formato HH:MM"
          },
          title: {
            type: "string",
            description: "Tipo de serviço ou título do agendamento"
          }
        },
        required: ["date", "time"]
      }
    },
    {
      name: "list_appointments",
      description: "Lista os agendamentos futuros do cliente atual (identificado automaticamente pelo telefone da conversa). Use SEMPRE que o cliente pedir para remarcar, cancelar, confirmar ou consultar os agendamentos dele, para descobrir data/hora sem precisar perguntar.",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "Data opcional para filtrar agendamentos no formato YYYY-MM-DD"
          }
        },
        required: []
      }
    },
    {
      name: "confirm_appointment",
      description: "Confirma a presença do cliente em um agendamento. Use quando o cliente disser que confirma, que vai comparecer, responder SIM a um lembrete, etc.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    },
    {
      name: "update_appointment_tags",
      description: "Adiciona ou remove tags de um agendamento (ex: realizado, no-show, reagendado).",
      parameters: {
        type: "object",
        properties: {
          appointmentId: {
            type: "string",
            description: "ID do agendamento"
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Tags para adicionar ou remover"
          },
          action: {
            type: "string",
            description: "Ação: 'add' para adicionar ou 'remove' para remover tags"
          }
        },
        required: ["tags"]
      }
    },
    {
      name: "send_location",
      description: "Envia a localização do negócio (pin no mapa) para o cliente via WhatsApp. Use quando o cliente perguntar 'onde fica?', 'qual o endereço?', 'como chego aí?', 'me manda a localização', 'localização', 'endereço', etc.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    },
    {
      name: "transfer_to_department",
      description: "Transfere o atendimento para outro departamento (outro número de WhatsApp do mesmo negócio). Use quando o cliente pedir algo fora do escopo deste número (ex.: vendas, suporte, financeiro) e existir um departamento mais adequado disponível. O sistema enviará automaticamente uma mensagem de transição pelo departamento de destino.",
      parameters: {
        type: "object",
        properties: {
          department_slug: {
            type: "string",
            description: "Slug do departamento de destino (ex.: 'vendas', 'suporte', 'financeiro'). Use exatamente o slug listado em DEPARTAMENTOS DISPONÍVEIS."
          },
          reason: {
            type: "string",
            description: "Motivo curto da transferência (ex.: 'Cliente quer falar com vendas')."
          }
        },
        required: ["department_slug"]
      }
    },
    {
      name: "request_human_handoff",
      description: "Transfere o atendimento para um ATENDENTE HUMANO da equipe. Use SEMPRE que o cliente: (a) pedir explicitamente para falar com humano/atendente/responsável, (b) tiver demanda fora do escopo da IA (cancelamento, trancamento, reclamação, problema de pagamento, situação delicada), (c) demonstrar irritação/insatisfação, (d) você não souber resolver após tentar. NUNCA diga que houve 'problema técnico'. Apenas chame esta tool e o sistema notifica a equipe automaticamente.",
      parameters: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Motivo curto da transferência (ex.: 'Cliente quer trancar matrícula por motivo de saúde')."
          }
        },
        required: ["reason"]
      }
    },
    {
      name: "send_product_video",
      description: "Envia o vídeo institucional de um produto Igreen (Conexão Green, Conexão Telecom, Conexão Expansão) para o cliente via WhatsApp. Opcionalmente envia uma mensagem de texto (intro_message) ANTES do vídeo. Em seguida agenda automaticamente um follow-up 2 minutos depois ('Conseguiu ver, {nome}?'). Após chamar esta tool, NÃO escreva nenhuma mensagem adicional fora dela.",
      parameters: {
        type: "object",
        properties: {
          product_key: {
            type: "string",
            description: "Chave do produto: 'green' (Conexão Green), 'telecom' (Conexão Telecom) ou 'expansao' (Conexão Expansão)."
          },
          intro_message: {
            type: "string",
            description: "Mensagem de texto enviada ANTES do vídeo (ex.: 'Prazer em te conhecer, João! ...'). Use o primeiro nome real do cliente. Opcional."
          }
        },
        required: ["product_key"]
      }
    },
    {
      name: "add_contact_tag",
      description: "Adiciona uma TAG ao contato atual no CRM. Use APENAS as tags previstas no fluxo Conexão Green: 'em atendimento' (após cliente reagir ao vídeo), 'enviou fatura' (depois que validar a fatura com validate_green_invoice retornando match=true) e 'enviou documento' (depois que validar o documento de identificação com validate_green_identity retornando match=true). Nunca repita uma tag já existente. Ao adicionar uma tag o sistema move o card automaticamente para a etapa configurada.",
      parameters: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Nome exato da tag a adicionar (lowercase). Ex.: 'em atendimento', 'enviou fatura', 'enviou documento'." }
        },
        required: ["tag"]
      }
    },
    {
      name: "save_green_lead_field",
      description: "Salva um campo estruturado do lead Conexão Green para não se perder no meio da conversa. Use sempre que o cliente informar um dado relevante.",
      parameters: {
        type: "object",
        properties: {
          field: {
            type: "string",
            description: "Campo a salvar. Valores aceitos: 'estado', 'distribuidora', 'tipo_conta' (residencial|comercial), 'nome_cliente' (primeiro nome que o cliente disse), 'valor_fatura' (apenas número em reais)."
          },
          value: { type: "string", description: "Valor a salvar (texto)." }
        },
        required: ["field", "value"]
      }
    },
    {
      name: "validate_green_invoice",
      description: "Use SEMPRE que o cliente enviar QUALQUER imagem ou PDF onde supostamente seria a FATURA DE ENERGIA. ANTES de chamar a tool você é OBRIGADO a analisar o OCR e classificar o documento em document_type: 'fatura_energia' (consta kWh, distribuidora de energia, energia elétrica, leitura, conta de luz) ou 'outro' (boleto de aluguel, fatura de telefone/internet/cartão, condomínio, IPTU, água, comprovante, contrato, etc.). Também informe a distribuidora e a UF que aparecem na fatura. A tool valida tipo, distribuidora/UF e o nome do titular. Retorna instruction com o que dizer ao cliente.",
      parameters: {
        type: "object",
        properties: {
          extracted_name: { type: "string", description: "Nome COMPLETO do titular impresso na fatura." },
          extracted_value: { type: "number", description: "Valor total da fatura em reais (opcional)." },
          document_type: { type: "string", description: "Classifique o documento: 'fatura_energia' se for claramente uma conta de luz/energia elétrica (tem kWh, distribuidora, leitura). 'outro' para qualquer coisa diferente (aluguel, telefone, internet, cartão, condomínio, IPTU, água, contrato, comprovante, etc.). NUNCA chute 'fatura_energia' por padrão." },
          distributor_in_invoice: { type: "string", description: "Nome da distribuidora de energia identificada na fatura (ex.: 'Celesc', 'Enel SP', 'Equatorial PA'). Vazio se não for fatura de energia." },
          state_in_invoice: { type: "string", description: "UF da fatura, identificada pelo endereço/cabeçalho (ex.: 'SC', 'SP'). Vazio se não for fatura de energia." }
        },
        required: ["extracted_name"]
      }
    },
    {
      name: "validate_green_identity",
      description: "Use SEMPRE que o cliente enviar QUALQUER imagem ou PDF que seria o documento de identificação. ANTES de chamar a tool você é OBRIGADO a classificar em document_type: 'rg', 'cnh' ou 'outro' (qualquer coisa que não seja documento oficial de identificação com foto). A tool compara o nome com o titular da fatura. Retorna instruction com o próximo passo.",
      parameters: {
        type: "object",
        properties: {
          extracted_name: { type: "string", description: "Nome COMPLETO impresso no documento de identificação." },
          document_type: { type: "string", description: "Tipo do documento enviado: 'rg', 'cnh' ou 'outro'. Use 'outro' para qualquer coisa que não seja RG ou CNH (selfie, comprovante, fatura, outro contrato, etc.)." }
        },
        required: ["extracted_name"]
      }
    },
    {
      name: "get_distributor_discount",
      description: "FONTE DE VERDADE do desconto da Conexão Green por distribuidora e estado. Use SEMPRE antes de simular economia, falar do percentual de desconto, ou cair no fallback 'vou verificar com a equipe'. Retorna { found, discount_min_percent, discount_max_percent, min_bill, notes } — a FAIXA varia conforme o consumo do cliente. SEMPRE comunique como 'você pode economizar ATÉ X%' usando o valor MÁXIMO. NÃO diferencie residencial/comercial — o desconto é o mesmo. Se found=false, aí sim avise educadamente que vai confirmar com a equipe.",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", description: "UF do cliente (ex.: 'PA', 'SC', 'SP'). Aceita também o nome do estado, mas prefira a sigla." },
          distributor: { type: "string", description: "Nome da distribuidora informada pelo cliente (ex.: 'Equatorial', 'Celesc', 'Enel SP', 'Cemig', 'CPFL')." }
        },
        required: ["state", "distributor"]
      }
    },
    {
      name: "mark_lead_uninterested",
      description: "Marca o lead como SEM INTERESSE quando o cliente disser explicitamente que não tem interesse, não quer mais receber mensagens, pediu para parar, encerrou o contato ou recusou a oferta de forma clara. Adiciona a tag 'sem-interesse' no contato e BLOQUEIA QUALQUER follow-up futuro automaticamente. NÃO use por inatividade ou silêncio — use apenas com declaração explícita do cliente.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Motivo curto informado ou inferido (ex.: 'não tem interesse', 'pediu para parar', 'já contratou outro')." }
        },
        required: []
      }
    },
    {
      name: "send_promotional_image",
      description: "Envia AUTOMATICAMENTE a mensagem-resumo do benefício EAD + a imagem promocional pré-cadastrada para o cliente via WhatsApp. Use APENAS no final da ETAPA 7 do Fonseca Brothers JJ (cliente de outra cidade que aceitou o curso EAD), assim que receber o nome completo. A tool já envia o texto de resumo (Excelente / Seu benefício ficou registrado...) E a imagem — você NÃO precisa escrever o resumo antes. Após chamar esta tool, NÃO escreva mais nada.",
      parameters: {
        type: "object",
        properties: {
          client_name: { type: "string", description: "Nome completo do cliente conforme enviado por ele (será usado no resumo do benefício)." },
          caption: { type: "string", description: "Texto curto opcional que acompanha a imagem (padrão: 'Segue o passo a passo para acessar seu curso EAD 👊🎁')." }
        },
        required: ["client_name"]
      }
    },
    {
      name: "send_catalog",
      description: "Envia um catálogo (imagem ou PDF) cadastrado pela empresa diretamente no WhatsApp do cliente. Use SEMPRE que o cliente pedir catálogo, tabela de preços, lista de produtos, portfólio ou material equivalente, e a lista CATÁLOGOS DISPONÍVEIS estiver presente no contexto. Após chamar esta tool com sucesso, NÃO escreva outra mensagem — o arquivo já foi enviado.",
      parameters: {
        type: "object",
        properties: {
          catalog_name: { type: "string", description: "Nome exato do catálogo desejado conforme a lista CATÁLOGOS DISPONÍVEIS. Omita se houver apenas um catálogo." }
        },
        required: []
      }
    }
  ]
};

// Retry with exponential backoff for Gemini API rate limits
async function fetchGeminiWithRetry(apiKey: string, payload: any, maxRetries = 3): Promise<any> {
  // Modelo fixo em gemini-2.5-flash — mais barato e estável que gemini-flash-latest (Gemini 3 Flash),
  // mantendo qualidade suficiente para atendimento WhatsApp.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      reportApiFailure("gemini", e instanceof Error ? e.message : "fetch failed").catch(() => {});
      throw e;
    }
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : Math.pow(2, attempt) * 2000 + Math.random() * 1000;
      console.log(`Gemini 429 rate limit, retrying in ${Math.round(waitMs)}ms (attempt ${attempt + 1}/${maxRetries})`);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }
    if (!response.ok) {
      const errText = await response.text();
      console.error("Gemini error:", errText);
      if (detectCreditError(response.status, errText)) {
        markProviderOutOfCredits("gemini");
        throw new Error(`gemini_credits_exhausted:${errText.slice(0, 200)}`);
      }
      if (response.status >= 500 || response.status === 401 || response.status === 403) {
        reportApiFailure("gemini", `HTTP ${response.status}: ${errText.slice(0, 200)}`).catch(() => {});
      }
      throw new Error(`Gemini API error: ${response.status}`);
    }
    reportApiSuccess("gemini").catch(() => {});
    return response;
  }
  reportApiFailure("gemini", "Rate limit exceeded after retries").catch(() => {});
  throw new Error("Gemini API rate limit exceeded after retries");
}

// Wrapper que tenta Gemini e, em qualquer falha terminal (incluindo 429
// pós-retries, 5xx, créditos esgotados), cai para OpenAI mantendo o mesmo
// shape de resposta esperado pelo loop de tool calling.
async function callLLMWithToolsFallback(
  apiKey: string,
  payload: any,
  ctx: { phone?: string; account_id?: string },
): Promise<{ data: any; provider: "gemini" | "openai"; model?: string }> {
  const primary = await getPrimaryProvider();
  const sys = payload?.systemInstruction?.parts?.[0]?.text ?? "";
  const tools = Array.isArray(payload?.tools) ? payload.tools[0] : payload?.tools;

  const tryOpenAI = async (reason: string) => {
    const fb = await openAIGeminiShapeFallback({
      systemPrompt: sys,
      contents: payload?.contents ?? [],
      tools,
      model: "gpt-4o-mini",
      maxTokens: 2000,
      temperature: 0.6,
      ctx: { reason, ...ctx },
    });
    if (fb) return { data: fb, provider: "openai" as const, model: fb._fallback_model };
    return null;
  };

  const tryGemini = async () => {
    if (!apiKey) return null;
    if (isProviderOutOfCredits("gemini")) return null;
    try {
      const res = await fetchGeminiWithRetry(apiKey, payload);
      const data = await res.json();
      return { data, provider: "gemini" as const, model: "gemini-2.5-flash" };
    } catch (e) {
      const msg = (e as Error).message || "";
      console.warn(`[whatsapp-ai-agent] Gemini falhou (${msg})`);
      return null;
    }
  };

  // Admin escolheu OpenAI como padrão → tenta OpenAI primeiro; cai pra Gemini.
  if (primary === "openai") {
    const r1 = await tryOpenAI("admin_pref_openai_primary");
    if (r1) return r1;
    const r2 = await tryGemini();
    if (r2) return r2;
    throw new Error("All AI providers unavailable");
  }

  // Padrão (Gemini primeiro).
  if (apiKey && !isProviderOutOfCredits("gemini")) {
    try {
      const res = await fetchGeminiWithRetry(apiKey, payload);
      const data = await res.json();
      return { data, provider: "gemini", model: "gemini-2.5-flash" };
    } catch (e) {
      const msg = (e as Error).message || "";
      console.warn(`[whatsapp-ai-agent] Gemini falhou (${msg}); tentando OpenAI...`);
      const r = await tryOpenAI(msg.includes("credits") ? "gemini_credits_exhausted" : "gemini_error");
      if (r) return r;
      throw e;
    }
  }
  // Sem Gemini disponível → vai direto pra OpenAI
  const r = await tryOpenAI(apiKey ? "gemini_circuit_open_credits" : "gemini_no_api_key");
  if (r) return r;
  throw new Error("All AI providers unavailable");
}

// Detecta se o texto do cliente é claramente um pedido de atendimento humano.
function isHumanHandoffRequest(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = String(text).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const patterns = [
    /\bfalar (com )?(uma? )?(atendente|humano|pessoa|alguem|gente|consultor|vendedor|responsavel)\b/,
    /\bquero (falar|conversar) com (alguem|atendente|humano|uma pessoa|gente)\b/,
    /\b(atendente|humano|pessoa real)\b.*\b(por favor|agora|urgente)?\b/,
    /\bme transfere\b/,
    /\btransfere para (um )?(atendente|humano)\b/,
    /\bchama (um )?(atendente|humano|gerente)\b/,
    /\bnao quero (falar|conversar) com (a )?(ia|bot|robo|maquina)\b/,
  ];
  return patterns.some((re) => re.test(t));
}

function normalizeTextForIntent(text: string | null | undefined): string {
  return String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function titleCaseName(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function getGreenNameStepFirstName(recentMessages: any[] | null | undefined, messageContent: string | null | undefined): string | null {
  const raw = String(messageContent || "").replace(/["“”]/g, "").trim();
  if (!raw || raw.length > 60 || !/[a-zA-ZÀ-ÿ]{2,}/.test(raw)) return null;
  const normalized = normalizeTextForIntent(raw);
  if (/(conexao green|energia|desconto|fatura|conta|celesc|cemig|copel)/i.test(normalized)) return null;

  // A IA quebra a saudação em várias bolhas (ex.: "...Conexão Green 😊" e
  // depois "Antes de te explicar tudo, com quem tenho o prazer..."). Por isso
  // analisamos as últimas mensagens do assistente em conjunto, e não apenas a
  // última. Também consideramos o último bloco contíguo de mensagens do bot
  // antes do cliente responder.
  const assistantTail: string[] = [];
  for (let i = (recentMessages || []).length - 1; i >= 0; i--) {
    const m: any = (recentMessages as any)[i];
    if (!m) continue;
    if (m.from_me) {
      const txt = m.ai_content || m.content;
      if (typeof txt === "string") assistantTail.unshift(txt);
    } else {
      // pula a mensagem atual do cliente; se acharmos outra do cliente, paramos
      if (assistantTail.length > 0) break;
    }
    if (assistantTail.length >= 6) break;
  }
  const combinedNorm = normalizeTextForIntent(assistantTail.join(" \n "));
  const askedForName =
    combinedNorm.includes("como posso te chamar") ||
    combinedNorm.includes("com quem eu tenho o prazer de falar") ||
    combinedNorm.includes("com quem tenho o prazer de falar") ||
    combinedNorm.includes("antes de te explicar tudo") ||
    combinedNorm.includes("qual o seu nome") ||
    combinedNorm.includes("qual seu nome");
  if (!askedForName) return null;
  const mentionsGreen =
    combinedNorm.includes("conexao green") ||
    combinedNorm.includes("igreen") ||
    combinedNorm.includes("i green");
  if (!mentionsGreen) return null;

  return titleCaseName(raw).split(/\s+/)[0] || null;
}

function extractGreenFirstNameFromHistory(messages: any[] | null | undefined): string | null {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const assistant = list[i];
    if (!assistant?.from_me) continue;
    const asked = normalizeTextForIntent(assistant.ai_content || assistant.content || "");
    if (!asked.includes("com quem eu tenho o prazer de falar") && !asked.includes("como posso te chamar")) continue;
    const reply = list.slice(i + 1).find((m: any) => !m?.from_me && typeof (m?.content || m?.ai_content) === "string");
    const raw = String(reply?.content || reply?.ai_content || "").replace(/["“”]/g, "").trim();
    const parsed = extractPersonName(raw);
    if (parsed?.firstName && raw.length <= 60) return parsed.firstName;
  }
  return null;
}

function buildGreenIntroMessage(firstName: string): string {
  return `Prazer em falar com você, ${firstName}. Para eu te ajudar da melhor forma, me conta: você está buscando?\n1 - Economia na conta de luz sem instalar nada\n2 - Planos de telefonia e internet para seu telefone\n3 - Como se tornar um Licenciado da iGreen e ganhar dinheiro vendendo assinaturas e placas solares`;
}

function parseGreenInvoiceFromOcr(text: string | null | undefined): null | {
  extractedName: string;
  extractedValue?: number;
  distributor: string;
  state: string;
} {
  const raw = String(text || "");
  if (!raw.trim()) return null;
  const norm = normalizeTextForIntent(raw);
  const isMediaAnalysis = /\[(documento|imagem|image|foto)\s*-\s*(analise|análise)\]/i.test(raw)
    || norm.includes("conteudo extraido:")
    || norm.includes("conteudo extraido");
  if (!isMediaAnalysis) return null;

  const hasEnergySignals = [
    /\bkwh\b/i,
    /energia eletrica|energia elétrica/i,
    /nota fiscal de energia/i,
    /leitura atual|leitura anterior/i,
    /consumo faturado|unidade consumidora/i,
    /total a pagar|valor a pagar/i,
  ].filter((re) => re.test(raw)).length;
  const distributorMap: Array<[RegExp, string, string]> = [
    [/\bcelesc\b/i, "Celesc", "SC"],
    [/\bcemig\b/i, "Cemig", "MG"],
    [/\bcopel\b/i, "Copel", "PR"],
    [/\blight\b/i, "Light", "RJ"],
    [/\bcpfl\b/i, "CPFL", "SP"],
    [/\bedp\b/i, "EDP", "ES"],
    [/\benel\s*(sp|sao paulo|são paulo)?\b/i, "Enel", "SP"],
    [/\bequatorial\b/i, "Equatorial", "PA"],
    [/\benergisa\b/i, "Energisa", "MT"],
    [/\bneoenergia\b/i, "Neoenergia", "BA"],
  ];
  const distributorHit = distributorMap.find(([re]) => re.test(raw));
  if (hasEnergySignals < 2 || !distributorHit) return null;

  const nameMatch = raw.match(/(?:NOME|TITULAR|NOME DO CLIENTE)\s*:?\s*([^\n\r]{5,120})/i);
  const extractedName = titleCaseName(String(nameMatch?.[1] || "")
    .replace(/\b(UNIDADE CONSUMIDORA|CPF\/CNPJ|ENDERECO|ENDEREÇO).*$/i, "")
    .trim());
  if (!extractedName || extractedName.split(/\s+/).length < 2) return null;

  const totalMatch = raw.match(/(?:TOTAL A PAGAR|VALOR A PAGAR|VALOR TOTAL)\s*[\n\r\s:]*R?\$?\s*([0-9]{1,5}(?:[.,][0-9]{2})?)/i);
  const extractedValue = totalMatch
    ? Number(totalMatch[1].replace(/\./g, "").replace(",", "."))
    : undefined;
  const stateMatch = raw.match(/\b(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\b/);

  return {
    extractedName,
    extractedValue: Number.isFinite(extractedValue) ? extractedValue : undefined,
    distributor: distributorHit[1],
    state: stateMatch?.[1] || distributorHit[2],
  };
}

function isLikelyGreenInvoiceMediaOcr(text: string | null | undefined): boolean {
  const raw = String(text || "");
  if (!raw.trim()) return false;
  const norm = normalizeTextForIntent(raw);
  const isMediaAnalysis = /\[(documento|imagem|image|foto)\s*-\s*(analise|análise)\]/i.test(raw)
    || norm.includes("conteudo extraido");
  if (!isMediaAnalysis) return false;
  const signals = [
    /\bkwh\b/i,
    /energia eletrica|energia elétrica/i,
    /nota fiscal de energia/i,
    /documento auxiliar da nota fiscal/i,
    /unidade consumidora/i,
    /leitura atual|leitura anterior/i,
    /consumo faturado/i,
    /total a pagar|valor a pagar/i,
    /\bcelesc\b|\bcemig\b|\bcopel\b|\blight\b|\bcpfl\b|\bedp\b|\benel\b|\bequatorial\b|\benergisa\b|\bneoenergia\b/i,
  ].filter((re) => re.test(raw)).length;
  return signals >= 2;
}

function resolveGreenVideoUrl(videoUrl: string | null | undefined): string {
  const raw = String(videoUrl || "").trim();
  // Legacy public URL replaced — bucket is now private. The video is sent
  // by other paths that already produce signed URLs via _media.ts.
  return raw;
}

function isRescheduleIntent(text: string | null | undefined): boolean {
  const t = normalizeTextForIntent(text);
  return /(reagend|remarc|mudar|trocar|alterar)/.test(t);
}

function toDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(base: Date, days: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + days);
  return d;
}

function nextWeekday(base: Date, targetDay: number): Date {
  const current = base.getDay();
  let diff = (targetDay - current + 7) % 7;
  if (diff === 0) diff = 7;
  return addDays(base, diff);
}

function parseAppointmentDateTimeFromText(text: string | null | undefined, today: Date): { date: string; time: string } | null {
  const raw = String(text || "");
  const normalized = normalizeTextForIntent(raw);
  const timeMatch = normalized.match(/\b(?:as|às|a|para)?\s*(\d{1,2})(?::|h)(\d{2})?\b/);
  if (!timeMatch) return null;
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2] || "00");
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  let date: Date | null = null;
  const isoMatch = normalized.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  const brMatch = normalized.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (isoMatch) {
    date = new Date(`${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}T00:00:00`);
  } else if (brMatch) {
    const day = Number(brMatch[1]);
    const month = Number(brMatch[2]) - 1;
    const yearRaw = brMatch[3] ? Number(brMatch[3]) : today.getFullYear();
    const year = yearRaw < 100 ? 2000 + yearRaw : yearRaw;
    date = new Date(year, month, day);
  } else if (/\bdepois de amanha\b/.test(normalized)) {
    date = addDays(today, 2);
  } else if (/\bamanha\b/.test(normalized)) {
    date = addDays(today, 1);
  } else {
    const weekdays: Record<string, number> = {
      domingo: 0,
      segunda: 1,
      "segunda-feira": 1,
      terca: 2,
      "terca-feira": 2,
      quarta: 3,
      "quarta-feira": 3,
      quinta: 4,
      "quinta-feira": 4,
      sexta: 5,
      "sexta-feira": 5,
      sabado: 6,
    };
    for (const [word, day] of Object.entries(weekdays)) {
      if (new RegExp(`\\b${word}\\b`).test(normalized)) {
        date = nextWeekday(today, day);
        break;
      }
    }
  }

  if (!date || Number.isNaN(date.getTime())) return null;
  return { date: toDateKey(date), time };
}

async function claimHandoffNotification(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
): Promise<boolean> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const payload = {
    user_id: userId,
    account_id: accountId,
    phone,
    handed_off_at: now.toISOString(),
    updated_at: now.toISOString(),
  };

  const { data: updated, error: updateError } = await supabase
    .from("whatsapp_ai_sessions")
    .update({ handed_off_at: payload.handed_off_at, updated_at: payload.updated_at })
    .eq("user_id", userId)
    .eq("phone", phone)
    .or(`handed_off_at.is.null,handed_off_at.lt.${cutoff}`)
    .select("id")
    .maybeSingle();

  if (updateError) console.error("claimHandoffNotification update error:", updateError);
  if (updated?.id) return true;

  const { error: insertError } = await supabase
    .from("whatsapp_ai_sessions")
    .insert(payload);

  if (!insertError) return true;
  if (insertError.code !== "23505") console.error("claimHandoffNotification insert error:", insertError);
  return false;
}

// Executa o handoff completo (mensagem ao cliente, notificação, roleta, CRM, follow-up).
async function performHandoff(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
  contactName: string | null,
  aiConfig: any,
) {
  try {
    const claimed = await claimHandoffNotification(supabase, userId, accountId, phone);
    if (!claimed) {
      console.log("performHandoff skipped: recent handoff already notified for", phone);
      return;
    }

    const handoffMsg = aiConfig?.handoff_message
      || "Entendi! Já estou te transferindo para um atendente da nossa equipe. Em instantes alguém vai te responder por aqui. 🙌";
    try { await sendAndSaveAIMessageParts(supabase, userId, phone, handoffMsg); } catch (e) { console.error("handoff send/save err:", e); }

    try { await notifyHandoff(supabase, userId, phone, contactName); } catch (e) { console.error("notifyHandoff err:", e); }
    try { await applyRouletteOnHandoff(supabase, accountId, userId, phone, contactName); } catch (e) { console.error("roulette err:", e); }
    try { await moveCRMDealToHumanStage(supabase, userId, phone); } catch (e) { console.error("crm move err:", e); }
    try { await supabase.rpc("cancel_followup_sequence", { p_user_id: userId, p_phone: phone, p_reason: "handoff" }); } catch (e) { console.error("cancel followup err:", e); }
  } catch (e) {
    console.error("performHandoff fatal:", e);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const geminiApiKey = Deno.env.get("GOOGLE_GEMINI_API_KEY")!;

    if (!geminiApiKey) {
      return new Response(JSON.stringify({ error: "GOOGLE_GEMINI_API_KEY not configured" }), { 
        status: 500, 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const _body = await req.json();
    const { userId, phone, messageContent, mediaInfo } = _body;
    let contactName: string | null = _body?.contactName ?? null;

    if (!userId || !phone) {
      return new Response(JSON.stringify({ error: "Missing parameters" }), { 
        status: 400, 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    const accountId = await resolveAccountId(supabase, userId);

    // CAPTURA DE NOME NA INTRODUÇÃO
    // Se a mensagem do cliente vier no formato "Bom dia, me chamo Emerson",
    // extrai o nome real e sobrescreve contacts.name caso o atual seja um
    // push name genérico ("Atlas IA", "Áudio", número puro, etc.).
    // Também ignora a saudação para nunca usar "Bom" ou "Áudio" como nome.
    try {
      if (accountId && typeof messageContent === "string" && messageContent.trim()) {
        const introduced = extractIntroducedName(messageContent);
        if (introduced?.firstName) {
          const updated = await maybeUpdateContactName(supabase, accountId, phone, introduced.fullName);
          if (updated) contactName = updated;
        }
      }
      // Mesmo sem introdução nova, se o contactName recebido do webhook é genérico,
      // tenta usar o nome já gravado no banco (que pode ter sido corrigido antes).
      if (accountId && isGenericContactName(contactName)) {
        const { data: c } = await supabase
          .from("contacts")
          .select("name")
          .eq("account_id", accountId)
          .eq("phone", phone)
          .maybeSingle();
        if (c?.name && !isGenericContactName(c.name)) contactName = c.name;
      }
    } catch (e) {
      console.error("[contactName-intro] err:", e);
    }

    // Get AI config
    const { data: aiConfig } = await supabase
      .from("whatsapp_ai_config")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    if (!aiConfig?.active) {
      console.log("AI not active for user:", userId);
      return new Response(JSON.stringify({ skipped: true, reason: "AI not active" }), { 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    // ====== Igreen GLOBAL override ======
    // Para qualquer conta marcada como Igreen, sobrescrevemos prompt /
    // descrição / nicho / nome do agente com o template oficial Igreen
    // (igreen_default_ai_config). Isso garante que TODOS os revendedores
    // Igreen usem exatamente o mesmo prompt.
    let isIgreenAccountEarly = false;
    try {
      if (accountId) {
        const { data: accFlag } = await supabase
          .from("accounts").select("is_igreen").eq("id", accountId).maybeSingle();
        isIgreenAccountEarly = !!(accFlag as any)?.is_igreen;
      }
      if (isIgreenAccountEarly) {
        const { data: igreenTmpl } = await supabase
          .from("igreen_default_ai_config")
          .select("custom_prompt, business_description, business_niche, agent_name")
          .eq("singleton", true)
          .maybeSingle();
        if (igreenTmpl?.custom_prompt) {
          aiConfig.custom_prompt        = igreenTmpl.custom_prompt;
          aiConfig.business_description = igreenTmpl.business_description;
          aiConfig.business_niche       = igreenTmpl.business_niche;
          aiConfig.agent_name           = igreenTmpl.agent_name || aiConfig.agent_name || "Assistente Virtual";
        }
      }
    } catch (e) {
      console.error("[igreen-global-prompt] erro:", e);
    }

    // Check business hours
    const now = new Date();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const currentDay = now.getDay();
    const currentTime = currentHour * 60 + currentMinute;

    const [startHour, startMin] = (aiConfig.business_hours_start || "08:00").split(":").map(Number);
    const [endHour, endMin] = (aiConfig.business_hours_end || "18:00").split(":").map(Number);
    const startTime = startHour * 60 + startMin;
    const endTime = endHour * 60 + endMin;

    const businessDays = aiConfig.business_days || [1, 2, 3, 4, 5];

    if (!businessDays.includes(currentDay) || currentTime < startTime || currentTime > endTime) {
      if (aiConfig.out_of_hours_message) {
        await sendAndSaveAIMessageParts(supabase, userId, phone, aiConfig.out_of_hours_message);
      }
      return new Response(JSON.stringify({ skipped: true, reason: "Outside business hours" }), { 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
    }

    // Get or create AI session
    const { data: session } = await supabase
      .from("whatsapp_ai_sessions")
      .select("*")
      .eq("user_id", userId)
      .eq("phone", phone)
      .maybeSingle();

    // Importante: NÃO bloqueamos a IA aqui mesmo após handoff.
    // A IA deve continuar respondendo até que um humano efetivamente assuma
    // (o que naturalmente desativa via ai_active=false ao enviar mensagem manual).

    // Check message limit
    const messagesCount = session?.messages_without_human || 0;
    // Evita reenviar a mensagem de transferência se já houve handoff recente
    // (dentro dos últimos 60 minutos). O handoff dispara via tool durante a
    // conversa e não deve ser duplicado pelo bloco de limite.
    const recentlyHandedOff = session?.handed_off_at
      ? (Date.now() - new Date(session.handed_off_at).getTime()) < 60 * 60 * 1000
      : false;
    if (messagesCount >= (aiConfig.max_messages_without_human || 10) && !recentlyHandedOff) {
      const claimed = await claimHandoffNotification(supabase, userId, accountId, phone);
      if (!claimed) {
        console.log("Message-limit handoff skipped: recent handoff already notified for", phone);
        // Já houve notificação recente de handoff para este contato.
        // NÃO bloqueamos a IA: marcamos handed_off_at na sessão para que
        // o bloco de limite não seja reavaliado nos próximos 60min e
        // seguimos respondendo normalmente (conforme design).
        try {
          await supabase
            .from("whatsapp_ai_sessions")
            .update({ handed_off_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq("user_id", userId)
            .eq("phone", phone);
        } catch (e) {
          console.error("Failed to stamp handed_off_at after duplicate handoff:", e);
        }
        // Fall through: a IA continua o fluxo normal abaixo.
      }
      else {

      if (aiConfig.handoff_message) {
        await sendAndSaveAIMessageParts(supabase, userId, phone, aiConfig.handoff_message);
      }

      // Notify registered contacts about handoff
      await notifyHandoff(supabase, userId, phone, contactName);

      // Roleta de Atendimento: sorteia próximo atendente entre os membros da conta
      try {
        await applyRouletteOnHandoff(supabase, accountId, userId, phone, contactName);
      } catch (e) {
        console.error("Error applying roulette on handoff:", e);
      }

      // Move CRM deal to "Atendimento humano"
      try {
        await moveCRMDealToHumanStage(supabase, userId, phone);
      } catch (e) {
        console.error("Error moving CRM deal on handoff:", e);
      }

      return new Response(JSON.stringify({ skipped: true, reason: "Message limit reached" }), { 
        headers: { ...corsHeaders, "Content-Type": "application/json" } 
      });
      }
    }

    // Get conversation history for context
    const { data: conversation } = await supabase
      .from("whatsapp_conversations")
      .select("messages, instance_id")
      .eq("user_id", userId)
      .eq("phone", phone)
      .maybeSingle();

    const allMessages = conversation?.messages || [];
    const contextSummary = (allMessages as any[]).find((m: any) => m.type === "context_summary");
    // Otimização de custo: limita o histórico enviado ao Gemini às últimas 10 mensagens
    // e trunca cada mensagem em ~600 chars (≈150 tokens) para evitar mensagens longas
    // (PDFs, listagens) inflarem o input. O resumo de contexto cobre o restante.
    const recentMessages = (allMessages as any[])
      .filter((m: any) => m.type !== "context_summary")
      .slice(-10)
      .map((m: any) => {
        const original = m.ai_content || m.content || "";
        if (typeof original === "string" && original.length > 600) {
          return { ...m, content: original.slice(0, 600) + "…", ai_content: undefined };
        }
        return m;
      });

    const greenNameStepFirstName = isIgreenAccountEarly
      ? getGreenNameStepFirstName(recentMessages, messageContent)
      : null;
    if (isIgreenAccountEarly && greenNameStepFirstName) {
      const intro = buildGreenIntroMessage(greenNameStepFirstName);
      try {
        await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "save_green_lead_field", {
          field: "nome_cliente",
          value: greenNameStepFirstName,
        });
      } catch (e) {
        console.error("[GREEN FLOW] error saving name before discovery options:", e);
      }
      await sendAndSaveAIMessageParts(supabase, userId, phone, intro);
        await supabase
          .from("whatsapp_ai_sessions")
          .upsert({
            user_id: userId,
            account_id: accountId,
            phone,
            status: "active",
            messages_without_human: messagesCount + 1,
            updated_at: new Date().toISOString(),
          }, { onConflict: "user_id,phone" });

        return new Response(JSON.stringify({ success: true, response: intro, green_discovery_options_sent: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }

    // Check if the last incoming message has media for vision analysis
    let mediaBase64: string | null = null;
    let mediaMimeType: string | null = null;
    
    // Try to get media from the explicit mediaInfo parameter first
    if (mediaInfo?.messageKey && mediaInfo?.instanceName) {
      try {
        const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
        const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
        
        if (evolutionUrl && evolutionKey) {
          console.log("Fetching media for vision analysis:", mediaInfo.mediaType);
          const mediaResponse = await fetch(
            `${evolutionUrl}/chat/getBase64FromMediaMessage/${mediaInfo.instanceName}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", apikey: evolutionKey },
              body: JSON.stringify({ message: { key: mediaInfo.messageKey }, convertToMp4: false }),
            }
          );
          if (mediaResponse.ok) {
            const mediaData = await mediaResponse.json();
            mediaBase64 = mediaData.base64 || null;
            mediaMimeType = mediaData.mimetype || (mediaInfo.mediaType === "image" ? "image/jpeg" : mediaInfo.mediaType === "document" ? "application/pdf" : "image/webp");
            console.log("Media fetched for vision, size:", mediaBase64?.length || 0);
          }
        }
      } catch (e) {
        console.error("Error fetching media for vision:", e);
      }
    }
    
    // Fallback: check recent messages for media_key if no explicit mediaInfo
    if (!mediaBase64) {
      const lastMediaMsg = [...recentMessages].reverse().find((m: any) => m.media_key && !m.from_me && (m.type === "image" || m.type === "document"));
      if (lastMediaMsg) {
        try {
          const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
          const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
          const { data: inst } = await supabase.from("whatsapp_instances").select("instance_name").eq("user_id", userId).maybeSingle();
          
          if (evolutionUrl && evolutionKey && inst) {
            console.log("Fetching media from conversation history for vision:", lastMediaMsg.media_type);
            const mediaResponse = await fetch(
              `${evolutionUrl}/chat/getBase64FromMediaMessage/${inst.instance_name}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json", apikey: evolutionKey },
                body: JSON.stringify({ message: { key: lastMediaMsg.media_key }, convertToMp4: false }),
              }
            );
            if (mediaResponse.ok) {
              const mediaData = await mediaResponse.json();
              mediaBase64 = mediaData.base64 || null;
              mediaMimeType = mediaData.mimetype || (lastMediaMsg.media_type === "image" ? "image/jpeg" : "application/pdf");
              console.log("Media fetched from history, size:", mediaBase64?.length || 0);
            }
          }
        } catch (e) {
          console.error("Error fetching media from history:", e);
        }
      }
    }

    // Get knowledge base documents — usa RAG por palavras-chave para enviar
    // apenas trechos relevantes à pergunta atual (em vez do documento inteiro).
    // Isso reduz tokens de input em até 90% sem perder qualidade.
    // Cada trecho é prefixado com o produto correspondente (quando houver),
    // para que a IA saiba a qual produto a informação pertence.
    let documents: any[] = [];
    if (isIgreenAccountEarly) {
      // Conta Igreen: usa SOMENTE a base de conhecimento global Igreen.
      const { data: globalDocs, error: gErr } = await supabase
        .from("knowledge_base_documents")
        .select("content_text, igreen_product_id, igreen_global_product_key, file_name")
        .eq("status", "ready")
        .eq("is_igreen_global", true);
      if (gErr) console.error("Error loading igreen global KB:", gErr);
      documents = globalDocs || [];
    } else {
      let documentsQuery = supabase
        .from("knowledge_base_documents")
        .select("content_text, igreen_product_id, file_name")
        .eq("status", "ready");
      documentsQuery = accountId
        ? documentsQuery.eq("account_id", accountId)
        : documentsQuery.eq("user_id", userId);
      const { data: scopedDocuments, error: documentsError } = await documentsQuery;
      if (documentsError) console.error("Error loading knowledge docs by account/user:", documentsError);
      documents = scopedDocuments || [];

      if (documents.length === 0 && accountId) {
        const { data: fallbackDocuments, error: fallbackDocumentsError } = await supabase
          .from("knowledge_base_documents")
          .select("content_text, igreen_product_id, file_name")
          .eq("user_id", userId)
          .eq("status", "ready");
        if (fallbackDocumentsError) console.error("Error loading fallback knowledge docs by user:", fallbackDocumentsError);
        documents = fallbackDocuments || [];
      }
    }

    // Mapa de produtos (id -> nome) para rotular trechos da KB
    const productMap = new Map<string, string>();
    try {
      if (isIgreenAccountEarly) {
        // Em contas Igreen, rotulamos pelos produtos globais Igreen.
        const { data: globalProds } = await supabase
          .from("igreen_products")
          .select("key, name, enabled");
        (globalProds || []).forEach((p: any) => productMap.set(p.key, p.name));
      } else {
        const { data: accProducts } = await supabase
          .from("igreen_account_products")
          .select("id, name, enabled")
          .eq("account_id", accountId);
        (accProducts || []).forEach((p: any) => productMap.set(p.id, p.name));
      }
    } catch (_) { /* opcional */ }

    const docTexts = (documents || [])
      .filter((d: any) => typeof d.content_text === "string" && d.content_text.length > 0)
      .map((d: any) => {
        const lookupKey = (d as any).igreen_global_product_key || d.igreen_product_id;
        const productName = lookupKey ? productMap.get(lookupKey) : null;
        const header = productName
          ? `[PRODUTO: ${productName}]`
          : `[GERAL]`;
        return `${header}\n${d.content_text}`;
      });

    // ====== Igreen — Lookup de descontos por distribuidora/estado ======
    // Fonte de verdade estruturada. Substitui o regex em cima do PDF da KB,
    // que vinha falhando para distribuidoras que não estavam no formato esperado.
    let distributorDiscounts: any[] = [];
    try {
      const { data: discRows } = await supabase
        .from("igreen_distributor_discounts")
        .select("state, state_name, distributor, distributor_aliases, discount_min_percent, discount_max_percent, min_bill_brl, notes, modalidade, credit_analysis, injection_days, enabled")
        .eq("enabled", true);
      distributorDiscounts = discRows || [];
    } catch (e) {
      console.error("Error loading distributor discounts:", e);
    }

    const normalizeIg = (s: string) => String(s || "")
      .toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

    const stateNameToUf: Record<string, string> = {
      ACRE:"AC", ALAGOAS:"AL", AMAPA:"AP", AMAZONAS:"AM", BAHIA:"BA", CEARA:"CE",
      "DISTRITO FEDERAL":"DF", "ESPIRITO SANTO":"ES", GOIAS:"GO", MARANHAO:"MA",
      "MATO GROSSO":"MT", "MATO GROSSO DO SUL":"MS", "MINAS GERAIS":"MG", PARA:"PA",
      PARAIBA:"PB", PARANA:"PR", PERNAMBUCO:"PE", PIAUI:"PI", "RIO DE JANEIRO":"RJ",
      "RIO GRANDE DO NORTE":"RN", "RIO GRANDE DO SUL":"RS", RONDONIA:"RO", RORAIMA:"RR",
      "SANTA CATARINA":"SC", "SAO PAULO":"SP", SERGIPE:"SE", TOCANTINS:"TO",
    };

    function resolveUf(input: string): string {
      const norm = normalizeIg(input);
      if (/^[A-Z]{2}$/.test(norm)) return norm;
      if (stateNameToUf[norm]) return stateNameToUf[norm];
      // tenta achar UF dentro do texto
      const match = norm.match(/\b([A-Z]{2})\b/);
      if (match) return match[1];
      // tenta nome composto
      for (const [name, uf] of Object.entries(stateNameToUf)) {
        if (norm.includes(name)) return uf;
      }
      return norm.slice(0, 2);
    }

    function lookupGreenDiscount(
      stateRaw: string,
      distributorRaw: string,
    ): { min: number; max: number; percent: number; min_bill?: number | null; notes?: string | null; row?: any } | null {
      if (!stateRaw || !distributorRaw || distributorDiscounts.length === 0) return null;
      const uf = resolveUf(stateRaw);
      const distNorm = normalizeIg(distributorRaw);
      const candidates = distributorDiscounts.filter((r: any) => String(r.state || "").toUpperCase() === uf);
      const matches = candidates.filter((r: any) => {
        const main = normalizeIg(r.distributor);
        if (main && (distNorm.includes(main) || main.includes(distNorm))) return true;
        const aliases: string[] = Array.isArray(r.distributor_aliases) ? r.distributor_aliases : [];
        return aliases.some(a => {
          const an = normalizeIg(a);
          return an && (distNorm.includes(an) || an.includes(distNorm));
        });
      });
      const row = matches[0] || null;
      if (!row) return null;
      const min = Number(row.discount_min_percent);
      const max = Number(row.discount_max_percent);
      if (!Number.isFinite(max) || max <= 0) return null;
      return { min, max, percent: max, min_bill: row.min_bill_brl ?? null, notes: row.notes ?? null, row };
    }

    // Pré-carrega lead_data deste contato (estado/distribuidora já salvos) para
    // injetar um bloco "DESCONTO CONFIRMADO" no system prompt e tirar a IA do
    // fallback "vou verificar com a equipe".
    let greenLeadData: any = null;
    if (accountId) {
      try {
        const { data: ldRow } = await supabase
          .from("igreen_lead_data")
          .select("estado, distribuidora, tipo_conta, nome_cliente, valor_fatura_cents")
          .eq("account_id", accountId)
          .eq("phone", phone)
          .maybeSingle();
        greenLeadData = ldRow || null;
      } catch (_) { /* opcional */ }
    }

    let knownDiscountBlock = "";
    if (greenLeadData?.estado && greenLeadData?.distribuidora) {
      const hit = lookupGreenDiscount(greenLeadData.estado, greenLeadData.distribuidora);
      if (hit?.row) {
        knownDiscountBlock = buildGreenKnownDiscountBlock({
          state: hit.row.state,
          distributor: hit.row.distributor,
          discountMin: hit.row.discount_min_percent,
          discountMax: hit.row.discount_max_percent,
          minBill: hit.row.min_bill_brl,
          notes: hit.row.notes,
        });
      }
    }

    const detectedGreenInvoice = isIgreenAccountEarly
      ? parseGreenInvoiceFromOcr(messageContent)
      : null;
    if (isIgreenAccountEarly && detectedGreenInvoice) {
      const historicalFirstName = String(greenLeadData?.nome_cliente || "").trim() || extractGreenFirstNameFromHistory(recentMessages);
      if (!greenLeadData?.nome_cliente && historicalFirstName) {
        await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "save_green_lead_field", {
          field: "nome_cliente",
          value: historicalFirstName,
        });
      }
      const invoiceResult = await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "validate_green_invoice", {
        extracted_name: detectedGreenInvoice.extractedName,
        extracted_value: detectedGreenInvoice.extractedValue,
        document_type: "fatura_energia",
        distributor_in_invoice: detectedGreenInvoice.distributor,
        state_in_invoice: detectedGreenInvoice.state,
      });

      let deterministicInvoiceReply = "Recebi a fatura de energia, obrigado.";
      if ((invoiceResult as any)?.distributor_mismatch || (invoiceResult as any)?.state_mismatch) {
        deterministicInvoiceReply = `Recebi a fatura, mas vi que ela é da ${detectedGreenInvoice.distributor}/${detectedGreenInvoice.state}. É essa mesmo a distribuidora/estado do cadastro, ou você enviou outra fatura sem querer?`;
      } else if ((invoiceResult as any)?.match) {
        await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "add_contact_tag", { tag: "enviou fatura" });
        deterministicInvoiceReply = `Perfeito, ${detectedGreenInvoice.extractedName.split(/\s+/)[0]}! Recebi sua fatura de energia. Agora, para finalizar o cadastro, pode me enviar uma foto ou PDF do RG ou CNH do titular da fatura?`;
      } else {
        const leadFirstName = historicalFirstName;
        if (leadFirstName && namesMatch(leadFirstName, detectedGreenInvoice.extractedName)) {
          await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "add_contact_tag", { tag: "enviou fatura" });
          deterministicInvoiceReply = `Perfeito, ${leadFirstName}! Recebi sua fatura de energia. Agora, para finalizar o cadastro, pode me enviar uma foto ou PDF do RG ou CNH do titular da fatura?`;
        } else {
          deterministicInvoiceReply = `Percebi que a fatura está no nome de ${detectedGreenInvoice.extractedName.split(/\s+/)[0]}. Para finalizar o cadastro o titular vai precisar fazer uma assinatura digital no final.\n\nEssa pessoa é alguém da sua família? Você já comentou com ela sobre esse cadastro?`;
        }
      }

      await sendAndSaveAIMessageParts(supabase, userId, phone, deterministicInvoiceReply);
      await supabase
        .from("whatsapp_ai_sessions")
        .upsert({
          user_id: userId,
          account_id: accountId,
          phone,
          status: "active",
          messages_without_human: messagesCount + 1,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,phone" });

      return new Response(JSON.stringify({ success: true, response: deterministicInvoiceReply, deterministic_green_invoice: true, invoiceResult }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (isIgreenAccountEarly && isLikelyGreenInvoiceMediaOcr(messageContent)) {
      const retryInvoiceReply = "Recebi sua fatura de energia, mas a leitura automática não conseguiu identificar todos os dados com segurança.\n\nPode me enviar uma foto mais nítida ou o PDF original da fatura completa, por gentileza?";
      await sendAndSaveAIMessageParts(supabase, userId, phone, retryInvoiceReply);
      await supabase
        .from("whatsapp_ai_sessions")
        .upsert({
          user_id: userId,
          account_id: accountId,
          phone,
          status: "active",
          messages_without_human: messagesCount + 1,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,phone" });

      return new Response(JSON.stringify({ success: true, response: retryInvoiceReply, deterministic_green_invoice_retry: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const deterministicLocationReply = isIgreenAccountEarly
      ? buildGreenDistributorStateReply({
          messages: recentMessages,
          currentUserMessage: messageContent,
          fallbackName: contactName,
          lookupDiscount: (state, distributor) => {
            const hit = lookupGreenDiscount(state, distributor);
            return hit ? { min: hit.min, max: hit.max, min_bill: hit.min_bill } : null;
          },
        })
      : null;
    if (isIgreenAccountEarly && deterministicLocationReply) {
      await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "save_green_lead_field", {
        field: "estado",
        value: deterministicLocationReply.state,
      });
      await executeGreenFlowTool(supabase, userId, accountId, phone, contactName, "save_green_lead_field", {
        field: "distribuidora",
        value: deterministicLocationReply.distributor,
      });
      await sendAndSaveAIMessageParts(supabase, userId, phone, deterministicLocationReply.reply);
      await supabase
        .from("whatsapp_ai_sessions")
        .upsert({
          user_id: userId,
          account_id: accountId,
          phone,
          status: "active",
          messages_without_human: messagesCount + 1,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,phone" });

      return new Response(JSON.stringify({ success: true, response: deterministicLocationReply.reply, deterministic_green_location: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const deterministicGreenSimulation = isIgreenAccountEarly
      ? buildGreenSimulationReply({
          messages: recentMessages,
          currentUserMessage: messageContent,
          knowledgeText: docTexts.join("\n\n---\n\n"),
          fallbackName: contactName,
          lookupDiscount: (state, distributor) => {
            const hit = lookupGreenDiscount(state, distributor);
            return hit ? { min: hit.min, max: hit.max, min_bill: hit.min_bill } : null;
          },
        })
      : null;
    if (isIgreenAccountEarly && deterministicGreenSimulation) {
      await sendAndSaveAIMessageParts(supabase, userId, phone, deterministicGreenSimulation);
      await supabase
        .from("whatsapp_ai_sessions")
        .upsert({
          user_id: userId,
          account_id: accountId,
          phone,
          status: "active",
          messages_without_human: messagesCount + 1,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,phone" });

      return new Response(JSON.stringify({ success: true, response: deterministicGreenSimulation, deterministic_green_simulation: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Combina as últimas mensagens do cliente como query do RAG, para que
    // contextos cumulativos (ex.: distribuidora informada 2 turnos atrás +
    // valor da conta agora) sejam recuperados juntos da base de conhecimento.
    const recentUserText = [
      ...recentMessages
        .filter((m: any) => !m.from_me && typeof m.content === "string")
        .slice(-4)
        .map((m: any) => m.content),
      messageContent || "",
    ].join(" \n ");
    const knowledgeBase = docTexts.length > 0
      ? retrieveRelevantContext(recentUserText, docTexts, {
          topK: 6,
          maxChars: 4500,
          chunkSize: 800,
        })
      : "";

    // Get products catalog
    let productsCatalog = "";
    try {
      const { data: userProducts } = await supabase
        .from("products")
        .select("name, description, price_cents, quantity, sku, active")
        .eq("user_id", userId)
        .eq("active", true)
        .order("name")
        .limit(100);

      if (userProducts && userProducts.length > 0) {
        const productsList = userProducts.map((p: any) => {
          const price = (p.price_cents / 100).toFixed(2);
          return `- ${p.name}: R$ ${price}${p.description ? ` | ${p.description}` : ""}${p.quantity > 0 ? ` | Estoque: ${p.quantity}` : " | Sem estoque"}${p.sku ? ` | SKU: ${p.sku}` : ""}`;
        }).join("\n");
        productsCatalog = `\nCATÁLOGO DE PRODUTOS/SERVIÇOS:\n${productsList}\n\nQuando o cliente perguntar sobre produtos, preços ou disponibilidade, use estas informações para responder. Se um produto está sem estoque (quantidade 0), informe que está indisponível no momento.`;
      }
    } catch (e) {
      console.error("Error fetching products:", e);
    }

    // Get today's date for context (em BRT — fuso de Brasília)
    const brt = getBrtNowParts();
    const today = brt.date;
    const todayStr = today.toISOString().split("T")[0];
    const todayFormatted = today.toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "long", year: "numeric", timeZone: "America/Sao_Paulo" });
    const calendarBlock = buildCalendarBlock(today);

    // Carrega produtos Igreen do account (para listar no prompt + flag de vídeo)
    let igreenProductsBlock = "";
    try {
      if (accountId) {
        // PROTEÇÃO CRÍTICA: só injeta o contexto Igreen em contas marcadas
        // como revendedoras Igreen. Quando é Igreen, lemos da tabela GLOBAL
        // igreen_products — todos os revendedores usam exatamente a mesma
        // lista de produtos (Conexão Green/Telecom/Expansão).
        const isIgreenAccount = isIgreenAccountEarly;
        const { data: igreenProds } = isIgreenAccount
          ? await supabase
              .from("igreen_products")
              .select("key, name, description, enabled, video_url")
              .order("position", { ascending: true })
          : { data: [] as any[] };
        if (isIgreenAccount && igreenProds && igreenProds.length > 0) {
          igreenProductsBlock = buildIgreenProductsPromptBlock({
            agentName: aiConfig.agent_name || "seu assistente",
            greeting: brt.greeting,
            products: (igreenProds as any[]).map(p => ({
              id: p.key,
              key: p.key,
              name: p.name,
              description: p.description,
              enabled: p.enabled,
              has_video: !!p.video_url,
            })),
          });
        }
      }
    } catch (e) {
      console.error("Error loading igreen products:", e);
    }

    // Anexa o bloco de desconto já confirmado (se houver) ao prompt Igreen.
    if (knownDiscountBlock) {
      igreenProductsBlock = `${igreenProductsBlock || ""}\n\n${knownDiscountBlock}`;
    }

    // Salvaguarda determinística para reagendamento: quando o cliente já está
    // em fluxo de remarcar e envia nova data/horário, não dependemos do Gemini.
    // Atualizamos o agendamento existente diretamente, evitando "sumir" sem ação.
    const parsedRescheduleTarget = parseAppointmentDateTimeFromText(messageContent, today);
    const recentIndicatesReschedule = isRescheduleIntent(messageContent)
      || recentMessages.slice(-8).some((m: any) => {
        const t = normalizeTextForIntent(m?.content || m?.ai_content || "");
        return isRescheduleIntent(t)
          || /qual seria o novo dia/.test(t)
          || /novo horario/.test(t)
          || /vou cancelar seu agendamento/.test(t);
      });

    if (parsedRescheduleTarget && recentIndicatesReschedule) {
      const { data: aptToReschedule } = await supabase
        .from("appointments")
        .select("id, title, appointment_date, appointment_time")
        .eq("user_id", userId)
        .eq("phone", phone)
        .eq("status", "scheduled")
        .gte("appointment_date", todayStr)
        .order("appointment_date", { ascending: true })
        .order("appointment_time", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (aptToReschedule) {
        console.log("[RESCHEDULE SAFEGUARD] Executing deterministic reschedule", JSON.stringify({
          appointmentId: aptToReschedule.id,
          target: parsedRescheduleTarget,
        }));

        const rescheduleResult = await executeFunction(supabase, supabaseUrl, "reschedule_appointment", {
          userId,
          phone,
          contactName,
          appointmentId: aptToReschedule.id,
          date: parsedRescheduleTarget.date,
          time: parsedRescheduleTarget.time,
          title: aptToReschedule.title || "Agendamento",
        });

        const reply = rescheduleResult?.success
          ? `Perfeito! Reagendei seu ${aptToReschedule.title || "agendamento"} para ${parsedRescheduleTarget.date} às ${parsedRescheduleTarget.time}. Te esperamos! 💪`
          : String(rescheduleResult?.message || "Não consegui reagendar nesse horário. Pode me passar outra opção?");

        await sendAndSaveAIMessageParts(supabase, userId, phone, reply);
        await supabase
          .from("whatsapp_ai_sessions")
          .upsert({
            user_id: userId,
            account_id: accountId,
            phone,
            status: "active",
            messages_without_human: messagesCount + 1,
            updated_at: new Date().toISOString(),
          }, { onConflict: "user_id,phone" });

        return new Response(JSON.stringify({ success: true, response: reply, rescheduled: !!rescheduleResult?.success }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Check if this client has upcoming appointments with reminder_sent (pending confirmation)
    let pendingConfirmationContext = "";
    try {
      const { data: pendingAppointments } = await supabase
        .from("appointments")
        .select("*")
        .eq("user_id", userId)
        .eq("phone", phone)
        .eq("reminder_sent", true)
        .eq("status", "scheduled")
        .gte("appointment_date", todayStr)
        .order("appointment_date", { ascending: true })
        .order("appointment_time", { ascending: true })
        .limit(3);

      if (pendingAppointments && pendingAppointments.length > 0) {
        const aptList = pendingAppointments.map((a: any) => {
          const [h, m] = a.appointment_time.split(":");
          const dateObj = new Date(a.appointment_date + "T00:00:00");
          const dateFormatted = dateObj.toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "long" });
          return `- ID: ${a.id} | ${a.title} em ${dateFormatted} às ${h}:${m}`;
        }).join("\n");

        pendingConfirmationContext = `
CONTEXTO IMPORTANTE - CONFIRMAÇÃO DE AGENDAMENTO:
Este cliente recebeu um lembrete automático sobre o(s) seguinte(s) agendamento(s) pendente(s) de confirmação:
${aptList}

REGRAS DE CONFIRMAÇÃO:
1. Se o cliente confirmar a presença (ex: "sim", "confirmo", "vou sim", "confirmado", "ok", "pode ser", "estarei lá"), use a ferramenta confirm_appointment IMEDIATAMENTE.
2. Se o cliente disser que NÃO pode ir (ex: "não posso", "não vou conseguir", "preciso remarcar", "cancela", "reagenda"), faça o seguinte:
   a. Pergunte se deseja CANCELAR ou REAGENDAR
   b. Se quiser cancelar: use cancel_appointment com a data e hora do agendamento
   c. Se quiser reagendar: primeiro cancele o agendamento atual, depois inicie o fluxo de reagendamento (pergunte nova data/horário, verifique disponibilidade, crie novo agendamento)
3. NÃO faça perguntas desnecessárias. Se o cliente claramente confirma ou nega, aja imediatamente.
4. Seja empático e natural na resposta.
`;
      }
    } catch (e) {
      console.error("Error checking pending confirmations:", e);
    }

    // Load ALL upcoming scheduled appointments for this client so the AI
    // knows agendamentos já existentes e NÃO ofereça de novo.
    let existingAppointmentsContext = "";
    try {
      const { data: upcomingAppointments } = await supabase
        .from("appointments")
        .select("id, title, appointment_date, appointment_time, status")
        .eq("user_id", userId)
        .eq("phone", phone)
        .eq("status", "scheduled")
        .gte("appointment_date", todayStr)
        .order("appointment_date", { ascending: true })
        .order("appointment_time", { ascending: true })
        .limit(5);

      if (upcomingAppointments && upcomingAppointments.length > 0) {
        const list = upcomingAppointments.map((a: any) => {
          const [h, m] = a.appointment_time.split(":");
          const dateObj = new Date(a.appointment_date + "T00:00:00");
          const dateFormatted = dateObj.toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "long" });
          return `- ${a.title} em ${dateFormatted} às ${h}:${m} (ID: ${a.id})`;
        }).join("\n");

        existingAppointmentsContext = `
AGENDAMENTOS JÁ EXISTENTES DESTE CLIENTE:
${list}

REGRA CRÍTICA: Este cliente JÁ POSSUI o(s) agendamento(s) acima. NÃO ofereça novamente "agendar semana experimental", "marcar visita", "agendar avaliação" ou qualquer outro tipo de agendamento que já esteja na lista. Se o cliente perguntar algo geral (ex: "diferenciais", "preço", "como funciona"), responda a dúvida e, se quiser engajar, faça referência ao agendamento existente (ex: "Já te espero ${"${dateFormatted}"} às ${"${h}:${m}"}!" ou "Qualquer coisa antes da sua semana experimental, é só me chamar."). Só ofereça novo agendamento se o cliente pedir explicitamente para remarcar/agendar outro horário.
`;
      }
    } catch (e) {
      console.error("Error loading existing appointments:", e);
    }

    // Build returning client context
    let returningClientContext = "";
    if (contextSummary && contactName) {
      returningClientContext = `
CONTEXTO IMPORTANTE - CLIENTE RETORNANDO:
Este cliente já foi atendido anteriormente. ${contextSummary.content}
INSTRUÇÃO: Cumprimente o cliente pelo nome "${contactName}" de forma calorosa, demonstrando que se lembra dele. Diga algo como "Olá ${contactName}, que bom tê-lo(a) aqui novamente! Em que posso ajudá-lo(a) hoje?". Use o resumo acima para contextualizar o atendimento se relevante.
`;
    } else if (contextSummary) {
      returningClientContext = `
CONTEXTO IMPORTANTE - CLIENTE RETORNANDO:
Este cliente já foi atendido anteriormente. ${contextSummary.content}
INSTRUÇÃO: Cumprimente o cliente de forma calorosa, demonstrando que se lembra dele. Use o resumo acima para contextualizar se relevante.
`;
    }

    // Departamentos disponíveis no account (multi-instância)
    let departmentsBlock = "";
    try {
      if (accountId) {
        const { data: depts } = await supabase
          .from("whatsapp_instances")
          .select("id, display_name, department_slug, status, ai_enabled")
          .eq("account_id", accountId);
        const list = (depts || []).filter((d: any) => d.department_slug && d.status === "connected");
        const currentSlug = list.find((d: any) => d.id === (conversation as any)?.instance_id)?.department_slug;
        const others = list.filter((d: any) => d.department_slug !== currentSlug);
        if (others.length > 0) {
          departmentsBlock = `\nDEPARTAMENTOS DISPONÍVEIS PARA TRANSFERÊNCIA:\n` +
            others.map((d: any) =>
              `- ${d.display_name || d.department_slug} (slug: ${d.department_slug})${d.ai_enabled === false ? " — atendido por humano" : " — atendido por IA"}`
            ).join("\n") +
            `\n\nUse a ferramenta transfer_to_department APENAS quando o cliente claramente precisa de outro setor. Departamento atual: ${currentSlug || "principal"}.\n`;
        }
      }
    } catch (e) {
      console.error("Error loading departments:", e);
    }

    // Catálogos cadastrados pela conta (imagem/PDF enviados pela IA sob demanda)
    let catalogsBlock = "";
    try {
      catalogsBlock = buildCatalogsPromptBlock(await loadAccountCatalogs(supabase, accountId));
    } catch (e) {
      console.error("Error loading catalogs:", e);
    }

    // Build system prompt (compartilhado com test-ai-prompt via _ai_system_prompt.ts)
    const systemPrompt = buildAgentSystemPrompt({
      aiConfig,
      knowledgeBase,
      productsCatalog,
      returningClientContext,
      departmentsBlock: `${departmentsBlock}${catalogsBlock}`,
      existingAppointmentsContext,
      pendingConfirmationContext,
      todayStr,
      todayFormatted,
      brtTime: brt.brtTime,
      brtGreeting: brt.greeting,
      igreenProductsBlock,
      calendarBlock,
    });

    // Build conversation messages
    const conversationMessages = recentMessages.map((msg: any) => ({
      role: msg.from_me ? "model" : "user",
      parts: [{ text: msg.ai_content || msg.content }],
    }));

    // Add current message (with media if available)
    const currentMessageParts: any[] = [];
    if (mediaBase64 && mediaMimeType) {
      // Include the actual image/document for Gemini Vision analysis
      currentMessageParts.push({
        inline_data: {
          mime_type: mediaMimeType,
          data: mediaBase64,
        },
      });
      currentMessageParts.push({ text: messageContent || "Analise esta imagem/documento e responda de acordo com o contexto da conversa." });
    } else {
      currentMessageParts.push({ text: messageContent });
    }
    conversationMessages.push({ role: "user", parts: currentMessageParts });

    // Call Gemini with function calling
    const geminiPayload: any = {
      contents: [
        ...conversationMessages,
      ],
      // systemInstruction nativo do Gemini: mantém a persona/regras em TODOS os
      // turnos com prioridade alta. Empilhar o prompt como turno user/model fazia
      // o modelo "esquecer" a persona em conversas longas e alucinar nichos
      // aleatórios (ex.: "clínica de estética").
      systemInstruction: { role: "system", parts: [{ text: systemPrompt }] },
      tools: [schedulingTools],
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 4096,
        // Desligamos o "thinking" do Gemini 2.5: este é um agente conversacional
        // com tools, não precisa de reasoning estendido. Com thinking habilitado
        // o modelo costuma gastar TODO o orçamento de tokens em "thought parts"
        // após um functionResponse e devolver texto vazio (finishReason MAX_TOKENS),
        // o que cai no fallback "Perfeito, obrigado! Pode me mandar sua próxima dúvida".
        thinkingConfig: { thinkingBudget: 0 },
      },
    };

    let aiReply = "";
    let handoffHandled = false;
    let toolOnlyTurnHandled = false;
    let functionCallsProcessed = 0;
    let createAppointmentCalled = false;
    const maxFunctionCalls = 8;
    let lastToolName = "";
    let lastToolResult: any = null;

    let emptyResponseRetries = 0;
    while (functionCallsProcessed < maxFunctionCalls) {
      const llmResult = await callLLMWithToolsFallback(geminiApiKey, geminiPayload, { phone, account_id: userId });
      const aiData = llmResult.data;
      if (llmResult.provider === "openai") {
        console.log(`[whatsapp-ai-agent] turno servido por OpenAI fallback (model=${llmResult.model})`);
      }
      // Registra custo de IA por usuário (texto Gemini)
      try {
        const t = extractGeminiTokens(aiData);
        if (t.input || t.output) {
          await logTextUsage(supabase, {
            userId,
            source: "whatsapp-ai-agent",
            tokensInput: t.input,
            tokensOutput: t.output,
            referenceId: phone,
          });
        }
      } catch (_) { /* noop */ }
      const candidate = aiData.candidates?.[0];
      const content = candidate?.content;

      // Filtra "thinking parts" (thought: true) que não trazem resposta para o cliente.
      const usableParts = (content?.parts || []).filter((p: any) => !p?.thought);
      const hasUsableContent = usableParts.some(
        (p: any) => p?.functionCall || (typeof p?.text === "string" && p.text.trim().length > 0),
      );

      if (!hasUsableContent) {
        console.error("Empty AI response", JSON.stringify({
          finishReason: candidate?.finishReason,
          safetyRatings: candidate?.safetyRatings,
          promptFeedback: aiData?.promptFeedback,
          retry: emptyResponseRetries,
        }));

        // RETRY: tenta de novo com mais orçamento de tokens, sem injetar
        // mensagem "user" extra — fazer isso depois de um functionResponse
        // (que já é role:user) cria dois turnos user seguidos e confunde o modelo.
        if (emptyResponseRetries < 2) {
          emptyResponseRetries++;
          const lastTurn = geminiPayload.contents[geminiPayload.contents.length - 1];
          const lastIsFunctionResponse = lastTurn?.role === "user"
            && Array.isArray(lastTurn?.parts)
            && lastTurn.parts.some((p: any) => p?.functionResponse);

          geminiPayload.generationConfig = {
            ...(geminiPayload.generationConfig || {}),
            temperature: 0.7,
            maxOutputTokens: 4096,
            thinkingConfig: { thinkingBudget: 0 },
          };

          // Só injeta nudge textual quando NÃO estamos logo após um functionResponse.
          if (!lastIsFunctionResponse) {
            geminiPayload.contents.push({
              role: "user",
              parts: [{
                text: "Responda agora em texto natural, breve e útil, dando sequência à conversa. Mesmo que a mensagem do cliente seja curta, NÃO fique em silêncio.",
              }],
            });
          }
          continue;
        }
        break;
      }

      // Daqui pra frente, só trabalhamos com parts úteis (sem thinking).
      content.parts = usableParts;

      // Check for function calls
      const functionCall = content.parts.find((p: any) => p.functionCall);
      
      if (functionCall) {
        const fc = functionCall.functionCall;
        console.log("Function call:", fc.name, JSON.stringify(fc.args));
        lastToolName = fc.name;
        
        if (fc.name === "create_appointment") {
          createAppointmentCalled = true;
        }
        
        // Handle send_location separately
        if (fc.name === "send_location") {
          const locationResult = await executeSendLocation(supabase, userId, phone, aiConfig);
          lastToolResult = locationResult;
          
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{
              functionResponse: {
                name: fc.name,
                response: locationResult,
              }
            }]
          });
          functionCallsProcessed++;
          continue;
        }

        // Handle send_product_video (envia vídeo institucional + agenda follow-up 2min)
        if (fc.name === "send_product_video") {
          const productKey = String(fc.args?.product_key || "green").toLowerCase();
          const introMessage = typeof fc.args?.intro_message === "string" ? fc.args.intro_message.trim() : "";
          const videoResult = await executeSendProductVideo(
            supabase,
            userId,
            accountId,
            phone,
            contactName,
            productKey,
            introMessage,
          );
          lastToolResult = videoResult;
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: videoResult } }],
          });
          // Após enviar o vídeo, encerramos o turno: o follow-up de 2min é
          // automático e a IA NÃO deve mandar texto extra agora.
          if ((videoResult as any)?.success) {
            aiReply = "";
            toolOnlyTurnHandled = true;
            functionCallsProcessed = maxFunctionCalls;
            break;
          }
          functionCallsProcessed++;
          continue;
        }

        // Handle request_human_handoff (transfere para humano da equipe)
        if (fc.name === "request_human_handoff") {
          // (see real handler below)
        }

        // Handle send_promotional_image (restrito ao usuário do Fonseca Brothers JJ)
        if (fc.name === "send_promotional_image") {
          const caption = typeof fc.args?.caption === "string" ? fc.args.caption.trim() : "";
          const clientNameArg = typeof fc.args?.client_name === "string" ? fc.args.client_name.trim() : "";
          const promoResult = await executeSendPromotionalImage(
            supabase,
            userId,
            phone,
            caption,
            clientNameArg,
          );
          lastToolResult = promoResult;
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: promoResult } }],
          });
          if ((promoResult as any)?.success) {
            aiReply = "";
            toolOnlyTurnHandled = true;
            functionCallsProcessed = maxFunctionCalls;
            break;
          }
          functionCallsProcessed++;
          continue;
        }

        // Handle send_catalog (envia catálogo em imagem/PDF cadastrado pela conta)
        if (fc.name === "send_catalog") {
          const catalogName = typeof fc.args?.catalog_name === "string" ? fc.args.catalog_name.trim() : "";
          const catalogResult = await executeSendCatalog(supabase, userId, accountId, phone, catalogName);
          lastToolResult = catalogResult;
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: catalogResult } }],
          });
          if ((catalogResult as any)?.success) {
            aiReply = "";
            toolOnlyTurnHandled = true;
            functionCallsProcessed = maxFunctionCalls;
            break;
          }
          functionCallsProcessed++;
          continue;
        }



        if (fc.name === "request_human_handoff") {
          const handoffReason = String(fc.args?.reason || "Solicitação de atendimento humano");
          console.log("[HANDOFF] Tool request_human_handoff acionada:", handoffReason);

          const claimed = await claimHandoffNotification(supabase, userId, accountId, phone);
          if (!claimed) {
            console.log("[HANDOFF] Ignorado: notificação já enviada recentemente para", phone);
            handoffHandled = true;
            aiReply = "";
            functionCallsProcessed = maxFunctionCalls;
            break;
          }

          // 2. IA continua ativa (ai_active permanece true) até um humano
          //    efetivamente assumir e enviar mensagem manual.

          // 3. Mensagem de transição ao cliente (se configurada)
          const handoffMsg = aiConfig.handoff_message
            || "Entendi! Já estou te transferindo para um atendente da nossa equipe. Em instantes alguém vai te responder por aqui. 🙌";
          await sendAndSaveAIMessageParts(supabase, userId, phone, handoffMsg);

          // 4. Notifica equipe
          try { await notifyHandoff(supabase, userId, phone, contactName); } catch (e) { console.error("notifyHandoff err:", e); }
          try { await applyRouletteOnHandoff(supabase, accountId, userId, phone, contactName); } catch (e) { console.error("roulette err:", e); }
          try { await moveCRMDealToHumanStage(supabase, userId, phone); } catch (e) { console.error("crm move err:", e); }
          try { await supabase.rpc("cancel_followup_sequence", { p_user_id: userId, p_phone: phone, p_reason: "handoff" }); } catch (e) { console.error("cancel followup err:", e); }

          handoffHandled = true;
          aiReply = "";
          functionCallsProcessed = maxFunctionCalls;
          break;
        }

        // Handle transfer_to_department
        if (fc.name === "transfer_to_department") {
          const transferResult = await executeTransferToDepartment(
            supabase,
            userId,
            accountId,
            phone,
            String(fc.args?.department_slug || ""),
            String(fc.args?.reason || ""),
          );
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: transferResult } }],
          });
          // Encerra o loop: o departamento de destino assumiu o atendimento
          if ((transferResult as any)?.success) {
            aiReply = "";
            toolOnlyTurnHandled = true;
            functionCallsProcessed = maxFunctionCalls;
            break;
          }
          functionCallsProcessed++;
          continue;
        }

        // ====== IGREEN GREEN FLOW TOOLS ======
        if (fc.name === "add_contact_tag" || fc.name === "save_green_lead_field" ||
            fc.name === "validate_green_invoice" || fc.name === "validate_green_identity") {
          const result = await executeGreenFlowTool(
            supabase, userId, accountId, phone, contactName, fc.name, fc.args || {},
          );
          lastToolResult = result;
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: result } }],
          });
          // Se a tool disparou handoff por "enviou documento", encerra o turno
          if ((result as any)?.handoff_triggered) {
            aiReply = "";
            handoffHandled = true;
            functionCallsProcessed = maxFunctionCalls;
            break;
          }
          functionCallsProcessed++;
          continue;
        }

        if (fc.name === "get_distributor_discount") {
          const stateArg = String(fc.args?.state || "").trim();
          const distributorArg = String(fc.args?.distributor || "").trim();
          const hit = lookupGreenDiscount(stateArg, distributorArg);
          const response = hit?.row
            ? {
                found: true,
                state: hit.row.state,
                state_name: hit.row.state_name,
                distributor: hit.row.distributor,
                discount_min_percent: hit.min,
                discount_max_percent: hit.max,
                min_bill: hit.row.min_bill_brl,
                notes: hit.row.notes,
                modalidade: hit.row.modalidade,
                instruction: "Comunique SEMPRE como 'você pode economizar ATÉ X%' usando discount_max_percent. Explique que o percentual exato varia conforme o consumo. NÃO diferencie residencial/comercial. NÃO diga 'vou verificar com a equipe'. Se o cliente já informou o valor da fatura, calcule a economia agora usando o MÁXIMO.",
              }
            : {
                found: false,
                state: stateArg,
                distributor: distributorArg,
                instruction: "A distribuidora informada ainda não está na tabela oficial. Avise educadamente que você vai confirmar o desconto exato com a equipe e siga adiante pedindo a fatura para já adiantar o cadastro.",
              };
          geminiPayload.contents.push(content);
          lastToolResult = response;
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response } }],
          });
          functionCallsProcessed++;
          continue;
        }

        // ====== MARK LEAD UNINTERESTED — bloqueia follow-up ======
        if (fc.name === "mark_lead_uninterested") {
          const reason = String(fc.args?.reason || "sem interesse declarado").slice(0, 200);
          let tagResult: any = { success: false };
          try {
            if (accountId) {
              const { error } = await supabase.rpc("tag_contact_reserved", {
                _account_id: accountId,
                _phone: phone,
                _tag: "sem-interesse",
                _add: true,
              });
              if (!error) tagResult = { success: true, tag: "sem-interesse", reason };
              else tagResult = { success: false, error: error.message };
            }
            // Garante cancelamento mesmo se RPC tiver falhado parcialmente
            await supabase.rpc("cancel_followup_sequence", {
              p_user_id: userId, p_phone: phone, p_reason: "declined",
            });
          } catch (e) {
            console.error("mark_lead_uninterested err:", e);
            tagResult = { success: false, error: e instanceof Error ? e.message : "unknown" };
          }
          geminiPayload.contents.push(content);
          geminiPayload.contents.push({
            role: "user",
            parts: [{ functionResponse: { name: fc.name, response: { ...tagResult, instruction: "Encerre a conversa com elegância e respeito. NÃO insista. Agradeça e deixe o canal aberto caso ele mude de ideia." } } }],
          });
          functionCallsProcessed++;
          continue;
        }

        // Execute the function
        const functionResult = await executeFunction(supabase, supabaseUrl, fc.name, {
          ...fc.args,
          userId,
          phone,
          contactName,
        });

        console.log("Function result:", JSON.stringify(functionResult));
        lastToolResult = functionResult;

        // Add function call and result to context
        geminiPayload.contents.push(content);
        geminiPayload.contents.push({
          role: "user",
          parts: [{
            functionResponse: {
              name: fc.name,
              response: functionResult,
            }
          }]
        });

        functionCallsProcessed++;
        continue;
      }

      // No function call, get text response
      const textPart = content.parts.find((p: any) => p.text);
      if (textPart) {
        const responseText = textPart.text;
        
        // Detectar se a resposta contém código de function call
        if (containsFunctionCallCode(responseText)) {
          console.log("Detected code in response, attempting to extract function call");
          
          const extracted = extractFunctionCallFromText(responseText);
          
          if (extracted) {
            // Executar a função extraída
            console.log("Extracted function:", extracted.name, extracted.args);
            
            const functionResult = await executeFunction(supabase, supabaseUrl, extracted.name, {
              ...extracted.args,
              userId,
              phone,
              contactName,
            });

            console.log("Extracted function result:", functionResult);

            // Adicionar ao contexto e continuar
            geminiPayload.contents.push({
              role: "model",
              parts: [{ functionCall: { name: extracted.name, args: extracted.args } }]
            });
            geminiPayload.contents.push({
              role: "user",
              parts: [{
                functionResponse: {
                  name: extracted.name,
                  response: functionResult,
                }
              }]
            });

            functionCallsProcessed++;
            continue; // Continuar loop para obter resposta natural
          } else {
            // Não conseguiu extrair, pedir nova resposta
            console.log("Could not extract function, requesting natural language response");
            geminiPayload.contents.push({
              role: "user",
              parts: [{ 
                text: "Responda APENAS em linguagem natural para o cliente. NÃO use código, funções print(), ou sintaxe de programação. Use as ferramentas disponibilizadas pelo sistema." 
              }]
            });
            functionCallsProcessed++;
            continue;
          }
        }
        
        // Resposta normal, usar
        aiReply = responseText;
      }
      break;
    }

    if (!aiReply) {
      if (handoffHandled || toolOnlyTurnHandled) {
        return new Response(JSON.stringify({ handoff: handoffHandled, handled: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (lastToolName === "get_distributor_discount" && lastToolResult) {
        const recoveryReply = lastToolResult.found
          ? "Ótimo, atendemos sua região.\n\nQual o valor médio da sua fatura mensal de energia?"
          : "Obrigada. Vou confirmar o desconto exato dessa distribuidora com a equipe.\n\nEnquanto isso, para adiantar seu cadastro, qual o valor médio da sua fatura mensal de energia?";
        await sendAndSaveAIMessageParts(supabase, userId, phone, recoveryReply);
        return new Response(JSON.stringify({ success: true, response: recoveryReply, fallback: "tool_result_recovery" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (lastToolName === "add_contact_tag" && lastToolResult?.tag === "enviou fatura") {
        const recoveryReply = "Perfeito, recebi sua fatura de energia.\n\nAgora, para finalizar o cadastro, pode me enviar uma foto ou PDF do RG ou CNH do titular da fatura?";
        await sendAndSaveAIMessageParts(supabase, userId, phone, recoveryReply);
        return new Response(JSON.stringify({ success: true, response: recoveryReply, fallback: "tool_result_recovery" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      console.error("No AI reply generated");
      // Fallback: se o cliente claramente pediu um humano, faz o handoff manualmente
      // mesmo que o Gemini tenha falhado em chamar a tool.
      if (isHumanHandoffRequest(messageContent)) {
        console.log("[HANDOFF FALLBACK] Detectado pedido de atendimento humano por palavra-chave");
        await performHandoff(supabase, userId, accountId, phone, contactName, aiConfig);
        return new Response(JSON.stringify({ handoff: true, fallback: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Fallback humanizado: quando o Gemini retorna vazio, não podemos assumir
      // que o cliente enviou material/documento. A mensagem antiga dizia
      // "Recebi seu material" mesmo em texto comum (ex.: cliente informou nome),
      // causando o bug relatado. Agora usamos uma recuperação neutra e mantemos
      // o atendimento com a IA ativa.
      try {
        const waitingMessage = "Perfeito, obrigado! 😊\n\nPode me mandar sua próxima dúvida ou informação para eu continuar te ajudando por aqui.";
        await sendAndSaveAIMessageParts(supabase, userId, phone, waitingMessage);
        console.log("[EMPTY-RESPONSE FALLBACK] Sent neutral recovery message");
      } catch (e) {
        console.error("[EMPTY-RESPONSE FALLBACK] Failed:", e);
      }
      return new Response(JSON.stringify({ success: true, fallback: "empty_ai_response" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    aiReply = cleanAIText(aiReply);

    // Safeguard: detect if AI claims appointment was created without calling the tool
    const claimsAppointmentCreated = /agendamento\s*(confirmado|criado|marcado|realizado|feito)/i.test(aiReply) 
      || /confirmad[oa].*agendamento/i.test(aiReply)
      || /marcad[oa]\s+para/i.test(aiReply);
    
    if (claimsAppointmentCreated && !createAppointmentCalled) {
      console.warn("[SAFEGUARD] AI claims appointment was created but create_appointment was never called. Forcing function call.");
      
      // Try to extract date/time from the AI reply or conversation
      const dateMatch = aiReply.match(/(\d{4}-\d{2}-\d{2})/);
      const timeMatch = aiReply.match(/(\d{1,2}:\d{2})/);
      
      if (dateMatch && timeMatch) {
        const forceResult = await executeFunction(supabase, supabaseUrl, "create_appointment", {
          userId,
          phone,
          contactName,
          date: dateMatch[1],
          time: timeMatch[1],
          title: "Agendamento",
        });
        console.log("[SAFEGUARD] Force create result:", JSON.stringify(forceResult));
      }
    }

    // Split response into parts for more human-like delivery
    await sendAndSaveAIMessageParts(supabase, userId, phone, aiReply);

    // Update session
    await supabase
      .from("whatsapp_ai_sessions")
      .upsert({
        user_id: userId,
        account_id: accountId,
        phone,
        status: "active",
        messages_without_human: messagesCount + 1,
        updated_at: new Date().toISOString(),
      }, { onConflict: "user_id,phone" });

    console.log("AI response sent to:", phone);

    return new Response(JSON.stringify({ success: true, response: aiReply }), { 
      headers: { ...corsHeaders, "Content-Type": "application/json" } 
    });

  } catch (error) {
    console.error("AI Agent error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return new Response(JSON.stringify({ error: message }), { 
      status: 500, 
      headers: { ...corsHeaders, "Content-Type": "application/json" } 
    });
  }
});

async function executeSendLocation(supabase: any, userId: string, phone: string, aiConfig: any): Promise<any> {
  if (!aiConfig.business_latitude || !aiConfig.business_longitude) {
    return { success: false, error: "Localização do negócio não configurada." };
  }

  try {
    const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/+$/, "").replace(/\/manager$/i, "");
    const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");

    if (!evolutionUrl || !evolutionKey) {
      return { success: false, error: "API de envio não configurada." };
    }

    const { data: instance } = await supabase
      .from("whatsapp_instances")
      .select("instance_name")
      .eq("user_id", userId)
      .maybeSingle();

    if (!instance) {
      return { success: false, error: "Instância WhatsApp não encontrada." };
    }

    const response = await fetch(`${evolutionUrl}/message/sendLocation/${instance.instance_name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: evolutionKey,
      },
      body: JSON.stringify({
        number: phone,
        locationMessage: {
          name: aiConfig.business_location_name || "Nosso endereço",
          address: aiConfig.business_address || "",
          latitude: aiConfig.business_latitude,
          longitude: aiConfig.business_longitude,
        },
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error("Evolution sendLocation error:", errText);
      return { success: false, error: "Erro ao enviar localização." };
    }

    await response.text();
    
    // Save location message to conversation
    await saveAIMessage(supabase, userId, phone, `📍 Localização enviada: ${aiConfig.business_location_name || aiConfig.business_address}`, "ai");
    
    console.log("Location sent to:", phone);
    return { success: true, message: "Localização enviada com sucesso para o cliente." };
  } catch (error) {
    console.error("Send location error:", error);
    return { success: false, error: "Erro ao enviar localização." };
  }
}

async function executeSendProductVideo(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
  contactName: string | null,
  productKey: string,
  introMessage: string = "",
): Promise<any> {
  if (!accountId) return { success: false, error: "Account não encontrada para envio do vídeo." };

  // Sempre priorizamos a configuração do produto da CONTA (igreen_account_products),
  // que é onde o usuário cadastra o vídeo institucional pelo painel. Como fallback,
  // tentamos a tabela GLOBAL `igreen_products` (vídeo padrão da iGreen).
  const { data: accountProduct } = await supabase
    .from("igreen_account_products")
    .select("id, key, name, video_url, followup_after_video_seconds, followup_after_video_message, enabled")
    .eq("account_id", accountId)
    .eq("key", productKey)
    .maybeSingle();

  const { data: globalProduct } = await supabase
    .from("igreen_products")
    .select("key, name, video_url, followup_after_video_seconds, followup_after_video_message, enabled")
    .eq("key", productKey)
    .maybeSingle();

  // Mescla: dados base do produto da conta (se houver), com fallback no global.
  const product: any = {
    id: (accountProduct as any)?.id ?? null,
    key: (accountProduct as any)?.key || (globalProduct as any)?.key || productKey,
    name: (accountProduct as any)?.name || (globalProduct as any)?.name || productKey,
    video_url: (accountProduct as any)?.video_url || (globalProduct as any)?.video_url || null,
    followup_after_video_seconds:
      (accountProduct as any)?.followup_after_video_seconds ??
      (globalProduct as any)?.followup_after_video_seconds ?? 120,
    followup_after_video_message:
      (accountProduct as any)?.followup_after_video_message ||
      (globalProduct as any)?.followup_after_video_message || null,
    enabled:
      (accountProduct as any)?.enabled !== false &&
      (globalProduct as any)?.enabled !== false,
  };

  if (!accountProduct && !globalProduct) {
    return { success: false, error: `Produto '${productKey}' não encontrado.` };
  }
  if (product.enabled === false) {
    return { success: false, error: `Produto '${productKey}' não está habilitado nesta conta.` };
  }
  const videoUrl = resolveGreenVideoUrl(product.video_url);
  if (!videoUrl) {
    console.error(`[send_product_video] sem vídeo para account=${accountId} key=${productKey}`);
    return { success: false, error: `Produto '${product.name}' não possui vídeo cadastrado. Siga o fluxo sem envio de vídeo.` };
  }

  const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
  const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
  if (!evolutionUrl || !evolutionKey) {
    return { success: false, error: "Evolution API não configurada." };
  }

  // Resolve instance vinculada à conversa
  const { data: conv } = await supabase
    .from("whatsapp_conversations")
    .select("instance_id")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();

  let instance: { instance_name: string } | null = null;
  if ((conv as any)?.instance_id) {
    const { data } = await supabase
      .from("whatsapp_instances")
      .select("instance_name")
      .eq("id", (conv as any).instance_id)
      .maybeSingle();
    instance = data as any;
  }
  if (!instance) {
    const { data } = await supabase
      .from("whatsapp_instances")
      .select("instance_name, is_primary")
      .eq("user_id", userId)
      .order("is_primary", { ascending: false })
      .limit(1)
      .maybeSingle();
    instance = data as any;
  }
  if (!instance) return { success: false, error: "Instância WhatsApp não encontrada." };

  try {
    // Envia a mensagem de introdução ANTES do vídeo (se houver)
    if (introMessage) {
      try {
        await sendAndSaveAIMessageParts(supabase, userId, phone, introMessage);
      } catch (e) {
        console.error("send intro_message error:", e);
      }
    }

    const resolvedChatNumber = await resolvePreferredWhatsappChatNumber({
      evolutionUrl,
      evolutionKey,
      instanceName: instance.instance_name,
      phone,
    });
    const tryNumbers = [resolvedChatNumber, phone];
    const variant = getBrazilianPhoneVariant(phone);
    if (variant && variant !== phone) tryNumbers.push(variant);

    let sentVideo = false;
    let lastVideoError = "";
    for (const candidate of [...new Set(tryNumbers.filter(Boolean) as string[])]) {
      const response = await fetch(`${evolutionUrl}/message/sendMedia/${instance.instance_name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: evolutionKey },
        body: JSON.stringify({
          number: candidate,
          mediatype: "video",
          mimetype: "video/mp4",
          media: videoUrl,
          fileName: `${product.name}.mp4`,
          caption: "",
        }),
      });
      const responseText = await response.text();
      if (response.ok) {
        sentVideo = true;
        break;
      }
      lastVideoError = responseText;
      const isInvalidNumber = response.status === 400 || response.status === 404 || /not.?exists|invalid.?number|number.?does.?not|not.?in.?whatsapp|jid/i.test(responseText);
      if (!isInvalidNumber) break;
    }
    if (!sentVideo) {
      console.error("Evolution sendMedia (video) error:", lastVideoError);
      return { success: false, error: "Erro ao enviar vídeo." };
    }

    // Registra a mensagem no histórico
    await saveAIMessage(supabase, userId, phone, `🎥 Vídeo institucional enviado: ${product.name}`, "ai");

    // Agenda o follow-up automático
    const delaySec = Number(product.followup_after_video_seconds || 120);
    const scheduledAt = new Date(Date.now() + delaySec * 1000).toISOString();
    const firstName = (contactName || "").split(/\s+/)[0] || "";
    const msgTemplate = product.followup_after_video_message || "O que achou, {nome}? Vamos fazer seu cadastro gratuito?";
    const followupMessage = msgTemplate.replace(/\{nome\}/gi, firstName).replace(/, \?/g, "?").replace(/\s+\?/g, "?");

    // Cancela qualquer follow-up anterior pendente para este telefone+produto
    await supabase
      .from("igreen_product_video_followups")
      .update({ cancelled_at: new Date().toISOString(), cancel_reason: "superseded" })
      .eq("account_id", accountId)
      .eq("phone", phone)
      .is("sent_at", null)
      .is("cancelled_at", null);

    await supabase.from("igreen_product_video_followups").insert({
      account_id: accountId,
      user_id: userId,
      phone,
      product_id: product.id,
      message: followupMessage,
      scheduled_at: scheduledAt,
    });

    console.log(`[send_product_video] Vídeo de ${product.name} enviado para ${phone}; follow-up agendado para ${scheduledAt}`);
    return { success: true, message: `Vídeo do produto ${product.name} enviado. Follow-up agendado.` };
  } catch (error) {
    console.error("executeSendProductVideo error:", error);
    return { success: false, error: "Falha ao enviar vídeo do produto." };
  }
}

// ===== Catálogos (imagem/PDF cadastrados pela conta) =====
async function loadAccountCatalogs(supabase: any, accountId: string | null): Promise<any[]> {
  if (!accountId) return [];
  const { data, error } = await supabase
    .from("catalogs")
    .select("id, name, description, keywords, file_url, file_type, mime_type, file_name, caption, enabled, position")
    .eq("account_id", accountId)
    .eq("enabled", true)
    .order("position", { ascending: true });
  if (error) {
    console.error("[catalogs] erro ao carregar:", error.message);
    return [];
  }
  return data ?? [];
}

function buildCatalogsPromptBlock(catalogs: any[]): string {
  if (!catalogs.length) return "";
  const list = catalogs
    .map((c) => `- ${c.name}${c.description ? ` — ${c.description}` : ""}${(c.keywords || []).length ? ` (palavras-chave: ${(c.keywords || []).join(", ")})` : ""}`)
    .join("\n");
  return `\nCATÁLOGOS DISPONÍVEIS PARA ENVIO:\n${list}\n\nREGRA: quando o cliente pedir catálogo, tabela de preços, lista de produtos ou material equivalente, chame a ferramenta send_catalog (informando catalog_name quando houver mais de um). NUNCA diga que não tem catálogo se houver algum na lista acima e NUNCA descreva o arquivo em texto — envie pela ferramenta.\n`;
}

async function executeSendCatalog(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
  catalogName: string,
): Promise<any> {
  try {
    const catalogs = await loadAccountCatalogs(supabase, accountId);
    if (!catalogs.length) {
      return { success: false, error: "no_catalog", instruction: "Não há catálogo cadastrado. Informe ao cliente que vai verificar com a equipe." };
    }

    let catalog = catalogs[0];
    if (catalogName) {
      const needle = catalogName.toLowerCase();
      const match =
        catalogs.find((c: any) => (c.name || "").toLowerCase() === needle) ||
        catalogs.find((c: any) => (c.name || "").toLowerCase().includes(needle)) ||
        catalogs.find((c: any) => (c.keywords || []).some((k: string) => k.toLowerCase().includes(needle)));
      if (match) catalog = match;
    }

    const { data: conv } = await supabase
      .from("whatsapp_conversations")
      .select("instance_id, wa_chat_id")
      .eq("user_id", userId)
      .eq("phone", phone)
      .maybeSingle();

    const ctx = await resolveInstanceContext(supabase, {
      instanceId: (conv as any)?.instance_id ?? null,
      accountId,
      userId,
    });
    if (!ctx) return { success: false, error: "Instância WhatsApp não encontrada." };

    const result = await providerSendMedia(ctx, {
      phone,
      mediaUrl: catalog.file_url,
      mediaType: catalog.file_type === "image" ? "image" : "document",
      mimetype: catalog.mime_type || (catalog.file_type === "image" ? "image/jpeg" : "application/pdf"),
      filename: catalog.file_name || `${catalog.name}.pdf`,
      caption: catalog.caption || "",
      waChatId: (conv as any)?.wa_chat_id ?? null,
    });

    if (!result.ok) {
      console.error("[send_catalog] falha no envio:", JSON.stringify(result.errorPayload ?? {}));
      return { success: false, error: "Erro ao enviar o catálogo." };
    }

    await saveAIMessage(supabase, userId, phone, `📄 Catálogo enviado: ${catalog.name}`, "ai");
    console.log(`[send_catalog] "${catalog.name}" enviado para ${phone}`);
    return { success: true, instruction: "Catálogo enviado com sucesso. NÃO escreva outra mensagem agora." };
  } catch (error) {
    console.error("executeSendCatalog error:", error);
    return { success: false, error: "Falha ao enviar o catálogo." };
  }
}


// Allowed user IDs for the promotional image tool (Fonseca Brothers JJ / André)
const PROMO_IMAGE_ALLOWED_USERS = new Set<string>([
  "c753d23b-7f23-4d56-a867-6639897b6767",
]);
const PROMO_IMAGE_URL = "https://theoia.com.br/__l5e/assets-v1/900c9019-949d-4855-8678-c50e18336b4b/curso-ead-instituto-educando.png";

async function executeSendPromotionalImage(
  supabase: any,
  userId: string,
  phone: string,
  caption: string,
  clientName: string,
): Promise<any> {
  if (!PROMO_IMAGE_ALLOWED_USERS.has(userId)) {
    console.warn(`[send_promotional_image] bloqueado para user_id=${userId}`);
    return { success: false, error: "not_allowed", instruction: "Esta tool não está disponível para este atendimento. Siga o fluxo normalmente sem imagem." };
  }

  const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
  const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
  if (!evolutionUrl || !evolutionKey) {
    return { success: false, error: "Evolution API não configurada." };
  }

  const { data: conv } = await supabase
    .from("whatsapp_conversations")
    .select("instance_id")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();

  let instance: { instance_name: string } | null = null;
  if ((conv as any)?.instance_id) {
    const { data } = await supabase
      .from("whatsapp_instances")
      .select("instance_name")
      .eq("id", (conv as any).instance_id)
      .maybeSingle();
    instance = data as any;
  }
  if (!instance) {
    const { data } = await supabase
      .from("whatsapp_instances")
      .select("instance_name, is_primary")
      .eq("user_id", userId)
      .order("is_primary", { ascending: false })
      .limit(1)
      .maybeSingle();
    instance = data as any;
  }
  if (!instance) return { success: false, error: "Instância WhatsApp não encontrada." };

  try {
    // PASSO 1 — envia mensagem-resumo do benefício ANTES da imagem (enforced em código)
    const nameForSummary = (clientName || "").trim() || "—";
    const summaryText = `Excelente 👊\n\nSeu benefício ficou registrado:\n\n👤 Nome: ${nameForSummary}\n\n🎁 Benefício: Curso profissionalizante EAD\n\n📌 Status: Lista prioritária para futuras vagas presenciais\n\nAssim que houver novas oportunidades na sua região, a equipe poderá entrar em contato.\n\nComo combinado, vamos honrar nosso compromisso disponibilizando seu acesso ao curso EAD 👊🎁`;
    try {
      await sendAndSaveAIMessageParts(supabase, userId, phone, summaryText);
    } catch (e) {
      console.error("[send_promotional_image] erro ao enviar resumo:", e);
    }

    const resolvedChatNumber = await resolvePreferredChatNumber(instance.instance_name, phone, evolutionUrl, evolutionKey);
    const tryNumbers = [resolvedChatNumber, phone];
    const variant = getBrazilianPhoneVariant(phone);
    if (variant && variant !== phone) tryNumbers.push(variant);

    let sent = false;
    let lastError = "";
    for (const candidate of [...new Set(tryNumbers.filter(Boolean) as string[])]) {
      const response = await fetch(`${evolutionUrl}/message/sendMedia/${instance.instance_name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: evolutionKey },
        body: JSON.stringify({
          number: candidate,
          mediatype: "image",
          mimetype: "image/png",
          media: PROMO_IMAGE_URL,
          fileName: "curso-ead-instituto-educando.png",
          caption: caption || "",
        }),
      });
      const responseText = await response.text();
      if (response.ok) { sent = true; break; }
      lastError = responseText;
      const isInvalidNumber = response.status === 400 || response.status === 404 || /not.?exists|invalid.?number|number.?does.?not|not.?in.?whatsapp|jid/i.test(responseText);
      if (!isInvalidNumber) break;
    }
    if (!sent) {
      console.error("[send_promotional_image] Evolution sendMedia error:", lastError);
      return { success: false, error: "Erro ao enviar imagem promocional." };
    }

    await saveAIMessage(supabase, userId, phone, `🖼️ Imagem promocional enviada (Curso EAD Instituto Educando)${caption ? `: ${caption}` : ""}`, "ai");
    console.log(`[send_promotional_image] enviada para ${phone}`);
    return { success: true, instruction: "Imagem enviada com sucesso. NÃO escreva mais nenhuma mensagem agora — o card já contém todas as instruções (site, cupom e polo)." };
  } catch (error) {
    console.error("executeSendPromotionalImage error:", error);
    return { success: false, error: "Falha ao enviar imagem promocional." };
  }
}

async function executeFunction(supabase: any, supabaseUrl: string, name: string, args: any): Promise<any> {
  const operation = name === "check_available_slots" ? "check_availability" : name;
  console.log(`[executeFunction] Calling manage-appointment: operation=${operation}, args=`, JSON.stringify(args));
  // (placeholder marker — executeSendProductVideo lives above this function)
  
  // Use client_name from function args (provided by AI) if available, fallback to contactName from webhook
  const resolvedContactName = args.client_name || args.contactName || null;
  
  try {
    const payload = {
      operation,
      userId: args.userId,
      phone: args.phone,
      contactName: resolvedContactName,
      appointmentId: args.appointmentId,
      date: args.date,
      time: args.time,
      title: args.title,
      description: args.description,
    };
    
    console.log(`[executeFunction] Payload:`, JSON.stringify(payload));
    
    const response = await fetch(`${supabaseUrl}/functions/v1/manage-appointment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify(payload),
    });

    const result = await response.json();
    console.log(`[executeFunction] Result (status=${response.status}):`, JSON.stringify(result));
    return enrichAppointmentResult(name, args, result);
  } catch (error) {
    console.error("[executeFunction] Error:", error);
    return { error: "Erro ao executar função", message: error instanceof Error ? error.message : "Unknown error" };
  }
}

// Acrescenta texto autoritativo de confirmação (dia da semana + "DD de mês") ao
// retorno das tools de agendamento. O modelo é instruído a copiar "confirmation_hint"
// literalmente, evitando o erro recorrente em que o LLM calcula o dia do mês errado.
const _WEEKDAY_PT_LOCAL = [
  "domingo", "segunda-feira", "terça-feira", "quarta-feira",
  "quinta-feira", "sexta-feira", "sábado",
];
const _MONTH_PT_LOCAL = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];
function enrichAppointmentResult(name: string, args: any, result: any): any {
  try {
    if (!result || result.success !== true) return result;
    const target = name === "create_appointment" || name === "reschedule_appointment";
    if (!target) return result;
    const dateStr: string | undefined = args?.date || result?.appointment?.date || result?.date;
    const timeStr: string | undefined = args?.time || result?.appointment?.time || result?.time;
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return result;
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(y, (m - 1), d);
    if (Number.isNaN(dt.getTime())) return result;
    const weekday_pt = _WEEKDAY_PT_LOCAL[dt.getDay()];
    const date_pt = `${d} de ${_MONTH_PT_LOCAL[m - 1]} de ${y}`;
    const shortDate = `${d} de ${_MONTH_PT_LOCAL[m - 1]}`;
    const timePart = timeStr ? `, às ${timeStr}` : "";
    const confirmation_hint =
      `Confirme ao cliente usando EXATAMENTE este texto de data/hora: ` +
      `"${weekday_pt}, ${shortDate}${timePart}". ` +
      `NÃO mude o dia do mês, NÃO recalcule o dia da semana.`;
    return { ...result, weekday_pt, date_pt, confirmation_hint };
  } catch (_) {
    return result;
  }
}

function splitMessage(text: string): string[] {
  const trimmed = text.trim();
  const MAX = 500;
  if (!trimmed) return [];

  // 1. Quebra por parágrafos (\n\n+) primeiro
  const paragraphs = trimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);

  const splitParagraph = (paragraph: string): string[] => {
    if (paragraph.length <= MAX) return [paragraph];
    // 2. Se passa do limite, quebra por sentenças (. ! ?) e agrupa
    const sentences = paragraph.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
    const out: string[] = [];
    let current = "";
    for (const sentence of sentences) {
      if (!current) {
        current = sentence;
        continue;
      }
      const next = current + " " + sentence;
      if (next.length > MAX) {
        out.push(current);
        current = sentence;
      } else {
        current = next;
      }
    }
    if (current) out.push(current);
    // 3. Fallback: se uma sentença sozinha ainda passa do limite, força corte por palavra
    return out.flatMap(chunk => {
      if (chunk.length <= MAX) return [chunk];
      const pieces: string[] = [];
      let remaining = chunk;
      while (remaining.length > MAX) {
        const window = remaining.slice(0, MAX + 1);
        const cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" "));
        const at = cut > 100 ? cut + 1 : MAX;
        pieces.push(remaining.slice(0, at).trim());
        remaining = remaining.slice(at).trim();
      }
      if (remaining) pieces.push(remaining);
      return pieces;
    });
  };

  return paragraphs.flatMap(splitParagraph).filter(Boolean);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractDigitsFromRemoteJid(remoteJid: string | null | undefined): string {
  return (remoteJid || "")
    .replace(/@s\.whatsapp\.net$/i, "")
    .replace(/@lid$/i, "")
    .replace(/\D/g, "");
}

async function executeTransferToDepartment(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
  departmentSlug: string,
  reason: string,
) {
  try {
    const slug = (departmentSlug || "").trim().toLowerCase();
    if (!slug || !accountId) {
      return { success: false, error: "Departamento inválido" };
    }

    const { data: dest } = await supabase
      .from("whatsapp_instances")
      .select("id, instance_name, display_name, status, ai_enabled, transfer_message, phone_number")
      .eq("account_id", accountId)
      .eq("department_slug", slug)
      .maybeSingle();

    if (!dest) {
      return { success: false, error: `Departamento "${slug}" não encontrado` };
    }
    if (dest.status !== "connected") {
      return { success: false, error: `Departamento "${dest.display_name || slug}" não está conectado` };
    }

    // Atualiza a conversa para apontar à nova instância e ajusta IA
    const aiActive = dest.ai_enabled !== false;
    await supabase
      .from("whatsapp_conversations")
      .update({
        instance_id: dest.id,
        ai_active: aiActive,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId)
      .eq("phone", phone);

    // Reseta sessão IA para o novo departamento começar limpo
    await supabase
      .from("whatsapp_ai_sessions")
      .delete()
      .eq("user_id", userId)
      .eq("phone", phone);

    // Mensagem padrão se a instância destino não tiver definida
    const message =
      (dest.transfer_message && String(dest.transfer_message).trim()) ||
      `Olá! A partir de agora seu atendimento continuará por aqui (${dest.display_name || slug}). Em breve responderemos.`;

    // Envia pelo Evolution usando a instância de destino
    try {
      const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
      const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
      if (evolutionUrl && evolutionKey) {
        const candidates = [phone];
        const variant = getBrazilianPhoneVariant(phone);
        if (variant && variant !== phone) candidates.push(variant);
        for (const number of candidates) {
          const r = await fetch(`${evolutionUrl}/message/sendText/${dest.instance_name}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", apikey: evolutionKey },
            body: JSON.stringify({ number, text: message }),
          });
          if (r.ok) break;
        }
      }
    } catch (e) {
      console.error("Transfer message send error:", e);
    }

    // Persiste a mensagem no histórico da conversa
    try {
      const { data: conv } = await supabase
        .from("whatsapp_conversations")
        .select("id, messages, total_messages")
        .eq("user_id", userId)
        .eq("phone", phone)
        .maybeSingle();
      if (conv) {
        const newMsg = {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          from_me: true,
          content: message,
          type: "text",
          sent_by: "ai",
        };
        const updated = [...((conv as any).messages || []), newMsg];
        await supabase
          .from("whatsapp_conversations")
          .update({
            messages: updated,
            total_messages: updated.length,
            last_message_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", (conv as any).id);
      }
    } catch (e) {
      console.error("Persist transfer message error:", e);
    }

    return {
      success: true,
      department: dest.display_name || slug,
      ai_enabled: aiActive,
      reason: reason || null,
    };
  } catch (error) {
    console.error("executeTransferToDepartment error:", error);
    return { success: false, error: error instanceof Error ? error.message : "Erro" };
  }
}

async function resolvePreferredChatNumber(instanceName: string, normalizedPhone: string, evolutionUrl: string, evolutionKey: string) {
  try {
    const variant = getBrazilianPhoneVariant(normalizedPhone);
    const candidateSet = new Set([normalizedPhone, variant].filter(Boolean) as string[]);

    const chatsResponse = await fetch(`${evolutionUrl}/chat/findChats/${instanceName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: evolutionKey,
      },
      body: JSON.stringify({}),
    });

    if (!chatsResponse.ok) {
      console.warn("Could not fetch chats to resolve preferred number:", await chatsResponse.text());
      return null;
    }

    const chats = await chatsResponse.json();
    if (!Array.isArray(chats)) return null;

    for (const chat of chats) {
      const remoteJid = chat?.id || chat?.remoteJid || chat?.jid;
      const digits = extractDigitsFromRemoteJid(remoteJid);
      if (!digits) continue;

      if (candidateSet.has(digits) || normalizeBrazilianPhone(digits) === normalizedPhone) {
        return digits;
      }
    }
  } catch (error) {
    console.warn("Failed resolving preferred chat number:", error);
  }

  return null;
}

async function sendWhatsAppMessage(
  supabase: any,
  userId: string,
  phone: string,
  message: string,
): Promise<string | null> {
  try {
    // Busca instância + wa_chat_id + account_id da conversa (usados para roteamento e rastreio)
    const { data: conv } = await supabase
      .from("whatsapp_conversations")
      .select("instance_id, wa_chat_id, account_id")
      .eq("user_id", userId)
      .eq("phone", phone)
      .maybeSingle();

    const convInstanceId = (conv as any)?.instance_id || null;
    const convWaChatId = (conv as any)?.wa_chat_id || null;
    const convAccountId = (conv as any)?.account_id || null;

    const ctx = await resolveInstanceContext(supabase, {
      instanceId: convInstanceId,
      accountId: convAccountId,
      userId,
    });
    if (!ctx) {
      console.error("Instance context not found:", { userId, convInstanceId, convAccountId });
      return null;
    }

    const sendResult = await providerSendText(ctx, phone, message, { waChatId: convWaChatId });
    if (!sendResult.ok) {
      console.error("AI sendText failed:", ctx.provider, sendResult.errorPayload);
      return null;
    }

    const providerMsgId = sendResult.messageId || null;

    // Registra a mensagem como enviada pelo sistema (IA) — evita que o webhook
    // trate o eco fromMe=true como intervenção humana pelo aparelho.
    if (providerMsgId) {
      await supabase.from("wa_outgoing_messages").insert({
        message_id: providerMsgId,
        instance_id: convInstanceId,
        account_id: convAccountId,
        user_id: userId,
        phone,
        origin: "ai",
        sender_user_id: null,
      }).then(() => {}, (e: any) => console.error("wa_outgoing_messages insert (ai):", e?.message || e));
    }

    // Cacheia wa_chat_id na conversa se foi resolvido agora
    if (sendResult.waChatId && !convWaChatId) {
      await supabase
        .from("whatsapp_conversations")
        .update({ wa_chat_id: sendResult.waChatId })
        .eq("user_id", userId)
        .eq("phone", phone)
        .then(() => {}, (e: any) => console.error("cache wa_chat_id:", e?.message || e));
    }

    return providerMsgId;
  } catch (error) {
    console.error("Send message error:", error);
    return null;
  }
}

async function saveAIMessage(
  supabase: any,
  userId: string,
  phone: string,
  content: string,
  sentBy: string,
  messageId?: string | null,
) {
  const { data: conversation } = await supabase
    .from("whatsapp_conversations")
    .select("id, messages")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();

  const newMessage = {
    id: messageId || crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    from_me: true,
    content,
    type: "text",
    sent_by: sentBy,
  };

  if (conversation) {
    const existingMessages = conversation.messages || [];
    // Dedup: se a mensagem já existe (saved by webhook race), não duplica.
    if (messageId && existingMessages.some((m: any) => m?.id === messageId)) {
      return;
    }
    const updatedMessages = [...existingMessages, newMessage];

    await supabase
      .from("whatsapp_conversations")
      .update({
        messages: updatedMessages,
        last_message_at: new Date().toISOString(),
        total_messages: updatedMessages.length,
        updated_at: new Date().toISOString(),
      })
      .eq("id", conversation.id);
  }
}

async function sendAndSaveAIMessageParts(
  supabase: any,
  userId: string,
  phone: string,
  text: string,
  sentBy = "ai",
): Promise<void> {
  const parts = splitMessage(text);
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) await delay(1800 + Math.random() * 500);
    const wid = await sendWhatsAppMessage(supabase, userId, phone, parts[i]);
    await saveAIMessage(supabase, userId, phone, parts[i], sentBy, wid);
  }
}

async function notifyHandoff(supabase: any, userId: string, clientPhone: string, clientName: string | null) {
  try {
    let displayName = clientName || null;
    if (!displayName) {
      const { data: conv } = await supabase
        .from("whatsapp_conversations")
        .select("contact_name")
        .eq("user_id", userId)
        .eq("phone", clientPhone)
        .maybeSingle();
      displayName = conv?.contact_name || "Desconhecido";
    }

    // Buscar últimas mensagens para gerar resumo da conversa
    let conversationSummary = "";
    try {
      const { data: convData } = await supabase
        .from("whatsapp_conversations")
        .select("messages")
        .eq("user_id", userId)
        .eq("phone", clientPhone)
        .maybeSingle();
      const msgs: any[] = Array.isArray(convData?.messages) ? convData!.messages : [];
      const lastMsgs = msgs.slice(-12);
      if (lastMsgs.length > 0) {
        const transcript = lastMsgs
          .map((m: any) => {
            const who = m.sender === "ai" || m.role === "assistant" || m.from_me ? "Atendente" : "Cliente";
            const text = String(m.content || m.text || m.message || "").trim();
            return text ? `${who}: ${text}` : "";
          })
          .filter(Boolean)
          .join("\n");
        const apiKey = Deno.env.get("GOOGLE_GEMINI_API_KEY");
        if (apiKey && transcript) {
          try {
            const r = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  contents: [{
                    role: "user",
                    parts: [{
                      text: `Resuma em 1 a 2 frases curtas (máx 240 caracteres) o que o CLIENTE precisa nesta conversa de WhatsApp. Seja direto, sem saudações, sem listas. Idioma: pt-BR.\n\nConversa:\n${transcript}`,
                    }],
                  }],
                  generationConfig: { temperature: 0.3, maxOutputTokens: 120 },
                }),
              },
            );
            if (r.ok) {
              const j = await r.json();
              const txt = j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join("").trim();
              if (txt) conversationSummary = txt.replace(/\s+/g, " ").trim();
            }
          } catch (e) {
            console.error("Handoff summary gemini err:", e);
          }
        }
        // Fallback: usa última mensagem do cliente
        if (!conversationSummary) {
          const lastClient = [...lastMsgs].reverse().find((m: any) =>
            !(m.sender === "ai" || m.role === "assistant" || m.from_me)
          );
          const t = String(lastClient?.content || lastClient?.text || lastClient?.message || "").trim();
          if (t) conversationSummary = t.length > 240 ? t.slice(0, 237) + "..." : t;
        }
      }
    } catch (e) {
      console.error("Handoff summary build err:", e);
    }

    // Try by account_id first (works for accounts with team), fall back to user_id
    const accId = await resolveAccountId(supabase, userId);
    let notifContacts: any[] | null = null;
    if (accId) {
      const { data } = await supabase
        .from("notification_contacts")
        .select("phone, name")
        .eq("account_id", accId)
        .eq("notify_handoffs", true);
      notifContacts = data || null;
    }
    if (!notifContacts || notifContacts.length === 0) {
      const { data } = await supabase
        .from("notification_contacts")
        .select("phone, name")
        .eq("user_id", userId)
        .eq("notify_handoffs", true);
      notifContacts = data || null;
    }

    // Normaliza qualquer número BR para o formato com DDI 55 (chave única do Map),
    // evitando duplicar envios quando o mesmo número está cadastrado com e sem 55.
    const normalizeBR = (raw: string): string => {
      const d = String(raw || "").replace(/\D/g, "");
      if (!d) return "";
      if ((d.length === 10 || d.length === 11) ) return "55" + d;
      return d;
    };

    // Sempre incluir o telefone do dono da conta (cadastrado no profile)
    // como destinatário da notificação de handoff.
    const recipients = new Map<string, string>(); // phone -> name
    for (const c of notifContacts || []) {
      const key = normalizeBR(c.phone);
      if (key && !recipients.has(key)) recipients.set(key, c.name || "");
    }

    // Resolver o owner da account para pegar o telefone cadastrado
    let ownerUserId = userId;
    if (accId) {
      const { data: acc } = await supabase
        .from("accounts")
        .select("owner_user_id")
        .eq("id", accId)
        .maybeSingle();
      if (acc?.owner_user_id) ownerUserId = acc.owner_user_id;
    }
    const { data: ownerProfile } = await supabase
      .from("profiles")
      .select("phone, full_name")
      .eq("user_id", ownerUserId)
      .maybeSingle();
    const ownerKey = normalizeBR(ownerProfile?.phone || "");
    if (ownerKey && !recipients.has(ownerKey)) {
      recipients.set(ownerKey, ownerProfile?.full_name || "Dono da conta");
    }

    if (recipients.size === 0) return;

    const horario = new Date().toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "America/Sao_Paulo",
    });
    const summaryBlock = conversationSummary
      ? `\n📝 *Resumo:* ${conversationSummary}`
      : "";
    const message = `🔔 *Transferência de Atendimento*\n\nUm cliente precisa de atendimento humano.\n\n👤 *Nome:* ${displayName}\n📱 *Telefone:* ${clientPhone}\n⏰ *Horário:* ${horario}${summaryBlock}`;

    // Enviar SEMPRE pela instância de suporte (system), roteando pelo provedor real (WAHA/Evolution)
    const sysCtx = await resolveInstanceContext(supabase, { system: true });
    if (!sysCtx) {
      console.error("System WhatsApp instance not found — cannot send handoff notification");
      return;
    }
    if (sysCtx.status !== "connected") {
      console.error("System WhatsApp instance not connected — cannot send handoff notification");
      return;
    }

    let sent = 0;
    for (const [phoneNum] of recipients) {
      const target = phoneNum; // já normalizado com 55
      try {
        const res = await providerSendText(sysCtx, target, message);
        if (res.ok) sent++;
        else console.error(`Handoff notify failed for ${target} (${sysCtx.provider}):`, res.status, JSON.stringify(res.errorPayload || {}).slice(0, 300));
      } catch (err) {
        console.error(`Handoff notify error for ${target}:`, err);
      }
    }

    console.log(`Handoff notification sent to ${sent}/${recipients.size} recipients via system instance (${sysCtx.provider})`);
  } catch (error) {
    console.error("Error sending handoff notifications:", error);
  }
}

async function moveCRMDealToHumanStage(supabase: any, userId: string, phone: string) {
  // Get user's first pipeline
  const { data: pipelines } = await supabase
    .from("crm_pipelines")
    .select("id")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(1);

  if (!pipelines || pipelines.length === 0) return;

  const { data: stages } = await supabase
    .from("crm_stages")
    .select("id, name")
    .eq("pipeline_id", pipelines[0].id)
    .order("position", { ascending: true });

  if (!stages || stages.length < 2) return;

  const aiStage = stages.find((s: any) => s.name === "Atendimento IA") || stages[0];
  const humanStage = stages.find((s: any) => s.name === "Atendimento humano") || stages[1];
  const humanStageResolved = stages.find((s: any) => /atendimento\s*humano/i.test(s.name)) || humanStage;

  const { data: contact } = await supabase
    .from("contacts")
    .select("id")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();

  if (!contact) return;

  const { data: deals } = await supabase
    .from("crm_deals")
    .select("id")
    .eq("user_id", userId)
    .eq("contact_id", contact.id)
    .is("won_at", null)
    .is("lost_at", null)
    .limit(1);

  if (deals && deals.length > 0) {
    await supabase
      .from("crm_deals")
      .update({ stage_id: humanStageResolved.id, updated_at: new Date().toISOString() })
      .eq("id", deals[0].id);
    console.log("CRM deal moved to Atendimento humano on handoff:", phone);
  }
}

// Move o deal para a etapa correspondente à tag adicionada (fluxo Green).
// Mapeia tag → padrões de nome de etapa (case-insensitive, tolerante a variações).
async function moveCRMDealByTag(supabase: any, userId: string, phone: string, tag: string) {
  const tagToStagePatterns: Record<string, RegExp[]> = {
    "em atendimento": [/iniciou\s*atendimento/i, /em\s*atendimento/i],
    "enviou fatura": [/enviou\s*fatura/i, /fatura\s*de\s*energia/i],
    "enviou documento": [/enviou\s*documento/i, /documento\s*do\s*titular/i],
  };
  const patterns = tagToStagePatterns[tag.toLowerCase()];
  if (!patterns) return;

  const { data: pipelines } = await supabase
    .from("crm_pipelines")
    .select("id")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(1);
  if (!pipelines || pipelines.length === 0) return;

  const { data: stages } = await supabase
    .from("crm_stages")
    .select("id, name, position")
    .eq("pipeline_id", pipelines[0].id)
    .order("position", { ascending: true });
  if (!stages || stages.length === 0) return;

  const targetStage = stages.find((s: any) => patterns.some((re) => re.test(String(s.name || ""))));
  if (!targetStage) {
    console.log(`[moveCRMDealByTag] etapa não encontrada para tag '${tag}'`);
    return;
  }

  const { data: contact } = await supabase
    .from("contacts")
    .select("id")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();
  if (!contact) return;

  const { data: deals } = await supabase
    .from("crm_deals")
    .select("id, stage_id")
    .eq("user_id", userId)
    .eq("contact_id", contact.id)
    .is("won_at", null)
    .is("lost_at", null)
    .limit(1);
  if (!deals || deals.length === 0) return;

  const deal = deals[0];
  if (deal.stage_id === targetStage.id) return;

  await supabase
    .from("crm_deals")
    .update({ stage_id: targetStage.id, updated_at: new Date().toISOString() })
    .eq("id", deal.id);
  console.log(`[moveCRMDealByTag] deal ${deal.id} movido para '${targetStage.name}' por tag '${tag}'`);
}

async function applyRouletteOnHandoff(
  supabase: any,
  accountId: string | null,
  userId: string,
  phone: string,
  contactName: string | null,
) {
  if (!accountId) {
    console.log("Roulette skipped: no account_id");
    return;
  }

  // Verifica se a conta tem múltiplos membros ativos (roleta só faz sentido em multi-user)
  const { data: members } = await supabase
    .from("account_members")
    .select("user_id")
    .eq("account_id", accountId)
    .eq("status", "active");

  if (!members || members.length < 2) {
    console.log("Roulette skipped: single-user account");
    return;
  }

  // Verifica se a roleta está ativa
  const { data: cfg } = await supabase
    .from("roulette_config")
    .select("enabled, accept_timeout_minutes, require_online")
    .eq("account_id", accountId)
    .maybeSingle();

  if (!cfg?.enabled) {
    console.log("Roulette skipped: disabled");
    return;
  }

  // Sorteia próximo atendente
  const { data: nextUserId, error } = await supabase.rpc("roulette_pick_next", {
    _account_id: accountId,
    _exclude_user_ids: [],
    _only_online: cfg?.require_online ?? null,
  });

  if (error || !nextUserId) {
    console.error("Roulette: failed to pick next user (sem online?)", error);
    // Notifica owner se ninguém disponível
    try {
      const { data: acc } = await supabase
        .from("accounts")
        .select("owner_user_id")
        .eq("id", accountId)
        .maybeSingle();
      if (acc?.owner_user_id) {
        const { data: prof } = await supabase
          .from("profiles")
          .select("phone")
          .eq("user_id", acc.owner_user_id)
          .maybeSingle();
        const digits = String(prof?.phone || "").replace(/\D/g, "");
        const number = digits.length === 10 || digits.length === 11 ? "55" + digits : digits;
        const sysCtx = await resolveInstanceContext(supabase, { system: true });
        if (number && sysCtx && sysCtx.status === "connected") {
          const res = await providerSendText(
            sysCtx,
            number,
            `⚠️ *Roleta sem atendente*\n\nNenhum membro está disponível${cfg?.require_online ? " (online)" : ""} para atender ${contactName || phone}.`,
          );
          if (!res.ok) {
            console.error("Roulette: owner notify failed", res.status, JSON.stringify(res.errorPayload || {}).slice(0, 300));
          }
        }
      }
    } catch (e) {
      console.error("Roulette: owner notify error", e);
    }
    return;
  }

  // Atribui a conversa, contato e deal CRM ao usuário sorteado
  await supabase
    .from("whatsapp_conversations")
    .update({ assigned_to: nextUserId, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("phone", phone);

  await supabase
    .from("contacts")
    .update({ assigned_to: nextUserId, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("phone", phone);

  // Atualiza deal CRM ativo (se houver) com o assigned_to
  const { data: contact } = await supabase
    .from("contacts")
    .select("id")
    .eq("user_id", userId)
    .eq("phone", phone)
    .maybeSingle();

  if (contact?.id) {
    await supabase
      .from("crm_deals")
      .update({ assigned_to: nextUserId, updated_at: new Date().toISOString() })
      .eq("contact_id", contact.id)
      .is("won_at", null)
      .is("lost_at", null);
  }

  console.log(`Roulette: contact ${phone} assigned to user ${nextUserId}`);

  // Cria assignment para controle de timeout
  const timeoutMin = cfg?.accept_timeout_minutes ?? 5;
  try {
    // Cancela qualquer pendente anterior para o mesmo phone na conta
    await supabase
      .from("roulette_assignments")
      .update({ status: "expired", updated_at: new Date().toISOString() })
      .eq("account_id", accountId)
      .eq("phone", phone)
      .eq("status", "pending");

    await supabase.from("roulette_assignments").insert({
      account_id: accountId,
      owner_user_id: userId,
      user_id: nextUserId,
      phone,
      contact_name: contactName,
      status: "pending",
      attempts: 1,
      skipped_user_ids: [],
      expires_at: new Date(Date.now() + timeoutMin * 60_000).toISOString(),
    });
  } catch (e) {
    console.error("Roulette: failed to create assignment", e);
  }

  // Notifica o atendente sorteado via WhatsApp do sistema
  try {
    const { data: assigneeProfile } = await supabase
      .from("profiles")
      .select("phone, full_name")
      .eq("user_id", nextUserId)
      .maybeSingle();

    const assigneeDigits = String(assigneeProfile?.phone || "").replace(/\D/g, "");
    if (!assigneeDigits) return;

    const sysCtx = await resolveInstanceContext(supabase, { system: true });
    if (!sysCtx || sysCtx.status !== "connected") {
      console.error("Roulette assignee notify: system instance unavailable");
      return;
    }

    let target = assigneeDigits;
    if (target.length === 10 || target.length === 11) target = "55" + target;

    const msg = `🎯 *Roleta de Atendimento*\n\nVocê foi designado para atender:\n\n👤 *Cliente:* ${contactName || "Desconhecido"}\n📱 *Telefone:* ${phone}\n⏰ *Horário:* ${new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}\n\n⏱️ *Inicie em até ${timeoutMin} min*, ou a vez será passada ao próximo da fila.`;

    const res = await providerSendText(sysCtx, target, msg);
    if (!res.ok) {
      console.error("Roulette assignee notify failed", res.status, JSON.stringify(res.errorPayload || {}).slice(0, 300));
    }
  } catch (err) {
    console.error("Roulette assignee notify error:", err);
  }
}

// ============================================================
// IGREEN GREEN FLOW HELPERS
// ============================================================
function normalizeNameForCompare(name: string | null | undefined): string {
  return String(name || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const aTokens = normalizeNameForCompare(a).split(" ").filter(t => t.length >= 3);
  const bTokens = normalizeNameForCompare(b).split(" ").filter(t => t.length >= 3);
  if (aTokens.length === 0 || bTokens.length === 0) return false;
  // Considera match se nome + sobrenome (>=2 tokens) coincidirem
  const shared = aTokens.filter(t => bTokens.includes(t));
  if (shared.length >= 2) return true;
  if (aTokens[0] === bTokens[0] && (aTokens.length === 1 || bTokens.length === 1)) return true;
  // Tolerância a variações fonéticas / aféreses ("Emerson" vs "Wemerson",
  // "Cristina" vs "Maria Cristina"): aceita se o primeiro nome de um
  // contém o do outro como substring de pelo menos 5 caracteres.
  const aFirst = aTokens[0] || "";
  const bFirst = bTokens[0] || "";
  if (aFirst.length >= 5 && bFirst.includes(aFirst)) return true;
  if (bFirst.length >= 5 && aFirst.includes(bFirst)) return true;
  return false;
}

// Push names genéricos do WhatsApp que NÃO devem manter-se como contacts.name
// quando um nome real é descoberto na conversa.
function isGenericContactName(name: string | null | undefined): boolean {
  if (!name) return true;
  const n = String(name).trim();
  if (!n) return true;
  if (/^\+?\d[\d\s()-]*$/.test(n)) return true; // só números
  const low = n.toLowerCase();
  if (/(^|\s)(ia|bot|atendimento|atendente|theo|theoia|assistente|whatsapp|cliente|lead|teste|test|suporte|admin|sistema)(\s|$)/i.test(low)) return true;
  if (/^(áudio|audio|documento|imagem|image|foto|video|vídeo)$/i.test(low)) return true;
  if (/^atlas( ia)?$/i.test(low)) return true;
  return false;
}

// Atualiza contacts.name SE o nome atual for genérico/push name.
// Usa o extractPersonName para garantir Title Case e bloqueio de blacklist.
async function maybeUpdateContactName(
  supabase: any,
  accountId: string,
  phone: string,
  candidateRaw: string | null | undefined,
): Promise<string | null> {
  if (!accountId || !candidateRaw) return null;
  const parsed = extractPersonName(candidateRaw);
  if (!parsed?.firstName) return null;
  const { data: contact } = await supabase
    .from("contacts")
    .select("id, name")
    .eq("account_id", accountId)
    .eq("phone", phone)
    .maybeSingle();
  if (!contact?.id) return null;
  if (!isGenericContactName(contact.name)) return contact.name;
  const newName = parsed.fullName;
  await supabase
    .from("contacts")
    .update({ name: newName, updated_at: new Date().toISOString() })
    .eq("id", contact.id);
  return newName;
}

async function upsertContactTag(supabase: any, accountId: string, phone: string, tag: string): Promise<void> {
  const cleanTag = String(tag || "").trim().toLowerCase();
  if (!cleanTag) return;
  const { data: contact } = await supabase
    .from("contacts")
    .select("id, tags")
    .eq("account_id", accountId)
    .eq("phone", phone)
    .maybeSingle();
  if (!contact?.id) return;
  const currentTags: string[] = Array.isArray(contact.tags) ? contact.tags : [];
  if (currentTags.map(t => String(t).toLowerCase()).includes(cleanTag)) return;
  const newTags = [...currentTags, cleanTag];
  await supabase.from("contacts").update({ tags: newTags, updated_at: new Date().toISOString() }).eq("id", contact.id);
}

async function getOrCreateGreenLead(supabase: any, accountId: string, phone: string): Promise<any> {
  const { data: existing } = await supabase
    .from("igreen_lead_data")
    .select("*")
    .eq("account_id", accountId)
    .eq("phone", phone)
    .maybeSingle();
  if (existing) return existing;
  const { data: created } = await supabase
    .from("igreen_lead_data")
    .insert({ account_id: accountId, phone })
    .select("*")
    .single();
  return created;
}

async function executeGreenFlowTool(
  supabase: any,
  userId: string,
  accountId: string | null,
  phone: string,
  contactName: string | null,
  toolName: string,
  args: any,
): Promise<any> {
  if (!accountId) return { success: false, error: "account_id ausente" };
  try {
    if (toolName === "add_contact_tag") {
      const tag = String(args?.tag || "").trim().toLowerCase();
      if (!tag) return { success: false, error: "tag vazia" };
      await upsertContactTag(supabase, accountId, phone, tag);
      // Move o card automaticamente para a etapa correspondente à tag
      try { await moveCRMDealByTag(supabase, userId, phone, tag); } catch (e) { console.error("[moveCRMDealByTag] err:", e); }

      // Se for "enviou documento" → notifica equipe + handoff
      if (tag === "enviou documento") {
        const claimed = await claimHandoffNotification(supabase, userId, accountId, phone);
        if (claimed) {
          const closingMsg = "Perfeito! Recebi tudo certinho.\n\nVou iniciar agora as verificações do seu cadastro e em instantes já retorno por aqui com a confirmação. 🙌";
          try { await sendAndSaveAIMessageParts(supabase, userId, phone, closingMsg); } catch (e) { console.error("send closing err:", e); }
          try { await notifyHandoff(supabase, userId, phone, contactName); } catch (e) { console.error("notifyHandoff err:", e); }
          try { await applyRouletteOnHandoff(supabase, accountId, userId, phone, contactName); } catch (e) { console.error("roulette err:", e); }
          try { await moveCRMDealToHumanStage(supabase, userId, phone); } catch (e) { console.error("crm move err:", e); }
          try { await supabase.rpc("cancel_followup_sequence", { p_user_id: userId, p_phone: phone, p_reason: "handoff" }); } catch (e) { console.error("cancel followup err:", e); }
          return { success: true, tag, handoff_triggered: true };
        }
      }
      return { success: true, tag };
    }

    if (toolName === "save_green_lead_field") {
      const field = String(args?.field || "").trim().toLowerCase();
      let value = String(args?.value || "").trim();
      if (!field || !value) return { success: false, error: "campo/valor vazio" };
      // Sanitiza nome do cliente: remove "Bom dia, me chamo ...", "Olá, sou ..."
      if (field === "nome_cliente") {
        const parsedIntro = extractIntroducedName(value) || extractPersonName(value);
        if (!parsedIntro?.firstName) {
          return { success: false, error: "valor não parece um nome de pessoa", value };
        }
        value = parsedIntro.firstName;
        // Atualiza contacts.name se o atual for genérico
        try { await maybeUpdateContactName(supabase, accountId, phone, parsedIntro.fullName); } catch (_e) {}
      }
      const allowed: Record<string, string> = {
        estado: "estado",
        distribuidora: "distribuidora",
        tipo_conta: "tipo_conta",
        nome_cliente: "nome_cliente",
        valor_fatura: "valor_fatura_cents",
      };
      const col = allowed[field];
      if (!col) return { success: false, error: `campo '${field}' não suportado` };
      await getOrCreateGreenLead(supabase, accountId, phone);
      const payload: any = { updated_at: new Date().toISOString() };
      if (col === "valor_fatura_cents") {
        const num = Number(String(value).replace(/[^\d]/g, ""));
        payload[col] = Number.isFinite(num) ? Math.round(num * 100) : null;
      } else {
        payload[col] = value;
      }
      await supabase.from("igreen_lead_data").update(payload).eq("account_id", accountId).eq("phone", phone);
      return { success: true, field, value };
    }

    if (toolName === "validate_green_invoice") {
      const extractedName = String(args?.extracted_name || "").trim();
      const extractedValue = Number(args?.extracted_value);
      const documentType = String(args?.document_type || "").trim().toLowerCase();
      const distributorInInvoice = String(args?.distributor_in_invoice || "").trim();
      const stateInInvoice = String(args?.state_in_invoice || "").trim().toUpperCase();
      if (!extractedName) return { success: false, error: "extracted_name vazio" };
      const lead = await getOrCreateGreenLead(supabase, accountId, phone);

      // 1) Rejeita documentos que claramente NÃO são fatura de energia
      if (documentType && documentType !== "fatura_energia" && documentType !== "fatura" && documentType !== "energia") {
        return {
          success: true,
          match: false,
          is_energy_invoice: false,
          document_type: documentType,
          instruction: `O documento enviado NÃO é uma fatura de energia (foi classificado como '${documentType}'). Agradeça pelo envio em 1 frase, explique com gentileza que para o cadastro da Conexão Green precisamos especificamente da CONTA DE LUZ / FATURA DE ENERGIA ELÉTRICA mais recente (não serve aluguel, telefone, internet, cartão, condomínio, IPTU ou água) e peça a fatura de energia correta. NÃO adicione tag 'enviou fatura'. NÃO peça documento de identificação ainda.`,
        };
      }

      // 2) Se o cliente já informou a distribuidora/UF e a fatura é de outra, alerta
      const savedDistributor = String(lead?.distribuidora || "").trim().toLowerCase();
      const savedState = String(lead?.estado || "").trim().toUpperCase();
      const distributorMismatch = !!savedDistributor && !!distributorInInvoice &&
        !savedDistributor.includes(distributorInInvoice.toLowerCase()) &&
        !distributorInInvoice.toLowerCase().includes(savedDistributor);
      const stateMismatch = !!savedState && !!stateInInvoice && savedState !== stateInInvoice;
      if (distributorMismatch || stateMismatch) {
        return {
          success: true,
          match: false,
          is_energy_invoice: true,
          distributor_mismatch: distributorMismatch,
          state_mismatch: stateMismatch,
          saved_distributor: lead?.distribuidora,
          saved_state: lead?.estado,
          distributor_in_invoice: distributorInInvoice,
          state_in_invoice: stateInInvoice,
          instruction: `A fatura enviada é da ${distributorInInvoice || "outra distribuidora"}/${stateInInvoice || "outra UF"}, mas o cliente havia informado ${lead?.distribuidora || "outra distribuidora"}/${lead?.estado || "outra UF"}. Pergunte com leveza ao cliente se ele realmente é atendido por essa distribuidora/estado da fatura, ou se enviou a fatura errada. NÃO adicione tag ainda. Se ele confirmar que mora nesse outro estado/distribuidora, chame save_green_lead_field para atualizar e get_distributor_discount para a faixa correta.`,
        };
      }

      const clientName = lead?.nome_cliente || contactName;
      const match = namesMatch(clientName, extractedName);
      const update: any = {
        nome_titular_fatura: extractedName,
        fatura_url: lead?.fatura_url || null,
        nomes_conferem: match,
        titular_confirmado: match,
        updated_at: new Date().toISOString(),
      };
      if (Number.isFinite(extractedValue) && extractedValue > 0) {
        update.valor_fatura_cents = Math.round(extractedValue * 100);
      }
      await supabase.from("igreen_lead_data").update(update).eq("account_id", accountId).eq("phone", phone);
      // Se houve match e o contacts.name ainda é um push name genérico,
      // adota o primeiro+último nome do titular da fatura.
      if (match) {
        try { await maybeUpdateContactName(supabase, accountId, phone, extractedName); } catch (_e) {}
      }
      return {
        success: true,
        match,
        is_energy_invoice: true,
        nome_cliente: clientName,
        nome_titular_fatura: extractedName,
        instruction: match
          ? "Nomes batem. Agradeça, adicione a tag 'enviou fatura' e em seguida peça o RG ou CNH do titular."
          : `Os nomes NÃO batem (cliente disse '${clientName}', titular da fatura é '${extractedName}'). Explique com educação que o cadastro precisa ficar no nome do titular da conta de energia e pergunte se o titular pode dar continuidade ao atendimento. NÃO adicione a tag.`,
      };
    }

    if (toolName === "validate_green_identity") {
      const extractedName = String(args?.extracted_name || "").trim();
      const documentType = String(args?.document_type || "").trim().toLowerCase();
      if (!extractedName) return { success: false, error: "extracted_name vazio" };

      if (documentType && documentType !== "rg" && documentType !== "cnh" && documentType !== "identidade") {
        return {
          success: true,
          match: false,
          is_id_document: false,
          document_type: documentType,
          instruction: `O documento enviado NÃO é RG nem CNH (foi classificado como '${documentType}'). Agradeça em 1 frase e peça com gentileza uma foto ou PDF do RG OU da CNH do titular da fatura para finalizar o cadastro. NÃO adicione tag 'enviou documento'.`,
        };
      }

      const lead = await getOrCreateGreenLead(supabase, accountId, phone);
      const reference = lead?.nome_titular_fatura || lead?.nome_cliente || contactName;
      const match = namesMatch(reference, extractedName);
      await supabase.from("igreen_lead_data").update({
        nome_documento: extractedName,
        nomes_conferem: match,
        updated_at: new Date().toISOString(),
      }).eq("account_id", accountId).eq("phone", phone);

      // Determinístico: se nomes batem, já dispara TODO o handoff aqui dentro,
      // sem depender da IA chamar add_contact_tag (Gemini às vezes esquece).
      if (match) {
        try { await upsertContactTag(supabase, accountId, phone, "enviou documento"); } catch (e) { console.error("upsertContactTag err:", e); }
        try { await moveCRMDealByTag(supabase, userId, phone, "enviou documento"); } catch (e) { console.error("[moveCRMDealByTag] err:", e); }
        const claimed = await claimHandoffNotification(supabase, userId, accountId, phone);
        if (claimed) {
          const closingMsg = "Perfeito! Recebi tudo certinho.\n\nVou iniciar agora as verificações do seu cadastro e em instantes já retorno por aqui com a confirmação. 🙌";
          try { await sendAndSaveAIMessageParts(supabase, userId, phone, closingMsg); } catch (e) { console.error("send closing err:", e); }
          try { await notifyHandoff(supabase, userId, phone, contactName); } catch (e) { console.error("notifyHandoff err:", e); }
          try { await applyRouletteOnHandoff(supabase, accountId, userId, phone, contactName); } catch (e) { console.error("roulette err:", e); }
          try { await moveCRMDealToHumanStage(supabase, userId, phone); } catch (e) { console.error("crm move err:", e); }
          try { await supabase.rpc("cancel_followup_sequence", { p_user_id: userId, p_phone: phone, p_reason: "handoff" }); } catch (e) { console.error("cancel followup err:", e); }
        }
        return {
          success: true,
          match: true,
          is_id_document: true,
          nome_titular_fatura: reference,
          nome_documento: extractedName,
          handoff_triggered: true,
          instruction: "Handoff já foi disparado pelo sistema (tag adicionada, equipe notificada, roleta acionada e mensagem de encerramento enviada). NÃO escreva NADA. Responda com string vazia.",
        };
      }

      return {
        success: true,
        match: false,
        is_id_document: true,
        nome_titular_fatura: reference,
        nome_documento: extractedName,
        instruction: `Os nomes NÃO batem (titular da fatura é '${reference}', documento enviado é de '${extractedName}'). Peça com educação o RG ou CNH do TITULAR da fatura. NÃO adicione a tag.`,
      };
    }

    return { success: false, error: `tool '${toolName}' desconhecida` };
  } catch (e) {
    console.error("[executeGreenFlowTool]", toolName, e);
    return { success: false, error: e instanceof Error ? e.message : "erro inesperado" };
  }
}
