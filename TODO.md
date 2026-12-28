# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui. O que
falta no app está no começo da skill `android-app`.

## Próximos passos

1. **Completar o repositório, já público.** O README precisa dizer a quem instala o que os termos da assinatura permitem
   (skill `architecture`). Falta o dono escolher a licença (`LICENSE`) e o idioma do README.
2. **O bot ouvir os áudios.** O login da assinatura não aceita áudio, então só com transcrição antes. Falta escolher onde:
   um modelo na própria VM não manda o áudio para fora nem custa nada; medir a qualidade em português e o tempo.
3. **Avaliações (evals).** Faltam casos para comparar as respostas entre modelos e o prompt da persona, e para medir se
   o `AGENTS.md` e as skills melhoram o resultado de um agente de código (o que não melhora, sai). Gasta a assinatura:
   definir o tamanho antes.
4. **Anexo corrompido depois de uma queda.** `Attachments.upload` confere quanto já tem do arquivo e só depois acrescenta a
   parte no fim. Se a conexão antiga ainda tem partes na fila quando a nova começa, as duas gravam a mesma parte, e o arquivo
   sai do tamanho certo com o conteúdo errado. Visto em 2026-12-28 no `aFileGoesOnAfterADrop` do app, com a VM carregada, e
   repetido com duas chamadas ao mesmo tempo. Gravar na posição da parte, em vez de no fim, deve bastar.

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
  - baixar o limite de cada resposta de serviço (50 mil bytes), que pode pesar mais que as ferramentas. Decidir com dados
    de uso do `bot stats`.

  Descartadas por ora: `tool_search` do pi-durable (a ferramenta carregada não sai mais da conversa, e o chat é um só) e
  ferramentas nossas na API do Google (mais código, e o peso está nas definições, não no servidor).

- **Conexão reaproveitada nos serviços MCP.** Cada chamada abre uma conexão nova (estimativa: 0,3 a 0,5 s). Decidir com a
  duração das ferramentas no `bot stats`.

## Ideias menores

- Aviso quando algo vai mal (erros seguidos, login vencido), em vez de só no `bot stats`.
- Compactar sem cota na assinatura corta os textos em vez de resumir, e isso não se refaz sozinho (visto em 2026-12-22,
  refazendo a memória). Na pausa, dá para adiar até a cota renovar.
- Aparelhos conectados nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
