# Jornada e progresso

## Entrada direta e objetivos

A AV04 acrescenta uma jornada própria para a identidade com papel `student` no realm Matraca. O papel `mentor` sozinho não concede esse acesso. Parceiros continuam usando a jornada escolar; o mesmo e-mail em outra organização não compartilha objetivos, preferências ou gravações. Estado da validação e gates estão no [registro SPI](../EXECUCAO_SPI.md).

`server/client-journey.ts` valida o contrato HTTP; `server/practice-goals.ts` concentra leitura, revisão, idempotência e autorização. As rotas `/api/me/*` não recebem uma identidade de destino: operam somente sobre a própria conta. As transações adquirem os locks de organização e pessoa e revalidam sessão, papel, realm, suspensão e expurgo. Identificadores de objetivo de outra pessoa retornam ausência, sem revelar seu conteúdo.

| Rota | Contrato |
| --- | --- |
| `GET /api/me/onboarding` | Preferências, revisão, etapa e objetivo atual; sem rascunho, a revisão é zero |
| `PUT /api/me/onboarding` | Atualização parcial com `expectedRevision`; `complete: true` exige intenção e objetivo textual |
| `GET /api/me/goals` | Objetivos próprios paginados; `pageSize` de 1 a 100, padrão 20 |
| `GET /api/me/goals/:id` | Um objetivo próprio com sua revisão |
| `POST /api/me/goals` | Cria rascunho com `clientKey` UUID. Repetir chave e conteúdo devolve o objetivo existente. Para criar o primeiro objetivo, a interface envia `expectedOnboardingRevision` |
| `PATCH /api/me/goals/:id` | Atualiza campos com `expectedRevision`; divergência retorna `409` |
| `GET /api/me/today` | Objetivo atual, onboarding, saldo disponível, situação dos cursos e metadados da última avaliação livre ou diagnóstica |

As três intenções são `prepare_speech`, `build_habit` e `find_mentor`. O onboarding aceita experiência, minutos disponíveis entre 5 e 120 e preferência por áudio ou vídeo. O objetivo aceita texto principal, situação, público, mensagem, resultado desejado e data opcional. Os campos podem permanecer ausentes ou nulos no rascunho; profissão, matrícula, curso e mentor não são pré-requisitos. Salvar um rascunho não obriga concluir o onboarding. As etapas retornadas são `not_started`, `in_progress` e `completed`.

As revisões de objetivo e onboarding são independentes. Uma atualização conserva o valor dos campos omitidos. Use `null` para limpar um campo. Cada atualização salva incrementa a revisão correspondente. Ao criar seu primeiro objetivo, a interface confirma a revisão do onboarding e que ainda não há objetivo selecionado. Se outra aba já criou esse objetivo, o servidor retorna `409` antes de gravar outro rascunho. Repetir a mesma criação após perda de resposta continua funcionando. Reutilizar `clientKey` com conteúdo inicial diferente retorna `409`. Essa chave é por pessoa e organização.

A migração 023 cria `practice_goals` e `client_onboarding`, separados do perfil escolar em `users.profile`. Referências compostas impedem vínculo com objetivo de outra conta ou organização. Gatilhos exigem cliente Matraca ativo na criação e atualização e impedem mudar o tipo de uma organização que contém esses dados. A auditoria registra os eventos de alteração sem os textos dos objetivos.

## Objetivo na prática e limites da avaliação

Prática livre e diagnóstico continuam disponíveis sem objetivo salvo ou curso. Ao escolher praticar com um objetivo, `/api/recordings/options` identifica a meta por `goalId` e devolve o texto e a revisão atuais. O envio da mídia inclui `goalId` e `goalRevision`; o servidor confere propriedade e revisão novamente antes de persistir. A gravação conserva o texto usado naquela tentativa e a revisão do objetivo. Editar o objetivo posteriormente não reescreve a tentativa. Atividades de curso mantêm seu próprio contrato e recusam esse vínculo.

