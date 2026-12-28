---
name: android-app
description: Decisões sobre o app Android do chat (Kotlin nativo sem Expo, distribuição pelo teste interno do Google Play, chave do aparelho no Keystore, noise-java, conexão pelo Cloudflare Tunnel, FCM). Também explica por que Telegram, Matrix, WhatsApp, Slack e Discord ficaram de fora. Use ao começar ou mexer no app, ou ao discutir como as pessoas falam com o bot.
---

# App Android

O app pareia pelo QR Code (ou pelo link dele, digitado ou colado), conversa no chat com anexos, guarda mensagens e
arquivos no aparelho e tem a tela de configurações.
Ele fica neste mesmo repositório, na pasta `app/`, ao lado de `server/`: o protocolo e os vetores de teste do Noise são
os mesmos dos dois lados. Ele é feito na VM do bot, sem emulador: a tela se confere num celular de verdade.

## Como trabalhar no app

- Um projeto Gradle só, na raiz de `app/` (wrapper com checksum). Kotlin com Compose, `compileSdk` 37.2 (os AndroidX
  atuais pedem 37.1 ou mais), `targetSdk` 37, `minSdk` 29. Bibliotecas em `gradle/libs.versions.toml`.
- Na VM: JDK 21 (`openjdk-21-jdk-headless`) e o Android SDK em `~/Android/Sdk` (`local.properties`, fora do git). O SDK se mexe pelo
  `android` das cmdline-tools (`android sdk`), sempre com `--no-metrics`. O `sdkmanager` foi descontinuado. Não rodar `android init`: instala skills em todas as pastas de
  agentes da máquina.
- Conferência: `cd app && ./gradlew check`, que roda os testes e o lint do Android; um aviso do lint também falha. O
  lint pega o que o teste na JVM não vê, como uma API que não existe no `minSdk`. O `NoiseTest` lê `../server/test/fixtures/cacophony-ik-sha256.json`. O
  `ConnectionTest` conversa com o gateway de verdade: `app/testserver/server.ts` sobe o núcleo com o provider faux,
  numa pasta temporária e numa porta livre, e por isso precisa de `npm ci` em `server/` (o teste faz o link de
  `node_modules`). Um servidor por teste: o grupo é um só, e um teste veria as mensagens do outro. O `ProtocolTest` lê
  `server/src/protocol.ts` e falha se uma mensagem ou um campo existir só de um lado.
- O Gradle e o compilador do Kotlin ocupam até uns 4,5 GB (2 GB de heap cada um, em `gradle.properties`) e ficam na
  memória depois da compilação. Ao terminar, `./gradlew --stop`.
- Duas versões, que ficam lado a lado no aparelho: a de desenvolvimento (`assembleDebug`, `dev.malbq.bot.dev`, "Bespoke Bot dev"),
  com dados e pareamento próprios, e a que as pessoas usam (`dev.malbq.bot`), do Google Play. Teste sempre na primeira. O
  Android só atualiza um app assinado com a mesma chave: se recusar, não desinstale o do dono sem perguntar, porque isso
  apaga o pareamento.
- Celular: "Depuração por Wi-Fi" nas opções do desenvolvedor, `adb pair <ip:porta> <código>` uma vez e
  `adb connect <ip:porta>` (a porta muda quando a opção é religada). É o celular pessoal do dono: mexa só no app de
  desenvolvimento e não abra outras telas (o `phone-guard`, skill `vm-ops`, recusa o que consegue ver no comando). Uma captura pega também as notificações que chegam: para saber o que está na tela, prefira o
  `uiautomator dump`; capture só para ver o visual, com o "Não perturbe" ligado pelo dono, e apague a imagem depois. O `adb` só atende o usuário `dev` (skill `vm-ops`).
- Sem o celular à mão, dá para ver a tela na VM: numa cópia de `app/` fora do projeto, um teste com Robolectric
  (`GraphicsMode.NATIVE`) monta o `ChatScreen` e grava um PNG em uns 12 s, nos dois temas. Não desenha sombras nem mede desempenho.
- Conversar com um gateway de teste: rode `node app/testserver/server.ts` (imprime porta e chave), traga a porta para o
  celular com `adb reverse tcp:<porta> tcp:<porta>` e mande no stdin `{"cmd":"pair"}`, que dá o link do QR Code (os outros
  comandos estão no começo do arquivo). Pareie com
  `adb shell am start -n dev.malbq.bot.dev/chat.bot.app.MainActivity --es link '<link>' --es name Ana`. Só a versão de desenvolvimento aceita esse intent e `ws://` sem TLS, e só para 127.0.0.1 (`src/debug/`).
  Para testar o campo do link, o `adb shell input text` precisa de pedaços de uns 8 caracteres, com uma pausa entre
  eles: de uma vez, o teclado perde o resto. Tela: `adb exec-out screencap -p`.
