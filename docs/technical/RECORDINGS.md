# Gravações privadas — backend F07

`server/recordings.ts` implementa o envio de arquivos reais, a verificação de duração e formato, a associação à atividade e a reprodução autorizada. O navegador é responsável pela captura com microfone/câmera, preview, descarte antes do envio, escolha de dispositivos, progresso e cancelamento. A origem declarada `capture` ou `upload` serve como metadado; ambas passam pela mesma validação no servidor.

## Fluxo e limites

1. O aluno consulta as restrições da atividade e prepara uma gravação ou seleciona um arquivo.
2. Envia um multipart com `metadata` JSON primeiro e um único arquivo no campo `file` depois.
3. O servidor autentica o aluno, resolve sua matrícula e versão e grava em filesystem privado por streaming. Arquivo parcial usa nome temporário e somente é renomeado ao concluir o stream.
4. `probeMedia` lê o container e todos os pacotes codificados com limites de recursos, medindo a duração de apresentação em microssegundos. Não utiliza extensão, MIME declarado ou duração enviada pelo navegador como autoridade.
5. Após obter o lock da organização, o servidor revalida sessão, expiração, host, revogação, papéis, status e configuração da atividade; só então insere o registro e a auditoria em uma transação.
6. A resposta inclui duração verificada e estimativa de créditos. Não reserva nem consome créditos. Essa operação pertence ao pedido de avaliação daF08.

O limite padrão de arquivo é 200 MiB. O estúdio exibe o limite de bytes retornado pela política vigente e usa uma margem proporcional para encerrar a captura antes do teto. O servidor aplica o limite efetivo também no upload. Os containers aceitos são MP4, WebM, WAV e MP3. Gravação livre aceita áudio ou vídeo de até 300 segundos e exige objetivo. Diagnóstico aceita até 30 segundos e respeita `diagnosticEnabled`, com objetivo padrão sobre a comunicação inicial. Atividades de curso derivam limite, tipos de mídia e cenário da unidade publicada, até 1800 segundos conforme o editor. A duração é verificada com o teto exato da atividade.

Mídia com faixa de vídeo é classificada como vídeo, mesmo que também tenha áudio. Sem faixa de vídeo, é classificada como áudio. O parser pode aceitar vídeo sem som; `hasAudio` e `hasVideo` ficam explícitos para que a avaliação trate critérios não observáveis corretamente. O parser verifica estrutura e disponibilidade dos pacotes; não afirma decodificação completa ou qualidade pedagógica do conteúdo. Os detalhes do probe estão em `MEDIA_PROBE.md`.

Uma atividade de curso exige matrícula do próprio aluno, não cancelada, e unidade existente na versão matriculada. Uma matrícula concluída permite nova prática na mesma versão. Publicar uma versão nova não muda a associação da gravação. `coursesEnabled:false` impede novos envios para atividades de curso; avaliação livre permanece disponível. A gravação preserva cenário e limite aplicados, além da versão e unidade. Regras de desbloqueio por progresso são integradas pela fase de jornada, não inferidas a partir da ordem visual do editor nesta fase.

## Privacidade e persistência

O objeto fica em `recordings/{orgId}/{studentId}/{recordingId}`, dentro do storage privado. O cliente não escolhe chave, organização ou aluno. A tabela `recordings` guarda metadados verificados e o resultado interno do probe; as respostas públicas não expõem a chave nem esse objeto técnico.

Fks compostas vinculam gravação, aluno, organização, matrícula e versão. A migração007 acrescenta a unicidade composta necessária em `course_enrollments` para impedir associação à versão de outra matrícula. `UNIQUE(id,org_id,student_id)` em gravações permite a referência do pedido de avaliação daF08.

Erros de upload, truncamento, limite, formato, revalidação ou persistência removem o objeto recém-criado. O storage remove o arquivo temporário quando o stream falha ou é interrompido. Cancelar depois de um commit concluído pode deixar uma gravação válida registrada mesmo que o cliente não tenha recebido a resposta; isso não gera cobrança. Um encerramento abrupto do processo entre gravação do objeto e transação pode deixar objeto órfão privado: a limpeza operacional deve reconciliar objetos sem registro, sem apagar arquivos referenciados. Não se afirma atomicidade entre filesystem e PostgreSQL.

Upload é exclusivo do aluno para si. Listagem, detalhe e download usam o mesmo escopo pedagógico dos relatórios: aluno próprio, administrador da organização, gestor da escola atual ou professor aprovado e atualmente atribuído. Uma transferência de escola revoga o acesso da escola/professor anterior também ao arquivo histórico. Operador não recebe acesso implícito por esses endpoints; ferramentas centrais futuras precisam autorização específica.

