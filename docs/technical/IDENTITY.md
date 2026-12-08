# Identidade e isolamento

AV03 fixa a aplicação em login por senha para Matraca, parceiro e backoffice. Cadastro público existe somente no Matraca, com entradas de cliente e mentor. Não há opção de construção, ambiente ou payload que reative o modo legado. A migração 022 revoga uma vez tokens e sessões anteriores, conservando usuários, credenciais, carteiras e históricos.

Em `/login`, o formulário fica disponível enquanto a interface consulta a organização e a sessão em segundo plano. A identidade visual aparece após a confirmação da organização. A sessão existente continua determinando o redirecionamento e as áreas protegidas aguardam a validação. O envio usa a própria origem com feedback de andamento e uma única solicitação por tentativa. Na DEV da AWS, o navegador aguarda até 32 segundos pela resposta, sujeito ao limite do gateway.

A área pública de login usa a hora do dispositivo para a saudação e inicia com dez dicas de oratória incluídas no build. A API pública fornece a seleção ativa na ordem publicada pelo backoffice. A consulta roda em segundo plano depois da identificação da organização. Se a consulta falhar, a versão do build continua disponível. Uma lista publicada sem dicas ativas oculta o carrossel quando a consulta responde. A barra do carrossel representa o tempo de cada dica. A autenticação continua com seu próprio estado de andamento.

**Dicas do login** é um catálogo comum aos portais, com título e texto simples. Somente operadores autenticados no backoffice podem consultar, editar e publicar a lista completa. Salvar publica a ordem e a seleção ativa para os próximos acessos. A revisão esperada evita que uma edição sobreponha a publicação de outra aba. As dicas iniciais e a interface ficam disponíveis com movimento reduzido e navegação manual.

`POST /api/auth/register`, `/request`, `/preview` e `/consume` antigos retornam 404. `GET/HEAD /api/auth/consume` só redireciona para `/login/confirm`, descartando a query e orientando senha/recuperação, sem ler ou consumir o segredo. O rollback conserva senha ou restringe acesso, nunca reativa magic links. A evidência histórica do login original permanece em `PHASE02_REVIEW.md`.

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
manualmente no backoffice também não consegue autenticar.
O cadastro público não aceita papéis nem organização no corpo da requisição.

`requireIdentity` é a base de autenticação e papel; os módulos escolares acrescentam
as verificações de escola, turma, atribuição de professor e propriedade de cada
recurso. Um papel não concede acesso automático a todos os recursos de uma org.

## Sessão, origem e transporte

`GET /api/context` resolve o portal; `GET /api/auth/session` retorna a identidade corrente ou 401; `POST /api/auth/logout` revoga a sessão do host e limpa seu cookie, com repetição segura. Segredos de sessão têm 32 bytes aleatórios e ficam como SHA-256 no banco, com validade de sete dias. O cookie `matraca_session` tem Path=/, HttpOnly, SameSite=Lax, Secure em HTTPS e nenhum Domain. O servidor também confere hostname, organização, usuário, suspensão e expurgo em cada acesso.

Mutações exigem `x-matraca-request: 1`; Origin, quando presente, precisa coincidir com protocolo e host. A origem de rate limit vem do socket ou do proxy local assinado, nunca de um IP arbitrário fornecido pelo cliente. Não há CORS aberto. A API usa logger HTTP desabilitado; futura observabilidade precisa redigir segredos e corpos sensíveis.

Somente o transporte de e-mail é simulado. Arquivos ficam na mailbox privada irmã de STORAGE_ROOT, em diretórios 0700 e arquivos 0600; Vite nega acesso HTTP a essa área. Não há endpoint de inbox. `npm run inbox -- --email pessoa@exemplo.test --host matraca.localhost` mostra até 20 códigos ou links recentes, com finalidade e expiração. Código serve para cadastro/convite; link somente para redefinição. A caixa local não comprova controle de e-mail em produção.

Links de recuperação usam o hostname cadastrado e APP_PUBLIC_PORT (padrão 5173). O token fica no fragmento. A tela retém em memória a prova do último link aberto e remove o fragmento da URL, inclusive ao abrir um novo link na mesma aba. A auditoria registra eventos e referências sem gravar senha, código, token ou cookie.

