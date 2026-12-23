# bot

Um agente de IA persistente para um chat em grupo pequeno. As pessoas conversam com ele por um app
próprio; ele responde a toda mensagem, lembra de tudo o que já foi dito e cria lembretes que disparam na hora
marcada, mesmo depois de um reinício.

Este repositório tem o backend, que roda numa VM pequena, e o app Android, que está começando.

> Estado: experimental e de uso pessoal. O backend está escrito e testado, mas ainda não tem uso real.

## Como funciona

A VM não abre nenhuma porta: o app chega por um Cloudflare Tunnel, que é uma conexão de saída da própria VM. A
criptografia é de ponta a ponta entre o app e a VM (Noise IK sobre WebSocket), então a Cloudflare só vê bytes
cifrados.

```mermaid
flowchart TB
  app["App Android<br/>chave do aparelho no Keystore"]
  tunnel["Cloudflare Tunnel<br/>só vê dados cifrados"]
  modelo["API do modelo<br/>assinatura do ChatGPT"]
  fcm["Google FCM<br/>acorda o app fechado"]
  subgraph vm["VM · nenhuma porta aberta · SSH só pela VPN"]
    gateway["Gateway<br/>WebSocket + Noise IK<br/>log e confirmação por aparelho"]
    nucleo["Núcleo pi-durable<br/>fila, turnos, ferramentas,<br/>retomada"]
    agenda["Lembretes<br/>tabela e timer próprios"]
    memoria["Extensão de memória<br/>view de resumos, zoom, busca por data"]
    sqlite[("SQLite<br/>transcript, log do chat, memória")]
  end
  app <-->|WebSocket com Noise| tunnel <--> gateway
  gateway -->|só para quem não confirmou| fcm -->|a mensagem, cifrada| app
  gateway <--> nucleo <--> memoria
  gateway <--> sqlite
  nucleo <--> sqlite
  agenda <--> sqlite
  agenda -->|na hora marcada| gateway
  memoria --> sqlite
  nucleo -->|respostas| modelo
  memoria -->|resumos| modelo
```

Quando alguém manda uma mensagem:

1. O app a envia pela sessão Noise. O gateway sabe quem escreveu pela chave do aparelho, sem senha nem conta.
2. O gateway grava a mensagem num log com número de sequência e a repassa aos outros aparelhos: pelo WebSocket, para
   quem está conectado; por push, para quem não está ou não confirma o recebimento em 10 segundos.
3. O núcleo ([pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable)) recebe a mensagem. O id da
   mensagem evita resposta duplicada quando há reenvio. O que chega enquanto o bot responde entra na mesma resposta.
4. A resposta volta ao log e é entregue como qualquer outra mensagem.

Tudo é durável: se o processo cair no meio de uma resposta, ela é retomada quando ele volta.

### Memória

O modelo nunca recebe o histórico inteiro. Cada chamada leva o prompt do sistema, uma *view* de resumos e as
mensagens recentes inteiras. A memória segue a ideia do UniiChat:

- cada mensagem que sai da janela recente vira uma linha curta, com o autor;
- linhas antigas são fundidas, duas a duas, numa árvore de resumos;
- a view nunca passa de um terço do contexto.

Nada é apagado. O modelo pode abrir um resumo para ver as linhas originais ou buscar por data.

```mermaid
flowchart LR
  msg["Mensagem nova<br/>com o autor"] --> transcript["Transcript<br/>tudo, nunca apagado"]
  msg --> log["Log do chat<br/>entrega aos aparelhos"]
  transcript --> linhas["Linhas<br/>até 512 bytes, com autor"] --> arvore["Árvore de resumos<br/>fundidos só no teto"]
  linhas --> view["View<br/>até um terço do contexto"]
  arvore --> view
  transcript -->|janela recente| recentes["Mensagens recentes<br/>inteiras"]
  view --> modelo["Modelo"]
  recentes --> modelo
```

A view só muda numa compactação: quando o contexto enche ou depois de 30 minutos sem conversa, quando o cache do prompt já
venceu. Por isso, enquanto as pessoas conversam, o cache quase sempre continua valendo.

### Medidas

O servidor mede a si mesmo no próprio banco: tokens, cache, custo equivalente e duração de cada chamada ao modelo,
tempo de espera por resposta, compactações da memória, ferramentas, erros e o uso da assinatura. São só números e
identificadores, nunca o texto das mensagens. `bot stats` mostra o resumo.

### Instruções e lembretes

O chat é um só, com todas as pessoas. Duas coisas ficam fora da conversa, em tabelas próprias:

- **Instruções do grupo:** um texto comum que vai no prompt do sistema, como um `AGENTS.md` do bot. Qualquer pessoa edita
  pelo app, e o bot também edita quando alguém pede no chat ("lembra disso sempre"). Nunca vira resumo.
- **Lembretes:** disparam na hora marcada, ou assim que o serviço volta, se ele estava fora do ar.

## Requisitos

