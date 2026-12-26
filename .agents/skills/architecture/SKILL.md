---
name: architecture
description: Arquitetura do bot e o porquê das escolhas. Cobre por que pi-durable e não opencode, Hermes, OpenClaw ou fx; o desenho da memória UniiChat (linhas, árvore, view, corte, tamanhos, o que o compactor preserva); a infraestrutura; os riscos conhecidos; e as fontes. Use antes de mudar uma decisão de desenho, para explicar por que algo é como é, ou ao mexer nos tamanhos da compactação.
---

# Arquitetura e decisões

## Resumo

O bot roda numa VM Debian. As pessoas do grupo conversam com ele por um app Android próprio, que
chega à VM por um Cloudflare Tunnel. Na VM:

- um gateway faz a criptografia e entrega as mensagens;
- um núcleo pi-durable guarda tudo em SQLite e monta o contexto com uma view de resumos, no estilo UniiChat, mais as
  mensagens recentes inteiras.

| Área | Escolha |
| --- | --- |
| Backend | pi-durable, com a versão fixada, no mesmo processo que o gateway. Node 24, TypeScript rodando direto, sem build. |
| Memória | A compactação do pi-durable fica ligada, mas o resumo é nosso (detalhes em Memória). |
| Chat | App Android nativo em Kotlin, sem Expo, distribuído pelo teste interno do Google Play. Cada aparelho tem uma chave. A conexão é WebSocket com Noise IK. Quem está offline recebe push pelo FCM. Ver a skill `android-app`. |
| Infraestrutura | VM pequena, nenhuma porta aberta, SSH só pela VPN, SQLite com backup diário. |

Sobre a memória: quando o contexto enche ou a conversa para por 30 minutos, o hook `beforeCompact` transforma as mensagens mais antigas em
linhas, funde resumos se a view passar do teto e devolve a view como resumo.

## Diagrama

Os diagramas (arquitetura e contexto do modelo) estão no `README.md`, em Mermaid. Mude-os lá quando o desenho mudar.

Caminho de uma mensagem:

1. O app manda a mensagem pela sessão Noise. O gateway decifra e sabe quem escreveu pela chave do aparelho.
2. O gateway grava a mensagem no log com um `seq` e a manda aos outros aparelhos: pelo WebSocket, para quem está
   online; por push do FCM, cifrado, para quem está offline; o app busca o que falta quando a pessoa o abre.
3. O núcleo recebe a mensagem com `submit`, tendo o id da mensagem como `requestId`, para um reenvio não virar
   duplicata.
4. Quando o contexto enche ou a conversa para por 30 minutos, o pi-durable chama o `beforeCompact`, e a memória troca as mensagens mais
   antigas pela view atualizada. Com `backgroundTokens`, a compactação começa um pouco antes do limite, em segundo
   plano, e a resposta não espera o compactor.
5. O hook `afterRun` grava a resposta no log, e o gateway a entrega como qualquer outra mensagem.

## Backend: por que pi + pi-durable

O pi deixa trocar o compaction por uma extensão, não carrega instruções de código por baixo e é leve. O pi-durable
acrescenta o que um bot de grupo precisa e o pi sozinho não tem:

- fila de mensagens;
- retomada depois de uma queda;
- lembretes que sobrevivem a reinício.

| Opção | Troca o compaction? | Bom para bot de grupo? | Por que ficou de fora |
| --- | --- | --- | --- |
| **pi + pi-durable** | Sim: `beforeCompact` devolve a nossa view | Sim: fila, `whenBusy`, `requestId`, retomada | Escolhida. É experimental; a API ainda muda |
| pi sozinho | Sim: `session_before_compact` e evento `context` | Parcial: o pi-chat é novo e se diz "slop" | Sem fila nem retomada |
| opencode 2.0 | Sim: hooks `compaction` e `context` no plugin V2 | Fraco: API gira em torno de pasta, worktree, revert | Feito para código; soma prompt de projeto e skills; pesado (~1,7 GB) |
| Hermes Agent | Sim: plugin `ContextEngine` | Sim: gateway para vários mensageiros | Python; MEMORY.md e USER.md dele seguem ativos |
| OpenClaw | Parcial, por cima do SDK do pi | Sim: mais de 20 canais | Muita coisa pronta para desligar |
| fx (Vercel) | Não: compacta sozinho em 80% | Não: sem API HTTP pública | Versão 0.0.x, agente de código |
| AI SDK / eve | Não: só ajusta `thresholdPercent` | Parcial | Laço e memória do zero |

