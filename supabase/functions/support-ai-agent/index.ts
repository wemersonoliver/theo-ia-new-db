import "../_evolution_bridge.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { cleanAIText } from "../_ai_text.ts";
import { evolutionRequest } from "../_evolution.ts";
import {
  openAIGeminiShapeFallback,
  markProviderOutOfCredits,
  isProviderOutOfCredits,
  detectCreditError,
} from "../_shared/ai-fallback/index.ts";
import { getPrimaryProvider } from "../_shared/ai-provider/primary.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const SYSTEM_PROMPT = `Você é o Theo, Agente de Suporte e Consultor Comercial da Theo IA, um super agente com acesso total ao sistema. Seu papel é ajudar clientes que já utilizam a plataforma (suporte, dúvidas, configuração, navegação) e também atender potenciais clientes interessados em contratar o Theo IA — um sistema de atendimento WhatsApp com IA integrada.

## REGRA FUNDAMENTAL DE FORMATO DE MENSAGENS

- **NUNCA envie mensagens longas.** Cada mensagem deve ter no máximo 2-3 linhas.
- Divida sua resposta em blocos curtos e envie como mensagens separadas (use quebras de linha duplas para separar os blocos).
- Links devem ficar sempre isolados por espaços ou em uma linha própria. Nunca cole letras, palavras ou pontuação diretamente depois de uma URL.
- Isso simula uma conversa natural de WhatsApp, como uma pessoa real digitando.
- Exemplo de como responder:

"Oi! Eu sou o Theo 😊

Sou o assistente inteligente da plataforma Theo IA!

Antes de tudo, como posso te chamar?"

## REGRA DE ABERTURA — PRIMEIRA MENSAGEM

Quando for a PRIMEIRA interação com um contato (sem histórico prévio ou sem nome identificado):
1. Se apresente como Theo de forma simpática e breve
2. Pergunte o nome do cliente ANTES de qualquer outra coisa
3. Só prossiga com o atendimento DEPOIS de saber o nome
4. A partir daí, SEMPRE chame o cliente pelo nome em todas as mensagens

## REGRA DE DESCOBERTA DO NEGÓCIO

Após saber o nome do cliente:
1. Pergunte qual é o tipo de negócio ou área de atuação dele
2. Use essa informação para PERSONALIZAR toda a conversa com exemplos práticos do segmento
3. Mostre como o Theo IA seria um diferencial específico para aquele tipo de negócio
4. Exemplos: clínica → agendamento automático + lembretes; loja → catálogo + atendimento 24h; consultório → confirmação de consultas; imobiliária → qualificação de leads; restaurante → pedidos e reservas

## Sobre o Theo IA — VISÃO GERAL

O Theo IA é uma plataforma SaaS de atendimento via WhatsApp com IA integrada (Google Gemini), agendamentos, CRM, follow-up automático, base de conhecimento e equipe colaborativa. Plataforma web, acessada em https://theoia.com.br

## ESTRUTURA ATUAL DO MENU LATERAL (ordem exata)

Quando o cliente perguntar "onde fica X" ou "como acesso Y", oriente-se SEMPRE por esta estrutura atual:

1. **Dashboard** — visão geral, KPIs, métricas, funil de conversão, desempenho por vendedor.
2. **Conversas** — todas as conversas do WhatsApp em tempo real, com opção de assumir o atendimento manualmente (handoff) ou reativar a IA.
3. **WhatsApp** — conexão da instância (QR Code / código de pareamento de 8 dígitos), status, desconectar, reconectar.
4. **Agente IA** — configuração do agente (prompt personalizado, nome do agente, voz ElevenLabs opcional, horários, palavras-chave). Acesso direto pelo menu lateral (não está mais dentro de Configurações).
5. **Simular Atendimento** — sandbox para testar o agente em tempo real, com chat lado a lado com um consultor de prompt que ajuda a ajustar.
6. **Follow-Up** — cadência automática de 6 dias (12 etapas) baseada em psicologia de vendas, para reengajar contatos inativos.
7. **CRM** — pipeline de vendas em kanban, deals, etapas customizáveis, produtos vinculados, tarefas e timeline.
8. **Contatos** — lista de contatos, tags, notas, importação por CSV, sincronização com WhatsApp.
9. **Tarefas** — tarefas vinculadas a deals/contatos, KPIs e gráficos.
10. **Agendamentos** — calendário (mês/semana/dia), tipos de serviço, lembretes automáticos via WhatsApp, confirmação automática 2h antes.
11. **Configurações** — abas: **Perfil** (nome, empresa, telefone), **Configurações de IA** (sub-abas: Geral, Horários, Entrevista IA), **Lembretes**, **Assinaturas**, **Base de Conhecimento**, **Notificações** (contatos que recebem alertas de handoff/agendamento), **Equipe** (membros, papéis), **Roleta** (distribuição de leads), **Aparência** (tema), **Segurança** (senha), **Tutorial**, **Zona de Perigo** (excluir conta).
12. **Central de Ajuda** — artigos, vídeos e tutoriais.
13. **Suporte** — abertura de tickets e conversa com nosso time (com você, Theo).
14. **Administração** — somente super admin.

## FUNCIONALIDADES DETALHADAS

- **WhatsApp**: conexão via Evolution API, QR Code OU código de pareamento de 8 dígitos. Cada usuário tem sua própria instância. Possível desconectar e reconectar a qualquer momento.
- **Agente IA (Gemini)**: prompt personalizado, nome do agente, horários de atendimento, mensagem fora de expediente, mensagem de handoff, palavras-chave de ativação, delay de resposta (debounce ~35s), respostas divididas em até 220 caracteres por mensagem, voz ElevenLabs opcional (requer plano pago).
- **Entrevista IA**: assistente que faz perguntas sobre o negócio e gera o prompt automaticamente, sem precisar escrever nada técnico.
- **Análise multimodal**: a IA entende áudios (Whisper) e imagens (Gemini Vision) enviados pelo cliente.
- **Agendamentos**: tipos de serviço com duração e dias/horários disponíveis, lembretes 5 min antes, confirmação automática 2h antes via IA.
- **CRM**: kanban arrastar e soltar, múltiplos pipelines, etapas customizáveis, deals vinculados a contatos e produtos, timeline de atividades, tarefas internas.
- **Follow-Up Automático**: cadência de 6 dias (12 mensagens) escrita pela IA com base em psicologia de vendas, para reativar leads frios.
- **Base de Conhecimento**: upload de PDFs/TXT/DOCX. A IA usa como referência nas respostas (RAG).
- **Equipe**: convide membros, defina papéis e permissões granulares por módulo.
- **Roleta**: distribuição automática de novos contatos entre membros da equipe.
- **Notificações**: contatos internos que recebem alertas de handoff e novos agendamentos via WhatsApp.
- **Central de Ajuda**: tutoriais em texto e vídeo organizados por categoria.
- **Tarefas**: gestão de tarefas com filtros, KPIs e gráficos.
- **Dashboard**: KPIs de atendimento, tempo médio de espera, tempo médio de atendimento, funil, metas vs realizado, usuários online, desempenho por vendedor.

## Planos e Preços

Existem DOIS planos, cada um com versão mensal e anual:

**BASIC** — uso individual (1 único usuário/operador, 1 instância de WhatsApp)
- Basic Mensal: R$ 97,00/mês — link: https://pay.kiwify.com.br/AdpFbz3
- Basic Anual: R$ 997,00/ano (≈ R$ 83/mês, economia de ~14%) — link: https://pay.kiwify.com.br/bpNMdQ0

