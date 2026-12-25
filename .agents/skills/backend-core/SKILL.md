---
name: backend-core
description: Como o núcleo do bot funciona (pi-durable, entrada e entrega de mensagens, sinal de resposta, lembretes, instruções do grupo, memória UniiChat, compactação, observabilidade, banco SQLite), notas da API do pi-durable 1.10.0 e padrões de teste com o provider faux. Use ao mexer em server/src/core.ts, reminders.ts, instructions.ts, chatlog.ts, db.ts, obs.ts, stats.ts, memory/ ou nos testes do núcleo.
---

# Núcleo do backend

## Banco

`src/db.ts`: um arquivo SQLite (`bot.sqlite`, na pasta `BOT_DATA`) e uma conexão (`openNodeSqliteDatabase`, com WAL e busy_timeout).

- O pi-durable entra com `SqliteStorage.open(db, { prefix: "pi_" })`.
- As tabelas do host são `chat_*` (log, pessoas, aparelhos, pareamento, lembretes, instruções), `mem_*` (memória) e `obs_*` (medidas).
- `harness.close()` fecha o banco junto. Nos testes, reabra o banco pelo caminho depois de `core.close()`.
- Só o serviço abre o Harness (um escritor). O CLI abre o mesmo SQLite só para `chat_*` e para ler `obs_*`.

## Log (`src/chatlog.ts`)

- Pessoas, aparelhos e códigos de pareamento.
- Log de mensagens com `seq` e `ack` por aparelho. A coluna `submitted` permite reenviar ao núcleo o que ficou no meio de
  uma queda.

O chat é um só: a conversa raiz do pi-durable (`core.conversation`), que na abertura recebe o modelo e o nível de
raciocínio configurados.

## Entrada

`receive(msg)` grava toda mensagem como `input`:

- conteúdo `[autor · 2026-12-19T22:30-03:00] texto`;
- `entry` do tipo `chat.msg` (`ChatEntryData = { author, text, ts, messageId }`);
- `requestId` = id da mensagem (deduplica);
- `whenBusy: "steer"`: o que chega durante uma resposta entra no mesmo run.

Em seguida chama `markSubmitted`. `recover()` reenvia o que não foi submetido, chama `harness.resume()` e liga os lembretes.

## Entrega

- Hook `afterRun` → tarefa `bot.deliver`, que grava `bot:<entryId>` no log (idempotente) e avisa os ouvintes
  (`onMessage`).
- Pedido sem resposta gera `falha:<id>`, no máximo um a cada 30 s. Esse controle fica só em memória e se
  perde num reinício.
- Em erro de autenticação, o aviso cita `bot login`. Não há aviso durante o close.
- `core.answering` e `onAnswering`: se o bot está respondendo. Vem do `run` do `LiveDoc`, o estado real da conversa, e
  por isso vale também para um run retomado. Desliga depois da entrega.

## Lembretes e rotinas (`src/reminders.ts`)

Tabela `chat_reminders` e um timer nosso, sem nada do pi-durable. Uma rotina é um lembrete com `task`: na hora, o bot
recebe o texto como pedido e age sozinho. Não há sistema à parte.

- Ferramentas `reminder_create` (com `task` e `every`), `reminder_list` e `reminder_cancel` (em `core.ts`). O id da
  tarefa da ferramenta é a chave que impede um segundo lembrete quando a chamada se repete.
- O timer dorme até o próximo, no máximo 1 minuto por vez: um relógio que pula ou uma entrega que falhou esperam só isso.
- `start()` manda primeiro o que venceu com o serviço parado.
- Lembrete: grava `lembrete:<id>:<at>` no log e uma entrada no transcript, as duas idempotentes.
- Rotina: submete à conversa, com `requestId` `rotina:<id>:<at>`, a linha `[Bot · hora] (rotina <id>, marcada por
  você) <texto>`, como a mensagem de uma pessoa (steer, aviso de falha, `obs_answers`). Não aparece no chat: só a
  resposta do bot. Na hora, o bot só tem o texto, por isso a ferramenta pede o que fazer, para quem e por quê.
