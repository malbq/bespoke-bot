---
name: android-app
description: Decisões sobre o app Android do chat (Kotlin nativo sem Expo, distribuição pelo teste interno do Google Play, chave do aparelho no Keystore, noise-java, conexão pelo Cloudflare Tunnel, FCM). Também explica por que Telegram, Matrix, WhatsApp, Slack e Discord ficaram de fora. Use ao começar ou mexer no app, ou ao discutir como as pessoas falam com o bot.
---

# App Android

O app está começando: hoje tem o Noise (conferido com o vetor do cacophony), os tipos do protocolo e uma tela vazia.
Ele fica neste mesmo repositório, na pasta `app/`, ao lado de `server/`: o protocolo e os vetores de teste do Noise são
os mesmos dos dois lados. Ele é feito em outra máquina, num clone do repositório, não na VM: nada de Android SDK, Gradle
ou emulador lá. O deploy da VM só publica `server/` e `deploy/`.

## Como trabalhar no app

- Um projeto Gradle só, na raiz de `app/` (wrapper com checksum). Kotlin com Compose, `compileSdk` 37.2 (os AndroidX
  atuais pedem 37.1 ou mais), `targetSdk` 37, `minSdk` 29. Bibliotecas em `gradle/libs.versions.toml`.
- Na máquina do app: JDK 21 e o Android SDK em `~/Android/Sdk` (`local.properties`, fora do git). O SDK se mexe pelo
  `android` das cmdline-tools (`android sdk`, `android emulator`, `android run`, `android screen capture`), sempre
  com `--no-metrics`. O `sdkmanager` foi descontinuado. Não rodar `android init`: instala skills em todas as pastas de
  agentes da máquina.
- Testes: `cd app && ./gradlew test`. O `NoiseTest` lê `../server/test/fixtures/cacophony-ik-sha256.json`.
- `applicationId` `chat.bot.app` é provisório: escolher o definitivo antes do primeiro envio ao Google Play, quando
  ele deixa de poder mudar.
- `allowBackup` desligado: a chave do aparelho, cifrada pelo Keystore, não serve em outro aparelho.

Decisões de escopo:

- Um chat só. O app não cria nem gerencia chats, e não muda modelo nem nível de raciocínio.
- Telas: entrada, chat e uma tela de configurações.
- Configurações numa tela só: o nome da pessoa (editável), as instruções do grupo (mensagem `instructions`), o resumo
  do uso da assinatura (mensagem `plan`) e uma chave para mostrar esse uso no chat.
- Instruções do grupo: qualquer pessoa edita, e o bot também. A tela mostra quem escreveu por último e quando. Um
  conflito de versões não volta para a pessoa resolver: o bot junta as duas versões e o app só avisa que juntou.
- Uso da assinatura: nas configurações, percentual e hora de renovação das janelas de 5 h e 7 dias, e de quando é a
  medida. Com a chave ligada, o chat mostra embaixo do campo de texto só duas barras finas e juntas, sem texto: verde
  para 5 h, azul para 7 dias. A chave é do aparelho, não vai para a VM.
- Anexos, como num app de mensagens: foto da câmera (atalho no campo de texto), galeria, arquivo, localização e áudio
  gravado (o microfone vira o botão de enviar quando há texto). O protocolo ainda não tem anexos: depende do backend.
- Áudio vai direto ao gpt-6.3-astra, sem transcrição, e o grupo ouve o original no app. É o que o Codex faz: conteúdo
  `input_audio` da Responses API (wav, mp3, m4a, webm ou ogg; até 50 MB e 20 min), só para modelos com entrada de áudio,
  que na assinatura hoje é só o gpt-6.3-astra. A escolha se confirma medindo o uso da assinatura e a qualidade das
  respostas. Falta suporte no pi-ai: a 1.10.0 não tem conteúdo de áudio e marca o gpt-6.3-astra como só texto e imagem.
- O app mostra quando o bot está respondendo (mensagem `answering`), para todos. Não mostra pessoas digitando.
- Visual com volume, mas contido: sombra e relevo leves em botões, balões e campos, sem textura no fundo, sem cards
  nem caixas em volta das seções, sem ícones decorativos e sem textos de instrução. Nada de Material plano. Tema claro
  e escuro seguindo o aparelho, sem opção no app.
- Entrada: só o campo "Seu nome" e o botão de ler o QR Code.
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
- Pareamento: a pessoa escreve o nome no app e lê um QR Code que `bot pair` mostra no terminal da VM. O QR traz o
  endereço, a chave pública da VM e o código de uso único; ninguém digita a chave. O app manda a chave pública dele e o
  nome dentro da sessão Noise, e o gateway grava o aparelho com esse nome. O nome muda depois pelas configurações.
- A chave pública da VM vai no QR porque o Noise IK exige que o app a conheça antes de conectar: é ela que prova que
  do outro lado está a VM, e não a Cloudflare ou quem controlar o DNS. Só o endereço e o código não provam isso.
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
