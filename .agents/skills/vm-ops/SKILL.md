---
name: vm-ops
description: Operação da VM `bot` (acesso, o que está instalado), o serviço do bot e o plano de systemd, o CLI `bot` (login, pareamento, aparelhos, chave), variáveis de ambiente e caminhos de dados. Use ao instalar, configurar, rodar ou depurar o serviço, ou ao mexer em server/src/main.ts, cli.ts, config.ts, credentials.ts, keys.ts ou models.ts.
---

# Operação da VM e do serviço

## A VM

- Debian 13 numa VM pequena: 2 vCPUs, 3 GiB de RAM e 20 GiB de disco bastam.
- SSH só por uma VPN; nenhuma porta aberta para a internet.
- O usuário `dev` (com sudo) desenvolve em `~/bot`.
- Instalado: Node 24 (NodeSource), cloudflared (repositório da Cloudflare), sqlite3, build-essential, git e
  unattended-upgrades.

## Processos

- **Serviço**: `server/src/main.ts` (`npm start`), que fica sempre rodando.
  - Na partida, valida os modelos e avisa se ninguém fez login ("os runs falham até alguém rodar `bot login`").
  - Abre núcleo e gateway e chama `recover()`.
  - SIGTERM e SIGINT fecham limpo, com 10 s até forçar.
  - Se o storage falhar (`harness.closed`), sai com código 1 para o systemd reiniciar.
- **CLI `bot`**: `server/src/cli.ts` (`bin` no package.json; `npm run cli -- <cmd>`). É outro processo, rodado na
  mão. Abre o mesmo SQLite, nunca o Harness. Comandos em inglês, saída em português:
  - `login`: login do ChatGPT por device code (provider `openai-codex`);
  - `logout`;
  - `pair <pessoa>`: código de pareamento de 8 dígitos, válido por 10 min;
  - `devices`;
  - `revoke <id>`: o gateway derruba a conexão no próximo ping;
  - `key`: chave pública Noise da VM, para o app;
  - `help`.

## Configuração (`src/config.ts`)

| Variável | Padrão |
| --- | --- |
| `BOT_NAME` | Bot (só o nome que o bot usa para si) |
| `BOT_TZ` | o fuso do sistema |
| `BOT_DB` | /var/lib/bot/bot.sqlite |
| `BOT_CREDENTIALS` | /var/lib/bot/credentials.json |
| `BOT_KEY` | /var/lib/bot/noise.key |
| `BOT_LISTEN` | 127.0.0.1:8787 |
| `BOT_MODEL` | openai-codex/gpt-6.2-sol |
| `BOT_COMPACTOR_MODEL` | openai-codex/gpt-6-luna |
| `BOT_THINKING` | medium |

## Credenciais e chave

- `src/credentials.ts` é só código (`FileCredentialStore`). O token fica em JSON em `BOT_CREDENTIALS`:
  - modo 0600, gravação atômica (tmp `wx`, fsync, rename);
  - trava entre processos em `<arquivo>.lock` (open `wx`; com mais de 60 s, é considerada abandonada);
  - a trava existe porque o `bot login` e o serviço, que renova o token, gravam o mesmo arquivo.
- Nunca peça o token no chat.
- `src/models.ts`: só o provider `openai-codex`. O pi-ai indica o "Sign in with ChatGPT" do provider `openai`, mas
  ele exige callback de navegador; device code só existe no `openai-codex`.
- `src/keys.ts`: chave estática Noise, 32 bytes crus, 0600, criada no primeiro uso.

## Plano de instalação (ainda não feito)

- Serviço systemd `bot` com usuário de sistema `botd`, separado do `dev`:
  - código em `/srv/bot`;
  - banco, chave e credenciais em `/var/lib/bot` (0700);
  - configuração em `/etc/bot/bot.env` (0600);
  - `Restart=always`.
- Wrapper `/usr/local/bin/bot` que roda o CLI como `botd`, com o mesmo env.
- Backup diário com `sqlite3 .backup` para fora da VM (destino a definir).
- Depois disso, `bot login`.
- Cloudflare Tunnel só com a conta, o hostname e o ok do dono do projeto.

## Teste rápido local

Rode o serviço com `BOT_DB`, `BOT_CREDENTIALS`, `BOT_KEY` e `BOT_LISTEN` apontando para o scratchpad (porta livre)
e o CLI com o mesmo env. Pare só o processo que você subiu, pelo PID.
