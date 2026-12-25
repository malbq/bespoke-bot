# Bot

Chat em grupo com um agente persistente (pi-durable) que responde a todos. O backend (`server/`: núcleo pi-durable e
gateway Noise sobre WebSocket) e o app Android (`app/`) são feitos nesta VM, que também roda a produção.

O código vai ser aberto: nada de segredo, token ou dado pessoal em arquivo versionado. Visão geral para humanos no
`README.md`; decisões e detalhes nas skills; o que está em aberto no `TODO.md`.

Os dados desta instalação (máquinas, rede, contas, pessoas) ficam no arquivo importado abaixo, fora do git. Nada dele vai
para arquivo versionado nem para mensagem de commit. O Claude Code só o lê por causa deste import.

@AGENTS.local.md

## Regras do projeto

- Responder em português.
- Registrar decisões sozinho, sem perguntar: na skill certa (ou aqui, se valer para toda conversa), tirando o item
  do `TODO.md`.
- Não terminar respostas perguntando o que foi decidido.
- Pedir logins e chaves (Cloudflare, Firebase) em vez de inventar. Nunca pedir token no chat: o token só
  existe no arquivo de credenciais (0600).
- Modelos: gpt-6.3-astra nas respostas do app (o único da assinatura que recebe áudio), gpt-6.2-sol nos resumos da
  memória e gpt-6-luna em todo teste automático com o modelo real, para limitar o gasto da assinatura.
- O código é aberto: escreva cada commit como público. Todo commit vai para o GitHub (o deploy envia).
- Perguntar antes de gastar dinheiro ou expor algo para fora (hostname público, Tunnel, regra de WAF).
- Há um chat só, com todas as pessoas. O bot responde a toda mensagem, de qualquer pessoa, sem menção. Nada de chat
  privado. Vários chats, chats especializados e ramificações são só uma ideia: não deixe nada pronto para eles.
- Não construir para um uso que ainda não existe: o ponto de partida é o mais simples que atende o que foi pedido. Se
  dá para não fazer algo e ter o mesmo resultado, não faça.
- Horários: ISO 8601 com `Z` ou deslocamento em toda comunicação (app, modelo, saída do CLI); timestamp UTC no banco.
  Sem fuso configurado; a hora local é assunto da tela do app.
- Em inglês: comandos do CLI `bot`, nomes e parâmetros das ferramentas do bot. Os textos para pessoas e para o modelo
  seguem em português.
- Rode você tudo o que der (instalar, testar, publicar, ler logs, gerar códigos) e peça só o que depende do dono do
  projeto, com uma ação simples.
- Esta VM é desenvolvimento, teste e produção ao mesmo tempo. Desenvolva em `~/bot`; a produção só muda por
  `deploy/deploy.sh`. Testes nunca usam o banco, a chave nem a porta da produção.
- O app também é feito aqui, sem emulador nem Android Studio: os testes na tela são num celular de verdade, pelo `adb`.
- Modelo e nível de raciocínio se mudam só na VM (`bot.env`), nunca pelo app.
- Lembretes e instruções do grupo são código nosso: não dependem do pi-durable, que pode ser trocado.
- O sistema deve ser observável: toda mudança relevante no núcleo ou na memória registra o que for preciso para
  avaliar custo, qualidade, cache e compactação.

## Onde está cada coisa

