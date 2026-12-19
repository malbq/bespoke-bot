# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui.

## Sem decisão

- **Modelos.** Sugestão: gpt-6.2-sol (500K) como principal e gpt-6-luna, o mais barato, no compactor. São os padrões
  de `BOT_MODEL` e `BOT_COMPACTOR_MODEL`.
- **Nome do bot** (`BOT_NAME`, hoje "Bot").
- **Onde fazer o app Android:** numa máquina de desenvolvimento à parte, não nesta VM.
- **Backup diário:** destino fora da VM, e se usa `sqlite3 .backup` ou snapshot da VM.
- **Criar, ramificar e arquivar chats de fora.** Opções:
  - mensagens de administração pelo gateway, feitas pelo app;
  - socket local de controle para o CLI.

  O CLI não pode abrir o Harness. `archiveChat` existe no log, ainda sem uso.
- **Conteúdo do push:** sem conteúdo ou com a mensagem cifrada para a chave do aparelho.
- **Play Integrity** como camada extra contra app adulterado (opcional).
- **Respostas parciais** (`pi.live`, streaming) no app (opcional).
- **Notas soltas no estilo OptMem:** notas curtas de até 280 bytes, para fatos fixos como aniversários, que o bot lê
  ao acordar. Ficaram para depois.
- **Tamanhos da compactação:** teto da view, gatilho e keepRecent são ponto de partida. Medir com uso real e ajustar.

## Depende do dono do projeto

- Login do ChatGPT na VM (`bot login`, depois do serviço instalado).
- Conta, zona e hostname na Cloudflare para o Tunnel, e o ok para expor. Antes de expor, confirmar a regra de rate
  limiting no WAF.
- Projeto Firebase e credencial de service account para o FCM.

## Próximos passos

1. Instalar como serviço systemd com usuário `botd` (plano na skill `vm-ops`) e fazer o login.
2. App Android mínimo: pareamento, chave no Keystore, Noise IK conferido com os vetores de teste.
3. FCM na opção `push` do gateway; testar a entrega com o app fechado.
4. Ligar o backup diário e testar uma restauração.
5. Cloudflare Tunnel.
6. Distribuir pelo teste interno do Google Play.

## Antes de abrir o repositório

- [ ] Procurar segredos e dados pessoais em tudo o que é versionado, histórico incluído.
- [ ] Escolher a licença e adicionar `LICENSE`.
- [ ] Decidir o idioma do README (português ou inglês).
- [ ] Conferir se os testes e os fixtures não têm dados reais.

## Ideias menores

- Indicador de digitação do bot ligado ao estado real do run (hoje só no recebimento).
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
