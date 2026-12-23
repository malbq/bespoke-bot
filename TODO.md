# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui. O que
falta no app está no começo da skill `android-app`.

## Próximos passos

1. **Abrir o repositório.** O histórico inteiro foi conferido em 2026-12-21 (segredos, `.private-terms`, endereços,
   e-mails, autores): nada sensível. Falta o dono escolher a licença (`LICENSE`), o idioma do README e mudar a
   visibilidade no GitHub.
2. **Áudio direto ao gpt-6.3-astra**, sem transcrição. O pi-ai 1.10.0 não tem conteúdo de áudio e marca o modelo como só
   texto e imagem: pedir a mudança ao pi-ai e, até sair, uma correção local pequena. Formato do Codex: conteúdo
   `input_audio` da Responses API (wav, mp3, m4a, webm ou ogg; até 50 MB e 20 min). Conferir com o modelo real se a
   assinatura aceita. Depois, a mensagem no protocolo para o app.
3. **Push (FCM).** Pedir ao dono o projeto Firebase e a credencial de service account; ligar o FCM na opção `push` do
   gateway. Conteúdo: nenhum, ou a mensagem cifrada para a chave do aparelho; decidir testando as duas com o app
   fechado.
4. **Backup diário** para fora da VM (as cópias do deploy ficam no mesmo disco): escolher o destino e entre
   `sqlite3 .backup` e snapshot da VM; ligar e testar uma restauração.
5. **Avaliações (evals).** Faltam casos para comparar as respostas entre modelos e o prompt da persona, e para medir se
   o `AGENTS.md` e as skills melhoram o resultado de um agente de código (o que não melhora, sai). Gasta a assinatura:
   definir o tamanho antes.
6. **Teste interno do Google Play.**

## Sem decisão

- **Integrações por MCP** (skill `architecture`): faltam o Google da segunda pessoa, talvez o Drive, e o GitHub. Em aberto
  quem pode pedir algo da conta de quem, já que o chat é um só (hoje, qualquer pessoa; proposta: só o dono da conta,
  conferido no código), e que o envio e outras ações que mudam algo só venham com confirmação na tela do app.
- **Contexto gasto pelas ferramentas MCP.** Medido em 2026-12-23: 44 mil caracteres com quatro serviços (uns 8% do
  contexto, estimando os tokens), e uns 75 mil com a agenda e o e-mail de mais uma pessoa. Possibilidades:
  - esconder campos de uma ferramenta, além de ferramentas inteiras: criar evento cai de 9.700 para 2.800 caracteres só com
    título, horário, local, convidados, repetição e avisos;
  - juntar as contas do mesmo servidor numa cópia só das ferramentas, com um campo que diz de quem é. É o que mais poupa.
    Com as duas, uns 36 mil caracteres, também com a segunda pessoa;
  - baixar o limite de cada resposta de serviço (60 mil bytes), que pode pesar mais que as ferramentas. Decidir com dados
    de uso do `bot stats`.

  Descartadas por ora: `tool_search` do pi-durable (a ferramenta carregada não sai mais da conversa, e o chat é um só) e
  ferramentas nossas na API do Google (mais código, e o peso está nas definições, não no servidor).

## Ideias menores

- Aviso quando algo vai mal (erros seguidos, login vencido, assinatura perto do limite), em vez de só no `bot stats`.
- Compactar sem cota na assinatura corta os textos em vez de resumir, e isso não se refaz sozinho (visto em 2026-12-22,
  refazendo a memória). Na pausa, dá para adiar até a cota renovar.
- Aparelhos conectados e entregas nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
- Vetores de teste das mensagens do protocolo (JSON), usados pelo servidor e pelo app.
