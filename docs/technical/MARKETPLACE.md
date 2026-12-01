# Marketplace avulso — contratos e implementação

O [plano AV01–AV17](../PLANO_AVULSO_MARKETPLACE.md) foi aprovado em 30/11/2026. Este documento descreve somente os contratos já introduzidos; critérios de fases posteriores não são apresentados como funcionalidades atuais. [Execução e gates](../EXECUCAO_SPI.md) · [Matriz de aceite](AVULSO_MARKETPLACE_ACCEPTANCE.md).

## AV01 — identidade e capacidades

`mentor` é um papel da identidade Matraca, sem equivalência com `teacher`, gestor ou administrador escolar. Uma pessoa pode ter `student` e `mentor` na mesma identidade. O crédito inicial continua condicionado ao papel aluno e ao evento idempotente existente; acrescentar mentor não cria carteira nem repete benefício. A entrada por senha e o cadastro separado foram introduzidos na AV02–AV03. A AV06 acrescenta comandos de ativação da segunda capacidade avulsa.

A migração `020_marketplace_foundation.sql` amplia a constraint de papéis e impede inserir/mover mentor para organização parceira ou backoffice. Também impede mudar o tipo de organização enquanto ela tiver identidades de mentor. Não cria usuários, vínculos, carteiras, ofertas ou pedidos. Nenhuma rota escolar passa a aceitar mentor por essa alteração.

`mentor_applications` tem chave `(org_id,user_id)`, referência composta à identidade, `status`, `revision`, `created_at` e `updated_at`. Status possíveis: `draft`, `pending`, `approved`, `rejected`, `suspended`. O gatilho exige identidade de mentor no Matraca fora de expurgo; permite suspender registro histórico após retirada de papel/remoção, sem restaurar capacidade. A AV06 mantém essa candidatura e registra o conteúdo do perfil, as revisões e as decisões em tabelas próprias.

### Consulta HTTP

`GET /api/marketplace/capabilities` exige sessão do host e organização Matraca. O servidor retorna apenas capacidades da própria identidade; não aceita seletor de usuário. Revalida identidade e revogação na transação e nega expurgo de pessoa ou organização. Outros tenants recebem `403`; sessão ausente/revogada ou sujeito em expurgo recebe `401`.

Resposta:

```json
{
  "capabilities": {
    "client": true,
    "mentor": false,
    "mentorApproved": false,
    "publishOffers": false,
    "submitProposals": false,
    "contractServices": true,
    "accessClientMaterials": false
  },
  "mentorApplication": null,
  "services": {
    "private_lesson": true,
    "human_review": true,
    "development_mentoring": true
  }
}
```

`client` deriva do papel `student` corrente; `mentor` deriva do papel `mentor` corrente. `mentorApproved` exige papel e candidatura aprovada. Sem papel, uma candidatura antiga não aparece nem concede capacidade. A aprovação permite a publicação do perfil profissional. Na AV07, `publishOffers` exige o perfil profissional aprovado e válido, com tipo de serviço declarado. O rascunho profissional em edição não concede essa capacidade. Na AV08, `submitProposals` usa a mesma fronteira de elegibilidade profissional. Cada comando revalida também o pedido, a contraparte e o bloqueio. `contractServices` indica se o cliente tem algum serviço disponível para contratar. A leitura de materiais é decidida por pedido e concessão.

### Disponibilidade dos serviços

`MARKETPLACE_SERVICES` é imutável e definido no servidor. Não lê flags de `org.settings`, perfil, query ou corpo de requisição. `assertMarketplaceServiceAvailable(service)` rejeita tipos desconhecidos e qualquer serviço desligado com `403`. Comandos futuros devem usar esse guard além de sessão, papel, contrato e consentimento.

A AV11 habilita avaliação humana, a AV12 habilita aula particular e a AV13 habilita mentoria com plano de desenvolvimento. A aprovação comercial de cada oferta respeita a disponibilidade do serviço no servidor.

## AV06 — perfil profissional e aprovação