O objetivo escolhido passa a integrar o contexto da gravação, sujeito ao contrato vigente de avaliação. Público, mensagem, preferências e demais campos do onboarding não são anexados automaticamente ao contexto do provedor. Não se transporta texto pessoal na URL: a entrada pública carrega somente uma das três intenções, e a navegação para prática carrega o identificador do objetivo.

Em Hoje, `wallet.available` é `balance - reserved`. Salvar ou reproduzir uma prática não exige contratar avaliação. Saldo geral ou compra simulada não comprova autorização nem crédito elegível para OpenAI. A escolha do provedor permanece no servidor e no pedido persistido; a avaliação real exige liberação, consentimento e orçamento próprios. [Avaliação real](OPENAI.md) · [Créditos e cobrança](../CREDITOS_E_COBRANCA.md).

O resumo de Hoje informa `courses.state` como `available`, `none` ou `disabled`. A prática está disponível em todos esses estados. A última avaliação informa provedor, estado e `reportState` (`none`, `available` ou `removed`) sem ler o corpo do relatório. Após a remoção, o histórico conserva o estado indisponível. A intenção `find_mentor` conduz ao catálogo ou ao pedido de ajuda. Os materiais são autorizados separadamente no pedido pago. [Contratos do marketplace](MARKETPLACE.md)

## Retenção

