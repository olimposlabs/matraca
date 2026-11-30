# Jornada avulsa e marketplace de mentores · plano SPI

Plano de implementação aprovado pelo fundador em 30/11/2026, após a apresentação da proposta na PR #36. A instrução “Pode tocar o plano SPI! Não pare por nada!” autoriza executar AV01–AV17, incluindo as premissas explicitadas neste documento, sem validações manuais intermediárias. Permanecem os gates técnicos, a revisão independente após cinco minutos sem resposta útil do Codex, o ambiente local e a ausência de deploy. As seções descritas como propostas registram as escolhas do plano aprovado; preços/comissão comerciais finais e provedores futuros continuam pendentes. O [registro SPI](EXECUCAO_SPI.md) distingue implementação, validação e integração de cada fase.

## 1. Resultado pretendido e decisões recebidas

O Matraca avulso passa a organizar a experiência em torno da fala que o cliente precisa preparar e da evolução que quer acompanhar. O cliente poderá praticar sozinho, usar avaliação por IA, contratar um mentor ou publicar uma necessidade para receber propostas. Um curso será um recurso da jornada, sem ser condição para praticar ou contratar.

Requisitos expressos em 30/11/2026:

- Priorizar a relação direta entre cliente avulso e Matraca, preservando as organizações existentes.
- Criar marketplace bilateral: mentores oferecem serviços e clientes publicam pedidos de ajuda.
- Oferecer **aula particular**, **avaliação humana de vídeo/áudio** e **mentoria + plano de desenvolvimento**.
- Ter cadastros de cliente e de mentor no avulso, com login por senha; link somente no fluxo “Esqueci minha senha”.
- Usar SPI; aguardar no máximo cinco minutos por resposta do Codex Review no GitHub e continuar pelo mecanismo substituto quando não responder.
- Deixar toda homologação manual para uma rodada posterior, sem bloqueios manuais intermediários.
- Aproveitar capacidade de trabalho com paralelismo útil. O prazo de um reset não substitui os gates de correção e integridade.

Continuam vigentes: desenvolvimento local, AWS como destino futuro e ausência de deploy. E-mail, pagamento e repasse continuarão simulados nesta ampliação. A OpenAI real já existe e conserva suas autorizações, orçamento, consentimentos e limites; testes novos usarão mock/transporte substituto por padrão.

## 2. Baseline verificada e o que será reutilizado

Base de planejamento: `main`, SHA `a15fc0161be047afdf9e1f947b6d78bfb76f9100`, remoto `olimposlabs/matraca`. O checkout original em Documents estava em `3e41ad9ac03616004bd57d3d882f50676ef8662f` e contém arquivos descarregados pelo iCloud. A leitura e a preparação documental usam checkout independente, sem atualizar, resetar ou substituir o ambiente original. Cada fase deverá registrar o SHA corrente de integração; este SHA não congela futuras integrações legítimas.

| Área | Observado no código atual | Lacuna para a nova jornada |
| --- | --- | --- |
| Identidade | Conta por organização, sessão por host, magic link com intenção de navegador e confirmação explícita; cotas e revogação durável | Senha, verificação por código, recuperação exclusiva, perfil/capacidade de mentor e migração dos acessos |
| Jornada | Profissão, experiência, objetivos, base/diagnóstico, cursos, prática livre e sugestões determinísticas | Objetivo com situação/prazo, rotina, página Hoje, plano autônomo e ligação com contratação |
| Avaliação | Upload privado, duração verificada, player, mock/OpenAI, orçamento, consentimento por gravação, relatório e carteira transacionais | Compartilhamento humano por pedido, revisão sem avaliação IA prévia e entrega comercial |
| Evolução | Comparação por provedor e rubrica; ausência de relatório após retenção é tratada | Comparação por objetivo/tentativa e visões conectadas a serviços humanos |
| Mentoria | Professor aprovado com escola/turma; registros e revisões com autoria, plano com revisão otimista | Mentor avulso, acesso contratual limitado, plano próprio do cliente e pacote de acompanhamento |
| Comércio | Cursos/pacotes, snapshots de preço e concessão idempotente; faturamento white label | Oferta de serviço, proposta, agenda, entrega, disputa, comissão e repasse simulado |
| Privacidade | Retenção, desidentificação, consentimento para IA, auditoria de acesso sensível, banco com papéis separados | Incluir os novos dados, permissões humanas e efeitos do expurgo em contratos ativos |
| Qualidade | CI com segurança de insumos, tipos, lint, banco, mídia, testes, build e Chromium de segurança web | Novos E2E de negócio; a suíte completa `test:e2e` atual não roda nesse workflow |

Fontes: [identidade](technical/IDENTITY.md), [jornada](technical/JOURNEY.md), [mentoria escolar](technical/MENTORING.md), [comércio](technical/COMMERCE.md), [OpenAI](technical/OPENAI.md), [operações](OPERATIONS.md), [testes](TESTING.md), [registro SPI](EXECUCAO_SPI.md); módulos `server/auth.ts`, `server/journey.ts`, `server/mentoring.ts`, `server/commerce.ts`, `server/privacy-retention.ts`, `server/permissions.ts` e correspondentes no cliente.

Os resultados históricos de 378 testes e das jornadas anteriores pertencem ao SPI de segurança registrado. Não são uma execução de testes deste plano. Migrações 001–019 já existem; novas migrações usarão o próximo número livre quando a fase começar.

Divergências encontradas: o README ainda descrevia toda IA como simulada apesar da integração real; o contrato de mentoria ainda descrevia rotas e E2E como pendentes apesar da integração da F10; o plano original tem linguagem prospectiva de novembro. Corrigir afirmações correntes verificáveis e preservar registros históricos, sem transformar proposta em funcionalidade existente.

## 3. Experiência proposta

### 3.1 Cliente: da necessidade à próxima prática

1. **Escolher por que chegou.** “Preparar uma fala importante”, “Criar uma rotina de prática” ou “Encontrar ajuda de um mentor”. A pessoa pode explorar ofertas antes de se cadastrar.
2. **Cadastrar e entrar.** Nome, e-mail e senha; verificação do e-mail por código digitável. Cadastro de cliente e de mentor têm chamadas distintas. Não exigir profissão, compra ou curso para abrir a conta.
3. **Definir uma meta concreta.** Situação, público, mensagem, resultado desejado, data opcional, experiência e tempo disponível. As informações complementares podem ser preenchidas depois.
4. **Receber uma próxima ação.** Escolher modelo de prática, entrar pela base ou mapear necessidades. Sem evidência suficiente, sugerir uma amostra adequada; não atribuir proficiência ampla a trinta segundos de fala.
5. **Praticar.** Gravar ou enviar áudio/vídeo, conferir a mídia, a duração e o consumo estimado/verificado antes de pedir avaliação. Manter a prática livre com cursos desligados.
6. **Entender o feedback.** Separar relatório real, simulado, humano e autoavaliação. Apresentar evidências e uma prioridade escolhida para o próximo treino, mantendo o relatório completo.
7. **Repetir com intenção.** Relacionar a nova tentativa à anterior e à meta. Comparar apenas contexto, modalidade, provedor e rubrica compatíveis; ausência de evidência continua explícita.
8. **Buscar apoio quando fizer sentido.** Avaliação humana a partir da gravação; aula para preparar uma ocasião; mentoria para desenvolver uma sequência de metas. Não exigir IA antes da contratação.
9. **Retomar.** Página Hoje mostra próxima prática, plano, entregas, encontro futuro e saldo. Rotina pode ser pausada ou remarcada sem apagar progresso nem aplicar punição.

