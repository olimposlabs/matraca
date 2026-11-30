# Arquitetura

## Decisão vigente

A [proposta de jornada avulsa e marketplace](PLANO_AVULSO_MARKETPLACE.md), preparada em 30/11/2026, descreve futuras fronteiras de credenciais, mentores, contratação e acesso humano. Essas fronteiras ainda não estão implementadas. As decisões aprovadas e os componentes efetivamente introduzidos serão registrados aqui durante as fases AV01–AV17.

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

Entradas HTTP ficam em server/app.ts e módulos registrados pela API. Configuração local, acesso transacional ao banco e armazenamento privado possuem módulos próprios. A fase 02 implementa organização resolvida pelo domínio, identidade e papéis. A fase 04 acrescenta escolas, turmas, vínculos históricos e grupos, com autorização centralizada em server/permissions.ts. Mutações educacionais revalidam a sessão dentro da transação depois de adquirir o lock da organização. O mesmo e-mail em organizações diferentes tem identidades e sessões independentes. Tokens são de uso único, sessões são revogáveis e o transporte de e-mail é uma caixa local privada.

O arquivo de mídia é real. O servidor verifica formato e duração e autoriza reprodução por faixa. A avaliação reserva créditos antes de enfileirar. Sucesso grava relatório, liquida a reserva e conclui o progresso na mesma transação. Falha definitiva e cancelamento liberam a reserva. Mentorias, revisões humanas e histórico do plano têm autoria própria.

Versões publicadas de cursos e snapshots de faturas preservam as condições aplicadas. Eventos de aprendizado mantêm o grupo vigente no momento da atividade. Créditos, compras e fechamento têm chaves idempotentes. A composição de eventos e adaptadores locais preserva pontos de integração para o futuro desenho serverless na AWS.

Consulte o [plano aprovado](PLANO_DE_EXECUCAO_PILOTO.md), o [registro SPI](EXECUCAO_SPI.md) e as [operações](OPERATIONS.md) para separar o que está previsto do que já foi validado.

Em 24/11/2026, foi autorizada a integração real da OpenAI. O adaptador usa FFmpeg em um executor Docker local, isolado da API, para derivados privados, Chat Completions para áudio e Responses com saída estruturada para relatório e imagens. A chave fica somente no servidor. Jobs são selecionados pelo provedor persistido, sem converter exemplos antigos em avaliações reais. A migração 014 adiciona provedor e telemetria de chamadas. A migração 015 vincula reservas reais a lotes autorizados e registra admissões e despachos no orçamento. Organizações e alunos recebem autorização explícita do backoffice. [Contrato e limites](technical/OPENAI.md).
