---
name: backend-core
description: Como o núcleo do bot funciona (pi-durable, chats especializados e ramos, entrada e entrega de mensagens, lembretes, memória UniiChat, compactação, observabilidade, banco SQLite), notas da API do pi-durable 1.10.0 e padrões de teste com o provider faux. Use ao mexer em server/src/core.ts, chatlog.ts, db.ts, obs.ts, stats.ts, memory/ ou nos testes do núcleo.
---

# Núcleo do backend

## Banco

`src/db.ts`: um arquivo SQLite (`BOT_DB`) e uma conexão (`openNodeSqliteDatabase`, com WAL e busy_timeout).

- O pi-durable entra com `SqliteStorage.open(db, { prefix: "pi_" })`.
- As tabelas do host são `chat_*` (log, chats, pessoas, aparelhos, pareamento, lembretes), `mem_*` (memória) e `obs_*` (medidas).
- `harness.close()` fecha o banco junto. Nos testes, reabra o banco pelo caminho depois de `core.close()`.
- Só o serviço abre o Harness (um escritor). O CLI abre o mesmo SQLite só para `chat_*` e para ler `obs_*`.

## Log (`src/chatlog.ts`)

- Pessoas, aparelhos e códigos de pareamento.
- Log de mensagens com `seq` global e ack por aparelho. A coluna `submitted` permite reenviar ao núcleo o que ficou
  no meio de uma queda.
- `chat_chats`: id (`CHAT_ID`, `[a-z0-9-]`, até 32 caracteres), título, instruções, `conversation_id`,
  `parent`/`parent_message` para ramos e `archived_at`.
- `canRead(person, chat)` é a única regra de leitura. Hoje todos leem todos os chats abertos.
- Cada mensagem guarda `entry_id`, a entrada no transcript de onde um ramo pode partir.
- `chat_reminders` guarda os lembretes por chat.

## Chats (`src/core.ts`)

Cada chat é uma conversa pi-durable com memória própria.

- `geral` (`DEFAULT_CHAT`) é criado na abertura e é a raiz (`root()`). Os outros são `ownerless`, com o id em
  `chat_chats.conversation_id`. `conversationFor` tem trava por chat.
- `createChat({ id, title, instructions? })`: com instruções, é um chat especializado. As instruções vão no
  `instructions` da conversa, renderizado por último no prompt.
- `branchChat({ id, title, from, atMessage?, instructions? })`: faz `fork` da conversa de origem na entrada da
  mensagem. O fork inclui a própria entrada; sem `atMessage`, parte da mais nova. Depois copia a memória com
  `tree.copyUntil`. O ramo herda as instruções da origem.
- `setInstructions`. `onChats` avisa quando a lista muda.
- Na abertura, toda conversa recebe modelo, nível de raciocínio e instruções (`#syncAgents`).
- Gestão de chats será só pelo app, por mensagens de administração no gateway (ainda não existem; ver `TODO.md`).
  O CLI nunca faz isso, porque não abre o Harness. `archiveChat` existe, sem uso.

## Entrada

`receive(msg)` grava toda mensagem como `input`:

- conteúdo `[autor · AAAA-MM-DD HH:MM] texto`;
- `entry` do tipo `chat.msg` (`ChatEntryData = { author, text, ts, messageId, chat }`);
- `requestId` = id da mensagem (deduplica);
- `whenBusy: "steer"`: o que chega durante uma resposta entra no mesmo run.

Em seguida chama `markSubmitted`. Quando a mensagem assenta, o `entry_id` é gravado. Se o processo cair antes, `#entryOf`
acha a entrada procurando o `messageId` no transcript. `recover()` reenvia o que não foi submetido e chama
`harness.resume()`.

## Entrega

- Hook `afterRun` → tarefa `bot.deliver`, que grava `bot:<entryId>` no log do chat (idempotente) e avisa os ouvintes
  (`onMessage`).
- Pedido sem resposta gera `falha:<id>`, no máximo um a cada 30 s por chat. Esse controle fica só em memória e se
  perde num reinício.
- Em erro de autenticação, o aviso cita `bot login`. Não há aviso durante o close.

## Lembretes

Código nosso sobre as tarefas duráveis do pi-durable, não um recurso pronto.

- Ferramentas `lembrete_criar`, `lembretes` e `lembrete_cancelar`, por chat.
- Tarefa `bot.reminder` em background, com `runtime.sleepUntil` e `ownership: { kind: "conversation" }`.
- A mensagem de entrega tem o id `lembrete:<taskId>`. O lembrete sobrevive a reinício.

## Prompt e modelo

- Seção `persona`: nome (`BOT_NAME`), pessoas, título do chat e "responde a todas".
- Settings: `afterFailedRun: "continue"`, `identity: { attribution: null }`.
- Compactação via `compaction.modelOverrides`: gatilho min(360K, 80% da janela), `reserveTokens` = janela − gatilho,
  keepRecent 40K, background 30K.
- Modelos Codex: gpt-6.1-sol, gpt-6.1-terra e gpt-6.2-sol têm janela de 500K; os outros, 272K.

## Tempo (`src/time.ts`)

- Para fora (app, modelo, `bot stats`), todo horário é ISO 8601 com `Z` ou deslocamento. Por dentro e no banco, é
  timestamp UTC em milissegundos. Hora sem deslocamento é recusada, com a explicação para quem mandou.
