---
name: app-protocol
description: Protocolo entre o app e o gateway da VM (Noise IK sobre WebSocket, handshake, pareamento, mensagens JSON, sync/ack, limites, códigos de fechamento). Use ao mexer em server/src/gateway.ts ou server/src/noise.ts, ao escrever o cliente do app ou ao depurar conexões.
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
- Chave estática da VM: 32 bytes crus em `BOT_KEY` (0600). A pública sai em `bot key` (o app precisa dela para o
  IK). Aparelhos são identificados pela chave pública X25519 deles.

## Handshake

msg1 (app → VM), payload JSON: `{ v: 1, pair?, label?, after?, timeZone? }`

- `pair`: código de pareamento de 8 dígitos (gerado por `bot pair <pessoa>`, vale 10 min, uso único; só o hash é
  gravado). Com código válido, a chave do aparelho fica registrada para a pessoa; `label` nomeia o aparelho.
- Sem `pair`, a chave precisa já estar registrada e não revogada.
- `timeZone`: fuso do aparelho, nome IANA (`America/Sao_Paulo`). O bot o usa para entender "amanhã às 9h". O app
  reconecta quando o fuso do aparelho muda. Nome inválido é ignorado.
- `after`: último `seq` que o app tem; o backlog a partir dali vem logo depois do handshake.

msg2 (VM → app):

- `{ ok: true, person, device, lastSeq, chats: [{ id, title, parent }] }`
- `{ ok: false, error }`, com `error` igual a `version`, `unknown_device`, `bad_code` ou `try_later`, e o socket
  fecha com 4001.

## Mensagens depois do handshake

JSON cifrado, sempre com campo `type`. Todo horário é um instante UTC em ms; o app converte para o fuso do aparelho só
na hora de mostrar.

App → VM:

- `send { id, chat?, text }`: `id` é gerado pelo app e deduplica reenvios. Sem `chat`, vai para `geral`.
- `ack { seq }`: o aparelho guardou tudo até `seq`.
- `sync { after }`: pede mensagens depois de `after`, em páginas.
- `ping`
- `typing { chat? }`
- `push { token }`: token do FCM do aparelho.

VM → app:

- `ok { id, seq }`: o `send` foi gravado com esse `seq`.
- `msg { seq, id, chat, author, text, ts }`: o autor `bot` é o agente. Ids do bot: `bot:<entryId>` (resposta),
  `lembrete:<taskId>` e `falha:<msgId>` (aviso de falha). Com `cut: true`, o texto não coube no frame e foi cortado.
- `synced { seq, more }`: fim de uma página de sync; com `more`, pedir de novo.
- `pong`
- `typing { chat, person }`: o bot "digita" ao receber cada mensagem.
- `chats { chats }`: a lista inteira, reenviada quando muda (chat novo, ramo, arquivamento).
- `plan { at, name, windows: [{ minutes, percent, resetAt }] }`: uso da assinatura do ChatGPT, hoje numa janela de 5 h
  e numa de 7 dias. Vem depois do handshake e quando muda. Vale para o instante `at`, o da última resposta do modelo;
  não vem se ainda não houve nenhuma. Com `resetAt` no passado, a janela já renovou e o percentual não vale mais.
  Tempos em ms.
- `error { id?, error }`, com `error` igual a:
  - `json`: o frame não é um objeto JSON; `type`: tipo desconhecido;
  - `id`: sem id, ou id já usado por outra pessoa ou em outro chat;
  - `chat`: o chat não existe ou a pessoa não o lê; `text`: vazio ou longo demais.

`seq` é global entre chats e só cresce; o app deduplica por `seq`. Toda pessoa pareada recebe todos os chats
abertos (`ChatLog.canRead` é o único lugar com essa regra).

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

`Gateway.start({ push })` recebe `push(message, aparelhosOffline)` para cada mensagem nova. Está pronto para o FCM
(HTTP v1, sem firebase-admin), que depende de credenciais do Firebase.
