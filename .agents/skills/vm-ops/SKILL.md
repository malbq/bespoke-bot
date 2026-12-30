---
name: vm-ops
description: Operação da VM `bot` (acesso, o que está instalado), o serviço do bot em produção, o deploy e os testes na mesma máquina, o CLI `bot` (login, pareamento, aparelhos), variáveis de ambiente e caminhos de dados. Use ao instalar, configurar, rodar ou depurar o serviço, ou ao mexer em server/src/main.ts, cli.ts, config.ts, credentials.ts, keys.ts ou models.ts.
---

# Operação da VM e do serviço

## A VM

- Debian 13, com 4 vCPUs, 8 GiB de RAM e 20 GiB de disco, por causa da compilação do app; só o bot roda com 2 vCPUs e
  1,5 GiB. O Dropbox pede mais disco.
- Disco maior: no host, `incus config device override <remote>:bot root size=<N>GiB` (ou `device set`, se o `root` já
  for da instância); dentro da VM, `sudo growpart /dev/sda 2 && sudo resize2fs /dev/sda2`.
- Dropbox: cliente oficial sem tela, no serviço `dropbox` (unidade em `/etc/systemd/system`, fora do deploy), usuário
  `dropbox`, pasta `/var/lib/dropbox/Dropbox`, `UMask=0007`. As pastas têm setgid (`g+s`), para tudo o que se cria nelas
  ser do grupo `dropbox`. Ele mesmo se atualiza.
  Estado e pastas excluídas: `sudo -u dropbox HOME=/var/lib/dropbox dropbox status` (e `exclude`). Login novo: o link
  aparece em `journalctl -u dropbox`.
- As ferramentas de arquivo do bot rodam como `botfiles` (usuário de sistema, nos grupos `dropbox` e `botd`), pelo `sudo`:
  `/etc/sudoers.d/bot-files` deixa o `botd` rodar comandos só como ele. Por isso a unidade não tem `NoNewPrivileges`.
  O `botfiles` lê e altera o Dropbox. Em `/var/lib/bot` (0710), o grupo `botd` só atravessa a pasta: lê os anexos em
  `chat-files` (0750 e 0640) e não lista nem lê o resto (0600). A unidade do bot abre só o Dropbox para escrita
  (`ReadWritePaths`).
- O cliente cria pastas 2750 e arquivos 640: o grupo lê e não altera, e nem o umask nem uma ACL padrão acrescentam a
  permissão. Por isso o bot não usa a pasta direto: `srv-dropbox.mount` (em `/etc/systemd/system`, fora do deploy) a
  monta também em `/srv/dropbox`, trocando os donos (`X-mount.idmap=u:<uid do dropbox>:<uid do botfiles>:1 g:0:0:65536`),
  e a unidade do bot põe essa vista no lugar da pasta (`BindPaths`). O bot vê como dele o que é do `dropbox`, e o que ele
  cria sai no disco como do `dropbox`; o login do cliente segue fora do alcance dele. Nunca use `chown` ali: no disco,
  tudo é do `dropbox`, menos o backup, e o que for de outro usuário o bot não altera. Conferir:
  `sudo find /var/lib/dropbox/Dropbox ! -user dropbox` só mostra `.bespoke-bot`.
- SSH só por uma VPN; nenhuma porta aberta para a internet.
- Uma ACL do Incus na placa da VM rejeita toda rede privada (a local, a da VPN, as outras instâncias), menos o celular de
  teste. Se o IP dele mudar, a ACL precisa mudar no host. Nela, um `reject` vence qualquer `allow`: a exceção é um
  buraco nas faixas rejeitadas. Para ver se um IP está bloqueado: `ping -t 1 <ip>` sem resposta do gateway.
- O usuário `dev` (com sudo) desenvolve em `~/bot`.
- `adb`: o servidor dele (127.0.0.1:5037) obedece a qualquer usuário local e controla o celular do dono. O
  `/etc/nftables.conf` (serviço `nftables`, fora do deploy) só deixa o `dev` chegar a ele; sem isso, o bash do bot
  chegaria. Conferir: `sudo -u botfiles bash -c '</dev/tcp/127.0.0.1/5037'` tem de falhar com o `adb` rodando.
- Claude Code: `~/.claude/settings.json` roda `server/scripts/phone-guard.ts` antes de cada comando (gancho `PreToolUse`,
  `Bash`). Ele recusa o que mexeria no celular do dono além do app de desenvolvimento. Num clone novo, ligue de novo.
- Instalado: Node 24 (NodeSource), cloudflared (repositório da Cloudflare), sqlite3, build-essential, git,
  unattended-upgrades, nftables, JDK 21 e o Android SDK (skill `android-app`).

