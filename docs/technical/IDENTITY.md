# Identidade e isolamento

AV02 prepara o backend por senha por meio da opção confiável `createApp({ identityMode: 'password' })`. O padrão da aplicação permanece legado nesta fase; AV03 fará o corte de telas, convites e configuração. A opção não é um campo de requisição nem uma preferência pública da organização. O processo em modo senha não registra as rotas de cadastro, emissão, prévia ou consumo de magic links. Contexto, sessão e logout continuam compartilhados.

`server/auth.ts` registra os endpoints locais de identidade por
`registerIdentity(app)`. PostgreSQL persiste organizações, domínios, usuários,
tokens, sessões, contadores de frequência e auditoria. A migração é
`server/migrations/002_identity.sql`.

## Fronteira de organização

Cada hostname precisa existir em `domains`; o servidor resolve a organização
antes de atender a API. `/api/health` é a exceção explícita. Host desconhecido
retorna 404 e nunca escolhe uma organização padrão. O host recebido ainda passa
pela restrição de desenvolvimento local de `server/config.ts`.

Identidade é única por `(org_id, email)` normalizado com trim e lowercase. O mesmo
e-mail pode ter nome, papéis, situação e histórico distintos em organizações
diferentes. Tokens e sessões usam chaves estrangeiras compostas para vincular
usuário e domínio à mesma organização.

`getIdentity(request)` retorna `AuthIdentity | null` após consultar novamente
sessão, domínio, organização e usuário. `requireIdentity(request, allowedRoles?)`
exige sessão válida e, quando informado, pelo menos um dos papéis autorizados.
Ausência de login produz 401; papel insuficiente produz 403. A autorização não
usa um cache que mantenha usuários suspensos ativos.

As respostas de identidade são:

```ts
interface AuthIdentity {
  user: { id: string; name: string; email: string; roles: IdentityRole[]; orgId: string };
  org: { id: string; slug: string; name: string; kind: 'matraca' | 'partner' | 'backoffice';
    settings: Record<string, unknown>; branding: Record<string, unknown> };
}
```

Papéis disponíveis: `student`, `mentor`, `teacher`, `school`, `org_admin` e `operator`. Mentor existe somente no Matraca e não implica aluno ou professor.
O realm `backoffice` exige exclusivamente `operator`; qualquer identidade com
esse papel fora do backoffice é recusada. Uma identidade estudante inserida
manualmente no backoffice também não consegue emitir ou usar um link de acesso.
O cadastro público não aceita papéis nem organização no corpo da requisição.

`requireIdentity` é a base de autenticação e papel; as fases escolares acrescentarão
as verificações de escola, turma, atribuição de professor e propriedade de cada
recurso. Um papel não concede acesso automático a todos os recursos de uma org.

## Fluxo legado, padrão até AV03

| Endpoint | Comportamento |
| --- | --- |
| `GET /api/context` | Retorna `{org}` pública do hostname cadastrado |
| `POST /api/auth/register` | Aceita apenas `{name,email}`; cadastra estudante convidado somente na org Matraca e prepara link local |
| `POST /api/auth/request` | Aceita apenas `{email}`; responde 202 genérico para existente, inexistente, suspenso ou limitado |
| `GET/HEAD /api/auth/consume?token=...` | Abre a tela de confirmação sem criar sessão nem consumir token |
| `POST /api/auth/preview` | Confere token e intenção do navegador para exibir a conta na confirmação |
| `POST /api/auth/consume` | Confirma entrada com token e intenção. Ativa convidado, cria sessão e informa o destino |
| `GET /api/auth/session` | Retorna `{user,org}` ou 401 |
| `POST /api/auth/logout` | Revoga sessão daquele host, limpa cookie e retorna 204; repetição é segura |

Cadastro em parceiro ou backoffice retorna 403: esses usuários precisam existir
como convidados ou ativos, por seed nesta fase e por gestão autorizada nas fases
seguintes. Cadastro repetido não altera nome, papéis nem status existentes.