Downloads privados usam `streamPrivateFile`, com faixa única, suporte a busca temporal, `Content-Length`, `Content-Range`, `nosniff`, `no-store` e CSP restritiva. A autorização é refeita a cada pedido, inclusive de faixa. O acesso ao caminho exige sessão no mesmo domínio.

Na AV10, o mentor avulso recebe um caminho por pedido e concessão. O servidor verifica autorização antes de abrir o arquivo ou informar tamanho e faixa, inclusive em HEAD. A abertura usa o arquivo original com lease de cinco segundos, renovada enquanto o pedido, a concessão e a mídia permanecem elegíveis. Revogação e cancelamento interrompem o acesso. A remoção física marca a mídia e espera apenas o encerramento ou o prazo da lease. A gravação conserva o horizonte de 30 dias. [Consentimento humano](MARKETPLACE.md#av10--consentimento-e-leitura-de-insumos)

A rotina local aplica 30 dias à mídia bruta e adia a remoção enquanto houver pedido ativo. Depois de aposentar a mídia no banco, o endpoint encerra a reprodução e a interface preserva o histórico com `mediaAvailable=false`. O objeto é removido em seguida. Se uma execução falhar nesse intervalo, um novo manifesto retoma a remoção. [Retenção local](../OPERATIONS.md#retenção-e-remoção-local)

## Contrato HTTP

| Método e caminho | Entrada | Resposta |
| --- | --- | --- |
| `GET /api/recordings/options` | `purpose`; para curso, `enrollmentId` e `unitId` | `{constraints:{maximumBytes,maximumSeconds,acceptedMedia},scenario,unit:{id,title}|null}` |
| `POST /api/recordings` | Multipart `metadata` JSON seguido de `file` | `201 {recording}` |
| `GET /api/recordings` | `page=1`, `pageSize=20` até100, `purpose?`, `studentId?` | `{items,total,page,pageSize}` |
| `GET /api/recordings/:id` | Identificador da gravação | `{recording}` |
| `GET/HEAD /api/recordings/:id/media` | `Range: bytes=...` opcional | 200 ou 206 para mídia disponível, 404 para mídia removida, 416 para faixa inválida |

`metadata` aceita estritamente:

```json
{
  "purpose": "free",
  "objective": "Apresentar minha proposta com clareza.",
  "scenario": "executive",
  "source": "upload"
}
```

`purpose` pode ser `free`, `diagnostic` ou `course`; `source`, `upload` ou `capture`. Para curso, enviar `enrollmentId` e `unitId`; `objective` é opcional e usa o enunciado da unidade como padrão. Cenários são `one_on_one`, `executive` e `audience`. Curso utiliza o cenário configurado na unidade; os demais usam a escolha enviada ou `one_on_one`. Não são aceitos `studentId`, `orgId`, `versionId`, duração, saldo ou chave de objeto no corpo.

`recording` contém `id,studentId,filename,mimeType,byteLength,durationMicroseconds,hasAudio,hasVideo,objective,purpose,enrollmentId,versionId,unitId,scenario,maximumSeconds,source,createdAt,estimatedCredits`. Créditos estimados usam a mesma função inteira da carteira, com arredondamento por minuto para cima. Não confirmam saldo suficiente para um pedido posterior.

A listagem sem `studentId` usa o próprio aluno. Gestores e professores devem indicar o aluno autorizado. Os registros são ordenados por criação decrescente e identificador; os filtros são aplicados no banco.

Campos ou multipart inválidos e mídia truncada retornam 400. Sessão revogada retorna 401. Papel, vínculo ou funcionalidade indisponível retorna 403. Recurso fora da organização ou atividade não encontrada retorna 404. Arquivo acima do limite de tamanho retorna 413, formato ou modalidade incompatível retorna 415 e limite de duração ou complexidade retorna 422. Todas as mutações seguem o header `x-matraca-request:1` e a proteção de origem da aplicação.

## Integração interna

`registerRecordings(app)` registra as rotas. `StoredRecording` representa o registro interno, com campos `snake_case` e BIGINT recebidos como string do PostgreSQL. `loadRecording(client,orgId,id)` faz apenas a busca no tenant; o chamador precisa autorizar o aluno separadamente. `requireRecordingScope(request,id)` valida a sessão e o escopo pedagógico atual, retornando `{actor,recording}`. `publicRecording` remove detalhes de armazenamento e calcula a estimativa.

Os testes de integração da fase usam schema PostgreSQL e diretório temporário isolados. Captura real do Chromium e fixtures de áudio/vídeo verificam o caminho completo, além do parser isolado. A evidência final de testes e limites remanescentes pertence a `PHASE07_REVIEW.md` e aos gates da fase; este documento não declara concluída a interface de captura ou a avaliação por IA.

## Capacidade de armazenamento

A migração 017 contabiliza bytes privados e reservas de gravações, logos, anexos e cópias. Cada solicitação reserva antes de ler multipart. Tentativas admitidas contam por 24 horas, inclusive quando o arquivo falha na validação. Concluir grava o objeto e encerra sua reserva na mesma transação de metadados. Recepção tem limite de dois minutos e reservas vencem em cinco. A API reconcilia expiradas em lotes a cada minuto, verificando referências antes de remover restos.

Limites iniciais por pessoa na organização, organização e instância são 2, 8 e 24 GiB e 120, 600 e 2000 objetos admitidos por 24 horas. A reserva conserva também um piso de 256 MiB livres. Configure `UPLOAD_ACTOR_BYTES`, `UPLOAD_ORG_BYTES`, `UPLOAD_INSTANCE_BYTES`, `UPLOAD_ACTOR_COUNT_24H`, `UPLOAD_ORG_COUNT_24H`, `UPLOAD_INSTANCE_COUNT_24H` e `UPLOAD_FREE_BYTES_FLOOR` antes de iniciar a API. Use uma única base de orçamento para as instâncias que compartilham o mesmo diretório. Mantenha o limite individual por tipo de arquivo.

### Envio retomável local para DEV

Inicie o ambiente local com `MATRACA_RESUMABLE_UPLOADS=1 npm run dev` após aplicar a migração 042. O estúdio passa a usar partes de 8 MiB, com máximo de 100 MiB por arquivo, 30 segundos no diagnóstico e cinco minutos no fluxo livre ou de curso. A configuração pode reduzir os limites da atividade. A opção desligada restaura o envio multipart habitual.

| Rota autenticada do aluno | Contrato |
| --- | --- |
| `POST /api/recordings/uploads` | Recebe `clientKey`, metadados, nome, bytes e SHA-256 de cada parte. A repetição da mesma intenção retorna o identificador e as partes já recebidas. |
| `GET /api/recordings/uploads/:id` | Retorna estado, partes confirmadas e vencimento. |
| `PUT /api/recordings/uploads/:id/parts/:part` | Recebe bytes com `Content-Type: application/octet-stream`. Verifica tamanho e checksum. A numeração começa em 1. |
| `POST /api/recordings/uploads/:id/complete` | Recebe o manifesto original, conclui a validação e retorna a gravação. A repetição devolve o mesmo registro durante a janela do recibo. |
| `DELETE /api/recordings/uploads/:id` | Cancela um envio incompleto e libera o espaço reservado. |

A intenção permanece aberta por 30 minutos. Para retomar após recarregar, selecione o mesmo arquivo na mesma aba e use o mesmo objetivo e atividade. O navegador guarda apenas o identificador da tentativa associado à impressão digital do manifesto. Partes e originais provisórios ficam no filesystem privado. Abortos e expiração são reconciliados pela reserva local. Ao concluir, o recibo tem validade de 24 horas e os fragmentos são removidos. A quota reserva até duas vezes o tamanho do arquivo durante a montagem. A mídia incompleta fica fora das rotas de leitura e de avaliação. O expurgo explícito inclui intenções, recibos e partes da conta selecionada.

O transporte S3, a versão imutável dos objetos e as rotas autorizadas em AWS pertencem às próximas fases. A superfície de DEV precisa começar fechada e admitir somente os fluxos que tiverem armazenamento e autorização validados.

| Consumidor local | Dependências a portar ou manter desabilitadas em AWS |
| --- | --- |
| Gravações e relatórios de IA | Upload, validação, reprodução por faixas, derivação de mídia, execução FFmpeg e expurgo. |
| Logos, materiais de curso e fotos de mentor | Transformação, assinatura de tipo, cópia de versões, leitura e retenção dos arquivos. |
| Materiais e avaliações humanas | Cópia e leitura em `marketplace-material-leases`, `marketplace-human-review-access`, `marketplace-human-reviews` e `marketplace-review-checkout`. Preservar a revogação durante leitura ativa antes de liberar acesso. |
| Operação e retenção | Inventário, expurgo, reservas de espaço local e caixa de e-mail simulada. |