- Repetição: `every` é uma duração ISO 8601 (P1D, P1W, P1M, PT6H), de no mínimo 1 hora, para não gastar a assinatura
  sem perceber, e no máximo um século: além disso, a próxima vez pode nem ser uma data. Cada vez é contada de
  `first_at` no relógio de quem pediu (`utc_offset`): todo mês é o mesmo dia, ou o último do mês quando ele é mais
  curto. Depois de uma parada longa, vai só uma vez e segue para a próxima.
- Depois de entregar, marca `sent` ou passa `at` para a próxima vez.

## Instruções do grupo (`src/instructions.ts`)

Um texto comum, até 8000 caracteres, numa seção do prompt lida do banco a cada chamada. Fica fora da conversa, então a
compactação não o resume. Quando muda, o pi-durable acrescenta só essa seção, e o cache do resto continua valendo.

- As pessoas editam pelo app (mensagem `instructions`). O bot edita com a ferramenta `instructions_edit { old?, new }`, como
  num arquivo: troca um trecho exato e único, ou acrescenta no fim. Só quando alguém pede.
- `chat_instructions`: cada gravação é uma versão nova, com o autor (`bot` quando foi ele); vale a última.
- `edit()` lê e grava numa transação, então duas edições ao mesmo tempo não se perdem. Pelo app, a versão de onde a pessoa
  partiu precisa ser a atual.
- O `bot stats` mostra o tamanho.

## Arquivos (`src/files.ts`)

Com `BOT_FILES`, o bot ganha o `read` e o `bash` do próprio pi-durable, que começam nessa pasta (o Dropbox), e uma
seção do prompt que diz onde ela está. Sem a variável, nada disso existe. As duas rodam no daemon do `pi-env`, iniciado como `BOT_FILES_USER` com `umask 007`: o que esse
usuário do Linux não lê, elas também não, e o que elas gravam o grupo `dropbox` lê e altera.

Anexos (`src/attachments.ts`): os envios ficam em `chat-files/<id>/<nome>`, na pasta de dados do bot, a cópia do chat:
todo download sai dela. O grupo do serviço lê (pastas 0750, arquivos 0640), e só o serviço escreve. O modelo recebe
uma linha `(anexo: <caminho>)` por arquivo e as fotos como imagem, ajustadas aos limites do modelo pelo `pi-images`
do pi-durable, o mesmo do `read`. A resposta só começa depois disso: uma foto de 12 MP leva uns 0,15 s, contra 1 s do
Photon, com menos da metade da memória (medido em 2026-12-25). Para guardar no Dropbox, o bot copia com o `bash`.

## Prompt e modelo

- Seção `persona`: nome, pessoas e "responde a todas".
- Settings: `afterFailedRun: "continue"`, `identity: { attribution: null }`.
- Compactação via `compaction.modelOverrides`, com os tamanhos de `contextSizes(window)`: limite min(130K, 80% da janela),
  `reserveTokens` = janela − limite, background 10K (começa em 120K), keepRecent 40K. O porquê está em "Tamanhos", na skill
  `architecture`.
- Compactação na pausa: `#compactAfter` em `core.ts` chama `conversation.compact()` 30 minutos depois do fim de uma
  resposta. O pi-durable só conhece os motivos `manual`, `threshold` e `overflow`: a da pausa é a `manual`. Uma pausa que
  começou antes de um reinício é retomada pela última chamada em `obs_requests`.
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
- Folhas com `item_key` que começa por `grok:` são conversas do dono com três bots anteriores, importadas em
  2026-12-22 para o começo da memória. Os autores dizem de quem são ("Grok Finance", "<nome> (ao Finance)"). Não estão no
  transcript: apagar as tabelas `mem_*` as perde. Foi um script de uma vez só, fora do repositório; só deu para pôr no
  começo porque a memória estava vazia (as folhas só entram no fim).
