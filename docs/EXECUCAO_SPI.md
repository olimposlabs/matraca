# Execução SPI do piloto Matraca

Execução autorizada em 10 de novembro de 2026. O fundador autorizou desenvolvimento e validação locais, commits, PRs, revisão Codex e merges. Não haverá deploy. AWS será configurada posteriormente. Trabalho paralelo está autorizado, inclusive em frentes independentes quando houver espera externa. Gates continuam explícitos, sem declarar fase concluída antes da evidência.

## Baseline

### Primeiro deploy em DEV · autorizado · 07/12/2026

O fundador aprovou o [plano SPI do primeiro deploy em DEV](PLANO_SPI_DEPLOY_DEV.md) na conversa em 07/12/2026. O escopo aprovado é a conta DEV e o aceite com mídia sintética. A primeira criação de recursos AWS está prevista em DEV04.

A leitura da DEV pela sessão existente do IAM Identity Center confirmou no STS a conta `767479119152` e o papel SSO `AdministratorAccess`. Em `us-east-1` há uma VPC e não foram listados clusters Aurora, instâncias RDS, funções Lambda, máquinas de estado, buckets ou stacks ativos. A cota Lambda observada é de dez execuções simultâneas. O catálogo da região oferece Aurora PostgreSQL 17.11 em cinco zonas e a documentação inclui a versão 17.4 ou posterior na faixa com mínimo de 0 ACU em plataforma elegível. A configuração efetiva e a pausa precisam ser comprovadas em DEV. [Requisitos do Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.how-it-works.html)