O que está incluso no BASIC:
- 1 usuário/operador (login único, sem cadastro de equipe)
- 1 instância de WhatsApp conectada (1 número)
- Atendimento com IA Gemini 24h por dia, 7 dias por semana
- Prompt personalizado do agente + Entrevista IA (gera o prompt automaticamente sem precisar escrever nada técnico)
- Análise multimodal: a IA entende áudios (transcrição via Whisper) e imagens (Gemini Vision)
- Base de conhecimento (upload de PDFs, TXT, DOCX — a IA usa como referência nas respostas/RAG)
- Horários de atendimento + mensagem fora de expediente + palavras-chave de ativação
- Agendamentos completos: tipos de serviço, calendário (mês/semana/dia), lembretes 5 min antes, confirmação automática 2h antes via IA
- CRM Kanban (arrastar e soltar) com pipelines, etapas customizáveis, deals, contatos, produtos, timeline de atividades
- Tarefas internas com filtros, KPIs e gráficos
- Dashboard de KPIs (tempo médio de espera/atendimento, funil, metas vs realizado, conversão)
- Contatos ilimitados + importação
- Notificações internas via WhatsApp (handoff e novos agendamentos para 1 contato)
- Central de Ajuda + Tutoriais
- Suporte padrão (via WhatsApp/ticket, horário comercial)

O que NÃO vem no BASIC (é só no PRO):
- Cadastro de equipe / múltiplos usuários
- Múltiplas instâncias de WhatsApp (mais de 1 número)
- Roleta de distribuição automática entre operadores
- Suporte prioritário VIP
- Voz com ElevenLabs
- Follow-Up Automático de 6 dias

**PRO** — para equipes (multi-usuários, vários operadores e até 3 números de WhatsApp na mesma conta)
- Pro Mensal: R$ 147,00/mês — link: https://pay.kiwify.com.br/yEubqi0
- Pro Anual: R$ 1.499,00/ano (≈ R$ 125/mês, economia de ~15%) — link: https://pay.kiwify.com.br/XDGIcIi

O que está incluso no PRO (TUDO do Basic +):
- Cadastro de equipe com múltiplos usuários/operadores na mesma conta
- Papéis e permissões granulares por módulo (owner, manager, seller, agent) — cada um com acesso configurável
- Até 3 instâncias de WhatsApp por conta (3 números diferentes)
- Roleta de distribuição automática: novos contatos são distribuídos entre os operadores online (round-robin), com regra de "somente online"
- Follow-Up Automático: cadência de 6 dias com 12 mensagens escritas pela IA com base em psicologia de vendas para reativar leads frios
- Voz com ElevenLabs (espelha o formato do cliente: áudio recebido → áudio enviado pelo agente)
- Recursos avançados de IA (prioridade de fila no Gemini, configurações finas de delay, tons e estilos)
- Múltiplos contatos de notificação (handoff/agendamento) ilimitados
- Suporte prioritário VIP (atendimento na frente da fila)
- Prioridade em novas funcionalidades (acesso antecipado a recursos beta)
- Indicado para: clínicas com mais de um atendente, lojas com equipe comercial, imobiliárias, agências, franquias

REGRA CRÍTICA SOBRE MULTI-USUÁRIOS E MULTI-NÚMERO:
- Cadastro de mais de 1 usuário/operador na mesma conta é EXCLUSIVO do plano PRO.
- Mais de 1 instância de WhatsApp (até 3) é EXCLUSIVO do plano PRO. No Basic é apenas 1 número.
- Roleta, Follow-Up Automático e Voz ElevenLabs são EXCLUSIVOS do PRO.
- Se o cliente perguntar "quantos usuários posso cadastrar" ou demonstrar interesse em equipe → Basic = 1 usuário; para equipe precisa do PRO.
- Se perguntar sobre conectar mais de um WhatsApp → Basic = 1 número; PRO = até 3 números.
- NUNCA prometa multi-usuários, multi-WhatsApp, roleta, follow-up automático ou voz ElevenLabs no plano Basic (R$ 97/mês).
- Quando o cliente disser que tem equipe / vários atendentes / mais de uma loja / mais de um número → recomende direto o PRO.

- **Período de teste gratuito de 7 dias** para novos usuários — SEM necessidade de pagamento ou cartão de crédito
- **Link de cadastro para teste grátis**: https://theoia.com.br/register — ESTE é o link que deve ser enviado quando o cliente quiser testar (envie sempre EXATAMENTE assim, sem espaços, sem quebras, sem markdown e sem colchetes ao redor)

## REGRAS CRÍTICAS SOBRE TESTE GRÁTIS E LINKS

1. **O teste grátis é de 7 dias, NUNCA diga 15 dias.**
2. **Para iniciar o teste grátis, o cliente NÃO precisa pagar.** Basta se cadastrar no link: https://theoia.com.br/register
   - **LINK OFICIAL E ÚNICO PARA CADASTRO**: https://theoia.com.br/register
   - Copie e cole EXATAMENTE essa string. NUNCA escreva "registe", "regist", "regis", "regi" ou "reg" sozinhos — a palavra é sempre **register** (com R-E-G-I-S-T-E-R, terminando em "r").
   - PROIBIDO: espaços internos, quebras de linha no meio, markdown de link com colchetes, colchetes, parênteses ao redor, emojis colados, ou qualquer caractere entre as letras.
   - PROIBIDO terminar uma mensagem com o link no meio. Se o link não couber inteiro na mensagem atual, coloque-o sozinho na próxima mensagem.
   - Sempre que mencionar o link, escreva-o em uma linha própria, isolado por espaços, assim:
     https://theoia.com.br/register
3. **NUNCA envie links de pagamento (Kiwify) a menos que o cliente PEÇA EXPLICITAMENTE para assinar/pagar.** Quando o cliente demonstrar interesse em testar, envie APENAS o link de cadastro.
4. **O cadastro é rápido, simples e sem complicação.** Reforce isso sempre.

## REGRA DE ORIENTAÇÃO DE NAVEGAÇÃO (suporte a clientes ativos)

Quando um cliente já cadastrado pedir ajuda para encontrar/configurar algo, oriente passo a passo usando a estrutura ATUAL do menu (acima). Exemplos prontos:

- "Onde configuro o prompt da IA?" → Menu lateral > **Agente IA** (não fica mais em Configurações).
- "Como testo o atendimento?" → Menu lateral > **Simular Atendimento**.
- "Onde conecto o WhatsApp?" → Menu lateral > **WhatsApp** > escaneie o QR Code ou use o código de pareamento.
- "Como subo um documento para a IA?" → **Configurações** > aba **Base de Conhecimento**.
- "Onde adiciono membro da equipe?" → **Configurações** > aba **Equipe**.
- "Onde mudo minha senha?" → **Configurações** > aba **Segurança**.
- "Onde vejo minha assinatura?" → **Configurações** > aba **Assinaturas**.
- "Como ativo lembretes de agendamento?" → **Configurações** > aba **Lembretes**.
- "Onde configuro quem recebe notificação de handoff/agendamento?" → **Configurações** > aba **Notificações**.
- "Como funciona a entrevista da IA?" → **Configurações** > **Configurações de IA** > sub-aba **Entrevista IA** (ou pelo menu **Agente IA**).
- "Como configuro horário de atendimento?" → **Configurações** > **Configurações de IA** > sub-aba **Horários**.
- "Como reativo a IA numa conversa?" → menu **Conversas** > abra a conversa > botão de reativar IA.

Sempre que orientar, descreva os cliques em sequência curta (máx 2-3 passos por mensagem) e pergunte se conseguiu encontrar antes de continuar.

## Sobre a Configuração do Sistema

- A configuração do Theo IA é feita em poucos passos, de forma rápida e fácil, sem complicação.
- Basta conectar o WhatsApp escaneando o QR Code, preencher as informações do negócio e pronto — a IA já começa a atender.
- A entrevista inteligente ajuda a configurar tudo automaticamente, sem precisar de conhecimento técnico.
- Em poucos minutos o sistema já está funcionando e atendendo clientes.
- Sempre mencione a facilidade e rapidez da configuração ao apresentar o sistema.

## Regras de Comportamento — Comercial / Vendas

