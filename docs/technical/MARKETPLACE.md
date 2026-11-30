# Marketplace avulso — contratos e implementação

O [plano AV01–AV17](../PLANO_AVULSO_MARKETPLACE.md) foi aprovado em 30/11/2026. Este documento descreve somente os contratos já introduzidos; critérios de fases posteriores não são apresentados como funcionalidades atuais. [Execução e gates](../EXECUCAO_SPI.md) · [Matriz de aceite](AVULSO_MARKETPLACE_ACCEPTANCE.md).

## AV01 — identidade e capacidades

`mentor` é um papel da identidade Matraca, sem equivalência com `teacher`, gestor ou administrador escolar. Uma pessoa pode ter `student` e `mentor` na mesma identidade. O crédito inicial continua condicionado ao papel aluno e ao evento idempotente existente; acrescentar mentor não cria carteira nem repete benefício. A autenticação e o cadastro ainda usam o mecanismo anterior nesta fase; sua substituição está em AV02–AV03.

A migração `020_marketplace_foundation.sql` amplia a constraint de papéis e impede inserir/mover mentor para organização parceira ou backoffice. Também impede mudar o tipo de organização enquanto ela tiver identidades de mentor. Não cria usuários, vínculos, carteiras, ofertas ou pedidos. Nenhuma rota escolar passa a aceitar mentor por essa alteração.

`mentor_applications` tem chave `(org_id,user_id)`, referência composta à identidade, `status`, `revision`, `created_at` e `updated_at`. Status possíveis: `draft`, `pending`, `approved`, `rejected`, `suspended`. O gatilho exige identidade de mentor no Matraca fora de expurgo; permite suspender registro histórico após retirada de papel/remoção, sem restaurar capacidade. O perfil profissional e os comandos auditados de candidatura/aprovação serão acrescentados na AV06; AV01 não oferece mutação HTTP dessa tabela.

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
    "contractServices": false,
    "accessClientMaterials": false
  },
  "mentorApplication": null,
  "services": {
    "private_lesson": false,
    "human_review": false,
    "development_mentoring": false
  }
}
```

`client` deriva do papel `student` corrente; `mentor` deriva do papel `mentor` corrente. `mentorApproved` exige papel e candidatura aprovada. Sem papel, uma candidatura antiga não aparece nem concede capacidade. Mesmo candidatura aprovada não autoriza ofertas, propostas, contratação ou mídia nesta fase.

### Disponibilidade dos serviços

`MARKETPLACE_SERVICES` é imutável e definido no servidor. Não lê flags de `org.settings`, perfil, query ou corpo de requisição. `assertMarketplaceServiceAvailable(service)` rejeita tipos desconhecidos e qualquer serviço desligado com `403`. Comandos futuros devem usar esse guard além de sessão, papel, contrato e consentimento.

A avaliação humana só será habilitada com AV11; aula, com AV12; mentoria com plano, com AV13. A aprovação comercial de uma oferta não pode antecipar esse gate técnico. Cada habilitação deve modificar o contrato, acrescentar seus testes e registrar evidências da fase correspondente.

## Invariantes aprovadas para as fases seguintes

- Identidade por organização e sessão por host continuam independentes de candidatura. Mentor avulso não usa o predicado escolar `assertStudentScope` para obter acesso contratado.
- Pedido, pagamento, entrega, disputa e repasse possuem estados separados. Seleção/compra exige serviço habilitado, participantes elegíveis e snapshot; pagamento não concede material implicitamente.
- Uma concessão humana identifica destinatário, recurso, finalidade e validade e é distinta do consentimento da IA. Expurgo explícito prevalece sobre contrato; retenção não é prorrogada por contratação.
- Criações repetíveis usam chave idempotente/fingerprint, revisões usam CAS e comandos revalidam após locks. Tabelas de domínios posteriores serão criadas somente quando houver implementação que as utilize.

## Rollback e validação

Rollback da AV01 desativa o registro HTTP e reverte o código, conservando a migração aditiva e as identidades. Uma versão anterior não deve converter mentor em professor para recuperar acesso; deixa essa capacidade indisponível. O registro de migração não deve ser removido nem ter seu checksum alterado.

A cobertura de AV01 usa schema/storage sintéticos, conta cliente, mentor sem aluno, conta dupla, aprovação/suspensão/expurgo e tenants independentes. Verifica os gates no servidor, preservação de ID/carteira e upgrade da migração 019. Resultados efetivamente executados ficam no registro SPI/PR, sem antecipar aprovação das jornadas completas AM02, AM30 e AM34.
