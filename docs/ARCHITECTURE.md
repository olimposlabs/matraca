# Arquitetura

## Decisão vigente

O [plano de jornada avulsa e marketplace](PLANO_AVULSO_MARKETPLACE.md) foi aprovado em 30/11/2026 para execução local de AV01–AV17. AV01 acrescenta a fundação de capacidades; AV02 acrescenta credenciais por senha e AV03 fixa esse fluxo nos três realms, com telas e migração de acesso. AV04 acrescenta objetivos e preferências da jornada direta, separados do perfil escolar. AV05 acrescenta rotina e evolução. AV06 acrescenta perfis profissionais, revisão e diretório. AV07 separa rascunhos de oferta, versões publicadas e descoberta. AV08 separa briefing privado, mural, propostas e conversa. Contratação e acesso humano a materiais de clientes pertencem às fases seguintes. Estado dos gates e evidências estão no [registro SPI](EXECUCAO_SPI.md).

O fundador aprovou o plano em 10 de novembro de 2026 e definiu AWS como destino posterior. O desenvolvimento atual é local, sem deploy. A proposta anterior de Cloudflare foi substituída por uma base independente de seu runtime.

| Componente | Implementação local |
| --- | --- |
| Interface | React, React Router e Vite, estilos por variáveis CSS |
| API | Node 24 LTS, TypeScript e Fastify |
| Dados | PostgreSQL 17 local em Docker, banco por ambiente, papéis de migração e execução, migrações SQL versionadas |
| Objetos | Filesystem privado em .data/local/objects com streaming e leitura por faixas |
| Processamento | Jobs e outbox duráveis no banco, worker local com lease e recuperação |
| Avaliação | Adaptadores mock e OpenAI, selecionados no servidor e persistidos por pedido, separados de crédito e persistência |
| E-mail e pagamento | Caixa de e-mail local e eventos idempotentes de pagamento simulado |
| Testes | Vitest, Playwright e verificações de tipos, lint e build |

A mudança evita acoplar o piloto a uma nuvem diferente da escolhida pelo fundador. Os adaptadores AWS, políticas de acesso, filas, armazenamento e banco produtivo exigirão projeto e validação próprios. Não há conta ou recurso AWS criado nesta execução.

## Fronteiras

