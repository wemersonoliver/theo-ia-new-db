// Pedido explícito de handoff humano.
const HANDOFF_RX = /\b(falar com (um |uma )?(atendente|humano|pessoa|algu[eé]m)|quero (um |uma )?(atendente|humano)|me passa (pra|para) (algu[eé]m|humano|atendente)|atendimento humano|n[aã]o quero (falar|conversar) com (rob[oô]|ia|m[aá]quina))\b/i;
export function isHandoffRequest(msg: string): boolean {
  return HANDOFF_RX.test(msg ?? "");
}

// Pedido para mudar de canal: áudio, vídeo ou ligação.
// Só casa quando o cliente PEDE que o atendimento use esse canal.
// Frases como "vou te mandar um áudio" (cliente vai mandar) são excluídas
// pelo padrão SELF_SEND_RX abaixo.
const SELF_SEND_RX = /\b(vou|j[aá]|agora|posso|deixa eu|deixe-me)\s+(te\s+)?(mandar|enviar|gravar|te enviar)\s+(um\s+)?(áudio|audio|v[ií]deo|video)\b/i;
const VOICE_VIDEO_CALL_RX = /\b(me\s+(mand[ae]|envi[ae]|responde|retorna|chama)\s+(um\s+|por\s+|em\s+)?(áudio|audio|v[ií]deo|video|liga(ção|cao))|responde\s+(por|em|com)\s+(áudio|audio|v[ií]deo|video)|por\s+(áudio|audio|v[ií]deo|video|liga(ção|cao)|chamada)|conversa(r)?\s+(comigo|com\s+voc[eê])?\s*(por|em|via|num|no)\s+(áudio|audio|v[ií]deo|video|liga(ção|cao)|chamada)|video\s*chamada|videochamada|chamada\s+de\s+v[ií]deo|chamada\s+de\s+voz|video\s*call|me\s+lig(a|ar|ue)|pode(m)?\s+lig(ar|ue)|liga(r)?\s+(pra|para)\s+mim|aceita(m)?\s+lig(ar|ação)|atende(r)?\s+no\s+telefone|chama(r)?\s+no\s+whats(app)?\s+(em|por)\s+(v[ií]deo|video|áudio|audio|voz|chamada))\b/i;
export function isVoiceVideoCallRequest(msg: string): boolean {
  const raw = (msg ?? "").trim();
  if (!raw) return false;
  if (SELF_SEND_RX.test(raw)) return false; // cliente vai mandar áudio/vídeo, não pede o canal.
  return VOICE_VIDEO_CALL_RX.test(raw);
}

// Detecta qual canal o cliente pediu para personalizar a mensagem.
export function detectVoiceVideoChannel(msg: string): "vídeo" | "áudio" | "ligação" {
  const raw = (msg ?? "").toLowerCase();
  if (/\b(v[ií]deo|videochamada|video\s*chamada|video\s*call)\b/.test(raw)) return "vídeo";
  if (/\b(liga(ção|cao)|me\s+lig(a|ar|ue)|pode(m)?\s+lig(ar|ue)|liga(r)?\s+(pra|para)\s+mim|chamada\s+de\s+voz|telefone)\b/.test(raw)) return "ligação";
  return "áudio";
}

// Aceite explícito do link de auto-cadastro (após objection_security).
const AUTOCADASTRO_ACCEPT_RX = /\b(sim|pode|envia|manda|me envia|me manda|por favor|prefiro|quero o link)\b/i;
export function acceptsAutoCadastro(msg: string): boolean {
  return AUTOCADASTRO_ACCEPT_RX.test(msg ?? "");
}

// Cliente pede o link para se cadastrar sozinho.
const LINK_REQUEST_RX = /(\blink\b|auto[\s-]?cadastro|me cadastr(ar|o) sozinh|cadastr(ar|o) (eu )?mesm|fazer (eu )?mesmo|fa[cç]o (eu )?mesmo|pelo site)/i;
export function isLinkRequest(msg: string): boolean {
  return LINK_REQUEST_RX.test(msg ?? "");
}