O domínio `matraca.ia.br` não tinha delegação pública observável nas consultas locais e nos resolvedores públicos em 07/12/2026. A DEV tampouco tem zona para o domínio. O RDAP do Registro.br reconhece o registro com status inativo. A regularização do domínio, a delegação e a validação do certificado estão pendentes antes da publicação dos hosts de DEV. [Consulta RDAP](https://rdap.registro.br/domain/matraca.ia.br) A entrada da chave OpenAI DEV existe no Chaves local. Os limites efetivos do projeto OpenAI ainda precisam de confirmação antes do smoke real. O preflight AWS foi somente de leitura.

A [PR #91](https://github.com/olimposlabs/matraca/pull/91) corrige o gate npm em DEV01. As entradas resolvidas de `cross-spawn` e `minimatch` passam a 7.1.2 e 11.0.10. No head `0f83e20`, passaram a auditoria com zero alertas, Gitleaks, lint, build e 1.012 testes Vitest. A primeira CI avançou até o build do executor e encontrou o pacote FFmpeg 8.1.3 indisponível no Alpine. O head atualizado adiciona FFmpeg 8.1.4 com hashes por arquitetura e verificação em ARM64 e x86_64. O Codex concluiu a revisão do head `dbc6976` sem achados. Validação e E2E de negócio passaram no GitHub. O merge `6fc6564eb820b3f862ba70d679b61a8a8d9473db` integrou a baseline. Os workflows efetivos executam CI e E2E. [Validação](https://github.com/olimposlabs/matraca/actions/runs/47886317027) · [E2E](https://github.com/olimposlabs/matraca/actions/runs/47886316709)

DEV01 integrou o recibo das contas no merge `f0f770cd0ddf1ba5f6281f2319bc62d32bcf695f` e a autorização e o preflight no merge `0088558c8ef4cb96da2b46b45c8cb0df015ac64f`. As duas PRs passaram em `validate` e `business-e2e` e foram revisadas pelo Codex sem achados nos heads `d0605c8bce193b34796a601123ea5edb111948b8` e `66bcdeec8124e7bb2923e564d5b2f641e6f6bf39`. Contatos alternativos pendentes. Nenhum recurso da aplicação foi criado na AWS. [PR #89](https://github.com/olimposlabs/matraca/pull/89) · [PR #90](https://github.com/olimposlabs/matraca/pull/90)

#### DEV02 · upload e espera em ambiente local

Baseline `0088558c8ef4cb96da2b46b45c8cb0df015ac64f`. O contrato local optativo guarda identidade do dono, intenção, partes confirmadas, recibo da gravação e vencimento. A mídia de teste usa até 100 MiB e é validada antes da publicação. A página de avaliações mantém o último estado recebido durante uma desconexão e consulta novamente com intervalos crescentes. O rollback local desliga `MATRACA_RESUMABLE_UPLOADS`. A migração aditiva e as gravações existentes permanecem disponíveis. [Contratos e limites](technical/RECORDINGS.md#envio-retomável-local-para-dev) · [Testes](TESTING.md)

A [PR #92](https://github.com/olimposlabs/matraca/pull/92) integrou a DEV02 em `c810a8715220eac8dc6b7a87ae3227e71d77b6e1`. A revisão inicial apontou um P2 de reserva física no reenvio. A finalização agora remove o objeto montado sem registro antes de uma nova montagem. A regressão verifica a remoção antes da escrita. O Codex revisou o head corrigido `5f2f3d0f57cb0ea62e05ee194ba46782c17b3e0e` sem achados pendentes. Passaram os dois checks nesse head. [Achado e correção](https://github.com/olimposlabs/matraca/pull/92#discussion_r4830562868) · [Revisão final](https://github.com/olimposlabs/matraca/pull/92#issuecomment-7492961612) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47898358978) · [E2E](https://github.com/olimposlabs/matraca/actions/runs/47898362887)

A validação local cobriu upload privado de 100 MiB, concorrência, retomada após recarga, cancelamento, expurgo e restauração do banco com papéis restritos. O E2E simulou uma indisponibilidade durante a consulta de avaliação e retornou ao mesmo pedido. A revogação de leituras de mentoria continua coberta pelos testes de materiais. Os workflows desta fase são de validação. Nenhum recurso da aplicação foi criado na AWS.

Para a DEV04, o domínio permaneceu inativo na reconferência de 07/12/2026 às 16h06 em Brasília. As APIs do GitHub retornaram ausência de proteção clássica da `main`, regras aplicáveis e ambientes de deploy no repositório. Configurar o ambiente DEV restrito à `main` e a proteção prevista no plano antes de habilitar a confiança OIDC. Pausa efetiva do Aurora e limites do projeto OpenAI ainda precisam de evidência. [Registro.br](https://rdap.registro.br/domain/matraca.ia.br) · [Plano SPI de DEV](PLANO_SPI_DEPLOY_DEV.md)

#### DEV03 · runtime AWS validado e integrado

Baseline `44f02660f932881e1d1906f3c9a8c543f007c2a8`. A entrada DEV usa uma instância Fastify por invocação e conexão TLS curta com token IAM. O S3 guarda as versões da mídia e dispara comandos de processamento via EventBridge. O Step Functions chama os jobs mock diretamente e usa funções separadas para o decoder e o provedor real. O portal, as APIs e a leitura durante mentoria têm rotas e políticas próprias. [Contratos e operação](technical/AWS_DEV.md)

Os contratos locais cobrem escopo de domínio, conclusão assíncrona, recuperação de erros, relatório mock, liquidação idempotente, revogação durante streaming e expurgo sintético por escopo. A criação de recursos e as provas na conta DEV continuam nas fases seguintes.

A [PR #94](https://github.com/olimposlabs/matraca/pull/94) entrou na `main` no merge `65ec23ce5b88e2112faaca0265fdd553fd087094`. O primeiro ciclo de revisão identificou um P2 de cota presa após o vencimento de upload. O head `a20e31cc28b500e6c3e2052643daa53c1d629bec` reconcilia as reservas e a mídia pendente sob lock na admissão seguinte. O Codex revisou o head corrigido sem achados. Passaram 1.022 testes Vitest, as verificações de cadeia de suprimentos e segurança web e os 25 roteiros do E2E de negócio. [Achado e correção](https://github.com/olimposlabs/matraca/pull/94#discussion_r4831477902) · [Revisão final](https://github.com/olimposlabs/matraca/pull/94#issuecomment-7494849178) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47911672425) · [E2E](https://github.com/olimposlabs/matraca/actions/runs/47911672605)

No commit integrado, 83 regressões passaram em seis suites. A imagem ARM64 da aplicação carregou os handlers e a imagem do decoder verificou o FFmpeg 8.1.4 em modo somente leitura e sem rede. A consulta `GetTemplateSummary` aceitou os quatro templates em `us-east-1`. A validação de definição do Step Functions retornou `OK` sem diagnósticos. O merge acionou CI e E2E. A publicação de artefatos exige um disparo manual. [CI do merge](https://github.com/olimposlabs/matraca/actions/runs/47914801074) · [E2E do merge](https://github.com/olimposlabs/matraca/actions/runs/47914801354)

O STS reconfirmou a identidade SSO na DEV. As zonas `us-east-1a` e `us-east-1b` constam no catálogo da conta para o Aurora PostgreSQL 17.11 em `db.serverless`. A criação da base, a pausa de ambas as instâncias e o aceite com S3 e EventBridge reais pertencem à DEV04. A consulta externa ainda retornou domínio inativo. O certificado, o acesso pelos três hosts e os limites da OpenAI permanecem pendentes. [Consulta RDAP](https://rdap.registro.br/domain/matraca.ia.br)

#### DEV04 · recursos privados e gate de DNS

A fase começou sobre `cec6af5a6745577fb91975a269c8d7f6c841e3cf`. A sessão de IAM Identity Center confirmou a conta DEV `767479119152`, a organização `o-6k2mquex37` e a gerenciadora `635198174266`. A cota inicial do Lambda era de dez execuções simultâneas. O recibo de criação está integrado. A leitura na DEV retornou ausência dos três contatos alternativos, faturamento, operações e segurança. [PR #89](https://github.com/olimposlabs/matraca/pull/89)

O change set da base incluiu 22 criações aprovadas na conta `767479119152`, em `us-east-1`. O stack `matraca-dev-base` concluiu em `CREATE_COMPLETE`. O Aurora PostgreSQL 17.11 está criptografado, com IAM e sete dias de backup. Writer privado em `us-east-1a` e reader privado em `us-east-1b`, com 0–4 ACU por instância e pausa após 300 segundos. O CloudWatch registrou `ServerlessDatabaseCapacity = 0` nas duas às 18h15 e 18h16 de 07/12, horário de Brasília, durante o primeiro período ocioso.

Os três buckets têm bloqueio de acesso público e criptografia confirmados. O bucket de originais tem versionamento e retenção de sete dias. Partes incompletas e versões anteriores expiram em um dia. O orçamento AWS é de US$ 25 por mês, com os alertas previstos. O valor faturado ainda precisa ser conciliado.

O S3 aceitou uma mídia sintética de 101.006.528 bytes em 13 partes, com retomada, checksum e versão estável após repetição. A leitura assinada de um trecho retornou `206` e a leitura anônima retornou `403`. O Chromium reproduziu o envio com progresso real e um segundo objeto versionado. Foram apagadas as duas mídias e a checagem confirmou zero versões, marcadores e uploads abertos. Os testes usaram o código de armazenamento contra o S3 real, com sessão SSO e origem sintética no navegador.

A `main` exige PR e o check `validate`, com proteção contra exclusão e force push. O ambiente GitHub `dev` aceita apenas a branch `main`. A simulação do publicador autorizou a escrita no prefixo de artefatos do portal e negou leitura de segredos, alteração das funções e escrita no bucket de mídia. [Regra da main](https://github.com/olimposlabs/matraca/rules/28968755) · [Ambiente dev](https://github.com/olimposlabs/matraca/deployments)

A primeira publicação falhou na troca OIDC por divergência no identificador do repositório. A PR #96 integrou a identificação pelos IDs permanentes em `f5e760ff629ba61aa349ac8389757582970da1ab`. Um change set aplicou apenas a política de confiança do papel existente. A nova publicação confirmou a autenticação temporária e a escrita no ECR e S3. [PR #96](https://github.com/olimposlabs/matraca/pull/96) · [Primeira tentativa](https://github.com/olimposlabs/matraca/actions/runs/47917926441) · [Publicação com OIDC](https://github.com/olimposlabs/matraca/actions/runs/47923106711)

A varredura inicial detectou 19 achados altos na aplicação e dez altos e um crítico no decoder. O crítico `CVE-2026-4738` foi associado a zlib 1.3.2-r1. Os artefatos com esses achados foram descartados da promoção. A PR #97 integrou a atualização das dependências de sistema em `bff30a3de171ba7e5d02615a40b4b55db5cd466e`. Os builds ARM64 locais verificaram as versões corrigidas e o checksum do FFmpeg. O decoder corrigido processou uma gravação sintética de 29,53 segundos por URLs assinadas do S3, com inspeção e extração. O original e o derivado foram excluídos. [PR #97](https://github.com/olimposlabs/matraca/pull/97) · [Fonte de segurança Alpine](https://secdb.alpinelinux.org/v3.24/main.json) · [Advisories Amazon Linux](https://alas.aws.amazon.com/)

A republicação validada usou a `main` em `bff30a3de171ba7e5d02615a40b4b55db5cd466e`. O ECR encerrou a varredura dos dois digests sem achados. A publicação entregou a aplicação `sha256:f090655c2b617d3eab6c2ecb846dc04f70aea5b724f3fd30e17442438f479c5a` e o decoder `sha256:b33677b42e272cfc5c2dd0eaecba6739354b60731a6c02d22f2b7d557895eb69`. O checksum do índice do portal foi conferido no S3. [Publicação dos digests corrigidos](https://github.com/olimposlabs/matraca/actions/runs/47929540196)

O stack temporário de bootstrap criou a função e o papel previstos. A primeira invocação foi interrompida pela proteção de ambiente antes de acessar o banco. O contexto recebido do Lambda sobrescrevia o parâmetro de ambiente do handler. A PR #98 corrige a chamada e cobre a regressão. Após atualizar o digest do bootstrap, a invocação `d87f629e-d2e3-45c3-8f60-c7e3be11b5b5` aplicou 43 migrações e criou os dois alunos sintéticos em 20,96 segundos. [PR #98](https://github.com/olimposlabs/matraca/pull/98) · [Publicação do bootstrap](https://github.com/olimposlabs/matraca/actions/runs/47938594253)

Os serviços internos foram criados enquanto a correção do bootstrap passava pela revisão. O stack `matraca-dev-services` concluiu com as seis funções Lambda ARM64, Step Functions Standard, EventBridge e o HTTP API. O provisionamento interno mantém a origem autenticada e o provedor mock. A chamada direta do alias sem token retornou `403`. O HTTP API retornou `500` por divergência no ARN da permissão para a rota `$default`. A PR #98 integrou as duas correções em `78f104e279ccc685a5dae8a76eceebbf23f74c19`. Um change set substituiu só a permissão da rota e a nova chamada HTTP sem token retornou `403` pela proteção da origem. A regra do EventBridge aceitou o evento sintético de comando e ignorou o evento de derivado. [Permissões HTTP API](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-troubleshooting-lambda.html)

O primeiro smoke autenticado pelo HTTP API parou no carregamento do Fastify. Em Node.js 24 no Lambda, o helper CommonJS encontrava sua dependência de cookies publicada como ESM. A PR #99 empacotou o helper em CommonJS no build e acrescentou a verificação com as opções padrão do runtime. O build ARM64 local respondeu a `/api/health`. A revisão do Codex e os dois checks passaram no head `2c1b5e8e9ad3451f4f67d404d88dc3e574d9e3ad`, integrado em `cd1bfb760ba806471a89ed2622a5cdd09d6f7e73`. [PR #99](https://github.com/olimposlabs/matraca/pull/99) · [Revisão](https://github.com/olimposlabs/matraca/pull/99#issuecomment-7499163132) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47942312406) · [Jornadas](https://github.com/olimposlabs/matraca/actions/runs/47942312340)

A publicação pelo OIDC gravou a aplicação `sha256:2be13c28d9b3d3c40db836dd5c81839f3c4da9715c2c1d1077c1cf00bb1d9d08` e o decoder `sha256:b577099d1e2d51f3b96feb9b1e70efd53c287fb60be4441531b82e9786f08ae1`. O ECR encerrou ambas as varreduras sem achados e o S3 retornou o checksum do portal. O change set `spi-dev04-services-cd1bfb760ba8-6c2d52c1` encontrou uma versão anterior com a mesma revisão do Step Functions. O CloudFormation terminou em `UPDATE_ROLLBACK_COMPLETE` e os aliases retornaram aos digests anteriores. A PR #100 vincula a definição do workflow ao identificador da release. As APIs do CloudFormation e do Step Functions validaram o template e as duas definições Standard antes da reaplicação. [PR #100](https://github.com/olimposlabs/matraca/pull/100) · [Publicação](https://github.com/olimposlabs/matraca/actions/runs/47945707526) · [Validação de workflow](https://docs.aws.amazon.com/step-functions/latest/apireference/API_ValidateStateMachineDefinition.html)

Durante a revisão, o decoder Lambda em DEV inspecionou uma mídia sintética de 299,53 segundos e 101.006.528 bytes em 3,57 segundos e gerou os derivados em 21,09 segundos. O teste usou diretamente o alias do decoder, o digest anterior aprovado e URLs assinadas do S3 regional. Os recibos foram `3870231e-282f-42dc-b3e6-a5e87c59da64` e `4254c631-3d30-4ca6-bdfe-9e2f383a7f1b`. Após o teste, foram excluídos original, versões, partes abertas e derivados da fixture. O CloudWatch também registrou as duas instâncias do Aurora em 0 ACU às 20h49, horário de Brasília.

A PR #100 passou pela revisão do Codex e pelos dois checks no head `4d4fb8eb5c2175deca4b45fd78dbc757060e5f43` e foi integrada em `9a5e8db3237cc817048a0608bf29150cf3038c18`. O change set `spi-dev04-services-9a5e8db3237c-c0781ee0` concluiu em `UPDATE_COMPLETE`. As seis funções confirmaram os digests ARM64 publicados em `cd1bfb760ba806471a89ed2622a5cdd09d6f7e73`, e o alias do Step Functions apontou para a versão 2. [Revisão](https://github.com/olimposlabs/matraca/pull/100#issuecomment-7499875600) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47947774804) · [Jornadas](https://github.com/olimposlabs/matraca/actions/runs/47947774929)

O HTTP API respondeu ao health com autenticação IAM e TLS no Aurora. O primeiro health do roteiro levou 34,95 segundos com a retomada, e o seguinte com o banco ativo levou 1,04 segundo. Dois usuários com o mesmo e-mail sintético iniciaram sessões separadas por host. A gestão da escola e a lista de organizações do backoffice retornaram `200` para seus papéis. A sessão usada em outro domínio e a sessão encerrada retornaram `401`.

O smoke encontrou uma revalidação da carteira limitada a hostnames locais e uma negativa de `states:StartExecution` ao Lambda acionado pelo EventBridge. Após o operador reconciliar os dois comandos sintéticos já gravados, o upload privado e o relatório mock terminaram em `SUCCEEDED`. O trecho autorizado respondeu `206`, o acesso anônimo `403` e o acesso pela organização vizinha `404`. As duas mensagens dessa fixture foram removidas da fila de falhas pelo identificador do comando.

A PR #101 usa o resolvedor de identidade na carteira e restringe o papel de disparo à máquina e ao qualificador `dev`. O simulador IAM negou outro alias, outro workflow e a chamada sem qualificador. Vinte e oito testes locais passaram. A revisão do Codex e os dois checks passaram no head `d9bee99f21f82015ab7b22297c9518541620f86b`, integrado em `8b5878bf81223f65174691f92dec6636391e86e9`. [PR #101](https://github.com/olimposlabs/matraca/pull/101) · [Revisão](https://github.com/olimposlabs/matraca/pull/101#issuecomment-7500438365) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47951946412) · [Jornadas](https://github.com/olimposlabs/matraca/actions/runs/47951946419) · [Autorização no Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/auth-version-alias.html)

A release `8b5878bf81223f65174691f92dec6636391e86e9` implantou a aplicação `sha256:95c09fc5ed63d527427136f11e11770339917034ef560ebde4dc77b51f07da29` e o decoder `sha256:c31e976d4e83fa9d764fcf75552179f802a179506dedfa6ab2054967ab4b1c4d`. O ECR terminou sem achados e o checksum do portal foi conferido no S3. O change set `spi-dev04-services-8b5878bf8122-6cef0e3b` concluiu em `UPDATE_COMPLETE` e o Step Functions publicou a versão 3. A simulação do papel implantado reconfirmou o acesso exclusivo pelo alias de DEV. [Publicação](https://github.com/olimposlabs/matraca/actions/runs/47955172680) · [Jornadas na main](https://github.com/olimposlabs/matraca/actions/runs/47954060286)

No smoke pelo HTTP API protegido, o health levou 23,56 segundos, o upload até a gravação ficar disponível levou 16,02 segundos e a avaliação mock ficou pronta em mais 8,36 segundos. O EventBridge iniciou as duas execuções Standard, ambas `SUCCEEDED`. O relatório ficou consultável pela conta autorizada e indisponível na organização vizinha. A repetição preservou o identificador da avaliação. O extrato registrou um único débito de um crédito e a reserva foi liquidada. O provedor permaneceu em mock com limites externos zero.

Os quatro alarmes de API, decoder, workflow e fila de falhas estavam em `OK` após o smoke. Os logs do API Gateway e das seis funções Lambda têm retenção de 14 dias. O writer e o reader voltaram a 0 ACU às 21h52 no CloudWatch. O orçamento de US$ 25 por mês tem alertas de consumo em 50%, 80% e 100% e de previsão em 100%. A última leitura de faturamento ainda tinha atualização às 19h11, anterior à execução final.

O primeiro expurgo parou na autenticação do Aurora, com erro PAM para o administrador na invocação `5d26bdbd-65c6-431a-81ea-06ea301d6251`. A instalação anterior concedia `rds_iam` ao papel de migração assumido pelo administrador. A PR #102 restringe a concessão aos papéis de API e jobs e aceita a credencial IAM temporária no bootstrap para reconciliar a instalação. A simulação confirmou o acesso do operador autorizado ao administrador do Aurora DEV e as permissões da função temporária para remover as versões e objetos da fixture. [PR #102](https://github.com/olimposlabs/matraca/pull/102) · [Autenticação IAM no Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/UsingWithRDS.IAMDBAuth.html)

O head `a0f8d5523316ba370733a15d031583321ef6c950` passou pela revisão do Codex e pelos dois checks e foi integrado em `a5e912959345890ae9799fb962a2fd1ea62d10ef`. Os novos digests passaram sem achados no ECR. O change set `spi-dev04-bootstrap-a5e912959345-99e24aa0` atualizou somente a função temporária. A aplicação continuou em `8b5878bf81223f65174691f92dec6636391e86e9`. [Revisão](https://github.com/olimposlabs/matraca/pull/102#issuecomment-7501130924) · [CI](https://github.com/olimposlabs/matraca/actions/runs/47957164884) · [Jornadas](https://github.com/olimposlabs/matraca/actions/runs/47957164778) · [Publicação](https://github.com/olimposlabs/matraca/actions/runs/47960456711)

A invocação `07a91295-bd63-4cfc-b4b6-0000ca198c6d` reconciliou os papéis do Aurora via credencial IAM temporária, com zero migrações novas e zero contas adicionadas. O expurgo seguinte usou a credencial gerenciada do Aurora. Na invocação `84c488c5-c9f0-4411-891c-4b6544fac48c`, o escopo de um aluno sintético removeu duas gravações, dois relatórios e duas intenções de upload e encerrou sessões. A verificação encontrou zero versões, uploads abertos ou objetos de fila e derivados para essas gravações. A tentativa de novo login retornou `401`.

A AWS concluiu a exclusão do stack temporário `matraca-dev-bootstrap` em `DELETE_COMPLETE` na solicitação `e8d940ca-f4ee-4198-9bfe-132fdaaf7df2`. A API Lambda confirmou a remoção da função e o stack de serviços permaneceu em `UPDATE_COMPLETE`. Após o expurgo, as duas instâncias do Aurora voltaram a 0 ACU às 22h29 e a medição da fila de falhas indicou zero mensagens.

O Registro.br comunicou o congelamento de `matraca.ia.br` em 24/11/2026 por falta de pagamento. Em 07/12, o RDAP seguia inativo e os resolvedores públicos retornavam `NXDOMAIN`. O certificado dos três hosts foi solicitado em ACM na DEV e aguarda validação DNS. O titular recebeu o bloqueio no chat. A confirmação da renovação e a publicação dos CNAMEs continuam pendentes. [Registro.br](https://registro.br/) · [Validação DNS do ACM](https://docs.aws.amazon.com/acm/latest/userguide/dns-validation.html)

O smoke interno de saúde, autenticação, upload privado e avaliação mock passou. O gate de saída da DEV04 ficou pendente de TLS na entrada. A abertura da janela com OpenAI real, os testes de failover, rollback e restauração e a homologação manual do fundador seguem previstos nas fases DEV05 e DEV06. [Plano aprovado](PLANO_SPI_DEPLOY_DEV.md)

#### DEV04 · entrada temporária com TLS

Em 07/12/2026, o fundador autorizou seguir com URLs padrão da AWS durante o congelamento do domínio. A entrada temporária usa três HTTP APIs, cada uma com host próprio e TLS 1.2. O CORS do bucket de mídia aceita os dois hosts que usam gravações. O rollout reaproveita o Lambda e o Aurora de DEV, com avaliação mock e limites externos em zero. O certificado ACM permanece pendente para a troca de endereços. [Runtime AWS de DEV](technical/AWS_DEV.md)

A PR #104 passou pela revisão do Codex no head `a51a0818fccbcb3d2597b916ce9584e58754c881` e pelos checks `validate` e `business-e2e`. O E2E de cadastro passou a aguardar a confirmação de logout antes de iniciar uma sessão nova. A integração `67057d701f5d46caacdb42453deb18224c834ed7` passou pelos dois checks na `main`. [PR #104](https://github.com/olimposlabs/matraca/pull/104) · [Revisão](https://github.com/olimposlabs/matraca/pull/104#issuecomment-7502872881) · [CI da main](https://github.com/olimposlabs/matraca/actions/runs/47970945049) · [Jornadas da main](https://github.com/olimposlabs/matraca/actions/runs/47970944894)

A conta `767479119152` publicou a aplicação `sha256:0d91239d09bdd43c09aeda4a40b180e298f2a034c6567c457bb8143bac05ca07` e o decoder `sha256:3454825b4ddc5e1298deecbdd2b3c89d3cd20db12f7f5bfad950faeb0d370c15` com ECR sem achados e checksum do portal verificado no S3. Os change sets `spi-dev04-services-67057d701f5d-fa24cc2d` e `spi-dev04-base-67057d701f5d-16180ebe` concluíram em `UPDATE_COMPLETE`. O CORS recebeu os dois endereços que usam mídias. A comparação após aplicar a mudança confirmou as mesmas políticas do bucket e do endpoint VPC. [Publicação DEV](https://github.com/olimposlabs/matraca/actions/runs/47971816191)

O API Gateway entregou os três portais por TLS 1.2 e recusou TLS 1.1. O origin protegido continuou devolvendo `403` a solicitações anônimas. O teste em Chromium verificou login, sessão segura por host, dois alunos com o mesmo e-mail em organizações distintas, gestão da escola e lista de organizações no backoffice.

| Acesso da DEV | Endereço de login |
| --- | --- |
| Aluno avulso | [Portal Matraca DEV](https://wfesuja5m7.execute-api.us-east-1.amazonaws.com/login) |
| Escola parceira | [Horizonte Oratória DEV](https://npqxzhsmg4.execute-api.us-east-1.amazonaws.com/login) |
| Backoffice | [Operações Matraca DEV](https://j13tvwrnw5.execute-api.us-east-1.amazonaws.com/login) |

| Mídia sintética | Partes no S3 | Envio até ficar disponível | Geração do relatório | Débito |
| --- | ---: | ---: | ---: | ---: |
| MP4 de 29,53 s | 1 | 21,30 s | 3,47 s | 1 crédito |
| MP4 de 299,53 s e 101.006.528 bytes | 13 | 32,23 s | 3,24 s | 5 créditos |

Os vídeos foram enviados do navegador ao S3 privado. A reprodução autorizada respondeu `206`, a leitura anônima do objeto respondeu `403` e a consulta do relatório por outra organização respondeu `404`. A repetição de cada pedido conservou o identificador e o saldo confirmou um só débito por relatório. Todas as quatro execuções do Step Functions terminaram em `SUCCEEDED`, com provedor mock e limites da OpenAI em zero.

O bootstrap registrou as três URLs no Aurora e provisionou a amostra na invocação `da947fc6-17f2-4327-afba-70cbb7b21c5f`. Os recibos de expurgo `b8f982e9-e556-4e93-a1ff-80275b0875bb` e `22ec0fb0-d5c0-47ee-bc37-33f7ba27da11` eliminaram as duas gravações e os dois relatórios. A verificação posterior encontrou zero versões, partes abertas, comandos ou derivados relacionados. Os alunos expurgados receberam `401`. A invocação `a0417e5c-8df1-4c3e-8459-d96aebcf6fe5` provisionou novos acessos de teste, com quatro perfis validados e sessões de validação encerradas.


O CloudFormation recebeu a exclusão do stack temporário `matraca-dev-bootstrap` com o token `spi-dev04-aws-portal-bootstrap-cleanup`. Às 00h11 de 08/12/2026, a função já retornava `ResourceNotFoundException` e a exclusão do stack seguia em `DELETE_IN_PROGRESS`. O recibo final da operação é registrado na PR documental. [Lambda em VPC](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-lambda-function-vpcconfig.html)

O CloudWatch registrou writer e reader em 0 ACU às 00h10 de 08/12/2026, após o aceite. O orçamento AWS segue em US$ 25 por mês. A última atualização disponível do gasto era de 19h11 de 07/12 e ainda antecedia a implantação dos portais.

O aceite funcional da entrada temporária foi cumprido. A avaliação permanece no mock. A associação dos domínios próprios aguarda a regularização do registro, a delegação do DNS e a validação no ACM. A janela OpenAI real, os testes de failover e restauração e a homologação manual seguem nas fases DEV05 e DEV06. [Runtime AWS de DEV](technical/AWS_DEV.md) · [Plano aprovado](PLANO_SPI_DEPLOY_DEV.md)


### Execução avulsa e marketplace aprovada · 30/11/2026

Após a entrega do plano, o fundador autorizou expressamente “Pode tocar o plano SPI! Não pare por nada!”. A autorização cobre AV01–AV17 e as premissas do [plano aprovado](PLANO_AVULSO_MARKETPLACE.md), com execução autônoma, commits, PRs, revisão e merges. Mantêm-se os gates técnicos, o limite de cinco minutos para resposta útil do Codex Review, a revisão independente substituta e a homologação manual posterior. Sem deploy ou ativação de novos serviços externos reais.

A PR #36 foi integrada na main em `eef5478c6e9eb777ac0ca3303c2eb3fd9dbb25c0`, após CI verde do head `3a21cb577bcd31ba064f8113faab6fbacdb3adf3` e duas revisões documentais independentes. O Codex GitHub permaneceu sem resposta após cinco minutos. O checkout de execução está fora de Documents para evitar as leituras bloqueadas pelo iCloud; dados dos outros ambientes foram preservados.

| Fase | Estado atual | Gate/evidência |
| --- | --- | --- |
| AV01 | Concluída tecnicamente | PR #38, merge `8e243cc`; fechamento PR #39, merge `6075d1d`; CI e revisões verdes, 412 testes e 65 regressões pós-merge |
| AV02 | Concluída tecnicamente | PR #40, merge `48cd5ac`; fechamento PR #41, merge `7e274f1`; CI/revisões verdes e 84 regressões pós-merge |
| AV03 | Concluída tecnicamente | PR #42, merge `62a1e74`; fechamento PR #43, merge `003da73`; CI/revisões e smoke pós-merge |
| AV04 | Concluída tecnicamente | PR #45, merge `7bb3893`; fechamento PR #47, merge `7de5b6c`; CI/revisões e smoke pós-merge |
| AV05 | Concluída tecnicamente | PR #49, merge `17cc82e`; fechamento PR #50, merge `bedc046`; CI/revisões verdes, 72 regressões e Chromium pós-merge |
| AV06 | Concluída tecnicamente | PR #53, merge `25b8a729`; fechamento PR #54, merge `cef2804`; CI/revisões verdes, 111 regressões e Chromium pós-merge |
| AV07 | Concluída tecnicamente | PR #57, merge `de9abf5`; fechamento PR #59, merge `07bb6c9`; CI/revisões verdes, 132 regressões e Chromium pós-merge |
| AV08 | Concluída tecnicamente | PR #64, merge `ee548d4`; fechamento PR #67, merge `c3afa4a`; CI/revisões verdes e smoke de 237 regressões mais Chromium |
| AV09 | Concluída tecnicamente | PR #69, merge `1565edc`; fechamento PR #71, merge `3111403`; CI/revisões verdes e smoke de 270 regressões mais Chromium |
| AV10 | Concluída tecnicamente | PR #72, merge `ca6c1a2`; fechamento PR #73, merge `37349cb`; CI/revisões verdes e smoke de 77 regressões mais Chromium |
| AV11 | Concluída tecnicamente | PR #75, merge `5d61652`; fechamento PR #76, merge `9d3c56d`; CI/revisões e smoke de 90 regressões mais Chromium |
| AV12 | Concluída tecnicamente | PR #77, merge `e673570`; fechamento PR #78, merge `35725bd`; CI e revisões verdes, 148 regressões e Chromium no merge |
| AV13 | Concluída tecnicamente | PR #79, merge `07134bd`; fechamento PR #80, merge `5b2bc12`; CI e revisões verdes, 148 regressões e nove verificações Chromium no merge |
| AV14 | Concluída tecnicamente | PR #81, merge `c6b2a3f`; fechamento PR #82, merge `8a18452`; CI e revisões verdes, 118 regressões e 12 verificações Chromium no merge |
| AV15 | Concluída tecnicamente | PR #83, merge `20a3803`; CI e revisões verdes, 121 regressões e 33 verificações Chromium no merge |
| AV16 | Concluída tecnicamente | PR #85, merge `4c79007`; fechamento PR #86, merge `d739006`; 169 regressões e 39 verificações Chromium no merge |
| AV17 | Concluída tecnicamente | PR #87, merge `1be4c9f`; 1012 testes e 25 roteiros Chromium; homologação AM35 pendente |

#### AV01 — baseline e fronteiras

Branch `codex/av01-foundation`, base `eef5478c6e9eb777ac0ca3303c2eb3fd9dbb25c0`. Escopo: papel mentor exclusivo do Matraca, candidatura mínima, consulta das próprias capacidades e gates de serviço fechados no servidor. Cadastro/login, ofertas, checkout, agenda e entregas não são ativados por esta fase.

Preservar identidades, carteira, domínio/host, escopo escolar, suspensão/expurgo, cotas de mídia e configuração mock/OpenAI. Nenhum papel novo concede crédito inicial, acesso à escola ou a gravações de terceiros. Casos sintéticos incluem cliente existente, mentor sem aluno, conta dupla, mentor pendente/aprovado/suspenso, parceiro e backoffice. Testes usam schema e storage exclusivos; banco de demonstração e mídia de outros checkouts não são apagados.

Riscos: papel de mentor aceito em tenant errado, capacidade obsoleta após suspensão, concessão duplicada de crédito e habilitação acidental de venda. Rollback reverte os módulos novos e deixa tabelas/IDs preservados; contas com papel mentor ficam sem atendimento nessa versão anterior, sem convertê-las em professores. Gates permanecem fechados até validação, revisão e integração registradas.

Validação local da AV01 em Node 24.22.3: 412 testes em 28 arquivos, incluindo 34 de capacidades/upgrade/concorrência, passaram. Também passaram ESLint, TypeScript, build, migração 001–020 e seed em banco novo do checkout, verificação do executor FFmpeg, advisories/Gitleaks sem alertas e a jornada Chromium de cadastro/compra existente. A suíte usa schemas/storage sintéticos e não realizou chamadas pagas. A revisão independente verificou código, migração, contrato e testes sem achado material pendente. O merge documental da PR #36 acionou apenas CI, aprovado no run `46421880847`.

A [PR #38](https://github.com/olimposlabs/matraca/pull/38) foi integrada na main em `8e243cc7e71a9523aa3099b55f87db22870d6177`, após [CI verde](https://github.com/olimposlabs/matraca/actions/runs/46422996836) e revisão independente confirmados no head `c60ec32d81f3db00791f1ba535700b66005d3a1f`. O Codex GitHub voltou a responder: [revisão concluída sem achados](https://github.com/olimposlabs/matraca/pull/38#issuecomment-7279112443) sobre esse head, antes do limite de cinco minutos. Não foi necessário usar o timeout substituto nesta PR.

No commit integrado, passaram 65 testes de identidade e marketplace em schemas isolados. A integração também recebeu a atualização documental de Operações da PR #37, preservada sem mudança funcional. O workflow efetivo dispara somente CI; não houve deploy. AV02 depende somente da conclusão do fechamento técnico/documental da AV01. A homologação manual permanece pendente para a rodada posterior e não bloqueia o avanço entre fases.

O fechamento da AV01 foi integrado pela [PR #39](https://github.com/olimposlabs/matraca/pull/39), merge `6075d1d93e5b449e38d40d779c1aded0a8d8300c`. O head `1da3dd63dd71f216f78a42fb2dcfe56da7ec1b93` passou na [CI](https://github.com/olimposlabs/matraca/actions/runs/46424087796) e na revisão independente. O primeiro ciclo Codex identificou ambiguidade P2 sobre homologação; o texto foi corrigido e o segundo ciclo encerrou sem achados. A CI do merge funcional `46423476429` também passou. Nenhum deploy foi disparado.

#### AV02 — baseline e fronteiras

Branch `codex/av02-password-identity`, base `6075d1d93e5b449e38d40d779c1aded0a8d8300c`. Escopo: Argon2id, cadastro confirmado por código, ativação de convite, login, recuperação e troca de senha, cotas duráveis, concorrência e retenção. O modo por senha é uma opção confiável da construção da API; o padrão continua legado até o corte completo AV03. Um processo em modo senha não registra emissão/consumo de magic links.

Preservar IDs, papéis, carteiras, crédito inicial idempotente, histórico, isolamento por organização e cookies por host. A criação pública ocorre somente no Matraca, sem conta antes da confirmação. Reset não inicia sessão, ativa conta nem concede créditos. Não criar senhas padrão e não alterar os controles OpenAI/mídia. Validação: hashes reais, fluxos HTTP, contadores após falhas, concorrência controlada, upgrade 020→021, papel de runtime restrito e expurgo de mentor/cadastro pendente em dados sintéticos.

Riscos: substituição de senha sem prova de e-mail, login concorrente com revisão antiga, esgotamento do processo por hash, revogação incompleta e credenciais retidas após expurgo. Rollback anterior ao corte mantém o modo legado atual e conserva tabelas/hashes; não converte credenciais nem sobrescreve identidades. AV03 só inicia após os gates técnicos e documentais da AV02.

Validação local consolidada em Node 24.22.3: 474 testes em 34 arquivos, sendo 62 novos, passaram. Passaram também build, ESLint, tipos e ensaio de bancos descartáveis com migrações 001–021, seed, DML no runtime restrito, restauração sem ACL e reprovisionamento/rotação de credenciais. A dependência Argon2id foi exercitada de verdade; pagamentos e e-mail permanecem simulados e não houve chamada OpenAI paga. Os controles de dependências reportaram zero advisories e o índice foi examinado com Gitleaks sem alertas.

A revisão independente identificou dois P2 corrigidos: ordem de locks no logout frente a reset e cota de login que precisava abranger a conta entre IPs/aliases. A suíte completa encontrou três regressões do advisory acrescentado ao logout; somente esse bloqueio foi retirado, preservando a ordem dos locks de linhas e os testes existentes. A repetição consolidada passou integralmente. Também foram corrigidos e testados reenvio sem reiniciar tentativas e preservação do código quando a entrega é suprimida. Código, privacidade e documentação foram revistos sem achado material pendente na árvore final. E2E das telas novas pertence à AV03; homologação manual continua posterior e não bloqueante.

A [PR #40](https://github.com/olimposlabs/matraca/pull/40) teve CI `46427121692` verde no head `ea3d02f353dfb7bc8a539d63bb56c1ca0231d439`, incluindo Argon2 real no Linux. O primeiro ciclo Codex respondeu antes de cinco minutos e encontrou P2 no reenvio: cliques dentro de 60 segundos consumiam a cota de entrega sem emitir e-mail. A correção toma essa cota somente após o intervalo, mantendo a cota geral durável. Passaram 18 testes de cadastro (incluindo a nova regressão), 16 de concorrência, tipos e lint após a mudança.

O head corrigido `70436d6867212ae490fa5d05b8fa99fb6fecea35` passou na [CI `46427894096`](https://github.com/olimposlabs/matraca/actions/runs/46427894096), com 475 testes em 34 arquivos. A revisão independente confirmou esse SHA e o [segundo ciclo Codex encerrou sem achados](https://github.com/olimposlabs/matraca/pull/40#issuecomment-7279665339). A PR foi integrada em `48cd5ac19941923ee7ac7f57a2f9f60e2a25804b`; não houve diferença de árvore entre head revisado e merge. No commit integrado, passaram 84 testes de identidade, cadastro, recuperação, concorrência e privacidade. O workflow efetivo dispara somente CI; nenhum deploy foi realizado.

O fechamento técnico/documental da AV02 consolida essas evidências. AV03 depende somente desse fechamento; a homologação manual posterior não bloqueia o avanço.

O fechamento [PR #41](https://github.com/olimposlabs/matraca/pull/41) foi integrado em `7e274f19f3a2710a5fc3c501b00c2e0d0b5a4990`, após CI `46428671554`, Codex e revisão independente aprovados no head `4b25b8b3b75b25b85418a54f071d6f14184c76b9`. A CI da main no merge funcional `46428457093` passou. Sem deploy.

#### AV03 — baseline e fronteiras

Branch `codex/av03-password-cutover`, base `7e274f19f3a2710a5fc3c501b00c2e0d0b5a4990`. Escopo: telas de login, cadastro cliente/mentor, verificação, convite, recuperação/troca e sessão expirada; corte definitivo de emissão/consumo de magic link nos três realms, migração de acessos anteriores, inbox e roteiros atualizados. Nenhuma senha padrão é atribuída e nenhuma credencial é sobrescrita pelo seed. Conta dupla existente conserva IDs/carteira; criação do segundo perfil pertence à AV06.

Aceite: entrada normal somente por senha, código não autentica, link só redefine senha, rotas antigas não concedem acesso, contas/compra/mídia/saldo preservados. Validação prevista: suíte HTTP/banco e Chromium de autenticação, dez roteiros existentes, tipos/lint/build e CI com fluxo de negócio. Riscos: acesso antigo residual, sessão pré-corte ainda ativa, URL de reset vazando segredo e perda de acesso administrativo. Rollback mantém senha ou restringe entrada; não reabilita magic links. Homologação manual fica posterior; sem deploy.

Em Node 24, passaram 477 testes em 35 arquivos, os dez roteiros preexistentes e o novo roteiro de autenticação em Chromium. O roteiro novo confirmou cadastro de cliente e mentor, reentrada após revogação, troca, recuperação, convite, isolamento de três portais e conta dupla. Passaram também lint, tipos, build, CSP, migração 001–022, runtime restrito, restauração e rotação de credenciais em banco descartável. A suíte agregada passa a incluir o roteiro novo. O job `business-e2e` prepara a resolução dos portais sintéticos no runner Linux.

A [PR #42](https://github.com/olimposlabs/matraca/pull/42) foi integrada em `62a1e746badb80bd4144d19ba512effa200fa0c4`. A árvore do merge é igual à do head `2ca89be561dd6b96c8196d39ef94ffe31fd2566c`, aprovado pela [CI `46437206631`](https://github.com/olimposlabs/matraca/actions/runs/46437206631) com 477 testes e onze roteiros Chromium. A [revisão Codex](https://github.com/olimposlabs/matraca/pull/42#issuecomment-7281127475) respondeu antes de cinco minutos e encerrou sem achados no mesmo head. A revisão independente confirmou a correção da integração do roteiro no comando agregado e a configuração dos portais no Linux. A CI da main foi iniciada como [run `46438537126`](https://github.com/olimposlabs/matraca/actions/runs/46438537126). O repositório dispara somente CI. Produção, entrega real de e-mail e homologação manual seguem sem validação nesta fase.

Após o merge, passaram 87 testes em sete arquivos de identidade, cadastro, recuperação, concorrência, upgrade, expurgo e inbox. `npm exec -- tsx scripts/check-password-auth-ui.ts` confirmou novamente as jornadas de senha nos três portais em Chromium. A homologação manual permanece posterior e o avanço depende do fechamento técnico deste registro.

O job de negócio da main e a primeira CI do fechamento `46438747356` identificaram uma corrida no roteiro de gamificação: dois indicadores transitórios com papel `status` coincidiam antes da confirmação de encerramento. O roteiro passou a aguardar a mensagem esperada na região da campanha. As verificações da concessão única de prêmios no banco e de repetição do encerramento permanecem no teste. A correção altera somente o roteiro de teste.

O fechamento [PR #43](https://github.com/olimposlabs/matraca/pull/43) foi integrado em `003da73d9c05248d3d7908a417b80b4f3772d142`. O head `e66e467eff6ad4de1882d453a50963e2bd912856` passou nos dois jobs da [CI `46439350252`](https://github.com/olimposlabs/matraca/actions/runs/46439350252), incluindo gamificação e senha no Linux, na [segunda revisão Codex](https://github.com/olimposlabs/matraca/pull/43#issuecomment-7281349175) e na revisão independente. A árvore do merge é igual à revisada. Os dois jobs da [CI terminal `46440826184`](https://github.com/olimposlabs/matraca/actions/runs/46440826184) passaram na main. Não houve deploy.

#### AV04 — baseline e fronteiras

Branch `codex/av04-client-journey`, base `003da73d9c05248d3d7908a417b80b4f3772d142`. Escopo: entrada avulsa por três intenções, página Hoje, objetivo e preferências retomáveis, e vínculo opcional da gravação livre ou diagnóstica com a revisão do objetivo. A jornada escolar conserva suas entradas, perfil, URLs e permissões. A prática direta continua disponível sem turma, curso, saldo, objetivo completo ou mentor.

Aceite AM08, AM11, AM30 e AM32. Verificar papéis e isolamento de metas; recarga, edição e retomada; ausência de curso e saldo; relatório removido; primeira prática sem avaliação obrigatória; concorrência de versão, expurgo e regressão escolar. O saldo geral não libera OpenAI nem comprova cobertura de custos. Objetivos não entram em URL, trilha de auditoria ou contexto enviado ao provedor por padrão. Riscos: misturar contexto escolar, revelar objetivo de terceiro, reusar revisão alterada e sugerir avaliação indisponível. Rollback restaura a navegação anterior e preserva os objetivos e dados gravados. Homologação manual permanece posterior.

Em Node 24, passaram 506 testes em 37 arquivos. Os 29 casos novos cobrem objetivos, Hoje, privilégios, expurgo, disputa de revisão, repetição segura e ligação à gravação real. O ensaio com banco descartável aplicou a migração 023 e exercitou o papel restrito antes e depois da restauração. Cadastro e compra, acesso por senha, curso completo e sandbox passaram em Chromium. A revisão independente encontrou uma corrida de abas na criação do primeiro objetivo e na reutilização da revisão de preferências. A criação agora valida a versão esperada antes de gravar, e editar o objetivo conserva a revisão de preferências apresentada àquela aba. O foco passa à próxima etapa ou ao erro após salvar.

O roteiro novo `scripts/check-avulso-journey-ui.ts` passou com as três entradas, rascunho retomado, edição e conflito entre abas, gravação vinculada sem saldo ou curso, relatório removido, portal parceiro, largura móvel e teclado. Build, tipos, lint e CSP também passaram. O comando agregado tem doze roteiros. Business E2E conserva essa suíte e deixa de repeti-la quando a alteração se limita ao registro SPI e à matriz AM. A validação principal segue em toda PR e na main.

Na primeira execução remota `46444246224`, o roteiro do sandbox não encontrou o seletor de organização parceira do faturamento dentro do prazo. O controle ganhou um rótulo acessível explícito. O roteiro passou a confirmar a rota, a montagem do painel e a opção do parceiro antes de selecionar. O ensaio de persistência continua comparando o mesmo pedido, fatura, extrato e mídia antes e depois de reiniciar.

A [PR #45](https://github.com/olimposlabs/matraca/pull/45) foi integrada em `7bb3893e6abbbe219481016b688dd927255fd1c0`, com head `97539de437dc358561ba10f6c0c1e48d74c350d4`. Passaram [CI `46447349845`](https://github.com/olimposlabs/matraca/actions/runs/46447349845), com 506 testes, e [Business E2E `46447349849`](https://github.com/olimposlabs/matraca/actions/runs/46447349849), com os doze roteiros. A revisão independente e o [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/45#issuecomment-7282132876) confirmaram o head sem achados pendentes. O merge preservou a contribuição concorrente da [PR #44](https://github.com/olimposlabs/matraca/pull/44). O único arquivo adicional na árvore integrada é `docs/PLANO_SPI_REVISAO_BASE.md`.

A [CI `46449027761`](https://github.com/olimposlabs/matraca/actions/runs/46449027761) e o [Business E2E `46449027744`](https://github.com/olimposlabs/matraca/actions/runs/46449027744) passaram na main. Os workflows efetivos não têm deploy. A homologação manual segue posterior.

No primeiro smoke local pós-merge, um teste de upgrade e a etapa de abrir a avaliação no Chromium excederam o prazo. A repetição local em sequência passou nas 58 regressões de objetivos, gravação, privacidade e upgrade, no build e no roteiro Chromium AV04. A repetição não alterou a aplicação nem os roteiros.

O [fechamento PR #47](https://github.com/olimposlabs/matraca/pull/47) foi integrado em `7de5b6ccf9236ec506ed774b360af27aa55a25d6`. A [CI `46450756056`](https://github.com/olimposlabs/matraca/actions/runs/46450756056) passou no head `37eaff7cc349cbc621c911677eccbc627f3c90a5`, com [Codex](https://github.com/olimposlabs/matraca/pull/47#issuecomment-7283063207) e revisão independente sem achados. A árvore do merge é a revisada. A alteração isolada destes registros disparou a [CI terminal `46451390911`](https://github.com/olimposlabs/matraca/actions/runs/46451390911), que passou na main. Não disparou Business E2E nem deploy.

#### AV05 — baseline e fronteiras

Branch `codex/av05-practice-routine`, base `7de5b6ccf9236ec506ed774b360af27aa55a25d6`. Escopo: biblioteca de situações, rotina própria com pausa e retomar, tarefas com revisão, próxima ação, ligação de tentativas e evolução do cliente Matraca. A revisão semanal informa a janela no horário de São Paulo e apresenta separadamente gravações salvas, avaliações concluídas por provedor e tarefas marcadas pelo cliente. A jornada escolar continua nas rotas atuais.

Aceite AM09–AM11 e AM31–AM32. A prática e a repetição não exigem avaliação, escola, curso ou saldo. Ligar uma gravação à anterior ou a uma tarefa não cria bônus, nota ou progresso escolar. Foco é texto escrito pelo cliente. Uma tarefa originada em relatório guarda as referências de origem sem copiar o feedback. Comparar exige duas gravações distintas com meta e revisão, modalidade, provedor, rubrica, finalidade, cenário e objetivo compatíveis. Relatório removido continua identificável, sem reconstruir conteúdo ou nota. Riscos: exposição de histórico alheio, associação obsoleta após revogação, mistura de contextos e duplicação de benefícios. Rollback oculta os fluxos novos e conserva dados, avaliação e carteira. Homologação manual permanece posterior.

A branch incorporou `3858be3955074ac300029703254bb1518ee26804` da [PR #46](https://github.com/olimposlabs/matraca/pull/46) antes da validação integrada e conservou suas alterações de verificação da base.

Em Node 24, passaram 547 testes em 41 arquivos, além de lint, tipos, build, CSP, Gitleaks e zero advisories. Migrações 001–024, permissões de execução, restauração e rotação passaram em banco isolado. Chromium confirmou a AV05 e as regressões de gravação, avaliação/consentimento e AV04. O roteiro novo exercitou pausa e reabertura, tarefa própria, duas mídias, reserva liberada por falha simulada, ausência de prêmio duplicado, comparação, retenção, revisão semanal e parceiro. O agregado sobe para treze roteiros. Nenhuma chamada OpenAI paga foi feita.

Na revisão cruzada, a leitura passou a separar vídeo com áudio e vídeo silencioso e a deduplicar avaliações da mesma gravação no comparativo. A história completa permanece consultável. Foram corrigidos a herança da meta no foco originado de relatório e o tratamento de revisão explícita na gravação quando a meta é inferida. O teste verifica que uma revisão antiga retorna conflito sem deixar mídia.

O primeiro ciclo Codex da PR #49 apontou dois P2. O atalho de tarefa enviava uma meta em rascunho como requisito e a evolução direta ocultava grupos de cursos já existentes. O atalho passa apenas o identificador da tarefa e o estúdio pode usar o título quando a meta estiver em branco. “Comparar atividades de curso” abre a visualização educacional anterior. Passaram 548 testes locais após as correções, o Chromium da AV05 com a meta em branco e o curso completo com acesso aos grupos do curso.

A [PR #49](https://github.com/olimposlabs/matraca/pull/49) foi integrada em `17cc82e7797ddb2ab81713c9cb1f1fa88ab7c544`, após [CI `46461620349`](https://github.com/olimposlabs/matraca/actions/runs/46461620349) com 548 testes e [Business E2E `46461620629`](https://github.com/olimposlabs/matraca/actions/runs/46461620629) com treze roteiros no head `3663e4bcafffceac560537d2b1b8fbdf83102e3a`. A revisão independente e o [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/49#issuecomment-7284426170) não deixaram achados pendentes. A árvore integrada difere da revisada apenas pelo registro da RB01 da [PR #48](https://github.com/olimposlabs/matraca/pull/48), preservado no merge.

No commit integrado, passaram 72 regressões em sete arquivos de testes, com rotina, tarefas, insights, semana, gravações, migração de identidade e privacidade. O smoke Chromium da AV05 passou no mesmo checkout. Os workflows da main [CI `46463150444`](https://github.com/olimposlabs/matraca/actions/runs/46463150444) e [Business E2E `46463150103`](https://github.com/olimposlabs/matraca/actions/runs/46463150103) ficaram em acompanhamento. Os workflows efetivos não têm deploy. A homologação manual permanece posterior.

O [fechamento PR #50](https://github.com/olimposlabs/matraca/pull/50) foi integrado em `bedc04600eae12d99394b10bf80f9f2eb3a2dcae`. A [CI `46463458690`](https://github.com/olimposlabs/matraca/actions/runs/46463458690), o [Codex](https://github.com/olimposlabs/matraca/pull/50#issuecomment-7284890476) e a revisão independente aprovaram o head `af801bf97eca9c74c10ac71cee3be2ab17793bed`. A árvore integrada é igual à revisada. A [CI `46463150444`](https://github.com/olimposlabs/matraca/actions/runs/46463150444) e o [Business E2E `46463150103`](https://github.com/olimposlabs/matraca/actions/runs/46463150103) do merge funcional passaram na main. A [CI terminal `46464088435`](https://github.com/olimposlabs/matraca/actions/runs/46464088435) do fechamento também passou.

#### AV06 — baseline e fronteiras

Branch `codex/av06-mentor-profile`, base `bedc04600eae12d99394b10bf80f9f2eb3a2dcae`. Escopo: ativação do segundo perfil avulso com senha atual, perfil profissional privado retomável, submissão por revisão, fila do operador, decisão auditada, publicação e suspensão. Cadastro público de cliente e mentor continua separado e usa a mesma identidade em cada organização. Alternar área não cria conta, crédito ou sessão.

Aceite AM02, AM12–AM13 e AM28–AM30 aplicado ao perfil e à comprovação. Mentor pendente não publica; professor escolar conserva seus papéis; conta dupla mantém identidade, credencial, carteira e histórico. A revisão em análise fica congelada e o visitante vê apenas a projeção aprovada vigente. Suspender remove a descoberta pública e preserva o perfil de cliente em uma conta dupla. Perfil aprovado significa revisão do cadastro pelo operador, sem certificação. Nenhum serviço fica contratável nesta fase; ofertas, pedidos e acesso a materiais do cliente entram nas fases previstas.

Fotos e comprovações entram no mesmo inventário, cotas, reserva e reconciliação de uploads do piloto. Validar dono, host, versões, tipo de imagem, sanitização, prazo de prova, expurgo e revogação concorrente. Riscos: promoção de papel por payload, decisão sobre revisão desatualizada, exposição de prova ou perfil suspenso, sessões antigas com novos poderes e bytes fora do inventário. Rollback oculta a área profissional, fecha novas submissões, decisões e publicação, conserva a migração e os dados e mantém os três serviços indisponíveis. Homologação manual permanece posterior.

Em Node 24, passaram 624 testes em 46 arquivos. Os 76 novos incluem ativação por senha, sessões concorrentes, revisão auditada, fila de reapresentações, autorização de fotos e comprovações, inventário, expiração de prova e expurgo de mentor sem papel de aluno. A migração 025 passou em banco descartável, com o papel restrito antes e depois de restauração e rotação. O teste de dependências concluiu com zero advisories e o Gitleaks sem alertas.

No roteiro Chromium da AV06 passaram cadastro de mentor, edição e reserva de revisão, correção solicitada pelo operador, acesso privado à foto e prova em análise, perfil público aprovado, manutenção do snapshot durante nova revisão, suspensão e conta dupla com revogação da sessão anterior. Os roteiros de senha da AV03, jornada direta da AV04 e rotina da AV05 passaram no build integrado. A suíte passa a agrupar quatorze roteiros. Build, tipos, lint e CSP passaram. Homologação manual posterior.

A branch incorporou a [RB02 da PR #51](https://github.com/olimposlabs/matraca/pull/51), merge `020845adc6c8a2b48ff8c3467aaa06144bf5ddf4`, antes da integração. Passaram 627 testes em 46 arquivos, tipos, lint, build, CSP, dependências e novo ensaio de banco. O roteiro AV03 passou no build combinado. Na primeira repetição da AV06, a asserção de navegação esperava a URL antiga; foi corrigida para o parâmetro de verificação do perfil introduzido pela RB02. O roteiro passou sem alterações na aplicação.

A [PR #53](https://github.com/olimposlabs/matraca/pull/53) foi integrada em `25b8a729bf267566ef4fb26ebdde8e01a0bbd59b`, depois de [CI `46467898019`](https://github.com/olimposlabs/matraca/actions/runs/46467898019) com 627 testes e [Business E2E `46467897694`](https://github.com/olimposlabs/matraca/actions/runs/46467897694) com quatorze roteiros Linux no head `76910b1e7f3abc4bb6711f6dbc7c797cfbabd2c9`. A revisão independente e o [Codex](https://github.com/olimposlabs/matraca/pull/53#issuecomment-7285517419) aprovaram o head sem achados materiais. A árvore integrada contém apenas a diferença documental do fechamento paralelo da [PR #52](https://github.com/olimposlabs/matraca/pull/52) em relação à árvore revisada.

No merge, passaram 111 regressões em sete arquivos e o roteiro Chromium AV06, incluindo cadastro, conta dupla, arquivos privados, curadoria, publicação e suspensão. Os workflows da main [CI `46469450441`](https://github.com/olimposlabs/matraca/actions/runs/46469450441) e [Business E2E `46469450243`](https://github.com/olimposlabs/matraca/actions/runs/46469450243) ficaram em acompanhamento. Os workflows efetivos não têm deploy. Homologação manual posterior.

O [fechamento PR #54](https://github.com/olimposlabs/matraca/pull/54) foi integrado em `cef2804c7cc46d98ff7b52eb405282a9e9841724`, com [CI `46469697912`](https://github.com/olimposlabs/matraca/actions/runs/46469697912), [Codex](https://github.com/olimposlabs/matraca/pull/54#issuecomment-7285758020) e revisão independente aprovados no head `5d4f9563971058e15d542ec8647221197437a408`. A árvore integrada é igual à revisada. A [CI `46469450441`](https://github.com/olimposlabs/matraca/actions/runs/46469450441) e o [Business E2E `46469450243`](https://github.com/olimposlabs/matraca/actions/runs/46469450243) da main do merge funcional passaram. A [CI terminal `46470314320`](https://github.com/olimposlabs/matraca/actions/runs/46470314320) do fechamento também passou.

#### AV07 — baseline e fronteiras

Branch `codex/av07-offers-catalog`, base `cef2804c7cc46d98ff7b52eb405282a9e9841724`. Escopo: gestão de ofertas de aula particular, avaliação humana de vídeo/áudio e mentoria com plano, prévia das condições, preço em reais, publicação versionada, pausa, retomada, arquivo e catálogo com filtros. O perfil profissional aprovado e a elegibilidade atuais continuam necessários. A AV07 não habilita contratação nem cria pedido, reserva de horário, crédito ou pagamento.

Aceite AM13–AM14 e fronteiras AM18/AM30. O rascunho preserva a versão publicada enquanto é editado. Cada publicação válida guarda um snapshot imutável, com tipo, preço inteiro em centavos, condições do serviço e versão da política. O catálogo mostra somente versões elegíveis e deriva o mentor da aprovação atual, sem copiar a biografia. A suspensão pausa as ofertas em uma transação e a retomada exige nova elegibilidade e ação explícita. Disponibilidade e capacidade informadas pelo mentor são declarações nesta fase.

Validar operações repetidas, duas abas, sessão/curadoria/expurgo concorrentes, texto e filtros com paginação estável, preço, termos e isolamento por host. Riscos: misturar rascunho com publicação, usar versão mutável em compra futura, reexpor oferta suspensa, confundir reais com créditos ou liberar serviço prematuramente. Rollback oculta o catálogo e fecha os comandos de oferta, conservando tabelas, snapshots e perfis. Homologação manual permanece posterior.

Em Node 24, passaram 702 testes em 51 arquivos. A migração 026 e o upgrade 025→026 preservaram identidade, sessão, carteira e perfil. O ensaio de banco com restauração e rotação confirmou publicação pelo runtime restrito e bloqueio de alterações em versões existentes. O erro de sintaxe detectado na primeira execução da migração foi corrigido antes de aplicar a migração ao ambiente de verificação. Lint, tipos, build, CSP, Gitleaks e zero advisories passaram.

A revisão cruzada encontrou uma divergência de Unicode na busca por nome e especialidade. A consulta normaliza o texto do catálogo e o termo, com regressão HTTP. Filtros e textos com U+0000 agora recebem erro de entrada antes da consulta ou persistência. O roteiro Chromium passou após corrigir nomes acessíveis dos filtros e a apresentação dos campos. Exercitou publicação dos três tipos, filtro, preço exato, versão e conflito concorrente, pausa, retomada, arquivo, suspensão, isolamento do parceiro e ausência de movimentação de carteira. A suíte agrega quinze roteiros.

A árvore de validação `8097fc71159ec9ab8c6d3d0f48357dfd1f280276` incorporou as [PRs #55](https://github.com/olimposlabs/matraca/pull/55) e [#56](https://github.com/olimposlabs/matraca/pull/56) da RB02, que alteraram somente o registro SPI e os roteiros de cadastro e sandbox. O build e o Chromium da AV07 passaram na árvore combinada.

A [PR #57](https://github.com/olimposlabs/matraca/pull/57) integrou em `de9abf548caadb0ba36036610d5302c4d249a8f1`. No head `2c3ab76aa55c70b9a231a1c29894a07a1f935b0f` passaram [CI `46473439985`](https://github.com/olimposlabs/matraca/actions/runs/46473439985) com 702 testes, [Business E2E `46473439962`](https://github.com/olimposlabs/matraca/actions/runs/46473439962) com quinze roteiros Linux, revisão independente e [Codex](https://github.com/olimposlabs/matraca/pull/57#issuecomment-7286310130) sem achados pendentes. A árvore integrada é igual à revisada.

Passaram 132 regressões em nove arquivos e o Chromium da AV07 no merge. As regressões incluíram schema, oferta, versão, concorrência, upgrade, perfis, capacidades, fotos e privacidade. Os workflows da main [CI `46475000399`](https://github.com/olimposlabs/matraca/actions/runs/46475000399) e [Business E2E `46475000512`](https://github.com/olimposlabs/matraca/actions/runs/46475000512) ficaram em acompanhamento. Os workflows efetivos não têm deploy. Homologação manual posterior.

O [fechamento PR #59](https://github.com/olimposlabs/matraca/pull/59) integrou em `07bb6c930bd68073164a117e2f59c6d5013bde4f`. Passaram CI `46475317816`, Codex e revisão independente no head `2d2412fb504d23c944dc300078b03b6306cbc74b`. A árvore integrada é igual à revisada. A [CI terminal do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46475999986) passou.

Na primeira execução do Business E2E do merge da AV07, o roteiro do sandbox deixou de observar o GET de sessão da página de avaliação depois de reiniciar o servidor. O merge tinha a mesma árvore aprovada no PR e o smoke direcionado da AV07 passou. A repetição foi cancelada quando o [merge da RB03](https://github.com/olimposlabs/matraca/pull/58) iniciou outra execução na main. [Execução terminal original](https://github.com/olimposlabs/matraca/actions/runs/46475000512)

O roteiro de persistência fecha as abas usadas antes do reinício e reabre novas abas no mesmo contexto do Chromium. Confere os mesmos cookies de sessão sem emitir novos acessos. Continua exigindo o GET de sessão e do recurso, renderização, reprodução de mídia e igualdade de identidades, carteira, pedido, fatura, jornada e bytes de vídeo. O ajuste limita-se ao teste, preservando a autenticação e os dados da aplicação. Passaram duas execuções locais antes da RB03 e uma terceira na árvore combinada `e02e5c3e03c1c4e13ad81e3540f25b7a70c80554`, com revisão independente. Também passaram tipos, lint e verificação de dependências.

A main da RB03 restabeleceu a suíte em [CI](https://github.com/olimposlabs/matraca/actions/runs/46477020483) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46477020538), incluindo sandbox e AV07. O ajuste complementar entrou pela [PR #61](https://github.com/olimposlabs/matraca/pull/61), com head `26e44f391910f2822fbf0eba2b05a292f30b9c89` e merge `2607cd45054cfb2be0491f2395bf8c038392a9cb`. A main passou em [CI](https://github.com/olimposlabs/matraca/actions/runs/46479527497) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46479527466).

#### AV08 — baseline e fronteiras

Branch `codex/av08-requests-proposals`, base `07bb6c930bd68073164a117e2f59c6d5013bde4f`. Escopo: pedido de ajuda do cliente, resumo publicado para mentores aprovados, propostas privadas versionadas, comparação, seleção temporária, conversa textual, bloqueio e denúncia com fila de operação.

Aceite AM15–AM17, conversa da AM23 e fronteiras AM28–AM30. O briefing privado permanece no escopo do cliente. Publicar exige confirmação e projeta somente o resumo e os campos compartilháveis. Propostas de concorrentes permanecem separadas. Cada proposta identifica uma versão do pedido, preço em reais, condições do serviço e validade. A seleção exclusiva reserva uma versão por até quinze minutos, limitada pelos prazos do pedido e da proposta. Conversa e moderação usam a autorização atual do par e o alvo exato. Nenhum pagamento, pedido de serviço, crédito, acesso a gravação ou anexo nasce desses comandos.

Validar alterações concorrentes, expiração com relógio do banco, estado após reinício, consulta de terceiro, papéis, bloqueio e retenção/expurgo. Riscos: incluir briefing ou contatos no mural, aceitar proposta sobre versão anterior, reservar duas propostas, expor conversa ou histórico após revogação e antecipar efeitos financeiros. Rollback fecha as mutações, o mural e as conversas novas, conserva estados e histórico e mantém contratação fechada. Homologação manual permanece posterior.

A branch preservou a RB03 e seu fechamento em `8ea883e8bf82a967d95308dd2e629c47ef8e154f`, a correção do roteiro do sandbox e a RB04 em `76f12b8981d59b89f3c4f396369fdc705d422545`. O fechamento da RB04 em `cf9719ddef4fb52d3b50c62322bad0ec9c71700b` alterou somente o registro.

#### AV08 — validação da integração

Na árvore de código `024a0e66f6c53770b6305ababb4e3d72016b0ee7`, com a RB04, passaram 786 testes em 60 arquivos, lint, tipos, build, verificação da cadeia de dependências e segredos versionados, CSP e ensaio de migração 001–027, runtime restrito, restauração e rotação. Passaram 17 verificações no Chromium da AV08, sem erros de página, e as regressões Chromium de catálogo/AV07 e comércio. A validação usou dados descartáveis.

A revisão cruzada corrigiu paginação do mural com reservas, colisão da chave de envio de proposta entre pedidos, perda de elegibilidade após suspensão, verificação da validade após espera por lock, confirmação da versão da proposta e repetição intencional de texto em mensagens. Cada correção tem regressão automatizada.

O primeiro head da [PR #64](https://github.com/olimposlabs/matraca/pull/64), `bff614a1d9ae1b0ec304d6ea9049550ddb471ca2`, passou no [validate](https://github.com/olimposlabs/matraca/actions/runs/46482998910) e nos dezesseis roteiros do [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46482999334). A revisão apontou que o bloqueio sobrevivia à remoção da proposta e ficava sem comando de desbloqueio. A correção introduziu lista própria e desbloqueio independente da conversa, com referência opaca da migração 028. [Achado do Codex](https://github.com/olimposlabs/matraca/pull/64#discussion_r4743564376)

Na árvore corrigida `ec667c0178d9fd84c45727b4e6e75e1f5dd4a34b`, passaram 797 testes em 61 arquivos, 21 verificações Chromium da AV08 sem erros de página, lint, tipos, build, cadeia de dependências e CSP. Passaram upgrade 026–028, migração limpa 001–028 e ensaio do runtime antes e após restauração. A suíte cobre expurgo físico da proposta, autores de bloqueios opostos, reenvio, revisão concorrente, revogação enquanto o comando aguarda lock e identificadores opacos estáveis. A revisão independente examinou servidor, migração e interface.

O [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/64#issuecomment-7287679675) concluiu sem achados em `a089919818c2768cf55beaec422a473e732e089f`. A [RB05](https://github.com/olimposlabs/matraca/pull/65) entrou na main em `078b05ee360c3274a2afbc3caf53549e049a074f`. A árvore conjunta `daab55598e83c6369632b1dad4b9013fc63437a7` passou em 798 testes e nos roteiros Chromium da AV08, faturamento, recuperação e persistência do sandbox. Lint, tipos, build e verificação dos insumos passaram. A revisão independente da combinação confirmou os registros do marketplace e o uso do relógio especial exclusivamente no faturamento.

#### AV08 — integração e smoke

A [PR #64](https://github.com/olimposlabs/matraca/pull/64) integrou o head `7e96bf7820ff75cffdad306b6ef5742e32998263` em `ee548d4bfc6b6bbc4d4286e89e01706b5748aa05`. Passaram [validate](https://github.com/olimposlabs/matraca/actions/runs/46487125923) com 798 testes, [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46487125885) com dezesseis roteiros Linux e revisão independente da combinação. A conversa do achado Codex foi resolvida após a correção. A árvore integrada `21a57f0be4989ce29b38defaa30d161ccc009e37` coincide com a candidata local. A diferença em relação ao head da PR é o fechamento documental da RB05 em `ae4272b18c69e47180e73eb4803745a02de44a2c`.

No merge, passaram 237 regressões em 22 arquivos e as 21 verificações do Chromium AV08, com dados sintéticos e zero erros de página. O smoke cobriu escopo de cliente/mentor/operação, pedidos, propostas, ofertas, seleção, bloqueio após expurgo e exclusão de conteúdo. O repositório possui CI e Business E2E, sem workflow de deploy. Os workflows da main [CI](https://github.com/olimposlabs/matraca/actions/runs/46488971669) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46488971656) ficaram em acompanhamento. Homologação manual posterior.

O [fechamento PR #67](https://github.com/olimposlabs/matraca/pull/67) integrou em `c3afa4ae849457a0e40af712ec2d6f46e2d22141`. A árvore coincide com o head `dfac607979c090a47b9c16323cf486170dbc491b`, aprovado pelo [validate](https://github.com/olimposlabs/matraca/actions/runs/46489399881), [Codex](https://github.com/olimposlabs/matraca/pull/67#issuecomment-7288552295) e revisão independente.

Passaram as verificações terminais da main [CI funcional](https://github.com/olimposlabs/matraca/actions/runs/46488971669), [Business E2E funcional](https://github.com/olimposlabs/matraca/actions/runs/46488971656) e [CI do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46490112290).

#### AV09 — baseline e fronteiras

Branch `codex/av09-service-checkout`, base `c3afa4ae849457a0e40af712ec2d6f46e2d22141`. Escopo de AM17–AM18, AM24–AM26 e AM31. Unificar oferta publicada e proposta reservada em pedido de serviço, com preço em centavos, termos, insumos e entregáveis congelados. Pagamento simulado elegível ativa o pedido para receber insumos. A fase preserva a ausência de acesso automático a materiais.

A contratação comum permanece fechada para os três serviços até as fases de entrega correspondentes. Os fluxos positivos usam uma fixture explícita de construção do aplicativo. A política simulada usa taxa de demonstração de 1.000 pontos-base, cálculo inteiro e reversão integral pelos valores originais. Não há crédito de IA, repasse, integração de agenda ou provedor externo no checkout desta fase.

Validar transações de criação e aceite, idempotência, perda de resposta, concorrência, expiração e aprovação tardia, bloqueio, suspensão, remoção e isolamento entre realms. Riscos principais são criar dois pedidos da mesma demanda, recalcular preço já aceito, reativar pedido terminal ou conservar texto depois do expurgo. Rollback desativa novas compras e preserva consulta, cancelamento seguro e fatos financeiros. Homologação manual posterior.

#### AV09 — validação local

Passaram 853 testes em 68 arquivos, com 55 cenários novos de upgrade, concorrência, checkout, pagamentos e retenção. Os testes de integração corrigiram a restrição de publicação que barrava a conversão da reserva e a perda de um resultado financeiro em andamento após revogação da sessão. A fase passou também em tipos, lint, build, migração 001–029 e ensaio local de captura, compensação e imutabilidade no runtime restrito antes e após restauração.

O Chromium da AV09 passou em 21 verificações sintéticas, sem erros de página. Cobriu aplicação normal com serviços fechados, confirmação explícita, compra por oferta e por proposta, reenvio após perda de resposta, cancelamento e aprovação tardia, consulta pela contraparte e ausência de acesso a insumos. As regressões Chromium de oferta e pedidos de ajuda passaram. A revisão cruzada examinou persistência, escopos de checkout, reconciliação e interface.

#### AV09 — integração e smoke

A [PR #69](https://github.com/olimposlabs/matraca/pull/69) integrou o head `ad21164e8d5e36e9c233adf80baac95932bde0c5` em `1565edc1f932d8e1ce384e70a74d39f32dae5ef2`. Passaram [validate](https://github.com/olimposlabs/matraca/actions/runs/46493698651) com 853 testes, [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46493698462) com dezessete roteiros Linux, revisão independente e [Codex](https://github.com/olimposlabs/matraca/pull/69#issuecomment-7289171039) sem achados.

A [RB06](https://github.com/olimposlabs/matraca/pull/68) entrou na main em `ff1ab7dddfd1bf1f8f79506c20de6083e596824f`, alterando documentação e os roteiros de avaliação e sandbox. A combinação `3e6eaa5684f08c2d55554fcfece40a8b189aaf49` passou localmente nesses dois roteiros e no Chromium da AV09. A árvore integrada coincide com a candidata `4ff931e2dcd6ac39827cf8b6757f27ce811d4f76`. O CI da main da RB06 passou. A execução Business da RB06 foi cancelada quando o merge seguinte iniciou nova execução na main. [Execução da RB06](https://github.com/olimposlabs/matraca/actions/runs/46494650937)

No merge passaram 270 regressões em 27 arquivos e 21 verificações Chromium da AV09, com dados sintéticos e zero erros de página. Foram conferidos checkout, captura, compensação, conversão de proposta, privacidade e preservação de ofertas. Os workflows efetivos permanecem CI e Business E2E. As execuções de main [CI](https://github.com/olimposlabs/matraca/actions/runs/46495457868) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46495457787) ficaram em acompanhamento. Deploy não aplicável. Homologação manual posterior.

O [fechamento PR #71](https://github.com/olimposlabs/matraca/pull/71) integrou em `3111403808726e1734751818c80b44eed6733602`. O head `7e8ae613c073754a4023efc0b92737c15b0656ba` passou no [validate](https://github.com/olimposlabs/matraca/actions/runs/46495873068), [Codex](https://github.com/olimposlabs/matraca/pull/71#issuecomment-7289499307) e revisão independente. A árvore preserva o fechamento documental da RB06. O CI funcional da AV09 passou na main e o Business E2E permaneceu em acompanhamento.

Passaram as verificações terminais da main [Business E2E funcional](https://github.com/olimposlabs/matraca/actions/runs/46495457787) e [CI do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46496823713).

#### AV10 — baseline e fronteiras

Branch `codex/av10-material-consent`, base `3111403808726e1734751818c80b44eed6733602`. Escopo de AM21 e AM28–AM31 nesta fatia. O cliente concede gravação própria a um mentor para um pedido pago e pode conceder separadamente relatório associado. A gravação tem retenção de 30 dias e o consentimento exige disponibilidade até entrega, janela de esclarecimento e janela de resposta. Revogar ou substituir a gravação encerra o acesso ao relatório derivado. Compartilhamento humano tem finalidade própria, independente do consentimento para avaliação por IA.

Validar isolamento entre pedidos e realms, autoria, HEAD e Range, revogação e suspensão durante espera, expiração antes do cron, auditoria de 90 dias, leitor temporário e expurgo prevalecendo sobre concessões. A operação vê a situação do pedido sem receber conteúdo nesta fase. Rollback desabilita novos compartilhamentos, interrompe acessos da fase e mantém comprovantes. Os gates de contratação comum permanecem em AV11–AV13. Homologação manual posterior.

#### AV10 — validação local

Na árvore de código `967ffd2ba449ddc74d3766dafc2aeccae60660ad` passaram 887 testes em 72 arquivos, incluindo 34 casos novos. A revisão independente examinou a migração, política, consentimentos, leitura contratual, retenção e interface. Passaram a verificação de dependências e a inspeção de segredos versionados.

O Chromium da AV10 passou em 21 critérios sintéticos, sem erros de página. Exercitou prévia, confirmação independente de gravação e relatório, dois mentores, replay, cobertura temporal, GET/HEAD/Range, exportação, revogação em cascata e substituição. O Chromium da AV09 passou como regressão. Passaram lint, tipos, build, CSP e ensaio da migração 001–030 com runtime restrito, concessão, auditoria e lease antes e após restauração.

A revisão cruzada e os testes corrigiram a revalidação do prazo depois de espera pela admissão de leitura ou auditoria. A rota explícita de HEAD conserva a extensão autorizada sem emitir corpo. Os testes de expurgo verificaram cancelamento de uma lease antes da remoção física e preservação do arquivo próprio quando o mentor é removido.

#### AV10 — integração e smoke

A [PR #72](https://github.com/olimposlabs/matraca/pull/72) integrou o head `cfb9e0946b6d9f1af71f4117a0fee1b7364913d1` em `ca6c1a2225fd124b4a05349831b47f2bca90798a`. Passaram [validate](https://github.com/olimposlabs/matraca/actions/runs/46500863721) com 887 testes, [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46500863393) com dezoito roteiros Linux, revisão independente e [Codex](https://github.com/olimposlabs/matraca/pull/72#issuecomment-7290198392) sem achados. A árvore `343798121becc573efb4e950cd5b80ae25aac256` coincide com o head validado.

Passaram 77 regressões em oito arquivos e 21 verificações Chromium da AV10 no merge, com dados sintéticos e zero erros de página. O smoke inclui consentimento, leitura privada, relatório, retenção e regressões de gravação e pagamento. A [CI](https://github.com/olimposlabs/matraca/actions/runs/46502642886) e o [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46502643004) passaram na main. O fechamento documental foi integrado em `37349cb6b88f8012b5eaa88d6c729c709ba66eee`. Sem deploy. [PR #73](https://github.com/olimposlabs/matraca/pull/73) · [CI do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46503916898)

### Aceite local e documentação do pitch · 30/11/2026

O fundador solicitou o sandbox da versão atual para sua rodada manual e a atualização das fontes do pitch. No checkout `37349cb6b88f8012b5eaa88d6c729c709ba66eee`, o sandbox `aceite_final` aplicou o seed e as migrações, compilou o frontend e iniciou os três portais na porta 5182, com IA, e-mail e pagamentos simulados. O Chromium confirmou as telas de entrada, o login e a sessão de aluno avulso, gestor escolar e operador do backoffice. As credenciais de demonstração ficam somente no ambiente local.

A preparação verificou acesso e papéis. A homologação das jornadas, a avaliação pedagógica do feedback e a rodada em celular permanecem pendentes. [Estado do piloto para o pitch](../README.md#estado-do-piloto-para-o-pitch) · [Roteiro de aceite](technical/PILOT_ACCEPTANCE.md#homologação-manual-consolidada)

O [fechamento PR #73](https://github.com/olimposlabs/matraca/pull/73) integrou em `37349cb6b88f8012b5eaa88d6c729c709ba66eee`. O head `73bf59a25bad757e7ce8e6a6ae62296ffa5aa661` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46502890564), [Codex](https://github.com/olimposlabs/matraca/pull/73#issuecomment-7290476844) e revisão independente. A árvore integrada coincide com o head. Na main passaram [CI e verificação funcional](https://github.com/olimposlabs/matraca/actions/runs/46502642886), [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46502643004) e [CI do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46503916898).

#### AV11 — baseline e fronteiras

Branch `codex/av11-human-review`, base `37349cb6b88f8012b5eaa88d6c729c709ba66eee`. Escopo AM18, AM21, AM23–AM24 e AM28–AM29 para avaliação humana. A prévia e a contratação comuns exigem uma gravação própria compatível e disponível até a janela de resposta. A seleção e o consentimento da mídia continuam no pedido pago. O prazo da entrega parte do insumo válido. O serviço congela a rubrica, a modalidade e o objetivo, mantém rascunho privado do mentor e publica versões assinadas com esclarecimento e aceite. O aceite vincula uma próxima prática, sem consumir carteira ou criar relatório de IA.

O ciclo de atendimento é separado da situação financeira. Preservar captura e estorno pré-trabalho, registrar início verificável e encaminhar cancelamento após início ou perda do insumo para operação. Validar compra direta e por demanda, autoria, mídia expirada, ausência de crédito/relatório de IA, restrições do áudio, reenvio concorrente, revisões e expurgo. A reversão suspende compras e novas entregas, preserva versões previamente publicadas no prazo autorizado e mantém comprovantes. Homologação manual posterior, com pagamento e notificações em simulação local.

#### AV11 — validação local

A avaliação humana está habilitada na configuração normal. O cliente contrata por oferta ou proposta e autoriza a gravação depois do pagamento simulado. A migração 031 conserva rascunho privado, contexto, autoria, versões e notificações, além dos marcadores financeiros mínimos. Os testes verificaram prazo do checkout após espera pelo armazenamento, perda de mídia, escopo do mentor, concorrência, revisão, ausência de lançamento de crédito de IA e expurgo de avaliação iniciada ou já aceita.

O Chromium verificou 24 critérios da AV11 com dados sintéticos e nenhum erro de página. A execução cobriu voz, vídeo WebM reproduzido na compra por proposta, autoria, ausência de IA, duas versões, reenvio após perda da resposta, esclarecimento, aceite, próxima prática, teclado e tela estreita. Também verificou que o rascunho e o foco sobrevivem à consulta de atualização financeira. Uma repetição anterior parou ao abrir a oferta, sem causa confirmada. O roteiro passou a confirmar sessão, documento e retorno do catálogo antes de seguir. Em seguida passaram duas rodadas de áudio e as rodadas com vídeo.

A primeira revisão Codex apontou que era possível iniciar com cobertura inferior à janela da entrega e que linhas vazias do rascunho podiam impedir sua publicação. As correções mantêm o estorno pré-trabalho quando a cobertura é insuficiente e normalizam as listas antes de salvar e entregar. Passaram 31 testes focados e uma nova rodada Chromium com as duas regressões verificadas entre API, banco e interface.

A segunda revisão apontou a substituição da gravação durante a janela de esclarecimento. A correção preserva a concessão original durante a janela e mantém a revogação explícita. Após revogar, o cliente consegue consultar e aceitar a versão entregue. Passaram 44 testes focados e os 24 critérios do Chromium. As suítes locais completas das duas primeiras rodadas passaram com 921 e 923 testes, respectivamente.

Passaram lint, tipos, build, CSP, verificação de insumos e FFmpeg. O ensaio de banco aplicou as migrações 001–031 e verificou papel restrito, autoria e imutabilidade do relatório, outbox, restauração e rotação. Revisões independentes examinaram checkout, pagamentos, retenção, concessão, entrega e interface. A resolução operacional de casos parciais e o transporte externo das notificações permanecem posteriores.

#### AV11 — integração e smoke

A [PR #75](https://github.com/olimposlabs/matraca/pull/75) integrou o head `a7b94e54f7708f3f7001119f6aaa99570113de67` em `5d616521eabcbfeec800dfd30c812523b719b7db`. A árvore `991e8c8278a47d0a51800dd527bf5ed68f193c0f` é idêntica à validada e incorpora a [PR documental #74](https://github.com/olimposlabs/matraca/pull/74). Passaram 924 testes em 77 arquivos localmente e em [validate](https://github.com/olimposlabs/matraca/actions/runs/46523347422). O [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46523347517) passou 19 roteiros Linux. Três achados aplicáveis foram tratados nas duas rodadas [Codex](https://github.com/olimposlabs/matraca/pull/75#issuecomment-7293045000). A revisão independente conferiu a correção do último achado no head integrado e as threads foram resolvidas.

No merge passaram 90 regressões em doze arquivos e 24 verificações Chromium com dados sintéticos e zero erros de página. O smoke cobriu contratação normal, áudio e vídeo autorizados, escopos, consentimento, autoria, esclarecimento e cancelamento, retenção e conciliação de pagamento. O merge acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46525150954) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46525150908) na main. Deploy não aplicável. Homologação manual posterior.

Na AV14, atualizar a ação de esclarecimento imediatamente após o cliente revogar a gravação de uma entrega. A avaliação pode manter o botão até ser atualizada. O servidor revalida o acesso no comando e impede o esclarecimento sem concessão vigente. A versão entregue segue disponível para consulta e aceite.

O [fechamento PR #76](https://github.com/olimposlabs/matraca/pull/76) integrou em `9d3c56d1129318422cd0f88e2aa70397efd4bcf1`. O head `e7bc30aa5d1c134394162dabe7c5b25e4c6388c7` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46525440950), revisão independente e [Codex](https://github.com/olimposlabs/matraca/pull/76#issuecomment-7293646214). A árvore integrada coincide com o head validado. Passaram na main o [CI funcional](https://github.com/olimposlabs/matraca/actions/runs/46525150954), o [Business E2E funcional](https://github.com/olimposlabs/matraca/actions/runs/46525150908) e o [CI de fechamento](https://github.com/olimposlabs/matraca/actions/runs/46526497562).

#### AV12 — baseline e fronteiras

Branch `codex/av12-private-lesson`, base `9d3c56d1129318422cd0f88e2aa70397efd4bcf1`. Escopo AM18–AM20, AM24, AM26 e AM31 para agenda e aula particular. Disponibilidade recorrente e exceções usam o fuso IANA do mentor. O checkout por oferta e proposta reserva capacidade temporariamente, confirma o horário com pagamento válido e compensa aprovações tardias. O mesmo inventário de horário será reutilizado em encontros da AV13.

A remarcação precisa de aceite da contraparte e conserva o horário anterior até confirmar o novo. O horário passado não comprova realização. O fluxo de aula deve manter destino privado, lembretes locais, declarações de presença, ausência contestável, resumo com autoria e aceite explícito. Preservar a regra de estorno integral da janela de 24 horas e direcionar exceções para a operação. Homologação manual e provedores reais seguem posteriores.

Validar disputa por horário, troca de proposta, replay, expiração, fuso e horário repetido ou inexistente, remarcação, acesso privado, presença e cancelamento nos dois caminhos. A reversão suspende novas reservas de aula e mantém consultas, cancelamentos seguros e agenda já confirmada. Avaliação humana, jornadas escolares e comprovantes existentes permanecem no escopo de regressão.

A AV12 habilita aula particular em ofertas e propostas. O checkout confirma o horário e inicia a aula junto da captura simulada. A remarcação aceita pela contraparte troca o horário e retira o destino anterior. A aula registra presença, ausência contestada, resumo com autoria e aceite do cliente. A regra versionada aplica estorno integral até o corte de 24 horas inclusive. Casos próximos ou contestados ficam com a operação. O expurgo remove os dados privados e preserva movimentos financeiros e o encaminhamento mínimo. Para reversão, suspender novas reservas e preservar agenda, pedidos, migrações e comprovantes.

A PR #77 foi integrada na main em `e673570bc8a921a81072530ef828c0574fe21a4e`. O head `36b21d21bf689e5a928e26ec323acd254cfe2553` passou em validate e Business E2E. A revisão independente confirmou a correção da lista de horários, a reconsulta do destino após remarcação, o bloqueio de novos compartilhamentos após aceite e a proteção do rascunho concorrente. Os dois ciclos do Codex encerraram sem achados, o primeiro sobre `6aad38a` e o segundo sobre o head final. As execuções automáticas do primeiro head foram substituídas após a correção de concorrência. [PR #77](https://github.com/olimposlabs/matraca/pull/77) · [CI](https://github.com/olimposlabs/matraca/actions/runs/46532094281) · [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46532094072) · [Resumo atualizado do Codex](https://github.com/olimposlabs/matraca/pull/77#issuecomment-7294461436) · [Segundo ciclo](https://github.com/olimposlabs/matraca/pull/77#issuecomment-7294580130)

Passaram 941 testes locais em 81 arquivos, tipos, lint, build, FFmpeg, proteção web e restauração do PostgreSQL com as migrações 032 e 033. O Chromium passou onze critérios de aula por oferta e proposta, cancelamento, destino e edição concorrente. Os seis roteiros de regressão AV06–AV11 passaram. A árvore integrada coincide com a validada. No merge passaram 148 regressões e as onze verificações Chromium, sem erros de página. A integração acionou CI e Business E2E na main. A homologação manual do encontro permanece posterior. [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46533667942) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46533667925)

O registro da AV12 foi integrado em `35725bdb3f2d5445651513eab62b7a762407f835` na PR #78. O head `c31f341f9e9dfdaf6b08226534bee0f950954bf7` passou em CI e em revisão independente. Os dois ciclos do Codex encerraram sem achados. Passaram na main o CI funcional, o Business E2E funcional e o CI documental de fechamento. A árvore integrada coincide com o head aprovado. [PR #78](https://github.com/olimposlabs/matraca/pull/78) · [CI do registro](https://github.com/olimposlabs/matraca/actions/runs/46534242279) · [Revisão final](https://github.com/olimposlabs/matraca/pull/78#issuecomment-7294834019) · [CI funcional](https://github.com/olimposlabs/matraca/actions/runs/46533667942) · [Business E2E funcional](https://github.com/olimposlabs/matraca/actions/runs/46533667925) · [CI documental na main](https://github.com/olimposlabs/matraca/actions/runs/46535089841)

#### AV13 — baseline e fronteiras

Branch `codex/av13-development-program`, base `35725bdb3f2d5445651513eab62b7a762407f835`. Escopo AM10, AM18, AM22 e AM28–AM31. Oferta e proposta congelam duração, encontros, check-ins e regras no mesmo pedido de serviço. O primeiro horário disputa a mesma agenda usada pela aula e é confirmado junto da captura. O programa conserva autoria e revisões do diagnóstico, plano e entrega final. O cliente atualiza o próprio progresso e dá o aceite. As novas práticas e mídias exigem vínculo autorizado por pedido.

Validar os dois caminhos, concorrência de agenda e de revisões, fuso e dias úteis, vencimento, revogação, escopos de dois mentores e expurgo com histórico financeiro mínimo. O fim do vínculo mantém o conteúdo entregue durante a retenção e encerra as ações autorizadas pelo programa. A reversão suspende novos programas e preserva contratos e revisões para consulta. As áreas escolares de mentoria conservam seus escopos e fluxos.

A AV13 habilita o terceiro serviço por oferta e por proposta. A captura simulada confirma o primeiro encontro e cria o programa. Os próximos horários disputam a mesma agenda da aula particular. Diagnóstico e plano têm autoria e versões consultáveis. O cliente registra progresso, pode associar mídia já autorizada a um check-in e aceita a revisão final expressamente. A janela de fechamento preserva os prazos de resposta. O fim das atividades encerra o acesso à mídia, e uma revisão já entregue permanece disponível para aceite no escopo e prazo do pedido.

A PR #79 integrou na main em `07134bda1345086d761d65f6f572bfebd9692ec0`. O head `0bd77dabc65d78cb9a822b64140526ea337a70d5` passou em validate e Business E2E. A revisão independente conferiu os escopos, a ocupação concorrente, o expurgo e as correções do prazo, do rascunho, da validade da evidência e do limite do plano. O Codex encerrou o exame do mesmo head sem achados. [PR #79](https://github.com/olimposlabs/matraca/pull/79) · [CI](https://github.com/olimposlabs/matraca/actions/runs/46539949274) · [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46539949265) · [Resumo do Codex](https://github.com/olimposlabs/matraca/pull/79#issuecomment-7295563050)

Passaram 957 testes em 84 arquivos no checkout normal, lint, tipos, build, proteção web e restauração do PostgreSQL com a migração 034. O roteiro Chromium da AV13 passou nove critérios, e o Business E2E passou os 21 roteiros no Linux. A árvore integrada coincide com a validada. No merge passaram 148 regressões em 13 arquivos e os nove critérios Chromium com zero erros de página. A integração acionou CI e Business E2E na main. A homologação manual permanece posterior. [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46541577493) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46541577505)

O fechamento documental da AV13 foi integrado em `5b2bc12a11c479e6939248be67ceb6ec775031c0`. O head `049f50502ec3a1f4e81000b22504bfae1b25190e` passou em CI, revisão independente e Codex. A árvore integrada coincide com o head validado. Passaram os checks da integração e do registro na main. [PR #80](https://github.com/olimposlabs/matraca/pull/80) · [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46541868595) · [Resumo do Codex](https://github.com/olimposlabs/matraca/pull/80#issuecomment-7295856673) · [CI funcional](https://github.com/olimposlabs/matraca/actions/runs/46541577493) · [Business E2E funcional](https://github.com/olimposlabs/matraca/actions/runs/46541577505) · [CI documental na main](https://github.com/olimposlabs/matraca/actions/runs/46542571954)

#### AV14 — baseline e fronteiras

Branch `codex/av14-marketplace-workspaces`, base `5b2bc12a11c479e6939248be67ceb6ec775031c0`. Escopo AM23, AM28–AM29 e AM31–AM32. Consolidar pedidos por ação e prazo, conversa vinculada ao pedido pago, notificações e preferências, e retomada da prática na página Hoje. A conversa de uma seleção herda somente o contexto da proposta contratada. Referências de materiais usam as autorizações existentes.

As notificações registram apenas dados necessários para chegar ao pedido ou à proposta. O job recupera eventos pendentes e impede entregas duplicadas. O mailbox continua local. Testar reinício, preferências, remarcação, atraso, alternância de papel e retirada de acesso. A revogação da gravação atualiza de imediato a opção de esclarecer uma avaliação entregue. A reversão pode suspender novos lembretes e conserva pedidos, mensagens e histórico.

A leitura de pedidos calcula a próxima ação no lado consultado e aplica os filtros antes da paginação. Hoje abre o pedido que requer ação ou acompanhamento de atraso ou ocorrência. A conversa projeta apenas o histórico da proposta contratada e as mensagens escritas no pedido. As versões entregues da avaliação continuam disponíveis após revogar a gravação. O formulário de esclarecimento segue a disponibilidade da concessão original.

As migrações 035 e 036 acrescentam a central e o worker local, as mensagens, os cursores de leitura e a referência de moderação. O expurgo limpa mensagens, avisos e mailbox, inclusive artefatos da contraparte, com preservação do comprovante. `MATRACA_MARKETPLACE_REMINDERS=0` suspende lembretes opcionais. O [Guia](GUIA_DO_PILOTO.md#acompanhamento-e-notificações) cobre os dois perfis. [Operações](OPERATIONS.md#caixa-local-de-notificações) · [Contrato técnico](technical/MARKETPLACE.md#av14--acompanhamento-conversa-e-notificações)

A revisão independente confirmou a separação de participantes, versões e escopos de moderação. Três correções alinham a fila à resposta de presença ainda autorizada, à vigência da concessão antes de iniciar trabalho e à consulta da devolutiva do cliente. Se o processo cair na última tentativa de notificação, a fila remove os artefatos da tentativa interrompida sob a trava da entrega e preserva o aviso da central. [PR #81](https://github.com/olimposlabs/matraca/pull/81)

O head `9d302c20fcae56599c58a41e926d3b2889c1524f` passou nos 976 testes locais em 87 arquivos, lint, tipos, build, CSP/HMR e restauração com a conexão restrita. A segunda revisão independente passou 28 regressões no mesmo SHA e confirmou os três ajustes. O Codex encerrou sem achados, e os 23 roteiros Chromium passaram no Business E2E da PR. [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46547979879) · [Business E2E da PR](https://github.com/olimposlabs/matraca/actions/runs/46547979924) · [Veredito Codex](https://github.com/olimposlabs/matraca/pull/81#issuecomment-7296810812)

A integração funcional ocorreu em `c6b2a3f7067be5df8dab0662904b7a0142591c3c` com a mesma árvore do head validado. Passaram 118 testes de regressão em 15 arquivos, build, migrações e restauração com runtime restrito. Os dois roteiros Chromium passaram 12 critérios no merge com dados sintéticos. O merge acionou CI e Business E2E na main. Deploy não aplicável. A homologação manual continua posterior. [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46549419239) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46549419443)

O fechamento documental da AV14 integrou em `8a184522c216c81c3243e2217c0621ec29c3e481`. Passaram CI, revisão independente e Codex no head `01fc9c468f599d9d75e56b93badf2a0a4e756127`. Os checks funcionais e documentais passaram na main. [PR #82](https://github.com/olimposlabs/matraca/pull/82) · [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46549661115) · [CI documental na main](https://github.com/olimposlabs/matraca/actions/runs/46550452671)

#### AV15 — baseline e fronteiras

Branch `codex/av15-disputes-and-finance`, base `8a184522c216c81c3243e2217c0621ec29c3e481`. Escopo AM24–AM26 e AM28–AM31. Unificar casos dos três serviços, preservar registro dos encaminhamentos anteriores e aplicar decisões auditadas por revisão. A decisão e os efeitos no pedido e no ledger são atômicos. Operação usa fatos mínimos e respostas autorizadas em cada caso.

O repasse simulado depende de prova durável de aceite ou decisão aplicável, com retenção durante disputa. Estorno parcial distribui comissão proporcionalmente sobre a captura original e o integral devolve o saldo remanescente. Ajustes após liquidação têm lançamentos próprios. A reversão suspende novas liquidações e conserva consulta e compensações. Validar concorrência, reenvio, falha de worker, expurgo e conciliação. A homologação manual permanece posterior.

As migrações 037 e 038 acrescentam o ledger de ajustes, a autorização e fila de repasse e o caso com revisão e auditoria. Fatos dos três serviços convergem para a fila operacional. Manifestações exigem escopo e a decisão encerra o atendimento, revalida o saldo e preserva ocorrências passadas. A retenção remove os textos do caso e preserva os comprovantes e a prova do aceite. [Contrato técnico](technical/MARKETPLACE.md#av15--casos-de-serviço-e-financeiro) · [Política simulada](CREDITOS_E_COBRANCA.md#estorno-e-repasse-na-simulação) · [Operações](OPERATIONS.md#casos-de-serviço-e-repasse-local)

O roteiro Chromium da AV15 usa cliente, mentor e operador sintéticos. Confere caso em 360 px e isolamento de conta, resposta protegida, revisão obsoleta com rascunho preservado, estorno após repasse e encaminhamentos de aula e programa. O ensaio de banco usa conexão restrita antes e depois de restaurar o schema e verifica estorno parcial e autorização persistida.

A revisão independente da primeira versão identificou que um caso aberto podia interferir no estorno integral garantido e que a retirada do conteúdo podia ocultar uma suspensão anterior ao aceite. O fluxo usa a mesma regra contratual no pedido e no caso, e o repasse reconsulta a suspensão mesmo após a retirada do documento. A fila de operação permite reencaminhar falhas com auditoria. Ao voltar à aba, os dados do caso são revalidados e o formulário mantém o rascunho. Após expurgo, a decisão usa o fundamento estruturado e o comprovante. [PR #83](https://github.com/olimposlabs/matraca/pull/83)

A segunda leitura identificou a janela entre suspensão e conciliação e o reenvio de resposta após perda de conexão. A prova do estorno integral é reconsultada antes da decisão e preservada antes da remoção da agenda. Se a resposta da API se perde, uma tentativa com o mesmo texto reutiliza a revisão e a chave originais.

O head `9631cfeadb45c861ead55ec142cc45238dfc5c4b` passou 998 testes em 89 arquivos, lint, tipos, build, CSP, HMR e o roteiro Chromium com sete critérios. A atualização de um banco sintético na migração 036 para a 038 preservou quatro capturas, recuperou uma autorização por aceite e converteu os encaminhamentos dos três serviços. As restrições diferidas passaram no mesmo ensaio. Os 24 roteiros Linux da PR também passaram. [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46557506378) · [Business E2E da PR](https://github.com/olimposlabs/matraca/actions/runs/46557506280)

A revisão independente no head final confirmou as correções e passou 37 testes de backend em quatro suítes. A leitura de interface confirmou o reenvio com a tentativa original. A solicitação ao Codex ocorreu às 22h58min27s GMT−3 e ainda estava em andamento após cinco minutos. O parecer independente foi usado no gate. O Codex encerrou sem achados às 23h07min56s GMT−3 no mesmo head. [Solicitação](https://github.com/olimposlabs/matraca/pull/83#issuecomment-7298095425) · [Veredito Codex](https://github.com/olimposlabs/matraca/pull/83#issuecomment-7298274695)

A integração em `20a3803f09a17a9cf14004bc240bfc980cf7b649` preservou a árvore `df2fda808957a8ea00d38aed8cae731c148911f7`. Passaram 121 testes de regressão em 15 arquivos e 33 verificações em quatro roteiros Chromium dos serviços, das notificações e do financeiro. Build, migrações e restauração com o papel restrito passaram. O merge acionou CI e Business E2E na main. A homologação manual pertence à próxima rodada de validação do fundador. Deploy não aplicável. [PR #83](https://github.com/olimposlabs/matraca/pull/83) · [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46558959517) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46558959313)

O fechamento da AV15 integrou em `1c67ff4731bb852c82bfba52561e48bd1d282494`. Os dois checks funcionais terminaram verdes antes do merge documental. A CI e as duas revisões documentais passaram no head `25fdacdcc1927a71bcf912001ddcf706256f810c`. A CI documental da main aprovou a árvore integrada. [PR #84](https://github.com/olimposlabs/matraca/pull/84) · [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46559271028) · [CI documental na main](https://github.com/olimposlabs/matraca/actions/runs/46560523914)

#### AV16 — baseline e fronteiras

Branch `codex/av16-reputation-curation-metrics`, base `1c67ff4731bb852c82bfba52561e48bd1d282494`. Escopo AM12–AM13, AM27, AM29 e AM33. A avaliação vincula o cliente à captura e ao aceite explícito de uma contratação. Edição, resposta e moderação conservam revisão e autoria. A consulta pública inclui somente avaliações visíveis e conteúdo vigente.

A curadoria aplica decisões registradas ao perfil, à oferta ou à demanda. A operação preserva os termos e o histórico dos pedidos firmados. Novas contratações revalidam a disponibilidade da origem. A prática continua acessível pelo espaço do cliente, com sugestões contextualizadas e preferência salva.

O funil mede eventos do Matraca por período, separa a origem dos dados e o provedor de avaliação e apresenta o ledger simulado em centavos. Validar concorrência, reenvio, expurgo, estados vazios, isolamento do parceiro e totais calculados de forma independente. O rollback oculta os recursos novos por configuração e conserva avaliações, trilhas e pedidos. Os testes e o material de demonstração usam dados sintéticos.

As migrações 039–041 acrescentam reputação, curadoria e eventos do funil. O pedido exibe avaliação após aceite e um próximo passo de prática conforme a preferência do cliente. O backoffice permite revisar o conteúdo denunciado e a versão pública sujeita à curadoria. O painel de métricas distingue origem dos dados, provedor e operações financeiras simuladas. Os metadados usam conteúdo geral e o piloto local declara `noindex`. [Guia](GUIA_DO_PILOTO.md#avaliações-públicas-e-continuidade-da-prática) · [Operações](OPERATIONS.md#curadoria-reputação-e-métricas-avulsas) · [Contrato de métricas](technical/OPERATIONS_CONSOLE.md#funil-da-jornada-avulsa)

A revisão independente identificou que o histórico da curadoria precisava exigir o papel proprietário na manutenção. A guarda no banco preserva a ocultação e a invalidação dos checkouts perante o papel restrito. As telas reconsultam curadoria e reputação ao voltar à aba. Após uma decisão concorrente, o formulário preserva a justificativa e exige a escolha explícita da nova ação. [PR #85](https://github.com/olimposlabs/matraca/pull/85)

No head `deb5f1bc7ae2de6c425b2c4f4fa14483fcbcbfa2`, passaram 1010 testes em 92 arquivos, lint, tipos, build, CSP, HMR e oito critérios Chromium. A atualização sintética de 038 para 041 preservou o pedido, o aceite e a preparação. A versão nova aceitou a avaliação daquele pedido e a coleta iniciou com o funil vazio. O ensaio verificou restauração e a proteção da curadoria com a conexão restrita. Os 25 roteiros Linux passaram na PR. [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46564493747) · [Business E2E da PR](https://github.com/olimposlabs/matraca/actions/runs/46564493721)

A segunda revisão independente confirmou os ajustes no head exato, com 12 testes dirigidos de PostgreSQL e a validação do roteiro de interface. O Codex encerrou sem achados antes do limite de cinco minutos. [Solicitação](https://github.com/olimposlabs/matraca/pull/85#issuecomment-7299104864) · [Veredito Codex](https://github.com/olimposlabs/matraca/pull/85#issuecomment-7299142398)

A integração em `4c7900776f865b94ec03bc25dc26d18248599dd9` preservou a árvore `c3c006b37da869958e865a840dd39822b7e22735`. Passaram 169 testes em 15 arquivos e 39 verificações em três roteiros Chromium de avaliação humana, financeiro e qualidade. Build, migrações, restauração e papéis restritos passaram. A integração acionou CI e Business E2E na main. Deploy não aplicável. A homologação manual permanece posterior. [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46566071858) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46566071872)

O fechamento da AV16 integrou em `d739006b44ab67a75ecbe65e991bf0254593f3a8`. A CI da PR e as duas revisões aprovaram o head `7a11459b4a705fbe85789cb13ae488e0c7357f21`. A CI funcional, o Business E2E funcional e a CI documental terminaram verdes na main. [PR #86](https://github.com/olimposlabs/matraca/pull/86) · [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46566290800) · [CI documental na main](https://github.com/olimposlabs/matraca/actions/runs/46567327730)

#### AV17 — baseline e fronteiras

Branch `codex/av17-integrated-acceptance`, base `d739006b44ab67a75ecbe65e991bf0254593f3a8`. A fase final consolida AM01–AM34 e repete as regressões J01–J20 e S01–S08 aplicáveis. AM35 é a homologação manual posterior, com roteiro entregue nesta fase.

O sandbox acrescenta personas sintéticas de cliente e mentor, conta dupla, parceiro e os três serviços pelos caminhos de oferta e proposta. O seed é repetível, mantém o histórico assentado e usa o provedor simulado. O cadastro público nativo explicita o requisito de maioridade aprovado no plano. Convites e contas de parceiro preservam seus contratos.

Validar instalação limpa, atualização a partir das migrações anteriores, restauração, reinício, escopo do runtime, retenção, navegação, acessibilidade automatizável e estados adversos. Usar ambiente descartável, sem recursos de produção. A reversão conserva pedidos e identidades e mantém a proteção de senha e de privacidade. As verificações em dispositivos físicos e com participantes pertencem à homologação manual.

#### AV17 — integração e aceite técnico

O sandbox usa `--marketplace` para acrescentar três personas do Matraca avulso e seis pedidos simulados, com cada serviço presente por oferta e por proposta. Dois horários de aula e dois primeiros encontros de mentoria começam confirmados. O primeiro acesso das contas sintéticas usa recuperação na caixa local. Rodar o seed sobre o exemplo legado preservou credenciais, curso, mídia, carteira, compras e fatura. A retomada de um pedido já ativado após remover seu recibo do marcador conservou os IDs, capturas e reservas. Os eventos do seed têm origem sintética, e um sandbox que recebeu os exemplos usa avaliação simulada nas retomadas.

O cadastro público de cliente e mentor passou a exigir autodeclaração de 18 anos ou mais e aceite dos termos do piloto antes do código. A validação acontece no envio e dispensa armazenamento adicional. O código emitido anteriormente continua verificável. A conta dupla, a ativação escolar e a recuperação seguem o contrato de identidade existente. O ensaio integrado encontrou e corrigiu a recusa de WebM com parâmetros de codec. O Chromium agora envia WAV e WebM pelo estúdio, compra uma proposta que exige vídeo, compartilha o arquivo e comprova a reprodução pelo mentor autorizado.

O registro npm passou a assinalar `glob@14.0.4` durante a fase. O refresh alterou somente versão, URL e integridade do pacote transitivo de `@fastify/static@10.1.10`, dentro de `^14.0.0`. O lockfile passou a resolver `14.0.7`. A instalação limpa e o gate de segurança confirmaram zero alertas npm e zero alertas de Gitleaks. SHA-256 de `package-lock.json` antes `be25cb77c95bdf1bc915759a9821c486334914822bdcfd42999ee7333a660be9` e depois `8e378c7e3119b691cb1ea525409a1a1c1d22f5e65d361e223af52772088f971b`. [Alerta GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)

Sobre o head `23d2e6cbd5bc5b23694f786114e9200e4da37e45`, passaram instalação limpa com Node 24.22.3, segurança da cadeia, lint, tipos, build, CSP/HMR, mídia FFmpeg 8.1.3, **1012 testes em 92 arquivos** e **25 roteiros Chromium**. O ensaio de banco reaplicou a cadeia de migrações até 041 e conferiu o runtime restrito, a restauração, a rotação e a imutabilidade dos lançamentos. A AV17 usa o esquema 041 já integrado. As provas de upgrade 036→038 na AV15 e 038→041 na AV16 preservaram recibos, casos e o histórico. A [matriz de aceite](technical/AVULSO_MARKETPLACE_ACCEPTANCE.md#execução-integrada-av17) vincula AM01–AM34, J01–J20 e S01–S08 aos roteiros executados.

O backup de um sandbox com dados sintéticos comparou os registros de 154 relações por hash e três objetos byte a byte num banco novo. Foram preservados seis pedidos pagos, seis capturas, quatro reservas, 26 registros da fila de notificações, 12 matrículas e duas credenciais estabelecidas por recuperação. Na cópia foi possível entrar nos dois portais, listar os três pedidos próprios da conta dupla e ler uma faixa do áudio privado. A mesma confirmação negou marketplace ao parceiro. O runtime ficou impedido de ler o registro de migrações, criar esquema e alterar a captura. O ensaio usou banco e objetos descartáveis e registrou `.data/av17-restore-results.json`.

Os checks `validate` e `business-e2e` da PR #87 passaram sobre o head `23d2e6cbd5bc5b23694f786114e9200e4da37e45`. O Codex e a revisão independente aprovaram esse SHA. A revisão do head funcional anterior `f262655fb7cc35e800f0f95384fea75d39599a38` também passou. O último ajuste reconciliou o roteiro legado com o checkout simulado e identificou a cobertura de J06 por Chromium e HTTP. [PR #87](https://github.com/olimposlabs/matraca/pull/87) · [CI da PR](https://github.com/olimposlabs/matraca/actions/runs/46571084942) · [Business E2E da PR](https://github.com/olimposlabs/matraca/actions/runs/46571085092) · [Revisão Codex](https://github.com/olimposlabs/matraca/pull/87#issuecomment-7299966950)

A integração em `1be4c9f3685b9a860b6e33094ef6ef625c12eabd` preservou a árvore `1dc24b59fe6c375f26de6579b86a1f5398ebc653`. Depois da integração, passaram 67 regressões em seis arquivos, build, teste de banco e três roteiros Chromium de sandbox, senha e avaliação humana. O checkout de entrega usa o sandbox local `avulso` na porta `5179`. O smoke confirmou HTTP 200 nas três origens, três ofertas públicas e seis pedidos sintéticos. Avaliações automáticas, pagamentos, repasses e caixa de e-mail são simulados. Deploy não se aplica ao escopo da fase. Os checks após a integração ficam vinculados ao merge funcional. [CI da main](https://github.com/olimposlabs/matraca/actions/runs/46572509794) · [Business E2E da main](https://github.com/olimposlabs/matraca/actions/runs/46572509801)

AM35 permanece pendente pelo [roteiro de homologação](HOMOLOGACAO_AVULSO.md), que cobre os cinco perfis, os três serviços, dispositivos físicos, teclado, leitores de tela e avaliação pedagógica. A evidência de fechamento documental e dos checks da sua integração fica na respectiva PR de fechamento.

### Planejamento da jornada avulsa e marketplace · 30/11/2026

O fundador solicitou priorizar a jornada direta, criar marketplace de ofertas e pedidos de mentoria e oferecer aula particular, avaliação humana de vídeo/áudio e mentoria com plano de desenvolvimento. Solicitou cadastros de cliente e mentor, login com senha e link somente para recuperação. O [plano proposto AV01–AV17](PLANO_AVULSO_MARKETPLACE.md) e a [matriz AM01–AM35](technical/AVULSO_MARKETPLACE_ACCEPTANCE.md) detalham a implementação a partir da main `a15fc0161be047afdf9e1f947b6d78bfb76f9100`.

Esta alteração prepara o plano, sem iniciar uma fase AV ou modificar a aplicação. As escolhas adicionais estão identificadas como propostas. A orientação para a execução é aguardar no máximo cinco minutos por resposta útil do Codex Review e usar revisão independente quando ele não responder, mantendo CI e tratamento de achados obrigatórios. Toda homologação manual ficará para uma rodada posterior; os testes técnicos continuam por fase. AWS e deploy permanecem fora do escopo local.

O checkout em Documents estava em `3e41ad9` e apresentou leituras bloqueadas por arquivos descarregados pelo iCloud. Um clone independente da main foi usado para preservar o ambiente original e incorporar à análise a OpenAI real opcional e os controles S01–S08 já integrados. A consulta da franquia não confirmou o reset às 17h informado na solicitação; o planejamento prioriza entregas revisáveis e não depende desse horário.

### Baseline do piloto original

- Repositório remoto olimposlabs/matraca, inicialmente vazio.
- Branch de integração main.
- Baseline documental 0b18304, publicada na main.
- Plano aprovado em PLANO_DE_EXECUCAO_PILOTO.md.
- Stack ajustada à orientação de AWS futura. API Node/Fastify, PostgreSQL Docker, filesystem privado e jobs duráveis locais substituem a proposta Cloudflare.
- Avaliação livre e toggle de cursos por organização foram explicitados a partir dos requisitos já solicitados.

## Estado das fases

| Fase | Estado | Evidência |
| --- | --- | --- |
| 01 | Integrada com revisão independente e CI verde | PR #1, head 6dfb11e, merge 0336335 |
| 02 | Integrada com revisão independente e CI verde | PR #2, head 5fa7718, merge ffa1445 |
| 03 | Integrada com revisão independente e CI verde | PR #3, head 3f36442, merge de3cb8f |
| 04 | Integrada com revisão independente e CI verde | PR #4, head 7f52e78, merge b697603 |
| 05 | Integrada com revisão independente e CI verde | PR #5, head 8e45b2b, merge 2ef0f0e |
| 06 | Integrada com revisão independente e CI verde | PR #6, head c579a54, merge 89c8867 |
| 07 | Integrada com revisão independente e CI verde | PR #7, head 0aeae0a, merge 2c39dd5 |
| 08 | Integrada com revisão independente e CI verde | PR #8, head 7f4c6c1, merge 0b23ff5 |
| 09 | Integrada com revisão independente e CI verde | PR #9, head c564c8f, merge 38ca8b6 |
| 10 | Integrada com revisão independente e CI verde | PR #10, head 1c29c74, merge 2371826 |
| 11 | Integrada com revisão independente e CI verde | PR #11, head 36c5c7f, merge 291a558 |
| 12 | Integrada com revisão independente e CI verde | PR #12, head b6d6cbf, merge c45a339 |
| 13 | Integrada com revisão independente e CI verde | PR #13, head 0415246, merge af01836 |
| 14 | Integrada com revisão independente e CI verde | PR #14, head 8ad7966, merge 0f9081f; fechamento documental na PR #15, merge 5e4b8b4 |

Em 11 de novembro de 2026, o fundador autorizou o mecanismo de revisão independente com CI verde após a ausência de resposta do Codex Review no GitHub. As fases 01–04 foram integradas por PR na ordem, com o commit revisado fixado no merge e a mesma árvore validada pela CI. O ambiente local permaneceu em execução. AWS e deploy continuam para uma etapa futura.

## Homologação final do fundador

Em 16 de novembro de 2026, o fundador reafirmou que suas validações e testes manuais devem ocorrer em um único E2E final, depois de todo o escopo implementado, sem aprovações manuais intermediárias. O desenvolvimento das 14 fases do piloto local está concluído. O quadro acima foi reconciliado com os registros de conclusão de cada fase, substituindo os estados intermediários obsoletos das fases 10–14.

A homologação manual do fundador permanece **pendente de execução no E2E final**. A orientação permite prosseguir sem aguardar essa homologação e preserva os resultados técnicos já registrados. Testes ainda não executados não recebem resultado de aprovação. O roteiro consolidado é a matriz J01–J20, com captura em dispositivos físicos na rodada manual. AWS, deploy e integrações externas reais continuam na etapa futura já definida. [Matriz de aceite](technical/PILOT_ACCEPTANCE.md)

## Fase 01

Escopo compreende ambiente, fundação web/API, banco persistente, armazenamento, prova de mídia, scripts e CI sem deploy. Não há comportamento de aplicação anterior a preservar. Documentos de produto existentes permanecem fontes de requisitos.

Riscos incluem formatos de mídia, recuperação de banco, host routing e divergência entre execução local e futura AWS. Rollback consiste em reverter o commit da fase e manter o volume PostgreSQL e diretório .data para inspeção. Não apagar dados para encobrir falhas de migração.

Testes, build, revisão independente e checks foram concluídos antes do merge de 11 de novembro. Deploy é não aplicável por instrução explícita. Não existe workflow de deploy.

### Evidências locais da fase 01

- Node 24.22.2, PostgreSQL 17, migração e seed executados.
- 30 testes aprovados, incluindo 15 provas de mídia e 13 casos de API/configuração, além de armazenamento privado.
- Typecheck, lint, build e audit de dependências aprovados. Audit reportou zero vulnerabilidades.
- Reinício real do container PostgreSQL preservou o seed. A API recuperou conexão e retornou saúde positiva depois do reinício.
- Host matraca.localhost:5173 resolve a interface e encaminha a API. Desktop e mobile inspecionados de 320 a 1440 pixels, sem overflow ou erro JavaScript.
- Prova de MediaRecorder real do Chromium usa vídeo sintético de canvas. MP4, WebM sem duração declarada, áudio, timestamps deslocados, truncamento e cinco minutos foram verificados.
- Docker Desktop teve helper de credenciais bloqueado. O bootstrap agora obtém a imagem pública com configuração temporária isolada e usa compose sem pull implícito, preservando credenciais do usuário.
- Revisão interna concluída sem achado bloqueante pendente no escopo. A integração do GitHub não retornou revisão. A revisão independente foi usada após a autorização.

## Fase 02

Baseline funcional 6dfb11e. Trabalho preparado em paralelo, conforme autorização explícita, enquanto o gate remoto da fase 01 aguarda revisão. O gate de saída da fase 02 não será declarado concluído antes da integração das dependências.

Escopo compreende identidades por organização, domínios cadastrados, login por token, cookies host-only, revogação, caixa de e-mail local privada e guardas de autorização. Critérios incluem mesma pessoa em várias organizações, uso único de token sob concorrência, expiração, suspensão e proteção contra elevação de papel. Rollback preserva tabelas e dados, reverte handlers e restringe acesso até nova validação.

A PR #1 teve CI validate aprovada no head 6dfb11e. Revisão foi solicitada por comentário @codex. O conector GitHub respondeu403 para criação da PR, e o GitHub CLI autenticado concluiu a abertura. Nenhuma proteção de branch foi alterada. Deploy continua ausente.

### Evidências locais da fase 02

- Migração 002 e seed aplicados. Existem seis alunos diretos, seis alunos do parceiro, três professores, gestor escolar, administrador da organização e operador em contexto separado.
- Tokens e sessões ficam como hashes no banco. E-mails simulados são arquivos privados, acessíveis pelo CLI local e negados pelo servidor Vite.
- Suíte integrada chegou a 59 testes aprovados. Os casos de identidade usam schema exclusivo de teste e mailbox temporária, sem limpar dados da demonstração.
- A revisão identificou exposição potencial da mailbox pelo servidor de desenvolvimento. Vite foi restrito aos diretórios públicos necessários, com teste HTTP de caminho relativo, /@fs e importação raw.
- O teste de Vite passou a usar cache próprio para não invalidar dependências do servidor de demonstração em execução.
- Revisão independente sem achado bloqueante adicional.

- E2E real confirmou cadastro direto, login Matraca/parceiro com o mesmo e-mail em contexto único de navegador, logout independente, rejeição de replay e acesso por papel a gestão e backoffice. Tokens não foram publicados em saídas.
- Build, lint, tipos e os 59 testes passaram após a integração. Screenshots de aluno, parceiro mobile e backoffice foram inspecionados.
- O mecanismo substituto foi autorizado e a PR #2 integrada após a PR #1.

## Fase 03

Baseline 5fa7718, fase 02 com PR #2 temporariamente empilhada sobre a fase 01. Ambas têm CI validate verde. Revisões independentes foram registradas nas PRs, com distinção explícita da integração GitHub Codex ainda sem retorno. A configuração de revisão automática do repositório foi verificada na interface e já estava ativa; nenhuma configuração foi alterada.

Escopo compreende provisionamento de parceiro, domínio local, administrador, gestão central, preferências, marca versionada, preview, restauração e logos normalizados. Rollback preserva histórico e objetos, reverte a versão do código e permite restaurar a marca pela revisão anterior. Deploy permanece não aplicável.

A suíte integrada tem 91 testes aprovados, incluindo 31 de organizações/branding e servidor do build. Lint, tipos e build passaram. O servidor compilado foi iniciado em porta local separada e entregou SPA e bundle com HTTP200. Instalação limpa usa defaults completos de branding no seed. A API valida contraste, rejeita referências de logo de outro tenant e impede a suspensão do próprio backoffice.

A inspeção do fluxo completo foi concluída antes da integração.

- E2E final da fase 03 aprovado. Criação de parceiro e login do novo administrador, preview sem publicação antecipada, upload staged, publicação, portal com marca, preferências, restauração e conflito409 foram exercitados pela interface.
- Não houve erro JavaScript nem overflow entre320 e1440px. A organização temporária e seus registros/arquivos foram removidos por IDs exatos. Personas e branding do seed permaneceram inalterados.
- Preparação da fase 04 iniciada em checkout separado a partir de3ba089e, conforme autorização de paralelismo. A fase 03 foi integrada após a fase 02.

## Fase 04

Baseline final3f36442. Escopo: gestão escolar, pessoas, aprovações, certificações, turmas, vínculos, grupos hierárquicos e transferências dentro da organização. O ID do aluno e os registros encerrados são preservados. As permissões seguem o vínculo atual; possuir histórico não garante acesso ao aluno após transferência.

A migração004 foi aplicada ao banco de demonstração. Seed aditivo cria uma escola, três professores aprovados, seis alunos, uma turma ativa e uma encerrada e quatro níveis de grupos. Reexecutar o seed não restaura vínculos encerrados nem sobrescreve edições.

Os20 testes específicos verificam isolamento, matrículas concorrentes, grupos sem ciclos, transferência e revogação. A revisão identificou uma janela de autorização durante espera pelo lock; a identidade passou a ser relida na mesma transação após adquirir o lock, com três regressões determinísticas de suspensão, papel e logout. Consulte [revisão independente](technical/PHASE04_REVIEW.md).

Validação integrada final:111 testes aprovados, tipos, lint, build e diff check passaram. O build da interface foi servido pelo backend local na porta3004 para a inspeção de navegador.

E2E real aprovado com cadastro de escola, aluno e turma, login do convidado, matrícula, vínculo docente, atribuição à turma, transferência e histórico. O professor recebeu200 antes e403 depois da transferência; o gestor da escola de destino recebeu200. Interface sem overflow de320 a1440px e sem erros de página. Fixtures sintéticas temporárias foram removidas por IDs exatos; seed permanece disponível.

Rollback reverte o código da fase e mantém as tabelas/históricos para inspeção. Não há deploy. A revisão independente, a CI e o merge da PR #4 foram confirmados em 11 de novembro.


## Fase 05

A carteira usa saldo, reservas e lançamentos imutáveis com origens FIFO. Cada aluno recebe um crédito inicial por organização. Concessões, pacotes, ajustes, estornos e limites escolares têm autorização por papel, idempotência e trilha de auditoria. Transferir um aluno preserva o saldo e o orçamento histórico da escola que concedeu.

A migração 005 foi aplicada no banco local. A revisão independente verificou 40 casos específicos, incluindo uma regressão de concorrência entre login e concessão da primeira carteira. O titular é bloqueado antes da carteira, evitando a espera circular. Consulte [a revisão](technical/PHASE05_REVIEW.md) e [os contratos](technical/CREDITS.md).

Passaram 151 testes integrados, typecheck, lint, build e diff check. Sete jornadas reais no navegador cobriram extrato, perda da resposta depois do commit, retomada sem duplicação, ajuste, pacote, limite escolar, estorno e backoffice. Desktop e celular foram inspecionados. Os saldos e a política foram restaurados por operações auditáveis. Os lançamentos sintéticos permanecem no extrato local.

Rollback preserva tabelas, saldos, reservas e lançamentos. Reverter a aplicação não exige remover a migração. O motor de avaliação e o faturamento serão integrados nas fases seguintes.

A PR #5 foi integrada à main em 11 de novembro de 2026 no merge 2ef0f0e, após revisão independente e CI verde no head 8e45b2b.


## Fase 06

O currículo integral foi importado com 12 módulos, 36 aulas e 12 revisões. Administradores podem criar e copiar cursos, editar rubricas, incluir anexos privados, publicar versões e atribuir. O backoffice opera em organização selecionada. A escola atribui versões publicadas às suas turmas e alunos. Publicações não alteram matrículas existentes, e novos alunos de uma turma recebem a versão mais recente atribuída.

A revisão independente encontrou e tratou republicação de curso arquivado, revogação após cancelamento de matrícula, integridade de imagens e versão atribuída a novos alunos. A migração 006 e o seed foram aplicados à demonstração. Treze jornadas de navegador em schema isolado verificaram editor, conteúdo, cópia, anexos, versões, atribuição, modo escolar e desativação de cursos. Consulte [os contratos](technical/COURSES.md) e [a revisão](technical/PHASE06_BACKEND_REVIEW.md).

Rollback preserva versões publicadas, matrículas e arquivos privados. Nenhum deploy foi executado.


## Fase 07

O estúdio captura áudio e vídeo no navegador ou recebe arquivo, com limite por atividade, prévia, descarte e cancelamento durante a transmissão. O servidor verifica os pacotes da mídia, registra duração e mantém o objeto privado. O player entrega ranges somente ao aluno e aos perfis com escopo pedagógico atual. Gravações livres continuam quando cursos estão desativados. Upload não debita créditos.

A revisão independente verificou 27 casos de mídia e autorização. Foram corrigidas a auditoria do upload e a restrição de diagnóstico por organização. Validação integrada registrou 198 testes, tipos, lint, build e Playwright com MediaRecorder real usando dispositivos sintéticos. Consulte [a revisão](technical/PHASE07_REVIEW.md) e [a validação de interface](technical/PHASE07_UI_VALIDATION.md).

Rollback preserva objetos e registros de gravação. Sem deploy.


## Fase 08

Avaliações de gravações reais usam provedor simulado. A mesma transação registra pedido, job, outbox e reserva. O worker tem lease e recuperação, limita tentativas e valida rubrica e evidências. Resultado e débito são atômicos. Cancelamento e falha definitiva liberam o saldo. O contexto retém objetivo, enunciado, cenário, perfil e resultados recentes do próprio aluno.

A revisão independente verificou transações, escopo, revogações durante espera, recuperação de lease e contexto. Passaram 215 testes integrados, tipos, lint, build e E2E com áudio real, relatório, player, saldo, cancelamento, falha definitiva e retry transitório. A migração 008 mantém os vínculos de mídia, resultado e consumo por organização e aluno. Consulte [os contratos](technical/EVALUATIONS.md) e [a revisão](technical/PHASE08_BACKEND_REVIEW.md).

Rollback preserva gravações, jobs, resultados e lançamentos. Suspenda o worker antes de reverter o código. Sem deploy.


## Fase 09

O portal do aluno abre a jornada com perfil, escolha de entrada, diagnóstico e cursos atribuídos. Sugestões adaptativas respeitam pré-requisitos e sequência obrigatória. O checklist salvo concede créditos de estudo uma vez. Avaliação válida conclui a atividade junto ao débito. A evolução separa rubricas, modalidades sem evidência e novas tentativas.

A revisão verificou locks e atomicidade. Um curso publicado agora só aceita pré-requisitos anteriores; versões antigas mantêm os requisitos em ordem topológica. Ativar sequência obrigatória após estudo adaptativo passa a bloquear a avaliação ainda incompleta até concluir as unidades anteriores. A migração 009 vincula progresso à versão e registra grupos por evento.

Passaram 217 testes integrados, tipos, lint, build e nove fluxos Playwright em schema isolado, com perfil, diagnóstico, áudio real, checklist, grants, revisão, nova tentativa, conclusão e comparação por rubrica. Consulte [a jornada](technical/JOURNEY.md). Rollback preserva histórico, progresso e lançamentos. Sem deploy.


## Fase 10

Professores aprovados e atribuídos registram mentorias e revisões humanas, com autoria e trechos da gravação. Alunos respondem e atualizam o plano. Gestores consultam e administram o plano no escopo atual. O relatório original da IA permanece separado e revisões humanas não debitam créditos.

Passaram 238 testes integrados, tipos, lint, build e quatro fluxos Playwright. A validação revelou uma lista obsoleta na troca de aba, corrigida e revalidada. A revisão independente confirmou vínculos atuais, revalidação, integridade dos registros e histórico de plano. Consulte [mentorias](technical/MENTORING.md). Rollback preserva histórico. Sem deploy.

A PR #10 foi integrada à main no merge 2371826, após revisão independente no head 1c29c74 e CI verde.

## Fase 11

A jornada registra pontos e medalhas de forma idempotente. Rankings anuais e campanhas isolam cada organização. Grupos usam os vínculos do momento do evento, inclusive depois da transferência. O fechamento da campanha salva a classificação e concede os créditos em uma transação.

Passaram 241 testes, tipos, lint, build e o roteiro de navegador `scripts/check-gamification-ui.ts` em desktop e celular. A suíte verifica fronteira anual no fuso de São Paulo, desempate, transferências, concessão de 3, 2 e 1 créditos e repetição de fechamento. Rollback preserva o histórico de pontos e prêmios. Sem deploy.

A revisão independente reproduziu uma medalha perdida quando duas transações consultavam pontos antes do commit. O cálculo passou a serializar eventos por aluno. A regressão e o Playwright passaram após a correção. A PR #11 foi integrada no merge 291a558, após CI verde no head 36c5c7f. [Revisão de gamificação](technical/PHASE11_BACKEND_REVIEW.md)

## Fase 12

O catálogo direto oferece cursos e pacotes. Pedidos guardam preço e versão, e a confirmação simulada entrega os benefícios uma vez. A loja aplica preços por volume ou progressivos. Contratos versionados guardam licenças, termos e faixas. Faturas registram consumo da competência, licenças do mês seguinte, elegibilidade histórica e ajustes.

Os roteiros Playwright usam API, PostgreSQL e armazenamento reais em schemas isolados. Verificaram catálogo, preço, matrícula, replay de pagamento e escopo. O fechamento de novembro do cenário sintético resultou em R$ 1.440, com três escolas e 50 alunos únicos. A publicação posterior preservou relatório, matrícula e fatura. A liquidação foi repetida após perda de resposta sem duplicação. [Contratos](technical/COMMERCE.md) · [Validação do comércio](technical/PHASE12_COMMERCE_UI_VALIDATION.md)

Rollback preserva os pedidos, benefícios, versões e faturas. Pagamentos são simulados. Sem deploy.

A PR #12 foi integrada no merge c45a339, após revisão independente e CI verde no head b6d6cbf. A suíte integrada executou 320 testes. Dois testes foram ajustados para injetar seu relógio financeiro pelo ponto de entrada do app.

## Fase 13

O backoffice tem métricas por organização, escola, aluno e período, auditoria, jobs e reservas. Valores simulados ficam separados dos minutos verificados e dos lançamentos de créditos. Políticas por organização controlam limites e cenários. O fechamento de fatura via interface e comando local usa a mesma função.

O navegador verificou filtros, limites, retomada de job e liberação de reserva órfã. Testes integrados verificaram cenário de pagamento e relógio financeiro por organização, preservação de histórico, permissões e limites. [Operação e recuperação](technical/OPERATIONS_CONSOLE.md)

Rollback preserva auditoria, jobs e lançamentos. Sem deploy.

A PR #13 foi integrada no merge af01836, após revisão independente e CI verde no head 0415246. A migração 013 foi aplicada ao ambiente principal local.

## Fase 14

A entrega reúne portal direto, white label e backoffice. O seed aditivo oferece seis alunos diretos e seis no parceiro, uma escola, três professores e o mesmo e-mail em dois domínios. O seed de exemplos inclui compra, gravação com avaliação, progresso, mentoria e contrato. Um sandbox pode incluir uma fatura fechada com relógio simulado. O seed foi limitado às identidades de demonstração e preserva professores novos no estado pendente.

As jornadas estão documentadas com suas verificações de UI, API e processo. Foram registrados os fluxos de cadastro e compra, curso completo com 48 unidades, revisão de 300 segundos, isolamento de domínios, fila recuperada após interrupção, histórico financeiro e persistência após reinício. O sandbox exige confirmação do nome para reset e recusa reset com processo ativo. [Matriz de aceite](technical/PILOT_ACCEPTANCE.md)

Os portais carregam as páginas por rota. A versão do currículo importada em ambientes novos exige áudio para critérios vocais. Versões publicadas e relatórios existentes preservam suas rubricas históricas. O piloto usa IA, e-mail e pagamento simulados. AWS, DNS público, deploy e validação em câmeras físicas pertencem às etapas posteriores.

Rollback preserva o banco, o armazenamento e as versões publicadas. Para reiniciar, use o mesmo nome, checkout e porta do sandbox. Para apagar um sandbox, use o comando com confirmação do nome. [Guia do piloto](GUIA_DO_PILOTO.md)

A PR #14 foi integrada à main no merge `0f9081f3b36167ad52d7d2bdf3ef92e9db6cbad2`, após o check `validate` verde no head `8ad79660152d13a15bab55eb999e0101ae8854f1`. O pedido de revisão Codex no GitHub ficou sem resposta até o merge. A revisão independente autorizada pelo fundador foi registrada na PR e verificou as correções de escopo da fila de exemplos e de isolamento de domínios locais. [PR #14](https://github.com/olimposlabs/matraca/pull/14)

A suíte integrada passou com 326 testes em 21 arquivos. Passaram TypeScript, ESLint, build, auditoria de dependências e dez roteiros Chromium no Node 24.22.2. A instalação limpa em Node 24.22.2 concluiu com o lockfile. Os roteiros cobriram as 20 jornadas com ações de interface, requisições autenticadas e verificações de persistência conforme a matriz. [Matriz de aceite](technical/PILOT_ACCEPTANCE.md)

A interface principal e os três domínios do sandbox responderam ao smoke local. A reaplicação dos exemplos conservou os identificadores dos pedidos, da avaliação, da mentoria e da fatura. O comando de fechamento local retornou a fatura de demonstração existente sem duplicá-la. O ambiente principal permanece aberto na porta 5173. O sandbox de exemplos está na porta 5174. O workflow do repositório executa CI e o merge funcional não disparou deploy.

## Integração OpenAI posterior ao SPI · 24/11/2026

O fundador autorizou conectar a OpenAI real, usando a chave já salva no Chaves do macOS. O plano original e seus gates permanecem históricos; não foi aberta uma nova fase SPI. O trabalho foi feito na branch `codex/openai-live-evaluations`, em checkout isolado `/Users/felipeolimpos/Developer/matraca-openai`, porque arquivos do checkout em Documents estavam descarregados pelo iCloud e bloqueavam leituras. O checkout original foi preservado.

A API seleciona mock/OpenAI explicitamente, conserva o provedor do pedido, resolve mídia privada e carrega a chave só no servidor. Há análise de áudio nativo, quadros de vídeo, relatório estruturado, telemetria e indicação de resultados reais na UI. A integração aceita até cinco minutos; cursos com exercícios maiores continuam possíveis no mock. [Contrato](technical/OPENAI.md).

O smoke real usou fala sintética em português e vídeo de teste sem pessoas. Passaram upload, OpenAI, validação do relatório, replay, consumo único, liberação de reservas e interface desktop/mobile. Um primeiro ensaio revelou nota visual indevida numa tela uniforme; foram adicionados descarte de quadros sem informação, instrução de ausência de orador e exigência de evidências para notas reais. O ensaio seguinte passou em áudio e vídeo, com presença visual sem nota. As evidências locais ficam em `.data/openai-live-smoke.json` e `.data/openai-live-report*.png`, fora do Git. A qualidade pedagógica e a homologação humana não foram declaradas aprovadas.

O sandbox `openai` está na porta 5178, com schema e mídia separados; o comando de retomada é `EVALUATION_PROVIDER=openai npm run pilot:sandbox -- start --name openai --port 5178 --examples`. O portal é `http://openai-6906bf08cb88.matraca.localhost:5178`, com subdomínios parceiro e backoffice. A mailbox fica em `.data/sandboxes/openai/mailbox`. E-mail e pagamento seguem simulados, sem AWS ou deploy.

Validações locais: suíte completa com 341 testes em 23 arquivos, TypeScript, ESLint, build, smoke real com WAV/MP4 e o roteiro Chromium de avaliações simuladas passaram. A revisão posterior acrescentou cobertura de interrupção de novas chamadas após cancelamento. O [CI da PR #17](https://github.com/olimposlabs/matraca/actions/runs/45364411014) confirmou 342 testes em 23 arquivos, lint, tipos, migrações, seed e build no head `9199839a2a9328d7572560dd80cd03313e3918e9`. O ambiente local executou Node 25.8.2, aceito pelo manifesto; o CI usou Node 24. A [PR #17](https://github.com/olimposlabs/matraca/pull/17) ainda estava aberta e sem resposta do Codex na verificação de 24/11/2026 às 06:23 GMT-3. Posteriormente, o fundador autorizou explicitamente o merge sem aguardar essa revisão, deixando a configuração do Codex no GitHub para depois. A ausência de resposta do bot não foi tratada como aprovação. O CI também passou no head `c6f95639bff01d7d560f6ecc260367c040220e4e` ([execução](https://github.com/olimposlabs/matraca/actions/runs/45364863073)).

## SPI de segurança · S01

O fundador aprovou executar o plano de segurança localmente, sem deploy, a partir da main em `b4c27cee3b58b94b994f7f46515a1ece78c0ebda`. A homologação manual permanece no E2E final.

A S01 introduz elegibilidade de lotes, autorização por organização e aluno, orçamento em 24 horas e recibo anterior ao despacho. A migração 015 encerra pedidos reais anteriores ao controle, preserva o saldo e mantém o mock. Revogação interrompe as próximas etapas da fila. A carteira, a política da organização e a participação podem ser administradas pelo backoffice. [Contrato da avaliação real](technical/OPENAI.md)

A validação local executou as regressões da carteira e da fila, migração e seed em banco vazio, migração sobre pedidos preexistentes, suíte geral, lint, tipos, build e a jornada Chromium de avaliação simulada. A validação do transporte real usa substituto sem chamadas pagas. A [PR #18](https://github.com/olimposlabs/matraca/pull/18) foi integrada em `9f46cbc984f4b460739d1d534d5502317e124074`, com revisão independente aprovada e [CI verde no head](https://github.com/olimposlabs/matraca/actions/runs/45532549980). No commit integrado passaram 24 testes focados e a jornada Chromium de avaliação. A integração acionou somente [CI](https://github.com/olimposlabs/matraca/actions/runs/45532871840). A homologação manual segue no E2E final.

## SPI de segurança · S02

Base `c79b3e414bf772698335d80bacf743c659d9c26e`. A gestão escolar usa o vínculo atual para alterar pessoas. Gravações de organização e marca revalidam acesso após a espera pelo lock. A migração 016 fixa a versão que o operador compartilha como modelo de curso e preserva as cópias existentes. [Educação](technical/EDUCATION.md) · [Organizações](technical/ORGANIZATIONS.md) · [Cursos](technical/COURSES.md)

A [PR #20](https://github.com/olimposlabs/matraca/pull/20) foi integrada em `4959b5da2fcb199cf8c2a961dd633c66b384117f`. Duas revisões independentes apontaram ajustes, incorporados e revalidados no [CI do head final](https://github.com/olimposlabs/matraca/actions/runs/45534523467). Após o merge, 75 testes focados e as jornadas J06, J07 e J09 passaram. A integração acionou somente CI.

## SPI de segurança · S03

Base `72338690564d1a2426a18bf4dcdac7cd5ebc189f`. A mídia para análise real passa pelo FFmpeg verificado em executor local isolado. A migração 017 controla capacidade de uploads e impede o acúmulo de reservas abandonadas. PDFs ficam disponíveis para download. [Avaliações reais](technical/OPENAI.md) · [Gravações e capacidade](technical/RECORDINGS.md)

A [PR #22](https://github.com/olimposlabs/matraca/pull/22) foi integrada em `12830beacee7f4ac51a44bb38ba87770dc712e3c`. A revisão independente confirmou o fechamento dos P1. O [CI do head final](https://github.com/olimposlabs/matraca/actions/runs/45539185242) passou. Em seguida, a verificação do executor, 39 testes focados e a jornada Chromium de gravação passaram no commit de merge. A integração acionou somente CI.

## SPI de segurança · S04

Base `c5a12dab651bda88d587154a08af3c02e3fcc014`. A confirmação explícita usa uma intenção vinculada ao navegador de origem. A migração 018 revoga credenciais ao suspender usuário ou organização e encerra sessões e links anteriores. A emissão aplica cotas por origem e destinatário conhecido. [Identidade](technical/IDENTITY.md)

A [PR #24](https://github.com/olimposlabs/matraca/pull/24) foi integrada em `a97e649b9ff47d77c37b3315a2ffa2e0552fa0a8`. Os ajustes de duas revisões independentes passaram no [CI do head final](https://github.com/olimposlabs/matraca/actions/runs/45540986429). No merge, passaram 55 testes focados e a jornada Chromium de cadastro e login. A integração acionou somente CI.

## SPI de segurança · S05

Base `ad4e054c4ba79fb1a44de7873f28a00179381a28`. O PostgreSQL local usa credenciais geradas, banco próprio por sandbox e papéis separados de bootstrap, migração e execução. O runtime rejeita credencial antiga e privilégios administrativos. [Operações](OPERATIONS.md)

A [PR #26](https://github.com/olimposlabs/matraca/pull/26) foi integrada em `1f9a88c3511002602ea45a230186e5133755a8a0`. A revisão independente conferiu as correções e o [CI do head final](https://github.com/olimposlabs/matraca/actions/runs/45544114049) passou. A suíte local passou com 370 testes. No merge, o ensaio PostgreSQL validou restauração sintética, isolamento, rotação e visibilidade do faturamento. A jornada Chromium confirmou persistência, isolamento e reset em sandbox novo. A integração acionou somente [CI](https://github.com/olimposlabs/matraca/actions/runs/45544457983). Os ambientes anteriores foram preservados.

## SPI de segurança · S06

Base `bde2a565242e8cf57cea785213a17254b7354fb6`. A avaliação real exige confirmação vinculada à gravação e usa contexto reduzido. A migração 019 encerra a fila antiga sem recibo. A retenção local confirma a seleção por manifesto, protege mídia em uso e mantém os comprovantes financeiros. O backoffice pode consultar a trilha mínima de acesso. [Avaliação real](technical/OPENAI.md) · [Procedimento local](OPERATIONS.md#retenção-e-remoção-local)

A [PR #28](https://github.com/olimposlabs/matraca/pull/28) foi integrada em `c93a7cb777a573d41a715bd11ec98cde7970a8a1`. As correções de duas revisões independentes foram revalidadas. Passaram 376 testes, lint, tipos, build, migração 019 em base nova e sobre pedidos antigos, seed, ensaio de restauração e [CI no head final](https://github.com/olimposlabs/matraca/actions/runs/45546943629). No merge, passaram 60 testes focados e o Chromium de avaliação, consentimento e cancelamento. O transporte externo ficou desligado. A retenção foi exercitada com dados sintéticos. O merge acionou somente [CI](https://github.com/olimposlabs/matraca/actions/runs/45547157085).

A revisão integrada reabriu a S06 para preservar a inicialização após desidentificar contas de demonstração e garantir uma gravação por revisão de política. A [PR #31](https://github.com/olimposlabs/matraca/pull/31) foi integrada em `40e5cf5b2fc8de03bf96bd8ee39f89b5380ae1ed` após revisão independente e [CI no head final](https://github.com/olimposlabs/matraca/actions/runs/45549685910). Passaram 377 testes antes do merge. No commit integrado, oito testes conferiram a atualização a partir da migração 018, a repetição do seed após remoção sintética e as alterações concorrentes da política. O merge acionou somente [CI](https://github.com/olimposlabs/matraca/actions/runs/45549906300).

## SPI de segurança · S07

Base inicial `6b6a66e35cd89c9f430a084789c91c2bbcca9473`, sincronizada com a revalidação da S06 em `724497583f70e59eb9b28dfbc0601847c5b22385`. A política do navegador protege os três portais e mantém o HMR no Vite. A prévia do logo publicado usa a origem do backoffice. O CI fixa Actions e imagens e verifica advisories, arquivos versionados, FFmpeg e os cabeçalhos do navegador. [Operações](OPERATIONS.md#proteção-do-navegador-e-dos-insumos)

A [PR #30](https://github.com/olimposlabs/matraca/pull/30) foi integrada em `6496b7ca1b66346d0df817bb797f4120ab843c73` após revisão independente, correção da instalação nova do PostgreSQL e [CI verde no head final](https://github.com/olimposlabs/matraca/actions/runs/45550319542). Passaram 378 testes, lint, tipos, build, instalação limpa no Node 24.22.3, testes de banco e Chromium de cabeçalhos, cadastro, câmera sintética e marca do parceiro. No commit de merge, passaram novamente a verificação de CSP e Vite e o roteiro do sandbox com três domínios. A integração acionou somente [CI](https://github.com/olimposlabs/matraca/actions/runs/45550600607).

## SPI de segurança · S08

Base verificada `60cebf70a0ee1ed09fd2db267d4e3a8a5e0a56ef`. A conferência incluiu as integrações S01–S07 e a revalidação da S06. As 17 correções da auditoria e três regressões encontradas durante a execução foram incorporadas. A revisão integrada e os testes finais cobriram autorização, gasto, mídia, identidade, papéis, retenção, auditoria e insumos.

O aceite técnico passou no Node 24.22.3 com 378 testes em 27 arquivos, lint, tipos, build, verificação do executor, consulta ao registro npm e varredura dos arquivos versionados. Passaram o teste de cabeçalhos/HMR e os dez roteiros Chromium, com as jornadas J01–J20. Os testes usaram PostgreSQL local, personas e mídia sintéticas e transporte simulado para avaliação. [Run do CI da base integrada](https://github.com/olimposlabs/matraca/actions/runs/45551017517) · [Matriz e roteiro manual](technical/PILOT_ACCEPTANCE.md)

Os merges acionaram apenas CI. O sandbox local de aceite reúne portal direto, parceiro e backoffice com exemplos sintéticos. A homologação do fundador segue pendente em uma rodada única. Os controles da conta do provedor e a captura em dispositivos físicos têm evidências próprias.

## SPI de revisão da base · RB01

O fundador aprovou em 30/11/2026 o [plano de seis fases](PLANO_SPI_REVISAO_BASE.md), integrado pela [PR #44](https://github.com/olimposlabs/matraca/pull/44). Baseline da RB01 `7bb3893e6abbbe219481016b688dd927255fd1c0`, que inclui a AV03, seu fechamento na [PR #43](https://github.com/olimposlabs/matraca/pull/43) e a AV04. A CI do fechamento técnico da AV03 passou. Os ambientes de demonstração seguem independentes da validação.

A fase cobre RB-01 a RB-03. O job de negócio verifica insumos antes de instalar pacotes e o scanner confere os workflows do repositório. A CLI de migração verifica os registros aplicados antes de executar SQL pendente. A jornada de sandbox fixa o provedor simulado nos processos que inicia. Para reversão, reverter as ferramentas e o workflow com arquivos SQL e registros de migração preservados.

Na validação local passaram 508 testes em 37 arquivos, ESLint, tipos, build, FFmpeg e a verificação de insumos. O ensaio de banco passou em migração nova, restauração, rotação e uso do papel restrito. O Chromium verificou J05, J08, J10, J11 e J19 com a execução do sandbox fixada em mock mesmo diante de outro provedor no ambiente do chamador. Uma revisão independente conferiu o diff nesta rodada.

O primeiro Business E2E encontrou uma instabilidade no roteiro do sandbox ao pressionar Tab durante a abertura da página. O roteiro verifica que o link de acessibilidade foi renderizado antes da primeira tecla e abre os demais portais depois da checagem de foco. [Run inicial](https://github.com/olimposlabs/matraca/actions/runs/46450722764)

A [PR #46](https://github.com/olimposlabs/matraca/pull/46) integrou RB-01 a RB-03 em `3858be3955074ac300029703254bb1518ee26804`. No head `253476e6f2280d3750e6745d3521ad79a1804b9f`, passaram [validate](https://github.com/olimposlabs/matraca/actions/runs/46456355243) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46456355206), com [revisão do Codex sem achados](https://github.com/olimposlabs/matraca/pull/46#issuecomment-7283060090). A árvore integrada recebeu somente diferenças de documentação da AV04 sobre o head testado. No merge, passaram seis testes focados de migração e a verificação de insumos. O merge acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46458509521) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46458509922). A homologação manual permanece reservada ao E2E final.

O [fechamento na PR #48](https://github.com/olimposlabs/matraca/pull/48) integrou o registro. O primeiro Business E2E pós-merge atingiu o timeout de renderização da tela de faturamento após reiniciar o sandbox. O roteiro focado passou localmente. A [segunda execução](https://github.com/olimposlabs/matraca/actions/runs/46458509922/attempts/2) passou no mesmo SHA.

## SPI de revisão da base · RB02

Baseline `dfa5c37fbd97bce2c39400f899be6d71cc25fffe`. A fase cobre RB-04 a RB-08. Preserva a entrada por senha, as provas e cotas vigentes, a intenção de jornada da AV04, as contas e históricos existentes e os escopos por organização e papel. Testar reenvio, recuperação e reinício do cadastro com perfis sintéticos. Exercitar o uso dos escopos nas escritas administrativas e reconciliar as orientações de ativação. Em caso de reversão, reverter o código desta fase com credenciais e registros preservados e manter o corte para senha.

A fase sincronizou a integração em `17cc82e7797ddb2ab81713c9cb1f1fa88ab7c544` após a AV05. Passaram 550 testes em 41 arquivos, lint, tipos, build e verificação de insumos. O Chromium conferiu cadastro e reinício de cliente e mentor, recuperação na mesma aba e revogação. O roteiro do parceiro confirmou J06, J07 e J09 com autorizações por escola, transferências e matrículas preservadas.

A revisão independente da [PR #51](https://github.com/olimposlabs/matraca/pull/51) encontrou um P2 na transferência do próprio administrador com papel de aluno. A correção adquire a trava do usuário antes da sessão, seguindo a mesma ordem do logout. A nova regressão verifica transferência, preservação dos papéis e acesso revogado após logout. Passaram 39 testes focados de educação e cursos e a suíte completa de 551 testes em 41 arquivos, além de lint, tipos, build e verificação de insumos. O head incorpora o fechamento documental da AV05 em `bedc04600eae12d99394b10bf80f9f2eb3a2dcae`.

RB-04 a RB-08 foram integrados pela [PR #51](https://github.com/olimposlabs/matraca/pull/51) no merge `020845adc6c8a2b48ff8c3467aaa06144bf5ddf4`. O head `57dde03190a6732ad9078d8b320f80315f48822b` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46465562273), [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46465562300) e nos roteiros Chromium locais de senha e parceiro. A revisão independente confirmou a correção e o [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/51#issuecomment-7284981173) encerrou sem achados. A árvore integrada é igual à revisada.

No merge, passaram 88 regressões de autorização, cadastro, recuperação, concorrência, educação e cursos. A integração acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46467159512) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46467159757). Não houve deploy. Os testes locais usaram dados sintéticos e provedor simulado. A homologação humana permanece no E2E final.

O [registro da PR #52](https://github.com/olimposlabs/matraca/pull/52) foi integrado em `fd22d8dc7f3fcb519f0a8f9fd47f6d29bf92795d` com revisão Codex e CI verdes no head `dc14c1a1d069ac72eb43f48f1c22c2a03c102b2f`. A [CI documental da main](https://github.com/olimposlabs/matraca/actions/runs/46468048783) passou. O Business E2E do merge funcional atingiu o timeout no formulário J01 na [primeira tentativa](https://github.com/olimposlabs/matraca/actions/runs/46467159757/attempts/1). A [segunda tentativa](https://github.com/olimposlabs/matraca/actions/runs/46467159757/attempts/2) passou J01 e atingiu o timeout no relatório de exemplo após reiniciar o sandbox. J01 passou quatro vezes no Chromium local com a árvore integrada. A RB02 voltou à validação dos roteiros.

O roteiro J01 passou a conferir rota, formulário e nomes acessíveis antes de preencher. O roteiro do sandbox passou a recarregar a rota e aguardar as respostas autenticadas de avaliação e faturamento antes de verificar a interface. Ambos os roteiros passaram no Chromium local após os ajustes na base `fd22d8d`. Os logs do runner indicam as etapas dos timeouts, com causa pontual não confirmada. As verificações de cadastro, relatório simulado, autorização, mídia e persistência após reinício continuam no E2E.

A [PR #55](https://github.com/olimposlabs/matraca/pull/55) integrou os ajustes de teste em `709b930ba0fbb22b6237bd5eee661dd9022ac748`. O head `b279cdbdb01e457e0f0e4997d9c61534ae6d1b10`, com a AV06, passou em 627 testes locais em 46 arquivos, nos 14 roteiros Chromium, em lint, tipos, build e verificação de insumos. O [Codex](https://github.com/olimposlabs/matraca/pull/55#issuecomment-7285816847) e a revisão independente encerraram o exame sem novos achados. Passaram [validate](https://github.com/olimposlabs/matraca/actions/runs/46470134349) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46470134319). As únicas diferenças da árvore integrada vieram do fechamento documental da AV06. J01 e J05/J08/J10/J11/J19 passaram novamente no merge. A integração acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46471661795) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46471661639) na main. Sem deploy.

O [fechamento da PR #56](https://github.com/olimposlabs/matraca/pull/56) foi integrado em `591b39f9013dbad530c465ead8617235a0d2d864`. O Business E2E pós-merge da PR #55 e a [CI do fechamento](https://github.com/olimposlabs/matraca/actions/runs/46472648344) passaram na main. O [comentário terminal](https://github.com/olimposlabs/matraca/pull/56#issuecomment-7286295216) registra a confirmação dos checks nos dois SHAs.

## SPI de revisão da base · RB03

Baseline `591b39f9013dbad530c465ead8617235a0d2d864`, com RB02 e AV06 verificadas. A fase cobre RB-09 a RB-12. Preservar o contrato de consentimento e crédito, o histórico de avaliações e mentorias, o escopo por organização, os efeitos da retenção e os vínculos de metas e rotinas. Validar a classificação do provedor com respostas sintéticas, a recuperação da consulta de disponibilidade, a leitura de apreciações após remoção de mídia e relatório e a captura sob limite configurado. A reversão do adaptador e da interface preserva gravações, recibos e relatórios existentes.

RB-09 preserva a classificação HTTP e a telemetria ao receber corpo não JSON. O formulário de avaliação passou a oferecer nova consulta de disponibilidade em RB-10. O Chromium confirmou falha HTTP 503 na consulta, recuperação, saldo e consentimento, com transporte substituto e sem chamadas OpenAI.

RB-11 identifica a origem do relatório e mantém a apreciação humana autorizada quando a retenção remove dependências. A revisão cruzada conferiu a edição textual quando apenas a mídia foi retirada. O roteiro cobriu os rótulos de relatório, remoção parcial, reabertura da apreciação e respostas 401 e 403 da API local. RB-12 exibe o limite de bytes da política e usa margem proporcional na captura. O Chromium confirmou três fragmentos úteis de áudio e vídeo sob limite de 1 MiB, envio de vídeo e rejeição HTTP 413 de um arquivo maior.

Na validação local passaram 635 testes em 46 arquivos, incluindo 20 testes focados do provedor e 21 de mentoria. Lint, tipos, build e os roteiros Chromium de estúdio, avaliações e sandbox passaram com dados sintéticos. Homologação manual permanece reservada ao E2E final.

A fase sincronizou a AV07 em `de9abf548caadb0ba36036610d5302c4d249a8f1` durante a revisão da PR. Na árvore conjunta passaram 710 testes em 51 arquivos, lint, tipos, build, verificação de insumos e os três roteiros Chromium focados.

RB-09 a RB-12 foram integrados pela [PR #58](https://github.com/olimposlabs/matraca/pull/58) em `c8857b321adf90801c12953486f355b639473f00`. O head `7065635acf25f02c582b72fc117edb1e64ffe135` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46475407677) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46475407669). A revisão cruzada concluiu o exame da disponibilidade, do limite de gravação e da autorização da mentoria. O [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/58#issuecomment-7286485179) encerrou sem achados. A árvore integrada difere do head apenas pelo fechamento documental da AV07.

No merge passaram 102 testes de provedor, avaliação, estúdio e mentoria. A integração acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46477020483) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46477020538) na main. Sem deploy. A avaliação real foi validada no contrato e com respostas sintéticas. A qualidade pedagógica mantém a homologação manual prevista.

O [fechamento da PR #60](https://github.com/olimposlabs/matraca/pull/60) foi integrado em `8ea883e8bf82a967d95308dd2e629c47ef8e154f`. O Business E2E do merge funcional e a [CI do registro](https://github.com/olimposlabs/matraca/actions/runs/46477909409) passaram. O [comentário terminal](https://github.com/olimposlabs/matraca/pull/60#issuecomment-7287059243) confirma os dois SHAs.

## SPI de revisão da base · RB04

Baseline `8ea883e8bf82a967d95308dd2e629c47ef8e154f`, com RB03 integrada e verificada. A fase cobre RB-13 e RB-14. Preservar os snapshots de pedidos, versões, preços e matrículas, as ofertas na gestão central e as campanhas já criadas. Verificar o total paginado do catálogo do aluno depois do arquivamento, a entrega e o replay de um pedido anterior e os resultados de campanha com chave existente e nova. A reversão de filtros e ordem das verificações mantém pedidos, matrículas, carteiras e campanhas existentes.

RB-13 usa a elegibilidade de curso publicado da criação de pedidos no filtro do catálogo do aluno. O total e a página compartilham a mesma leitura do banco. Os testes confirmam oferta no backoffice, curso arquivado fora da loja e entrega do pedido anterior pelo preço e pela versão registrados. RB-14 preserva o resultado de criação de campanha na repetição equivalente depois do arquivamento do grupo. O teste HTTP confirma 201 com o mesmo ID, 409 para intenção diferente, 404 para campanha nova no grupo arquivado e 403 para estudante.

Passaram 711 testes locais em 51 arquivos, incluindo 22 de comércio e cinco de gamificação. Lint, tipos, build e verificação de insumos passaram. Os roteiros Chromium de comércio e gamificação confirmaram a entrega de pedido após arquivamento, a loja vazia após arquivar a última oferta e as jornadas de regras, campanhas, rankings e premiação com dados sintéticos. A revisão independente conferiu escopos, bloqueios e contratos congelados.

A fase sincronizou a [PR #61](https://github.com/olimposlabs/matraca/pull/61) em `2607cd45054cfb2be0491f2395bf8c038392a9cb`. Esse merge tocou o roteiro de sandbox e o registro. Com a sincronização passaram as cinco jornadas do sandbox e 27 testes HTTP de comércio e gamificação.

RB-13 e RB-14 foram integrados pela [PR #62](https://github.com/olimposlabs/matraca/pull/62) em `76f12b8981d59b89f3c4f396369fdc705d422545`. O head `e2a7878d2e0e601cbc377d737e9ee8d8b5cd8273` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46479802949) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46479803038). O [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/62#issuecomment-7287155225) encerrou sem achados. A árvore integrada é igual à revisada. No merge passaram novamente 27 testes focados. A integração acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46481700376) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46481700878) na main. Sem deploy.

O [fechamento da PR #63](https://github.com/olimposlabs/matraca/pull/63) foi integrado em `cf9719ddef4fb52d3b50c62322bad0ec9c71700b`. O Business E2E do merge funcional e a [CI do registro](https://github.com/olimposlabs/matraca/actions/runs/46482534124) passaram. O [comentário terminal](https://github.com/olimposlabs/matraca/pull/63#issuecomment-7287746532) confirma os dois SHAs.

## SPI de revisão da base · RB05

Baseline `cf9719ddef4fb52d3b50c62322bad0ec9c71700b`, com RB04 integrada e verificada. A fase cobre RB-15. Para fechar pela interface no ambiente principal ou pela CLI, a competência precisa ter atingido o corte real de São Paulo no PostgreSQL. O relógio simulado continua disponível para prévias. O boot de demonstração e o seed de exemplos podem emitir antes do corte somente em sandbox local com armazenamento, domínio e conexão verificados. Preservar faturas existentes, reenvios, alocações, estornos e transações em andamento. Testar o bloqueio no mês corrente, prévias com novos lançamentos e o fechamento de exemplo isolado. A reversão da regra mantém as faturas e os lançamentos registrados.

RB-15 mantém a disponibilidade de fechamento fora do snapshot financeiro. O mês corrente com o relógio adiantado continua consultável e o fechamento normal volta 409, sem fatura, alocação ou auditoria de fechamento. Novos consumos aparecem na prévia. Um teste histórico confirma a aplicação única do ajuste e o replay da fatura mesmo sob relógio anterior. A revisão independente conferiu a prova de isolamento na conexão efetiva e o reaproveitamento do corte entre apuração e fechamento.

Passaram 712 testes em 51 arquivos, lint, tipos, build e verificação de insumos. Os roteiros Chromium de faturamento e recuperação confirmaram o fechamento histórico, os valores, o bloqueio do mês aberto na interface e o replay. O sandbox conferiu fatura de exemplo, persistência no reinício e novo fechamento antecipado com domínio e banco próprios. As integrações usam simulação e dados sintéticos. Sem deploy.

RB-15 foi integrado pela [PR #65](https://github.com/olimposlabs/matraca/pull/65) em `078b05ee360c3274a2afbc3caf53549e049a074f`. O head `3e39ddf7dbf3f89d8670836c2ead7d92049afd24` passou em [validate](https://github.com/olimposlabs/matraca/actions/runs/46484732983) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46484732958), com [segundo ciclo Codex](https://github.com/olimposlabs/matraca/pull/65#issuecomment-7287875657) sem achados. A árvore integrada é igual à revisada. Na main passaram 23 regressões locais de faturamento e operações. A integração acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46486449044) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46486449068). Sem deploy.

O [fechamento da PR #66](https://github.com/olimposlabs/matraca/pull/66) foi integrado em `ae4272b18c69e47180e73eb4803745a02de44a2c`. O Business E2E do merge funcional e a [CI do registro](https://github.com/olimposlabs/matraca/actions/runs/46487271375) passaram. O [comentário terminal](https://github.com/olimposlabs/matraca/pull/66#issuecomment-7288378991) confirma os dois SHAs.

## SPI de revisão da base · RB06

Baseline `ae4272b18c69e47180e73eb4803745a02de44a2c`, com os 15 achados do plano integrados. A regressão mede a integração dos portais direto, parceiro e backoffice na mesma árvore. Preservar dados de demonstração anteriores e usar perfis descartáveis para migração, restauração e testes. O registro de cada achado e seus critérios ficam no [plano da revisão](PLANO_SPI_REVISAO_BASE.md). Se houver regressão, reabrir a fase correspondente e revalidar o commit de correção.

A auditoria independente conferiu as PRs e os checks terminais de RB01 a RB05. O Business E2E pós-merge da RB01 passou na segunda tentativa no mesmo SHA. Na RB02, os timeouts de cadastro e de reinício do sandbox foram tratados na PR #55, com verificação bem-sucedida na main. A RB02 também integrou a correção do conflito de travas na transferência própria do administrador com papel de aluno.

A primeira rodada local da RB06 parou durante a troca de servidores no roteiro de avaliação. O Chromium mantinha uma conexão de mídia com o servidor simulado. O roteiro fecha a aba antes da troca e reabre com o mesmo contexto e sessão. A revisão independente confirmou a preservação das asserções de mídia, disponibilidade, saldo, consentimento e retomada.

A validação sincronizou a [AV08](https://github.com/olimposlabs/matraca/pull/64) em `ee548d4bfc6b6bbc4d4286e89e01706b5748aa05`. Com Node 25.8.2, a instalação limpa, o gate de insumos, lint, tipos e build passaram. A reconstrução local do executor recuperou uma espera por metadados do Docker usando uma configuração temporária do cliente e confirmou o FFmpeg 8.1.3. O ensaio de banco descartável aplicou 28 migrações, executou o seed e conferiu restauração, rotação e o acesso com papel restrito.

Na árvore `05fe9bfc12e316f8893f266c330ae50aa61577a6` passaram 798 testes em 61 arquivos e oito regressões focadas de inventário e upgrades de identidade e marketplace. O teste de segurança do navegador verificou CSP, bloqueio de frames e HMR. O roteiro focado de avaliação passou após a correção da troca de aba.

Os 16 roteiros de `npm run test:e2e` passaram no Chromium com PostgreSQL, mídia e pessoas de teste isoladas. A regressão cobriu os portais direto, parceiro e backoffice, com as jornadas de conta, oratória, curso, equipe, comércio, faturamento e marketplace. A avaliação, o e-mail e os pagamentos usaram simulação. O fechamento documental usa o mesmo código e as mesmas configurações da árvore testada, com a atualização de documentação da AV08.

A homologação manual em dispositivos físicos e a avaliação pedagógica do feedback permanecem reservadas ao aceite do piloto. O ciclo técnico foi executado localmente e via CI, sem deploy.

Na [primeira execução remota da PR #68](https://github.com/olimposlabs/matraca/actions/runs/46490598747/attempts/1), o sandbox atingiu o timeout ao aguardar a resposta de sessão do navegador no backoffice após reiniciar. A leitura autenticada da fatura já havia retornado HTTP 200, e o roteiro completo do sandbox passou novamente no Chromium local no mesmo head. O log localizou a falha no carregamento do portal, com causa pontual não confirmada.

O roteiro passou a restaurar as sessões em memória em um novo contexto do Chromium após reiniciar o sandbox. Confere o mesmo conjunto de cookies por hash e compara a conta e o papel do operador junto com os demais dados antes e depois. A navegação valida HTML e registra caminhos e estados HTTP em caso de erro. As duas rodadas focadas passaram localmente, incluindo a versão final com a comparação de conta do operador. A revisão independente confirmou a preservação das asserções de acesso, mídia e faturamento.

A [PR #68](https://github.com/olimposlabs/matraca/pull/68) integrou a regressão em `ff1ab7dddfd1bf1f8f79506c20de6083e596824f`, com árvore idêntica à do head `ce47aef681eaf71fc5c4cc86d9930e1b482ac95a`. Esse head passou nos [16 roteiros locais](https://github.com/olimposlabs/matraca/pull/68#issuecomment-7289221997), em [validate](https://github.com/olimposlabs/matraca/actions/runs/46492874694) e no [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46492874754). A [revisão final do Codex](https://github.com/olimposlabs/matraca/pull/68#issuecomment-7288720989) terminou sem achados. A segunda tentativa do Business E2E no head anterior foi cancelada após a atualização da PR.

No commit integrado, passaram 22 testes locais focados em migrações, upgrade de identidade e faturamento. O roteiro do sandbox confirmou novamente diagnóstico, mentoria, isolamento por domínio, persistência após reinício e reset do ambiente descartável. A [CI na main](https://github.com/olimposlabs/matraca/actions/runs/46494650762) passou no merge da RB06. A integração posterior da [AV09](https://github.com/olimposlabs/matraca/pull/69) cancelou por concorrência o [Business E2E desse merge](https://github.com/olimposlabs/matraca/actions/runs/46494650937) e acionou [CI](https://github.com/olimposlabs/matraca/actions/runs/46495457868) e [Business E2E](https://github.com/olimposlabs/matraca/actions/runs/46495457787) na `main` descendente `1565edc1f932d8e1ce384e70a74d39f32dae5ef2`. A [homologação manual consolidada](technical/PILOT_ACCEPTANCE.md#homologação-manual-consolidada) permanece pendente.
