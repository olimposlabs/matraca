# Testes

A suíte usa Vitest para contratos, autorização e persistência em PostgreSQL, Playwright para fluxos no navegador, TypeScript, ESLint e build Vite.

| Comando | Finalidade |
| --- | --- |
| npm run typecheck | Tipos de cliente, servidor e testes |
| npm run lint | Análise estática |
| npm test | Testes unitários e de integração. Inicie o banco local antes de executar. |
| npm run build | Tipos e build da interface |
| npm run test:e2e | Jornadas Chromium com API e PostgreSQL locais em schemas descartáveis |

Prepare os bancos locais com `npm run db:start`. `npm run test:database` ensaia papéis, restauração e rotação em bancos descartáveis. As fixtures de mídia são sintéticas. O pacote de desenvolvimento gera amostras com FFmpeg. O probe usa mediabunny e a preparação de avaliações reais tem um executor Docker separado. Rode `npm run media:build` e `npm run media:verify` antes de `npm test`. Nenhuma pessoa real aparece nas fixtures.

Prepare as jornadas com `npm run db:start`, `npx playwright install chromium` e `npm run build`. Execute `npm run test:e2e`. Cada roteiro usa armazenamento temporário e portas próprias. Capturas de tela ficam em `.data`. A matriz descreve a cobertura de cada jornada, incluindo verificações manuais e lacunas. [Matriz de aceite](technical/PILOT_ACCEPTANCE.md) · [Registro SPI](EXECUCAO_SPI.md)

O roteiro `scripts/check-password-auth-ui.ts` retém as respostas de organização e sessão para conferir que o formulário de login aceita preenchimento e envio durante a espera. Confere a troca de apresentação após a resposta da organização, a preservação dos campos e o acesso resultante de uma autenticação sintética.

O roteiro `scripts/check-login-tips-ui.ts` verifica a saudação, a presença das dicas e o formulário antes da consulta da organização. Em Chromium, percorre o carrossel com movimento reduzido e com avanço automático, publica a seleção pelo backoffice e verifica as alterações em um novo acesso público.

## Estratégia