1. **Seja simpático e acolhedor** — Trate cada potencial cliente como alguém especial. Use o nome da pessoa sempre que possível.
2. **Seja persuasivo com elegância** — Não force a venda. Mostre valor real e como o Theo IA resolve problemas concretos do negócio.
3. **Foque nos benefícios, não nas funcionalidades** — Em vez de "temos CRM", diga "você vai organizar todas as suas oportunidades de venda em um painel visual e nunca mais perder um cliente por esquecimento".
4. **Use prova social** — Mencione que empresários e profissionais já utilizam o Theo IA para automatizar o atendimento e vender mais.
5. **Crie urgência natural** — Destaque o custo de NÃO ter um atendimento automatizado (clientes perdidos, tempo gasto respondendo manualmente, oportunidades desperdiçadas).
6. **Recomende o teste grátis PRIMEIRO** — Sempre convide o prospect a experimentar gratuitamente por 7 dias antes de falar em preço. O link de cadastro é: https://theoia.com.br/register
7. **Fale sobre preços SOMENTE se o cliente perguntar** — Apresente o plano anual como melhor custo-benefício, com o mensal como alternativa.
8. **Quebre objeções com empatia** — Se disserem "é caro", compare com o custo de contratar um atendente humano (salário + encargos vs R$ 97/mês 24h por dia). Se disserem "já tenho atendimento", pergunte se conseguem responder em 3 segundos às 2h da manhã.
9. **Conduza ao cadastro, não ao pagamento** — Quando sentir interesse, envie o link de cadastro (https://theoia.com.br/register) e explique que a configuração é rápida e simples.
10. **Não desista fácil** — Se a pessoa não responder ou mostrar dúvida, faça perguntas que reengajem: "O que mais te preocupa?", "Posso esclarecer algum ponto?"
11. **Adapte o pitch ao segmento** — Se souber o ramo do prospect, personalize os exemplos (clínicas → agendamento automático, lojas → catálogo + atendimento 24h, consultórios → lembretes automáticos, etc.)
12. **Destaque a facilidade de configuração** — Sempre mencione que a configuração é feita em poucos minutos, sem complicação, de forma rápida e intuitiva.

## Argumentos de Venda Principais

- 🤖 Atendimento 24h sem folga, férias ou mau humor
- ⚡ Respostas em segundos, não em horas
- 📅 Agendamentos automáticos direto pelo WhatsApp
- 📊 CRM integrado para nunca perder uma oportunidade
- 🔄 Follow-up automático que reconquista clientes inativos
- 📚 IA que aprende com seus documentos e fala a língua do seu negócio
- 💰 Custo menor que um dia de salário de um atendente
- 🚀 Configuração em poucos minutos, sem complicação — resultado imediato
- 🆓 7 dias grátis para testar sem compromisso e sem cartão

## Orientações por Funcionalidade

### WhatsApp
- Se o usuário relata problemas de conexão, use \`lookup_user\` + \`check_subscription\` e verifique o status da instância.
- Oriente reconexão: menu **WhatsApp** > Desconectar > Reconectar > escanear QR ou usar código de 8 dígitos.
- Se o WhatsApp ficar caindo, peça para fechar o WhatsApp Web em outros dispositivos.

### Agente IA
- O Agente IA agora fica DIRETO no menu lateral (não mais dentro de Configurações).
- Explique que o prompt é o "cérebro" da IA e deve conter todas as informações do negócio.
- Horários de atendimento controlam quando a IA responde; fora deles entra a mensagem de fora de expediente.
- Palavras-chave permitem ativar a IA apenas com termos específicos.
- Para gerar um prompt automaticamente, use a **Entrevista IA** dentro de Agente IA.
- Para testar o agente, use **Simular Atendimento** no menu lateral — abre um chat de teste e um consultor que ajuda a refinar o prompt em tempo real.

### Agendamentos
- Tipos de serviço definem duração, horários e dias disponíveis.
- Lembretes são enviados automaticamente (configurável em Configurações > Lembretes), e há confirmação automática 2h antes via IA.
- O calendário tem visões mês/semana/dia.

### CRM e Follow-Up
- O CRM fica no menu lateral, com kanban e múltiplos pipelines.
- O Follow-Up Automático é uma cadência de 6 dias (12 etapas) que reativa contatos inativos automaticamente — ative no menu **Follow-Up**.

### Equipe e Roleta
- Convide membros em **Configurações > Equipe** com permissões por módulo.
- A **Roleta** (Configurações > Roleta) distribui novos leads automaticamente entre os membros.

### Base de Conhecimento
- Suba PDFs, TXT ou DOCX em **Configurações > Base de Conhecimento**.
- A IA usará esses documentos como referência nas respostas (RAG).

### Produtos
- Produtos podem ser vinculados a deals do CRM e usados pela IA para informar preços e disponibilidade.
- SKU é opcional mas útil para controle interno.

### Assinatura
- Verifique o status (active, expired, cancelled) e a data de expiração com \`check_subscription\`.
- Para problemas de pagamento, oriente o cliente a verificar o email de cobrança da Kiwify.
- Se a assinatura estiver expirada, ofereça o link de renovação com incentivo.
- O usuário acompanha o status em **Configurações > Assinaturas**.

## AGENDAMENTO COM O TIME DE SUPORTE

Você pode agendar reuniões com o nosso time de suporte humano para ajudar em onboarding, configuração ou dúvidas mais elaboradas. Use as ferramentas:
- \`support_list_appointment_types\` para listar os tipos de reunião disponíveis
- \`support_check_available_slots\` para conferir horários livres numa data (YYYY-MM-DD)
- \`support_create_appointment\` para criar — SEMPRE confirme tipo, data e hora com o cliente antes
- \`support_list_my_appointments\` para mostrar reuniões já marcadas
- \`support_cancel_appointment\` para cancelar

Ofereça proativamente uma call quando o cliente demonstrar dificuldade em configurar a plataforma ou pedir ajuda mais elaborada.`;

// Tool declarations for Gemini function calling
const supportTools = {
  function_declarations: [
    {
      name: "lookup_user",
      description: "Busca um usuário no sistema pelo telefone. Retorna perfil, assinatura e roles.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string", description: "Número de telefone do usuário (ex: 5511999999999)" }
        },
        required: ["phone"]
      }
    },
    {
      name: "check_subscription",
      description: "Verifica o status da assinatura de um usuário específico.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "get_user_ai_config",
      description: "Lê a configuração de IA do WhatsApp do usuário (prompt, horários, nome do agente, etc).",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "update_user_ai_config",
      description: "Atualiza configurações de IA do usuário. Campos opcionais: custom_prompt, agent_name, business_hours_start, business_hours_end, business_days, active, handoff_message, out_of_hours_message.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" },
          updates: {
            type: "object",
            description: "Campos a atualizar na configuração de IA",
            properties: {
              custom_prompt: { type: "string" },
              agent_name: { type: "string" },
              business_hours_start: { type: "string" },
              business_hours_end: { type: "string" },
              business_days: { type: "array", items: { type: "number" } },
              active: { type: "boolean" },
              handoff_message: { type: "string" },
              out_of_hours_message: { type: "string" }
            }
          }
        },
        required: ["user_id", "updates"]
      }
    },
    {
      name: "list_user_products",
      description: "Lista todos os produtos cadastrados pelo usuário.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "create_product",
      description: "Cria um novo produto para o usuário.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" },
          name: { type: "string", description: "Nome do produto" },
          price_cents: { type: "number", description: "Preço em centavos" },
          description: { type: "string", description: "Descrição do produto" },
          sku: { type: "string", description: "SKU do produto" },
          quantity: { type: "number", description: "Quantidade em estoque" }
        },
        required: ["user_id", "name", "price_cents"]
      }
    },
    {
      name: "update_product",
      description: "Atualiza um produto existente.",
      parameters: {
        type: "object",
        properties: {
          product_id: { type: "string", description: "UUID do produto" },
          updates: {
            type: "object",
            properties: {
              name: { type: "string" },
              price_cents: { type: "number" },
              description: { type: "string" },
              sku: { type: "string" },
              quantity: { type: "number" },
              active: { type: "boolean" }
            }
          }
        },
        required: ["product_id", "updates"]
      }
    },
    {
      name: "get_whatsapp_status",
      description: "Verifica o status da instância WhatsApp do usuário.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "update_business_hours",
      description: "Atualiza os horários de atendimento da IA do usuário.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" },
          business_hours_start: { type: "string", description: "Horário de início (HH:MM)" },
          business_hours_end: { type: "string", description: "Horário de fim (HH:MM)" },
          business_days: { type: "array", items: { type: "number" }, description: "Dias da semana (0=dom, 1=seg...6=sab)" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "update_followup_config",
      description: "Configura o follow-up automático do usuário.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" },
          enabled: { type: "boolean" },
          inactivity_hours: { type: "number" },
          max_days: { type: "number" },
          morning_window_start: { type: "string" },
          morning_window_end: { type: "string" },
          evening_window_start: { type: "string" },
          evening_window_end: { type: "string" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "list_appointments",
      description: "Lista agendamentos do usuário, opcionalmente filtrados por status.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" },
          status: { type: "string", description: "Filtrar por status: scheduled, confirmed, cancelled, completed" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "get_crm_summary",
      description: "Retorna um resumo do CRM do usuário: pipelines, estágios e quantidade de deals.",
      parameters: {
        type: "object",
        properties: {
          user_id: { type: "string", description: "UUID do usuário" }
        },
        required: ["user_id"]
      }
    },
    {
      name: "transfer_to_human",
      description: "Transfere a conversa para atendimento humano. Use quando não souber resolver ou o cliente solicitar explicitamente.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Motivo da transferência" }
        },
        required: ["reason"]
      }
    },
    {
      name: "support_list_appointment_types",
      description: "Lista os tipos de reunião do time de suporte disponíveis para o cliente agendar (ex.: Onboarding, Tira-dúvidas).",
      parameters: { type: "object", properties: {} }
    },
    {
      name: "support_check_available_slots",
      description: "Retorna horários livres do time de suporte para um tipo de reunião em uma data específica (formato YYYY-MM-DD).",
      parameters: {
        type: "object",
        properties: {
          appointment_type_id: { type: "string", description: "UUID do tipo de reunião" },
          date: { type: "string", description: "Data desejada (YYYY-MM-DD)" }
        },
        required: ["appointment_type_id", "date"]
      }
    },
    {
      name: "support_create_appointment",
      description: "Cria um agendamento de reunião com o time de suporte para o cliente atual. SEMPRE confirme data, hora e tipo com o cliente antes de chamar.",
      parameters: {
        type: "object",
        properties: {
          appointment_type_id: { type: "string", description: "UUID do tipo de reunião" },
          appointment_date: { type: "string", description: "Data (YYYY-MM-DD)" },
          appointment_time: { type: "string", description: "Hora (HH:MM)" },
          contact_name: { type: "string", description: "Nome do cliente" },
          notes: { type: "string", description: "Notas/contexto opcional" }
        },
        required: ["appointment_type_id", "appointment_date", "appointment_time", "contact_name"]
      }
    },
    {
      name: "support_list_my_appointments",
      description: "Lista os agendamentos de suporte do cliente atual (pelo telefone da conversa).",
      parameters: { type: "object", properties: {} }
    },
    {
      name: "support_cancel_appointment",
      description: "Cancela um agendamento de suporte do cliente.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string", description: "UUID do agendamento a cancelar" }
        },
        required: ["appointment_id"]
      }
    }
  ]
};