- Não há fusos. Cada mensagem guarda o deslocamento do relógio de quem a escreveu (`chat_messages.utc_offset`) e chega
  ao modelo assim: `2026-12-19T22:30-03:00`. As ferramentas de lembrete respondem no relógio de quem pediu.
- Com a hora só em UTC, o gpt-6-luna errou o dia de quase todo lembrete pedido à noite (`deploy/eval.sh`).
- Limite aceito: o deslocamento não prevê o horário de verão. Onde ele existe, um lembrete marcado para depois da
  mudança sai com uma hora de diferença. Resolver isso exige o nome do fuso do aparelho.
- A `persona` não traz a data: ela vem na hora de cada mensagem, e o cache do prompt não quebra à meia-noite.

## Memória (`src/memory/`)

Memória UniiChat em `items.ts`, `tree.ts`, `compactor.ts` e `extension.ts`.

- O hook `beforeCompact` transforma a parte compactada em itens e nós da árvore (`mem_*`).
- `copyUntil(from, to, atEntry)` copia os nós que terminam até a entrada e desmarca `merged` dos nós cujo pai não
  veio junto.
- Teto da view: metade do gatilho da compactação, em bytes a 3 por token (`viewCapBytes(triggerTokens(window))` em
  `core.ts`).

## Observabilidade (`src/obs.ts`, `src/stats.ts`)

Medidas em tabelas `obs_*` do mesmo banco. Só números e ids, nunca o texto das pessoas. Uma gravação que falha é
relatada e esquecida: medir não pode derrubar uma resposta.

| Tabela | Uma linha por | Vem de |
| --- | --- | --- |
| `obs_requests` | chamada ao modelo, com falhas: `answer` (resposta), `lines` e `merge` (compactor) | hook `afterResponse` e o compactor |
| `obs_compactions` | compactação: motivo, se segurou uma resposta, contexto, linhas, fusões, textos cortados, view | hook `beforeCompact` |
| `obs_tools` | uso de ferramenta | hook `afterTool` |
| `obs_answers` | mensagem de pessoa: espera e desfecho | o fim da entrega em `core.ts` |
| `obs_events` | partida (com modelos e limites em uso), lembrete (com atraso) e erro | `core.ts`, `main.ts` |
| `obs_limits` | mudança no uso da assinatura | cabeçalhos `x-codex-*` |

- O `input` do pi-ai não inclui o cache. O prompt inteiro é `input + cache_read + cache_write`.
- O custo é o equivalente pela tabela da API. A assinatura não cobra por token; o limite real é o `obs_limits`.
- O uso da assinatura só vem nos cabeçalhos HTTP. Por isso o serviço usa `transport: "sse"`; o padrão do provider é
  WebSocket, sem cabeçalhos.
- `fallbacks` em `obs_compactions` são textos cortados porque o compactor falhou: memória pior, que não se refaz.
- Para comparar modelos ou limites, mude `bot.env` e compare os períodos: cada partida grava a configuração.
- `core.obs.onLimits` e `lastLimits` alimentam a mensagem `plan` do gateway.

## Notas da API do pi-durable 1.10.0

- `HookApi` não tem `commit`, por isso a árvore fica em tabela própria. Tem `models`, `entries`, `entry`, `memo`,
  `now` e `conversationId`.
- `beforeCompact({ reason, entries, messages, firstKept })`: a primeira entrada é o marcador da compactação
  anterior (a nossa view), que os itens ignoram.
- `afterRun(run: { first, answer, last })`: ler a resposta com `api.entry(run.answer)`. Use
  `hook(GenerationTask, { afterRun })` e devolva `hookTask(...)`.
- IDs com brand (`ConversationId`, `EntryId`, `TaskId`) são números. `idFromNumber` não é exportado: o código usa o
  cast local `Number(text) as unknown as I`; para SQL, `String(id)`.
- `fork(at, …)` inclui `at`. `root()` é idempotente. `submission.wait()` devolve o registro; para input, ele tem
  `entry`.
- Tarefas: `defineTask` com fases, `runtime.commit` devolve o desfecho, `api.createTask(…, { background: true, key })`.

## Testes (`test/core.test.ts`, `test/obs.test.ts`)

As regras do projeto que dá para conferir estão em `test/architecture.test.ts`. O que deve valer para qualquer conversa
(nenhuma mensagem perdida, autor certo, teto da view, ramos) está em `test/memory.test.ts`, com casos aleatórios; a
falha mostra o menor caso e a semente. O knip não roda nesta VM (reserva memória demais).

Os testes usam o provider `faux` do pi-ai (`fauxProvider`, `fauxAssistantMessage`, `fauxToolCall`, `fauxText`).
As fábricas de resposta recebem `(context, options)`.

Casos cobertos:

- entrega única;
- `requestId`;
- steer no meio do run;
- recuperação;
- close no meio do run e retomada;
- lembrete que dispara;
- lembrete que sobrevive a reinício;
- chats separados e especializado;
- ramo numa mensagem;
- memória copiada para o ramo;
- aviso de falha;
- compactação na memória;
- medidas de respostas, ferramentas, falhas e compactações, e o texto do `bot stats`.

O `faux` conta o primeiro prompt como escrita de cache, com `input` 0.

Para forçar a compactação, passe um `keepRecentTokens` pequeno pelas opções de teste.