// Cliente quer entender por que fica mais barato / o que a iGreen ganha.
const WHY_CHEAPER_RX = /((por ?que|pq|como)[\s\S]{0,40}(mais barat|desconto|economi|consegue|conseguem|vend))|(o que (voc[eê]s|a igreen|vcs) ganh)|(qual (a |o )?(vantagem|segredo) (de |pra |para )?(voc[eê]s|vcs|igreen))|(de onde vem (o|esse) desconto)|(como (isso|esse desconto) (é|e) poss[ií]vel)/i;
export function isWhyCheaperQuestion(msg: string): boolean {
  return WHY_CHEAPER_RX.test(msg ?? "");
}

// Heurísticas determinísticas do Green specialist (D1: LLM não controla fluxo).
// Decide qual sub-passo rodar com base em etapa_funil + última mensagem.
// LLM só gera texto curto DENTRO do molde escolhido aqui.

import type { IgreenConversationState } from "../../types.ts";

export type GreenStage =
  | "greet"
  | "explain_solution"
  | "send_video"
  | "engage_check"
  | "ask_consumo"
  | "ask_estado"
  | "present_distributors"
  | "ask_distribuidora"
  | "ask_cidade"
  | "ask_name"
  | "simulate_discount"
  | "simulate_discount_concreto"
  | "early_discount_tease"
  | "clarify_discount_estimate"
  | "confirm_signup"
  | "ask_valor_fatura"
  | "request_invoice"
  | "intent_send_invoice_ack"
  | "waiting_invoice"
  | "validate_invoice"
  | "invoice_rejected_reply"
  | "faq_answer"
  | "soft_confirm_ask"
  | "request_identity"
  | "validate_identity"
  | "waiting_identity"
  | "family_authorization_check"
  | "objection_security"
  | "send_autocadastro_link"
  | "explain_why_cheaper"
  | "handoff_human"
  | "handoff_voice_video"
  | "ask_full_name_cpf"
  | "soft_close"
  | "out_of_scope_clarify"
  | "objection_reply"
  | "objection_cost"
  | "idle";

const INVOICE_KEYWORDS = [
  "fatura", "conta de luz", "boleto", "mando", "vou mandar", "enviar fatura",
];

// Cliente diz que vai enviar a fatura SEM anexar nada — não disparar validate.
const INTENT_SEND_INVOICE_RX = /\b(vou (te )?mandar|vou enviar|j[aá] te envio|j[aá] envio|agora mando|mando (j[aá]|agora)|te mando (j[aá]|agora|daqui)|envio (j[aá]|agora))\b[\s\S]{0,30}\b(fatura|conta|boleto|luz)\b/i;

// Cliente sinaliza que está procurando/buscando a fatura (mesmo sem citar a palavra).
const INTENT_SEARCHING_INVOICE_RX = /\b(vou (procurar|buscar|achar|pegar|ver)|deixa eu (ver|achar|pegar|buscar|procurar)|s[oó] um (minuto|momento|instante|segundo|seg)|j[aá] j[aá]|t[oô] (procurando|vendo|buscando|achando)|aguenta a[ií]|pera[ií]|um momento)\b/i;

// Objeção de segurança / golpe.
const OBJECTION_SECURITY_RX = /\b(golpe|fraude|seguro|por que.{0,15}precis|n[aã]o gosto de mandar|tenho medo|isso[\s\S]{0,5}é seguro|isso[\s\S]{0,5}é confi[aá]vel)\b/i;

export function isIntentSendInvoice(msg: string): boolean {
  return INTENT_SEND_INVOICE_RX.test(msg ?? "");
}
export function isIntentSearchingInvoice(msg: string): boolean {
  return INTENT_SEARCHING_INVOICE_RX.test(msg ?? "");
}
export function isObjectionSecurity(msg: string): boolean {
  return OBJECTION_SECURITY_RX.test(msg ?? "");
}

