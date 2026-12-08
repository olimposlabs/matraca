# Primeiro deploy em DEV · plano SPI do Matraca IA

**Estado em 07/12/2026** · Aprovado pelo fundador para execução na DEV com mídia sintética. DEV01 foi integrada. Consulte o [registro do SPI](EXECUCAO_SPI.md) para o estado das fases seguintes. A primeira criação de infraestrutura da aplicação está prevista em DEV04.

## Ficha de aprovação

| Item | Proposta |
| --- | --- |
| Ambiente | Matraca IA DEV, conta `767479119152`, região `us-east-1`. Tags `Project=Matraca IA`, `Owner=OlimposLabs` e `Environment=dev`. |
| Escopo do primeiro aceite | Portal autenticado, isolamento entre organizações, upload privado, avaliação em segundo plano, feedback da interface, resultado e limpeza. Mídia e contas sintéticas. |
| Infraestrutura | VPC e sub-redes em duas zonas, ACM, CloudFront para o portal, buckets S3 privados, API Gateway HTTP, Lambda, Step Functions Standard, Aurora PostgreSQL Serverless v2 com primário e réplica em zonas diferentes, ECR, Secrets Manager e CloudWatch. CloudFormation descreve os recursos e seus limites. |
| Banco | Aurora Standard compatível com PostgreSQL 17, criptografado, capacidade de `0–4 ACUs` por instância para o aceite, pausa inicial após cinco minutos sem conexões e réplica com prioridade de failover 0 ou 1. Recuperação pontual por sete dias. |
| Acesso | IAM Identity Center para operadores, OIDC do GitHub Actions limitado ao ambiente DEV, papéis separados por função e acesso ao PostgreSQL por IAM e TLS. O portal usa os domínios de DEV aprovados e sessões próprias por host. |
| Custo e limites | Base estimada de **US$ 3–5/mês** em pausa. Orçamentos propostos de **US$ 25/mês na AWS** e **US$ 10/mês na OpenAI**. O smoke real tem teto de dois pedidos sintéticos. |
| Evidência final | E2E automatizado, prova de isolamento e revogação de mídia, medição de retomada e failover, restauração isolada, custo observado e recibo de limpeza. Homologação manual do fundador no encerramento das fases. |

A aprovação cobre os recursos e testes sintéticos desta ficha na conta DEV. Abertura para mídia real, uso público e implantação em PROD são etapas próprias.

