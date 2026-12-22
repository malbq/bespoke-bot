# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui. O que
falta no app está no começo da skill `android-app`.

## Próximos passos

1. **Abrir o repositório.** O histórico inteiro foi conferido em 2026-12-21 (segredos, `.private-terms`, endereços,
   e-mails, autores): nada sensível. Falta o dono escolher a licença (`LICENSE`), o idioma do README e mudar a
   visibilidade no GitHub.
2. **Áudio direto ao gpt-6.3-astra**, sem transcrição. O pi-ai 1.10.0 não tem conteúdo de áudio e marca o modelo como só
   texto e imagem: pedir a mudança ao pi-ai e, até sair, uma correção local pequena. Formato do Codex: conteúdo
   `input_audio` da Responses API (wav, mp3, m4a, webm ou ogg; até 50 MB e 20 min). Conferir com o modelo real se a
   assinatura aceita. Depois, a mensagem no protocolo para o app.
3. **Push (FCM).** Pedir ao dono o projeto Firebase e a credencial de service account; ligar o FCM na opção `push` do
   gateway. Conteúdo: nenhum, ou a mensagem cifrada para a chave do aparelho; decidir testando as duas com o app
   fechado.
4. **Backup diário** para fora da VM (as cópias do deploy ficam no mesmo disco): escolher o destino e entre
   `sqlite3 .backup` e snapshot da VM; ligar e testar uma restauração.
5. **Avaliações (evals).** Faltam casos para comparar as respostas entre modelos e o prompt da persona, e para medir se
   o `AGENTS.md` e as skills melhoram o resultado de um agente de código (o que não melhora, sai). Gasta a assinatura:
   definir o tamanho antes.
6. **Teste interno do Google Play.**

## Sem decisão

- **Integrações** (skill `architecture`): por MCP, Google (e-mail da esposa do dono, talvez o Drive) e GitHub; dados
  bancários do dono pela API da Pluggy, com a ferramenta `pluggy_request` (método, caminho e corpo; o host é sempre o
  da Pluggy e o serviço põe e renova a chave, que o `botfiles` não alcança). Sem skill: a descrição da ferramenta só
  aponta a documentação, feita para agentes (`https://docs.pluggy.ai/pt/llms.txt`), que o bot lê pelo bash quando
  precisa. Em aberto quem pode pedir algo da conta de quem, já que o chat é um só (proposta: só o dono da conta, conferido no código), e
  que o envio e outras ações que mudam algo só venham com confirmação na tela do app.
- **Tamanhos da compactação:** gatilho e keepRecent são ponto de partida (a view é sempre metade do gatilho). Ajustar com
  os números do `bot stats`.

- **Rotinas:** o bot age sozinho numa hora marcada (ex.: resumo semanal dos gastos). Proposta: o próprio lembrete
  ganha a opção de ser uma tarefa (na hora, o bot recebe o texto como pedido e responde no chat) e a de repetir (início
  em ISO 8601 com deslocamento e intervalo como `P7D` ou `P1M`, sem cron nem fuso).

## Ideias menores

- Aviso quando algo vai mal (erros seguidos, login vencido, assinatura perto do limite), em vez de só no `bot stats`.
- Aparelhos conectados e entregas nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
- Vetores de teste das mensagens do protocolo (JSON), usados pelo servidor e pelo app.
