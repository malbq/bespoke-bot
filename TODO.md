# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui.

## Sem decisão

- **Modelo de produção.** Na fase de testes, só o gpt-6-luna. A escolha sai da observabilidade e do monitoramento; a
  inclinação é gpt-6.3-astra nas respostas e gpt-6-luna no compactor.
  - O gpt-6.3-astra tem janela de 272K: gatilho em 217K, view de até 109K e folga de uns 49K entre compactações
    com a view no teto (uns 16 turnos), contra uns 120K no gpt-6.2-sol. Ver a tabela na skill `architecture`.
- **Modelo dos resumos da memória.** Inclinação: começar o uso real com o gpt-6.1-terra (`BOT_COMPACTOR_MODEL`) e passar ao
  gpt-6-luna se o uso da assinatura subir rápido demais. Nesse sentido não é preciso refazer nada. A escolha sai do uso
  real, com o app pronto, não de uma avaliação montada.
  - Refazer a memória toda com o modelo novo é possível (os originais ficam guardados), mas num histórico longo custa perto
    de uma chamada por mensagem. Talvez não valha: decidir na hora, com a conta feita. Dá para comparar os dois modelos
    numa cópia do banco, só com um trecho.
- **Integrações por MCP** (skill `architecture`). Proposta: começar pelo Outlook, só leitura, antes do app. Em aberto:
  - quem pode pedir algo da conta de quem, já que o chat é um só (proposta: só o dono da conta, conferido no código);
  - envio e outras ações que mudam algo: só depois do app, com confirmação na tela;
  - rodar na VM o servidor da Microsoft, que é da comunidade, com acesso ao e-mail.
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

## Pedidos do app para o backend

Decididos no desenho do app (skill `android-app`). Ao fazer cada um, atualize a skill `app-protocol` e
`server/src/protocol.ts`, e avise o que mudou no protocolo para o app acompanhar.

1. **Pareamento por QR Code.** `bot pair` deixa de receber o nome da pessoa: gera o código e mostra no terminal um QR
   Code com o endereço público, a chave pública da VM e o código. Definir o formato do conteúdo do QR na skill
   `app-protocol`. A chave vai no QR porque o Noise IK exige que o app a conheça antes; ninguém a digita.
2. **Nome vem do app.** O `Hello` do pareamento leva `name` (o que a pessoa escreveu); a VM grava a pessoa com ele.
   Uma mensagem nova do app troca o nome depois, pelas configurações, e a VM avisa a todos.
   - Hoje o autor das mensagens é o nome da pessoa (`author: person`, também na checagem de `id`). Com nome editável,
     a pessoa precisa de um id estável, e o nome vira só exibição; decidir como mensagens antigas mostram o autor.
   - O app não pergunta mais o nome do aparelho: o `label` pode vir do modelo do aparelho ou sair.
   - Decidir o que acontece quando alguém pareia de novo (celular novo, app reinstalado): pessoa nova ou a mesma.
3. **Conflito nas instruções resolvido pelo modelo.** Em vez de recusar com `conflict`, a VM manda ao modelo a versão
   de partida, a atual e a nova, grava o resultado como versão do bot e avisa a todos. O app só mostra que o bot
   juntou as duas. Exige guardar o texto das versões anteriores. Medir em `obs_*`.
4. **Anexos no protocolo:** foto (câmera ou galeria), arquivo, localização e áudio gravado.
   - Frames de no máximo 64 KB: envio e recebimento em partes, com retomada depois de queda.
   - A VM guarda o original para o grupo baixar e ouvir; definir limites de tamanho e por quanto tempo guarda.
   - Foto vai ao modelo como imagem (o pi-ai já tem `ImageContent`). Arquivo: decidir como o bot lê (ferramenta de
     arquivos, texto extraído). Localização pode ser texto.
   - Push de mensagem com anexo: só o aviso, o arquivo baixa depois.
5. **Áudio direto ao gpt-6.3-astra**, sem transcrição (exceção à regra do gpt-6-luna, no `AGENTS.md`).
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