Em 07/12/2026, o fundador autorizou URLs temporárias da AWS para seguir durante o congelamento de `matraca.ia.br`. O primeiro acesso usa três endereços HTTPS distintos do API Gateway em `us-east-1`, um por organização. Essa entrada é cobrada por uso e usa o mesmo Lambda. O CloudFront com o certificado ACM entra após a regularização do DNS e a validação dos hosts definitivos. [TLS do API Gateway HTTP](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-ciphers.html) · [Preços do API Gateway](https://aws.amazon.com/api-gateway/pricing/)

## Baseline e pendências

A proposta usa a `main` em `d52e6c46817409f04300d98d72146e97069847a3`. O piloto já dispõe de React/Vite, Fastify, PostgreSQL 17, objetos privados no filesystem, avaliação mock e real, fila no PostgreSQL, consentimento, carteira e consulta de relatório. A inicialização e os hosts são locais. O executor real usa Docker para isolar o FFmpeg. O runtime consulta continuamente a fila e executa limpeza periódica. Essas dependências precisam ser adaptadas ao AWS Lambda e à pausa do Aurora. [Arquitetura vigente](ARCHITECTURE.md) · [Gravações](technical/RECORDINGS.md) · [Avaliações](technical/EVALUATIONS.md) · [OpenAI](technical/OPENAI.md)

O recibo da [PR #89](https://github.com/olimposlabs/matraca/pull/89) registra DEV e PROD como `ACTIVE`, com SSO validado por STS. Em 07/12/2026 a PR estava aberta no head `80cf023`. `validate` e `business-e2e` falharam no `security:check` por alertas no lockfile. O parecer do Codex publicado se refere a um head anterior. A fase DEV01 reconcilia a PR e encaminha a correção dos alertas de `cross-spawn` e `minimatch` na baseline de integração. Os contatos alternativos de faturamento, operações e segurança aguardam dados para cadastro. [CI](https://github.com/olimposlabs/matraca/actions/runs/47845715430) · [E2E](https://github.com/olimposlabs/matraca/actions/runs/47845715885) · [Revisão Codex](https://github.com/olimposlabs/matraca/pull/89#issuecomment-7482318441)

**Não confirmado** · Controle sobre a delegação DNS, pausa efetiva do Aurora em 0 ACU, limites do projeto OpenAI DEV e tempo de processamento na nuvem. O STS, o inventário, a disponibilidade regional e a cota observada da conta estão no [registro do SPI](EXECUCAO_SPI.md). O preflight registra o que conseguir verificar e encaminha divergências antes da primeira escrita AWS.

## Arquitetura e contratos

### Portal, identidade e acesso operacional

Servir o React/Vite por CloudFront com origem S3 privada e ACM. O Fastify roda em Lambda atrás do API Gateway HTTP. Propor `dev.matraca.ia.br`, `parceiro.dev.matraca.ia.br` e `backoffice.dev.matraca.ia.br`. O proxy entrega os hosts canônicos à API. As rotas autenticadas usam origem e host permitidos, cookie `Secure` por host e isolamento de sessão por organização. O backend é a autoridade para identificar o tenant. A entrada de DEV usa apenas contas sintéticas provisionadas e o autocadastro público fica desabilitado. O cache guarda ativos públicos do frontend. Rotas de sessão, avaliações e autorizações de mídia desabilitam o cache compartilhado. [Domínios do API Gateway HTTP](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-custom-domain-names.html)

Usar o grupo AWS-Admins existente para bootstrap e recuperação. Propor acesso humano operacional restrito a DEV. O GitHub usa OIDC com `aud=sts.amazonaws.com` e `sub=repo:olimposlabs@273548764/matraca@1452423593:environment:dev`, branch `main` protegida e disparo explícito de release. O identificador do repositório inclui os IDs permanentes do proprietário e do Matraca. Limitar deploy a recursos DEV identificados e restringir `iam:PassRole` aos papéis previstos. Habilitar o primeiro deploy só após conferir a conta com STS e o plano de mudanças. [OIDC no GitHub Actions](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws) · [Identificadores permanentes](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims)

### Entrada, armazenamento e leitura de gravações

1. Criar uma intenção de upload autenticada no Fastify e aplicar cotas de bytes, quantidade e duração por escopo. Autorizar a chave exata em S3 por prazo curto. Usar upload direto com progresso em bytes e retomada por partes, encerrando envios abandonados por regra de ciclo de vida.
2. Confirmar a versão do objeto, o tamanho e o checksum no pedido de finalização. Validar contêiner, formato e duração em executor isolado antes de promover a gravação a utilizável. A referência persistida aponta para bytes imutáveis. O aceite usa até **100 MiB**, 30 segundos no diagnóstico e até cinco minutos no fluxo real. Limites e respostas ficam coerentes na interface e no servidor.
3. Separar originais e temporários por acesso. A leitura do aluno passa por autorização da API e link curto para o objeto autorizado. A leitura de mentoria com concessão revogável usa uma rota autenticada com revalidação durante a reprodução. Se for necessário transmitir a resposta, usar integração REST com streaming nessa rota. Preservar o contrato de revogação do piloto, inclusive durante reprodução ativa.
4. Substituir o caminho local de gravações e derivados por uma interface de objetos. Adaptar à mesma interface os ativos persistentes necessários ao primeiro aceite. Registrar as dependências locais de cursos, fotos e anexos e condicionar a habilitação desses fluxos à migração e aos testes correspondentes.

Os buckets ficam com bloqueio de acesso público, criptografia, TLS e políticas restritas aos papéis e caminhos previstos. O Lambda de validação e FFmpeg fica em sub-rede isolada, com endpoint gateway para S3 e autorizações curtas por objeto do job. O papel do decoder fica fora do banco e da chave OpenAI. [Upload multipart](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html) · [URLs assinadas do S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) · [Streaming no API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/response-transfer-mode.html)

### Avaliação assíncrona e banco

O aluno solicita a avaliação depois da validação do upload. A entrada autentica o comando e inicia uma execução Standard com identificador idempotente. A API confirma o recibo `202` após aceite durável e permite consultar o pedido pelo mesmo identificador mesmo se a primeira etapa ainda estiver gravando o estado. Cada consulta verifica a autorização atual.

A primeira etapa da avaliação revalida sessão, organização, gravação, consentimento e cotas. Cria pedido e reserva de crédito na mesma transação. A etapa de preparo extrai os derivados. Uma Lambda separada, fora da VPC, chama a OpenAI com acesso somente aos derivados autorizados e ao segredo do projeto DEV. O Step Functions invoca as funções por IAM e guarda referências e estados, com mídia, transcrições e conteúdo do relatório nos repositórios protegidos. O banco confirma relatório e consumo ou estorno de forma idempotente. O controle de custo do provedor contabiliza cada despacho. Preservar o teto vigente de três tentativas, com até 240 segundos por tentativa real, e o limite de processamento do FFmpeg.

A API e o gravador usam o endpoint do primário do Aurora, TLS com CA verificada, autenticação IAM e papéis SQL separados de runtime e migração. No bootstrap, criar os papéis SQL com o acesso administrativo temporário e auditado. Usar conexão de curta duração e limites de concorrência. Trocar o polling do worker e as rotinas contínuas por execução iniciada por evento e retenção pontual. Parte da infraestrutura usa a conectividade gerenciada do Step Functions, o acesso privado ao S3 e funções com saída própria à OpenAI. Esse desenho dispensa NAT Gateway, ALB e RDS Proxy provisionados continuamente. [Step Functions e Lambda](https://docs.aws.amazon.com/step-functions/latest/dg/connect-lambda.html) · [Pausa do Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) · [Alta disponibilidade do Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.AuroraHighAvailability.html)

## Experiência de espera

| Momento | Comportamento proposto |
| --- | --- |
| Primeiro acesso | Mostrar o portal imediatamente e informar “Preparando seu espaço” enquanto o banco retoma. A interface repete conexões transitórias com intervalo crescente. O HTTP API tem prazo de integração de 30 segundos. A UX suporta retomadas mais longas por novas tentativas. |
| Envio | Mostrar bytes enviados e progresso real. Informar interrupção e oferecer retomada. Após o envio, mostrar a verificação do arquivo até a gravação ficar pronta para avaliação. |
| Avaliação | Mostrar `Recebido → Validando pedido → Na fila → Analisando → Relatório pronto` a partir dos estados persistidos. Permitir fechar a página e voltar em **Avaliações**. Informar nova tentativa, cancelamento e o estado do crédito. |
| Estimativa | Exibir faixas após medir a fila e o tempo por duração e formato. A barra de progresso fica reservada a operações mensuráveis, como o upload. Quando a previsão for incerta, mostrar o estado e a hora da última atualização. |

A retomada do Aurora pode durar cerca de 15 segundos e passar de 30 segundos após pausa prolongada. Medir o primeiro login e a consulta de relatório após a pausa. Se o primeiro acesso ficar acima do aceitável no E2E final, recalcular a operação com capacidade mínima de 0,5 ACU por instância e levar a diferença de custo à aprovação. [Pausa e retomada do Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) · [Prazo do HTTP API](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html)

## Custos e limites

Estimativa em dólares de `us-east-1` em 07/12/2026, antes de impostos. A base ociosa supõe as duas instâncias em 0 ACU e ausência de mídia retida. O modelo usa 20 GB de dados de banco, dois segredos, 2 GB no ECR e quatro alarmes. Tráfego, I/O do Aurora, AWS Lambda, Step Functions, armazenamento de mídia, logs e avaliação cobram conforme o uso. Backups do Aurora dentro da franquia estimada entram a US$ 0 no cenário. [Aurora](https://aws.amazon.com/rds/aurora/pricing/) · [Lambda](https://aws.amazon.com/lambda/pricing/) · [S3](https://aws.amazon.com/s3/pricing/) · [Step Functions](https://aws.amazon.com/step-functions/pricing/) · [CloudWatch](https://aws.amazon.com/cloudwatch/pricing/)

| Cenário mensal | AWS | OpenAI | Total estimado |
| --- | ---: | ---: | ---: |
| Tráfego zero, com o Aurora pausado | US$ 3–5 | US$ 0 | **US$ 3–5** |
| Janela do primeiro aceite, com até 40 h a 1 ACU médio por instância e testes sintéticos | US$ 12–16 | Menos de US$ 1 na simulação de dois pedidos | **US$ 12–17** |
| 1.000 clientes ativos/dia, 10% enviam um vídeo por dia, 3.000 avaliações no mês | US$ 106,47 | US$ 121,50 | **US$ 227,97** |
| 1.000 clientes ativos/dia, um vídeo por cliente por dia, 30.000 avaliações no mês | US$ 285,65 | US$ 1.215,00 | **US$ 1.500,65** |

Os cenários de volume usam 30 dias, 1 ACU médio por instância durante 12 h/dia, 80% de vídeos de 30 s e 20% de cinco minutos, arquivos médios de 20 MB e 100 MB, sete dias de retenção e uma reprodução por vídeo. A OpenAI está estimada em US$ 0,0405 por avaliação, incluindo margem de 20% para repetição. Doze transições por pedido custam aproximadamente US$ 9 no Step Functions em 30.000 avaliações. Os cenários usam saída direta do S3 para reprodução e a franquia disponível de 100 GB/mês de tráfego AWS. O cenário de 30.000 avaliações ficaria em cerca de US$ 1.416 com CloudFront Pro para reprodução privada, uma hipótese posterior de otimização. Manter as duas instâncias do Aurora sempre aquecidas a 0,5 ACU custaria cerca de US$ 87,60 no mês só em capacidade mínima. [Catálogo regional dos bancos](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-1/index.json) · [Tráfego AWS](https://aws.amazon.com/ec2/pricing/on-demand/) · [CloudFront](https://aws.amazon.com/cloudfront/pricing/) · [GPT-Audio-1.5](https://developers.openai.com/api/docs/models/gpt-audio-1.5) · [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)

- **AWS** · Budget mensal de US$ 25 com alertas de gasto real em 50%, 80% e 100% e de projeção em 100%. Registrar capacidade do banco, execuções e volume por serviço. O orçamento é um alerta. As cotas de upload, de concorrência e de ACU dão controle operacional durante o teste.
- **OpenAI** · Projeto DEV com US$ 10/mês e limite aplicado se disponível. Para o primeiro smoke, configurar limites da instância, da organização e do aluno em **dois pedidos, seis minutos e 24 chamadas** por 24 h, cobrindo as reservas para tentativas. Conceder só os créditos elegíveis do teste e fechar a admissão ao concluir. Confirmar o `gpt-audio-1.5` e validar `gpt-6-luna` para o relatório, com schema e avaliação de exemplo antes da liberação. O `gpt-4.1-mini` tem desativação prevista para 14/01/2027. [AWS Budgets](https://aws.amazon.com/aws-cost-management/aws-budgets/) · [Limites OpenAI](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform) · [Desativações OpenAI](https://developers.openai.com/api/docs/deprecations)

## Fases e gates SPI

Aplicar os onze passos do [protocolo SPI](SMART_PHASES_IMPLEMENTATION.md) a cada fase. Atualizar o [registro SPI](EXECUCAO_SPI.md) com SHAs, PRs, resultados de revisão, checks, deploy ou indicação de aplicabilidade, smokes e pendências. A integração passa pela CI e pela revisão do head, com os critérios do protocolo para achados bloqueantes.

### DEV01 · Preflight, baseline e limites

1. Reconferir branch, SHA, CI, achados de dependência e recibo da PR #89. Registrar contatos alternativos pendentes.
2. Pela sessão SSO existente, confirmar STS da DEV, região, inventário, cotas, suporte do Aurora PostgreSQL 17 a 0 ACU, disponibilidade em duas zonas, DNS e política de acesso aplicável. Usar login do navegador se necessário, com o MFA no fluxo da AWS.
3. Registrar papéis, permissões efetivas, estimativa de custo, indicadores de aceite e dados sintéticos necessários. Confirmar disponibilidade do projeto OpenAI e seus limites pelo fluxo autorizado.

**Gate** · Baseline e escopo reconciliados, CI de integração apta à execução e conta confirmada. Divergências de região, acesso, custo ou políticas que impactem o plano entram no registro antes de criar recursos.

### DEV02 · Upload privado, estados e UX no ambiente local

1. Introduzir os contratos de objetos, intenção, finalização e retenção com testes locais. Adaptar o limite de 100 MiB, os limites de duração e a retomada de envio.
2. Implementar estados persistidos e UX de espera. Cobrir recarga da página, cancelamento e retomada sem criação duplicada.
3. Testar isolamento de hosts, leitura autorizada, expiração e revogação de concessão. Inventariar os consumidores restantes do filesystem e controlar a habilitação das respectivas rotas.

**Gate** · Testes locais e CI verdes. Jornadas de gravação local preservadas e novos contratos de mídia cobertos por fixtures controladas.

### DEV03 · API Lambda, Step Functions e contrato PostgreSQL

1. Separar a inicialização da API e a execução pontual de jobs. Preparar o Fastify para Lambda, com host e origem confiáveis e encerramento das conexões.
2. Preparar da entrada ao resultado o workflow idempotente, com revalidação, orçamento, gravação de estado, retries e liquidação. Simular atraso, evento repetido, falha parcial, cancelamento e reprocessamento.
3. Validar build ARM, FFmpeg isolado, migrações de instalação e upgrade e ausência de regressão no mock e na OpenAI. Preparar os templates e parâmetros do CloudFormation e validar suas políticas localmente.

**Gate** · Build e regressões verdes, revisão de código concluída e fluxo demonstrado com dependências externas simuladas.

### DEV04 · Bootstrap e recursos em DEV

1. Confirmar STS, SHA, parâmetros e orçamento. Revisar e aplicar o change set da base DEV com rede, armazenamento, IAM, ECR, banco e alertas. Provisionar primário e réplica em zonas diferentes.
2. Criar os papéis SQL, aplicar migrações e provisionar contas sintéticas com tarefa e escopo próprios. Validar OIDC e publicar no ECR os digests candidatos antes de criar as funções que os referenciam.
3. Revisar o change set dos serviços, criar Lambda e Step Functions e configurar observabilidade, conectividade mínima, TLS e entrada de DEV. Conferir acesso aos papéis e ao S3 e registrar certificados e nomes autorizados. Com o DNS pendente, usar as três URLs temporárias, provisionar cada host no tenant correspondente e conferir CORS, login, isolamento e upload privado. Desabilitar a entrada temporária no rollback e retirar os dois hosts do CORS do bucket.

**Gate** · Infraestrutura em DEV reconciliada com a proposta. Smoke de saúde, IAM, Aurora e S3 aprovado. A API fica restrita aos testadores.

### DEV05 · Primeira release e E2E com mídia sintética

1. Liberar a primeira versão em DEV por digest e alias verificados, com logs e alertas ativos. Rodar os casos do [aceite sintético](#aceite-sintético) primeiro no mock.
2. Abrir a janela OpenAI limitada e executar só os dois pedidos sintéticos. Registrar uso por modelo, custo atribuído quando disponível, tempos de fila, preparo, provedor e entrega.
3. Encerrar a janela e reconciliar os estados finais. Executar o teste de failover e o ensaio do [rollback](#rollback), com carga simulada.

**Gate** · Fluxo sintético aprovado do acesso à consulta de relatório, com segurança, retomada, consumo e falhas evidenciados.

### DEV06 · Retenção, custo e homologação final

1. Rodar o expurgo no escopo exato das fixtures e verificar os acessos e objetos após a limpeza. Testar restauração pontual em banco isolado e reaplicar o expurgo.
2. Confirmar pausa de banco, métrica de 0 ACU, ausência de conexão ociosa contínua e custo observado. Conferir logs, alertas, backups e eventos com os recibos da implantação.
3. Preparar novas fixtures para o E2E manual no mock e entregar ao fundador os links, as contas pelo canal autorizado, as evidências, as pendências, o custo e o procedimento de rollback. Limpar as fixtures da homologação após o aceite e atualizar o registro SPI.

**Gate** · Evidência completa das fases e homologação manual final. Controles de tratamento na OpenAI, política de retenção de mídia real e revogação de acesso são pré-condições para uma futura liberação de mídia real. [Retenção atual do piloto](OPERATIONS.md#retenção-e-remoção-local) · [Controles de dados OpenAI](https://developers.openai.com/api/docs/guides/your-data)

## Aceite sintético

| Caso | Verificação e evidência |
| --- | --- |
| Login e privacidade | Criar duas organizações com o mesmo e-mail sintético, trocar de host e verificar sessões independentes. Confirmar bloqueio de leitura pública e entre organizações. Revogar uma concessão de mentoria com a reprodução em andamento e verificar interrupção dentro da janela de lease de cinco segundos do piloto. |
| Envio | Usar áudio WAV e vídeo MP4 com voz e imagem sintéticas, de até 30 s e cinco minutos. Testar arquivo válido perto de 100 MiB, limite excedido, cancelamento e retomada após interrupção. Confirmar que objeto parcial ou ainda em validação tem acesso restrito. |
| Avaliação e carteira | Demonstrar pedido durável, estados visíveis, retorno à tela após fechar o navegador e relatório consultável. Repetir a mesma solicitação, interromper uma tentativa, cancelar e simular falha. Confirmar um único relatório e débito no sucesso e estorno em falha ou cancelamento. |
| Pico controlado | Usar até 20 pedidos mock simultâneos. Medir o tamanho e a idade da fila, tempo de API e processamento, concorrência, falhas e retomadas. Registrar o perfil medido como amostra de DEV. |
| OpenAI real | Rodar um vídeo curto e um de até cinco minutos. Verificar relatório, estados finais, recibo de uso e crédito. Registrar picos de latência e quantidade de chamadas. |
| Aurora e rollback | Após ociosidade, verificar `ServerlessDatabaseCapacity = 0` e medir a retomada do login. Provocar failover durante job mock e conferir a reconexão pelo endpoint do primário, recuperação da fila e integridade da carteira. Repetir smoke após voltar à versão escolhida. |
| Expurgo | Apagar originais, derivados, relatórios e sessões de teste com escopo confirmado. Reconciliar uploads interrompidos, sondar acesso após o expurgo e conferir que a área temporária fica vazia. Manter rastros operacionais mínimos, logs por 14 dias e recuperação pontual por sete dias. |

## Rollback

1. Suspender novas admissões de upload e de avaliação real. Exibir manutenção no portal e registrar a versão, a migração, o job e as métricas que dispararam o rollback.
2. Drenar ou cancelar pedidos afetados por meio do estado persistido. Reconciliar a reserva de crédito e conservar o recibo de chamadas à OpenAI. Proteger mídia existente e tratar somente as fixtures autorizadas.
3. Voltar para os digests, aliases e versão do workflow aceitos, com parâmetros anteriores declarados. Deixar execuções já iniciadas associadas à versão de origem enquanto drenam. Na primeira release, fechar o acesso da aplicação e deixar o Aurora voltar ao estado ocioso após a reconciliação.
4. Separar recursos de dados do rollback de código e proteger sua retenção no CloudFormation. Usar migrações compatíveis durante a janela de rollback. Se for preciso recuperar dados, restaurar por ponto no tempo em cluster isolado e reexecutar os expurgos do escopo antes de redirecionar a aplicação.
5. Rodar o smoke de saúde, identidade, mídia e carteira antes de reabrir DEV para os testadores. Registrar SHAs, decisões, evidências e pendências no SPI.

Falha de isolamento, perda ou duplicação de crédito, regressão de revogação e consumo fora dos limites aprovados são gatilhos para interromper o aceite e aplicar a contenção acima.
