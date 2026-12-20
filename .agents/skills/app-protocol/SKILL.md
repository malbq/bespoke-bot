---
name: app-protocol
description: Protocolo entre o app e o gateway da VM (Noise IK sobre WebSocket, handshake, pareamento, mensagens JSON, sync/ack, instruções do grupo, push, limites, códigos de fechamento). Use ao mexer em server/src/gateway.ts ou server/src/noise.ts, ao escrever o cliente do app ou ao depurar conexões.
---

# Protocolo app ↔ VM

Os tipos das mensagens estão em `server/src/protocol.ts`, a definição que vale; um teste confere que esta lista está
completa. Código: `server/src/gateway.ts` (servidor), `server/src/noise.ts` (Noise). Testes com cliente Noise real em
`server/test/gateway.test.ts`.

## Transporte

- WebSocket (`ws`) em `BOT_LISTEN` (padrão 127.0.0.1:8787). De fora, só pelo Cloudflare Tunnel.
  O IP do cliente vem do header `cf-connecting-ip`.
- Um frame binário = uma mensagem Noise. Frame de texto fecha com 4002. Frames são processados em ordem por conexão,
  inclusive os que chegam logo antes de um close.
- Noise `Noise_IK_25519_ChaChaPoly_SHA256`, só com `node:crypto`. Bate byte a byte com o vetor do cacophony
  (`test/noise.test.ts`, `test/fixtures/`). Casa com o noise-java do app. O `noise-handshake` da Holepunch não serve
  (só BLAKE2b).
- Mensagem Noise de até 65535 bytes (`MAX_MESSAGE`), que também é o `maxPayload` do WebSocket.
- Chave estática da VM: 32 bytes crus em `noise.key`, na pasta `BOT_DATA` (0600). A pública sai em `bot key` (o app precisa dela para o
  IK). Aparelhos são identificados pela chave pública X25519 deles.

## Handshake

msg1 (app → VM), payload JSON: `{ v: 1, pair?, label? }`

- `pair`: código de pareamento de 8 dígitos (gerado por `bot pair <pessoa>`, vale 10 min, uso único; só o hash é
  gravado). Com código válido, a chave do aparelho fica registrada para a pessoa; `label` nomeia o aparelho.
- Sem `pair`, a chave precisa já estar registrada e não revogada.

msg2 (VM → app):

- `{ ok: true, person, device }`
- `{ ok: false, error }`, com `error` igual a `version`, `unknown_device`, `bad_code` ou `try_later`, e o socket
  fecha com 4001.

## Mensagens depois do handshake

JSON cifrado, sempre com campo `type`. Todo horário é ISO 8601 com `Z` ou deslocamento. A VM manda sempre em
UTC, com milissegundos (`2026-12-20T01:30:15.123Z`); o app converte para a hora local só na hora de mostrar.

App → VM:

- `sync { after }`: pede o que veio depois de `after`, o último `seq` que o app tem (0 num aparelho novo), em páginas.
  É a primeira mensagem de toda conexão.
- `send { id, text, at }`: `id` é gerado pelo app e deduplica reenvios. `at` é a hora do aparelho com o deslocamento
  (`2026-12-19T22:30:15-03:00`): diz ao bot o que é "amanhã às 9h" para quem escreveu. A VM usa só o deslocamento; a
  hora da mensagem (`ts`) é a do relógio dela.
- `ack { seq }`: o aparelho guardou tudo até `seq`. O que ele não confirma em 10 s vai por push.
- `instructions { version, text }`: troca as instruções do grupo, até 8000 caracteres; vazio apaga. `version` é a versão
  que a pessoa abriu para editar (0 se não havia). A VM devolve a nova a todos, inclusive a quem mandou; se outra foi
  gravada nesse meio-tempo, recusa com `conflict`, e o app mostra a atual antes de a pessoa salvar de novo.
- `push { token }`: token do FCM do aparelho.

VM → app:

- `ok { id, seq }`: o `send` foi gravado com esse `seq`.
- `msg { seq, id, author, text, ts }`: o autor `bot` é o agente. Ids do bot: `bot:<entryId>` (resposta),
  `lembrete:<id>` e `falha:<msgId>` (aviso de falha). Com `cut: true`, o texto não coube no frame e foi cortado.
- `synced { seq, more }`: fim de uma página de sync; com `more`, pedir de novo.
- `answering { on }`: o bot está trabalhando numa resposta, ou parou. Segue o trabalho real, com ferramentas e novas
  tentativas, inclusive o retomado depois de um reinício. Vem depois do handshake e quando muda; `on: false` chega
  depois da resposta. Sem conexão, o app trata como parado.
- `instructions { version, text, person, at }`: as instruções do grupo, quem escreveu (`bot` se foi ele) e quando. Vem
  depois do handshake, se alguém já escreveu, e quando muda.
- `plan { at, name, windows: [{ minutes, percent, resetAt }] }`: uso da assinatura do ChatGPT, hoje numa janela de 5 h
  e numa de 7 dias. Vem depois do handshake e quando muda. Vale para o instante `at`, o da última resposta do modelo;
  não vem se ainda não houve nenhuma. Com `resetAt` no passado, a janela já renovou e o percentual não vale mais.
- `error { id?, error }`, com `error` igual a:
  - `json`: o frame não é um objeto JSON; `type`: tipo desconhecido;
  - `id`: sem id, ou id já usado por outra pessoa;
  - `text`: vazio ou longo demais;
  - `at`: sem hora, ou hora sem deslocamento;
  - `instructions`: texto longo demais, ou sem versão; `conflict`: as instruções mudaram desde a versão editada.

`seq` só cresce, e o app deduplica por ele. Uma mensagem ao vivo pode chegar antes do fim do `sync`: o app só avança o
"último `seq` que eu tenho" (o que vai no `ack` e no próximo `sync`) quando chega um `synced` sem `more`; dali em diante,
a cada `msg`.

Não há `ping` no protocolo: o WebSocket tem o dele, e um `sync` sempre tem resposta.

## Limites e códigos de fechamento

| Limite | Valor |
| --- | --- |
| Tamanho do texto | 16000 caracteres |
| Frames | rajada de 30, 5 por segundo |
| Handshake | 10 s |
| Ping | a cada 30 s; derruba conexão morta e aparelho revogado pelo CLI |
| Pareamentos errados | 10 por minuto, no total |

Códigos: 4000 handshake expirou, 4001 recusado ou revogado, 4002 frame não binário, 4003 frame inválido,
4008 excesso de mensagens.

## Push

`Gateway.start({ push })` recebe `push(message, aparelhos)` com os aparelhos que a mensagem não alcançou: na hora, os sem
conexão; depois de `ackMs` (10 s), os conectados que não confirmaram. O porquê está na skill `android-app`. Falta o FCM,
que depende de credenciais do Firebase.