Navegação avulsa proposta: **Hoje, Praticar, Evolução, Mentores, Meus pedidos e Conta**. Cursos e materiais ficam acessíveis dentro da aprendizagem. Carteira e compras ficam em Conta, com atalhos contextuais. A área escolar conserva suas rotas, turmas e permissões. Uma mesma pessoa com capacidades de cliente e mentor alterna a área explicitamente.

Biblioteca inicial de situações: apresentação pessoal, reunião, entrevista, pitch/proposta, objeção comercial, explicação técnica, alinhamento de equipe, conversa difícil, apresentação com perguntas e improviso. Cada modelo define objetivo, público, orientação, duração e critérios observáveis. Reutilizar o curso autoral; não criar dez cursos paralelos. O posicionamento acompanha [o plano direto existente](marketing/2026-11/PLANO_DIRETO.md): “Pratique a fala que você precisa usar.”

### 3.2 Mentor: da inscrição à entrega

Cadastro → verificação de e-mail → perfil em rascunho → submissão → aprovação operacional → publicação de serviços → disponibilidade/capacidade → propostas ou contratações → materiais autorizados → entrega → aceite → financeiro simulado e reputação.

Perfil público: nome de exibição, foto opcional, apresentação, especialidades, idiomas, experiência declarada, formatos atendidos, serviços e avaliações de pedidos concluídos. Comprovações ficam privadas. Um selo de cadastro aprovado não afirma certificação, resultado garantido nem verificação que não ocorreu. Rejeição permite correção e nova submissão; suspensão oculta ofertas e abre tratamento explícito dos pedidos ativos.

Painel do mentor: fila por prazo, agenda, propostas, contratos, materiais compartilhados, entregas/ajustes, programas em andamento, notificações e valores simulados. Ter perfil de mentor não concede papel de professor escolar, acesso a todos os alunos ou poder de alterar o próprio histórico como cliente.

### 3.3 Marketplace em duas direções

**Oferta:** busca por objetivo, serviço, especialidade, idioma, modalidade, preço, prazo e disponibilidade. Perfil → oferta com escopo → condições → contratação. Ordenação inicial explicável por filtros/relevância e disponibilidade, sem simular recomendação de IA, destaque pago ou reputação inexistente. Paginação, vazio útil e possibilidade de publicar pedido quando não houver oferta adequada.

**Demanda:** cliente prepara briefing com serviço, objetivo, prazo, disponibilidade e orçamento opcional. Publica uma versão resumida visível somente a mentores aprovados no piloto. Não exibir contatos, nome completo desnecessário, gravações, transcrições, escola ou relatórios. Mentor envia proposta privada com escopo, preço, datas, entregáveis e validade. Cliente compara propostas e seleciona uma; os concorrentes não veem preço nem conversa dos demais.

Uma demanda admite um contrato ativo por vez. Aceitar proposta reserva a escolha por prazo definido; confirmação do pagamento converte em contratação. Falha ou expiração libera a seleção sem reabrir propostas vencidas. Dois aceites simultâneos não geram dois contratos. Contratação direta e proposta convergem no mesmo domínio de pedidos.

Conversa assíncrona contextual permite esclarecer proposta e atender o pedido. Sem conversa pública, anexos abertos, chat em tempo real ou videoconferência própria nesta versão. Bloquear/denunciar, limites de envio e moderação mínima entram com a primeira conversa, não depois de expor usuários.

### 3.4 Escopo dos três serviços

| Serviço | O cliente compra | Entrega verificável | Padrão de demonstração proposto |
| --- | --- | --- | --- |
| Aula particular | Encontro individual para objetivo definido, com duração e horário | Registro de realização, resumo, evidências opcionais e próximo passo | 50 minutos, online, link privado informado no pedido, sem gravação automática |
| Avaliação humana de vídeo/áudio | Análise de uma gravação, critérios e prazo explícitos | Relatório humano com autoria, trechos, pontos fortes, prioridades e uma rodada de esclarecimento | Um arquivo de até 5 minutos, entrega em até 72 horas corridas após pagamento e mídia válida; esclarecimento solicitado em até 48 horas |
| Mentoria + plano de desenvolvimento | Programa com duração, encontros, check-ins e limites | Plano versionado, metas, tarefas, marcos, encontros e revisão final | Quatro semanas, dois encontros de 50 minutos, um check-in por semana e resposta em até dois dias úteis |

Esses padrões são configuráveis e ficam congelados no pedido. Ofertas devem declarar quantidades e limites; não existe acompanhamento ilimitado implícito. O prazo assíncrono só começa quando os insumos exigidos estiverem disponíveis. A interface mostra o que falta e a data prevista. Uma correção por descumprimento do escopo é distinta de comprar outra avaliação sobre nova mídia.

## 4. Premissas para uma implementação executável

| Tema | Proposta padrão | Efeito/limite |
| --- | --- | --- |
| Abrangência do login | Senha em Matraca, parceiro e backoffice; cadastro público somente no Matraca | Interpreta literalmente “link apenas em esqueci minha senha”; evita conservar um acesso paralelo por link |
| Conta dupla | Uma identidade Matraca com capacidades cliente e mentor | Novo perfil exige sessão/reautenticação; não duplica crédito inicial nem carteira |
| Aprovação de mentor | Operador aprova candidatura e publicação inicial | O desenvolvimento testa com personas sintéticas; não depende da homologação manual do fundador |
| Público inicial | Adultos; comunicação de idade e termo apropriado no cadastro | Não habilitar uma experiência de marketplace para menores por inferência |
| Alcance do marketplace | Tenant Matraca; parceiros continuam isolados | Professor/parceiro não aparece automaticamente no catálogo; sem importação de dados escolares |
| Oferta comercial | Compra avulsa por serviço, cursos e pacotes de IA preservados | Assinatura, recorrência e bundles ficam posteriores |
| Preços | Mentor informa preço em BRL/centavos; limites configuráveis | Sem preço comercial final inventado; seed usa valores fictícios identificados |
| Comissão | Configuração versionada, descontada do bruto do mentor | Fixture de teste pode usar 10%; percentual comercial final permanece pendente |
| Pagamento | Checkout simulado; uma oferta/proposta por pedido | Sem carrinho com vários mentores, custódia real, Pix, cartão ou repasse bancário |
| Aceite | Cliente aceita entrega ou pede ajuste; atraso de aceite gera lembrete/intervenção | Sem aceite automático por silêncio nesta versão |
| Agenda | Fuso IANA, instantes UTC e disponibilidade recorrente/exceções | Reserva temporária de 15 minutos; buffers e antecedência configuráveis |
| Retenção | Preservar os prazos atuais e aplicar aos novos tipos explicitamente | Contrato não autoriza prolongar retenção nem compartilhar com terceiros |
| Operação externa | Tudo local; e-mail/pagamento/repasse simulados | AWS, publicação pública e configuração de provedores reais pertencem a projeto posterior |

