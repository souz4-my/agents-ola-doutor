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

## Como o kb roda: estágios

```
discover ──▶ (o time responde .kb/perguntas.md) ──▶ confirm ──▶ map ──▶ synthesize ──▶ revisão humana
                                                                  ▲            ▲
                                                   a cada merge na main (GitHub Action) abre PR "kb: …"
```

| Estágio | O que faz | Vai para a API |
|---|---|---|
| `discover` | Lê a estrutura do repo, manifestos e testes; a IA identifica a stack, propõe os módulos e escreve as perguntas em `.kb/perguntas.md` | só estrutura de pastas, contagens e nomes de dependências. **Nenhum código.** |
| *(gente)* | O time responde as perguntas no próprio arquivo, de preferência num PR | — |
| `confirm` | Com as respostas, a IA fecha `.kb/config.json` (módulos, exclusões, dados sensíveis) e rascunha glossário e LGPD | a proposta e as respostas |
| `map` | Gera os mapas, o `INDEX.md` e as regras `.claude/rules/kb-*.md` | nada |
| `synthesize` | Escreve ou atualiza o doc de cada módulo | o código do módulo, já redigido (ver Segurança) |
| `check` | Lista docs desatualizados ou faltando | nada |

`kb run` roda o próximo estágio que falta e para quando precisa de gente. `kb status` diz onde o repo está.

## Primeira vez (na máquina de um dev da MySmartClinic)

Pré-requisitos: Node 20 ou mais novo, git, e uma chave da API da Anthropic da empresa. Não há dependências para instalar.

```bash
# 1. As duas pastas lado a lado
git clone https://github.com/souz4-my/agents-ola-doutor
cd ola-doutor                      # o repositório do app
git checkout -b kb/inicial
export ANTHROPIC_API_KEY=...       # chave da empresa
KB="node ../agents-ola-doutor/kb/bin/kb.mjs"

# 2. (Opcional, recomendado) veja exatamente o que sairia para a API, sem chamar nada
KB_DRY_RUN=1 $KB discover          # grava o prompt em .kb/prompts/

# 3. Descoberta: stack, módulos propostos e perguntas
$KB discover
#    → responda .kb/perguntas.md (pode abrir um PR só com isso e chamar quem sabe cada resposta)

# 4. Fechar a config com as respostas
$KB confirm
#    → confira .kb/config.json: os globs de cada módulo, "exclude" e "sensitive"

# 5. Mapas (sem IA) e docs dos módulos
$KB map
$KB synthesize --all

# 6. Revisar
#    Leia cada docs/kb/modules/*.md, corrija e marque revisado: true no topo do que você conferiu.
$KB check
```

Depois:

1. Cole o bloco de [`templates/CLAUDE.kb.md`](templates/CLAUDE.kb.md) no `CLAUDE.md` do app.
2. Acrescente [`templates/gitignore.kb`](templates/gitignore.kb) ao `.gitignore` do app.
3. Abra o PR `kb/inicial` com `.kb/config.json`, `.kb/perguntas.md`, `docs/kb/` e `.claude/rules/kb-*.md`.

## Manter atualizada: GitHub Actions

Copie para o repositório do app:

- [`templates/github/kb-update.yml`](templates/github/kb-update.yml) → `.github/workflows/kb-update.yml`.
  A cada merge na `main`, regenera os mapas, reescreve os docs dos módulos que o merge tocou e abre um PR `kb: …`.
  Nada entra na `main` sem uma pessoa aprovar. Também roda à mão (aba Actions), para módulos escolhidos ou todos.
- [`templates/github/kb-check.yml`](templates/github/kb-check.yml) → `.github/workflows/kb-check.yml`.
  Em cada PR, mostra no resumo quais módulos ele toca e o estado dos docs. Não bloqueia; use `--strict` para bloquear.

Segredos no repositório do app (Settings › Secrets and variables › Actions):

| Segredo | Para quê |
|---|---|
| `ANTHROPIC_API_KEY` | chamar a API no `synthesize` |
| `AGENTS_REPO_TOKEN` | baixar este repositório; token fine-grained só com leitura de *Contents* em `agents-ola-doutor` |

Os workflows ignoram mudanças em `docs/kb/**`, então o merge do PR `kb: …` não dispara outro ciclo.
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
- **`sensitive`** em `.kb/config.json`: arquivos que nunca vão para a API (fixtures com dados reais, dumps). O `confirm`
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
npm test     # testa o fluxo todo num app de exemplo, com a API simulada localmente
```

Estrutura:

```
kb/bin/kb.mjs           CLI
kb/stages/              discover, confirm, map, synthesize, check
kb/lib/                 leitura do repo, config, git, redação, chamada à API
templates/              workflows, bloco do CLAUDE.md e .gitignore para o repositório do app
test/                   testes (node:test)
```