- Teto da view: um terço do contexto, em bytes a 3 por token (`contextSizes(window).viewCapBytes` em `core.ts`).
- `MemoryTree.plan` diz quais resumos escrever, e `sources` o que cada um lê; o compactor sempre usa raciocínio `medium`
  (`COMPACTOR_THINKING`) e repete um pedido recusado até 3 vezes, porque um texto cortado não se refaz.
- Um resumo intermediário que seria fundido na mesma compactação não existe no banco: `children` desce até o que existir.

## Observabilidade (`src/obs.ts`, `src/stats.ts`)

Medidas em tabelas `obs_*` do mesmo banco. Só números e ids, nunca o texto das pessoas. Uma gravação que falha é
relatada e esquecida: medir não pode derrubar uma resposta. Servem para o dono abrir o banco e entender como o bot se
comportou: custo, tempo, tokens e ferramentas usadas. Sem 👍/👎 nas respostas: ninguém ia usar.

| Tabela | Uma linha por | Vem de |
| --- | --- | --- |
| `obs_requests` | chamada ao modelo, com falhas: `answer` (resposta), `lines` e `merge` (compactor) | hook `afterResponse` e o compactor |
| `obs_compactions` | compactação: motivo, se segurou uma resposta, contexto, linhas, fusões, textos cortados, view | hook `beforeCompact` |
| `obs_tools` | uso de ferramenta, com a duração | hooks `beforeTool` e `afterTool` |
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
- IDs com brand (`ConversationId`, `EntryId`, `TaskId`) são números; para SQL, `String(id)`.
- `root()` é idempotente. `submission.wait()` devolve o registro; para input, ele tem
  `entry`.
- Tarefas: `defineTask` com fases, `runtime.commit` devolve o desfecho.
- `harness.watchDoc(LiveDoc, id)` acompanha o estado da conversa; `run` existe enquanto ela trabalha.

## Testes

Um arquivo por assunto, com o nome do módulo; o que passa pelo chat inteiro fica no do assunto (lembrete, instruções,
serviço), não no `core.test.ts`. O nome do teste diz o comportamento, e a lista deles é `npm test`.

- De ponta a ponta primeiro (decisão do dono, 2026-12-25): `test/e2e.test.ts` tem o que mais importa, com o serviço, o
  `bot` e o `npm run chat` como programas separados, numa pasta temporária. O `installation(t)` (`test/installation.ts`) os
  liga, e só ele. O código é o de produção: o `test/reroute.ts` apenas desvia o que iria para a internet a um servidor do
  teste (`test/servers.ts`: ChatGPT com login e modelo, servidores MCP). O `bot` sozinho fica no `test/cli.test.ts`, com
  um terminal de verdade para o que pergunta.
- `test/rig.ts` é o apoio dos outros, num processo só: `rig(t)` abre um bot com o provider `faux`, numa pasta temporária, e
  fecha no fim, também quando o teste falha. Um erro relatado que o teste não espera (`errors.take()`) faz o teste falhar.
- Cada teste abre o que usa e não depende dos outros nem da ordem. Para conferir:
  `node --test --test-randomize test/*.test.ts`.
- Nada de esperar um tempo fixo (o `test/architecture.test.ts` confere): `until` espera uma condição, `stoppedClock` é um
  relógio que só anda quando o teste manda, e o timer dos lembretes roda em `t.mock.timers`.
- `idle()` liga o agendador do pi-durable, coisa que o serviço não faz: o que deve andar sozinho (a retomada depois de uma
  queda) se espera com `until`.
- Propriedade com casos aleatórios (`fast-check`) para o que vale sempre: memória, horas, repetição, Noise. A falha mostra
  o menor caso e a semente.
- Cobertura não diz se um teste confere algo. Para saber, mude uma linha do código e veja se algum falha; foi assim, com
  um script descartável, que se acharam as asserções fracas (2026-12-25). O knip não roda nesta VM (reserva memória demais).

As fábricas de resposta do `faux` recebem `(context, options)`.

O `faux` conta o primeiro prompt como escrita de cache, com `input` 0.

Para forçar a compactação, passe um `keepRecentTokens` pequeno ao `rig`.
