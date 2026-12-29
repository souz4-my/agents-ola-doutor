# agents-ola-doutor

Ferramentas de IA para o time do Olá Doutor. A primeira é o **kb**: monta e mantém a base de conhecimento do código que
os agentes de código (Claude Code), os devs e o QA usam para trabalhar mais rápido sem perder qualidade.

## Por que uma base em markdown, e não um RAG vetorial

Para código, um índice vetorial fica velho a cada merge e entrega trechos soltos, sem contexto. Os agentes já sabem
buscar no código (grep, glob, leitura). O que falta para eles é saber **onde olhar e por quê**: como o repositório se
divide, que regra de negócio mora em cada parte, o que quebra se mudar, como testar e o que não copiar.

Por isso a base tem três camadas, todas versionadas dentro do próprio repositório do app:

| Camada | Onde | Quem escreve | Atualiza |
|---|---|---|---|
| Mapas | `docs/kb/generated/` | o `kb map`, sem IA | a cada merge, sozinho |
| Módulos | `docs/kb/modules/<modulo>.md` | a IA escreve o rascunho, uma pessoa revisa | a cada merge que toca o módulo, via PR |
| Domínio | `docs/kb/domain/` (glossário, LGPD, decisões) | o time, com rascunho inicial da IA | à mão |

Os agentes chegam até ela por três caminhos: o `CLAUDE.md` aponta para `docs/kb/INDEX.md`; as regras em
`.claude/rules/kb-<modulo>.md` carregam sozinhas quando o agente mexe nos arquivos daquele módulo; e os subagentes de
planejamento e de teste leem os mapas antes de abrir o código. A regra é sempre a mesma: a base diz onde olhar, o código
é a verdade.

## Como o kb roda: assíncrono, usando o próprio repositório

Ninguém precisa estar olhando quando o script roda. Ele publica as perguntas no repositório, para, e continua
depois buscando as respostas de lá:

```
kb start --send git ──▶ commit + push de .kb/perguntas.md na branch kb/inicial
                                     │
                 ··· o time responde editando o arquivo na branch, pelo GitHub, quando puder ···
                                     │
kb resume --push ◀───────────────────┘  busca as respostas em origin/kb/inicial
   └─▶ fecha a config ─▶ mapas (sem IA) ─▶ docs dos módulos (IA) ─▶ commit + push em kb/inicial ─▶ PR

depois, a cada PR aprovado na main: kb-update.yml ─▶ PR "kb: …" com os docs dos módulos tocados
```

- **`kb start --send git`**: descobre a stack e propõe os módulos. Se tiver dúvidas, grava `.kb/perguntas.md`,
  faz commit **só dos arquivos do kb** numa branch (`kb/inicial`, ou `--branch outra`) e dá push. Usa as credenciais
  git de quem roda (`gh auth login`, SSH, ou o token do Actions). Se não tiver dúvidas, já segue e monta a base.
  Com `--send git,issue` também abre uma issue avisando o time, com o link para editar o arquivo.
  Recusa rodar se houver outras mudanças não commitadas no repositório, para não misturar nada.
- **O time responde quando puder**: abre `.kb/perguntas.md` na branch pelo GitHub, clica no lápis, troca "(preencher)"
  pela resposta e faz commit direto na branch. Várias pessoas podem responder, cada uma a sua parte.
- **`kb resume --push`**: traz a branch atualizada, lê as respostas que houver, monta a base e faz commit e push na
  mesma branch. Daí é abrir (ou atualizar) o PR `kb/inicial` para revisão.

  **Pergunta sem resposta não trava**: a IA assume o mais provável, a pergunta vira "em aberto" no `INDEX.md` e nos
  docs dos módulos afetados. Quando chegar a resposta, `kb resume --all --push` reescreve os docs. Use `--strict` se
  quiser parar enquanto faltar resposta.

Outras fontes de resposta também funcionam no `--answers`: `git:<branch>[:<arquivo>]`, o link de uma issue
(descrição + comentários `Q3: resposta`, quando o start usou só `--send issue`), o link de um arquivo no GitHub
(`…/blob/<branch>/.kb/perguntas.md`) ou um caminho local.

O que vai para a API em cada etapa:

| Etapa | O que faz | Vai para a API |
|---|---|---|
| descoberta (`start`) | stack, módulos propostos e perguntas | só estrutura de pastas, contagens e nomes de dependências. **Nenhum código.** |
| confirmação (`resume`) | fecha `.kb/config.json`, rascunha glossário e LGPD | a proposta e as respostas (redigidas) |
| mapas (`resume`, `map`) | `docs/kb/generated/`, `INDEX.md`, `.claude/rules/kb-*.md` | nada |
| docs (`resume`, `synthesize`) | um doc por módulo | o código do módulo, redigido (ver Segurança) |
| `check` | docs desatualizados ou faltando | nada |