// Objeção/dúvida de CUSTO: cliente quer entender o que ele tem que pagar.
// NÃO é recusa — é pergunta legítima. Deve sempre ser respondida de forma
// determinística (sem adesão, sem mensalidade, sem fidelidade) e NUNCA cair
// em soft_close.
const COST_QUESTION_RX = /\b(o\s+que\s+(eu\s+)?(tenho|preciso|vou)\s+(que\s+)?pagar|tenho\s+que\s+pagar|preciso\s+pagar|vou\s+pagar|quanto\s+(vou|eu|tenho que|preciso)\s*pagar|qual\s+(o\s+)?(valor|custo|pre[cç]o)|quanto\s+custa|tem\s+(taxa|mensalidade|custo|cobran[cç]a|ades[aã]o|fidelidade|multa|contrato|carencia|car[eê]ncia)|cobra(m|do|n[cç]a)?\s+(taxa|alguma\s+coisa|algo)|paga\s+(alguma\s+coisa|algo|taxa|mensalidade)|(é|eh)\s+(gr[aá]tis|gratuito|pago)|tem\s+que\s+instalar|precisa\s+instalar|tem\s+obra|tem\s+investimento)\b/i;
export function isCostQuestion(msg: string): boolean {
  return COST_QUESTION_RX.test(msg ?? "");
}

// Cliente declina educadamente / pede pra parar. NÃO é objeção a ser
// rebatida — é hora de soltar o lead com gentileza.
const SOFT_DECLINE_RX = /(n[aã]o quero(?:\s+(?:agora|por enquanto|mais|n[aã]o))?|por enquanto n[aã]o|agora n[aã]o|depois (?:eu )?(?:vejo|penso|falo|retorno)|fica pra depois|deixa pra (?:depois|l[aá])|deixa (?:quieto|assim|isso|pra l[aá])|vou pensar|s[oó] (?:queria|quero|tava querendo) saber|s[oó] tava (?:vendo|olhando|curioso)|era s[oó] (?:isso|pra saber)|t[aá] (?:bom|ok)(?:\s+assim)?(?:,?\s*obrigad[oa])?|pode deixar|obrigad[oa](?:[\s,.!]|$)|valeu(?:[\s,.!]|$)|n[aã]o tenho interesse|n[aã]o me interessa|n[aã]o precisa|deixa|esquece(?:\s+isso)?|chega|desisto|para de (?:insistir|mandar)|n[aã]o insista)/i;
// Mensagem CURTA e isolada de recusa ("não", "nao", "n", "nope"). Não usamos
// o SOFT_DECLINE_RX para isso porque "não" puro é ambíguo em texto longo.
const SHORT_NO_RX = /^\s*(n[aã]o|n|nope|nada|jamais)[\s.!?]*$/i;
export function isSoftDecline(msg: string): boolean {
  const raw = (msg ?? "").trim();
  if (!raw) return false;
  if (SHORT_NO_RX.test(raw)) return true;
  return SOFT_DECLINE_RX.test(raw);
}

// Intenção fora do escopo da Igreen (assinatura de energia limpa com desconto).
export type GreenOutOfScopeTopic =
  | "emprestimo"
  | "placa_propria"
  | "segunda_via"
  | "religar"
  | "troca_titular";
export function detectOutOfScope(msg: string): GreenOutOfScopeTopic | null {
  const m = (msg ?? "").toLowerCase();
  if (!m) return null;
  if (/\b(empr[eé]stimo|consignado|cr[eé]dito\s+(?:na|em|da)\s+(?:conta|luz|energia)|antecipa(?:r|c|ç)[aã]?o\s+(?:da|de)\s+(?:conta|fatura)|grana\s+(?:na|pela)\s+(?:conta|luz))\b/.test(m)) return "emprestimo";
  if (/\b(?:instalar?|colocar?|comprar?|or(?:c|ç)amento\s+de)\s+(?:placa|painel|sistema)\s+(?:solar|fotovoltaic[ao])\b|\b(?:placa|painel)\s+solar\s+(?:no|em)\s+(?:meu|minha|casa|telhado)\b/.test(m)) return "placa_propria";
  if (/\b(?:segunda\s+via|2[aª]\s+via|2\s*via)\b.*\b(?:conta|fatura|boleto|luz)\b|\bfatura\s+(?:atrasad|vencid)/.test(m)) return "segunda_via";
  if (/\b(?:religar?|religa(?:c|ç)[aã]o|ligar?\s+(?:de\s+novo\s+)?a\s+luz|luz\s+(?:foi\s+)?cortad|cortaram\s+(?:a\s+)?(?:luz|energia))\b/.test(m)) return "religar";
  if (/\b(?:trocar?|mudar?|passar?)\s+(?:o\s+)?(?:nome|titular(?:idade)?)\s+(?:da\s+)?(?:conta|fatura|luz)\b/.test(m)) return "troca_titular";
  return null;
}

