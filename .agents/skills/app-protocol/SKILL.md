---
name: app-protocol
description: Protocolo entre o app e o gateway da VM (Noise IK sobre WebSocket, handshake, pareamento por QR Code, pessoas e nomes, anexos, mensagens JSON, sync/ack, instruções do grupo, push, limites, códigos de fechamento). Use ao mexer em server/src/gateway.ts ou server/src/noise.ts, ao escrever o cliente do app ou ao depurar conexões.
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
- Chave estática da VM: 32 bytes crus em `noise.key`, na pasta `BOT_DATA` (0600). A pública vai no QR Code de
  pareamento (o app precisa dela para o IK). Aparelhos são identificados pela chave pública X25519 deles.

## Pareamento

`bot pair` mostra no terminal da VM um QR Code com tudo o que o app precisa para a primeira conexão:

```
bot://pair?v=1&url=wss%3A%2F%2F<endereço público>&key=<chave pública da VM>&code=12345678
```

- `url`: o WebSocket de fora (`BOT_PUBLIC_URL`), codificado como parâmetro de URL.
- `key`: os 32 bytes da chave pública Noise da VM em base64url, sem `=`.
- `code`: o código de uso único, só os 8 dígitos. Vale 10 minutos; só o hash é gravado.
- `v`: a versão do formato. O app recusa um QR de outra versão.

Embaixo do QR, `bot pair` mostra o mesmo link em texto, para colar no app quando a câmera não lê.

`bot pair` sem argumento é para alguém novo: a pessoa é criada com o nome que escreveu no app. `bot pair <nome ou id>`
é para outro aparelho de quem já está no chat (celular novo, app reinstalado): o aparelho entra como a mesma pessoa,
com as mensagens dela, e o nome escrito no app passa a ser o dela.

## Pessoas e nomes

- Cada pessoa tem um id fixo, que a VM manda como texto (`"1"`). É ele que vai em `author`, em `person` das instruções
  e no `Welcome`. O nome é só o que o app mostra: muda quando a pessoa quer, e o app mostra o nome atual também nas
  mensagens antigas.
- Nome: de 1 a 32 caracteres, sem caracteres de controle, espaços repetidos viram um só. Único no chat, sem
  diferenciar maiúsculas (o modelo precisa saber quem disse o quê). `bot` é do agente.
- O bot tem um nome só, do grupo todo, que qualquer pessoa troca (`bot_name`). Sem ninguém trocar, é "Bot". Vai no
  prompt, no app e nas notificações; o id dele é sempre `bot`, e é assim que a memória o chama. Não pode ser o de uma pessoa.