Como o pi-durable entra:

- É uma biblioteca, não um servidor. Roda no mesmo processo do gateway (Node 24; o pi-durable pede 22.19+), com a
  versão 1.10.0 fixada.
- Toda mensagem, de qualquer pessoa, entra como `input` com `whenBusy: "steer"`, o autor junto e `requestId` = id da
  mensagem.
- `submission.wait()` devolve a resposta pronta, sem streaming. Respostas parciais (`pi.live`) foram descartadas.
- Lembretes **não** usam o timer durável do pi-durable (`sleepUntil`). Ele serve para uma tarefa esperar no meio do
  trabalho; agenda é outra coisa. A tabela e o timer são nossos, e continuam iguais se o pi-durable for trocado.
- Armazenamento: SQLite numa conexão só, com as tabelas `pi_`, `chat_` e `mem_` e um escritor só. O formato JSONL
  guarda todo o histórico na RAM, por isso ficou de fora.

O que o pi-durable **não** resolve:

- Não garante que um efeito externo aconteça uma vez só depois de uma queda. Ele só reexecuta ferramentas marcadas
  com `replay: "safe"`.
- Não autentica quem manda a mensagem; isso é trabalho do gateway.

## Memória: o modelo do UniiChat dentro da compactação

Em vez de resumir a conversa inteira quando ela enche:

- cada mensagem que sai da janela recente vira uma linha curta;
- linhas antigas viram resumos, cada vez de mais mensagens;
- a view nunca passa de um teto.

O OptMem usa a mesma árvore para notas; aqui ela vale para a conversa toda.

1. **Linhas.** Cada mensagem vira uma linha de até 512 bytes, com data, autor e texto. Isso vale também para chamadas
   de ferramenta e seus resultados. O texto completo fica no transcript.
2. **Árvore.** Duas linhas vizinhas antigas viram um resumo; dois resumos vizinhos viram outro acima. A árvore é
   binária, e cada nó sabe de quais linhas veio.
3. **View.** É o resumo que a compactação devolve: resumos de nível alto para o passado distante e linhas inteiras
   para o mais novo. Cresce até o teto e fica nele.
4. **Corte.** Acima do teto, pares de resumos irmãos são fundidos só até a view caber de novo (o UniiChat corta até a
   metade).
   - A prioridade é do par mais velho em relação ao próprio tamanho: a distância até o fim dividida pelo tamanho de
     cada resumo.
   - Em empate, vai o mais antigo.
   - Só irmãos do mesmo tamanho se juntam.
   - Quais pares se fundem não depende dos textos: a compactação decide tudo antes e escreve só os resumos que ficam (e os
     de cada 4 níveis, de que os de cima são escritos), 8 ao mesmo tempo. Uma compactação de cada vez.
5. **Compactor.** Uma mensagem que cabe em 512 bytes vira linha literal, sem modelo, e o autor não se perde.
   - Um modelo mais barato, com raciocínio, escreve só as linhas longas e os resumos.
   - Um resumo é escrito a partir das mensagens, não dos dois resumos de baixo: até 16 mensagens, lê as linhas; de 32 a
     256, os resumos de 16; e assim por diante, nunca mais de 16 textos.
   - Se ele falhar, o texto é cortado.
   - Uma linha que não começa com o nome do autor é descartada.
6. **Zoom.** O modelo tem ferramentas para abrir um resumo no que está logo embaixo (até 16 textos) e para buscar por data
   (`memory_date`), que mostra até 1.000 bytes de cada mensagem.

O que o modelo vê a cada chamada está no segundo diagrama do `README.md`. Há três registros:

- O log do chat só entrega mensagens aos aparelhos.
- O transcript guarda tudo o que o bot viu e fez.
- Linhas e árvore derivam do transcript e são o que a memória usa.

A view só muda numa compactação, então o cache do prompt vale de uma compactação até a próxima.

### Tamanhos