- `server/`: o backend. TypeScript rodando direto no Node 24 (sem build; imports com `.ts`).
  - `src/main.ts`: o serviço (`npm start`), processo sempre rodando.
  - `src/cli.ts`: o CLI `bot`, processo separado, rodado na mão.
  - `src/core.ts`: núcleo pi-durable.
  - `src/reminders.ts` e `src/instructions.ts`: lembretes; instruções do grupo, no prompt.
  - `src/gateway.ts` e `src/noise.ts`: protocolo do app; `src/push.ts`: notificações, pelo Firebase.
  - `src/chatlog.ts`, `src/db.ts` e `src/memory/`: log, banco e memória.
  - `src/services.ts` e `src/service-login.ts`: serviços de fora, com o cofre dos segredos (`bot service`); login pelo navegador.
  - `src/backup.ts` e `src/download.ts`: backup cifrado (`bot backup`); link para baixar o app (`bot app`).
  - `src/google.ts`: login de conta de serviço, das notificações e do envio do app ao Google Play (`scripts/play.ts`).
  - `src/obs.ts` e `src/stats.ts`: medidas (tabelas `obs_*`) e o `bot stats`.
- `app/`: o app Android, em Kotlin com Compose. Usa o mesmo protocolo e os mesmos vetores de teste.
- `deploy/`: unidade do systemd, comando `bot`, deploy e teste com o modelo real.
- Documentação do pi-durable: `server/node_modules/@earendil-works/pi-durable/README.md`.

## Como trabalhar

O que uma ferramenta pode conferir não fica em texto. Ao corrigir um erro ou receber uma correção, impeça que ele
volte com o primeiro destes que servir:

1. **Forma do código:** um tipo ou uma API em que o erro não compila. Exemplo: as mensagens em `src/protocol.ts`.
2. **Análise estática:** regra do compilador, do Biome ou de `test/architecture.test.ts` (dependências entre módulos,
   código morto, documentação completa). A mensagem da falha diz o que fazer.
3. **Teste:** de ponta a ponta vale muito mais que unitário. Comece por `test/e2e.test.ts` (serviço, `bot` e chat como
   programas de verdade) e desça a um módulo só para o que dali não se alcança ou fica lento. Para o que deve valer
   sempre, uma propriedade com casos aleatórios (`test/memory.test.ts`). Comece pelo teste que falha.
4. **Em produção:** uma medida em `obs_*` ou um erro relatado.
5. **Texto** aqui ou numa skill, só para o que exige julgamento. Se uma regra escrita passar a ser conferida, apague-a.

Apague código morto e padrões velhos em vez de explicá-los: o próximo agente copia o que encontrar.

```sh
cd server && npm run fix     # formata e corrige o que dá
cd server && npm run check   # lint, tipos e testes
cd app && ./gradlew check    # testes e lint do app
```

Ao terminar, mostre a prova: o resultado do comando, do teste ou do `bot stats`, não só a descrição da mudança.

O modelo real gasta a assinatura. No dia a dia, use só o `npm run check`, que não o chama. Junte várias mudanças num
deploy só: é ele que faz a avaliação com o modelo (casos fixos), e só se mudou algo que o modelo recebe, no máximo 3 vezes
por dia. Não rode `deploy/eval.sh`, `deploy/live-test.sh` nem `--force` por conta própria. Transforme cada erro de
comportamento do bot num caso novo.

`deploy/deploy.sh` repete tudo numa cópia limpa do commit, procura dados pessoais e publica. `deploy/live-test.sh`
confere o modelo real num banco temporário. O `deploy/check-private.sh` também roda antes de cada `git push`; num clone
novo, ligue com `git config core.hooksPath .githooks` e crie o `.private-terms` (uma expressão regular por linha, com os
nomes, máquinas e endereços que não podem sair; fica fora do git).

## Skills (`.agents/skills/`)

- `app-protocol`: protocolo entre app e VM (Noise, handshake, mensagens, limites, pareamento).
- `backend-core`: núcleo, memória, entrega, lembretes, instruções do grupo, compactação, observabilidade, notas da API
  do pi-durable, padrões de teste.
- `architecture`: arquitetura e o porquê das escolhas (backend, memória, infraestrutura), riscos e fontes.
- `android-app`: decisões do app Android (Kotlin, distribuição, Keystore, noise-java, FCM).
- `vm-ops`: a VM, acesso, deploy e produção, CLI `bot`, configuração, login do ChatGPT.