// Pergunta genuína "como funciona / o que é isso" — diferente de afirmação.
const HOW_RX = /\b(como\s+(?:funciona|que\s+funciona|isso\s+funciona)|o\s+que\s+(?:é|eh)\s+(?:isso|isto)|me\s+explica|n[aã]o\s+entendi)\b/i;
export function isQuestionAboutHow(msg: string): boolean {
  return HOW_RX.test(msg ?? "");
}

// Objeção genérica que o cliente faz quando estamos cobrando um dado.
// Não confunde com "não" puro (já tratado por soft_decline) nem com afirmação.
const GENERIC_OBJECTION_RX = /\b(t[aá]\s+caro|muito\s+caro|n[aã]o\s+confio|n[aã]o\s+acredito|minha\s+conta\s+(?:é|eh)\s+baixa|conta\s+baixa|moro\s+(?:de\s+)?aluguel|alugada?|n[aã]o\s+(?:é|eh)\s+(?:minha|meu)|(?:é|eh)\s+do\s+(?:meu|minha)\s+(?:pai|m[aã]e|marido|esposa|irm[aã]o?|filh[oa]|sogr[oa])|t[aá]\s+complicado|t[aá]\s+dif[ií]cil|n[aã]o\s+pode\s+agora|sem\s+tempo)\b/i;
export function isGenericObjection(msg: string): boolean {
  return GENERIC_OBJECTION_RX.test(msg ?? "");
}

// Stages que estavam prestes a cobrar um dado do cliente. Se a mensagem
// dele for objeção em vez de resposta, devemos pivotar para objection_reply.
const DATA_COLLECTING_STAGES = new Set<GreenStage>([
  "ask_valor_fatura",
  "ask_consumo",
  "ask_estado",
  "ask_distribuidora",
  "request_invoice",
  "confirm_signup",
]);

// FAQ rápida — dúvidas comuns que NÃO devem disparar repetição de pedido de fatura.
// Mapeamos a categoria para escolher resposta determinística em run.ts.
export type GreenFaqTopic =
  | "cashback"
  | "como_funciona"
  | "seguro"
  | "prazo"
  | "cancelar"
  | "instalacao"
  | "fidelidade";

export function detectFaqTopic(msg: string): GreenFaqTopic | null {
  const m = (msg ?? "").toLowerCase();
  if (!m) return null;
  if (/\bcash\s*back|cashback|indica(c|ç)(a|ã)o|indicar|zerar (a )?conta\b/.test(m)) return "cashback";
  if (/\bcancel(ar|amento|o)|sair (do|da)\b/.test(m)) return "cancelar";
  if (/\bfidelidade|multa|car(e|ê)ncia\b/.test(m)) return "fidelidade";
  if (/\binstala(c|ç)(a|ã)o|instala(r|m)|obra|placa\b/.test(m)) return "instalacao";
  if (/\bprazo|quando come(c|ç)a|come(c|ç)a a valer|quanto tempo\b/.test(m)) return "prazo";
  if (/\bseguro|confi(a|á)vel|golpe|fraude\b/.test(m)) return "seguro";
  if (/\bcomo funciona|funciona como|me explica\b/.test(m)) return "como_funciona";
  return null;
}

// Confirmações curtas / interesse explícito após explicação.
const AFFIRMATION_RX = /\b(sim|claro|quero|pode ser|bora|vamos|entendi|ok|beleza|certo|com certeza|positivo|isso|isso ai|isso aí|fechado|t[oô] dentro|topo|gostei|me interessei|tenho interesse)\b/i;

export function isAffirmation(msg: string): boolean {
  if (!msg) return false;
  return AFFIRMATION_RX.test(msg);
}

