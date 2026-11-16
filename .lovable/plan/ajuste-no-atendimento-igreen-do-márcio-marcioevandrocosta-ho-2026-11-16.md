# Ajuste no atendimento iGreen do Márcio (marcioevandrocosta@hotmail.com)

## O que vi na conversa com 5551992263859
- Esse atendimento usa o fluxo automático da iGreen, não só o texto do prompt.
- O fluxo só envia o link quando o cliente aceita depois de dizer que tem medo de golpe. Se o cliente pedir o link direto, o pedido é ignorado.
- O link da Conexão Green do Márcio está vazio, então o sistema usaria um link genérico, não o dele.
- Quando o cliente perguntou "Porque eu pago mais barato com vocês?", a IA entendeu errado e se despediu com "Fico à disposição".
- O prompt atual tem um link antigo: `https://green.igreenenergy.com.br/?id=57328`.

## O que vou mudar
1. **Link da Conexão Green do Márcio:** salvar `https://green.igreenenergy.com.br/autoconexao/?id=57328&desc=max` como o link de cadastro dele.
2. **Prompt do Márcio:** trocar o link antigo pelo novo e incluir a regra: se o cliente quiser se cadastrar pelo link, enviar este link.
3. **Pedido direto do link (todos os usuários iGreen):** quando o cliente pedir ("manda o link", "quero fazer pelo link", "como me cadastro sozinho"), enviar logo o link de cadastro configurado na conta.
4. **"Por que é mais barato?" (todos os usuários iGreen):** responder em até 2 frases curtas, terminando com uma pergunta para seguir com o cadastro:
   > "A iGreen tem usinas de energia solar: produz a energia e repassa para você mais barato que a distribuidora. Isso é permitido pela Lei 14.300/2022, a lei da geração distribuída. Posso seguir com seu cadastro?"
   A mesma explicação curta também entra no prompt do Márcio.
5. Impedir que perguntas como essa sejam tratadas como despedida.

## Como vou conferir
- Simular a conversa: pedido do link → recebe o link novo do Márcio; pergunta "por que é mais barato" → explicação curta, sem despedida.
- Publicar o atendimento iGreen e conferir uma resposta real nos registros.

## Detalhes técnicos
- Atualizar `igreen_account_products.signup_url` (conta `3f304fb6…`, produto green) e `whatsapp_ai_config.custom_prompt` (`d3773a51…`).
- Em `_igreen_v2/agents/green/stages.ts`: novo pedido de link direto → `send_autocadastro_link` (uma vez, sem depender de `objection_security`); nova etapa `explain_why_cheaper` detectada antes da checagem de desistência.
- Adicionar o texto da etapa em `run.ts` e `prompt.ts`, mais testes da escolha de etapa, depois publicar a função do atendimento iGreen.
