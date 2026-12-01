# Homologação manual do Matraca avulso

**AM35 · Pendente de execução pelo fundador e participantes.** Use este roteiro para uma rodada integrada de cliente, mentor, conta dupla, aluno parceiro e operação. Avalie a clareza dos fluxos e a utilidade pedagógica com os mesmos participantes do início à entrega de cada serviço. A [matriz técnica](technical/AVULSO_MARKETPLACE_ACCEPTANCE.md) registra o aceite automatizado.

## Preparação

1. Na raiz do checkout, com Node 24, Docker e dependências instaladas via `npm ci`, inicie o sandbox. Use outro nome e outra porta livre se já houver uma demonstração em uso.

   ```sh
   EVALUATION_PROVIDER=mock npm run pilot:sandbox -- start --name avulso --port 5179 --examples --marketplace
   ```

2. Guarde os endereços exibidos no terminal. O primeiro é o Matraca, o segundo é o parceiro e o terceiro é o backoffice. Continue no mesmo sandbox para preservar pedidos e gravações entre sessões.
3. Separe um perfil de navegador para cada pessoa e use arquivos, relatos e objetivos fictícios. Avaliações automáticas, pagamentos, repasses e caixa de e-mail funcionam em simulação. Para câmera e microfone de um aparelho físico, prepare uma origem HTTPS confiável e acessível pelo aparelho, com os três hosts separados. Registre os dispositivos e navegadores efetivamente usados.

## Acesso aos perfis

| Portal | Conta de exemplo | Uso na rodada |
| --- | --- | --- |
| Matraca | `cliente@av17.test` | Cliente com compras por proposta |
| Matraca | `mentor@av17.test` | Mentor aprovado com os três serviços no catálogo |
| Matraca | `dupla@av17.test` | Cliente dos três serviços do catálogo e mentor das três propostas |
| Parceiro | `aluno2@parceiro.test` | Aluno com turma, curso e histórico escolar |
| Backoffice | `operador@matraca.test` | Curadoria, denúncias, casos e extratos simulados |

As contas sem senha usam **Esqueci minha senha** no próprio portal. Consulte o link mais recente na caixa local, defina uma senha de teste e volte a **Entrar**. Substitua o e-mail e o hostname pelos da conta em teste. Se escolheu outro nome para o sandbox, ajuste também o caminho de armazenamento.

```sh
STORAGE_ROOT=.data/sandboxes-v2/avulso/objects npm run inbox -- --email cliente@av17.test --host HOST_DO_MATRACA
```

Use o hostname sem protocolo e porta. Mantenha senhas, códigos e links de recuperação fora de capturas e registros compartilhados. Para cadastro novo, use outro endereço `@av17.test` e consulte o **código numérico** na mesma caixa.

## 1. Cadastro, login e prática

1. Na página inicial do Matraca, inicie pela intenção “Preparar uma fala importante”. Cadastre um cliente novo. Confira as duas confirmações de maioridade e termos do piloto, leia o texto junto aos controles e confirme por código. Entre com e-mail e senha. Em outro perfil de navegador, faça também o cadastro de mentor e confira que a candidatura começa como rascunho.
2. Saia, tente uma senha incorreta e recupere a conta de teste. Confira que o link abre a tela de redefinição, que é preciso entrar com a nova senha e que um link já usado falha. Alterne cliente e mentor na conta dupla, verificando pedidos e ofertas nas áreas correspondentes. Entre no parceiro em outra sessão e compare a navegação, curso, tarefa e histórico do aluno.
3. Descreva um objetivo de comunicação, salve e retome depois de recarregar a página. Grave ou envie um áudio curto no estúdio. Reproduza a prévia e salve uma prática sem avaliação. Confira se o estúdio explica o que está disponível com saldo insuficiente.
4. Para uma nova tentativa com avaliação simulada, confira duração, consumo, provedor, autorização e o débito exibido. Abra o relatório, navegue por um trecho, escolha o próximo foco e consulte **Evolução**. Crie uma tarefa pessoal, pause a rotina e revise a semana. Registre a clareza da distinção entre gravação, avaliação automática e ajuda humana.

## 2. Oferta, demanda e contratação

1. No cadastro de mentor novo, salve o perfil, revise a prévia, envie para curadoria e consulte o motivo de uma devolução. Corrija, envie de novo e aprove com a conta de operação. Confirme que contatos privados e comprovações ficam fora do perfil publicado.
2. No catálogo, compare os três serviços por especialidade, idioma, formato, preço e disponibilidade. Confira duração, escopo, entregáveis, prazo e política. Escolha uma aula ou uma mentoria e revise o horário e o fuso antes de simular o pagamento.
3. Em **Pedidos de ajuda**, publique um pedido com resumo fictício e uma nota privada. Responda pelo mural em uma conta de mentor elegível. Compare as propostas, selecione uma, revise e confirme a compra separadamente. Confira que o preço e a versão aceitos ficam no histórico quando o mentor altera a oferta ou a proposta.
4. Na conta dupla, abra os três pedidos comprados pelo catálogo na área de cliente. Na área de mentor, abra os três pedidos aceitos por proposta. Com a primeira conta de cliente, compare as versões do comprador. Use os casos já pagos para avançar à entrega e os cadastros novos para testar o percurso inicial.