// Cliente pergunta direto sobre desconto/economia/percentual sem ter dado
// estado nem valor. Usado pelo stage `early_discount_tease` para responder
// com a faixa qualitativa (10–20%) e pedir o estado.
const DISCOUNT_QUESTION_RX = /\b(qual[\s\S]{0,15}(percentual|porcentagem|desconto|economia)|quanto[\s\S]{0,20}(desconto|economiz|por\s*cento|porcento|%)|qual[\s\S]{0,20}minha[\s\S]{0,15}economia|meu[\s\S]{0,10}desconto|meu[\s\S]{0,10}percentual|qual[\s\S]{0,5}(?:o\s+)?desconto|tem\s+desconto\s+de\s+quanto|desconto\s+(?:é|eh)\s+de\s+quanto)\b/i;
export function isDiscountQuestion(msg: string): boolean {
  return !!msg && DISCOUNT_QUESTION_RX.test(msg);
}

// Dúvida de confirmação sobre o valor já simulado.
// Ex.: "Nessa conta o desconto é esse R$ 91,00?", "é fixo?", "é sempre esse?",
// "é garantido?", "é esse mesmo?", "é certo?", "é só isso?".
// Usado APÓS simulate_discount_concreto (discount_lookup_done=true).
const DISCOUNT_CONFIRM_RX = /\?\s*$|\b(fixo|garantid[oa]|sempre\s+(?:é|eh|esse|esses)|(?:é|eh)\s+(?:esse|esses|isso|certo|fixo|garantid[oa]|sempre|só\s+isso))\b/i;
const DISCOUNT_CONTEXT_RX = /\b(desconto|economia|abatimento|reais?|r\$|por\s*cento|porcento|%|valor|esse\s+valor|esses\s+valor|nessa\s+conta|na\s+(?:minha|nossa)\s+conta)\b/i;
// Cliente está pedindo PARA VER a simulação/economia (não é dúvida sobre um número
// já mostrado, mas pedido explícito de número). Ex.: "queria qual economia",
// "quero ver", "ver", "me mostra", "quanto vou economizar", "simula".
const DISCOUNT_REQUEST_RX = /\b(queria\s+(saber|ver)|quero\s+(saber|ver)|me\s+(mostr[ae]|envi[ae]|passa|d[aá])\s+(a\s+)?(economia|desconto|simula|valor)|mostra(r)?\s+(a\s+)?(economia|desconto|simula|valor)|simula(r|ç[aã]o)?|qual\s+(a\s+|o\s+)?(minha\s+)?(economia|desconto)|quanto\s+(vou|eu)?\s*economiz|^\s*ver\s*$|quero\s+saber|me\s+passa)\b/i;
export function isDiscountConfirmationQuestion(msg: string): boolean {
  const raw = (msg ?? "").trim();
  if (!raw) return false;
  // Pedido explícito de ver a simulação/economia.
  if (DISCOUNT_REQUEST_RX.test(raw)) return true;
  // Precisa ter algum sinal de pergunta/dúvida E contexto de desconto/valor.
  if (!DISCOUNT_CONFIRM_RX.test(raw)) return false;
  if (!DISCOUNT_CONTEXT_RX.test(raw)) return false;
  return true;
}

export function decideGreenStage(
  state: Pick<IgreenConversationState, "etapa_funil" | "produto" | "extras">,
  message: string,
  hasMedia: boolean = false,
  documentStatus?: string | null,
): GreenStage {
  const intended = _decideGreenStageInner(state, message, hasMedia, documentStatus);
  const extras = (state.extras ?? {}) as Record<string, unknown>;
  // PRIORIDADE 0.55 — Cliente está pedindo confirmação sobre o desconto/valor
  // simulado. Não é afirmação nem objeção: é dúvida. NUNCA cair em soft_close
  // ou confirm_signup (else branch) — responde determinístico explicando a
  // faixa e que é estimativa.
  if (
    !hasMedia &&
    extras.discount_lookup_done &&
    isDiscountConfirmationQuestion(message) &&
    !isAffirmation(message)
  ) {
    return "clarify_discount_estimate";
  }
  // PRIORIDADE 0.56 — Cliente pergunta sobre CUSTO/pagamento (ex.: "o que
  // eu tenho que pagar", "tem taxa?", "tem mensalidade?"). NÃO é recusa.
  // Sempre responde com a verdade do modelo iGreen (sem adesão, sem taxa,
  // sem fidelidade) e mantém o lead vivo. Limitamos a 1x para não virar
  // disco riscado.
  if (
    !hasMedia &&
    isCostQuestion(message) &&
    !extras.cost_clarified
  ) {
    return "objection_cost";
  }
  // PRIORIDADE 0.7 — se íamos cobrar um dado/fatura, mas o cliente trouxe uma
  // objeção genérica (não é número, UF, distribuidora nem afirmação), trata
  // a objeção primeiro. Uma única objeção por turno; controle de repetição
  // é feito por last_objection_topic no run.ts.
  if (
    DATA_COLLECTING_STAGES.has(intended) &&
    !hasMedia &&
    extras.greeted &&
    isGenericObjection(message) &&
    !isAffirmation(message)
  ) {
    return "objection_reply";
  }
  return intended;
}