- O modelo e a memória veem o nome que a pessoa tinha quando escreveu. A cada troca, o bot recebe um aviso ("Ana agora
  se chama Ana Paula."), que não aparece no chat.

## Handshake

msg1 (app → VM), payload JSON: `{ v: 1, pair?, name? }`

- `pair`: o código do QR, só na primeira conexão. Com código válido, a chave do aparelho fica registrada para a pessoa.
- `name`: o nome que a pessoa escreveu. Com um código para alguém novo, é obrigatório e cria a pessoa; com um código
  de quem já está no chat, troca o nome dela.
- Sem `pair`, a chave precisa já estar registrada e não revogada; `name` é ignorado.

msg2 (VM → app):

- `{ ok: true, person, device }`
- `{ ok: false, error }`, com `error` igual a `version`, `unknown_device`, `bad_code`, `name` (nome inválido ou de
  outra pessoa; o código continua valendo) ou `try_later`, e o socket fecha com 4001.

## Mensagens depois do handshake

JSON cifrado, sempre com campo `type`. Todo horário é ISO 8601 com `Z` ou deslocamento. A VM manda sempre em
UTC, com milissegundos (`2026-12-20T01:30:15.123Z`); o app converte para a hora local só na hora de mostrar.

App → VM:

- `sync { after }`: pede o que veio depois de `after`, o último `seq` que o app tem (0 num aparelho novo), em páginas.
  É a primeira mensagem de toda conexão.
- `send { id, text, at, files? }`: `id` é gerado pelo app e deduplica reenvios. `at` é a hora do aparelho com o
  deslocamento (`2026-12-19T22:30:15-03:00`): diz ao bot o que é "amanhã às 9h" para quem escreveu. A VM usa só o
  deslocamento; a hora da mensagem (`ts`) é a do relógio dela. `files`: ids de envios completos (ver "Anexos"); com
  eles, `text` pode ser vazio.
- `upload { id, name, mime, size, offset, data }`: uma parte de um anexo (ver "Anexos").
- `download { id, offset }`: pede uma parte de um anexo.
- `ack { seq }`: o aparelho guardou tudo até `seq`. O que ele não confirma em 10 s vai por push.
- `instructions { version, text }`: troca as instruções do grupo, até 8000 caracteres; vazio apaga. `version` é a versão
  que a pessoa abriu para editar (0 se não havia). A VM devolve a nova a todos, inclusive a quem mandou. Se outra foi
  gravada nesse meio-tempo, o modelo junta as duas edições (a partir da versão aberta) e a VM grava o resultado como
  versão do bot (`person: "bot"`); é assim que o app sabe que o bot juntou. Só se o modelo falhar vem `conflict`, e o
  app mostra a atual antes de a pessoa salvar de novo.
- `name { name }`: troca o nome da pessoa; todos recebem o `people` novo.
- `bot_name { name }`: troca o nome do bot, para todos, com as regras do nome de uma pessoa; todos recebem o `people` novo.
- `push { token }`: onde o push alcança o aparelho, o Firebase Installation ID (FID); `null` com as notificações desligadas.
  O app manda em toda conexão e quando muda.

VM → app:

- `people { people: [{ id, name }] }`: todas as pessoas do chat, e o bot com o id `bot`. Vem depois do handshake e
  quando alguém entra ou um nome muda.
- `ok { id, seq }`: o `send` foi gravado com esse `seq`.
- `uploaded { id, size }`: quantos bytes do anexo a VM tem.
- `part { id, offset, size, data }`: uma parte de um anexo pedido com `download`.
- `msg { seq, id, author, text, ts, files? }`: `author` é o id de uma pessoa, ou `bot`, o agente. `files`:
  `[{ id, name, mime, size }]`, os anexos, que o app baixa com `download`. Ids do bot: `bot:<entryId>` (resposta),
  `lembrete:<id>` e `falha:<msgId>` (aviso de falha). Com `cut: true`, o texto não coube no frame e foi cortado.
- `synced { seq, more }`: fim de uma página de sync; com `more`, pedir de novo.
- `answering { on }`: o bot está trabalhando numa resposta, ou parou. Segue o trabalho real, com ferramentas e novas
  tentativas, inclusive o retomado depois de um reinício. Vem depois do handshake e quando muda; `on: false` chega
  depois da resposta. Sem conexão, o app trata como parado.
- `instructions { version, text, person, at }`: as instruções do grupo, quem escreveu (o id da pessoa, ou `bot`) e quando. Vem
  depois do handshake, se alguém já escreveu, e quando muda.
- `plan { at, name, windows: [{ minutes, percent, resetAt }] }`: uso da assinatura do ChatGPT, hoje numa janela de 5 h
  e numa de 7 dias. Vem depois do handshake e quando muda. Vale para o instante `at`, o da última resposta do modelo;
  não vem se ainda não houve nenhuma. Com `resetAt` no passado, a janela já renovou e o percentual não vale mais.
- `error { id?, error }`, com `error` igual a:
  - `json`: o frame não é um objeto JSON; `type`: tipo desconhecido;
  - `id`: sem id, ou id já usado por outra pessoa;
  - `text`: vazio ou longo demais;
  - `at`: sem hora, ou hora sem deslocamento;
  - `instructions`: texto longo demais, ou sem versão; `conflict`: as instruções mudaram desde a versão editada e o
    modelo não conseguiu juntar;
  - `name`: nome inválido, de outra pessoa ou do bot; `bot_name`: nome inválido ou de uma pessoa;
  - `upload`: parte inválida, arquivo grande demais, de outra pessoa ou já enviado, ou envios pendentes demais;
  - `files`: o `send` cita um anexo que não existe, incompleto, de outra pessoa, já enviado, repetido, ou mais de 10;
  - `file`: o `download` pede um anexo que não existe ou que nenhuma mensagem leva.

`seq` só cresce, e o app deduplica por ele. Uma mensagem ao vivo pode chegar antes do fim do `sync`: o app só avança o
"último `seq` que eu tenho" (o que vai no `ack` e no próximo `sync`) quando chega um `synced` sem `more`; dali em diante,
a cada `msg`.

Não há `ping` no protocolo: o WebSocket tem o dele, e um `sync` sempre tem resposta.

## Anexos

Foto, arquivo e áudio são arquivos.

- Envio, em partes de até 32 KiB antes do base64: `upload { id, name, mime, size, offset, data }`. `id` é do app,
  diferente do da mensagem. A primeira parte fixa `name`, `mime` e `size` (até 25 MiB). A VM só grava uma parte que
  começa onde os bytes dela terminam e sempre responde `uploaded { id, size }`, com quantos bytes tem. O app manda
  partes seguidas sem esperar e segue do `size` da última resposta; depois de uma queda, volta assim que reconecta: manda
  a próxima parte de onde achava que estava e corrige pelo `uploaded`. Completo quando `size` é o do arquivo.
- O envio fica guardado na VM, que mantém essa cópia para o chat, com o nome que veio (sem barras nem ponto no
  começo, e até 200 bytes, que é o que cabe no disco em qualquer escrita). `id`: letras, números, `_` e `-`, até 64.
  Cada pessoa tem até 10 envios pendentes.
- O bot vê as fotos como imagem e recebe o caminho de cada arquivo na cópia do chat, que ele só lê. Quando alguém
  pede, ele copia para o Dropbox. Áudio ele ainda não ouve.
- Download, por quem quiser: `download { id, offset }`, respondido com `part { id, offset, size, data }`, até 32 KiB
  em base64, com `size` do arquivo inteiro. Pedidos seguidos sem esperar valem. Vem da cópia do chat, que nada
  apaga nem move: a conversa fica inteira.
- O app guarda o que baixou, como o Signal e o WhatsApp: não baixa de novo e mostra sem conexão.
- `upload` e `download` não contam no limite de frames.

## Limites e códigos de fechamento

| Limite | Valor |
| --- | --- |
| Tamanho do texto | 16000 caracteres |
| Anexo | 25 MiB, em partes de até 32 KiB; até 10 por mensagem e 10 envios pendentes por pessoa |
| Frames | rajada de 30, 5 por segundo |
| Handshake | 10 s |
| Ping | a cada 30 s; derruba conexão morta e aparelho revogado pelo CLI |
| Pareamentos errados | 10 por minuto, no total |

Códigos: 4000 handshake expirou, 4001 recusado ou revogado, 4002 frame não binário, 4003 frame inválido,
4008 excesso de mensagens.

## Push

`Gateway.start({ push })` recebe `push(message, aparelhos)` com os aparelhos que a mensagem não alcançou: na hora, os sem
conexão; depois de `ackMs` (10 s), os conectados que não confirmaram. O porquê está na skill `android-app`.

`src/push.ts` manda pelo FCM (API HTTP v1): `{ message: { fid, data: { m }, android: { priority: "HIGH" } } }`. `m` é o
aviso `{ seq, author, text }` em JSON, cifrado para a chave do aparelho e em base64. `author` é o nome da pessoa, ou `bot`;
`text` vai cortado em 450 caracteres (cabe nos 4 KB do FCM em qualquer escrita) e, sem texto, traz os nomes dos anexos.

A cifra é `Noise_K_25519_ChaChaPoly_SHA256`, o padrão do Noise para uma mensagem só entre chaves que já se conhecem: o
Google não lê, e o app só abre o que veio da VM dele. Vetor do cacophony nos dois lados. Um push repetido ou guardado por
alguém não engana: o app ignora um `seq` que já tem.
