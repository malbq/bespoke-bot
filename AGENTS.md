# Bot (backend)

Chat em grupo com um agente persistente (pi-durable) que responde a todos. Esta VM roda só o backend: núcleo
pi-durable, gateway Noise sobre WebSocket e, depois, cloudflared. O app Android vai ficar neste mesmo repositório, em
`app/`, mas é feito em outra máquina.

O código vai ser aberto: nada de segredo, token ou dado pessoal em arquivo versionado. Visão geral para humanos no
`README.md`; decisões e detalhes nas skills; o que está em aberto no `TODO.md`.

Se existir `AGENTS.local.md`, leia-o antes de começar: tem os dados desta instalação (máquinas, rede, contas, pessoas).
Ele fica fora do git, e nada dele vai para arquivo versionado nem para mensagem de commit.

## Regras do projeto

- Responder em português.
- Registrar decisões sozinho, sem perguntar: na skill certa (ou aqui, se valer para toda conversa), tirando o item
  do `TODO.md`.
- Não terminar respostas perguntando o que foi decidido.
- Pedir logins e chaves (Cloudflare, Firebase) em vez de inventar. Nunca pedir token no chat: o token só
  existe no arquivo de credenciais (0600).
- Sem chave de API e sem Anthropic/Claude no bot: o modelo roda pela assinatura do ChatGPT
  (provider `openai-codex`).
- Na fase de testes, usar só o gpt-6-luna em tudo, para limitar o gasto da assinatura. O modelo de produção será
  escolhido com os dados da observabilidade e do monitoramento.
- O código é aberto: escreva cada commit como público. Todo commit vai para o GitHub (`git push`; o deploy também
  envia).
- Perguntar antes de gastar dinheiro ou expor algo para fora (hostname público, Tunnel, regra de WAF).
- Nada de chat privado. Hoje há um chat (`geral`), mas o sistema fica pronto para vários: chats especializados
  (com instruções próprias) e ramificações (fork de um chat a partir de uma mensagem). Toda pessoa pareada lê todos
  os chats. O bot responde a toda mensagem, de qualquer pessoa, sem menção.
- Comandos do CLI `bot` em inglês (as mensagens de saída seguem em português).
- Rode você tudo o que der (instalar, testar, publicar, ler logs, gerar códigos) e peça só o que depende do dono do
  projeto, com uma ação simples.
- Esta VM é desenvolvimento, teste e produção ao mesmo tempo. Desenvolva em `~/bot`; a produção só muda por
  `deploy/deploy.sh`. Testes nunca usam o banco, a chave nem a porta da produção.
- Esta VM fica só com o backend. Nada de Android SDK, Gradle ou emulador aqui; o app é feito em outra máquina.
- Chats são criados, ramificados e arquivados só pelo app (mensagens de administração no gateway), nunca pelo CLI.
- O sistema deve ser observável: toda mudança relevante no núcleo ou na memória registra o que for preciso para
  avaliar custo, qualidade, cache e compactação.
- Documentação do projeto: `README.md` (para humanos, com os diagramas Mermaid), este arquivo, as skills e o
  `TODO.md`. Sem CLAUDE.md, sem memória do Claude, sem arquivos de passagem.

## Onde está cada coisa

- `server/`: o backend. TypeScript rodando direto no Node 24 (sem build; imports com `.ts`).
  - `src/main.ts`: o serviço (`npm start`), processo sempre rodando.
  - `src/cli.ts`: o CLI `bot`, processo separado, rodado na mão.
  - `src/core.ts`: núcleo pi-durable.
  - `src/gateway.ts` e `src/noise.ts`: protocolo do app.
  - `src/chatlog.ts`, `src/db.ts` e `src/memory/`: log, banco e memória.
  - `src/obs.ts` e `src/stats.ts`: medidas (tabelas `obs_*`) e o `bot stats`.
- `app/`: o app Android (ainda não existe). Usa o mesmo protocolo e os mesmos vetores de teste.
- `deploy/`: unidade do systemd, comando `bot`, deploy e teste com o modelo real.
- Versões fixadas em `server/package.json`: pi-durable, pi-ai, chord e pi-schema 1.10.0; ws 8.23.4. A documentação
  do pi-durable está em `server/node_modules/@earendil-works/pi-durable/README.md`.

## Antes de commitar

```sh
cd server && npm run typecheck && npm test
```

Os testes usam o provider `faux` do pi-ai; nada chama modelo de verdade.

Depois do commit, `deploy/deploy.sh` testa de novo numa cópia limpa e publica. `deploy/live-test.sh` confere o modelo
real num banco temporário.

## Skills (`.agents/skills/`)

- `app-protocol`: protocolo entre app e VM (Noise, handshake, mensagens, limites, pareamento).
- `backend-core`: núcleo, chats e ramos, memória, entrega, lembretes, compactação, observabilidade, notas da API
  do pi-durable, padrões de teste.
- `architecture`: arquitetura e o porquê das escolhas (backend, memória, infraestrutura), riscos e fontes.
- `android-app`: decisões do app Android (Kotlin, distribuição, Keystore, noise-java, FCM).
- `vm-ops`: a VM, acesso, deploy e produção, CLI `bot`, configuração, login do ChatGPT.