## Senha, cadastro e recuperação

`password_credentials` armazena um PHC Argon2id por identidade `(org_id,user_id)`, revisão e datas de verificação/alteração. A migração 021 não cria credenciais para usuários antigos nem troca seus IDs. A mesma pessoa em outra organização continua tendo credencial independente. Seeds não definem senha compartilhada. Contas antigas definem a primeira senha por recuperação; conta suspensa, arquivada ou em expurgo não é reativada.

A política aceita 15–128 pontos de código Unicode, normaliza NFC e limita 512 bytes antes do hash. Espaços e caixa são preservados. Uma lista local versionada rejeita senhas comuns e repetições uniformes; não há chamada externa com senhas. `argon2@0.45.2` usa Argon2id v19, memória de 19 MiB, duas passagens, paralelismo 1, salt aleatório de 16 bytes e digest de 32 bytes. O provedor admite dois hashes/verificações simultâneos e oito na fila; excesso retorna 429. PHCs malformados ou com custo fora dos limites são recusados antes de executar a função cara. A atualização de parâmetros usa revisão de credencial para não sobrescrever uma troca concorrente.

O teste de compatibilidade em Node 24.22.3/macOS ARM64 confirmou o binário da dependência, hash/verificação, salts distintos e rehash. Na amostra local de seis operações, o hash isolado levou 24,55–27,70 ms; duas operações paralelas levaram 29,85–32,01 ms por lote. O pico amostrado de RSS foi aproximadamente 70 MiB isolado e 89 MiB em paralelo. Esses números são uma prova local, não garantia de capacidade para AWS ou outro runtime.

| Endpoint no modo senha | Contrato |
| --- | --- |
| `POST /api/auth/register/client` | `{name,email,password,adultConfirmed:true,pilotTermsAccepted:true}` prepara cadastro de aluno no Matraca |
| `POST /api/auth/register/mentor` | Mesmo corpo; prepara mentor sem aluno implícito |
| `POST /api/auth/verify-email` | `{challengeId,code}` e intenção do navegador; confirma cadastro sem login automático |
| `POST /api/auth/resend-code` | `{challengeId}` e intenção; substitui código dentro dos limites |
| `POST /api/auth/request-invitation` | `{email}`; prepara código para conta previamente convidada |
| `POST /api/auth/activate-invitation` | `{challengeId,code,password}`; define credencial de convite sem substituí-la se já existir |
| `POST /api/auth/login` | `{email,password}`; valida credencial corrente e cria sessão por host |
| `POST /api/auth/forgot-password` | `{email}`; resposta 202 genérica e emissão condicional de recuperação |
| `POST /api/auth/reset-password` | `{token,password}`; redefine e revoga acessos, sem criar sessão |
| `POST /api/auth/change-password` | `{currentPassword,newPassword}` com sessão; exige senha atual e revoga acessos anteriores |
| `POST /api/auth/enable-mentor` | `{currentPassword}` com sessão de cliente ou mentor Matraca. Adiciona `mentor` à identidade elegível e prepara candidatura em rascunho |
| `POST /api/auth/enable-client` | `{currentPassword}` com sessão de cliente ou mentor Matraca. Adiciona `student` à identidade elegível e usa a concessão inicial existente |

Cadastro só cria usuário e credencial após prova válida; mentor também recebe candidatura `draft`. Isso não aprova mentor nem cria carteira. Cadastro repetido não substitui senha, nome ou papéis de conta existente. Emissões de código respondem 202 com mensagem genérica e identificador opaco, inclusive quando a identidade não é elegível. Código e token nunca aparecem na resposta HTTP.

Os dois cadastros públicos do Matraca exigem a autodeclaração de 18 anos ou mais e o aceite dos termos do piloto antes de emitir código. Os dois campos devem ser `true` em JSON. O cadastro dispensa data de nascimento e mantém o contrato de confirmação dos códigos já emitidos. O convite escolar segue sua própria ativação.