Cancelamento proposto para demonstração: avaliação assíncrona cancelada antes de o mentor iniciar o trabalho tem reembolso simulado integral; aula cancelada pelo cliente com antecedência de pelo menos 24 horas também tem integral, e a janela do encontro prevalece mesmo que a aula ainda não tenha começado. Cancelamento do mentor gera integral ou reagendamento aceito pelo cliente. Cancelamento de aula com menos de 24 horas, ausência, trabalho parcial, qualidade contestada ou perda dos insumos abre tratamento operacional, bloqueando repasse até decisão fundamentada. Programa de mentoria cancelado antes de qualquer atividade tem integral somente se o primeiro encontro também estiver a pelo menos 24 horas; demais casos consideram componentes já entregues em decisão operacional. Não cobrar multa automática ou considerar presença provada por clique unilateral. A regra aplicada e qualquer acordo posterior ficam versionados. Validação comercial/jurídica das condições reais será necessária antes de operação paga pública; o piloto não declara que esta política atende a uma obrigação legal específica.

## 5. Fronteiras técnicas propostas

### 5.1 Autenticação, migração e sessões

Preservar a chave de identidade `(org_id,email)`, IDs, histórico, host-only cookies, isolamento, origem assinada no proxy local, revalidação transacional e revogações da migração 018. Senha pertence à identidade na organização; o mesmo e-mail em organizações distintas continua tendo credenciais independentes. Aliases cadastrados da mesma organização usam a mesma credencial dessa identidade, mantendo sessões/tokens restritos ao host e sem compartilhá-los automaticamente.

- Cadastro público de cliente e mentor validado pelo servidor, sem aceitar `roles`, `orgId`, aprovação ou estado arbitrários.
- Credencial com hash Argon2id, salt e parâmetros versionados, benchmark e concorrência limitada no Node suportado. Scrypt é alternativa somente se a dependência/runtime de Argon2id não for adequada, registrando a decisão. Nunca usar o SHA-256 de tokens como hash de senha.
- Política proposta: mínimo de 15 caracteres sem MFA, suporte a pelo menos 64, colar/autofill permitidos, sem regras artificiais de composição; bloqueio de senhas comuns e teto de tamanho/custo. Fixar dependência e lockfile após verificar compatibilidade.
- Verificação de e-mail e ativação de convite por código digitável, finalidade específica, prazo, hash e limite de tentativas. Nenhum desses fluxos entra na conta por link.
- Recuperação com resposta genérica, token de uso único vinculado a usuário/host/finalidade, expiração de 15 minutos, origem cadastrada, token fora dos logs e sem sessão automática. Requisição GET apenas mostra formulário; consumir somente no comando de redefinição. Depois, revogar sessões/tokens e exigir login por senha.
- Separar cotas de cadastro, login, código, recuperação e hash. Conta inexistente/suspensa e senha errada não revelam a situação por mensagem ou diferença grosseira de processamento. Não confiar em cabeçalhos IP enviados livremente.
- Contas antigas sem senha comprovam controle do e-mail pelo fluxo de recuperação para definir a primeira senha. Preservar convite aceito, carteira e históricos; não reativar conta suspensa, arquivada ou em expurgo. Seeds não impõem senha compartilhada nem sobrescrevem credenciais.
- Preparar o backend novo de forma inativa em AV02; AV03 faz o corte completo de UI, rotas, convites e testes, revoga magic links e encerra a emissão/consumo antigo. Rollback posterior ao corte mantém senha ou restringe acesso; nunca reabilita magic link silenciosamente.