**Decidido (2026-12-22): o contexto tem três partes iguais** (`contextSizes` em `core.ts`). Sai de `[memória | mais
antigas | recentes]`; a compactação passa as mais antigas para a memória, e sobra `[memória nova | recentes]`.

| Item | Tamanho |
| --- | --- |
| Memória (teto da view) | 40K (120.000 bytes) |
| Mensagens mais antigas, as próximas a compactar (com o prompt do sistema e as ferramentas, poucos milhares) | 40K |
| Mensagens recentes, que ficam inteiras (`keepRecentTokens`) | 40K |
| A compactação começa, em segundo plano | 120K |
| Limite: acima dele, a resposta espera a compactação | 130K, ou 80% de uma janela menor |

A view é medida em bytes, a 3 por token. Como texto costuma dar de 3 a 4 bytes por token, a conta erra para mais, o que dá
margem, já que os tokenizadores diferem.

**Decidido (2026-12-22): o contexto é bem menor que a janela do modelo.** O chat é esporádico, e o cache do prompt só é
garantido por 30 minutos sem uso ([documentação](https://developers.openai.com/api/docs/guides/prompt-caching)): a
resposta que vem depois disso paga o contexto inteiro. O detalhe antigo continua acessível pelo zoom.

**Decidido (2026-12-22): compactar também na pausa, 30 minutos depois da última resposta.** O cache já venceu, então
mudar a view não custa nada, e a próxima resposta paga um contexto menor. Não antes dos 30 minutos: o compactor é outro
modelo e não aproveita o cache da conversa, e uma mensagem ainda poderia chegar a tempo de usá-lo.

Os dois saíram de uma simulação sobre os horários de 1.514 mensagens reais em 111 dias (custo por mês pela tabela da API;
a faixa vai de nenhuma ferramenta a 4K tokens de ferramentas por resposta):

| Memória, a compactar, recentes | Custo | Mensagens inteiras, em média |
| --- | --- | --- |
| 50K, 18K, 20K (o anterior) | US$ 30 a 54 | 26K a 28K |
| o anterior, com a pausa | US$ 26 a 47 | 21K a 27K |
| 40K, 40K, 40K | US$ 32 a 54 | 49K a 58K |
| **40K, 40K, 40K, com a pausa** | US$ 28 a 45 | 38K a 51K |
| 30K, 30K, 30K, com a pausa | US$ 22 a 38 | 30K a 39K |

Se a cota da assinatura apertar, o passo seguinte são as partes de 30K. Se o `bot stats` mostrar compactações segurando
respostas (uma resposta grande de ferramenta, como a da Pluggy, gasta uns 20K), o limite é o que ajustar.

### Quanto demora uma compactação

**Decidido (2026-12-25): planejar as fusões e escrevê-las em paralelo.** Com a view no teto, cada linha nova pede em média
uma fusão, e cada uma é uma chamada de uns 9 s. Antes iam uma por vez, e na compactação grande quase metade dos resumos era
fundida logo depois de escrita. Simulado na forma da árvore de produção:

| Mensagens compactadas | Antes | Depois |
| --- | --- | --- |
| 20 (uma pausa comum) | 20 chamadas, 3 min | 20 chamadas, menos de 0,5 min |
| 100 | 94 chamadas, 14 min | 96 chamadas, 2 min |
| 285 (40K tokens de conversa) | 277 chamadas, 41 min | 162 chamadas, 3 min |

Importa quando a conversa passa do limite: a resposta espera a compactação. O `bot stats` mostra quanto cada uma levou.

### Quem escreve os resumos

**Decidido (2026-12-22): gpt-6.2-sol com raciocínio médio, lendo as mensagens.** Comparado em 20 grupos de 16 mensagens
reais, com 211 valores e datas:

| Variação | Valores mantidos | US$ por resumo | Tempo |
| --- | --- | --- | --- |
| gpt-6.1-terra sem raciocínio, juntando dois resumos (o anterior) | 22% | - | - |
| gpt-6.1-terra médio, lendo as mensagens | 21% | 0,0021 | 3,9 s |
| **gpt-6.2-sol médio, lendo as mensagens** | 28% | 0,0059 | 8,9 s |
| gpt-6.3-astra médio, lendo as mensagens | 22% | 0,0205 | 10,1 s |

Numa leitura às cegas de 7 grupos, o anterior foi o pior nos 7: narrava as etapas da conversa e perdia as conclusões. Entre os
três modelos lendo as mensagens não houve vencedor claro no texto.

Janelas: gpt-6.3-astra, gpt-6.2-sol e gpt-6-luna têm 272K, com saída de 128K.

### O que o compactor preserva, em ordem

1. As palavras das pessoas, com quem disse o quê: pedidos, decisões, datas, preferências.
2. Efeitos que duram e falhas: lembrete marcado, compra feita, algo que deu errado.
3. O que foi descoberto e o que ficou em aberto.
4. Passos de ferramenta, por último.

### Decisões

- **Autor em cada linha e em cada resumo.** "Ela prefere X" não pode virar "preferimos X".
- **A árvore é derivada.** O transcript é a fonte. A árvore fica em `mem_nodes` e pode ser reconstruída se o formato
  mudar. Ela não usa `defineDoc()`, porque o `beforeCompact` não pode fazer commit.
- **Um chat só.** Vários chats, chats especializados e ramificações chegaram a ser escritos e saíram: não havia uso.
  O bot responde a toda mensagem, e o que chega enquanto ele responde entra na mesma resposta.
- **Instruções do grupo no prompt, fora da memória.** Resumo perde detalhe, e o que alguém pediu para valer sempre não
  pode se perder. É um texto só, como um `AGENTS.md`, que as pessoas e o bot editam. Uma lista de notas à parte chegou a
  existir e saiu: eram dois lugares para a mesma coisa.
- Ferramentas, no começo, são só memória (zoom e busca por data), lembretes e edição das instruções. Sem bash e sem acesso a arquivos:
  menos coisa para dar errado num bot que lê mensagens de várias pessoas.

## Infraestrutura

| Item | Escolha | Por quê |
| --- | --- | --- |
| VM | Debian 13, 2 vCPUs, 3 GiB de RAM, 20 GiB | Um processo Node usa pouco |
| Rede | Nenhuma porta aberta; o app chega por Cloudflare Tunnel; saída HTTPS para o modelo e para o FCM | O Tunnel é conexão de saída: sem IP público nem porta aberta |
| Acesso | SSH só pela VPN | Administração de qualquer lugar sem expor a VM |
| Processo | Um serviço systemd com gateway e núcleo no mesmo processo, com reinício automático | O SQLite aceita um escritor só |
| Segredos | Sem chave de API. Token do ChatGPT, credencial do FCM e chave Noise em arquivos legíveis só pelo usuário do serviço | Fora do código e do banco |
| Backup | Diário, cifrado, no Dropbox (skill `vm-ops`) | O arquivo é a memória inteira do bot |

## Integrações (e-mail, arquivos, agenda)

Por MCP, com servidores prontos, em vez de ferramentas nossas para cada serviço. O cliente é o
`@earendil-works/pi-mcp`, da mesma família do pi-durable, na mesma versão.

**Decidido (2026-12-23): só MCP, do jeito padrão, com um cofre para todos** (`src/services.ts`, comando `bot service`). As
ferramentas liberadas de cada servidor viram ferramentas do bot (`mcp__<serviço>__<ferramenta>`), sem nenhuma nossa no
meio.

- As ferramentas vão no contexto desde o início. A primeira versão tinha ferramentas nossas para procurá-las na hora, e uma
  para APIs HTTP; saíram, porque custavam um passo a mais em cada pergunta para poupar pouco: as 18 dos dois primeiros
  serviços somam 12.700 caracteres (3 a 4 mil tokens, quase sempre em cache). Se um dia forem muitas, o pi-durable tem
  `deferred` e `tool_search`.
- Mudam com o bot rodando: o arquivo do cofre é observado, e a extensão é trocada no registro do pi-durable. Ele só
  acrescenta a diferença ao fim da conversa, então o cache do que veio antes continua valendo.
- As definições das ferramentas ficam guardadas com o serviço: o bot sobe com o servidor de fora parado, e o servidor não
  muda sozinho o que o modelo lê. O `bot service tools` as atualiza.
- O segredo entra no pedido dentro do nosso processo, sempre no endereço salvo com ele. Redirecionamento é erro, e o
  segredo é apagado da resposta se o serviço o repetir.
- O modelo só recebe as ferramentas liberadas, porque qualquer pessoa do chat pode pedir qualquer coisa. Um serviço novo
  começa só com as que o servidor marca como de leitura.
- A descrição de cada serviço é opcional e vai em toda resposta: diz o que o servidor não sabe, como de quem são os dados e
  os enganos a evitar (`bot service about`).
- Um MCP com OAuth entra por código (device flow, `src/service-login.ts`) quando o servidor registra o bot sozinho: a VM
  não tem navegador, e assim ninguém copia segredo nenhum. Só esse fluxo é nosso; o `pi-mcp` descobre o login e renova os
  tokens.
- Sem isso, a pessoa entra no próprio navegador e cola o endereço em que ele parou, um `127.0.0.1` onde nada responde. Não
  precisa de endereço público nosso. Se o servidor não registra clientes, como o do Google, ela cria um antes, do tipo
  "app para computador", e informa o ID e a chave. O Google anuncia o login por código, mas não o aceita para a Agenda.
- Esse login pede só as permissões de leitura, se o servidor as tiver: a biblioteca pediria todas.

| Serviço | Servidor | Situação |
| --- | --- | --- |
| Gmail, Drive, Agenda | Do Google, remoto (`gmailmcp.googleapis.com` e outros) | Oficial. O modo pessoal do Google Cloud dispensa verificação e só aceita a conta que o criou: um projeto por pessoa. O login não vence em 7 dias, como num app em teste. |
| GitHub | Do GitHub, remoto | Oficial, com token limitado e modo só leitura. |

- Arquivos: o que importa fica no Dropbox, sincronizado numa pasta da VM pelo cliente oficial (não pelo `rclone`), e o
  bot lê e organiza direto no disco, com o `read` e o `bash` do pi-durable. Sem OneDrive. O disco da VM cresce para
  caber a conta. O serviço roda com `ProtectHome=yes`, então a pasta fica fora de `/home`; é a única em que ele escreve
  além dos próprios dados.
- O chat guarda a própria cópia de cada anexo, fora do Dropbox (`chat-files`, nos dados do bot), e todo download sai
  dela. Como no Signal e no WhatsApp, a conversa não depende de onde o arquivo está guardado para uso. O bot lê o anexo
  ali, sem poder alterá-lo, e copia para o Dropbox do jeito que as pessoas pedirem. Não há pasta de entrada no Dropbox:
  seria uma cópia a mais, que só existiria para ser arrumada. O Dropbox mantém versões e apagados por um tempo, o que
  cobre um engano do bot ao organizar.
- Arquivo repetido não é tratado; só se um dia virar problema de espaço.
- Nada da Microsoft, por decisão do dono: o OneDrive deu lugar ao Dropbox, e o Outlook fica sem integração.
- Dados bancários pelo MCP oficial da Pluggy (Open Finance, `https://mcp.passport.pluggy.ai/mcp`), com login por código.
  Substituiu a API HTTP dela, que pedia client ID e secret e uma troca de chave a cada 2 h, só para ela. Não confundir com
  `mcp.pluggy.ai`, que é só a documentação. Tudo o que o bot lê dela aparece para o grupo.
- O Google Fotos não deixa um app ler a biblioteca, e o LinkedIn só deixa publicar: ficam de fora.
- O servidor decide o que oferece; o bot só recebe as ferramentas de uma lista nossa, por nome. Uma ferramenta nova do
  servidor não entra sozinha.
- O texto de e-mails e arquivos é de terceiros e pode tentar dar ordens ao bot.

### Serviços de fora

O código só fala com endereços que a documentação de quem os mantém oferece para este uso. Um endereço novo entra aqui
depois da leitura dos termos; `test/architecture.test.ts` reprova o que não estiver na tabela, e a internet falsa dos testes
de ponta a ponta reprova quem sai dela. Os servidores MCP são escolha de quem instala e não estão no código.

| Endereço | Para quê | Onde é oferecido |
| --- | --- | --- |
| `auth.openai.com`, `api.openai.com` | modelo, pela assinatura do ChatGPT | [login](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) e [pedidos](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) |
| `fcm.googleapis.com` | notificações | [FCM HTTP v1](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send) |
| `androidpublisher.googleapis.com` | envio do app ao Google Play | [Play Developer API](https://developers.google.com/android-publisher) |
| `www.googleapis.com` | só o nome das permissões das duas de cima | [conta de serviço](https://developers.google.com/identity/protocols/oauth2/service-account) |

**Assinatura do ChatGPT** (termos lidos em 2026-12-25):

- O bot usa o login oficial para outros programas, o "Sign in with ChatGPT", aberto a projetos de código aberto e a um
  servidor que só o dono da conta controla. Até 2026-12-25 era o login do Codex, por um endereço `backend-api` do ChatGPT,
  que a documentação manda não usar.
- Todo pedido ao modelo passa por `src/models.ts`, também o de um script avulso. Ele recusa, antes de sair, outro endereço e
  qualquer campo que o bot não use, e ignora uma chave da API paga que esteja no ambiente. Para usar um campo novo, veja
  antes os que o login [não aceita](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
- Esse login não aceita áudio, nem oferece o cache do prompt de 12 horas da API paga.
- O uso do plano só se vê na [página de uso do ChatGPT](https://chatgpt.com/settings/usage). Lá o dono da conta também limita
  quanto este app gasta por semana e escolhe se ele pode usar créditos depois do limite. As respostas do modelo não trazem
  o uso (nenhuma das 26 da avaliação de 2026-12-26). A única outra fonte oficial seria instalar o Codex só para perguntar a
  ele: o dono não quis (2026-12-26), e o uso saiu do app e do `bot stats`.
- A assinatura de uma pessoa não pode responder a outra: "Using one user's subscription to fulfill another user's requests" é
  proibido, e "Another user's activity must not trigger requests to the authenticated user's account". Os termos de uso
  gerais também proíbem disponibilizar a conta a mais alguém. Lembretes e compactação podem, com o consentimento do dono da
  conta. Quem instala precisa saber disso.

Fontes, com a data da versão lida (o deploy compara as duas primeiras com as páginas e para se mudaram):

- [termos do Sign in with ChatGPT](https://openai.com/policies/sign-in-with-chatgpt-terms/): November 4, 2026
- [termos de uso](https://openai.com/policies/row-terms-of-use/): January 1, 2026
- [servidor próprio](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)

## Riscos

- **A API do pi-durable ainda muda.** Manter a extensão de memória pequena e a versão fixada.
- **Um escritor só.** Por isso gateway e núcleo ficam num processo, e o CLI nunca abre o Harness.
- **Efeitos repetidos depois de uma queda.** A entrega usa o id da entrada e é idempotente. Ferramentas com efeito
  fora da VM precisam ser idempotentes ou ficar sem `replay: "safe"`.
- **Sem Claude no bot.** Fora do Claude Code, a assinatura do Claude só é suportada pelo Agent SDK, que não se
  encaixa no pi-durable sem adaptador. Por isso o bot usa só a assinatura do ChatGPT. Fontes:
  [central de ajuda](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
  e [termos do Claude Code](https://code.claude.com/docs/en/legal-and-compliance).
- **Bibliotecas Noise sem auditoria.** Os vetores de teste reduzem o risco de erro de implementação, não o eliminam.
- **Compactação que bloqueia.** Se a compactação em segundo plano atrasar ou falhar, o pi-durable faz uma que
  bloqueia; se essa também falhar, a geração falha. Turnos com muita ferramenta encurtam o ciclo.
- **Resumo que troca o autor.** O erro fica na memória. O prompt exige o autor em toda linha, e o zoom deixa conferir
  o original.

## Fontes

- [@earendil-works/pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable)
- MCP: [@earendil-works/pi-mcp](https://www.npmjs.com/package/@earendil-works/pi-mcp),
  [Google](https://developers.google.com/workspace/guides/configure-mcp-servers),
  [modo pessoal do Google Cloud](https://support.google.com/cloud/answer/15549945),
  [GitHub](https://github.com/github/github-mcp-server)
- [The Noise Protocol Framework](https://noiseprotocol.org/noise.html)
- Noise no servidor, alternativas avaliadas: [noise-handshake](https://www.npmjs.com/package/noise-handshake),
  [flynn/noise](https://pkg.go.dev/github.com/flynn/noise), [snow](https://docs.rs/snow)
- [opencode](https://github.com/anomalyco/opencode), [fx](https://github.com/vercel-labs/fx)
