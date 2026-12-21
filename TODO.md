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
- **Dropbox na VM**, com o cliente oficial (skill `architecture`). Antes do login, aumentar o disco da VM para caber a
  conta inteira com folga: ele sincroniza tudo e só depois se excluem pastas. Depois, as ferramentas de leitura do bot.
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
2. App Android mínimo, em `app/`, feito em outra máquina: chat, sinal de resposta, instruções do grupo, uso da assinatura na tela, pareamento, chave no Keystore, Noise IK conferido com os vetores de teste.
3. FCM na opção `push` do gateway; testar a entrega com o app fechado e as duas opções de conteúdo.
4. Ligar o backup diário e testar uma restauração.
5. Distribuir pelo teste interno do Google Play.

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