Tokens e sessões são segredos de 32 bytes aleatórios, codificados em base64url.
O banco armazena somente SHA-256 desses valores. Tokens expiram após 15 minutos;
sessões, após sete dias. Host, org, propósito e usuário estão vinculados no banco.
Cada solicitação registra uma intenção de 15 minutos em um cookie HTTP-only do host. Pedidos simultâneos mantêm intenções distintas até a confirmação ou expiração. Solicitações acima da cota da origem recebem a resposta genérica sem emitir outra intenção. O banco vincula seu hash ao token. A tela de confirmação recebe o token no fragmento da URL. A prévia e a confirmação exigem a intenção do navegador que pediu o link e usam `Referrer-Policy: no-referrer`. A interface oferece um novo pedido quando a confirmação falha.

O consumo bloqueia usuário e organização e marca o token somente se ainda estiver válido. Marcação de uso,
ativação do convidado, criação da sessão e auditoria são confirmadas juntas. Dois
consumos concorrentes do mesmo token não produzem duas sessões. Quando há uma
sessão anterior no mesmo host, ela é revogada na troca.

O cookie `matraca_session` usa `Path=/`, `HttpOnly`, `SameSite=Lax` e **não** tem
atributo `Domain`: é restrito ao host. `Secure` é ligado em HTTPS; o piloto local
usa HTTP. O backend também confere o hostname no registro da sessão, bloqueando
replay manual entre hosts mesmo quando ambos pertencem à mesma organização.

Mutações exigem `x-matraca-request: 1`. Se `Origin` vier presente, precisa coincidir
com protocolo e host da requisição. A aplicação não habilita CORS aberto. O header
customizado impede envio de formulário cross-site simples; a checagem de origem
também bloqueia requisições de outra organização.

As cotas de 15 minutos contabilizam 96 solicitações por origem, 48 por origem e host, 12 cadastros por origem e host e cinco entregas por destinatário conhecido no host. A origem vem do socket. O Vite assina o endereço recebido com uma chave efêmera do processo de desenvolvimento. A API só aceita essa assinatura quando o proxy se conecta pelo loopback. Os contadores têm chaves em hash e expiram. Excesso mantém a resposta genérica 202, sem emissão de token nem e-mail.

## E-mail simulado privado

Somente o transporte de e-mail é simulado. A aplicação não devolve tokens de login
em JSON e não oferece endpoint de inbox. Mensagens são arquivos JSON em
`dirname(STORAGE_ROOT)/mailbox/{orgId}/{uuid}.json`, normalmente `.data/mailbox`.
Pastas têm modo 0700 e arquivos, 0600. Tokens crus só aparecem no link desses
arquivos privados; cookies recebem apenas o segredo da sessão.

O link usa o hostname cadastrado e `APP_PUBLIC_PORT`, cujo padrão é **5173**.
Portas ou cabeçalhos encaminhados pelo cliente não escolhem o destino do link.
`APP_PUBLIC_PORT` aceita apenas inteiros de 1 a 65535. Nenhum provedor externo é
consultado e não existe prova real de que a pessoa controla o endereço informado.

Para abrir os links de demonstração no terminal local:

```sh
npx tsx scripts/inbox.ts --email ana@exemplo.test
npx tsx scripts/inbox.ts --email ana@exemplo.test --host parceiro.matraca.localhost
```

A CLI mostra até 20 mensagens recentes e pode incluir links já usados; seu consumo
continua protegido pelo banco. Ela não altera contas ou dados e não expõe um
servidor. Definir `STORAGE_ROOT` também muda a inbox para a pasta irmã, permitindo
testes isolados sem ler a caixa da demonstração.

O servidor frontend deve negar acesso HTTP a `.data`, ao armazenamento configurado
e à inbox. Permissões 0600 não substituem essa barreira porque o processo frontend
executa como o mesmo usuário do filesystem. Tokens não devem aparecer em logs de
requisição, tracing ou relatórios de teste. A aplicação local usa logger HTTP
desabilitado; ativá-lo futuramente exige redigir query e cabeçalhos sensíveis.

