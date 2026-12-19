# TODO

O que está em aberto. Quando algo for decidido, registre a decisão no `AGENTS.md` ou na skill certa e tire daqui.

## Sem decisão

- **Modelos.** A inclinação é gpt-6.3-astra nas respostas e gpt-6-luna no compactor, mas a escolha sai dos
  experimentos com a observabilidade. Os padrões de hoje são gpt-6.2-sol e gpt-6-luna.
  - O gpt-6.3-astra tem janela de 272K, não 500K. Com os tamanhos atuais, o gatilho fica em 217K, e a view (até
    150K) mais prompt (20K) e mensagens recentes (40K) não deixa folga: o bot compactaria quase a cada turno.
  - Antes de trocar de modelo, o teto da view (`viewCapBytes`, hoje fixo) precisa acompanhar a janela.
- **Backup diário:** destino fora da VM, e se usa `sqlite3 .backup` ou snapshot da VM.
- **Conteúdo do push:** sem conteúdo ou com a mensagem cifrada para a chave do aparelho. Decidir testando as duas
  opções no app.
- **Tamanhos da compactação:** teto da view, gatilho e keepRecent são ponto de partida. Medir com a observabilidade e
  ajustar.
- **Notas soltas no estilo OptMem:** só se a memória em árvore não bastar. Avaliar com uso real antes.

## Depende do dono do projeto

- Login do ChatGPT na VM (`bot login`, depois do serviço instalado).
- Conta, zona e hostname na Cloudflare para o Tunnel, e o ok para expor. Antes de expor, confirmar a regra de rate
  limiting no WAF.
- Projeto Firebase e credencial de service account para o FCM.

## Próximos passos

1. Instalar como serviço systemd com usuário `botd` (plano na skill `vm-ops`) e fazer o login.
2. **Observabilidade**, para experimentar modelos e saber se o bot funciona como esperado. Registrar por chamada ao
   modelo, por chat:
   - modelo e nível de raciocínio;
   - tokens de entrada, saída, cache lido e cache escrito, e a taxa de acerto do cache;
   - custo equivalente pela tabela do pi-ai (pela assinatura não há cobrança por token; o limite real é o de uso
     da assinatura, que também deve ser acompanhado se der);
   - latência até a resposta e duração do run, número de rodadas de ferramenta e quais ferramentas;
   - falhas, retomadas e erros de autenticação.

   Também por compactação: quando aconteceu, se em segundo plano ou bloqueando, tokens antes e depois, tamanho da
   view, linhas literais e resumidas, fusões no corte, tempo e custo do compactor, falhas do compactor. Uso de
   `memoria_buscar`, entregas, lembretes disparados e aparelhos conectados. Formato e consulta a definir (tabelas
   `obs_*` no SQLite e um comando `bot stats` são um começo natural). O objetivo é comparar modelos e configurações
   de compactação com números e perceber regressões de qualidade.
3. Gestão de chats pelo app: mensagens de administração no protocolo do gateway para criar, ramificar, renomear,
   arquivar e ajustar instruções. Não haverá gestão pelo CLI.
4. App Android mínimo, em outra máquina: pareamento, chave no Keystore, Noise IK conferido com os vetores de teste.
5. FCM na opção `push` do gateway; testar a entrega com o app fechado e as duas opções de conteúdo.
6. Ligar o backup diário e testar uma restauração.
7. Cloudflare Tunnel.
8. Distribuir pelo teste interno do Google Play.

## Antes de abrir o repositório

- [ ] Procurar segredos e dados pessoais em tudo o que é versionado, histórico incluído.
- [ ] Escolher a licença e adicionar `LICENSE`.
- [ ] Decidir o idioma do README (português ou inglês).
- [ ] Conferir se os testes e os fixtures não têm dados reais.

## Ideias menores

- Indicador de digitação do bot ligado ao estado real do run (hoje só no recebimento).
- Aviso de falha durável (hoje se perde se o processo reiniciar no meio).