## Processos

- **Serviço**: `server/src/main.ts` (`npm start`), que fica sempre rodando.
  - Na partida, valida os modelos e avisa se ninguém fez login ("os runs falham até alguém rodar `bot login`").
  - Abre núcleo e gateway e chama `recover()`.
  - SIGTERM e SIGINT fecham limpo, com 10 s até forçar.
  - Se o storage falhar (`harness.closed`), sai com código 1 para o systemd reiniciar.
- **CLI `bot`**: `server/src/cli.ts` (`bin` no package.json; `npm run cli -- <cmd>`). É outro processo, rodado na
  mão. Abre o mesmo SQLite, nunca o Harness. Comandos em inglês, saída em português:
  - `login`: "Sign in with ChatGPT" (provider `openai`). O navegador volta para a porta 1455 da máquina em que ele está;
    sem túnel até a VM, cola-se no terminal o endereço em que ele parou;
  - `logout`;
  - `service add|list|tools|allow|about|remove`: os servidores MCP do bot, com o segredo de cada um (`src/services.ts`). O
    `add` pergunta tudo no terminal, sem eco no segredo, e confere antes de gravar: se a entrada nova for recusada, nada muda.
    Se o servidor tem login, o token vazio entra pelo navegador: com um código para confirmar em qualquer aparelho ou, sem
    isso, colando no terminal o endereço em que o navegador parou (no Google, com o ID e a chave de um cliente do tipo "app
    para computador").
    O `tools` também atualiza o que o bot sabe das ferramentas liberadas. Tudo vale na hora, sem reiniciar;
  - `pair [pessoa]`: QR Code de pareamento (formato na skill `app-protocol`), com um código de 8 dígitos válido por
    10 min. Sem argumento, para alguém novo; com nome ou id, para outro aparelho da pessoa. Desenha o QR com o
    `qrencode` (apt) e precisa de `BOT_PUBLIC_URL`; sem eles, mostra o link ou só o código;
  - `backup`: abaixo, em "Backup";
  - `devices`: pessoas, com id e nome, e os aparelhos de cada uma;
  - `revoke <id>`: o gateway derruba a conexão no próximo ping;
  - `stats [dias]`: medidas dos últimos dias (padrão 7); ver "Observabilidade" na skill `backend-core`;
  - `help`.

## Configuração (`src/config.ts`)

| Variável | Padrão |
| --- | --- |
| `BOT_DATA` | /var/lib/bot (pasta de `bot.sqlite`, `credentials.json`, `noise.key` e `fcm.json`) |
| `BOT_LISTEN` | 127.0.0.1:8787 |
| `BOT_MODEL` | openai/gpt-6.3-astra; a avaliação e o `live-test` usam sempre o gpt-6-luna (`TEST_MODEL`) |
| `BOT_COMPACTOR_MODEL` | openai/gpt-6.2-sol |
| `BOT_THINKING` | medium |
| `BOT_FILES` | nenhuma; em produção, `/var/lib/dropbox/Dropbox` |
| `BOT_FILES_USER` | nenhum; em produção, `botfiles` |
| `BOT_PUBLIC_URL` | nenhum; em produção, `wss://` e o hostname do túnel |

## Credenciais e chave

- `src/credentials.ts` é só código (`FileCredentialStore`). O token fica em JSON em `credentials.json`:
  - modo 0600, gravação atômica (tmp `wx`, fsync, rename);
  - trava entre processos em `<arquivo>.lock` (open `wx`; com mais de 60 s, é considerada abandonada);
  - a trava existe porque o `bot login` e o serviço, que renova o token, gravam o mesmo arquivo.
- O mesmo arquivo é o cofre dos serviços de fora: `service:<nome>`, com o segredo (ou os tokens do login) em `key` e o
  resto em `env`. O serviço observa o arquivo e troca as ferramentas do bot quando ele muda. A renovação de um login usa uma trava própria, `<arquivo>.<nome>.lock`. O
  `botfiles`, usuário do bash do bot, não lê o arquivo nem o ambiente do serviço (o `sudo` limpa as variáveis).
- Nunca peça o token no chat: quem tem o segredo roda `bot service add` na VM.
- `src/models.ts`: só o provider `openai`, e dele só o login da assinatura: sem isso, uma `OPENAI_API_KEY` no ambiente
  passaria a ser cobrada. O id da instalação que a OpenAI pede sai do `/etc/machine-id`, embaralhado.
- `src/keys.ts`: chave estática Noise, 32 bytes crus, 0600, criada no primeiro uso.

## Produção e desenvolvimento na mesma VM

| | Produção | Desenvolvimento e testes |
| --- | --- | --- |
| Código | `/srv/bot/current`, link para `/srv/bot/releases/<data>-<commit>` | `~/bot` |
| Usuário | `botd` (sistema, sem shell) | `dev` |
| Dados | `/var/lib/bot` (0710): banco, chave, credenciais, `backups/`, `chat-files/` | pastas temporárias |
| Porta | 127.0.0.1:8787 | porta livre qualquer |
| Configuração | `/etc/bot/bot.env` (640, `NOME=valor`) | variáveis do próprio teste |

O `dev` não lê os dados do `botd` sem `sudo`, então um teste com os padrões errados falha em vez de tocar a
produção. A unidade `bot.service` dá prioridade de CPU e memória à produção.

- **Publicar:** `deploy/deploy.sh`, com tudo commitado. Também instala do zero. Em ordem:
  1. procura segredos e dados pessoais (`deploy/check-private.sh`), extrai o commit numa pasta limpa e roda lint,
     tipos e testes (se algo falhar, para aqui);
  2. avalia com o modelo real, se for preciso (abaixo); se reprovar, para aqui;
  3. copia o banco para `/var/lib/bot/backups`;
  4. troca o link, reinicia e espera o `bot up`;
  5. se não subir, volta o código para a versão anterior. O banco não volta sozinho.

  A interrupção é só a do reinício; mensagens no meio são retomadas. Ficam 3 versões e 5 cópias do banco.
- **GitHub:** o deploy envia o commit para `origin`. O `gh` e a chave SSH podem alcançar outros repositórios da
  conta: use-os só neste. Os commits usam o e-mail anônimo do GitHub. Sem CI no GitHub: a
  barreira é o deploy, que roda tudo numa cópia limpa.
- **Testar com o modelo real:** `deploy/live-test.sh ["pergunta"]`. Usa a versão publicada e o login da produção, num
  banco temporário. Gasta um pouco da assinatura.
- **Avaliação com o modelo real:** casos fixos com correção automática (`server/scripts/eval.ts`). O deploy a roda entre os
  testes e a troca de versão.
  - Só roda se mudou o que o modelo recebe (prompt, ferramentas, formato da mensagem, modelo) ou os casos. Para saber, monta
    um pedido com o provider falso e compara o hash com o da última aprovação (`eval-gate.ts`). O que muda só o resultado
    das ferramentas não conta: isso é dos testes comuns.
  - No máximo 3 vezes em 24 h, contando as de `deploy/eval.sh`. Passou disso, o deploy para; `--force` ignora o limite.
  - Cada caso roda uma vez; o que falha roda mais duas e só passa se acertar as duas.
  - Mostra o gasto no fim. O histórico fica em `/var/lib/bot/evals.json`.
  - `deploy/eval.sh` avalia o código local, com as mesmas regras, para experimentar um prompt antes do deploy.
- **Administrar:** `bot <comando>`, de qualquer pasta, age sobre a produção.
- **Logs e estado:** `journalctl -u bot`, `systemctl status bot`.
- **Notificações:** a chave da conta de serviço do Firebase fica em `/var/lib/bot/fcm.json` (0600, do `botd`), lida na partida.
  Trocar: gerar outra no console do Firebase (Configurações do projeto, Contas de serviço), instalar no lugar, reiniciar o
  `bot` e apagar a antiga no console. Por isso ela não entra no backup. O `bot stats` conta os envios e o que houve com eles.
- **Medidas:** `bot stats [dias]`. Para outras perguntas, consulte as tabelas `obs_*` com o `sqlite3` em modo só
  leitura: `sudo sqlite3 -readonly /var/lib/bot/bot.sqlite`.
- **Mudar configuração** (modelo e nível de raciocínio inclusive; o app não muda isso): editar `/etc/bot/bot.env` e `sudo systemctl restart bot`.
- **Login do ChatGPT:** o dono do projeto roda no computador dele `ssh -t -L 1455:127.0.0.1:1455 <VM> bot login` e
  abre o endereço que aparece. O túnel leva o navegador de volta à VM, então nada do login passa pelo chat.

## Backup

- Todo dia, pelo `bot-backup.timer`, `bot backup` guarda no Dropbox um arquivo só, `.bespoke-bot/data`, cifrado, com o banco,
  a chave Noise e os anexos do chat (`src/backup.ts`). Os nomes não dizem o que é, de propósito. Ele
  substitui o do dia anterior; os de antes estão no histórico de versões do Dropbox (30 dias nos planos pessoais).
- Vai inteiro todo dia, anexos também. Se eles pesarem (o `bot stats` mostra o tamanho), separe-os.
- Cifrado com o `age` (apt) para uma chave que só o dono tem: `bot backup key` a mostra uma vez, e ele a guarda. A VM fica
  com a parte pública (`backup.pub`): escreve, mas não lê. Sem ela, o timer não faz nada.
- O cliente do Dropbox só envia o que pode ler e escrever: sem isso, o `dropbox filestatus` diz `unsyncable`, e o status geral
  segue "Up to date". Por isso o grupo `dropbox` escreve na pasta. O bot lê o arquivo cifrado e não o altera nem apaga: na
  vista dele, o dono (`botd`) não existe.
- Os logins dos serviços e o do ChatGPT ficam de fora: os tokens se renovam, e uma cópia velha não serve. Depois de
  restaurar, refaça-os.
- Cada backup, ou a falha dele, aparece no `bot stats`.
- Restaurar, com o serviço parado: `age -d -i chave.txt data | tar -xz`; ponha `bot.sqlite`, `noise.key` e
  `chat-files` em `/var/lib/bot`, do `botd`, com 0600 (`chat-files`: 0750 nas pastas e 0640 nos arquivos).

## Máquina nova

- Os segredos de desenvolvimento ficam num item do Bitwarden do dono, que os baixa e copia à mão (decisão dele). Não vão
  para o Dropbox, nem cifrados, e não há script para guardá-los nem trazê-los.
- Etapas: usuário `dev`, login no GitHub, `git clone` em `~/bot`, `deploy/setup.sh` (programas, Android SDK,
  `local.properties`, `npm ci` e o gancho do git), os arquivos abaixo nos seus lugares, com 0600, e `deploy/app.sh --validate`.

  | Arquivo | Para quê | Se perder |
  | --- | --- | --- |
  | `~/.android/bot-upload.keystore` | chave de envio do app | gerar outra (alias `upload`) e pedir a troca no Play Console |
  | `~/.gradle/gradle.properties` | duas linhas: `botUploadKeystore=<caminho inteiro da keystore>` e `botUploadPassword=<senha>` | a senha se perde com a chave: trocar as duas |
  | `~/.config/bot/play.json` | conta de serviço que envia ao Google Play | gerar outra chave da mesma conta no Google Cloud e apagar a antiga |
  | `~/bot/app/google-services.json` | Firebase, para as notificações | baixar de novo no console do Firebase |
  | `~/bot/.private-terms` | termos que não podem sair; sem ele, o `git push` é recusado | refazer à mão |
  | `~/bot/AGENTS.local.md` | dados desta instalação | refazer à mão |

- Quando um deles mudar, avise o dono para atualizar o item. A senha nunca passa pelo chat.
- Refaça também o nome e o e-mail anônimo dos commits (`git config`) e, antes de ligar o celular, o gancho do `phone-guard`.
- Isso não traz a produção: banco e chave Noise vêm do backup, acima; `/etc/bot`, `fcm.json` e os logins se refazem.

## Endereço público (Cloudflare Tunnel)

- Serviço `bot-tunnel` (`deploy/bot-tunnel.service`, instalado pelo deploy quando existe o token). Túnel `bot`,
  gerenciado pela Cloudflare; token em `/etc/bot/tunnel.token` (0600, root). O conector é separado do bot: o deploy
  não o reinicia.
- O hostname não é segredo, mas fica **fora do repositório**. Está em `/etc/bot/public-host`. Ele leva só ao gateway
  (`http://127.0.0.1:8787`); qualquer outro nome cai em 404.
- Na zona há uma regra de rate limiting por IP para esse hostname: 20 pedidos de conexão em 10 s, bloqueio de 10 s.
- O Bot Fight Mode continua ligado, porque vale para a zona inteira. Só reavaliar se ele barrar
  o app de verdade.
- Conta e zona se administram pelo conector MCP da Cloudflare. Nunca traga o token para a conversa: gere um par RSA
  na VM e peça o token cifrado com a chave pública.
- Logs: `journalctl -u bot-tunnel`. Estado: `curl http://127.0.0.1:20241/ready`.
- Testes e2e não usam o endereço público: sobem um gateway próprio numa porta temporária. Um segundo hostname no mesmo
  túnel só se justifica para testar o app no celular contra uma versão de desenvolvimento.

## Conversar pelo terminal, sem o app

`server/scripts/chat.ts` fala o protocolo do app, com uma chave por pessoa ao lado do banco. Use com um serviço de
desenvolvimento, com `BOT_DATA` e `BOT_LISTEN` numa pasta e numa porta temporárias:
Com `BOT_URL=wss://…`, o cliente conecta
pelo endereço público. `npm start`, `npm run cli -- pair`, `npm run chat -- ana <código>`. Pare só o processo que você subiu, pelo PID.
