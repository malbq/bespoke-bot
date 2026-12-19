# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui.

## Sem decisão

- **Modelo de produção.** Na fase de testes, só o gpt-6-luna. A escolha sai da observabilidade e do monitoramento; a
  inclinação é gpt-6.3-astra nas respostas e gpt-6-luna no compactor.
  - O gpt-6.3-astra tem janela de 272K: gatilho em 217K, view de até 109K e folga de uns 49K entre compactações
    com a view no teto (uns 16 turnos), contra uns 120K no gpt-6.2-sol. Ver a tabela na skill `architecture`.
- **Backup diário:** destino fora da VM, e se usa `sqlite3 .backup` ou snapshot da VM.
- **Conteúdo do push:** sem conteúdo ou com a mensagem cifrada para a chave do aparelho. Decidir testando as duas
  opções no app.
- **Tamanhos da compactação:** gatilho e keepRecent são ponto de partida (a view é sempre metade do gatilho).
  Ajustar com os números do `bot stats`.
- **Notas soltas no estilo OptMem:** só se a memória em árvore não bastar. Avaliar com uso real antes.

## Depende do dono do projeto

- Projeto Firebase e credencial de service account para o FCM.

## Próximos passos

1. **Avaliar a qualidade das respostas.** As medidas já mostram custo, cache, espera, compactações e falhas
   (`bot stats`). Falta um jeito de comparar a qualidade entre modelos e depois de uma compactação, por exemplo um
   conjunto fixo de perguntas sobre uma conversa longa de teste. Gasta a assinatura; definir o tamanho antes.
2. Gestão de chats pelo app: mensagens de administração no protocolo do gateway para criar, ramificar, renomear,
   arquivar e ajustar instruções. Não haverá gestão pelo CLI.
3. App Android mínimo, em `app/`, feito em outra máquina: uso da assinatura na tela, pareamento, chave no Keystore, Noise IK conferido com os vetores de teste.
4. FCM na opção `push` do gateway; testar a entrega com o app fechado e as duas opções de conteúdo.
5. Ligar o backup diário e testar uma restauração.
6. Distribuir pelo teste interno do Google Play.

## Antes de abrir o repositório

- [ ] Repetir a busca por segredos e dados pessoais, histórico incluído: `betterleaks git .` e uma lista de nomes,
  máquinas e endereços (o Betterleaks só acha segredos).
- [ ] Publicar num repositório novo: no atual, commits antigos podem continuar acessíveis pelo hash.
- [ ] Escolher a licença e adicionar `LICENSE`.
- [ ] Decidir o idioma do README (português ou inglês).
- [ ] Conferir se os testes e os fixtures não têm dados reais.

## Ideias menores

- Indicador de digitação do bot ligado ao estado real do run (hoje só no recebimento).
- Aviso quando algo vai mal (erros seguidos, login vencido, assinatura perto do limite), em vez de só no `bot stats`.
- Aparelhos conectados e entregas nas medidas.
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