- Linux com Node.js 24 (no mínimo 22.19). O TypeScript roda direto, sem build.
- Uma assinatura do ChatGPT. O modelo é acessado pelo login da conta, com o provider `openai-codex` do
  [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai); não há chave de API.
- Para acesso de fora: um Cloudflare Tunnel (`cloudflared`). Para notificações: um projeto Firebase, com
  a chave da conta de serviço em `fcm.json`, na pasta de dados, e o `google-services.json` em `app/`.

## Rodando

```sh
cd server
npm install
npm run check          # lint, tipos e testes (de ponta a ponta, com um modelo falso)
BOT_DATA=./data npm start
```

Configuração por variáveis de ambiente:

| Variável | Padrão | Para quê |
| --- | --- | --- |
| `BOT_DATA` | `/var/lib/bot` | Pasta do banco, do token da assinatura e da chave Noise do servidor |
| `BOT_LISTEN` | `127.0.0.1:8787` | Endereço do WebSocket |
| `BOT_MODEL` | `openai-codex/gpt-6.3-astra` | Modelo das respostas (os testes automáticos com o modelo real usam sempre o gpt-6-luna) |
| `BOT_COMPACTOR_MODEL` | `openai-codex/gpt-6.2-sol` | Modelo dos resumos |
| `BOT_THINKING` | `medium` | Nível de raciocínio |
| `BOT_FILES` | nenhuma | Pasta de arquivos que o bot lê e organiza (o Dropbox); sem ela, o bot não tem ferramentas de arquivo |
| `BOT_FILES_USER` | nenhum | Usuário do Linux com que as ferramentas de arquivo rodam (pelo `sudo`); sem ele, o do serviço |
| `BOT_PUBLIC_URL` | nenhum | Endereço do WebSocket visto de fora (`wss://…`), que vai no QR Code de pareamento |

Administração pelo CLI `bot` (`npm run cli -- <comando>`), com as mesmas variáveis:

| Comando | O que faz |
| --- | --- |
| `bot login` / `bot logout` | Entra ou sai da conta do ChatGPT (código de aparelho) |
| `bot service add <nome>` | Liga um servidor MCP ao bot: pergunta o endereço e o token, sem mostrá-lo, ou entra pelo navegador. Se já existe, troca só o token ou o login |
| `bot service list` | Lista os serviços ligados, sem os tokens |
| `bot service tools <nome>` | Lista as ferramentas do serviço e marca as que o bot pode usar |
| `bot service allow <nome> <…>` | Troca as ferramentas que o bot pode usar |
| `bot service about <nome> '<texto>'` | Troca a descrição do serviço, que o bot lê em toda resposta |
| `bot service remove <nome>` | Desliga o serviço e apaga o token |
| `bot pair [pessoa]` | Mostra o QR Code de pareamento (uso único, 10 minutos): para alguém novo, ou para outro aparelho da pessoa |
| `bot app` | Mostra o QR Code para baixar o app, que vale 1 hora (o app vai para o servidor pelo `deploy/app.sh`) |
| `bot devices` / `bot revoke <id>` | Lista as pessoas e os aparelhos, ou revoga um aparelho |
| `bot backup key` / `bot backup` | Cria a chave do backup, ou guarda uma cópia cifrada na pasta de arquivos (o serviço faz isso todo dia) |
| `bot stats [dias]` | Uso e qualidade nos últimos dias (padrão: 7) |

Enquanto o app não existe, dá para conversar pelo terminal, com o serviço rodando: gere um código com `bot pair`
e rode `npm run chat -- ana <código>` (nas próximas vezes, sem o código).

## Estrutura

```
server/
  src/main.ts        serviço: núcleo + gateway
  src/cli.ts         CLI de administração
  src/core.ts        núcleo pi-durable: entrada, respostas, prompt
  src/reminders.ts   lembretes; src/instructions.ts cuida das instruções do grupo
  src/memory/        memória em árvore de resumos
  src/gateway.ts     WebSocket + Noise, sync, push
  src/push.ts        notificações pelo Firebase
  src/protocol.ts    mensagens entre app e servidor
  src/noise.ts       Noise_IK_25519_ChaChaPoly_SHA256 (e K, no push) com node:crypto
  src/obs.ts         medidas; src/stats.ts monta o resumo do bot stats
  src/chatlog.ts     log, pessoas, aparelhos, pareamento
  scripts/chat.ts    cliente de chat no terminal, para testes
  test/              testes (node --test)
app/                 app Android em Kotlin com Compose
deploy/              serviço systemd, deploy com testes e volta automática
AGENTS.md            regras e contexto para agentes de código
.agents/skills/      documentação detalhada: protocolo, núcleo, arquitetura, app, operação
TODO.md              o que está em aberto
```

O protocolo entre app e servidor está em
[`.agents/skills/app-protocol/SKILL.md`](.agents/skills/app-protocol/SKILL.md). As decisões de desenho e as
alternativas avaliadas estão em [`.agents/skills/architecture/SKILL.md`](.agents/skills/architecture/SKILL.md).