Objetivos e preferências atuais são dados de perfil da conta. O expurgo periódico de mídia em 30 dias e conteúdo de avaliações em 365 dias não os exclui nem é prorrogado por eles. A remoção explícita de pessoa ou organização inclui objetivos, onboarding e vínculos das gravações no manifesto; revisões entram no fingerprint para detectar mudanças entre prévia e confirmação. Após bloquear a conta ou organização para remoção, o procedimento desfaz os vínculos antes de excluir os registros. O conteúdo copiado para a gravação segue a retenção da gravação. [Procedimento local](../OPERATIONS.md#retenção-e-remoção-local).

## Rotina, tarefas próprias e evolução

A AV05 acrescenta dez modelos de situação para a prática livre. Cada versão descreve uma situação, um público, uma orientação de preparo, uma duração sugerida e aspectos observáveis. Abrir um modelo no estúdio sugere texto e cenário. A pessoa pode editar a sugestão antes de gravar e o modelo não altera por conta própria um objetivo salvo.

| Rota | Contrato para o próprio cliente Matraca |
| --- | --- |
| `GET /api/me/practice-templates` | Catálogo do projeto, com chave e versão de cada modelo |
| `GET /api/me/routine`, `PUT /api/me/routine` | Frequência de 1 a 7 práticas por semana, duração planejada de 5 a 120 minutos e estado ativo ou pausado. Primeiro registro requer frequência e duração. A atualização usa `expectedRevision` |
| `GET/POST /api/me/practice-tasks` | Lista paginada ou criação de tarefa própria com `clientKey`, título e objetivo, instruções, autorrelato e data opcionais |
| `GET/PATCH /api/me/practice-tasks/:id` | Leitura ou edição de tarefa própria. Cada edição leva `clientKey` e `expectedRevision` |
| `GET /api/me/practice-tasks/:id/events` | Histórico de mudanças da tarefa, sem cópia dos campos de texto |
| `GET /api/me/evolution` | Gravações e avaliações diretas, com filtro de objetivo e comparação nas tentativas compatíveis da página |
| `GET /api/me/weekly-review` | Intervalo da semana no horário de São Paulo, contadores separados e próxima ação com motivo |

Tarefas podem estar planejadas, em andamento, concluídas ou canceladas. Reabrir volta ao estado planejado e conserva o evento anterior. A pessoa registra seu próprio andamento e pode escrever um autorrelato. A revisão semanal separa tarefas declaradas de gravações salvas e avaliações concluídas por provedor. A atividade pertence à janela que começa na segunda-feira à meia-noite no horário de São Paulo e termina na segunda-feira seguinte. Pausar ou retomar muda o estado da rotina. Nenhuma dessas ações lança crédito, prêmio ou conclusão de curso.

Uma gravação livre ou diagnóstica pode receber `previousRecordingId` para repetição, mesmo quando a tentativa anterior nunca teve avaliação. Um vínculo de tarefa inclui `practiceTaskId` e `practiceTaskRevision` no envio. O servidor confere titularidade, escopo e revisão antes de gravar a mídia. O relatório disponível permite abrir uma tarefa de próximo foco escrita pelo próprio cliente. A tarefa guarda as referências da gravação e da avaliação de origem sem copiar trechos, critérios escolhidos ou notas. O upload conserva duração verificada e continua independente do pedido de avaliação, que tem sua própria confirmação e aplica reserva, saldo elegível, consentimento e provedor conforme os contratos vigentes.

A evolução avulsa separa avaliações pela meta e revisão, modalidade, provedor, rubrica, finalidade, cenário e objetivo da gravação. As modalidades distinguem áudio, vídeo com áudio e vídeo sem áudio. O comparativo exige gravações distintas compatíveis na mesma página e usa a avaliação compatível mais recente de cada gravação. Todas as avaliações continuam no histórico, inclusive quando a reavaliação falha. Critério sem evidência fica sem nota. O histórico identifica relatórios removidos sem recompor rubrica, resultados ou foco. O autorrelato vem da tarefa própria. A autoria de acompanhamento escolar continua em seu módulo. Os serviços de mentores serão ligados nas fases de entrega humana.

Em Evolução, “Comparar atividades de curso” leva a `/app/evolution/courses`, que conserva a visualização educacional e os grupos anteriores. Começar a prática de uma tarefa usa a meta própria quando ela está pronta. Se a meta ainda estiver em rascunho, o estúdio abre com a orientação da tarefa.

A migração 024 conserva gravações antigas sem vínculos novos e acrescenta referências compostas de tarefa e tentativa anterior. Rotinas, tarefas e seus eventos entram no manifesto de remoção explícita. Antes de excluir as tarefas, o expurgo desassocia as gravações do escopo. As referências não ampliam prazos de mídia ou relatório. Pausas, reaberturas e repetições preservam os eventos existentes.

O plano de um programa de mentoria fica no pedido de serviço. O mentor assina a orientação e o cliente relata seu progresso. Para compartilhar a gravação de uma nova prática, o cliente confirma a autorização daquele pedido e pode incluí-la em um check-in. A prática e as tarefas próprias continuam disponíveis na jornada pessoal. [Mentoria com plano](MARKETPLACE.md#av13--mentoria-e-plano-de-desenvolvimento)

## Jornada escolar e progresso

O perfil escolar conserva profissão, experiência, objetivos e entrada pela base ou pelo diagnóstico. O diagnóstico usa a fila de avaliação e o provedor selecionado no servidor; exemplos simulados e avaliações reais permanecem identificados. As prioridades partem dos menores níveis observáveis de um relatório disponível. Em cursos adaptativos, a sugestão de unidade usa títulos pertinentes e pré-requisitos satisfeitos. Uma organização com sequência obrigatória mantém a ordem publicada.

- `GET /api/journey` retorna perfil, diagnóstico, prioridades e cursos atribuídos.
- `PUT /api/journey/profile` salva os dados educacionais da própria pessoa.
- `GET /api/journey/courses/:enrollmentId` retorna progresso, bloqueios e avaliações vinculadas à versão.
- `PUT /api/journey/courses/:enrollmentId/study` recebe `unitId`, índices marcados e `completeStudy`.
- `GET /api/journey/evolution` retorna tentativas e resultados por critério. Comparações separam provedor e versão de rubrica; ausência de nível observável não equivale a zero. Professores e gestores podem indicar aluno no escopo atual.

Estudo e conclusão têm eventos distintos. O estudo validado concede créditos uma vez, antes da avaliação, quando o curso usa recompensa por progresso. Atividades sem avaliação obrigatória terminam ao concluir o estudo. Nas demais, o resultado válido completa a atividade junto ao débito. Falha ou cancelamento conserva o estudo e libera a reserva. A conclusão integral concede a recompensa configurada uma única vez.

Os eventos de aula, revisão e curso registram grupos vigentes, incluindo ancestrais ativos, no momento da conclusão. A transferência não reatribui os eventos anteriores. A migração 009 mantém progresso e versão ligados à matrícula e ao mesmo aluno.