- Notificação de verdade: passe ao servidor de teste o caminho da chave do Firebase (`node app/testserver/server.ts <chave>`),
  feche o app, `adb shell am kill dev.malbq.bot.dev`, e mande uma mensagem como outra pessoa. Para ver o que chegou:
  `dumpsys notification --noredact`, só as linhas do app de desenvolvimento. Testado assim em 2026-12-24, com o R8 ligado: chega em segundos. A única chave é
  a da produção: peça ao dono antes de usar, e passe `<(sudo cat …)`, sem copiar. A notificação toca: só com o "Não
  perturbe" ligado (`settings get global zen_mode`).
- Anexos de outra pessoa: um script em Node pareia com o mesmo `noise.ts` do servidor e manda `upload` e `send`.
- Peças: `Connection` (WebSocket, Noise, reconexão com espera crescente, `sync` e `ack`), `ChatStore` (mensagens num
  arquivo de linhas JSON, a última linha de um `id` vale, os nomes das pessoas e os arquivos em `files/<id>`), `Chat`
  (reenvia o que não foi confirmado a cada conexão, com os arquivos antes; sobe e baixa em partes), `DeviceKey` (chave
  do aparelho cifrada pelo Keystore), `Pairing` (o link do QR Code), `BotApp` (pareamento, o chat enquanto o processo
  vive e a chave "Mostrar uso no chat"). Telas: `EntryScreen`, `ChatScreen`, `ConfigScreen`; anexos no aparelho
  (escolher, gravar, mostrar, tocar, abrir) em `Attach.kt`; o que as telas dividem em `Ui.kt`; ícones de linha em
  `Icons.kt`.
- O chat só abre quando a VM aceita o pareamento: até lá a entrada mostra "Entrando…", e uma recusa (`bad_code`,
  `name`, `try_later`, `version`) volta para ela com o aviso e o nome ainda escrito. Assim o app sempre sabe o id da
  pessoa antes de ela escrever.
- Mensagens guardam o id do autor; o nome vem da última `people`, guardada no aparelho, e muda também nas antigas.
  A VM não devolve a mensagem de quem mandou: responde `ok` com o `seq`, e uma sincronização do zero a traz como `msg`
  com o mesmo `id`.
- `applicationId` `dev.malbq.bot`, definitivo (2026-12-23): o Google Play não deixa mudar. O pacote do código segue
  `chat.bot.app`, que ninguém vê.
- O app se chama "Bespoke Bot", no celular e na loja; dentro do chat, o agente continua "Bot".
- Sem backup nem transferência entre aparelhos (`allowBackup` e as regras em `res/xml/no_backup*.xml`): a chave do
  aparelho, cifrada pelo Keystore, não serve em outro aparelho.
- Ícone: um rosto de cabelo preto e dois olhos, imagem do dono (2026-12-26, `app/store/original.webp`). Ela ocupa inteira
  os 72 do meio da grade de 108, que é o que um launcher mostra; em volta há mais cabelo e mais pele, para quando ele
  move o ícone. A loja usa outra imagem, `app/store/icon.png` (512 por 512, sem cantos arredondados), que o dono põe no
  Play Console: a conta de serviço só lança versões de teste. Notificação e ícones de uma cor usam o cabelo e os olhos,
  em vetor. A tela de abertura é a do Android 12 ou mais: o ícone sobre o `bg` da paleta, que se repete em
  `res/values*/colors.xml` (mude junto com `Theme.kt`).

Decisões de escopo:

- Um chat só. O app não cria nem gerencia chats, e não muda modelo nem nível de raciocínio.
- Telas: entrada, chat e uma tela de configurações.
- Configurações numa tela só: o nome da pessoa e o do bot (editáveis) e as instruções do grupo (mensagem
  `instructions`).
- O nome do bot é o título do chat e aparece onde ele fala. Vem no `people`, com o id `bot`, e fica guardado: sem conexão também.
- As configurações não têm botão de salvar (pedido do dono, 2026-12-24): cada campo salva sozinho quando a pessoa termina
  (concluir, tocar fora, voltar, sair do app), não a cada letra, porque o grupo todo recebe o que se salva. O que mudou
  aparece na hora no app inteiro, antes da resposta da VM (`Chat.people` e `Chat.instructionsText`), e vai de novo se a
  conexão cair. O que a VM recusa volta ao que era, com um toast nas duas telas.