## 3. Entrega dos três serviços

| Serviço | Faça com as duas contas do pedido | Registre na homologação |
| --- | --- | --- |
| Aula particular | Confira horário, fuso e destino privado. Proponha remarcação por um lado e aceite pelo outro. Após o encontro, registre presença nas duas contas, publique resumo e próximo passo e confirme o aceite como cliente. | Facilidade de entender a reserva e acessar o destino; utilidade do resumo; tratamento de ausência e contestação no pedido. |
| Avaliação humana de áudio ou vídeo | Compartilhe uma prática salva e sem relatório automático. Confira a autorização, inicie a avaliação como mentor, entregue comentários com trechos e próximo passo e solicite esclarecimento como cliente. Responda e aceite. Repita a verificação com áudio e com vídeo. | Clareza do acesso à mídia, referências temporais e critérios adequados ao formato. Confira o saldo de IA antes e depois. |
| Mentoria com plano de desenvolvimento | Confira escopo, encontros e prazo dos check-ins. Registre diagnóstico, publique o plano, atualize progresso, envie e responda a um check-in. Conclua os marcos e encontros exigidos, publique a revisão final e aceite como cliente. | Utilidade e clareza das versões, tarefas, evidências e autoria. Confira se a próxima prática está identificável no fim. |

Os pedidos de exemplo começam antes da entrega. Ações dependentes do horário, da presença ou da janela de fechamento exigem o marco correspondente. Use as datas exibidas e reserve o tempo da rodada. Consulte o [guia dos fluxos por perfil](GUIA_DO_PILOTO.md) ao localizar controles específicos.

## 4. Operação, histórico e privacidade

1. Com as contas do pedido, troque uma mensagem de teste e confira central, estados de leitura e preferências. Abra o mesmo histórico após sair e voltar. Identifique a indicação de simulação no comprovante e compare o preço original, o extrato e o saldo em créditos de IA.
2. Em pedido distinto da entrega anterior, faça um cancelamento ou abra uma contestação. Registre manifestações das partes. Com a conta de operação, confira contexto, motivo, decisão e efeito simulado no saldo e no repasse. Compare os comprovantes em cliente e mentor.
3. Depois de aceitar uma entrega, publique uma avaliação do atendimento, edite-a e responda como mentor. Denuncie pelo próprio pedido. Com a operação, modere e confira o efeito na média pública. Oculte uma publicação de teste e confira a continuidade de um pedido já pago.
4. Compartilhe uma gravação de teste e confira o acesso como mentor do pedido. Revogue e reabra a mesma URL com essa conta. Abra também com uma terceira conta. Verifique a indisponibilidade do conteúdo e a presença apenas do histórico que o pedido permite.

## 5. Celular, teclado e dispositivos

1. Repita cadastro, escolha de serviço, confirmação, entrega e recuperação em tela estreita. Abra menus e formulários com o teclado do aparelho visível. Observe foco, rolagem, mensagens de erro e possibilidade de retomar após fechar um diálogo.
2. Em desktop, use apenas Tab, Shift+Tab, Espaço, Enter e Escape nos mesmos pontos. Teste os rótulos, o anúncio de erros e o retorno de foco com o leitor de tela disponível.
3. No dispositivo físico, negue o microfone ou a câmera e confira a orientação para recuperar a permissão ou enviar um arquivo. Interrompa uma subida de teste e confirme que consegue retomar. Verifique a reprodução com os dispositivos de áudio e vídeo da rodada.

## Registro de AM35

Registre data, sandbox, versão ou SHA, navegador, viewport, dispositivo e os perfis usados. Para cada cenário, anote evidência sem conteúdo privado, resultado esperado e observado, impacto e correção associada se necessário. Mantenha **pendente** quando faltar um participante, um dispositivo ou um marco do serviço.

| Cenário | Perfis e ambiente | Resultado | Evidência ou correção |
| --- | --- | --- | --- |
| Cadastro, recuperação e prática |  | Pendente |  |
| Catálogo, demanda e conta dupla |  | Pendente |  |
| Aula particular |  | Pendente |  |
| Avaliação humana de áudio e vídeo |  | Pendente |  |
| Mentoria com plano |  | Pendente |  |
| Parceiro, operação e privacidade |  | Pendente |  |
| Celular, teclado, leitor de tela e mídia física |  | Pendente |  |