Referências técnicas consultadas para a proposta: [OWASP Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [OWASP Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) e [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html). Parâmetros finais de custo dependem de medição no runtime, não da reprodução automática de um exemplo.

### 5.2 Domínios e dados

Continuar com React/Fastify/PostgreSQL e os adaptadores existentes. Separar comandos de negócio dos handlers conforme [Engenharia](ENGINEERING.md). Evitar um endpoint que aceite qualquer mudança de status. Não converter permissões escolares globais em acesso de marketplace.

| Fronteira | Entidades propostas, criadas apenas na fase que as utiliza |
| --- | --- |
| Identidade | Credenciais, desafios por finalidade, capacidades cliente/mentor e estado da candidatura |
| Jornada | Objetivos, situações de prática, rotina, tarefas próprias, vínculo entre tentativas e objetivo |
| Oferta | Perfil público/privado do mentor, revisões de perfil/oferta, termos versionados |
| Demanda | Pedido de ajuda, propostas privadas, seleção temporária e histórico |
| Contratação | Pedido de serviço, snapshot, eventos, pagamentos, entregáveis esperados e política |
| Acesso humano | Consentimentos separados da IA, concessões por pedido/recurso/finalidade/expiração e acessos auditados |
| Agenda | Disponibilidades, exceções, reservas temporárias, encontros e remarcações |
| Entrega | Avaliação humana própria, revisões append-only, programas, itens e revisões de plano |
| Operação | Mensagens, notificações/outbox, denúncias, disputas, avaliações públicas e lançamentos financeiros |

Chaves compostas incluem organização e os vínculos de dono/pedido pertinentes. Usar centavos inteiros, constraints, índices por estado/prazo/participante, `clientKey` com fingerprint para criação e `expectedRevision` para edição concorrente. Repetir chave com dados diferentes retorna conflito. Migrações são aditivas, com grants para o papel de runtime e teste de upgrade; não alterar checksums de migrações aplicadas.

Contratos HTTP serão concretizados em cada fase. Famílias propostas: `/api/auth/*`, `/api/me/goals`, `/api/me/practice-plan`, `/api/marketplace/mentors`, `/offers`, `/requests`, `/proposals`, `/orders`, `/bookings`, `/deliveries`, `/programs` e backoffice específico. Cada família terá schemas de entrada/saída, paginação, estados permitidos, autorização e erros. Não afirmar que essas rotas já existem.

### 5.3 Autorização e mídia

| Ator | Pode | Não recebe implicitamente |
| --- | --- | --- |
| Visitante | Ver perfis/ofertas publicados | Mural privado, contatos, mídia ou histórico |
| Cliente | Gerir suas metas, demandas, pedidos, consentimentos e progresso | Propostas privadas alheias ou edição de entrega assinada |
| Mentor pendente | Completar candidatura e corrigir perfil | Publicar, propor, vender ou ler material de cliente |
| Mentor aprovado | Propor e atender pedidos autorizados | Papel escolar, carteira do cliente ou histórico completo |
| Operador | Aprovar, moderar e resolver casos financeiros no escopo | Reprodução indiscriminada de mídia pedagógica |
| Professor/gestor parceiro | Continuar o escopo escolar vigente | Acesso ou publicação automática no marketplace |

Contrato ativo não basta sozinho: leitura humana exige mentor atual elegível, cliente/conta ativos, recurso do cliente na mesma organização, finalidade e concessão vigentes. Pagamento não compartilha material automaticamente. O cliente seleciona o que compartilhar e pode revogar. Revogação interrompe novos acessos e entregas dependentes; o pedido entra em tratamento para ajuste/cancelamento, sem apagar os fatos anteriores. Não prometer apagar o que alguém já viu ou copiou.

Downloads, ranges do player, anexos, exportações, buscas e contagens usam os mesmos predicados. Revalidar após locks e antes do commit/abertura da mídia. Operador só acessa conteúdo necessário a uma disputa com concessão operacional específica, motivo e auditoria. Duas contratações com mentores diferentes não compartilham planos nem material entre si.

Preservar retenção de mídia bruta de 30 dias, conteúdo pedagógico de 365 dias e trilha sensível de 90 dias. Antes de contratar uma revisão, verificar que o arquivo estará disponível até o último marco dependente dele, incluindo janela de esclarecimento e prazo de resposta/ajuste; se não estiver, pedir nova gravação ou novo prazo. A oferta de demonstração inclui resposta ao esclarecimento em até 48 horas corridas, além das 48 horas para o cliente solicitá-lo. Não renovar `created_at`, duplicar o mesmo arquivo para estender sua retenção nem renovar o prazo por simples contratação. Recursos em uso precisam de referência/lease limitada para evitar exclusão física durante leitura/transação; isso não prorroga autorização: ao atingir expiração, cancelar novas leituras, encerrar uso e tratar o pedido. O manifesto de expurgo passa a abranger perfis, mensagens, propostas, planos, entregas, códigos e credenciais, conservando somente as referências financeiras mínimas já previstas. Pedido explícito de remoção prevalece sobre contrato/lease ativo. Incluir remoção de mentor sem papel `student`, que não é coberta automaticamente pelo seletor atual `--student`. Snapshots não podem reconstruir conteúdo eliminado. Testar remoção de cliente e mentor com pedidos em andamento e retomada após falha parcial.

### 5.4 Estados e integridade financeira

| Agregado | Estados propostos |
| --- | --- |
| Candidatura | rascunho, pendente, aprovada, rejeitada, suspensa |
| Oferta | rascunho, publicada, pausada, arquivada |
| Demanda | rascunho, aberta, pausada, seleção reservada, contratada, expirada, cancelada |
| Proposta | enviada, substituída, retirada, expirada, selecionada, aceita, não selecionada |
| Pedido | aguardando pagamento, aguardando insumos, confirmado, em andamento, entregue, em ajuste, concluído, cancelado |
| Pagamento | pendente, aprovado, recusado, reembolso pendente, parcialmente reembolsado, reembolsado |
| Disputa | inexistente, aberta, em análise, resolvida |
| Repasse simulado | inelegível, retido, elegível, liquidado, compensado |

Cada transição define ator, pré-condições, lock, evento, efeitos financeiros e compensação. Pagamento aprovado não significa entrega concluída. Disputa é estado separado e bloqueia repasse elegível. Proposta aceita e pedido criado são atômicos. Reserva de horário vence; pagamento que chega após expiração/cancelamento não recria agenda nem contrato: gera reconciliação/reembolso simulado.

Créditos de IA continuam seguindo o [contrato vigente](CREDITOS_E_COBRANCA.md), inclusive arredondamento, reserva e consumo. Upload, relatório humano e presença em aula não debitam créditos. Pagamento simulado de serviço não concede capacidade para chamadas reais da OpenAI. Comissão e repasse usam ledger separado, snapshot de taxa e lançamentos compensatórios. Exemplo puramente sintético: bruto R$ 100, taxa 10%, comissão R$ 10 e valor do mentor R$ 90. Um reembolso total compensa os dois valores; parcial usa política de arredondamento documentada e nunca excede o bruto pago. Custos reais de provedor, quando houver, ficam separados.

## 6. Plano de execução SPI

Cada fase abaixo é uma fatia vertical, com backend, UI, testes e documentação proporcionais. Seu gate é o ciclo SPI completo da seção 7, acrescido do aceite específico. O número da fase não é o número de migração. Nenhuma fase AV foi implementada por esta proposta.

| Fase | Entrega | Dependências de domínio | Marco |
| --- | --- | --- | --- |
| AV01 | Baseline, contratos e capacidades | Aprovação deste plano | Fundação |
| AV02 | Backend de senha e recuperação | AV01 | Fundação |
| AV03 | Cadastros, telas e corte do magic link | AV02 | Login novo completo |
| AV04 | Entrada avulsa e objetivos | AV03 | Primeiro valor |
| AV05 | Rotina, prática e evolução | AV04 | Jornada autônoma |
| AV06 | Cadastro profissional e aprovação | AV03 | Oferta |
| AV07 | Serviços, catálogo e descoberta | AV06 | Oferta |
| AV08 | Mural, propostas e conversa inicial | AV04, AV07 | Demanda |
| AV09 | Contratação e checkout simulado | AV07, AV08 | Transação |
| AV10 | Consentimento, insumos e acesso humano | AV09 | Atendimento seguro |
| AV11 | Avaliação humana de mídia | AV10 | Primeiro serviço completo |
| AV12 | Agenda e aula particular | AV10 | Segundo serviço completo |
| AV13 | Mentoria e plano de desenvolvimento | AV05, AV11, AV12 | Três serviços completos |
| AV14 | Painéis, notificações e acompanhamento | AV08–AV13 | Operação cotidiana |
| AV15 | Disputas, reembolso e repasse simulado | AV09–AV14 | Operação financeira |
| AV16 | Reputação, curadoria e métricas | AV11–AV15 | Qualidade e aprendizado |
| AV17 | Integração, recuperação e entrega técnica | Todas | Pronto para homologação posterior |

Execução e integração seguem AV01 → AV17, uma fase SPI ativa por vez. Dependências indicam o que precisa existir tecnicamente, sem autorizar pular gates. Enquanto CI/revisão roda, agentes podem analisar contratos, preparar cenários ou revisar documentação de uma fase futura; não integram funcionalidade futura na PR corrente. A execução foi iniciada em AV01 após a aprovação; a descrição das fases é um contrato de entrega, não uma alegação de conclusão.

### AV01 — Baseline, contratos e capacidades

1. Atualizar referência da main em checkout limpo, registrar SHA/estado e mapear regressões J01–J20/S01–S08 que serão preservadas.
2. Concretizar matriz de permissões, estados, invariantes, políticas versionadas e flags de ativação no servidor. Criar apenas a base necessária às capacidades cliente/mentor, sem tabelas de módulos ainda inexistentes.
3. Definir cenários sintéticos: cliente novo/antigo, mentor novo/aprovado/suspenso, conta dupla, parceiro e backoffice. Fixar papéis e ordem de locks sem ampliar o predicado escolar.
4. Documentar contratos aprovados em Arquitetura e registrar migração/rollback e mapa de testes.

**Aceite/gate:** capabilities não concedem acesso escolar ou humano; mesma pessoa mantém IDs/carteira; flags não são controles apenas visuais. **Validação:** permissões e upgrade em banco sintético, tipos/lint e suite pertinente. **Rollback:** desligar capacidades novas e reverter código, conservando tabelas/IDs. **Documentos:** Arquitetura, Identidade, registro SPI e matriz AM.

### AV02 — Credenciais e recuperação no backend

1. Implementar hash de senha, verificação/códigos, credenciais por realm, criação segura, login e recuperação conforme seção 5.1.
2. Adicionar rate limits específicos, verificação de origem, limitação do hash e auditoria sem segredos; conservar gatilhos de revogação/expurgo.
3. Criar modo de compatibilidade para preparar o corte sem expor dois mecanismos de entrada após ativação. Cadastro repetido não substitui senha nem perfil.
4. Estender retenção de tokens/mailbox/credenciais e grants de banco; instrumentar falhas sem enumerar contas.

**Aceite/gate:** reset concorrente tem um vencedor; não autentica, reativa nem concede crédito; outro host não usa token; senha não aparece em logs/banco em claro. **Validação:** integração de auth, abuso e custo concorrente de hash, suspensão durante lock, migração da base anterior. **Rollback:** manter fluxo vigente enquanto o corte não ocorreu; conservar hashes já gerados, sem senha padrão. **Documentos:** Identidade, Operações, Testes e registro.

### AV03 — Cadastro, login e migração completa

1. Entregar páginas de cliente, mentor, verificação, login, esqueci senha, redefinição, troca de senha e sessão expirada, com acessibilidade e gerenciadores de senha.
2. Migrar contas sem senha por recuperação; convites parceiros por código de ativação e definição de senha, mantendo autorização escolar separada. Impedir cadastro público em parceiro/backoffice.
3. Atualizar seed, inbox, helpers e dez roteiros E2E; executar corte controlado que encerra emissão e consumo dos magic links e trata URLs antigas com orientação de recuperação.
4. Verificar cliente+mentor e mesmo e-mail nos três realms. Atualizar instruções do piloto sem publicar credenciais.

**Aceite/gate:** todos entram com senha; link só redefine senha; conta antiga conserva compra, mídia e saldo; nenhum acesso antigo permanece operacional. **Validação:** API e Chromium para cadastro/login/reset/convite/isolamento/expurgo; regressões da S04 e cookies/origem. **Rollback:** versão compatível com senha ou acesso temporariamente restrito, sem reativar magic links. **Documentos:** README, Guia, Identidade, matriz e registro.

### AV04 — Entrada avulsa e objetivos

1. Reorganizar landing e navegação direta, preservando entradas de parceiro/backoffice e o posicionamento existente.
2. Implementar onboarding progressivo nas três entradas, objetivo/situação/público/prazo e preferências; salvar/retomar sem exigir profissão.
3. Construir página Hoje inicial e estados novos/sem saldo/sem curso/relatório expirado. Oferecer primeira prática e descoberta de ajuda conforme intenção.
4. Conectar objetivo ao diagnóstico e prática livre, mantendo liberação real da IA e consentimento separados.

**Aceite/gate:** cliente chega a uma prática sem turma/curso; recarga preserva objetivo; crédito geral não promete OpenAI real; parceiro mantém fluxo próprio. **Validação:** jornadas de primeiro acesso, retorno, falta de crédito e cursos desligados. **Rollback:** restaurar navegação anterior conservando objetivos salvos. **Documentos:** Jornada, Guia e registro.

### AV05 — Rotina, prática e evolução

1. Publicar modelos de situações e tarefa/meta criada pelo cliente; rotina com frequência, duração, pausa e retomada.
2. Ligar objetivo → gravação → relatório → prioridade → nova tentativa; exibir duração/consumo e limites antes de confirmar.
3. Compor evolução por objetivo, modalidade, provedor e rubrica; manter notas humanas/IA/autoavaliação distintas e histórico após expurgo parcial.
4. Adicionar revisão semanal e próxima ação por regras explicáveis, sem promessa de personalização clínica ou proficiência automática.

**Aceite/gate:** rotina completa e retomável sem professor; repetição não duplica prêmio; falha de IA preserva intenção e libera reserva pelo contrato vigente. **Validação:** critérios comparáveis, relatório removido, replay e navegação mobile/teclado automatizada. **Rollback:** ocultar rotina nova sem apagar tarefas/eventos; conservar avaliação e carteira. **Documentos:** Jornada, Créditos quando afetados, Testes e registro.

### AV06 — Perfil do mentor e aprovação

1. Implementar perfil profissional público/privado, capacidades, candidatura, correção e reapresentação.
2. Entregar fila do operador para aprovar/rejeitar/suspender com motivo e histórico; nenhuma certificação presumida.
3. Criar área de mentor e alternância de perfil para conta dupla; material privado não entra em resposta pública. Integrar fotos/comprovações às reservas, admissões, inventário `stored_uploads`, capacidade e limpeza de uploads abandonados da S03 antes de habilitar seu envio.
4. Prever suspensão com novas vendas bloqueadas e casos ativos encaminhados ao atendimento operacional.

**Aceite/gate:** pendente não publica/proprõe nem acessa cliente; professor escolar não se torna mentor; cliente não se promove por payload. **Validação:** matriz de papéis, busca pública, upload de perfil e revogação concorrente. **Rollback:** fechar novas candidaturas/publicações e conservar estados. **Documentos:** Arquitetura, novo contrato técnico do marketplace, Guia e registro.

### AV07 — Ofertas e descoberta

1. Criar três tipos de serviço, formulário específico, preço/escopo/prazo/capacidade e políticas, com revisão/publicação/pausa/arquivo.
2. Construir catálogo, filtros, paginação, perfil, oferta e favoritos opcionais se couberem na mesma fatia.
3. Guardar versões imutáveis; alterações não mudam contratos futuros já selecionados nem históricos. Ocultar mentor suspenso e oferta inelegível.
4. Mostrar o que está incluído, o que o cliente precisa fornecer e a diferença entre créditos e reais.

**Aceite/gate:** visitante entende e filtra os três serviços; oferta sem condições obrigatórias não publica; DTO público não expõe dados privados. **Validação:** filtros, preço em centavos, versões e restrições de tenant. **Rollback:** ocultar catálogo preservando versões e perfis. **Documentos:** marketplace, regras comerciais propostas e registro.

### AV08 — Demandas, propostas e conversa inicial

1. Criar briefing, prévia sanitizada, publicação/pausa/expiração e mural restrito a mentores aprovados.
2. Implementar propostas versionadas com validade, escopo, entregáveis e preço; comparação privada para o cliente.
3. Introduzir conversa assíncrona por proposta, limites, denúncia/bloqueio e fila mínima do operador; sem anexos públicos.
4. Preparar comando de seleção temporária, sem declarar contrato pago nem compartilhar mídia. AV09 habilita a conversão financeira.

**Aceite/gate:** terceiros não leem propostas/conversas; mentor suspenso não propõe; demanda não publica contato/mídia; seleção concorrente tem um vencedor. **Validação:** acesso por ID, concorrência, expiração e moderação mínima. **Rollback:** fechar novas publicações/seleções mantendo histórico e canais de suporte. **Documentos:** marketplace, privacidade e registro.

### AV09 — Pedidos, pagamento simulado e invariantes

1. Unificar compra direta e proposta em pedido com snapshot de oferta, preço, comissão, condições, insumos e entregáveis.
2. Criar checkout simulado e estados de pagamento; pagamento aprovado ativa contrato elegível sem liberar automaticamente dados.
3. Implementar ledger mínimo desde a primeira compra: bruto, taxa, valor devido e cancelamento/reembolso integral idempotentes. AV15 amplia casos parciais/disputas/liquidação, sem deixar compras sem reversão básica.
4. Tratar replay, payload divergente, duas aceitações, expiração da escolha e pagamento tardio. Reservas de agenda serão conectadas em AV12. Capacidade de contratação por tipo fica desativada no servidor até seu fluxo mínimo completo: avaliação humana após AV11, aula após AV12 e mentoria após AV13. Validar AV09 com fixtures/capacidade exclusiva de teste, sem aceitar compra comum de serviço ainda indisponível.

**Aceite/gate:** nenhum retry duplica contrato/valor; histórico preserva preço; mentor não contrata a si; pagamento cancelado não ressuscita pedido. **Validação:** transações, disputa concorrente e falha após commit sem resposta, cálculo inteiro e conciliação. **Rollback:** impedir novas compras, manter consulta e comandos seguros de compensação. **Documentos:** comércio/marketplace, Créditos e cobrança, Operações e registro.

### AV10 — Materiais, consentimento humano e retenção

1. Implementar seleção de recursos do próprio cliente, aviso de finalidade/destinatário/prazo e concessão específica por pedido.
2. Adaptar player/ranges e consultas para acesso humano contratual sem ampliar `assertStudentScope`; registrar leitura sensível.
3. Implementar revogação, expiração, suspensão e indisponibilidade de insumos, com bloqueio do trabalho e encaminhamento operacional.
4. Estender manifesto de retenção/remoção e referências de uso de mídia sem alongar prazo silenciosamente; impedir material que expira antes da entrega combinada.

**Aceite/gate:** mentor vê só a mídia selecionada daquele pedido; consentimento OpenAI não autoriza humano; revogação durante espera impede leitura/entrega; remoção não revive conta. **Validação:** dois mentores/um cliente, cross-tenant, expurgo com pedido ativo, range e exportação. **Rollback:** revogar concessões do módulo, conservar comprovantes e pausar trabalho dependente. **Documentos:** Arquitetura, Gravações, Operações, política do marketplace e registro.

### AV11 — Avaliação humana avulsa

1. Receber gravação válida mesmo sem avaliação IA; congelar rubrica/objetivo e modalidade no pedido, sem criar relatório IA fictício.
2. Entregar player/anotações temporais, critérios, evidência insuficiente, resumo e prioridades com autoria do mentor contratado.
3. Implementar rascunho privado, envio, pedido de esclarecimento/ajuste, nova versão e aceite. Não sobrescrever relatório original.
4. Ligar entrega à meta do cliente e nova prática; SLA começa após insumo válido. Notificação básica entra na outbox nesta fase.

**Aceite/gate:** avaliação humana funciona com zero crédito de IA e sem relatório IA; áudio não recebe nota visual; trechos respeitam duração; revisão não altera saldo. **Validação:** jornada direta e por demanda, autor errado, mídia expirada, duas entregas/retry e revisões append-only. **Rollback:** impedir novas entregas e manter as já enviadas consultáveis no prazo vigente. **Documentos:** contrato humano separado da mentoria escolar, matriz e registro.

### AV12 — Agenda e aula particular

1. Implementar disponibilidade recorrente, exceções, timezone, buffers e antecedência; exibir disponibilidade real do mentor.
2. Integrar hold de horário ao checkout, expiração e confirmação atômica; impedir sobreposição inclusive entre aula e encontros de mentoria.
3. Criar remarcação por aceite bilateral, cancelamento e ocorrência de ausência. Garantir novo horário antes de liberar o antigo.
4. Guardar link de encontro privado, lembretes e resumo da aula; não integrar videoconferência ou gravar automaticamente.

**Aceite/gate:** um horário não é vendido duas vezes; pagamento tardio não recria reserva; fuso/horário inexistente ou duplicado tem tratamento; presença contestada abre caso. **Validação:** concorrência, relógio controlado, timezone, reenvios e aula completa nos dois caminhos. **Rollback:** suspender novas reservas preservando agenda/consulta/cancelamento dos pedidos existentes. **Documentos:** agenda, Operações, Guia e registro.

### AV13 — Mentoria e plano de desenvolvimento

1. Materializar programa com início/fim, encontros, check-ins, tempo de resposta e entregáveis do snapshot.
2. Criar diagnóstico humano, objetivos, marcos e tarefas com autoria/revisões; cliente atualiza progresso e responde, sem adulterar a assinatura do mentor.
3. Reutilizar agenda e mídia contratual; vincular práticas e entregas somente quando compartilhadas. Plano próprio do cliente e programa do mentor permanecem distinguíveis.
4. Implementar revisão final, aceite e continuidade opcional por novo contrato, sem renovação ou cobrança automática.

**Aceite/gate:** plano funciona com ou sem curso/IA; CAS evita perda; fim do contrato impede intervenção nova sem apagar histórico autorizado; dois mentores têm escopos independentes. **Validação:** programa completo com relógio de teste, conflitos, expiração, revogação, dois caminhos de compra e invariantes escolares. **Rollback:** tornar programa consultável, suspender mutações novas e preservar revisões. **Documentos:** Jornada, marketplace, Mentorias com distinção de domínio e registro.

### AV14 — Painéis e acompanhamento cotidiano

1. Consolidar Meus pedidos do cliente e fila/agenda/entregas do mentor, com filtros por prazo e ação necessária.
2. Unificar conversa de proposta/pedido após contratação sem expor concorrentes; anexos somente pelo acesso privado já aprovado. Cada novo tipo de anexo entra nas reservas, no inventário de capacidade, no manifesto de retenção e na limpeza de uploads abortados antes de habilitar upload.
3. Entregar central de notificações, preferências, leitura e lembretes por outbox com deduplicação/retry limitado; e-mail permanece mailbox local.
4. Ligar página Hoje a encontro, entrega, ajuste, tarefa e retomada. Exibir falha/atraso e canal de atendimento, sem marcar sucesso prematuramente.

**Aceite/gate:** pedido não desaparece ao trocar área; retry não duplica notificações; preferências silenciam lembretes opcionais; nenhum conteúdo privado sai em payload público. **Validação:** jobs após reinício, lista obsoleta/troca de aba, preferência e autorização de conversa. **Rollback:** desativar lembretes novos, mantendo pedidos e mensagens. **Documentos:** Guia, Operações, eventos e registro.

### AV15 — Disputas e financeiro do mentor

1. Implementar abertura de caso, motivos, evidências mínimas, resposta das partes e decisão auditada do operador com revisão de concorrência.
2. Tratar atraso, ausência, cancelamento parcial, revogação de insumo e suspensão de mentor; preservar acesso estritamente necessário ao caso.
3. Ampliar reembolsos parciais e totais, ajustes de comissão, elegibilidade/retenção/liquidação de repasse simulado e compensação posterior.
4. Entregar painel financeiro reconciliado e extrato sem confundir receita bruta, comissão, valor devido e dinheiro real recebido.

**Aceite/gate:** disputa bloqueia liquidação; devolução não supera pagamento; dois operadores não resolvem duas vezes; reembolso após liquidação registra compensação, não apaga ledger. **Validação:** arredondamento, eventos fora de ordem, falha de worker, concorrência e casos completos dos três serviços. **Rollback:** bloquear novas liquidações e preservar consulta/compensações necessárias; nunca remover registros financeiros. **Documentos:** cobrança, operação, marketplace e registro.

### AV16 — Reputação, curadoria e métricas

1. Permitir uma avaliação pública por contratação concluída, autoria legítima, edição rastreável, resposta do mentor e denúncia. Autoavaliação/avaliação de não comprador é negada.
2. Ampliar curadoria de perfis/ofertas/demandas e bloqueios com motivo, histórico e tratamento dos pedidos ativos; não transformar denúncia em culpa automática.
3. Instrumentar funil de prática e marketplace com eventos idempotentes e agregados sem gravações/transcrições/briefings. Manter custos simulados e reais separados.
4. Acrescentar retorno contextual à prática e descoberta de ajuda, com preferências. Preparar metadados públicos sem publicar o site ou iniciar campanhas.

**Aceite/gate:** reputação não é inventada; edição/moderação não permite múltiplas notas por pedido; métricas reconciliam com eventos e estados. **Validação:** permissões/replay, exclusão de conteúdo, agregações, estados vazios e filtros. **Rollback:** ocultar reputação/recomendação nova, manter pedidos e auditoria; não apagar avaliações legítimas. **Documentos:** métricas, Guia, operação e registro.

### AV17 — Integração, recuperação e entrega técnica

1. Integrar seeds aditivos dos três serviços, ambos os caminhos, conta dupla e parceiro; nunca inserir credenciais reais ou substituir dados da demonstração existente.
2. Executar os critérios técnicos AM01–AM34 e as regressões afetadas de J01–J20/S01–S08; preparar AM35 como homologação manual pendente. Corrigir os defeitos e repetir verificações justificadas.
3. Validar instalação limpa, upgrade, reinício com jobs/reservas, backup/restauração sintéticos, retenção, papéis de banco e persistência dos históricos.
4. Verificar telas por automação em desktop/celular, teclado/foco, carregamento, erros, ausência de overflow e permissões do navegador; registrar limites de hardware real.
5. Entregar ambiente local navegável, guia dos perfis e roteiro único de homologação manual posterior. Não executar chamadas pagas, deploy ou envio real de mensagens por efeito do seed/teste.

**Aceite/gate:** todos os cenários técnicos obrigatórios têm evidência ou bloqueio explícito; nenhuma falha obrigatória é rebatizada como “manual depois”. **Validação:** comandos da seção 7, matriz completa e revisão independente do SHA final. **Rollback:** flags restritivas e código compatível, preservando banco/objetos; ensaiar restauração isolada sem resetar o usuário. **Documentos:** todas as fontes afetadas, Guia, matriz e fechamento SPI. **Homologação manual:** pendente, fora do gate técnico por autorização do fundador.

## 7. Gates e política de validação

Aplicar os 11 passos do [SPI](SMART_PHASES_IMPLEMENTATION.md) em cada AV: baseline → implementação → reconciliação documental → validação local → PR → revisão → merge → conferência de deploy aplicável → smoke pós-integração → fechamento → gate de saída. Se houver falha de CI, revisão ou integridade, manter a fase aberta. Deploy é **não aplicável por instrução** enquanto o workflow efetivo continuar sem deploy; conferir os filtros em cada PR, inclusive documental.

### Revisão com limite de cinco minutos

1. Fixar head estável, solicitar uma revisão Codex da PR e registrar horário, SHA e URL da solicitação.
2. Em paralelo, designar revisão independente a agente que não escreveu aquela fatia, com foco em diff, contratos e testes. Esta preparação não representa aprovação antecipada.
3. Aguardar no máximo cinco minutos por resposta útil ao ciclo. Reação, confirmação de recebimento ou silêncio não são aprovação. Resposta sem revisão conclusiva após o prazo não exige espera indefinida.
4. Sem resposta útil, registrar indisponibilidade/ausência e usar a revisão independente autorizada como substituta. Não dispensar CI nem conferir verde sobre outro SHA.
5. P0/P1 aplicáveis continuam bloqueando. Corrigir todos os achados necessários ao aceite, segurança ou preservação, independentemente da prioridade. Depois de correção, revalidar e revisar o head novo; registrar demais itens com prioridade/risco/aceite em Dívida técnica.
6. Seguir o limite normal de dois ciclos concluídos previsto no protocolo, com exceção para bloqueantes. Se o bot responder tarde e encontrar um defeito real, tratar o defeito; o timeout não torna o achado irrelevante.

### Automação e evidências

- **Por fase:** tipos, lint, build e testes de domínio/API/concorrência afetados; E2E automatizado do comportamento novo ou alterado. Para documentação isolada, links, semântica, diff e checks efetivos da PR.
- **Autenticação:** isolamento host/realm, recuperação, enumeração, origem/CSRF, expurgo, replay, rate limits e custo de hashing.
- **Contratação:** pagamento duplicado/tardio, seleção concorrente, autorização durante espera, snapshots, reversão e livro financeiro.
- **Serviços:** dois caminhos de aquisição para cada um dos três tipos; duração/modalidade, prazo, agenda, autoria, consentimento e aceite.
- **Final:** `npm run security:check`, instalação limpa, `npm run lint`, `npm run typecheck`, `npm run media:build`, `npm run media:verify`, `npm test`, `npm run build`, `npm run test:web-security`, `npm run test:database` e `npm run test:e2e`, com pré-requisitos e ambiente isolado descritos em Testes/Operações.
- **CI vigente:** já cobre segurança de insumos, instalação, lint/tipos, migração/seed, mídia, testes, build e Chromium de segurança web. Acrescentar os novos roteiros de negócio ao comando agregado e planejar um job E2E de negócio com banco isolado e timeout adequado em AV03, ampliado até AV17. Não afirmar que isso já está no workflow.
- **Evidência:** comando, SHA, ambiente, resultado, URL/check quando remoto e limitações. Testes mock não comprovam qualidade pedagógica de IA real, entrega de e-mail ou liquidação bancária.

Roteiro detalhado: [matriz AM01–AM35](technical/AVULSO_MARKETPLACE_ACCEPTANCE.md). Nenhuma linha recebe aprovação antes da execução. Homologação do fundador, câmeras/microfones físicos, calibração pedagógica e teste com mentores reais ficam para a rodada manual posterior. Isso não bloqueia o avanço técnico autorizado, nem comprova prontidão de operação pública.

| Fase | Cobertura AM principal, além das regressões afetadas |
| --- | --- |
| AV01 | AM02, AM30, AM34 |
| AV02 | AM01, AM03–AM07, AM29 |
| AV03 | AM01–AM07, AM30, AM32, AM34 |
| AV04 | AM08, AM11, AM30, AM32 |
| AV05 | AM09–AM11, AM31–AM32 |
| AV06 | AM02, AM12–AM13, AM28–AM30 |
| AV07 | AM13–AM14, AM18 |
| AV08 | AM15–AM17, AM23 |
| AV09 | AM17–AM18, AM24–AM26, AM31 |
| AV10 | AM21, AM28–AM31 |
| AV11 | AM18, AM21, AM23–AM24, AM28–AM29 |
| AV12 | AM18–AM20, AM24, AM26, AM31 |
| AV13 | AM10, AM18, AM22, AM28–AM31 |
| AV14 | AM23, AM28–AM29, AM31–AM32 |
| AV15 | AM24–AM26, AM28–AM31 |
| AV16 | AM12–AM13, AM27, AM29, AM33 |
| AV17 | AM01–AM34 tecnicamente; AM35 preparado e pendente |

Quando uma linha atravessa fases, validar apenas os subcasos presentes e registrar os restantes. Uma fase inicial não declara aprovada uma jornada completa cujo serviço ainda não existe.

## 8. Organização do trabalho e uso da capacidade disponível

Quatro frentes, quando houver agentes disponíveis: integração/domínio pelo responsável da fase; UI e acessibilidade; testes/fixtures; revisão independente/documentação. Arquivos compartilhados (rotas centrais, migrações, manifesto e permissões) têm um único responsável por vez. Worktrees e patches devem ter contrato e base explícitos. A revisão independente não fica com o autor da mesma mudança.

Prioridade de valor: AV01–AV05 deixam o cliente entrar e praticar melhor; AV06–AV11 entregam a primeira contratação de avaliação humana; AV12–AV13 completam os três serviços; AV14–AV17 tornam a experiência operável e verificável. Compra de cada tipo fica obrigatoriamente bloqueada no servidor até suas dependências técnicas e seu fluxo mínimo completo, além de oculta na UI. A versão local só será apresentada como operação completa após AV17.

Estimativa de esforço relativo, sem promessa de calendário: médio em AV01/04/06/07/14/16; alto em AV02/03/05/08/11/13; muito alto em AV09/10/12/15/17. Recalibrar depois de AV01 e do primeiro ciclo completo. Hash, migração de identidade, retenção e concorrência são o caminho crítico técnico. Liquidez de mentores, preço e procura são hipóteses de negócio a validar, não tarefas resolvidas por mais código.

Para aproveitar uma janela de trabalho: concluir uma fatia revisável, iniciar validações cedo, preparar cenários e revisão em paralelo, salvar checkpoints no registro e encerrar com commit/PR de escopo pequeno. Não abrir fases simultâneas, repetir testes já verdes sem motivo, aumentar escopo apenas para consumir tokens ou declarar tudo pronto antes de um horário de reset. A consulta da conta durante o planejamento mostrou reset diferente das 17h informadas; usar o limite efetivamente informado pela ferramenta em cada retomada, sem prometer duração baseada na franquia.

## 9. Métricas, extensões e condições posteriores

Métricas propostas: tempo entre cadastro e primeira prática/relatório; segunda prática em sete dias; rotina semanal ativa; consulta de oferta → pedido; demanda → primeira proposta; proposta → contratação; entrega no prazo; ajuste/reembolso/disputa por tipo; recompra; mentores ativos e capacidade disponível. Especificar denominador, janela, exclusão de fixtures e estados válidos antes do dashboard. Não fixar metas percentuais sem baseline. Eventos não carregam fala, mídia, transcrição ou texto privado; receita simulada aparece identificada.

| Extensão posterior | Razão para não integrar ao primeiro programa | Condição para retomar |
| --- | --- | --- |
| Assinatura, recorrência, pacotes combinados, cupons e indicação | Novas regras de benefício/cancelamento e unidade econômica | Uso recorrente e custos medidos; contrato próprio |
| Pagamento e repasse reais | Exigem escolha de provedor, onboarding financeiro e políticas reais | Piloto validado, requisitos comerciais/jurídicos e autorização específica |
| Vídeo ao vivo nativo e calendário externo | Integrações adicionais não necessárias ao atendimento local | Evidência de atrito com link privado e agenda interna |
| Matching avançado por IA | Filtros/regras são suficientes para validar procura e oferta | Dados de qualidade, critérios explicáveis e orçamento autorizado |
| Contratação entre white labels e Matraca | Muda fronteiras de dados, receita e consentimento | Contrato e autorização próprios para cada organização |
| Comunidade, aulas em grupo, feed social, chat em tempo real | Amplia moderação e operação | Demanda validada após os três serviços |
| Menores e responsáveis | Requer jornada, consentimento e políticas específicos | Desenho validado antes de abrir esse público |
| AWS e lançamento público | Fora da autorização local vigente | Projeto serverless, observabilidade, custos, segurança e release próprios |
| Campanhas, DMs e mídia paga | Planejamento de produto não publica campanhas nem envia mensagens | Execução comercial explicitamente autorizada |

Decisões para revisar junto ao plano: abrangência da senha nos três realms, conta dupla, público adulto, aprovação de mentor, condições de demonstração dos serviços, política de cancelamento e taxa comercial. Nenhuma delas exige nova pergunta a cada fase depois de aprovada a versão do plano; alterações materiais posteriores recebem registro próprio. Preços finais, percentual comercial, provedores reais e prontidão pública permanecem **não confirmados**.

## 10. Condição de entrega

O programa técnico termina quando AV01–AV17 estiverem integradas com seus gates, os três serviços funcionarem por oferta e por demanda, o cliente praticar sem obrigação de escola/curso e contratar ajuda humana sem avaliação IA anterior, o login antigo estiver encerrado, dados e valores resistirem a concorrência/reinício e a documentação estiver reconciliada com o código. A entrega inclui roteiro manual posterior, limitações e pendências reais. A homologação manual e o lançamento externo permanecem estados separados da conclusão técnica.