- Sem conexão, as configurações abrem com tudo desabilitado e um toast fixo embaixo diz por quê, não o topo.
- Instruções do grupo: qualquer pessoa edita, e o bot também. A tela mostra quem escreveu por último e quando. Um
  conflito de versões não volta para a pessoa resolver: o bot junta as duas versões e o app só avisa que juntou. Só
  se o bot não conseguir juntar (`conflict`) a tela volta para a versão atual, com um aviso.
- O app não mostra o uso da assinatura: o login não o informa (skill `architecture`, "Assinatura do ChatGPT").
- Anexos, como num app de mensagens: foto da câmera (atalho no campo de texto), galeria, arquivo e áudio
  gravado (o microfone vira o botão de enviar quando há texto). O protocolo está na seção "Anexos" da skill `app-protocol`.
  O clipe abre as três opções numa gaveta (`ModalBottomSheet`) por cima da conversa, que não se mexe.
  - Cancelar uma gravação nunca mostra erro. Enviar uma com menos de 1 s só diz que é curta demais.
  - Cada anexo vai na hora, numa mensagem só dele, sem legenda nem prévia. Até 25 MB.
  - A foto é tirada pelo app de câmera do aparelho, e a galeria e o arquivo usam os seletores do sistema: o app não
    pede permissão de câmera nem de arquivos. Pede a do microfone na hora do uso.
  - O áudio pausa e continua de onde parou, com a linha e o tempo andando. Gravar pausa o que toca. Um arquivo que
    demora mais de 0,5 s para ser copiado avisa "Preparando o arquivo…".
  - Áudio em AAC num `.m4a` (64 kbps), um dos formatos que o modelo aceita.
  - Sem localização: o dono tirou em 2026-12-24, por falta de uso. O app não pede essa permissão.
  - Fotos e áudios baixam sozinhos; outros arquivos, ao tocar. O que baixou fica no aparelho. Tocar num arquivo abre
    outro app com uma cópia com o nome original (o app mostra o nome que recebe).
- O grupo ouve o áudio original no app; o bot ainda não ouve. Mandá-lo direto ao modelo não dá: o login da assinatura não
  aceita áudio (skill `architecture`, "Serviços de fora").
- O app mostra quando o bot está respondendo (mensagem `answering`), para todos. Não mostra pessoas digitando.
- Visual com volume, mas contido: sombra e relevo leves em botões, balões e campos, sem textura no fundo, sem cards
  nem caixas em volta das seções, sem ícones decorativos e sem textos de instrução. Nada de Material plano. Tema claro
  e escuro seguindo o aparelho, sem opção no app.
- Cores: creme no tema claro, com o fundo mais claro que os balões, e marrom no escuro. Esse tom é só para superfícies e
  destaques (botões, ícones, barras): texto é preto no claro, branco no escuro, e cinza neutro no secundário. Erro e alerta
  têm cor própria. A paleta fica em `Theme.kt` e o dono do projeto a ajusta à mão. Texto com contraste de pelo menos 4,5:1; borda de campo,
  botão e barra de uso, 3:1. Cantos de 4 dp em campos e botões; os balões seguem arredondados.
- O campo de mensagem é uma cápsula que flutua sobre a conversa, com os botões dentro, no estilo do Grok (escolha do dono,
  2026-12-24): nela e no que flutua no chat os cantos são redondos. A conversa passa por trás e some num degradê.
- Aviso do que deu errado com um gesto da pessoa é um toast do app, acima do campo: não aumenta a caixa nem empurra nada. O
  nativo do Android não deixa escolher o lugar e cobriria o campo.
- Pessoa fala em balão, a própria à direita; o bot, em texto corrido na largura toda, sem balão. É a forma que diz quem é o
  bot, e a resposta longa ganha espaço. Sem foto nem inicial ao lado: a coluna tiraria largura do texto.
- O balão é como o do WhatsApp (pedido do dono, 2026-12-28): o nome dentro, no alto, e a hora no fim, ao lado da última linha do
  texto quando cabe. A própria mensagem não leva nome. O bot, sem balão, tem o nome e a hora em cima do texto.
- O texto formatado do bot não pode se confundir com a conversa. O dono viu isso em 2026-12-28: o nome em negrito parecia mais um
  título, e o bloco de código, um balão. Por isso o nome é cinza e pequeno, o espaço em volta da mensagem do bot (`BOT_GAP`) é
  maior que qualquer um de dentro dela, os títulos são só negrito, no tamanho do texto, e o código tem contorno em vez de
  fundo. Uma linha de ponta a ponta para separar as mensagens foi testada, e o dono não gostou.
