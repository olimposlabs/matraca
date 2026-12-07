# Riscos e dívida técnica

Os itens abaixo pertencem à etapa seguinte do piloto. O registro SPI mantém as evidências dos gates locais. [Registro SPI](EXECUCAO_SPI.md)

| Item | Origem | Impacto ou risco | Prioridade | Decisão e justificativa | Critério de encerramento |
| --- | --- | --- | --- | --- | --- |
| Qualidade da avaliação e custo real | Integração OpenAI em 24/11/2026 | API real conectada, com áudio e imagens amostradas; pontuação ainda sem calibração pedagógica | Próxima etapa | Comparar avaliações de professores, medir custo por minuto e validar limites em gravações autorizadas; tokens são registrados, valores monetários não calculados | Calibração aprovada e custo conciliado com o provedor |
| AWS e pipeline de deploy | Plano aprovado | Aplicação executável localmente. Contas DEV e PROD com acesso validado. | Próxima etapa | Projetar os adaptadores, os recursos serverless e o pipeline para os [ambientes aprovados](OPERATIONS.md#contas-aws-do-matraca-ia) | Deploy validado em ambiente escolhido |
| Pagamento, e-mail e domínio reais | Piloto local | Estados comerciais e de identidade simulados | Próxima etapa | Selecionar provedores, configurar DNS e validar entrega e conciliação | Integrações externas verificadas de ponta a ponta |
| Validação em hardware | Jornadas Playwright | Captura automatizada com dispositivos sintéticos | Próxima etapa | Repetir captura e reprodução em telefones e câmeras físicas | Evidência de gravação em navegadores e dispositivos-alvo |
