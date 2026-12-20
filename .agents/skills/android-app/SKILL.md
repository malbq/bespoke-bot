---
name: android-app
description: Decisões sobre o app Android do chat (Kotlin nativo sem Expo, distribuição pelo teste interno do Google Play, chave do aparelho no Keystore, noise-java, conexão pelo Cloudflare Tunnel, FCM). Também explica por que Telegram, Matrix, WhatsApp, Slack e Discord ficaram de fora. Use ao começar ou mexer no app, ou ao discutir como as pessoas falam com o bot.
---

# App Android

O app ainda não existe. Ele fica neste mesmo repositório, na pasta `app/`, ao lado de `server/`: o protocolo e os
vetores de teste do Noise são os mesmos dos dois lados. Ele é feito em outra máquina, num clone do repositório, não
nesta VM: nada de Android SDK, Gradle ou emulador aqui. O deploy da VM só publica `server/` e `deploy/`.

Decisões de escopo:

- Um chat só. O app não cria nem gerencia chats, e não muda modelo nem nível de raciocínio.
- O app tem um editor de texto para as instruções do grupo (mensagem `instructions`), que qualquer pessoa edita e o bot
  também. Mostra quem escreveu por último e quando, e trata o `conflict`.
- O app mostra quando o bot está respondendo (mensagem `answering`), para todos. Não mostra pessoas digitando.
- O app mostra o uso da assinatura do ChatGPT (mensagem `plan`): percentual e hora de renovação de cada janela, e de
  quando é a medida.
- Hora local só na tela: o app recebe e guarda instantes UTC e mostra na hora do aparelho. Cada mensagem enviada leva a
  hora do aparelho com o deslocamento. Uma busca por data manda o início e o fim do dia local, com deslocamento.
- Sem Play Integrity.
- Sem respostas parciais: a resposta aparece inteira quando fica pronta.

O protocolo que ele fala está na skill `app-protocol`.

## Direção: app próprio, nativo em Kotlin, sem Expo

Dá acesso às APIs nativas e ao push, e as mensagens não passam por nenhum serviço de chat de terceiros.

Alternativas que ficaram de fora:

- **Telegram:** o mais simples de montar, mas as mensagens passam pelos servidores dele sem criptografia de ponta a ponta.
- **Slack e Discord:** muito mais do que um chat em grupo precisa.
- **Matrix:** tem apps prontos com E2E, mas exige manter um homeserver, e o bot teria de lidar com a criptografia
  do Matrix.
- **WhatsApp:** a API oficial pede conta Business e cobra por alguns tipos de mensagem; a integração não oficial pode
  ter o número bloqueado.

## Distribuição

Teste interno do Google Play, sem loja pública. A regra dos 12 testadores por 14 dias só vale para publicar em
produção numa conta pessoal criada depois de 13/11/2023.

## Conexão

- WebSocket para um hostname no Cloudflare Tunnel. A VM só faz conexões de saída.
- Sem Cloudflare Access na frente. Há uma regra de rate limiting por IP. O Bot Fight Mode da zona segue ligado; se ele
  barrar o app, reavaliar.
- O endereço não vai no código do app: a pessoa o informa no pareamento, junto com a chave pública do servidor.
- A Cloudflare fecha conexões de vez em quando. O app reconecta e pede o que falta a partir do último `seq` recebido
  (`after` no handshake ou `sync`).

## Quem pode entrar

- Cada aparelho gera um par X25519, a chave estática Noise do app. Ela fica cifrada por uma chave AES do Android
  Keystore, que não sai do aparelho.
- Pareamento: alguém roda `bot pair <pessoa>` na VM pelo SSH e digita o código no app. O app manda a chave pública
  dentro da sessão Noise, e o gateway a grava com o nome da pessoa.
- Revogar um aparelho: `bot revoke <id>` na VM.

## Criptografia

- Noise IK sobre o WebSocket já é ponta a ponta, porque as pontas são o app e a VM. A Cloudflare só vê bytes
  cifrados. Não precisa de ratchet como o do Signal.
- Protocolo: `Noise_IK_25519_ChaChaPoly_SHA256`.
- No app: [`org.signal.forks:noise-java`](https://github.com/signalapp/noise-java) (MIT, no Maven Central). Outras
  opções:
  - [java-noise](https://github.com/jchambers/java-noise): cobre a revisão 34, mas não está publicado e precisa do
    BouncyCastle para X25519;
  - [noise-kotlin](https://github.com/sander/noise-kotlin): você fornece a criptografia;
  - [o que o Conscrypt oferece](https://github.com/google/conscrypt/blob/master/CAPABILITIES.md).
- O servidor já bate byte a byte com o vetor do cacophony (`server/test/fixtures/`). O app precisa passar no mesmo
  teste.

## Entrega e push

Decidido com base no que o mercado faz (dez/2026):

- **Push só para quem a mensagem não alcançou**, não para todos. É o que o
  [Signal](https://github.com/signalapp/Signal-Server/blob/main/service/src/main/java/org/whispersystems/textsecuregcm/push/MessageSender.java)
  faz: push para aparelho sem conexão e, quando uma conexão cai com mensagens sem confirmação,
  [push também](https://github.com/signalapp/Signal-Server/blob/main/service/src/main/java/org/whispersystems/textsecuregcm/websocket/WebSocketConnection.java).
  O [Stream](https://getstream.io/chat/docs/android/push_introduction/) manda sempre por padrão e descarta no aparelho
  quando o app está aberto, com a opção de mandar só a quem está offline.
- Mandar sempre não serve aqui: o FCM espera que push de alta prioridade vire notificação visível, e
  [rebaixa a prioridade](https://firebase.google.com/docs/cloud-messaging/android-message-priority) do app que recebe
  muitos sem mostrar nada (ele olha os últimos 7 dias, por aparelho).
- No gateway: sem conexão, push na hora; com conexão, push se não vier o `ack` em 10 s. Isso cobre o celular que perdeu
  o sinal ou cujo app o Android congelou, que parecem conectados por até um minuto.
- O app manda `ack` assim que grava a mensagem, também em segundo plano, e mostra ele mesmo a notificação do que
  chegou pelo WebSocket. Uma mensagem que chega pelos dois caminhos é uma notificação só (pelo `seq`).
- FCM pela API HTTP v1, chamada direto, sem firebase-admin, até 4 KB, com alta prioridade.
- A [documentação](https://firebase.google.com/docs/cloud-messaging/android-message-priority) recomenda mostrar a
  notificação logo em `onMessageReceived`, sem ir à rede antes; o que precisar de rede vai num trabalho *expedited* do
  WorkManager. Isso favorece levar a mensagem cifrada no push, em vez de um aviso vazio. A decisão sai do teste das duas
  opções no app.
- Há uma API nova, [`android_v2`](https://firebase.google.com/docs/cloud-messaging/send/v2-api), ainda em prévia: ver
  em que pé está quando o FCM for ligado.