`identity_challenges` vincula finalidade, organização, host, destinatário, validade, tentativas e revisão da credencial. Códigos têm oito dígitos, dez minutos e no máximo cinco tentativas. Exigem intenção aleatória de 32 bytes em cookie HTTP-only do navegador. O digest incorpora a intenção original. O reenvio só substitui o identificador e o código após nova emissão, mantendo o orçamento agregado de tentativas. Durante o intervalo mínimo de 60 segundos, limite de ação ou entrega ou supressão simulada, a tela conserva a confirmação pendente. A recuperação usa segredo aleatório de 32 bytes, expira em 15 minutos e exige a confirmação explícita por POST para redefinir a senha.

Os comandos consomem cotas duráveis antes do hash. Em janelas de 15 minutos, a origem tem limite global de 96 e por host de 48, cadastro tem 12 por origem/host, login tem 10 por organização/e-mail independentemente de IP ou alias, e entregas têm cinco por host/destinatário. Há ainda limite de dez por ação/origem/host/identificador, ou 12 para cadastro. Código admite cinco erros por cadeia, preservados no reenvio. As chaves são hashes e a origem segue a proteção de socket/proxy já existente.

A computação cara ocorre fora da transação; a escrita revalida organização, usuário, host, situação, expurgo e revisão sob lock. Falhas de senha/código não desfazem os contadores. Logout e alterações de credencial respeitam a ordem organização→usuário→sessão para evitar disputa circular. Redefinição revoga sessões de todos os hosts da identidade, tokens legados e challenges ainda abertos; não afeta outra organização. A concessão inicial de crédito permanece no login normal, idempotente para aluno elegível, sem concessão por reset.

As mensagens novas ficam em `mailbox/{orgId}/{challengeId}.json`, com permissões privadas e campos comuns de destinatário/validade. Código é usado somente para cadastro/convite; link somente para recuperação. Falha de gravação reverte a emissão e falha posterior de commit remove o arquivo criado; um arquivo órfão após encerramento abrupto não representa autorização válida. O transporte continua local/simulado.

A retenção remove desafios e arquivos 24 horas após a expiração. Credenciais não expiram por idade: são eliminadas em remoção explícita de conta/organização. O manifesto inclui revisões e challenges por usuário ou destinatário anterior à desidentificação, cobrindo cadastro pendente. `--user` inclui mentor sem papel aluno; `--student` mantém a seleção antiga. A candidatura mínima passa a suspensa e não permite recuperar acesso.

## Conta dupla no Matraca

Os comandos de ativação compartilham a cota durável de dez tentativas por conta em quinze minutos entre os aliases da mesma organização e preservam o limite de origem. O servidor verifica a senha pelo provedor Argon2id existente e revalida credencial, identidade, host, sessão e estados de privacidade na transação. Cliente ou mentor podem ativar a outra área. A candidatura existente conserva seu estado e um papel mentor removido pela operação exige revisão da operação para ser restaurado.

Uma elevação revoga as sessões anteriores e emite cookie host-only. A resposta contém o destino `/mentor` ou `/app/today`. Uma capacidade já presente devolve o mesmo destino após confirmar a senha atual, sem emitir cookie novo. A aplicação usa somente navegação para alternar entre dois perfis ativos. A ativação de cliente usa a chave de crédito inicial já existente, preserva créditos prévios e não altera a elegibilidade da OpenAI.

## Validação

Os testes de sessão, isolamento e encerramento do fluxo legado ficam em `tests/identity.test.ts`. Os arquivos `tests/password*.test.ts` exercitam credenciais, recuperação, concorrência, retenção e migrações. `scripts/check-password-auth-ui.ts` cobre as jornadas de senha no Chromium e integra `npm run test:e2e`. Os testes usam dados sintéticos e isolam a persistência. `PHASE02_REVIEW.md` preserva a evidência histórica do piloto original. Consulte o [registro SPI](../EXECUCAO_SPI.md) para os resultados por fase. Comandos de verificação:

```sh
npx vitest run tests/identity.test.ts tests/passwords.test.ts tests/password-identity-registration.test.ts tests/password-identity-access.test.ts tests/password-identity-concurrency.test.ts tests/password-identity-upgrade.test.ts tests/password-privacy.test.ts
npx eslint server/auth.ts scripts/inbox.ts
npx tsc --noEmit
```

Referências: [Fastify decorators](https://fastify.dev/docs/latest/Reference/Decorators/),
[fastify-cookie](https://github.com/fastify/fastify-cookie) e
[OWASP: tokens de uso único e expiração](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html).
