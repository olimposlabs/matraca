# Operações

O remoto é olimposlabs/matraca no GitHub. A integração usa `main` e as branches de trabalho usam o prefixo `codex/`. O fundador autorizou PRs, revisão Codex, merges e o primeiro deploy sintético em DEV conforme os gates do SPI. [Plano de DEV](PLANO_SPI_DEPLOY_DEV.md) · [Registro SPI](EXECUCAO_SPI.md)

## Política de custos, infraestrutura e CI/CD

### Segurança e funcionalidade

- Preserve o isolamento entre ambientes e usuários, os controles de IAM, a criptografia, a auditoria, a observabilidade, os backups, a capacidade de recuperação e as verificações de segurança. Mantenha os testes obrigatórios e as capacidades necessárias ao produto e à operação ao reduzir custo ou tempo de build.
- Valide mudanças novas de acordo com seu impacto, incluindo dependências indiretas, integrações e migrações. A seleção ou o reaproveitamento de testes deve demonstrar cobertura do comportamento novo e do comportamento afetado.
- Quando faltar evidência de segurança e comportamento equivalentes, mantenha o caminho atual e registre a alternativa e o que falta comprovar.

### Reaproveitamento de validações e artefatos

- Prefira reaproveitar dependências, artefatos e resultados confiáveis quando os insumos relevantes forem equivalentes. Confira, conforme o caso, código, configuração, lockfiles, dependências compartilhadas, toolchain, ambientes e passos de geração.
- Antes de usar no deploy um teste ou build executado na PR, vincule a evidência ao conteúdo efetivamente promovido. Quando a base mudar, houver squash ou rebase, ou o commit diferir, compare a árvore Git e os demais insumos relevantes. O nome da branch e a identidade da PR servem para localizar a evidência.
- Exija procedência confiável e integridade verificável para caches, artefatos e evidências de teste. Separe os domínios de confiança. Restrinja as saídas de workflows de PR sem confiança ao seu domínio e impeça seu consumo pelo deploy privilegiado.
- Selecione verificações por escopo somente quando o impacto for demonstrável. Inclua consumidores indiretos, bibliotecas compartilhadas, configurações, migrações e infraestrutura. Use o conjunto completo aplicável se houver dúvida sobre o impacto.
- Volte automaticamente à validação completa aplicável se faltar prova, o cache falhar, a origem for incerta ou algum insumo relevante divergir. Execute os checks obrigatórios, os smokes específicos do ambiente e as validações que dependem do runtime em ambos os caminhos.
- Meça minutos faturáveis, tempo até o resultado, taxa de reaproveitamento e cobertura antes e depois. Distinga o ganho por build da redução no número de builds. Inclua cache, armazenamento, tráfego e consumo em outros provedores no cálculo da economia líquida.

### Custo ocioso e análise de gastos

- Com segurança, confiabilidade e desempenho equivalentes, prefira pagamento proporcional ao uso e baixo custo ocioso. Justifique capacidade permanente, compromissos e novos serviços recorrentes com volume observado e custo-benefício.
- Separe gastos de DEV, PROD e custos compartilhados. Use até quatro meses de histórico disponível, destaque os últimos 30 dias completos e compare com uma janela equivalente. Registre lacunas no histórico. Distinga mudanças já implantadas, economia observada na fatura e oportunidades novas.
- Identifique o principal fator de custo antes de propor ajustes. Inclua custo fixo mensal, custo por unidade útil, volume, franquias, esforço e riscos. Preserve as otimizações que já funcionam e contabilize cada economia uma única vez.

### Latência e aprovação de rollout