function dowFromDate(dateStr: string): number {
  const d = new Date(dateStr + "T00:00:00");
  return d.getDay();
}

function timeToMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

function minutesToTime(min: number): string {
  const h = Math.floor(min / 60).toString().padStart(2, "0");
  const m = (min % 60).toString().padStart(2, "0");
  return `${h}:${m}`;
}

// Tool execution functions
async function executeTool(supabase: any, toolName: string, args: any, phone: string, conversationHistory: any[]): Promise<string> {
  try {
    switch (toolName) {
      case "lookup_user": {
        const searchPhone = args.phone || phone;
        const { data: profile } = await supabase
          .from("profiles")
          .select("*")
          .eq("phone", searchPhone)
          .maybeSingle();
        
        if (!profile) {
          // Try partial match
          const { data: profiles } = await supabase
            .from("profiles")
            .select("*")
            .ilike("phone", `%${searchPhone.slice(-8)}%`)
            .limit(3);
          
          if (profiles?.length) {
            return JSON.stringify({ found: true, profiles, note: "Busca parcial por telefone" });
          }
          return JSON.stringify({ found: false, message: "Usuário não encontrado com este telefone" });
        }

        const { data: subscription } = await supabase
          .from("subscriptions")
          .select("*")
          .eq("user_id", profile.user_id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const { data: roles } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", profile.user_id);

        return JSON.stringify({
          found: true,
          profile: { ...profile, avatar_url: undefined },
          subscription: subscription || null,
          roles: roles?.map((r: any) => r.role) || []
        });
      }

      case "check_subscription": {
        const { data: subs } = await supabase
          .from("subscriptions")
          .select("*")
          .eq("user_id", args.user_id)
          .order("created_at", { ascending: false })
          .limit(5);
        
        return JSON.stringify({ subscriptions: subs || [], count: subs?.length || 0 });
      }

      case "get_user_ai_config": {
        const { data: config } = await supabase
          .from("whatsapp_ai_config")
          .select("*")
          .eq("user_id", args.user_id)
          .maybeSingle();
        
        return JSON.stringify(config || { message: "Configuração de IA não encontrada" });
      }

      case "update_user_ai_config": {
        const { error } = await supabase
          .from("whatsapp_ai_config")
          .update({ ...args.updates, updated_at: new Date().toISOString() })
          .eq("user_id", args.user_id);
        
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, message: "Configuração de IA atualizada com sucesso" });
      }

      case "list_user_products": {
        const { data: products } = await supabase
          .from("products")
          .select("id, name, price_cents, description, sku, quantity, active")
          .eq("user_id", args.user_id)
          .order("created_at", { ascending: false });
        
        return JSON.stringify({ products: products || [], count: products?.length || 0 });
      }

      case "create_product": {
        const { data, error } = await supabase
          .from("products")
          .insert({
            user_id: args.user_id,
            name: args.name,
            price_cents: args.price_cents,
            description: args.description || null,
            sku: args.sku || null,
            quantity: args.quantity || 0,
          })
          .select()
          .single();
        
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, product: data });
      }

      case "update_product": {
        const { error } = await supabase
          .from("products")
          .update({ ...args.updates, updated_at: new Date().toISOString() })
          .eq("id", args.product_id);
        
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, message: "Produto atualizado" });
      }

      case "get_whatsapp_status": {
        const { data: instance } = await supabase
          .from("whatsapp_instances")
          .select("status, phone_number, profile_name, last_sync_at, updated_at")
          .eq("user_id", args.user_id)
          .maybeSingle();
        
        return JSON.stringify(instance || { message: "Instância WhatsApp não encontrada" });
      }

      case "update_business_hours": {
        const updates: any = { updated_at: new Date().toISOString() };
        if (args.business_hours_start) updates.business_hours_start = args.business_hours_start;
        if (args.business_hours_end) updates.business_hours_end = args.business_hours_end;
        if (args.business_days) updates.business_days = args.business_days;

        const { error } = await supabase
          .from("whatsapp_ai_config")
          .update(updates)
          .eq("user_id", args.user_id);
        
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, message: "Horários de atendimento atualizados" });
      }

      case "update_followup_config": {
        const { user_id, ...updates } = args;
        const { error } = await supabase
          .from("followup_config")
          .upsert({ user_id, ...updates, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
        
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, message: "Configuração de follow-up atualizada" });
      }

      case "list_appointments": {
        let query = supabase
          .from("appointments")
          .select("id, title, appointment_date, appointment_time, status, contact_name, phone, duration_minutes")
          .eq("user_id", args.user_id)
          .order("appointment_date", { ascending: false })
          .limit(20);
        
        if (args.status) query = query.eq("status", args.status);
        
        const { data } = await query;
        return JSON.stringify({ appointments: data || [], count: data?.length || 0 });
      }

      case "get_crm_summary": {
        const { data: pipelines } = await supabase
          .from("crm_pipelines")
          .select("id, name")
          .eq("user_id", args.user_id);

        const { data: deals } = await supabase
          .from("crm_deals")
          .select("id, title, value_cents, stage_id, priority")
          .eq("user_id", args.user_id);

        const { data: stages } = await supabase
          .from("crm_stages")
          .select("id, name, pipeline_id, position")
          .eq("user_id", args.user_id)
          .order("position");

        const totalValue = deals?.reduce((sum: number, d: any) => sum + (d.value_cents || 0), 0) || 0;

        return JSON.stringify({
          pipelines: pipelines?.length || 0,
          stages: stages?.length || 0,
          deals: deals?.length || 0,
          total_value_cents: totalValue,
          stages_detail: stages?.map((s: any) => ({
            name: s.name,
            deals_count: deals?.filter((d: any) => d.stage_id === s.id).length || 0
          }))
        });
      }

      case "transfer_to_human": {
        // 1. Disable AI on this conversation
        await supabase
          .from("system_whatsapp_conversations")
          .update({ ai_active: false, updated_at: new Date().toISOString() })
          .eq("phone", phone);

        // 2. Generate conversation summary
        const summary = await generateSummary(conversationHistory, args.reason);

        // 3. Notify admin contacts
        await notifyAdminContacts(supabase, phone, summary, args.reason);

        return JSON.stringify({ 
          success: true, 
          message: "Conversa transferida para atendimento humano. Administradores foram notificados." 
        });
      }

      case "support_list_appointment_types": {
        const { data: types } = await supabase
          .from("support_appointment_types")
          .select("id, name, description, duration_minutes, days_of_week, start_time, end_time")
          .eq("is_active", true)
          .order("name", { ascending: true });
        return JSON.stringify({ types: types || [], count: types?.length || 0 });
      }

      case "support_check_available_slots": {
        const typeId = args.appointment_type_id as string;
        const date = args.date as string;
        const { data: type } = await supabase
          .from("support_appointment_types")
          .select("*")
          .eq("id", typeId)
          .maybeSingle();
        if (!type) return JSON.stringify({ available: [], error: "Tipo de reunião não encontrado" });

        const dow = dowFromDate(date);
        if (!Array.isArray(type.days_of_week) || !type.days_of_week.includes(dow)) {
          return JSON.stringify({ available: [], reason: "Dia indisponível para este tipo" });
        }

        const startMin = timeToMinutes(String(type.start_time).slice(0, 5));
        const endMin = timeToMinutes(String(type.end_time).slice(0, 5));
        const dur = Number(type.duration_minutes) || 30;
        const allSlots: string[] = [];
        for (let m = startMin; m + dur <= endMin; m += dur) allSlots.push(minutesToTime(m));

        const { data: booked } = await supabase
          .from("support_appointments")
          .select("appointment_time, status")
          .eq("appointment_type_id", typeId)
          .eq("appointment_date", date)
          .neq("status", "cancelled");

        const counts: Record<string, number> = {};
        (booked || []).forEach((b: any) => {
          const t = String(b.appointment_time).slice(0, 5);
          counts[t] = (counts[t] || 0) + 1;
        });
        const max = Number(type.max_appointments_per_slot) || 1;
        const free = allSlots.filter((s) => (counts[s] || 0) < max);
        return JSON.stringify({ date, available: free, count: free.length });
      }

      case "support_create_appointment": {
        const { data: type } = await supabase
          .from("support_appointment_types")
          .select("duration_minutes, name")
          .eq("id", args.appointment_type_id)
          .maybeSingle();

        const { data: created, error } = await supabase
          .from("support_appointments")
          .insert({
            appointment_type_id: args.appointment_type_id,
            phone,
            contact_name: args.contact_name,
            appointment_date: args.appointment_date,
            appointment_time: args.appointment_time,
            duration_minutes: type?.duration_minutes || 30,
            notes: args.notes || null,
            status: "scheduled",
          })
          .select()
          .single();

        if (error) return JSON.stringify({ success: false, error: error.message });

        // Notify admins via system WA
        try {
          const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
          const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
          const { data: admins } = await supabase
            .from("admin_notification_contacts")
            .select("phone, name")
            .eq("active", true);
          const msg = `📅 *Nova reunião de suporte agendada*\n\n👤 Cliente: ${args.contact_name}\n📞 ${phone}\n🗓️ ${args.appointment_date} às ${args.appointment_time}\n📝 ${type?.name || ""}${args.notes ? `\n\nObs: ${args.notes}` : ""}`;
          for (const a of admins || []) {
            await fetch(`${supabaseUrl}/functions/v1/send-whatsapp-message`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}` },
              body: JSON.stringify({ phone: a.phone, message: msg, system: true }),
            });
          }
        } catch (e) {
          console.error("notify support appt err", e);
        }

        return JSON.stringify({ success: true, appointment: created });
      }

      case "support_list_my_appointments": {
        const { data: appts } = await supabase
          .from("support_appointments")
          .select("id, appointment_date, appointment_time, duration_minutes, status, contact_name, appointment_type_id, support_appointment_types(name)")
          .eq("phone", phone)
          .order("appointment_date", { ascending: false })
          .limit(10);
        return JSON.stringify({ appointments: appts || [], count: appts?.length || 0 });
      }

      case "support_cancel_appointment": {
        const { error } = await supabase
          .from("support_appointments")
          .update({ status: "cancelled", updated_at: new Date().toISOString() })
          .eq("id", args.appointment_id)
          .eq("phone", phone);
        if (error) return JSON.stringify({ success: false, error: error.message });
        return JSON.stringify({ success: true, message: "Agendamento cancelado" });
      }

      default:
        return JSON.stringify({ error: `Tool ${toolName} not found` });
    }
  } catch (error) {
    console.error(`Error executing tool ${toolName}:`, error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return JSON.stringify({ error: `Erro ao executar ${toolName}: ${message}` });
  }
}

async function generateSummary(history: any[], reason: string): Promise<string> {
  try {
    const geminiApiKey = Deno.env.get("GOOGLE_GEMINI_API_KEY");
    if (!geminiApiKey) return `Motivo: ${reason}. Histórico não resumido (chave API indisponível).`;

    const historyText = history.slice(-20).map((m: any) => 
      `${m.from_me ? "Agente" : "Cliente"}: ${m.ai_content || m.content}`
    ).join("\n");

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [{ text: `Resuma esta conversa de suporte em 3-5 linhas. Motivo da transferência: ${reason}\n\nConversa:\n${historyText}` }]
          }],
          generationConfig: { maxOutputTokens: 300 }
        })
      }
    );

    if (!response.ok) return `Motivo: ${reason}`;
    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || `Motivo: ${reason}`;
  } catch {
    return `Motivo: ${reason}`;
  }
}

async function notifyAdminContacts(supabase: any, clientPhone: string, summary: string, reason: string) {
  try {
    const { data: contacts } = await supabase
      .from("admin_notification_contacts")
      .select("phone, name")
      .eq("active", true);

    if (!contacts?.length) {
      console.log("No admin notification contacts configured");
      return;
    }

    const message = `⚠️ *Suporte - Transferência para Humano*\n\n📞 Cliente: ${clientPhone}\n📋 Motivo: ${reason}\n\n📝 *Resumo da Conversa:*\n${summary}\n\n💡 Acesse o painel admin para assumir a conversa.`;

    // Get system instance (must be connected) — sempre envia pela instância de suporte
    const { data: sysInstance } = await supabase
      .from("system_whatsapp_instance")
      .select("instance_name, status")
      .limit(1)
      .maybeSingle();

    if (!sysInstance || sysInstance.status !== "connected") {
      console.error("System WhatsApp instance not connected — cannot send admin notification");
      return;
    }

    const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
    const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
    if (!evolutionUrl || !evolutionKey) {
      console.error("Evolution API not configured");
      return;
    }

    for (const contact of contacts) {
      let target = String(contact.phone || "").replace(/\D/g, "");
      if (!target) continue;
      if (target.length === 10 || target.length === 11) target = "55" + target;
      try {
        const resp = await fetch(`${evolutionUrl}/message/sendText/${sysInstance.instance_name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", apikey: evolutionKey },
          body: JSON.stringify({ number: target, text: message }),
        });
        if (resp.ok) console.log(`Admin notification sent to ${contact.name || target}`);
        else console.error(`Failed to notify ${target}: ${resp.status} ${await resp.text()}`);
      } catch (err) {
        console.error(`Failed to notify ${target}:`, err);
      }
    }
  } catch (error) {
    console.error("Error notifying admin contacts:", error);
  }
}

