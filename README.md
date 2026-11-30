# Matraca

O Matraca ajuda a praticar oratória com uma trilha de estudo, gravações e avaliações por rubrica. O piloto atende alunos avulsos e organizações parceiras com identidade visual própria, escolas, professores e mentorias. Cada domínio tem contas e sessões independentes.

## Rodar o piloto

Use Node 24 LTS e inicie o Docker. Na pasta do projeto, execute:

```sh
npm ci
npm run dev
```

O comando prepara PostgreSQL local, aplica as migrações com o papel de migração e sobe API e Vite. A API usa um papel próprio com acesso ao seu banco. A API responde em `http://127.0.0.1:3001/api/health`. O volume do Docker preserva o banco, e os arquivos privados da instância nova ficam em `.data/local/objects`.

Para avaliar com a **OpenAI real**, prepare o banco e o executor conforme o contrato de avaliação. `npm run dev:openai` inicia a API já preparada. A API lê a chave do ambiente do servidor ou do item `Matraca IA DEV - OpenAI` no Chaves do macOS. Áudio e vídeo de até cinco minutos geram relatório real; o vídeo é analisado por quadros amostrados. O comando normal mantém o mock. [Configuração, custos e limitações](docs/technical/OPENAI.md).

| Área | Login | Personas |
| --- | --- | --- |
| Matraca direto | [Portal Matraca](http://matraca.localhost:5173/login) | `ana@exemplo.test`, `aluno2@matraca.test` a `aluno6@matraca.test` |
| Horizonte Oratória | [Portal parceiro](http://parceiro.matraca.localhost:5173/login) | `ana@exemplo.test`, `aluno2@parceiro.test` a `aluno6@parceiro.test` |
| Gestão do parceiro | [Login parceiro](http://parceiro.matraca.localhost:5173/login) | `admin@parceiro.test`, `escola@parceiro.test`, `professor1@parceiro.test` a `professor3@parceiro.test` |
| Backoffice | [Login do backoffice](http://backoffice.matraca.localhost:5173/login) | `operador@matraca.test` |

Entre com e-mail e senha. Para uma persona existente ainda sem senha, use “Esqueci minha senha” e consulte a caixa local abaixo. Não existe senha padrão no seed. Use o host correto, especialmente quando o mesmo e-mail existir nos dois portais.

```sh
npm run inbox -- --email ana@exemplo.test --host matraca.localhost
```

O link de recuperação permite definir a senha e depois exige login normal. Para novas contas, escolha cadastro de cliente ou mentor, defina sua senha e digite o código recebido na caixa local; confirmar o código não inicia sessão. Convites escolares também usam código de ativação. Para testar a primeira compra sem matrícula anterior, crie um cliente sintético no portal Matraca.

O cliente avulso entra na página Hoje. Escolhe se quer preparar uma fala, criar o hábito de praticar ou conhecer a ajuda de um mentor. O objetivo pode ser salvo para retomar depois. Gravar e salvar uma prática continua disponível sem matrícula ou saldo. O diretório do Matraca mostra perfis profissionais aprovados. O catálogo apresenta ofertas por serviço, idioma, formato, preço e disponibilidade declarada. Mentores preparam a candidatura e gerenciam ofertas em uma área própria. O cliente pode publicar um resumo de pedido para mentores aprovados, receber propostas privadas e reservar uma delas temporariamente. A avaliação humana de gravação tem contratação por oferta ou proposta com pagamento simulado e consentimento específico para compartilhar a mídia. [Guia do piloto](docs/GUIA_DO_PILOTO.md#avaliação-humana-de-gravação)

## Exemplos e ambiente de teste

```sh
npm run db:seed:examples
npm run pilot:sandbox -- start --name revisao --port 5174 --examples
```

O primeiro comando adiciona catálogo, compra simulada de aluno avulso, contrato, uma aula concluída com gravação e mentoria na escola parceira. O segundo cria um ambiente separado e também fecha uma competência de exemplo com relógio financeiro avançado. Para praticar um fechamento desde o início, omita `--examples` e configure o contrato na interface. Consulte a seção de sandbox para a caixa de e-mail e o reset. [Operações locais](docs/OPERATIONS.md)

A gravação, o progresso, a carteira, os pedidos e as faturas são persistidos. O modo padrão usa feedback de IA simulado; o modo OpenAI real exige a configuração, as autorizações e os consentimentos descritos no contrato de avaliação. As transações financeiras e o e-mail continuam simulados. AWS e pipeline de deploy ficam para uma etapa posterior.

## Documentação

- [Roteiro do fundador](docs/GUIA_DO_PILOTO.md)
- [Plano e registro SPI](docs/EXECUCAO_SPI.md)
- [Plano SPI aprovado da jornada avulsa e marketplace de mentores](docs/PLANO_AVULSO_MARKETPLACE.md)
- [Plano de ensino](docs/PLANO_DE_ENSINO.md)
- [Créditos e faturamento](docs/CREDITOS_E_COBRANCA.md)
- [Arquitetura](docs/ARCHITECTURE.md)
- [Operações](docs/OPERATIONS.md)
- [Testes](docs/TESTING.md)
- [Diretrizes de engenharia](docs/ENGINEERING.md)