Na AV05, `server/client-practice.ts` registra modelos, rotina e tarefas próprias. `server/personal-practice.ts` aplica os comandos de preparação com revisão e guarda eventos sem copiar o texto. A migração 024 limita os vínculos entre tarefa, gravação anterior e avaliação ao mesmo cliente e organização. `server/client-practice-insights.ts` compõe a evolução e a revisão semanal com os estados que ainda existem. A comparação usa somente gravações compatíveis e as notas disponíveis. O acompanhamento escolar, o pedido de avaliação e o consumo de créditos permanecem em seus módulos. [Contrato da jornada](technical/JOURNEY.md#rotina-tarefas-próprias-e-evolução).

Na AV04, `server/client-journey.ts` define as rotas próprias `/api/me/onboarding`, `/api/me/goals` e `/api/me/today`; `server/practice-goals.ts` concentra a autorização de cliente Matraca e as operações de objetivos. A migração 023 cria objetivos e onboarding com revisões independentes, chaves idempotentes de criação e referências compostas por pessoa e organização. A API revalida sessão, papéis e expurgo dentro da transação. O perfil escolar e suas rotas continuam separados; mentor sem papel de aluno não recebe acesso à jornada direta.

Uma gravação livre ou diagnóstica pode referenciar um objetivo próprio e sua revisão. O envio revalida essa revisão e conserva o texto da tentativa; atividades de curso continuam vinculadas à versão publicada. Hoje compõe metadados próprios, saldo descontadas as reservas e disponibilidade dos cursos e relatórios. Esses dados não habilitam avaliação real ou serviços humanos. O onboarding não é enviado integralmente ao provedor. A remoção explícita inclui os objetivos, preferências e vínculos no manifesto; sua existência não prorroga a retenção de mídia ou relatório. [Contrato da jornada](technical/JOURNEY.md).

Na AV02, `passwords.ts` concentra política, Argon2id e admissão limitada de computação; comandos de identidade por senha separam computação cara de transações de autorização. A migração 021 acrescenta credenciais versionadas e desafios com finalidade, host, expiração e uso único. O transporte continua sendo mailbox privada local. AV03 remove a opção de modo legado: a API sempre registra senha; a migração 022 encerra os acessos anteriores sem alterar identidades. Retenção inclui credenciais e cadastros pendentes, com seleção de conta que alcança mentor sem aluno. [Contrato de identidade](technical/IDENTITY.md#senha-cadastro-e-recuperação).

Na AV01, `server/marketplace-access.ts` expõe a consulta transacional das próprias capacidades em `/api/marketplace/capabilities`. O papel `mentor` existe somente na organização Matraca e é independente de `teacher` e `student`. A migração 020 conserva os usuários e acrescenta somente a candidatura mínima (`mentor_applications`), com status, revisão e referências compostas. Mentor sem papel de aluno não recebe carteira, crédito inicial ou acesso escolar. Conta dupla usa a mesma identidade; permissões continuam baseadas nos papéis correntes.

As três capacidades de contratação são constantes de servidor desligadas e verificadas por `assertMarketplaceServiceAvailable`; configurações de organização, perfil e payload não podem habilitá-las. Nenhum serviço ou acesso à mídia é concedido por essa fundação. A consulta revalida sessão, organização, suspensão e expurgo; aprovação de candidatura é distinta de autorização para ler material de cliente. [Contrato do marketplace](technical/MARKETPLACE.md).

Na AV06, `server/password-identity.ts` ativa a segunda capacidade avulsa após verificar a senha atual e revalidar a sessão na transação. A elevação conserva a identidade, revoga sessões anteriores e emite uma sessão para o host atual. `server/mentor-profiles.ts` guarda rascunho, revisão em análise, último snapshot aprovado e decisões auditadas. A migração 025 separa perfil, arquivos e eventos; referências compostas impedem anexar um arquivo de outro dono. Leituras públicas e decisões usam a candidatura atual e a elegibilidade no Matraca.

`server/mentor-assets.ts` revalida a sessão após receber a imagem. Reserva bytes antes de consumir multipart, valida o tipo, recodifica WebP sem metadados e inclui o objeto no inventário S03 junto do commit. A foto pública depende do snapshot aprovado vigente. A comprovação em análise é privada, registra o operador autorizado e expira a partir do envio. `server/privacy-retention.ts` aposenta os arquivos antes da remoção física e remove o perfil, decisões privadas e acessos no expurgo explícito. [Perfil e arquivos](technical/MARKETPLACE.md#av06--perfil-profissional-e-aprovação).

Na AV07, `server/mentor-offers.ts` gerencia a oferta própria e o ponteiro para a versão publicada. A migração 026 fixa a identidade da oferta e torna as versões imutáveis. `server/mentor-offer-schema.ts` valida os campos de cada serviço e projeta o documento persistido. `server/mentor-offer-policy.ts` materializa as condições da demonstração na publicação. O catálogo em `server/mentor-offer-catalog.ts` combina o snapshot comercial com a elegibilidade atual de perfil, papel e organização. A suspensão profissional pausa publicações na mesma transação. Publicar conteúdo permanece separado do gate server-owned de contratação. [Ofertas e catálogo](technical/MARKETPLACE.md#av07--ofertas-e-catálogo).

Na AV08, `server/marketplace-requests.ts` grava o pedido próprio e a versão do resumo compartilhável. `server/marketplace-proposals.ts` reutiliza os documentos comerciais da AV07 e acrescenta a versão do pedido e a validade. A migração 027 liga cada seleção à versão exata da proposta e do pedido e limita a uma reserva por pedido. `server/marketplace-selection-state.ts` distingue a situação visível da reserva que ainda aguarda registro final. `server/marketplace-access-scope.ts` serializa organização, participantes, sessão, candidatura, par e pedido antes das escritas. O bloqueio encerra as reservas do par com os pedidos em ordem estável.

`server/marketplace-conversations.ts` guarda texto por proposta e revalida autorização e prazo após consumir a cota durável. A migração 028 permite gerenciar os próprios bloqueios por identificador opaco, independentemente da retenção da conversa. `server/marketplace-reports.ts` restringe a leitura do operador à denúncia corrente, registra o acesso e pode ocultar o alvo específico na decisão. O expurgo vence todas as permissões e abrange conteúdo do par e registros dependentes. [Pedidos, propostas e conversa](technical/MARKETPLACE.md#av08--pedidos-propostas-e-conversa).

Entradas HTTP ficam em server/app.ts e módulos registrados pela API. Configuração local, acesso transacional ao banco e armazenamento privado possuem módulos próprios. A fase 02 implementa organização resolvida pelo domínio, identidade e papéis. A fase 04 acrescenta escolas, turmas, vínculos históricos e grupos, com autorização centralizada em server/permissions.ts. Mutações educacionais revalidam a sessão dentro da transação depois de adquirir o lock da organização. O mesmo e-mail em organizações diferentes tem identidades e sessões independentes. Desafios e recuperação de senha são de uso único, sessões são revogáveis e o transporte de e-mail é uma caixa local privada.

O arquivo de mídia é real. O servidor verifica formato e duração e autoriza reprodução por faixa. A avaliação reserva créditos antes de enfileirar. Sucesso grava relatório, liquida a reserva e conclui o progresso na mesma transação. Falha definitiva e cancelamento liberam a reserva. Mentorias, revisões humanas e histórico do plano têm autoria própria.

Versões publicadas de cursos e snapshots de faturas preservam as condições aplicadas. Eventos de aprendizado mantêm o grupo vigente no momento da atividade. Créditos, compras e fechamento têm chaves idempotentes. A composição de eventos e adaptadores locais preserva pontos de integração para o futuro desenho serverless na AWS.

Consulte o [plano aprovado](PLANO_DE_EXECUCAO_PILOTO.md), o [registro SPI](EXECUCAO_SPI.md) e as [operações](OPERATIONS.md) para separar o que está previsto do que já foi validado.

Em 24/11/2026, foi autorizada a integração real da OpenAI. O adaptador usa FFmpeg em um executor Docker local, isolado da API, para derivados privados, Chat Completions para áudio e Responses com saída estruturada para relatório e imagens. A chave fica somente no servidor. Jobs são selecionados pelo provedor persistido, sem converter exemplos antigos em avaliações reais. A migração 014 adiciona provedor e telemetria de chamadas. A migração 015 vincula reservas reais a lotes autorizados e registra admissões e despachos no orçamento. Organizações e alunos recebem autorização explícita do backoffice. [Contrato e limites](technical/OPENAI.md).