Se escrever a mensagem falhar, a transação de emissão é revertida. Se o commit
falhar, o arquivo gerado é removido; um encerramento abrupto entre arquivo e commit
pode deixar mensagem sem token válido, que será recusada. A entrega real futura
precisará de outbox e confirmação de envio próprios.

## Auditoria e limites da fase

`audit_events` registra criação de identidade, emissão de link, início e fim de
sessão. Registra ator, organização e hostname, sem token, cookie ou corpo do pedido.
A migração 018 encerra sessões e links anteriores e preserva as contas. Suspender ou arquivar usuário ou suspender organização revoga sessões e links abertos na mesma transação. Após reativar, faça novo login. Para reversão, preserve as revogações e pause a emissão até restabelecer o fluxo de confirmação.

O fluxo legado não implementa senha. O modo AV02 descrito abaixo acrescenta credenciais,
sem SSO, MFA ou serviço real de e-mail. A caixa local é um recurso de desenvolvimento, não mecanismo
de comprovação de e-mail para produção. Configuração produtiva permanece desabilitada.
`settings` e `branding` retornados por `/api/context` são públicos: segredos e
configurações privadas futuras deverão usar armazenamento separado.

## Backend por senha — AV02

`password_credentials` armazena um PHC Argon2id por identidade `(org_id,user_id)`, revisão e datas de verificação/alteração. A migração 021 não cria credenciais para usuários antigos nem troca seus IDs. A mesma pessoa em outra organização continua tendo credencial independente. Seeds não definem senha compartilhada. Contas antigas definem a primeira senha por recuperação; conta suspensa, arquivada ou em expurgo não é reativada.

A política aceita 15–128 pontos de código Unicode, normaliza NFC e limita 512 bytes antes do hash. Espaços e caixa são preservados. Uma lista local versionada rejeita senhas comuns e repetições uniformes; não há chamada externa com senhas. `argon2@0.45.2` usa Argon2id v19, memória de 19 MiB, duas passagens, paralelismo 1, salt aleatório de 16 bytes e digest de 32 bytes. O provedor admite dois hashes/verificações simultâneos e oito na fila; excesso retorna 429. PHCs malformados ou com custo fora dos limites são recusados antes de executar a função cara. A atualização de parâmetros usa revisão de credencial para não sobrescrever uma troca concorrente.

O teste de compatibilidade em Node 24.22.3/macOS ARM64 confirmou o binário da dependência, hash/verificação, salts distintos e rehash. Na amostra local de seis operações, o hash isolado levou 24,55–27,70 ms; duas operações paralelas levaram 29,85–32,01 ms por lote. O pico amostrado de RSS foi aproximadamente 70 MiB isolado e 89 MiB em paralelo. Esses números são uma prova local, não garantia de capacidade para AWS ou outro runtime.

| Endpoint no modo senha | Contrato |
| --- | --- |
| `POST /api/auth/register/client` | `{name,email,password}`; prepara cadastro de aluno no Matraca |
| `POST /api/auth/register/mentor` | Mesmo corpo; prepara mentor sem aluno implícito |
| `POST /api/auth/verify-email` | `{challengeId,code}` e intenção do navegador; confirma cadastro sem login automático |
| `POST /api/auth/resend-code` | `{challengeId}` e intenção; substitui código dentro dos limites |
| `POST /api/auth/request-invitation` | `{email}`; prepara código para conta previamente convidada |
| `POST /api/auth/activate-invitation` | `{challengeId,code,password}`; define credencial de convite sem substituí-la se já existir |
| `POST /api/auth/login` | `{email,password}`; valida credencial corrente e cria sessão por host |
| `POST /api/auth/forgot-password` | `{email}`; resposta 202 genérica e emissão condicional de recuperação |
| `POST /api/auth/reset-password` | `{token,password}`; redefine e revoga acessos, sem criar sessão |
| `POST /api/auth/change-password` | `{currentPassword,newPassword}` com sessão; exige senha atual e revoga acessos anteriores |