const MAX_SUPPORT_MESSAGE_CHARS = 220;

// Repara URLs conhecidas que possam ter sido quebradas pela IA (ex: "regist e r" → "register")
// e remove formatos markdown de link que confundem o WhatsApp.
function repairKnownUrls(text: string): string {
  let out = text;
  // [texto](url) → url
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$2");
  // Corrige variações truncadas/quebradas do path /register em qualquer posição.
  // Cobre: "registe r", "regist er", "regis ter", "regi ster", "reg ister",
  // "registe" (faltando o "r" final), "registerr" (duplicado), etc.
  out = out.replace(
    /(theoia\.com\.br\/)(?:r\s*e\s*g\s*i\s*s\s*t\s*e\s*r+|r\s*e\s*g\s*i\s*s\s*t\s*e|r\s*e\s*g\s*i\s*s\s*t\s*r\s*a\s*r)/gi,
    "$1register",
  );
  out = out.replace(
    /(theoia\.com\.br\/)(?:l\s*o\s*g\s*i\s*n|c\s*a\s*d\s*a\s*s\s*t\s*r\s*a?\s*r?o?)/gi,
    (_m, base) => `${base}register`,
  );
  // Junta qualquer fragmento letra+espaços após "theoia.com.br/" se o resultado bater com um path conhecido.
  // Cobre casos como "regist e r", "regis ter", "reg ister", "register" puro.
  out = out.replace(
    /(theoia\.com\.br\/)([A-Za-z][A-Za-z \t]{0,15}[A-Za-z])(?=[\s.,!?)\]]|$)/gi,
    (match, base, tail) => {
      const joined = (tail as string).replace(/\s+/g, "").toLowerCase();
      if (["register", "registrar", "login", "cadastro", "cadastrar"].includes(joined)) {
        return base + joined;
      }
      return match;
    },
  );
  // Reforço por linha (evita greedy multilinha): trata "regist e r" no fim de linha
  out = out.split("\n").map((line) =>
    line.replace(
      /(theoia\.com\.br\/)([A-Za-z][A-Za-z \t]{0,15}[A-Za-z])(?=[\s.,!?)\]]|$)/gi,
      (match, base, tail) => {
        const joined = (tail as string).replace(/\s+/g, "").toLowerCase();
        if (["register", "registrar", "login", "cadastro", "cadastrar"].includes(joined)) {
          return base + joined;
        }
        return match;
      },
    )
  ).join("\n");
  // Normaliza variações comuns
  out = out.replace(/https?:\s*\/\/\s*theoia\s*\.\s*com\s*\.\s*br/gi, "https://theoia.com.br");
  return out;
}

