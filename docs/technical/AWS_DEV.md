# Runtime AWS do Matraca DEV

A conta autorizada é `767479119152` em `us-east-1`. Este runtime serve o primeiro aceite com identidades e mídias sintéticas. O [plano SPI](../PLANO_SPI_DEPLOY_DEV.md) define o custo, o aceite e a aprovação. O [registro](../EXECUCAO_SPI.md) informa o estado observado.

Para alterações de capacidade, uso de evidências de build e promoção de versões, aplique a [política de custos, infraestrutura e CI/CD](../OPERATIONS.md#política-de-custos-infraestrutura-e-cicd).

## Fluxo

1. Com domínio próprio, o CloudFront valida o host canônico e acrescenta um token de origem. Na entrada temporária, cada HTTP API usa uma URL HTTPS da AWS. O Lambda confere o host, a conta, o identificador da API e o estágio gerados pelo API Gateway. A mesma função serve os arquivos estáticos do portal e encaminha as rotas da aplicação ao Fastify. O Fastify autentica no Aurora por IAM e TLS, conserva cookies seguros por host e encerra as conexões ao terminar. Cadastro público, e-mail e pagamento estão fora das rotas habilitadas.
2. O aluno recebe uma autorização curta para cada parte de 8 MiB. A assinatura prende os bytes e o SHA-256 à parte específica. A finalização confere tamanhos e checksums junto ao S3 e registra a versão. A interface consulta o estado. A gravação fica disponível após o decoder validar formato, modalidade e duração e o worker confirmar a autorização da sessão.
3. A API grava o comando de processamento no bucket privado antes de confirmar a transação. EventBridge e Step Functions Standard processam o identificador. O nome da execução é idempotente e a primeira consulta tolera a chegada do evento antes do commit. O mock roda no job do banco. Em análise real, uma função separada chama o decoder e a OpenAI. O banco autoriza cada chamada e liquida o crédito e o relatório na mesma transação. Os dados da gravação e o relatório ficam fora dos inputs e outputs do workflow.
4. O aluno recebe reprodução curta para a versão autorizada. A mentoria usa API REST com resposta em streaming. O worker renova a concessão existente em intervalos de um segundo e encerra a leitura se ela perder validade. O armazenamento retém originais por sete dias e temporários pelo ciclo de vida de um dia. O expurgo do aceite apaga versões e derivados no escopo sintético escolhido.

## Ordem de implantação

| Etapa | Condições e evidência |
| --- | --- |
| Base | Confirmar STS, cota, regras do GitHub, duas zonas e orçamento. Revisar o change set de `infra/aws/base.yaml`. Conferir Aurora 17.11 com writer e reader privados, 0–4 ACU por instância, buckets privados e alertas de orçamento. |
| Artefatos | Restringir o ambiente GitHub `dev` a `main`. Aplicar o papel OIDC de `infra/aws/artifact-role.yaml` na DEV. Disparar `Matraca DEV artifacts` para a `main` validada e registrar os dois digests e o SHA do portal. O papel publica artefatos, e a sessão SSO autorizada aplica os change sets. |
| Bootstrap | Após o Aurora ficar disponível, aplicar `infra/aws/bootstrap.yaml` com o digest da aplicação. A invocação temporária usa o segredo administrado do banco e uma senha de fixture entregue por canal seguro. O recibo contém apenas contagens. Remover a função temporária ao concluir. |
| Serviços | Aplicar um change set de `infra/aws/services.yaml` com aliases, digests e `PortalCommit` verificados. O provedor começa em `mock`. O certificado validado em ACM habilita o CloudFront. Com certificado pendente, usar `TemporaryPortalEnable=true` e confirmar as três saídas HTTPS do stack. Vincular os endereços aos tenants por bootstrap e cadastrar os hosts de aluno e escola no CORS do S3 via change set da base. |
| Aceite | Verificar mídia sintética, escopo de domínio, concessão de mentor, relatório e carteira. Só depois abrir a janela real de dois pedidos, seis minutos e 24 chamadas. Registrar latência e custo, fechar a janela, testar failover e executar o expurgo e a restauração isolada conforme o SPI. |

A entrada temporária usa TLS 1.2 no API Gateway HTTP e reserva o upload direto ao S3 privado. Os três endereços permitem login separado. O streaming de material de mentoria usa a entrada canônica. Para migrar, validar o ACM, publicar os três hosts do CloudFront, repetir o smoke em cada host, desabilitar `TemporaryPortalEnable` e limpar os parâmetros temporários do CORS. Os usuários iniciam sessão no novo endereço e acessam os dados da mesma organização. [TLS do API Gateway HTTP](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-ciphers.html)

A migração `044_login_tips.sql` antecede a promoção da versão que habilita a consulta e a edição das dicas de login. Execute o bootstrap temporário somente para migração, com os parâmetros de fixture omitidos. O papel da API recebe leitura e atualização do catálogo. Os jobs ficam sem acesso à tabela. A versão anterior roda com a migração aplicada. O rollback da aplicação conserva a revisão e a seleção publicadas.

O rollback usa os parâmetros da versão anterior para recompor aliases, digest e artefato estático, com invalidação de `/index.html` se necessário. Suspender a admissão de uploads e o provedor real antes de trocar versões. Privilegiar migrações aditivas. Fazer a restauração pontual em cluster isolado e manter o cluster ativo até conferir o smoke de acesso e carteira. Logs de aplicação ficam por 14 dias. [Plano de rollback](../PLANO_SPI_DEPLOY_DEV.md#rollback)

Para conferir a confiança do publicador, consulte `gh api repos/olimposlabs/matraca/actions/oidc/customization/sub`. A saída contém o prefixo do identificador com os IDs do proprietário e do repositório. O papel usa esse prefixo com o sufixo `:environment:dev` em uma comparação exata. Confirme também a regra do ambiente que permite somente a branch `main`. [Referência OIDC](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims)

Antes de usar um digest no CloudFormation, confira o resultado da varredura do ECR para esse digest. A imagem da aplicação usa a versão publicada `2023.12.20261204` do Amazon Linux para as atualizações de sistema. A imagem do decoder fixa as versões corrigidas de zlib, OpenSSL e BusyBox no Alpine 3.24 e verifica o mesmo checksum do FFmpeg 8.1.4. [Advisories do Amazon Linux](https://alas.aws.amazon.com/) · [Base de segurança do Alpine 3.24](https://secdb.alpinelinux.org/v3.24/main.json)

O build AWS empacota `light-my-request` e seu módulo de cookies como CommonJS. A etapa verifica o carregamento com as mesmas opções de módulo usadas por padrão no Node.js 24 do Lambda. [Opções do runtime Node.js no Lambda](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html#nodejs-experimental-features)

O `ReleaseId` integra a definição do Step Functions e identifica a revisão publicada. Uma promoção de digests com os mesmos estados do workflow gera uma revisão própria. Em uma atualização exclusiva de infraestrutura, o `PortalCommit` e os digests podem continuar vinculados à versão já verificada da aplicação. [Versionamento do Step Functions](https://docs.aws.amazon.com/step-functions/latest/apireference/API_PublishStateMachineVersion.html)

O papel que inicia as execuções usa o ARN da máquina de estados no IAM e exige o qualificador `dev`. A Lambda continua enviando a execução ao alias `dev`. [Autorização de aliases no Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/auth-version-alias.html)

Os papéis de API e jobs recebem `rds_iam`. O administrador assume o papel de migração durante o bootstrap e usa a credencial gerenciada do Aurora. Se uma instalação anterior herdou `rds_iam` pelo papel de migração, use o token temporário da sessão SSO autorizada como credencial do bootstrap para reconciliar os papéis. [Autenticação IAM no Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/UsingWithRDS.IAMDBAuth.html)

## Validação local

Execute `npm run db:start` e rode `npm test -- tests/dev-serverless.test.ts tests/marketplace-material-reads.test.ts`. O primeiro roteiro usa gateway HTTP simulado, Postgres local e S3 simulado para o ciclo da gravação e avaliação. O segundo mantém a resposta de mentoria aberta enquanto a concessão é revogada no banco. A prova regional, o upload direto em S3 e o recebimento dos eventos reais pertencem ao primeiro smoke em DEV.

Valide os templates com `cfn-lint -r us-east-1 -t infra/aws/base.yaml infra/aws/services.yaml infra/aws/bootstrap.yaml infra/aws/artifact-role.yaml`. Execute `npm run build` antes de `docker build --platform linux/arm64 --target application -f infra/aws/Dockerfile .` e repita para `decoder`. O runtime usa digest ARM64 e o decoder confere o checksum do FFmpeg. [Pausa do Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) · [Integridade de multipart](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html) · [Streaming REST](https://docs.aws.amazon.com/apigateway/latest/developerguide/response-transfer-mode.html)