Os estágios também rodam avulsos (`discover`, `confirm`, `map`, `synthesize`), e `kb status` diz onde o repo está.

## Base inicial sem terminal: workflow kb-bootstrap (recomendado)

1. No repositório do app, crie os segredos `ANTHROPIC_API_KEY` e `AGENTS_REPO_TOKEN` (ver tabela abaixo).
2. Copie [`templates/github/kb-bootstrap.yml`](templates/github/kb-bootstrap.yml) para `.github/workflows/`.
3. **Actions › kb · base inicial › Run workflow › etapa = start.** O workflow publica as perguntas na branch
   `kb/inicial`, abre um PR rascunho dela e uma issue `kb: …` com o link para editar o arquivo.
4. O time responde no arquivo, na branch, quando puder, e **fecha a issue**. Fechar dispara o resume sozinho: a base
   inicial entra na mesma branch, o PR sai do rascunho e o workflow comenta na issue com o link.
   Dá para rodar o resume à mão também (etapa = resume, com "todos" para reescrever os docs depois de respostas novas).
5. Revise o PR (globs dos módulos em `.kb/config.json` e os docs), marque `revisado: true` no que conferiu e faça merge.
6. Copie `kb-update.yml` e `kb-check.yml` para manter a base atualizada (seção abaixo).

## Base inicial pelo terminal (na máquina de um dev da MySmartClinic)

Pré-requisitos: Node 20 ou mais novo, git com acesso de escrita ao repositório do app (por exemplo `gh auth login`)
e a chave da API da Anthropic da empresa. Não há dependências para instalar.

```bash
git clone https://github.com/souz4-my/agents-ola-doutor
cd ola-doutor && git checkout main && git pull
export ANTHROPIC_API_KEY=...
KB="node ../agents-ola-doutor/kb/bin/kb.mjs"

KB_DRY_RUN=1 $KB start              # opcional: grava em .kb/prompts/ o que sairia, sem chamar a API
$KB start --send git                # descobre, publica as perguntas em origin/kb/inicial e para
#   (com --send git,issue também abre uma issue; precisa de GH_TOKEN=$(gh auth token))

# ...dias depois, de qualquer máquina com o repo:
git checkout kb/inicial
$KB resume --push                   # busca as respostas, monta a base e publica na mesma branch
gh pr create --head kb/inicial --title "kb: base de conhecimento inicial"
```

Depois: cole o bloco de [`templates/CLAUDE.kb.md`](templates/CLAUDE.kb.md) no `CLAUDE.md` do app e acrescente
[`templates/gitignore.kb`](templates/gitignore.kb) ao `.gitignore`.

## Manter atualizada a cada PR aprovado: GitHub Actions

Copie para o repositório do app:

- [`templates/github/kb-update.yml`](templates/github/kb-update.yml) → `.github/workflows/kb-update.yml`.
  A cada merge na `main`, regenera os mapas, reescreve os docs dos módulos que o merge tocou e abre um PR `kb: …`.
  Nada entra na `main` sem uma pessoa aprovar. Também roda à mão (aba Actions), para módulos escolhidos ou todos.
- [`templates/github/kb-check.yml`](templates/github/kb-check.yml) → `.github/workflows/kb-check.yml`.
  Em cada PR, mostra no resumo quais módulos ele toca e o estado dos docs. Não bloqueia; use `--strict` para bloquear.

Segredos no repositório do app (Settings › Secrets and variables › Actions):

| Segredo | Para quê |
|---|---|
| `ANTHROPIC_API_KEY` | chamar a API na descoberta, na confirmação e nos docs |
| `AGENTS_REPO_TOKEN` | baixar este repositório; token fine-grained só com leitura de *Contents* em `agents-ola-doutor` |

O `GITHUB_TOKEN` do próprio workflow já basta para publicar na branch `kb/inicial`, abrir a issue e os PRs.
Os workflows ignoram mudanças em `docs/kb/**` e `.kb/**`, então o merge de um PR `kb: …` não dispara outro ciclo.
Cada merge abre o seu PR (`kb/<sha>`); se dois PRs mexerem no mesmo doc, faça merge do mais antigo primeiro.

## O que cada doc de módulo traz

Propósito · Onde fica · Como funciona · Regras de negócio · Dependências · Dados sensíveis · Como testar · Armadilhas ·
Perguntas em aberto · Mudanças nesta versão. O topo do arquivo registra o commit de referência:

```yaml
---
modulo: Agendamento
paths: ["src/features/agendamento/**"]
donos: ["..."]
source_commit: a1b2c3d4e5f6     # código a partir do qual o doc foi escrito
gerado_em: 2027-01-05
gerado_por: claude-sonnet-5-5
revisado: false                 # vira true quando uma pessoa confere
score: null                     # nota dos juízes de maturidade
---
```

O `kb check` compara o `source_commit` com o histórico: se o código do módulo mudou depois dele, o doc aparece como
desatualizado. Ao reescrever, a IA recebe o doc atual e é instruída a preservar o que as pessoas escreveram.

## Segurança e LGPD

O Olá Doutor lida com dados de saúde. O kb foi feito para mandar o mínimo:

- **Rode na infra da empresa**: na máquina de um dev ou no GitHub Actions do próprio repositório, com a chave da empresa.
- **`discover` não manda código**, só estrutura e nomes de dependências.
- **Sempre fora**: `.env*`, chaves (`*.pem`, `*.key`, `*.jks`, `*.keystore`), `google-services.json`,
  `GoogleService-Info.plist`, lockfiles, builds, `node_modules`, `Pods` e binários.
- **`sensitive`** em `.kb/config.json`: arquivos que nunca vão para a API (fixtures com dados reais, dumps). A confirmação
  sugere; o time confirma.
- **Redação automática** antes de enviar: chaves e tokens conhecidos, JWT, chaves privadas, atribuições do tipo
  `password = "..."`, CPF, CNPJ, e-mail e telefone formatado viram marcadores (`<SEGREDO>`, `<CPF>`…).
  É uma rede de segurança, não substitui as exclusões.
- **`KB_DRY_RUN=1`** grava em `.kb/prompts/` exatamente o que seria enviado, sem chamar a API. Use para auditar
  antes da primeira execução real.
- O envio de código-fonte para a API da Anthropic é uma decisão da empresa: confirme os termos do contrato da API com
  quem cuida de segurança e jurídico antes de ligar o workflow.

## Opções

| Variável | Padrão | Para quê |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | obrigatória fora do dry-run |
| `KB_MODEL` | `claude-sonnet-5-5` | modelo usado nos três estágios com IA |
| `KB_DRY_RUN` | — | `1` grava os prompts e não chama a API |
| `GITHUB_TOKEN` / `GH_TOKEN` | — | só para `--send issue` e para ler links privados do GitHub (o token só vai para o GitHub). O canal git usa as credenciais do próprio git |
| `KB_GIT_NAME` / `KB_GIT_EMAIL` | o `user.name`/`user.email` do git | autor dos commits que o kb faz |
| `KB_MAX_CHARS` | `160000` | quanto código de um módulo vai num pedido; o que passa disso vai só com as declarações |

Na config (`.kb/config.json`) dá para ajustar à mão: `modules` (nome, `paths` em glob, `owners`; o primeiro glob que
casa ganha, então ponha os mais específicos antes), `exclude`, `sensitive`, `aliases` de import
(padrão `{"@/": "src/", "~/": "src/"}`) e `stack.dartPackage` para resolver `package:` em projetos Flutter.

## Limites desta versão

- O grafo de dependências e a lista de telas saem de heurísticas por regex (imports JS/TS, Dart, Kotlin/Java, Python;
  React Navigation, Expo Router, Flutter, go_router). Erram para menos, não inventam ligação. Se a stack pedir,
  trocamos por tree-sitter.
- A ligação entre fluxos Maestro e módulos é por nome de módulo, de tela ou caminho do fluxo. Confira em `testes-map.md`.
- Um módulo grande demais para um pedido vai em parte só com declarações; divida o módulo na config se o doc sair raso.

## Próximos passos

- Rodar os juízes de maturidade (nota por doc) no PR `kb: …` e gravar a nota em `score`.
- Ligar o passo de aprendizado da esteira: bug que escapou vira linha em "Armadilhas" do módulo.
- Índice semântico opcional sobre `docs/kb/` (não sobre o código), se o time sentir falta de busca por significado.

## Desenvolvimento

```bash
npm test     # testa os fluxos num app de exemplo, com as APIs da Anthropic e do GitHub simuladas
```

Estrutura:

```
kb/bin/kb.mjs           CLI
kb/stages/              flow (start, resume), discover, confirm, map, synthesize, check
kb/lib/                 leitura do repo, config, git, GitHub, redação, chamada à API
templates/              workflows, bloco do CLAUDE.md e .gitignore para o repositório do app
test/                   testes (node:test)
```
