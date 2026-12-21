# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui.

## Sem decisão

- **Modelo das respostas em produção.** Na fase de testes, o gpt-6-luna. A escolha sai da observabilidade; a
  inclinação é o gpt-6.3-astra.
  - O gpt-6.3-astra tem janela de 272K: gatilho em 217K, view de até 109K e folga de uns 49K entre compactações
    com a view no teto (uns 16 turnos), contra uns 120K no gpt-6.2-sol. Ver a tabela na skill `architecture`.
- **Integrações por MCP** (skill `architecture`): Google (e-mail da esposa do dono, talvez o Drive) e GitHub. Em aberto:
  - quem pode pedir algo da conta de quem, já que o chat é um só (proposta: só o dono da conta, conferido no código);
  - envio e outras ações que mudam algo: só depois do app, com confirmação na tela.
- **Backup diário:** destino fora da VM, e se usa `sqlite3 .backup` ou snapshot da VM.
- **Conteúdo do push:** sem conteúdo ou com a mensagem cifrada para a chave do aparelho. Decidir testando as duas
  opções no app.
- **Tamanhos da compactação:** gatilho e keepRecent são ponto de partida (a view é sempre metade do gatilho).
  Ajustar com os números do `bot stats`.

## Depende do dono do projeto

- Projeto Firebase e credencial de service account para o FCM.

## Próximos passos

1. **Avaliações (evals).** As medidas já mostram custo, cache, espera, compactações e falhas (`bot stats`). O
   `deploy/eval.sh` já tem os casos de data e hora e de instruções do grupo. Faltam casos para comparar:
   - respostas do bot entre modelos, e o prompt da persona;
   - `AGENTS.md` e skills: o que não melhora o resultado de um agente de código, sai.

   Gasta a assinatura; definir o tamanho antes.
2. App Android mínimo, em `app/`, feito em outra máquina: entrada por QR Code, chat com anexos, sinal de resposta,
   configurações (nome, instruções do grupo, uso da assinatura), chave no Keystore, Noise IK conferido com os vetores
   de teste. Depende dos pedidos abaixo.
3. FCM na opção `push` do gateway; testar a entrega com o app fechado e as duas opções de conteúdo.
4. Ligar o backup diário e testar uma restauração.
5. Distribuir pelo teste interno do Google Play.

## Para a sessão do app

O backend já mudou; falta o app acompanhar (skill `app-protocol`, que é a definição que vale):

- `app/src/main/kotlin/chat/bot/app/Protocol.kt` ainda tem o protocolo antigo. Trocar `label` por `name` no `Hello`;
  acrescentar as mensagens `people` (VM → app) e `name` (app → VM), o erro `name` (no `Welcome` e no `error`) e o
  pareamento pelo link `bot://pair?...` do QR Code. `author` e `person` agora são o id da pessoa, ou `bot`.
- Skill `android-app`, seção "Quem pode entrar": "o gateway grava o aparelho com esse nome" passa a ser "o gateway
  grava a pessoa com esse nome". O nome é da pessoa, não do aparelho; o aparelho não tem mais nome.
- `bot pair` também mostra o link em texto, para colar no app quando a câmera não lê o QR (no emulador, por exemplo).

## Pedidos do app para o backend

Decididos no desenho do app (skill `android-app`). Ao fazer cada um, atualize a skill `app-protocol` e
`server/src/protocol.ts`, e avise o que mudou no protocolo para o app acompanhar.

1. **Anexos no protocolo:** foto (câmera ou galeria), arquivo, localização e áudio gravado.
   - Frames de no máximo 64 KB: envio e recebimento em partes, com retomada depois de queda.
   - O original vai para `.bot-inbox`, no Dropbox (skill `architecture`), de onde o grupo baixa e ouve. O gateway
     grava como `botd` (no grupo `dropbox`) e precisa deixar o arquivo legível pelo grupo, porque o serviço tem
     `UMask=0077`. Até 25 MB por anexo.
   - Foto vai ao modelo como imagem (o pi-ai já tem `ImageContent`). Outro arquivo: o modelo recebe quem mandou e o
     caminho, e lê com as ferramentas de arquivo. Localização vai como texto.
   - Push de mensagem com anexo: só o aviso, o arquivo baixa depois.
2. **Áudio direto ao gpt-6.3-astra**, sem transcrição (exceção à regra do gpt-6-luna, no `AGENTS.md`).
   - Falta suporte no pi-ai 1.10.0: não tem conteúdo de áudio e marca o gpt-6.3-astra como só texto e imagem.
     Contribuir com o pi-ai, corrigir localmente ou esperar uma versão nova.
   - Formato como o Codex manda: conteúdo `input_audio` da Responses API (wav, mp3, m4a, webm ou ogg; até 50 MB e
     20 min). O app grava num desses.
   - Mensagem com áudio vai ao gpt-6.3-astra mesmo com o resto em gpt-6-luna. Separar essas chamadas nas medidas
     (`obs_*`, `bot stats`) para ver o gasto da assinatura e avaliar a qualidade.

## Antes de abrir o repositório

- [ ] Conferir se a lista `.private-terms` está completa; a busca por segredos e dados pessoais já roda a cada envio.
- [ ] Escolher a licença e adicionar `LICENSE`.
- [ ] Decidir o idioma do README (português ou inglês).
- [ ] Conferir se os testes e os fixtures não têm dados reais.

## Ideias menores

- CI no GitHub quando o app começar a enviar commits de outra máquina: hoje a barreira é o deploy da VM.
- Vetores de teste do protocolo (JSON de cada mensagem) usados pelo servidor e pelo app.
- `noUncheckedIndexedAccess` no TypeScript (umas 90 correções).
- Vários chats, chats especializados e ramificações: só uma ideia, sem nada pronto.
- Aviso quando algo vai mal (erros seguidos, login vencido, assinatura perto do limite), em vez de só no `bot stats`.
- Aparelhos conectados e entregas nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