- Mensagens da mesma pessoa em até 3 minutos dividem um nome (`Rows.kt`); cada uma tem sua hora, e cada uma do bot, seu nome. Texto de 16 sp; toque de 48 dp.
- Lendo mais acima, a tela não se mexe: um botão conta o que chegou e volta ao fim. Uma resposta maior que a tela abre no
  começo dela. "respondendo" aparece onde a resposta vai entrar, num lugar reservado, para nada pular.
- A conexão só aparece quando falta: "Sem conexão" depois de 3 s sem conseguir, e fica até voltar. Tentativa não aparece,
  porque um texto que troca em menos de 1 s só distrai. "enviando" segue o mesmo princípio: só depois de 1 s.
- O aviso da barra do topo fica ao lado do título, nunca embaixo: a barra não muda de altura.
- Anexo no balão tem 4 dp de margem dos quatro lados e canto de 8 dp, que acompanha o de 12 dp do balão. Só texto usa
  12 por 7 dp, porque a linha já traz espaço em cima e embaixo.
- Poucas animações, e só para mostrar o que mudou: status surge e some (200 e 120 ms), mensagem nova surge enquanto as de
  cima abrem espaço (as que acumularam aparecem todas de uma vez, sem animar), e as configurações deslizam por cima do chat, que fica parado (300 ms; 250 na volta). O campo e a
  gravação trocam com fade, e a foto que chega surge sobre o cinza que guardava o lugar. Nada de efeito sem função: o
  microfone vira "enviar" e "tocar" vira "pausar" sem animação, porque acontecem a toda hora. "Remover animações" do Android desliga todas, sem código nosso.
- O chat continua montado por baixo das configurações: não perde o rascunho nem o ponto da leitura, e a volta não o desenha
  de novo.
- Desempenho: o app de desenvolvimento é compilado como o das pessoas (R8 ligado, sem depuração), para que o teste na mão
  valha. Sem ofuscar: o código é aberto e o erro no logcat fica legível. Fotos são lidas no tamanho em que aparecem, e o
  que anima sem parar é lido ao desenhar (`graphicsLayer`), não ao compor. Para comparar versões, use no celular
  `dumpsys gfxinfo` com 1000 mensagens e fotos de 12 MP, depois de `cmd package compile -m speed`. Em 2026-12-24, o quadro mais
  lento (percentil 99) caiu de 73 para uns 24 ms ao trocar de tela, de 25 para uns 14 ao rolar e de 53 para uns 37 com
  mensagem nova; a memória, de 177 para uns 55 MB. A seleção de texto em cada mensagem não custa nada mensurável.
  Em 2026-12-25, com 5.000 mensagens: montar a lista a cada mensagem nova, uns 4 ms; ler o histórico ao abrir, uns 80 ms
  de uma abertura de 400 a 700 ms. Por isso o histórico não é paginado nem lido fora da tela, e o app não tem baseline
  profile próprio (sem ganho mensurável).
- Links abrem ao tocar e o texto se copia com toque longo.
- As mensagens do bot são Markdown (`Markdown.kt`, 2026-12-28): `commonmark-java` interpreta e nós desenhamos em Compose, na hora,
  para a altura da mensagem já nascer certa. Uma biblioteca que também desenha ficou de fora: mais peso, e o visual seria o
  dela. O que as pessoas escrevem aparece como veio. A notificação e o leitor de tela recebem o texto sem as marcas (`plain`).
  - Uma quebra de linha vale como quebra, ao contrário do Markdown. Quatro espaços no começo não viram código, e HTML é texto.
  - Só `http`, `https`, `mailto` e `tel` viram link; outro destino aparece escrito ao lado. Imagem de fora vira link e nunca é
    carregada: o endereço pode avisar quem a mandou de que alguém leu.
  - Bloco de código quebra a linha, porque quase sempre é uma mensagem para copiar. Na tabela, as colunas largas quebram a
    linha primeiro; só se ainda não couber ela rola para o lado.
- Leitor de tela: cada mensagem é lida inteira (quem, hora, texto), e a que chega é anunciada.
- Leitura do QR Code pelo leitor do Google Play Services (`play-services-code-scanner`): a tela da câmera é dele, e o
  app não pede permissão de câmera nem guarda imagem. O Play Services já é exigido pelo FCM. O módulo baixa junto com
  o app (`barcode_ui` no manifesto). Uma tela de câmera própria (CameraX com ML Kit) ficou de fora: mais código e
  permissão de câmera para uma tela que a pessoa usa uma vez.