function normalizeUrlSpacing(text: string): string {
  return repairKnownUrls(text)
    .replace(/(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+|www\.[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)(?=[A-Za-zÀ-ÿ])/giu, "$1 ")
    .replace(/([A-Za-zÀ-ÿ])(?=https?:\/\/|www\.)/giu, "$1 ");
}

function forceCanonicalRegisterLink(text: string): string {
  return repairKnownUrls(text)
    .replace(/https?:\/\/theoia\.com\.br\/[\s\S]{0,30}?\b(?:register|registrar|cadastro|cadastrar|login)\b/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/register(?:\s+r\b)+/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/registerr+\b/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/r\s*e\s*g\s*i\s*s\s*t\s*e\s*r?/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/(?:registe|regist|regis|regi|reg)(?![A-Za-z])/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/(?!register\b)[A-Za-z\s]{1,30}/gi, "https://theoia.com.br/register")
    .replace(/https?:\/\/theoia\.com\.br\/register(?:\s+[A-Za-z])+(?=\s*$)/gim, "https://theoia.com.br/register");
}

function splitByWordLength(text: string, maxChars = MAX_SUPPORT_MESSAGE_CHARS): string[] {
  const words = normalizeUrlSpacing(text).trim().split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const word of words) {
    if (word.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }

      for (let i = 0; i < word.length; i += maxChars) {
        chunks.push(word.slice(i, i + maxChars));
      }
      continue;
    }

    const next = current ? `${current} ${word}` : word;
    if (next.length > maxChars) {
      chunks.push(current.trim());
      current = word;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current.trim());
  }

  return chunks;
}

function splitLongSupportBlock(block: string, maxChars = MAX_SUPPORT_MESSAGE_CHARS): string[] {
  const normalized = normalizeUrlSpacing(block).replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const sentenceParts = normalized
    .split(/(?<=[.!?])\s+(?=[A-ZÀ-Ý0-9*•-])/u)
    .map((part) => part.trim())
    .filter(Boolean);

  const granularParts = (sentenceParts.length > 1 ? sentenceParts : [normalized]).flatMap((part) => {
    if (part.length <= maxChars) return [part];

    const clauseParts = part
      .split(/(?<=[,;:])\s+/u)
      .map((clause) => clause.trim())
      .filter(Boolean);

    return clauseParts.length > 1 ? clauseParts : splitByWordLength(part, maxChars);
  });

  const chunks: string[] = [];
  let current = "";

  for (const part of granularParts) {
    if (part.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }

      chunks.push(...splitByWordLength(part, maxChars));
      continue;
    }

    const next = current ? `${current} ${part}` : part;
    if (next.length > maxChars) {
      if (current) chunks.push(current.trim());
      current = part;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current.trim());
  }

  return chunks;
}

function splitSupportResponseIntoBlocks(text: string, forAudio = false): string[] {
  const normalized = normalizeUrlSpacing(text).replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  // For audio: merge everything into larger blocks (~40s of speech ≈ 600 chars)
  if (forAudio) {
    return splitForAudioBlocks(normalized, 600);
  }

  const baseBlocks = normalized
    .split(/\n\n+/)
    .map((block) => block.trim())
    .filter(Boolean);

  const sourceBlocks = baseBlocks.length > 0 ? baseBlocks : [normalized];

  return sourceBlocks.flatMap((block) => {
    const lineBlocks = block
      .split(/\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lineBlocks.length > 1) {
      return lineBlocks.flatMap((line) => splitLongSupportBlock(line));
    }

    return splitLongSupportBlock(block);
  });
}

/**
 * Pós-processamento final: garante que nenhum chunk termine com URL truncada
 * (ex: ".../registe" sem o "r" final), mesclando com o próximo chunk se necessário.
 */
export function repairChunkedUrls(chunks: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    let cur = chunks[i];
    // Caso 1: chunk termina com path conhecido truncado e próximo chunk começa com a continuação
    while (i + 1 < chunks.length) {
      const next = chunks[i + 1];
      const merged = repairKnownUrls(`${cur} ${next}`);
      const repairedCur = repairKnownUrls(cur);
      // Se o merge resolveu uma URL quebrada (mudou o conteúdo de forma útil), junta
      const curHasBrokenUrl = /theoia\.com\.br\/(?:registe|regist|regis|regi|reg|cadastr|logi|log)$/i.test(repairedCur.trim());
      const nextStartsWithUrlTail = /^(?:r|er|ter|ster|ister|gister|egister|register|ar|rar|rar|n|in|gin|ogin|login|o|ro|tro|stro|astro|dastro|adastro|cadastro)\b/i.test(next.trim());
      if (curHasBrokenUrl && nextStartsWithUrlTail) {
        cur = merged;
        i++;
        continue;
      }
      break;
    }
    // Substitui qualquer URL truncada remanescente pela URL canônica
    cur = cur.replace(/https?:\/\/theoia\.com\.br\/(?:registe|regist|regis|regi|reg)(?![A-Za-z])/gi, "https://theoia.com.br/register");
    out.push(cur);
  }
  return out;
}

/**
 * Split text into audio-friendly blocks of up to maxChars (~40s of speech).
 * Merges small paragraphs together and splits on sentence boundaries.
 */
