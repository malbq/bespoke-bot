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
3. **Avaliações (evals).** Faltam casos para comparar as respostas entre modelos e o prompt da persona, e para medir se
   o `AGENTS.md` e as skills melhoram o resultado de um agente de código (o que não melhora, sai). Gasta a assinatura:
   definir o tamanho antes.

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

- **Cache do prompt por 12 horas.** A primeira resposta depois de uma pausa longa relê tudo: medido em 2026-12-25, 3,9 s e
  US$ 0,38, contra 1,9 s e US$ 0,02 com o cache. A API da OpenAI aceita `prompt_cache_options.ttl: "12h"` (gravar custa o
  dobro do de 30 minutos), mas a assinatura recusou no gpt-6-luna, numa chamada real em 2026-12-25: "prompt_cache_options is
  not supported on this model". Na API pública, o catálogo do pi-ai marca os três modelos que usamos como compatíveis; logo,
  a recusa deve ser do login do ChatGPT e valer também para o gpt-6.3-astra, que não foi testado.
- **Conexão reaproveitada nos serviços MCP.** Cada chamada abre uma conexão nova (estimativa: 0,3 a 0,5 s). Decidir com a
  duração das ferramentas no `bot stats`.

## Ideias menores

- Aviso quando algo vai mal (erros seguidos, login vencido, assinatura perto do limite), em vez de só no `bot stats`.
- Compactar sem cota na assinatura corta os textos em vez de resumir, e isso não se refaz sozinho (visto em 2026-12-22,
  refazendo a memória). Na pausa, dá para adiar até a cota renovar.
- Aparelhos conectados nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