- Entrada: o campo "Seu nome", o campo "Link de pareamento" (o link que `bot pair` mostra em texto, para quando a
  câmera não lê) e um botão só: "Ler o QR Code" com o campo do link vazio, "Entrar" quando ele tem algo.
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
produção numa conta pessoal criada depois de 13/11/2023. É o único jeito de instalar, e a Play Store atualiza o app
sozinha.

- O Google guarda a chave que assina o app. Aqui fica só a de envio, em `~/.android/bot-upload.keystore`, com a senha em
  `~/.gradle/gradle.properties` (0600). O dono tem uma cópia no Bitwarden (skill `vm-ops`, "Máquina nova");
  perdida mesmo assim, pede-se outra no Play Console.
- O primeiro pacote (AAB, `bundleRelease`) sobe pela mão do dono no Play Console: a API só aceita um app que já tem um.
- Os seguintes vão com `deploy/app.sh`, só quando o app muda: confere, compila e envia pela API (`server/scripts/play.ts`), e a
  Play Store atualiza os celulares. `deploy/app.sh --validate` só pergunta ao Google se
  ele aceitaria. A chave é de uma conta de serviço só para isso, em `~/.config/bot/play.json` (0600), fora da produção.
- Versão em semver, escolhida por quem muda o app: `appVersion`, em `app/build.gradle.kts`. Aumente-a no commit que vai
  ser enviado: o último número para correção, o do meio para novidade, o primeiro para uma mudança grande. O número inteiro que
  o Google exige sai dela, e cada envio deixa a tag `app-v<versão>`.

## Conexão

- WebSocket para um hostname no Cloudflare Tunnel. A VM só faz conexões de saída.
- Sem Cloudflare Access na frente. Há uma regra de rate limiting por IP. O Bot Fight Mode da zona segue ligado; se ele
  barrar o app, reavaliar.
- O endereço não vai no código do app: vem no QR Code do pareamento, junto com a chave pública do servidor.
- A Cloudflare fecha conexões de vez em quando. O app reconecta e pede o que falta a partir do último `seq` recebido
  (`after` no handshake ou `sync`).

## Quem pode entrar

- Cada aparelho gera um par X25519, a chave estática Noise do app. Ela fica cifrada por uma chave AES do Android
  Keystore, que não sai do aparelho.
- Pareamento: a pessoa escreve o nome no app e lê um QR Code que `bot pair` mostra no terminal da VM. O QR traz o
  endereço, a chave pública da VM e o código de uso único; ninguém digita a chave. O app manda a chave pública dele e o
  nome dentro da sessão Noise, e o gateway grava a pessoa com esse nome. O nome é da pessoa, não do aparelho; muda
  depois pelas configurações.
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
- **Só o push gera notificação.** O app fecha a conexão ao sair da tela, então nada chega pelo WebSocket em segundo plano.
  Uma notificação por mensagem (id igual ao `seq`); abrir o app apaga todas e o `sync` traz as mensagens.
- **A mensagem vai cifrada no push** (formato na skill `app-protocol`), em vez de um aviso vazio: a
  [documentação](https://firebase.google.com/docs/cloud-messaging/android-message-priority) recomenda mostrar a notificação
  logo em `onMessageReceived`, sem ir à rede antes.
- FCM pela API HTTP v1, chamada direto (`server/src/push.ts`), sem firebase-admin.
- O endereço do aparelho é o Firebase Installation ID (`onRegistered`, com `firebase_messaging_installation_id_enabled` no
  manifesto). O `getToken`/`onNewToken` antigo foi descontinuado na versão 25.1; o lint ainda o pede, por isso o
  `@SuppressLint`.
- Sem permissão de notificar, o app manda `token: null` e a VM não manda push: push de alta prioridade que não aparece
  rebaixa o app. A permissão é pedida uma vez, ao abrir o chat; depois, só nas configurações do Android.
- A API [`android_v2`](https://firebase.google.com/docs/cloud-messaging/send/v2-api) ficou de fora: em dez/2026 é prévia, e o
  SDK dela vem num zip, fora do repositório do Google.
- `app/google-services.json` é o projeto Firebase da instalação, fora do git, com `dev.malbq.bot` e `dev.malbq.bot.dev`. Sem ele
  o app compila, sem push; o `deploy/app.sh` exige.