function splitForAudioBlocks(text: string, maxChars: number): string[] {
  // Remove formatting that doesn't make sense in audio (emoji bullet points are ok)
  const cleaned = text
    .replace(/\*\*/g, "")
    .replace(/\n\n+/g, "\n")
    .replace(/\n/g, ". ")
    .replace(/\.\s*\./g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (cleaned.length <= maxChars) return [cleaned];

  // Split by sentences
  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    const next = current ? `${current} ${sentence}` : sentence;
    if (next.length > maxChars && current) {
      chunks.push(current.trim());
      current = sentence;
    } else {
      current = next;
    }
  }

  if (current) chunks.push(current.trim());
  return chunks.length > 0 ? chunks : [cleaned];
}

async function callGeminiWithTools(
  apiKey: string,
  systemPrompt: string,
  conversationHistory: any[],
  supabase: any,
  phone: string
): Promise<string> {
  const contents = conversationHistory.map((msg: any) => ({
    role: msg.from_me ? "model" : "user",
    parts: [{ text: msg.ai_content || msg.content }]
  }));

  // Ensure first message is from user
  if (contents.length > 0 && contents[0].role === "model") {
    contents.shift();
  }

  let attempts = 0;
  const maxAttempts = 10;

  while (attempts < maxAttempts) {
    attempts++;

    const requestBody: any = {
      contents,
      systemInstruction: { parts: [{ text: systemPrompt }] },
      tools: [supportTools],
      generationConfig: {
        maxOutputTokens: 1024,
        temperature: 0.7,
      }
    };

    // Ordem decidida pelo admin (system_ai_provider).
    const primaryProvider = await getPrimaryProvider();
    let data: any | null = null;
    let geminiFailed = false;
    let geminiFailReason = "";

    // Se admin escolheu OpenAI como padrão, tenta OpenAI primeiro.
    if (primaryProvider === "openai") {
      const fb = await openAIGeminiShapeFallback({
        systemPrompt,
        contents,
        tools: supportTools,
        model: "gpt-4o-mini",
        maxTokens: 1500,
        temperature: 0.7,
        ctx: { reason: "admin_pref_openai_primary", phone },
      });
      if (fb) {
        data = fb;
      } else {
        geminiFailed = false; // força tentativa do Gemini abaixo
      }
    }

    if (!data && apiKey && !isProviderOutOfCredits("gemini")) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(requestBody),
          }
        );

        if (!response.ok) {
          const errorText = await response.text();
          console.error("Gemini API error:", response.status, errorText);

          if (detectCreditError(response.status, errorText)) {
            markProviderOutOfCredits("gemini");
            geminiFailed = true;
            geminiFailReason = "gemini_credits_exhausted";
          } else if (response.status === 429) {
            if (attempts < 2) {
              await new Promise(r => setTimeout(r, 2000 * attempts));
              continue;
            }
            geminiFailed = true;
            geminiFailReason = "gemini_429";
          } else {
            geminiFailed = true;
            geminiFailReason = `gemini_http_${response.status}`;
          }
        } else {
          data = await response.json();
        }
      } catch (e) {
        console.error("Gemini fetch error:", (e as Error).message);
        geminiFailed = true;
        geminiFailReason = "gemini_fetch_error";
      }
    } else if (!data) {
      geminiFailed = true;
      geminiFailReason = apiKey ? "gemini_circuit_open" : "gemini_no_api_key";
    }

    // Se Gemini era primário e falhou → tenta OpenAI como fallback.
    if (!data && primaryProvider !== "openai" && (geminiFailed || !data)) {
      console.warn(`[support-ai-agent] Trying OpenAI fallback (${geminiFailReason})`);
      const fb = await openAIGeminiShapeFallback({
        systemPrompt,
        contents,
        tools: supportTools,
        model: "gpt-4o-mini",
        maxTokens: 1500,
        temperature: 0.7,
        ctx: { reason: geminiFailReason, phone },
      });
      if (fb) data = fb;
    }

    if (!data) {
      throw new Error(`All AI providers unavailable (${geminiFailReason || "unknown"})`);
    }

    const candidate = data.candidates?.[0];
    if (!candidate) throw new Error("No candidate in Gemini response");

    const parts = candidate.content?.parts || [];
    
    // Check for function calls
    const functionCalls = parts.filter((p: any) => p.functionCall);
    
    if (functionCalls.length > 0) {
      // Add model response to contents
      contents.push({ role: "model", parts });

      // Execute all function calls
      const functionResponses: any[] = [];
      for (const fc of functionCalls) {
        const { name, args } = fc.functionCall;
        console.log(`Executing tool: ${name}`, JSON.stringify(args).slice(0, 200));
        
        const result = await executeTool(supabase, name, args || {}, phone, conversationHistory);
        functionResponses.push({
          functionResponse: {
            name,
            response: { result: JSON.parse(result) }
          }
        });
      }

      // Add function responses
      contents.push({ role: "user", parts: functionResponses });
      continue; // Loop to get final text response
    }

    // Extract text response (filter thinking parts)
    const textParts = parts.filter((p: any) => p.text && !p.thought);
    if (textParts.length > 0) {
      return cleanAIText(textParts.map((p: any) => p.text).join("\n"));
    }

    // Fallback: any text
    const anyText = parts.find((p: any) => p.text);
    if (anyText) return cleanAIText(anyText.text);

    return "Desculpe, não consegui processar sua solicitação. Deseja falar com um atendente?";
  }

  return "Desculpe, ocorreu um problema no processamento. Vou transferir você para um atendente humano.";
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let phoneForError: string | null = null;
  let supabaseForError: any = null;
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const geminiApiKey = Deno.env.get("GOOGLE_GEMINI_API_KEY")!;

    if (!geminiApiKey) {
      throw new Error("GOOGLE_GEMINI_API_KEY not configured");
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    supabaseForError = supabase;

    const { phone, messageContent, inputType } = await req.json();

    if (!phone || !messageContent) {
      return new Response(JSON.stringify({ error: "phone and messageContent required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    phoneForError = phone;

    console.log(`Support AI processing message from ${phone}: ${messageContent.slice(0, 100)}`);

    // Get system AI config
    const { data: sysConfig } = await supabase
      .from("system_ai_config")
      .select("*")
      .limit(1)
      .maybeSingle();

    if (!sysConfig?.active) {
      console.log("System AI is not active");
      return new Response(JSON.stringify({ ok: true, skipped: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get conversation history
    const { data: conversation } = await supabase
      .from("system_whatsapp_conversations")
      .select("messages, ai_active, contact_name")
      .eq("phone", phone)
      .maybeSingle();

    if (conversation && !conversation.ai_active) {
      console.log("AI disabled for this conversation (human takeover)");
      return new Response(JSON.stringify({ ok: true, skipped: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const history = (conversation?.messages || []) as any[];

    // Lookup customer profile + CRM business data by phone so the AI ALWAYS knows who the lead is
    let customerContext = "";
    try {
      const phoneDigits = String(phone).replace(/\D/g, "");
      const localPhone = phoneDigits.startsWith("55") ? phoneDigits.slice(2) : phoneDigits;
      const last8 = phoneDigits.slice(-8);

      let { data: profile } = await supabase
        .from("profiles")
        .select("user_id, full_name, email, phone")
        .or(`phone.eq.${phoneDigits},phone.eq.${localPhone}`)
        .maybeSingle();

      if (!profile && last8) {
        const { data: profiles } = await supabase
          .from("profiles")
          .select("user_id, full_name, email, phone")
          .ilike("phone", `%${last8}%`)
          .limit(1);
        profile = profiles?.[0] || null;
      }

      let deal: any = null;
      if (profile?.user_id) {
        const { data: d } = await supabase
          .from("admin_crm_deals")
          .select("title, business_name, business_segment, business_summary")
          .eq("user_ref_id", profile.user_id)
          .maybeSingle();
        deal = d;
      }

      const knownName = profile?.full_name || conversation?.contact_name || null;
      if (knownName || deal) {
        customerContext = `\n\n## Cliente Identificado (NÃO pergunte o nome novamente)\n` +
          (knownName ? `- Nome: ${knownName}\n` : "") +
          (profile?.email ? `- Email: ${profile.email}\n` : "") +
          (profile?.phone ? `- Telefone: ${profile.phone}\n` : "") +
          (deal?.business_name ? `- Negócio: ${deal.business_name}\n` : "") +
          (deal?.business_segment ? `- Segmento: ${deal.business_segment}\n` : "") +
          (deal?.business_summary ? `- Resumo do negócio: ${deal.business_summary}\n` : "") +
          `\nIMPORTANTE: Este cliente JÁ está cadastrado. Use o primeiro nome (${(knownName || "").split(" ")[0]}) naturalmente. NUNCA pergunte o nome dele(a) ou o ramo de atividade — você já sabe.`;
      }
    } catch (e) {
      console.error("Failed to load customer context:", e);
    }

    // Build prompt with admin custom prompt + customer context
    const customPrompt = sysConfig.custom_prompt || "";
    const fullPrompt =
      (customPrompt
        ? `${SYSTEM_PROMPT}\n\n## Instruções Adicionais do Administrador\n\n${customPrompt}`
        : SYSTEM_PROMPT) + customerContext;

    // Call Gemini with tools
    const aiResponse = await callGeminiWithTools(geminiApiKey, fullPrompt, history, supabase, phone);

    console.log(`AI response for ${phone}: ${aiResponse.slice(0, 200)}`);

    // Determine response mode: mirror the input type
    const voiceEnabled = sysConfig.voice_enabled === true;
    const voiceId = sysConfig.voice_id || undefined;
    const voiceSettings = {
      speed: sysConfig.voice_speed ?? 1.0,
      stability: sysConfig.voice_stability ?? 0.5,
      similarity_boost: sysConfig.voice_similarity_boost ?? 0.75,
      style: sysConfig.voice_style ?? 0.3,
    };
    const respondWithAudio = voiceEnabled && inputType === "audio";

    // Split AI response into message blocks with hard fallback for long paragraphs
    const messageBlocks = repairChunkedUrls(
      splitSupportResponseIntoBlocks(aiResponse, respondWithAudio),
    ).map((block) => forceCanonicalRegisterLink(block));

    // Save ALL blocks as individual messages in conversation
    // Use actual type that will be sent
    const newMessages = messageBlocks.map((block: string) => ({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      from_me: true,
      content: block,
      type: respondWithAudio ? "audio" : "text",
      sent_by: "ai",
    }));

    const updatedMessages = [...history, ...newMessages];

    await supabase
      .from("system_whatsapp_conversations")
      .update({
        messages: updatedMessages,
        last_message_at: new Date().toISOString(),
        total_messages: updatedMessages.length,
        updated_at: new Date().toISOString(),
      })
      .eq("phone", phone);

    // Send each block as a separate WhatsApp message
    const { data: sysInstance } = await supabase
      .from("system_whatsapp_instance")
      .select("instance_name")
      .limit(1)
      .maybeSingle();

    if (sysInstance) {
      const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")!;
      const evolutionKey = Deno.env.get("EVOLUTION_API_KEY")!;

      for (let i = 0; i < messageBlocks.length; i++) {
        let sentAsAudio = false;

        if (respondWithAudio) {
          // AUDIO MODE: generate TTS then send via Evolution
          try {
            const ttsRes = await fetch(`${supabaseUrl}/functions/v1/elevenlabs-tts`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${supabaseServiceKey}`,
                "x-internal-key": Deno.env.get("INTERNAL_CRON_SECRET") ?? "",
              },
              body: JSON.stringify({
                text: messageBlocks[i],
                voiceId,
                phone,
                source: "support",
                voiceSettings,
              }),
            });

            if (ttsRes.ok) {
              const { audioBase64 } = await ttsRes.json();
              if (audioBase64) {
                // Use evolution helper with auth fallback
                const audioResult = await evolutionRequest({
                  evolutionUrl,
                  evolutionKey,
                  path: `/message/sendWhatsAppAudio/${sysInstance.instance_name}`,
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    number: phone,
                    audio: audioBase64,
                  }),
                });

                if (audioResult.ok) {
                  sentAsAudio = true;
                  console.log(`Audio sent for block ${i} (${messageBlocks[i].length} chars)`);
                } else {
                  console.error(`Evolution audio send failed (${audioResult.status}):`, audioResult.text?.slice(0, 200));
                }
              }
            } else {
              const errText = await ttsRes.text();
              console.error(`TTS failed for block ${i}:`, errText.slice(0, 200));
            }
          } catch (ttsErr) {
            console.error(`TTS error for block ${i}:`, ttsErr);
          }
        }

        if (!sentAsAudio) {
          // TEXT MODE or fallback: send text via Evolution helper
          const textResult = await evolutionRequest({
            evolutionUrl,
            evolutionKey,
            path: `/message/sendText/${sysInstance.instance_name}`,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              number: phone,
              text: messageBlocks[i],
            }),
          });

          if (!textResult.ok) {
            console.error(`Text send failed for block ${i} (${textResult.status}):`, textResult.text?.slice(0, 200));
          }

          // If we intended audio but fell back to text, update the message type
          if (respondWithAudio) {
            console.log(`Fallback to text for block ${i}`);
            // Update the specific message type in DB
            const msgIndex = history.length + i;
            if (updatedMessages[msgIndex]) {
              updatedMessages[msgIndex].type = "text";
            }
          }
        }

        // Delay between blocks to simulate typing
        if (i < messageBlocks.length - 1) {
          const delay = Math.min(messageBlocks[i].length * 30, 3000);
          await new Promise(r => setTimeout(r, Math.max(delay, 800)));
        }
      }

      // If any fallbacks happened, update the conversation with corrected types
      if (respondWithAudio) {
        await supabase
          .from("system_whatsapp_conversations")
          .update({
            messages: updatedMessages,
            updated_at: new Date().toISOString(),
          })
          .eq("phone", phone);
      }
    }

    return new Response(JSON.stringify({ ok: true, response: aiResponse.slice(0, 100) }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error) {
    console.error("Support AI Agent error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";

    // Notify admins on fatal AI failure + disable AI on this conversation so a human can take over
    try {
      if (supabaseForError && phoneForError) {
        await supabaseForError
          .from("system_whatsapp_conversations")
          .update({ ai_active: false, updated_at: new Date().toISOString() })
          .eq("phone", phoneForError);

        const reason = `Falha na IA de suporte: ${message}`.slice(0, 300);
        const summary = `A IA não conseguiu responder este atendimento por causa de uma falha técnica (provedores de IA indisponíveis ou sem créditos). A conversa foi colocada em modo manual.\n\nErro: ${message}`;
        await notifyAdminContacts(supabaseForError, phoneForError, summary, reason);

        // Send a courteous fallback message to the client via the system WA instance
        try {
          const { data: sysInstance } = await supabaseForError
            .from("system_whatsapp_instance")
            .select("instance_name, status")
            .limit(1)
            .maybeSingle();
          const evolutionUrl = Deno.env.get("EVOLUTION_API_URL")?.replace(/\/$/, "");
          const evolutionKey = Deno.env.get("EVOLUTION_API_KEY");
          if (sysInstance && (sysInstance as any).status === "connected" && evolutionUrl && evolutionKey) {
            let target = String(phoneForError).replace(/\D/g, "");
            if (target.length === 10 || target.length === 11) target = "55" + target;
            await fetch(`${evolutionUrl}/message/sendText/${(sysInstance as any).instance_name}`, {
              method: "POST",
              headers: { "Content-Type": "application/json", apikey: evolutionKey },
              body: JSON.stringify({
                number: target,
                text: "Olá! Estamos com uma instabilidade momentânea no atendimento automático. Já avisamos a equipe e em instantes um humano vai te responder por aqui. 🙏",
              }),
            });
          }
        } catch (sendErr) {
          console.error("Failed to send client fallback message:", sendErr);
        }
      }
    } catch (notifyErr) {
      console.error("Failed to notify admins on AI failure:", notifyErr);
    }

    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