Cadastro só cria usuário e credencial após prova válida; mentor também recebe candidatura `draft`. Isso não aprova mentor nem cria carteira. Cadastro repetido não substitui senha, nome ou papéis de conta existente. Emissões de código respondem 202 com mensagem genérica e identificador opaco, inclusive quando a identidade não é elegível. Código e token nunca aparecem na resposta HTTP.

`identity_challenges` vincula finalidade, organização, host, destinatário, validade, tentativas e revisão da credencial. Códigos têm oito dígitos, dez minutos e no máximo cinco tentativas; exigem intenção aleatória de 32 bytes em cookie HTTP-only do navegador. O digest do código incorpora a intenção original, que não fica em claro no banco. Reenvio efetivamente emitido invalida o código anterior e não renova o orçamento agregado de tentativas. Durante o intervalo mínimo de 60 segundos, limite de entrega ou supressão simulada, preserva o código ainda válido. Recuperação usa segredo aleatório de 32 bytes, expira em 15 minutos e só é consumida pelo POST. Abrir ou pré-carregar `/reset-password#<token>` não autentica nem consome o desafio; a tela chega em AV03.

Os comandos consomem cotas duráveis antes do hash. Em janelas de 15 minutos, a origem tem limite global de 96 e por host de 48, cadastro tem 12 por origem/host, login tem 10 por organização/e-mail independentemente de IP ou alias, e entregas têm cinco por host/destinatário. Há ainda limite de dez por ação/origem/host/identificador, ou 12 para cadastro. Código admite cinco erros por cadeia, preservados no reenvio. As chaves são hashes e a origem segue a proteção de socket/proxy já existente.

A computação cara ocorre fora da transação; a escrita revalida organização, usuário, host, situação, expurgo e revisão sob lock. Falhas de senha/código não desfazem os contadores. Logout e alterações de credencial respeitam a ordem organização→usuário→sessão para evitar disputa circular. Redefinição revoga sessões de todos os hosts da identidade, tokens legados e challenges ainda abertos; não afeta outra organização. A concessão inicial de crédito permanece no login normal, idempotente para aluno elegível, sem concessão por reset.

As mensagens novas ficam em `mailbox/{orgId}/{challengeId}.json`, com permissões privadas e campos comuns de destinatário/validade. Código é usado somente para cadastro/convite; link somente para recuperação. Falha de gravação reverte a emissão e falha posterior de commit remove o arquivo criado; um arquivo órfão após encerramento abrupto não representa autorização válida. O transporte continua local/simulado.

A retenção remove desafios e arquivos 24 horas após a expiração. Credenciais não expiram por idade: são eliminadas em remoção explícita de conta/organização. O manifesto inclui revisões e challenges por usuário ou destinatário anterior à desidentificação, cobrindo cadastro pendente. `--user` inclui mentor sem papel aluno; `--student` mantém a seleção antiga. A candidatura mínima passa a suspensa e não permite recuperar acesso.

## Validação

Testes de contrato e integração do fluxo legado ficam em `tests/identity.test.ts`; AV02 acrescenta `tests/password*.test.ts`. Todos usam dados sintéticos e os testes de persistência têm schema/filesystem exclusivos. `PHASE02_REVIEW.md` preserva a evidência histórica do piloto original. O [registro SPI](../EXECUCAO_SPI.md) e as PRs da AV02 registram a ampliação por senha. Comandos de verificação:

```sh
npx vitest run tests/identity.test.ts tests/passwords.test.ts tests/password-identity-registration.test.ts tests/password-identity-access.test.ts tests/password-identity-concurrency.test.ts tests/password-identity-upgrade.test.ts tests/password-privacy.test.ts
npx eslint server/auth.ts scripts/inbox.ts
npx tsc --noEmit
```

Referências: [Fastify decorators](https://fastify.dev/docs/latest/Reference/Decorators/),
[fastify-cookie](https://github.com/fastify/fastify-cookie) e
[OWASP: tokens de uso único e expiração](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html).