- Para mudanças com possível impacto em desempenho, identifique as jornadas afetadas, a referência atual e a latência esperada acordada. Compare a mesma carga sob as mesmas condições. Informe média, taxa de erro e diferenças em milissegundos e porcentagem. Inclua p95 e p99 quando houver amostra suficiente.
- Se a latência média observada ou projetada subir **mais de 20%** frente à média atual ou à referência esperada aplicável, suspenda a promoção antes de iniciar o rollout. Solicite e aguarde aprovação formal por escrito do fundador. Apresente o que muda, o motivo, a economia líquida estimada, o impacto em latência, as alternativas de menor impacto e o rollback.
- Sem evidência comparável, registre o limite como não comprovado e mantenha o caminho atual até verificar o impacto. Dentro do limite, continue exigindo segurança, funcionalidade e cumprimento dos SLOs aplicáveis.

## Ambiente local

Node 24 LTS é a referência. `npm ci` instala versões fixadas. `npm run dev` prepara PostgreSQL via Docker Compose, migra e confere o seed antes de iniciar API e Vite. Uma `DATABASE_URL` explícita configura o papel de runtime para a API. `MATRACA_MIGRATION_DATABASE_URL` configura a conexão da CLI de migração e seed. A suíte usa `TEST_DATABASE_URL` ou o banco descartável do projeto. O CI define a conexão de testes e a de migração para seu serviço PostgreSQL efêmero.

O volume matraca-postgres persiste entre reinícios. Os arquivos da instância nova ficam em `.data/local/objects`. Não executar down com remoção de volumes para resolver problemas comuns. Antes de aplicar SQL pendente, a CLI confere sob lock se os arquivos registrados continuam presentes e com o mesmo checksum. Em caso de divergência, restaure os arquivos da versão aplicada e confira o histórico do banco antes de executar a CLI novamente.

`npm run db:start`, `npm run db:migrate` e `npm run db:seed` permitem executar as etapas separadamente. O Compose prepara uma nova instância em `127.0.0.1:54339`. `npm run db:start` cria a senha de bootstrap em arquivo privado e concede ao banco escolhido papéis distintos de migração e execução. O processo de inicialização da API recebe a conexão de execução. A CLI de migração é executada separadamente e preserva o registro de checksums. O modo de execução rejeita APP_MODE diferente de local até existir configuração produtiva explícita.

CI executa verificações locais equivalentes com banco de serviço. O workflow Business E2E prepara bancos Docker próprios e executa o comando agregado de jornadas Chromium, sem segredos de nuvem. Só o registro SPI e a matriz de aceite são excluídos desse workflow quando são as únicas alterações. Documentos que alimentam o produto, como o plano de ensino, continuam acionando a suíte. A publicação de artefatos DEV é manual e separada dos workflows de CI. Disponibilidade de Codex Review e resultado dos checks devem ser verificados por PR. [Infraestrutura DEV](technical/AWS_DEV.md)

## Revisão do Codex no GitHub