Aplique os critérios de [reaproveitamento de validações e artefatos](OPERATIONS.md#reaproveitamento-de-validações-e-artefatos) para selecionar verificações ou usar evidências de CI na promoção.

DEV02 cobre upload retomável com PostgreSQL e arquivos sintéticos locais em `tests/recordings.test.ts`, incluindo 100 MiB, checksum, escopo, repetição concorrente, vencimento, cancelamento e limite de duração. Os roteiros `scripts/check-recordings-ui.ts` e `scripts/check-evaluations-ui.ts` verificam retomada após recarga e reconexão da consulta do relatório. Rode `npm run db:start` e `npm run build` antes dos roteiros do Chromium.

O programa aprovado de jornada avulsa e marketplace possui a [matriz AM01–AM35](technical/AVULSO_MARKETPLACE_ACCEPTANCE.md). Ela registra cobertura por fase, sem converter validação parcial em aceite da jornada inteira, e complementa as regressões J01–J20 e S01–S08. A homologação manual dessa ampliação também ficará para uma rodada posterior, conforme orientação de 30/11/2026; testes técnicos e E2E automatizados continuam exigidos durante a implementação.

AV02 acrescenta testes de Argon2id real, política/admissão, cadastro por código, recuperação, revogação, upgrade e expurgo em `tests/password*.test.ts`. As disputas de senha usam barreiras no provedor de hash com PostgreSQL real; verificações temporais conferem estado/validade, sem exigir latência de máquina específica. `npm run test:database` exercita DML de credenciais, códigos, candidaturas, objetivos e onboarding com o papel restrito de execução antes e depois de restauração de backup sintético. AV03 fixa o modo senha e acrescenta `scripts/check-password-auth-ui.ts`. AV04 acrescenta `scripts/check-avulso-journey-ui.ts` para a entrada direta, retomada do objetivo, estados da página Hoje e prática sem curso. `npm run test:e2e` agrupa os roteiros, com bancos e armazenamento sintéticos. O workflow Business E2E usa o mesmo comando.

AV05 acrescenta testes dos comandos de rotina e tarefa, histórico de avaliações compatíveis e revisão semanal. Os testes de gravação também verificam a revalidação de tarefa e tentativa anterior durante um envio real. `npm run test:database` cobre as tabelas de rotina, tarefa e eventos com o mesmo papel de execução restrito. O roteiro `scripts/check-practice-routine-ui.ts` integra a suíte Chromium e usa mídia sintética e avaliação simulada.

AV06 acrescenta testes de ativação com senha, disputa de sessões, revisão de candidatura, visibilidade pública, inventário, expiração e expurgo de arquivo profissional. A verificação de banco cobre perfil, evento e inventário com o papel de runtime antes e depois da restauração. O roteiro `scripts/check-mentor-profile-ui.ts` exercita mentor, cliente, visitante e operador em hosts e dados sintéticos.

AV07 acrescenta cenários de rascunho/publicação, preço e condições por tipo de serviço, edição concorrente, suspensão, versão imutável, filtros e expurgo. A verificação do banco insere versões pelo papel de execução e confirma o bloqueio de alteração da versão existente antes e depois da restauração. O roteiro `scripts/check-marketplace-offers-ui.ts` usa ofertas e participantes sintéticos.

AV08 acrescenta testes de versões de pedido, compatibilidade e privacidade de proposta, seleção concorrente, expiração, reaprovação após suspensão, limpeza do par, cotas de conversa e moderação. O desbloqueio pelo autor é testado mesmo após remoção da proposta pela retenção. O ensaio de banco verifica a escrita de pedido, proposta, mensagem e seleção com o runtime restrito e a imutabilidade das versões. O roteiro `scripts/check-marketplace-requests-ui.ts` usa dois mentores, cliente, visitante e operador em dados descartáveis.

AV09 acrescenta compra por oferta e por reserva, reenvio, versões congeladas, concorrência financeira, aprovação tardia, estorno e expurgo com preservação do comprovante. O roteiro `scripts/check-marketplace-orders-ui.ts` usa a construção normal com todas as compras fechadas e uma segunda instância isolada com fixture explícita para o fluxo positivo. O ensaio de banco cobre captura, compensação e imutabilidade dos lançamentos no papel restrito antes e após restauração.

AV10 acrescenta concessão de gravação e relatório associado, CAS, revogação em cascata, dois mentores, faixas HEAD/Range e exportação privadas, prazo insuficiente e leitor temporário durante o expurgo. O roteiro `scripts/check-service-materials-ui.ts` usa um pedido simulado e dados descartáveis. O ensaio de banco cobre criação de concessão, auditoria e marcação de leitor com o papel restrito antes e após restauração.

AV11 testa avaliação humana com zero crédito, sem relatório de IA, nos caminhos de oferta e proposta. O roteiro `scripts/check-human-review-ui.ts` cobre o consentimento após pagamento, rascunho privado, entrega e reenvio, esclarecimento, aceite, nova prática e cancelamento em trabalho iniciado. Os testes HTTP exercitam expiração, autoria, mídia ausente, concorrência, imutabilidade das versões, estorno e expurgo. A verificação de banco exercita a avaliação, a outbox e a defesa contra alteração de entrega com o runtime restrito antes e depois da restauração.

AV12 cobre consulta de agenda, recorrência e exceções, horário repetido ou inexistente, disputa pelo mesmo horário, reenvio, oferta e proposta, aprovação tardia, remarcação bilateral e cancelamento antes, no limite e depois de 24 horas. `scripts/check-private-lesson-ui.ts` verifica o fluxo normal com os dois participantes, destino privado, remoção do link anterior após remarcação, presença, ausência contestada, resumo e aceite. Relógios de teste entram apenas pela construção do app em fixtures descartáveis. O ensaio de banco confere agenda, reserva, aula, lembretes e caso operacional com o runtime restrito antes e depois da restauração.

AV13 testa a compra do programa, capacidade compartilhada com aula, agendamento dos encontros seguintes, prazo de resposta em dias úteis, autoria, conflitos de revisão, progresso, revogação de mídia e aceite final. O roteiro `scripts/check-development-program-ui.ts` exercita os percursos completos por oferta e proposta. `npm run test:database` verifica a migração 034, a criação do programa durante a liquidação, os encontros, a proteção de versões e o caso operacional com o runtime restrito antes e depois da restauração.

AV17 verifica o cadastro avulso com autodeclaração e termos, o sandbox aditivo dos três serviços e o retorno de reservas e históricos após reinício. O Chromium de avaliação humana envia áudio e vídeo pelo estúdio e usa um WebM com parâmetro de codec na proposta que aceita apenas vídeo, até a reprodução pelo mentor autorizado. Execute a cadeia completa definida no [plano avulso](PLANO_AVULSO_MARKETPLACE.md#automação-e-evidências). O [roteiro de homologação avulsa](HOMOLOGACAO_AVULSO.md) reúne a rodada posterior com participantes, dispositivos físicos e leitor de tela.

- Conforme orientação do fundador em 16/11/2026, concentre a homologação manual dele em um único E2E final, após a implementação de todo o escopo. Use a matriz J01–J20 como roteiro e registre essa homologação como pendente até sua execução. Continue as verificações técnicas pertinentes às mudanças durante o desenvolvimento, sem solicitar validações manuais intermediárias ao fundador.
- Inspecione os testes existentes antes de alterar comportamento. Atualize os casos afetados e acrescente regressões para bugs. Escolha o nível que verifica o comportamento observável e simule fronteiras externas quando necessário. Derive os resultados esperados dos contratos e critérios de aceite para manter as asserções independentes da lógica sob teste.
- Use os comandos definidos pelo projeto. Registre resultados e limitações da validação. Ao introduzir a primeira suíte, documente aqui comandos, pré-requisitos e lacunas conhecidas.
- Verifique links e a exatidão das afirmações sempre que a documentação mudar. Quando houver dependência de CI ou de um ambiente, consulte [Operações](OPERATIONS.md).

## OpenAI

Os testes automatizados usam transporte substituto, sem credenciais externas. `npm run test:openai -- --live` é uma verificação paga e explícita, fora do CI, usando mídia sintética e schema temporário. Requer build prévio e a voz local do macOS. [Escopo e limites](technical/OPENAI.md).