function _decideGreenStageInner(
  state: Pick<IgreenConversationState, "etapa_funil" | "produto" | "extras">,
  message: string,
  hasMedia: boolean = false,
  documentStatus?: string | null,
): GreenStage {
  const etapa = (state.etapa_funil ?? "novo").toLowerCase();
  const msg = (message ?? "").toLowerCase();
  const extras = (state.extras ?? {}) as Record<string, unknown>;
  const hasValue = (value: unknown) => value !== undefined && value !== null && String(value).trim() !== "";

  // PRIORIDADE -2 — cliente pediu áudio/vídeo/ligação: handoff com aviso.
  if (isVoiceVideoCallRequest(message) && !extras.handoff_done) {
    return "handoff_voice_video";
  }

  // PRIORIDADE -1 — pedido explícito de humano: handoff imediato.
  if (isHandoffRequest(message) && !extras.handoff_done) {
    return "handoff_human";
  }

  // PRIORIDADE -0.5 — cliente pediu o link para se cadastrar sozinho.
  if (!hasMedia && isLinkRequest(message) && !extras.autocadastro_sent) {
    return "send_autocadastro_link";
  }

  // PRIORIDADE -0.4 — "por que é mais barato?": explica curto (nunca é despedida).
  if (!hasMedia && isWhyCheaperQuestion(message) && !extras.why_cheaper_explained) {
    return "explain_why_cheaper";
  }

  // PRIORIDADE 0 — objeção de golpe (válida em qualquer etapa, desde que já tenha saudado).
  if (isObjectionSecurity(message) && !extras.objection_security_handled && extras.greeted) {
    return "objection_security";
  }

  // PRIORIDADE 0.5 — intenção fora do escopo (empréstimo, placa, segunda via…).
  // Esclarecemos uma única vez por tópico para não virar disco riscado.
  const oos = detectOutOfScope(message);
  if (oos && !hasMedia) {
    const handled = (extras.out_of_scope_handled_topics as string[] | undefined) ?? [];
    if (!handled.includes(oos)) return "out_of_scope_clarify";
  }

  // PRIORIDADE 0.6 — cliente declinou educadamente após já estar engajado.
  // Solta com leveza, sem repetir pedido de dado/fatura.
  // Mas antes: se a "recusa" for na verdade pergunta sobre custo, trate como
  // objeção de custo, não como descarte.
  if (isCostQuestion(message) && !extras.cost_clarified && !hasMedia) {
    return "objection_cost";
  }
  if (isSoftDecline(message) && extras.greeted && !extras.soft_closed && !hasMedia) {
    return "soft_close";
  }

  // PRIORIDADE 0.65 — cliente pergunta direto sobre desconto/economia antes
  // de termos estado + valor. Não devolvemos número exato (não temos), mas
  // também não enrolamos: damos a faixa qualitativa (10–20%) e pedimos o
  // estado. Só dispara uma vez para não virar disco riscado.
  if (
    !hasMedia &&
    isDiscountQuestion(message) &&
    !extras.early_discount_tease_sent &&
    (!hasValue(extras.estado) || !hasValue(extras.valor_fatura))
  ) {
    return "early_discount_tease";
  }

  // Após objeção, se cliente aceitar, enviar link de auto-cadastro (1 vez).
  if (extras.objection_security_handled && !extras.autocadastro_sent && acceptsAutoCadastro(message)) {
    return "send_autocadastro_link";
  }

  // Mídia recebida APÓS fatura validada → é o documento de identidade (RG/CNH).
  const awaitingIdentityMedia = etapa === "fatura_validada";
  if (hasMedia && awaitingIdentityMedia) {
    return "validate_identity";
  }

  if (hasMedia && (etapa === "qualificacao" || etapa === "fatura_enviada" || etapa === "fatura_rejeitada")) {
    return "validate_invoice";
  }

  // Fatura recebida mas rejeitada silenciosamente — precisamos avisar o cliente
  // e pedir reenvio em vez de repetir "fico aguardando".
  if (!hasMedia && documentStatus === "rejected" &&
      (etapa === "qualificacao" || etapa === "fatura_enviada" || etapa === "fatura_rejeitada") &&
      !extras.invoice_rejected_notified) {
    return "invoice_rejected_reply";
  }

  // FAQ rápida (cashback, como funciona, etc.) — só após qualificação iniciada,
  // sem mídia anexada e sem objeção de segurança ativa neste turno.
  if (!hasMedia &&
      (etapa === "qualificacao" || etapa === "fatura_enviada") &&
      extras.greeted &&
      detectFaqTopic(message)) {
    const topic = detectFaqTopic(message);
    // Vídeo agora é uma "arma" reservada: só dispara quando o cliente pede
    // mais detalhes de como funciona / instalação E ainda não recebeu o vídeo.
    // Nunca é enviado proativamente pelo bot.
    if ((topic === "como_funciona" || topic === "instalacao") && !extras.video_sent) {
      return "send_video";
    }
    return "faq_answer";
  }

  // Cliente sinalizou que vai enviar / está procurando a fatura mas não anexou.
  if (!hasMedia &&
      (isIntentSendInvoice(message) || isIntentSearchingInvoice(message)) &&
      (etapa === "qualificacao" || etapa === "fatura_enviada")) {
    return "intent_send_invoice_ack";
  }

  if (etapa === "novo") {
    // Nova abertura: NÃO perguntamos mais o nome nem mandamos vídeo.
    // Enviamos a sequência fixa de boas-vindas + pedido do estado e já
    // promovemos a etapa para "qualificacao".
    if (!extras.greeted) return "greet";
    if (!hasValue(extras.estado)) return "ask_estado";
    if (!hasValue(extras.valor_fatura)) return "ask_valor_fatura";
    return "ask_estado";
  }

  if (etapa === "qualificacao") {
    // Fluxo sem vídeo automático: estado → valor → distribuidora → simulação.
    // O vídeo só é enviado se o cliente pedir explicitamente "como funciona".
    if (!hasValue(extras.estado)) return "ask_estado";
    if (!hasValue(extras.valor_fatura)) return "ask_valor_fatura";
    if (!hasValue(extras.distribuidora)) {
      if (!hasValue(extras.distributors_presented)) return "present_distributors";
      return "ask_distribuidora";
    }
    if (!hasValue(extras.discount_lookup_done)) return "simulate_discount_concreto";
    // Documentos só são pedidos depois que o cliente confirma "quer começar".
    if (!extras.signup_confirmed) {
      if (isAffirmation(message)) {
        // Resposta afirmativa no turno em que aguardávamos confirmação:
        // libera o pedido de fatura imediatamente.
        return "request_invoice";
      }
      return "confirm_signup";
    }
    return "request_invoice";
  }

  if (etapa === "fatura_enviada") {
    if (extras.invoice_search_ack) return "waiting_invoice";
    if (INVOICE_KEYWORDS.some((k) => msg.includes(k))) return "waiting_invoice";
    return "waiting_invoice";
  }

  if (etapa === "fatura_validada") {
    // Após fatura aprovada, pedimos RG/CNH do titular (responsabilidade do
    // cliente garantir que é do titular — não comparamos mais o nome).
    if (!extras.identity_validated) {
      if (!extras.identity_requested) return "request_identity";
      return hasMedia ? "validate_identity" : "waiting_identity";
    }
    if (!extras.full_name || !extras.cpf) return "ask_full_name_cpf";
    return "idle";
  }

  return "idle";
}