Em uma instalação com acesso a repositórios selecionados, inclua `olimposlabs/matraca` no escopo do **ChatGPT Codex Connector**. Configure a revisão automática e seu gatilho nas preferências do Codex. Para conferir a integração, use `@codex review` em uma PR aberta e acompanhe a reação e a revisão do bot no GitHub. [Guia de revisão do Codex](https://learn.chatgpt.com/docs/third-party/github)

## Preflight operacional

- Antes de mudar infraestrutura ou operar um ambiente real, confirme identidade, conta ou workspace, ambiente, região quando aplicável, diff e impacto sobre recursos persistentes. Confira o [gate de latência e aprovação de rollout](#latência-e-aprovação-de-rollout) quando aplicável.
- Deploy manual, mutação de produção, acesso a segredos e operações destrutivas exigem a autorização e o preflight aplicáveis. Commit, PR, revisão e merge não ampliam essa autorização.
- Confirme os nomes das branches antes de usá-las. Só configure deploy automático quando houver uma decisão aprovada que estabeleça esse fluxo.
- Execute somente comandos de deploy confirmados no projeto. Registre aqui os procedimentos e os filtros efetivos de CI/CD assim que existirem. Para promoção no SPI, siga o [protocolo SPI](SMART_PHASES_IMPLEMENTATION.md).

### Contas AWS do Matraca IA

Em 07/12/2026, a sessão existente do IAM Identity Center confirmou pelo STS a identidade da gerenciadora. O preflight conferiu a cota, a ausência de duplicatas e a OU pai `Workloads`. As consultas de landing zones e portfólios retornaram vazias. O provisionamento usou AWS Organizations direto após a confirmação do recebimento nos dois endereços.

O preflight conferiu tipos de política habilitados na raiz com `ListRoots` e anexos diretos na raiz e em `Workloads` com `ListPoliciesForTarget`. A consulta de anexos foi repetida na OU de destino. [Tipos habilitados na raiz](https://docs.aws.amazon.com/organizations/latest/APIReference/API_ListRoots.html) · [Políticas anexadas](https://docs.aws.amazon.com/organizations/latest/APIReference/API_ListPoliciesForTarget.html)

| Ambiente | Região prevista | Solicitação de criação | Conta e estado | Resultado SSO |
| --- | --- | --- | --- | --- |
| Matraca IA DEV | `us-east-1` | `car-8e90cae2276742d68ad20f168cc9d200` · `SUCCEEDED` | `767479119152` · `ACTIVE` | `ce6be5c7-57d6-48ac-b2b9-71b1b4e5f886` · `SUCCEEDED`. Acesso validado por STS. |
| Matraca IA PROD | `sa-east-1` | `car-6933e2f26dc348edbc788384d84e0c5e` · `SUCCEEDED` | `802075843934` · `ACTIVE` | `a96aa4c3-a32b-43c3-9a31-bfa92c510356` · `SUCCEEDED`. Acesso validado por STS. |

As duas contas estão na OU `Workloads / Matraca IA` (`ou-njd0-aq1wvx95`). As tags verificadas são `Project=Matraca IA`, `Owner=OlimposLabs` e `Environment=dev` ou `prod`. O acesso inicial foi atribuído ao grupo `AWS-Admins` com o permission set `AdministratorAccess`. O STS retornou a identidade SSO na própria DEV antes da solicitação da PROD e confirmou o acesso na PROD após a atribuição.

Os contatos alternativos aguardam os dados do fundador. A infraestrutura da aplicação e o deploy têm escopo próprio.

## Interface compilada

Depois de `npm run build`, `APP_PUBLIC_PORT=3001 npm start` serve API e interface na porta3001. O servidor local deve estar livre nessa porta; encerre a execução dev correspondente antes de usar esse modo. A porta pública orienta os links da mailbox. A rota de frontend não converte caminhos /api inexistentes em HTML.

O modo dev usa Vite em5173 e API em3001. O Vite permite apenas os diretórios públicos necessários e nega dados privados, inclusive /@fs e importações raw. A inbox é consultada por `npm run inbox`, com filtros --email e --host.

## Sandbox com dados separados

```sh
EVALUATION_PROVIDER=mock npm run pilot:sandbox -- start --name revisao --port 5174 --examples
```

O sandbox cria um banco com credenciais próprias, aplica migrações e seed e compila a interface. A pasta privada guarda mídia, caixa de e-mail e build. O terminal mostra os três endereços, que incluem um identificador do diretório de trabalho para separar sessões entre checkouts. Use o host de cada portal para entrar com senha. Se a conta de demonstração ainda não tem senha, solicite recuperação e defina uma antes de entrar. Cadastro e convite usam código.

O sandbox iniciado por esse comando valida o perfil de banco, o domínio e a raiz de armazenamento antes de permitir fechamento financeiro antecipado. Use `--examples` para receber uma fatura sintética ou inicie sem essa opção para praticar pela interface. A CLI `billing:close` usa o corte real.

```sh
EVALUATION_PROVIDER=mock npm run pilot:sandbox -- start --name avulso --port 5179 --examples --marketplace
```

A opção `--marketplace` prepara o cliente, o mentor e a conta dupla, com seis pedidos sintéticos pagos e os primeiros horários confirmados para os serviços síncronos. Cada serviço tem um percurso por oferta e um por proposta. O sandbox preserva os exemplos e o histórico nas retomadas e opera em modo mock. `--examples` acrescenta o exemplo escolar e de faturamento. [Perfis e roteiro de homologação](HOMOLOGACAO_AVULSO.md)

```sh
STORAGE_ROOT=.data/sandboxes-v2/revisao/objects npm run inbox -- --email ana@exemplo.test --host HOST_DO_PORTAL
```

Substitua `HOST_DO_PORTAL` pelo hostname mostrado na inicialização, sem protocolo e porta. O filtro separa contas com o mesmo e-mail. O processo atende no computador. A validação em celular físico precisa de ambiente HTTPS confiável, acessível pelo aparelho e com os três domínios separados. [Aceite manual](technical/PILOT_ACCEPTANCE.md#homologação-manual-consolidada)

Encerre a execução com Ctrl+C para liberar o lock. O comando abaixo apaga o banco, os papéis e arquivos do sandbox com o nome confirmado. Reiniciar com o mesmo nome retoma os dados existentes.

```sh
npm run pilot:sandbox -- reset --name revisao --confirm revisao
```

A operação cotidiana, os cenários locais e o fechamento sob demanda estão descritos em [Console de operações](technical/OPERATIONS_CONSOLE.md).

## OpenAI real no ambiente local

Autorizada em 24/11/2026: `npm run dev:openai`, ou `EVALUATION_PROVIDER=openai` ao iniciar a API. O segredo é lido no servidor, do ambiente ou do Chaves do macOS. `npm run dev` e CI preservam o modo mock. [Operação, modelos e smoke pago](technical/OPENAI.md).

## Caixa local de notificações

O worker acompanha a API em `server/start.ts`. Um evento de marketplace gera, na mesma transação, uma entrada da central e uma entrega na fila. O worker confere o destinatário e o estado atual do pedido, da proposta ou da reserva antes da gravação. A captura de pagamento, as entregas e as mensagens seguem disponíveis nos seus próprios históricos.

O mailbox usa `<mailboxRoot>/<organização>/<evento>.json` e um temporário com sufixo `.pending`. A publicação atômica preserva um arquivo por evento após reiniciar. A fila tenta publicar no máximo quatro vezes. Uma última tentativa interrompida é recuperada para limpar os arquivos sob a trava da entrega. A central informa o evento a partir do prazo de disponibilidade, mesmo se a gravação local falhar.

Para suspender lembretes opcionais, inicie a API com `MATRACA_MARKETPLACE_REMINDERS=0`. A central e o worker compartilham a chave. A preferência individual também silencia esses lembretes. Remarcação, cancelamento e perda de acesso retiram o aviso correspondente. Para investigar falhas, consulte estado, tentativas e próxima execução de `marketplace_notification_deliveries` pelo ID interno do evento.

## Casos de serviço e repasse local

O backoffice reúne os casos dos três serviços. Cancelamentos operacionais e declarações de ausência dos fluxos anteriores são espelhados na mesma transação. Um job confere prazos persistidos, perda de mídia necessária e suspensão. Uma ocorrência automática conserva o fato de origem. A decisão referencia a revisão consultada e encerra o atendimento com liberação das reservas futuras.

O worker de repasse usa a autorização persistida e reconsulta pedido, caso, suspensão e saldo após adquirir suas travas. Uma suspensão ocorrida durante o atendimento retém o repasse mesmo quando a reaprovação antecede o processamento da ocorrência. O fato financeiro mínimo pode ser registrado após a retirada de conteúdo. A decisão registrada pelo operador controla a liberação.

Cada ciclo admite até quatro tentativas. Depois, **Repasses com falha** permite ao operador reencaminhar o job, com geração e auditoria, e o extrato do mentor distingue o saldo afetado. Consulta de extrato, devoluções e compensações seguem disponíveis com `MATRACA_MARKETPLACE_PAYOUTS=0`. Use a chave ao iniciar a API para suspender novas liquidações simuladas e seu reencaminhamento. Tentativas, próxima execução e situação ficam em `marketplace_payout_jobs`.

## Curadoria, reputação e métricas avulsas

Em **Curadoria do marketplace**, consulte a versão publicada antes de ocultar ou restaurar um perfil, uma oferta ou uma demanda. A decisão fica registrada com autor, horário e motivo. Ocultar interrompe novas contratações da origem e invalida reservas pendentes que a antecedem. Pedidos pagos preservam termos e histórico. Denúncias aguardam decisão da operação.

Para pausar mudanças de curadoria, inicie a API com `MATRACA_MARKETPLACE_CURATION_CHANGES=0`. As regras de visibilidade já registradas e o histórico continuam em vigor. `MATRACA_MARKETPLACE_REPUTATION=0` oculta as avaliações públicas e as ações de reputação. `MATRACA_MARKETPLACE_SUGGESTIONS=0` oculta as sugestões de ajuda humana e de retorno à prática. As três chaves preservam os dados persistidos.

O sandbox e o seed de exemplos marcam seus eventos como sintéticos. Em instância dedicada à observação autorizada, configure `MATRACA_AVULSO_METRIC_ORIGIN=observed`. Instâncias locais com origem indeterminada mantêm categoria própria. A origem registrada independe do provedor e da simulação do pagamento. [Contrato de métricas](technical/OPERATIONS_CONSOLE.md#funil-da-jornada-avulsa)

## Retenção e remoção local

| Dados | Prazo do piloto | Tratamento |
| --- | --- | --- |
| Gravações brutas | 30 dias da criação | Aposentar, retirar acesso e excluir o objeto após o último pedido ativo |
| Áudio e quadros derivados | Durante a avaliação | Encerrar o contêiner e seu volume temporário. Manter os derivados em memória durante o uso |
| Links, códigos e arquivos da caixa local | 24 h após a expiração | Remover arquivos, tokens e challenges expirados, inclusive cadastros ainda sem usuário |
| Credenciais por senha | Até remoção explícita da conta/organização | Excluir PHC e metadados; nunca preservar senha padrão ou recuperar a credencial removida |
| Relatório, contexto, objetivo, arquivos internos de metadados e conteúdo de mentoria | 365 dias | Remover o conteúdo e conservar as referências pedagógicas e financeiras |
| Foto profissional | Enquanto vinculada ao rascunho ou à versão publicada | Retirar bytes de arquivos sem vínculo após 24 h ou solicitar exclusão de um arquivo sem vínculo |
| Comprovações profissionais | 30 dias do envio | Bloquear leitura na expiração e excluir os bytes na retenção. Arquivos sem vínculo entram na limpeza após 24 h |
| Pedidos de ajuda, versões, propostas, mensagens e decisões | Até 365 dias da criação do pedido | Encerrar a visibilidade na data limite e excluir o agregado na retenção. Republicar preserva o horizonte do pedido |
| Avaliações públicas, respostas e denúncias | Vigência do pedido de serviço | Retirar de consulta e média na expiração ou remoção. Apagar nota, texto e justificativas no expurgo, preservando os fatos mínimos da trilha |
| Documento e origem de pedido de serviço | Até 365 dias da criação do pedido, limitado pelo horizonte da demanda de origem | Apagar condições copiadas, desvincular as versões e preservar comprovantes. Encerrar ou estornar pedidos ainda sem trabalho. Em avaliação humana iniciada, preservar a captura e encaminhar trabalho incompleto à operação |
| Conversas, denúncias e notificações de serviço | Mesmo horizonte do pedido ou da proposta de origem | Remover mensagens, cursores, decisões e eventos retirados. Apagar arquivos locais e temporários relacionados, inclusive avisos da contraparte. Em exclusão de conta, remover também sua preferência |
| Manifestações e fundamentação de casos | Mesmo horizonte do pedido | Apagar textos e contexto pedagógico. Preservar fatos necessários à decisão, estado, lançamentos e comprovantes |
| Leituras do contexto dos casos | 90 dias ou remoção do pedido | Remover a trilha de leitura na retenção. Manter os lançamentos financeiros próprios |
| Avaliação humana avulsa, entregas e notificações | Mesmo horizonte do pedido | Apagar contexto, rascunho, versões, esclarecimento, comandos e outbox. Preservar o início do trabalho e o encaminhamento operacional no comprovante mínimo |
| Reserva, aula particular e lembretes | Mesmo horizonte do pedido | Remover reservas, destino, presença, resumo, comandos e outbox. Aula realizada e casos próximos ou contestados preservam a captura e a referência operacional mínima |
| Programa de mentoria, encontros, plano, progresso e check-ins | Mesmo horizonte do pedido. Novas atividades e acessos à mídia têm vigência menor | Apagar revisões, registros de reunião, destinos, respostas, ligações com concessões e comandos. Preservar comprovante e motivo operacional mínimo quando aplicável |
| Agenda recorrente e exceções do mentor | Enquanto disponíveis no perfil | Apagar na remoção da conta do mentor ou do tenant |
| Trilha de leituras sensíveis, inclusive arquivos profissionais e contexto de denúncias | 90 dias | Excluir registros fora da janela |
| Cópias operacionais novas | Até 30 dias | Inventariar no ambiente, proteger e expirar por tarefa de backup do operador |

Execute a simulação diária no perfil local com a configuração do banco e do storage correspondente. O comando lê a seleção e exibe contagens e um hash, sem imprimir dados pessoais. O time operacional confirma a seleção antes de aplicar. O comando que altera os dados usa o papel de migração.

```sh
npm run privacy:retention
npm run privacy:retention -- --apply <hash-da-simulação>
```

Para pedido de remoção, use `--org <uuid>` nos dois comandos e acrescente `--student <uuid>` para selecionar um único aluno ou `--user <uuid>` para uma conta, inclusive mentor sem aluno. Os dois seletores individuais são mutuamente exclusivos; backoffice continua fora dessa rotina. A rotina suspende o escopo, encerra os pedidos em aberto, libera as reservas, apaga o conteúdo abrangido e desidentifica as contas. Preserva identificadores contábeis, recibos e movimentos. A remoção abrange os dados desta tabela, perfil local, credenciais e challenges por usuário ou e-mail anterior, incluindo pendências sem usuário criado. A candidatura de mentor fica suspensa. A remoção apaga perfil, comprovações, foto, motivos registrados, acessos a arquivos profissionais, rascunhos de oferta e versões comerciais do escopo. Se o cliente for removido, a limpeza cobre todos os pares dos pedidos dele. Se o mentor for removido, a limpeza cobre as propostas e as mensagens daquele par, inclusive mensagens escritas pelo cliente, e preserva as propostas de outros mentores. Na AV09, a rotina encerra ou compensa o pagamento simulado, limpa as condições copiadas e desvincula a origem antes de apagar suas versões. A contraparte mantém o comprovante mínimo e os lançamentos preservam a captura e a reversão. O manifesto informa as contagens de pedidos, documentos, versões, propostas, reservas, mensagens e denúncias. O resultado inclui a contagem de arquivos profissionais removidos quando houver. A organização inteira exige confirmação da seleção, inclusive quando contém uma única escola.

Os bloqueios entre contas continuam válidos após a retenção periódica das conversas. Cada autor pode desfazer seu bloqueio pela área Pessoas bloqueadas. A remoção explícita de uma das contas elimina os bloqueios do par.

A retenção contabiliza pedidos com concessões, trilha de leitura contratual e leases vencidas. A trilha sensível tem horizonte de 90 dias. Na remoção da conta, o marcador encerra novos acessos, a rotina cancela leitores do escopo e remove concessões e comandos. A retirada de uma gravação marca o recurso antes de esperar encerramento ou expiração da lease, com limite local de seis segundos por espera. A exclusão do mentor deixa o objeto de gravação na conta do cliente. Os comprovantes financeiros seguem a política do pedido.

Se a execução for interrompida, gere uma nova simulação para a mesma seleção. A mídia aposentada fica sem acesso e os objetos que faltam podem ser removidos na retomada. Mantenha cópias locais protegidas e teste a restauração sintética. Um backup anterior pode conter dados já removidos. Restaure-o isoladamente, reaplique as remoções registradas e só então retome acesso. O expurgo da mídia no aplicativo abrange o storage selecionado. Cópias legadas e o tratamento do provedor seguem seu próprio ciclo. [Retenção no provedor](technical/OPENAI.md#uso-custo-e-limitações)

O seed preserva o identificador de uma conta desidentificada, e a inicialização do sandbox segue com as demais contas. Quando a demonstração depende de uma conta removida, o comando de exemplos conserva os registros anteriores.

O endpoint de auditoria `GET /api/backoffice/ops/:orgId/sensitive-access` expõe ao operador os 100 eventos recentes do escopo. Registra ação, ator, alvo disponível, motivo fixo, resultado e data. Pedidos repetidos de um mesmo evento compartilham uma janela de dez minutos.

## Transição do banco local

A instância nova tem volume e porta próprios. Os sandboxes novos usam `.data/sandboxes-v2`. O código preserva a pasta dos sandboxes legados para que a recuperação possa ser validada antes da transferência. A verificação `npm run test:database` prepara dois bancos sintéticos, restaura um backup, reaplica grants, valida os dados com a conexão restrita e ensaia a rotação. Para dados existentes, preserve o ambiente anterior até validar backup, restauração, migração e acesso com o papel novo. Encerre o acesso antigo após conferir a cópia, conforme o uso autorizado do ambiente. Use somente a conexão restrita durante avaliações reais. O faturamento consulta transações pendentes da API e do worker no mesmo papel. Para rotacionar a credencial de runtime do ambiente principal, encerre seus processos, use `npm run db:start -- --rotate-runtime` e inicie novamente. O comando grava a nova senha no banco e no arquivo privado e retoma a rotação se for interrompido.

## Proteção do navegador e dos insumos

O documento compilado usa CSP, bloqueio de enquadramento e scripts da própria origem. As diretivas permitem os estilos da marca, mídia privada e prévias locais por blob. No Vite, o hash do preâmbulo React permite a atualização durante o desenvolvimento, com WebSocket do host local. `npm run test:web-security` verifica os cabeçalhos do build e a conexão de HMR no Chromium após compilar.

Em uma instalação nova, o provisionador obtém o digest efetivo do Compose e baixa a mesma imagem PostgreSQL antes de iniciar o contêiner.

Os jobs `validate` e `business-e2e` executam `npm run security:check` antes de instalar dependências. A rotina exige Actions por SHA e imagens por digest nos workflows, consulta os advisories do lockfile e examina somente o índice do Git com Gitleaks. Falha de consulta e alerta detectado aparecem com mensagens distintas. O scanner roda com o UID e GID do processo, sem rede e com os arquivos versionados montados para leitura. A etapa de mídia verifica o FFmpeg 8.1.4 e o checksum nativo no executor fixado. O Chromium do Playwright roda o teste de cabeçalhos e HMR depois do build. [Executor de mídia](technical/OPENAI.md#fluxo-e-limites)

A exceção em `.gitleaks.toml`, registrada pela engenharia do Matraca em 25/11/2026, abrange o digest público exato usado para rejeitar a credencial de demonstração aposentada em `server/db-runtime.ts`. A exceção termina quando esse bloqueio for removido e deve ser revista na próxima atualização do scanner. [Configuração de exceções no Gitleaks](https://github.com/gitleaks/gitleaks/blob/v8.30.1/README.md#configuration)

Para atualizar um insumo, confirme SHA ou digest na origem, registre a versão, execute a verificação nativa e repita o CI. A reversão usa o último insumo verificado. O build pode revisar uma diretiva para recuperar um fluxo, mantendo o bloqueio de frames.