A conta Matraca habilita o segundo perfil com confirmação da senha atual. A elevação de capacidade emite uma nova sessão. A navegação entre áreas ativas usa a identidade existente. Professor institucional conserva o seu papel. [Contrato de identidade](IDENTITY.md#conta-dupla-no-matraca)

| Entrada | Ator e efeito |
| --- | --- |
| `GET /api/marketplace/me/mentor-profile` e `/history` | Mentor lê rascunho, candidatura, versão publicada elegível, metadados dos próprios anexos e histórico |
| `PUT /api/marketplace/me/mentor-profile` | Salva rascunho, `avatarAssetId` opcional e até três `proofAssetIds`, com `expectedRevision` |
| `POST /api/marketplace/me/mentor-profile/submit` e `/withdraw` | Envia ou retira a revisão atual, com as revisões do perfil e da candidatura |
| `GET /api/marketplace/mentors` e `/:id` | Leitura pública em host Matraca. Lista limitada por página, ordenada por publicação recente e ID |
| `GET /api/backoffice/marketplace/mentor-profiles`, `/:userId` e `/:userId/history` | Operador consulta fila paginada, detalhe e histórico |
| `POST /api/backoffice/marketplace/mentor-profiles/:userId/decisions` | Operador usa as duas revisões e informa motivo para aprovar, devolver, suspender ou reabrir |

A submissão exige nome profissional, apresentação de ao menos vinte caracteres, especialidades, idiomas, formatos e áreas de atuação. A submissão congela a revisão até retirada ou decisão. Rejeição, nova edição e reapresentação não substituem um snapshot aprovado enquanto a candidatura continuar aprovada. Suspensão encerra a análise e esconde perfil e foto. A reabertura leva a candidatura a rascunho e exige nova submissão e aprovação. As decisões são históricas, com ator e escopo separados. A aprovação revisa a apresentação do perfil.

O DTO público projeta o ID profissional, nome, apresentação, especialidades, idiomas, experiência declarada, formatos, áreas de atuação e URL da foto aprovada. A lista e o detalhe usam a elegibilidade atual. Contatos da conta, provas, motivos, dados de clientes e chaves de armazenamento ficam em respostas privadas ou no servidor, conforme o papel. Os três tipos declarados ajudam a entender a área do mentor. Disponibilidade, ofertas e filtros de serviço pertencem à AV07.

### Fotos e comprovações

- `POST /api/marketplace/me/mentor-assets?kind=avatar|proof` recebe multipart com um campo `file` e devolve `201` com metadados. O upload cria um arquivo sem vínculo. Somente salvar o rascunho com a revisão atual associa a imagem ao perfil.
- `GET /api/marketplace/me/mentor-assets/:assetId` serve o arquivo ao dono, com validade atual. `DELETE` aposenta e remove um arquivo sem referência. Arquivo em rascunho ou snapshot precisa ser desvinculado antes da exclusão.
- `GET /api/marketplace/mentors/:id/avatar` serve a foto da publicação elegível. `GET /api/backoffice/marketplace/mentor-profiles/:userId/assets/:assetId` serve a foto e as provas vinculadas à submissão corrente em análise e registra o acesso em janelas de dez minutos.
- As respostas binárias usam WebP, `no-store` e `nosniff`. JPEG, PNG e WebP estáticos de até 2 MiB e 4096 pixels por dimensão passam por validação e recodificação sem metadados. O limite de decodificação é 16 milhões de pixels. A foto resultante tem até 1024 pixels por dimensão e a comprovação até 2048, preservando a proporção.
- A S03 reserva capacidade antes de ler multipart, contabiliza bytes normalizados e exclui resíduos de envio sem commit. A retenção remove arquivos já gravados sem vínculo após 24 horas e comprovações após 30 dias. O acesso da comprovação expira no prazo mesmo antes da limpeza. A trilha de acesso dura até 90 dias. Expurgo de conta ou organização elimina o perfil, arquivos, motivos e acessos abrangidos. [Operação local](../OPERATIONS.md#retenção-e-remoção-local)

## AV07 — ofertas e catálogo

Mentores elegíveis editam ofertas de aula particular, avaliação humana de vídeo/áudio e mentoria com plano de desenvolvimento. O rascunho tem revisão própria. Alterar conteúdo, publicar, pausar, retomar ou arquivar valida a revisão esperada da oferta. A primeira criação usa `clientKey` e fingerprint do conteúdo normalizado. Repetir a chave com os mesmos dados devolve a oferta existente. Dados divergentes com a mesma chave retornam conflito.

| Família HTTP | Operações |
| --- | --- |
| `GET/POST /api/marketplace/me/offers` | Lista e criação de oferta própria. A lista pagina e informa a visibilidade efetiva |
| `GET/PUT /api/marketplace/me/offers/:id` | Lê estado e rascunho; salva edição sem trocar a versão pública |
| `GET /api/marketplace/me/offers/:id/preview` e `POST /publish` | Prévia canônica do documento e confirmação por revisão e `policyVersion` |
| `POST /api/marketplace/me/offers/:id/pause`, `/resume` e `/archive` | Controla exposição. A retomada confirma a política da versão publicada e revalida a elegibilidade. Arquivo é terminal |
| `GET /api/marketplace/me/offers/:id/versions` | Histórico paginado, com os documentos comerciais persistidos |
| `GET /api/marketplace/offers` e `/:id` | Catálogo e detalhe público no host Matraca, somente com a versão ativa elegível |

Publicar exige preço inteiro positivo em centavos de BRL, título, descrição, objetivo, itens incluídos, insumos, idioma, formato e capacidade declarada, além dos limites do serviço. O teto técnico da demonstração é 100.000.000 centavos. A disponibilidade em data opcional é uma indicação do mentor. Os defaults do formulário sugerem aula de 50 minutos, avaliação de até cinco minutos de mídia e entrega em até 72 horas e mentoria de quatro semanas com dois encontros de 50 minutos. A prévia expõe as quantidades, exclusões, dados necessários e condições de demonstração antes da confirmação.

Uma publicação guarda o documento comercial em `mentor_offer_versions` e move o ponteiro em `mentor_offers`. Alterar rascunho conserva preço e termos da versão vigente. A versão contém a política de demonstração aplicada quando publicada. Revisões antigas do perfil não são copiadas para a oferta. O catálogo usa nome e foto do snapshot profissional aprovado atual e revalida papel, conta, host, candidatura, tipo, idioma e formato. Suspender a candidatura pausa ofertas publicadas na mesma transação. Após nova aprovação, retomar exige ação explícita.

O catálogo filtra por serviço, termo, especialidade, idioma, formato, mentor, faixa de preço, data declarada ou prazo de avaliação humana. A busca textual é literal e as páginas têm tamanho limitado, ordenadas por publicação recente ou preço com desempate por ID. A data declarada não cria horário ou reserva. Respostas públicas entregam o documento comercial e a identidade profissional projetada, sem rascunhos, outra versão ou dados privados.

Publicação de oferta e envio de proposta têm autorizações próprias. O catálogo informa `canContract` conforme a disponibilidade do serviço no servidor. A remoção explícita da conta apaga ofertas e versões após desvincular os documentos de pedido. [Preço e créditos](../CREDITOS_E_COBRANCA.md#preço-do-atendimento-humano) · [Retenção](../OPERATIONS.md#retenção-e-remoção-local)

## AV08 — pedidos, propostas e conversa

O cliente Matraca salva um briefing e decide quando publicar sua versão resumida. O mural exige mentor ativo e aprovado no mesmo host e organização. Sua resposta contém ID do pedido, versão, serviço, resumo, prazo e relógio do servidor. Nome da conta, contatos, anotações privadas e materiais do cliente ficam fora do mural. A prévia apresenta os mesmos campos que serão compartilhados e bloqueia padrões de contato no resumo.

| Família HTTP | Operações |
| --- | --- |
| `/api/marketplace/me/requests` | Cria e lista pedidos do cliente. Detalhe, prévia, publicação, pausa, retomada, cancelamento e histórico usam o próprio pedido |
| `GET /api/marketplace/requests` e `/:id` | Mural restrito, com filtros, paginação, exclusão de pedidos próprios ou de pessoas bloqueadas e disponibilidade efetiva |
| `POST /api/marketplace/requests/:id/proposals/preview` e `/proposals` | Prévia sem escrita e envio da proposta pelo mentor, com versão atual do pedido, condições comerciais e validade |
| `GET /api/marketplace/me/proposals`, `/me/requests/:id/proposals` e `/proposals/:id` | Histórico próprio e comparação do cliente. Revisão, retirada e versões do serviço ficam sob a proposta |
| `POST /api/marketplace/me/requests/:id/select` e `/release-selection` | Seleciona uma versão exata de proposta de forma temporária ou encerra a reserva |
| `/api/marketplace/proposals/:id/messages`, `/block`, `/unblock` e `/reports` | Conversa textual, bloqueio e denúncia no par autorizado |
| `GET /api/marketplace/me/blocks` e `POST /api/marketplace/me/blocks/:blockId/unblock` | Lista os bloqueios que a própria pessoa criou e permite desfazê-los por referência opaca e revisão atual |
| `/api/backoffice/marketplace/reports` | Fila e decisão do operador, com contexto limitado ao caso aberto |

A publicação guarda uma versão imutável e exige confirmação após a prévia. Editar anotações privadas não muda o resumo, as propostas nem a data de expiração. Publicar outro resumo deixa as propostas que responderam à versão antiga consultáveis em privado e exige revisão antes de selecionar. A abertura usa uma janela declarada de um a trinta dias. Retomar pedido pausado conserva o prazo original. Todo conteúdo do agregado tem horizonte máximo de 365 dias desde a criação do pedido.

O mentor envia uma proposta lógica por pedido e pode revisar suas condições por nova versão. Validade relativa de uma a 720 horas é convertida pelo relógio do banco e limitada ao prazo do pedido. A versão conserva a política, o preço em BRL e a referência do resumo. O cliente compara as propostas do próprio pedido. Mentores consultam as próprias propostas e não recebem as condições dos concorrentes. O reenvio idempotente retorna a mesma identidade e a repetição com conteúdo divergente retorna conflito.

A seleção usa a revisão do pedido e da proposta e a versão comercial explícita. A reserva dura até quinze minutos ou até o primeiro prazo de expiração aplicável. O banco mantém uma reserva por pedido. Expiração, suspensão ou bloqueio retiram sua elegibilidade. Uma nova aprovação não reativa reserva encerrada por suspensão. O comando conserva o resultado do reenvio com a mesma chave, inclusive depois do fim da reserva. Selecionar não cria cobrança, pedido de serviço, crédito ou acesso a materiais.

Mensagens são de texto simples e referenciam a versão vista pelo remetente. Cotas por conversa e por conta limitam envios e são transacionais. Bloqueio de qualquer lado fecha novos envios, propostas e seleções e encerra reservas entre as duas pessoas. A área Pessoas bloqueadas permite desfazer um bloqueio próprio depois que a proposta e a conversa saem da retenção. A migração 028 atribui referências aleatórias aos bloqueios existentes e novos. A referência e a revisão identificam o próprio bloqueio, mantendo anônima a conta da outra pessoa. Denúncias ficam privadas para o autor e para a operação. A operação vê contexto limitado e auditado enquanto o caso está aberto e pode ocultar apenas a mensagem denunciada. A exclusão de uma conta retira o acesso ao par antes da remoção física. [Retenção](../OPERATIONS.md#retenção-e-remoção-local)

## AV09 — pedidos e checkout simulado

O cliente pode revisar uma prévia do pedido de serviço por oferta publicada ou por seleção de proposta. A prévia calcula preço e política no servidor e apresenta as condições que o cliente vai confirmar. A criação exige a referência da versão, a confirmação explícita, o fingerprint da prévia e uma chave de idempotência. Reenvio idêntico devolve o pedido original. Um preço novo exige nova prévia para uma compra nova. A vigência do checkout é de até quinze minutos e respeita o prazo da seleção quando a origem é uma proposta.

| Família HTTP | Operações |
| --- | --- |
| `POST /api/marketplace/me/orders/preview` | Prévia sem escrita com oferta exata ou proposta reservada |
| `POST /api/marketplace/me/orders` | Criação do pedido em espera de pagamento |
| `GET /api/marketplace/me/orders` e `GET /api/marketplace/orders/:id` | Lista e detalhe privados para as duas partes |
| `POST /api/marketplace/orders/:id/simulate-payment` | Cliente inicia simulação por chave de evento. O servidor escolhe o resultado |
| `POST /api/marketplace/orders/:id/cancel` | Cancelamento com revisão e chave do comando |
| `/api/backoffice/marketplace/orders` | Lista, detalhe e cancelamento no escopo do operador, com projeção financeira mínima |

Pagamento aprovado durante a vigência passa o pedido a **aguardando insumos**. Na origem por proposta, a mesma transação converte a reserva, encerra a demanda como contratada e identifica a proposta vencedora. Recusa ou cancelamento termina aquela tentativa. Aprovação que chega após retirada da autorização, cancelamento ou expiração é conciliada com captura e estorno integral, sem ativação. Um callback iniciado pelo cliente pode terminar a conciliação mesmo após revogação da sessão, enquanto a resposta continua exigindo autenticação.

As condições e valores são imutáveis. O documento comercial tem horizonte máximo de 365 dias a partir da criação do pedido de serviço, limitado pelo horizonte do pedido de ajuda de origem. A exclusão explícita encerra e compensa o que ainda estiver em aberto na AV09, apaga as condições copiadas e conserva valores e eventos financeiros mínimos. A expiração não permite recuperar uma cópia pela fonte ainda existente. [Preço e créditos](../CREDITOS_E_COBRANCA.md#preço-do-atendimento-humano) · [Retenção](../OPERATIONS.md#retenção-e-remoção-local)

As regressões da AV09 usam `AppOptions.marketplaceCheckoutFixture` fornecida por testes isolados. A contratação normal de avaliação humana aplica os pré-requisitos da AV11. A leitura de materiais exige uma concessão específica.

## AV10 — consentimento e leitura de insumos

O cliente de um pedido pago escolhe uma gravação própria e confirma destinatário, finalidade e prazo. A prévia confere formato, duração e disponibilidade até a entrega, mais 48 horas para pedir esclarecimento e 48 horas para a resposta. O servidor mantém a retenção original do arquivo e vincula a concessão ao pedido. Um relatório de IA associado à gravação pode ser acrescentado mediante confirmação separada. Revogar ou substituir a gravação encerra o acesso derivado. Revogar apenas o relatório conserva a concessão da gravação.

| Família HTTP | Operações |
| --- | --- |
| `GET /api/marketplace/orders/:id/materials` e `/candidates` | Estado do pedido e candidatos privados para o cliente |
| `POST /api/marketplace/orders/:id/materials/preview` e `/grants` | Conferência e confirmação explícita com revisão própria e chave |
| `POST /api/marketplace/orders/:id/materials/:grantId/revoke` | Retira a autorização com revisão e reenvio seguro |
| `GET/HEAD /api/marketplace/orders/:id/materials/:grantId/media` | Reprodução e faixa da gravação autorizada |
| `GET /api/marketplace/orders/:id/materials/:grantId/report` e `/export` | Projeção pedagógica do relatório e exportação privada |
| `GET /api/backoffice/marketplace/orders/:id/materials` | Situação operacional no escopo do operador |

As URLs privadas revalidam a concessão, os participantes e o pedido. Uma leitura aberta tem lease curta, limitada pelo prazo da concessão, do recurso e da conexão. A revogação encerra novos acessos e invalida leitores existentes. O estado operacional indica insumo disponível, ausente ou bloqueado. O relatório consentido contém a projeção pedagógica, separada das informações da conta e do uso do provedor.

O expurgo de qualquer parte apaga concessões e trilhas selecionadas. A exclusão do mentor preserva o arquivo próprio do cliente. No expurgo da gravação, o servidor marca a mídia indisponível e termina leitores temporários antes de remover os bytes. Comprovantes e fatos financeiros seguem a política da AV09. [Gravações](RECORDINGS.md) · [Retenção](../OPERATIONS.md#retenção-e-remoção-local)

## AV11 — avaliação humana avulsa

Prévia, confirmação e pagamento de avaliação humana verificam a disponibilidade de uma gravação própria com formato, duração e horizonte de retenção compatíveis. A confirmação comercial conserva somente o acordo. O cliente escolhe a gravação e autoriza o mentor por pedido, depois do pagamento, pelo fluxo de consentimento da AV10. Se o arquivo deixar de atender às condições antes da aprovação, a simulação compensa a captura e preserva o recibo.

O prazo parte da autorização válida da gravação. O mentor contratado inicia o trabalho com a gravação concedida, registra critérios e trechos no rascunho privado e publica uma devolutiva com prioridades de prática. Critérios visuais em áudio ficam sem nota. A devolutiva admite um pedido de esclarecimento em 48 horas e uma resposta em até 48 horas. A autorização original fica vinculada à avaliação durante esse período, com revogação explícita disponível ao cliente. O ajuste gera uma versão nova. O cliente pode consultar as versões e fazer outra prática vinculada à gravação de origem. A avaliação humana não gera avaliação de IA nem consumo de carteira.

O cancelamento anterior ao início e o cancelamento voluntário pelo mentor mantêm a reversão integral simulada. Após início, cancelamento solicitado pelo cliente ou pela operação, revogação de mídia usada em trabalho em andamento ou perda do insumo interrompem esse trabalho e registram a situação para tratamento operacional. Entregas anteriores permanecem consultáveis dentro do escopo e prazo autorizados. O backoffice vê a situação operacional pelo pedido e conserva o comprovante mínimo. O conteúdo da avaliação permanece com os participantes.

| Endpoint sob `/api/marketplace/orders/:id/human-review` | Operação |
| --- | --- |
| `GET` no caminho base, `GET /versions/:version` | Estado e versões entregues para os participantes elegíveis |
| `POST /start`, `PUT /draft`, `POST /submit` | Início com concessão explícita, edição do mentor e entrega versionada |
| `POST /clarification`, `POST /accept` | Solicitação de ajuste ou aceite pelo cliente do pedido |

Os comandos exigem revisão esperada e chave idempotente. A outbox local registra entrega, esclarecimento e aceite. O transporte externo de notificações e o tratamento financeiro de casos parciais ficam para as fases de operação.

## AV12 — agenda e aula particular

Cada mentor tem uma agenda com fuso IANA, faixas semanais, exceções por data, antecedência mínima e intervalos antes e depois do encontro. A exceção substitui as faixas da data e pode fechar o dia. O checkout lista horários de acordo com a duração congelada na oferta ou proposta, a agenda atual, os intervalos e a ocupação de todos os encontros daquele mentor. Horas locais inexistentes ficam fora da lista. Horas repetidas usam instantes UTC distintos, com o deslocamento de fuso disponível na seleção.

A confirmação do pedido reserva o horário por até 15 minutos, limitado pelo início do encontro e pelo prazo da seleção da proposta. O servidor revalida sob a trava da agenda. A aprovação do pagamento confirma a reserva e inicializa a aula na mesma transação. Aprovação tardia registra captura e estorno simulados, sem recuperar o horário. A remarcação cria uma nova reserva temporária para a contraparte aceitar. A confirmação troca o horário, retira o destino anterior e agenda os lembretes da nova reserva. A recusa ou expiração mantém o horário anterior.

| Família HTTP | Operação |
| --- | --- |
| `GET/PUT /api/marketplace/me/calendar` | Disponibilidade própria do mentor com revisão esperada |
| `POST /api/marketplace/me/orders/slots` | Horários disponíveis para a origem exata do checkout |
| `POST /api/marketplace/me/orders/preview` e criação | Prévia por horário e reserva atômica no pedido |
| `/api/marketplace/orders/:id/booking` | Reserva, horários de remarcação, convite, aceite e recusa |
| `/api/marketplace/orders/:id/lesson` | Destino, declarações de presença, resumo do mentor e aceite do cliente |

A aula online aceita link HTTPS informado pelo mentor. A presencial usa endereço informado pelo mentor. A tela revalida o destino privado ao voltar à aba e durante a consulta da aula. O lembrete é registrado localmente com referência ao encontro. Depois do horário, cada parte pode registrar o que observou. Duas confirmações de realização liberam o resumo e a próxima prática. Um relato de ausência abre encaminhamento e relatos divergentes ficam registrados para a operação. O aceite do resumo encerra novas autorizações de material para aquela aula. As que já foram concedidas mantêm suas condições e continuam revogáveis.

O cliente pode cancelar com estorno integral simulado até o limite de 24 horas antes do início, inclusive. A versão `marketplace-payment-private-lesson-v1` vincula a regra ao snapshot financeiro aceito. Depois desse limite, a operação recebe o motivo e o horário de abertura do caso com os movimentos preservados. O cancelamento voluntário do mentor pode reverter integralmente um encontro ainda sem realização. O comando exige o modo de cancelamento consultado e a reserva quando ela está visível. A interface reconfirma quando esses dados mudam. As decisões operacionais e a liquidação permanecem no escopo da AV15.

## AV13 — mentoria e plano de desenvolvimento

A oferta ou proposta congela quantidade e duração dos encontros, semanas de atividades, limite semanal de check-ins e prazo de resposta. A prévia mostra o período calculado a partir do primeiro horário no fuso IANA da agenda. O período de atividades tem sete dias corridos por semana. A janela de fechamento preserva os prazos dos check-ins já recebidos. Os dias úteis do piloto contam de segunda a sexta no fuso contratado. A busca só oferece horários que permitem concluir toda a janela dentro da retenção.

O pagamento simulado confirma a primeira reserva e cria o programa e seus encontros na mesma transação. Outros horários podem ser reservados dentro do período, respeitando a ordem dos encontros e a ocupação comum de aulas e mentorias. A remarcação conserva o encontro anterior até o aceite da outra parte e retira o destino anterior. Ambos os participantes registram presença após o horário. Ausência ou contestação preserva a captura e encaminha o caso.

| Caminho relativo a `/api/marketplace/orders/:id/program` | Operação |
| --- | --- |
| `GET /`, `POST /plan` e `POST /progress` | Programa, diagnóstico e plano assinados pelo mentor, com versões e progresso escrito pelo cliente |
| `GET /plan/history` | Página anterior de versões assinadas, com cursor por versão |
| `POST /check-ins` e `POST /check-ins/:checkInId/reply` | Check-in semanal, prazo, evidência opcional e resposta assinada |
| `GET /meetings/:meetingNumber/booking`, `GET /meetings/:meetingNumber/slots` e `POST /meetings/:meetingNumber/booking` | Horários e agenda de cada encontro |
| `/meetings/:meetingNumber/reschedule`, `/venue` e `/attendance` | Remarcação bilateral, destino privado e presença |
| `POST /final` e `POST /accept` | Revisão final assinada e aceite da versão pelo cliente |

Os comandos registram revisão esperada e chave de reenvio. A revisão final exige a realização dos encontros, a conclusão dos itens obrigatórios e a resposta aos check-ins existentes. O mentor entrega na janela de fechamento, e o cliente pode aceitar a versão publicada dentro da retenção do pedido. A continuidade exige nova contratação.

Uma gravação ou um relatório compartilhado pode acompanhar um check-in do próprio pedido. A validade da concessão respeita a primeira data entre o fim das atividades, o prazo do pedido, o prazo do recurso e a expiração da concessão principal, se aplicável. Revogação, aceite ou encaminhamento operacional retiram o acesso. O texto já entregue conserva autoria e histórico. Na retenção, saem os conteúdos, comandos, encontros e referências à mídia. O comprovante e o encaminhamento operacional mínimo permanecem.

## AV14 — acompanhamento, conversa e notificações

A lista `GET /api/marketplace/me/orders` aceita `side`, `focus`, `deadline`, `page` e `pageSize`. Filtros por situação e prazo incidem antes da paginação. O cliente consulta `GET /api/marketplace/me/orders/attention` para o cartão Hoje. O resultado do cartão só contém o ID do pedido, o serviço e a ação com seu prazo. Destinos privados dos encontros e documentos continuam nos detalhes autorizados.

Em `/api/marketplace/orders/:id/conversation`, as duas partes podem consultar as mensagens e registrar leitura por revisão. O envio confere a revisão esperada e a chave de repetição. Por oferta direta, a conversa começa vazia após a contratação. Por seleção, a lista projeta o histórico da versão contratada até a conversão e segue com as novas mensagens. Uma referência de material é validada contra a concessão específica do pedido. A revogação remove o acesso à referência e preserva o registro de que ela existiu.

A denúncia do pedido usa a mesma trilha de decisão e auditoria da moderação de proposta. O contexto aparece ao operador no caso aberto. Uma denúncia referente à mensagem da proposta se vincula à mensagem original, inclusive quando criada a partir do pedido. A administração dos bloqueios continua disponível se o bloqueio retirou o acesso à conversa.

A central `/api/marketplace/me/notifications` lista somente avisos elegíveis do perfil consultado. Leitura é idempotente. Os lembretes obedecem à preferência da identidade e a uma chave operacional comum para tela e worker. Minimizam-se os dados armazenados por evento, com tipo, destinatário, origem e datas. A fila usa leases, recuperação após reinício e arquivo local por evento. A migração 035 cria os registros e gatilhos, e a 036 cria as conversas e protege autoria, revisão e escopo no banco. [Operação local](../OPERATIONS.md#caixa-local-de-notificações)

## AV15 — casos de serviço e financeiro

O participante consulta e abre casos em `/api/marketplace/orders/:id/cases`. A resposta é registrada em `/cases/:caseId/responses` sob o mesmo pedido. Motivos e encontros elegíveis dependem dos fatos daquele pedido. A operação consulta `/api/backoffice/marketplace/cases` e registra decisão em `/cases/:id/decision`. A leitura operacional de contexto é auditada. As manifestações privadas ficam visíveis ao autor e à operação. A fundamentação da decisão fica disponível às partes durante a retenção.

A migração 038 unifica os encaminhamentos em um caso aberto por pedido, com fatos de origem, revisão, trilha e repetição da chave de comando. A resposta e a decisão exigem a revisão esperada. Uma decisão resolve o caso, registra o estorno cabível e encerra o atendimento na mesma transação. A liberação alcança reservas futuras e temporárias. Presença, autoria, entregas e lançamentos anteriores ficam no histórico correspondente.

A migração 037 mantém a captura congelada e permite estornos parciais sucessivos até o saldo original. O integral posterior devolve o remanescente. A autorização de repasse preserva prova mínima de aceite ou decisão, independente da retenção da entrega. A fila realiza uma liquidação simulada por pedido, com lease e repetição limitada. Um estorno posterior gera compensação ligada ao lançamento de estorno. [Arredondamento e exemplos](../CREDITOS_E_COBRANCA.md#estorno-e-repasse-na-simulação)

O extrato paginado de `GET /api/marketplace/me/finance` usa a identidade de mentor do Matraca e os pedidos do próprio perfil. O comprovante do pedido exibe a devolução bruta acumulada. A operação pode reencaminhar falhas de repasse com revisão da geração e uma chave de comando. A retenção remove as manifestações, os textos de fundamentação e as leituras conforme a vigência. O fundamento estruturado e os valores permanecem consultáveis. O caso conserva o direito a estorno integral quando a política do pedido o determina. [Operações](../OPERATIONS.md#casos-de-serviço-e-repasse-local)

## AV16 — reputação e curadoria

A migração 039 vincula a avaliação ao comprador do pedido, à captura registrada e à prova de aceite explícito da entrega. Há uma avaliação por pedido e as revisões e respostas registram autoria. A aceitação comprovada continua válida para autoria após uma decisão financeira posterior. A publicação, a resposta e a denúncia usam chave de intenção e revisão.

O perfil público só agrega notas vigentes de avaliações visíveis. A resposta do mentor tem visibilidade própria. A denúncia fixa a versão examinada e aguarda decisão. A operação pode ocultar ou restaurar o conteúdo correspondente com justificativa auditada. O DTO público traz nota, comentário, resposta e tipo de serviço, com identificador próprio para a avaliação. Expiração, suspensão do perfil e expurgo retiram o conteúdo do escopo público. [Guia do piloto](../GUIA_DO_PILOTO.md#avaliações-públicas-e-continuidade-da-prática)

A migração 040 registra a curadoria de perfil, oferta e demanda com motivo, revisão esperada e versão da publicação examinada. Ocultar também bloqueia acesso direto, descoberta e admissão de novos pedidos. Restaurar volta a aplicar os predicados de publicação e vigência. Reservas e checkouts anteriores à ocultação perdem validade, inclusive após restauração. Uma aprovação simulada já em trânsito é conciliada pela regra existente. A curadoria mantém documentos e conversa autorizada dos pedidos firmados. [Operações](../OPERATIONS.md#curadoria-reputação-e-métricas-avulsas)

## Invariantes aprovadas para as fases seguintes

- Identidade por organização e sessão por host continuam independentes de candidatura. Mentor avulso não usa o predicado escolar `assertStudentScope` para obter acesso contratado.
- Pedido, pagamento, entrega, disputa e repasse possuem estados separados. Seleção/compra exige serviço habilitado, participantes elegíveis e snapshot; pagamento não concede material implicitamente.
- Uma concessão humana identifica destinatário, recurso, finalidade e validade e é distinta do consentimento da IA. Expurgo explícito prevalece sobre contrato; retenção não é prorrogada por contratação.
- Criações repetíveis usam chave idempotente/fingerprint, revisões usam CAS e comandos revalidam após locks. Tabelas de domínios posteriores serão criadas somente quando houver implementação que as utilize.

## Rollback e validação

Rollback da AV01 desativa o registro HTTP e reverte o código, conservando a migração aditiva e as identidades. Uma versão anterior não deve converter mentor em professor para recuperar acesso; deixa essa capacidade indisponível. O registro de migração não deve ser removido nem ter seu checksum alterado.

A cobertura de AV01 usa schema/storage sintéticos, conta cliente, mentor sem aluno, conta dupla, aprovação/suspensão/expurgo e tenants independentes. Verifica os gates no servidor, preservação de ID/carteira e upgrade da migração 019. Resultados efetivamente executados ficam no registro SPI/PR, sem antecipar aprovação das jornadas completas AM02, AM30 e AM34.
