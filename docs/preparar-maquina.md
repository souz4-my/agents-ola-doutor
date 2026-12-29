# Preparar a máquina que vai rodar o kb

Guia para quem vai rodar o `kb` pela primeira vez, num Mac, Linux ou Windows. Se ninguém quiser rodar numa máquina,
use o workflow `kb-bootstrap` do GitHub Actions (ver README): a chave fica nos segredos do repositório e nada disto é
necessário.

## 1. Conferir o básico

```bash
node -v          # precisa ser v20 ou mais novo
git --version
gh auth status   # ou outro jeito de dar push sem senha (SSH, credential manager)
```

Dois repositórios clonados lado a lado:

```
<pasta>/ola-doutor           # o app, na main, atualizado e sem mudanças por commitar
<pasta>/agents-ola-doutor    # esta ferramenta
```

O usuário precisa ter permissão de **push** no repositório do app: o kb cria a branch `kb/inicial` e envia para ela.

## 2. Escolher como o kb fala com a IA

São dois caminhos. Basta um.

| Caminho | Quando usar | O que precisa |
|---|---|---|
| **Claude Code logado** | a máquina já usa Claude Code com a conta da empresa | `claude` instalado e logado; nenhuma chave |
| **Chave da API** | máquina sem Claude Code, servidor, ou para separar o custo | `ANTHROPIC_API_KEY` definida |

Se a chave estiver definida, ela vale. Sem ela, o kb usa o Claude Code. Para forçar um dos dois: `KB_BACKEND=api` ou
`KB_BACKEND=claude-code`.

**De onde vem a chave:** quem administra a conta da MySmartClinic no console da Anthropic (console.anthropic.com)
cria uma chave só para o kb, com nome claro (ex.: `kb-ola-doutor`) e, se possível, com limite de gasto. Ela é entregue
a quem vai rodar por um canal seguro (gerenciador de senhas), nunca por chat, e-mail ou commit.

## 3. Definir a chave

Prefira definir só na sessão em que vai rodar. A chave some quando o terminal fecha.

### Mac (zsh)

Só nesta sessão:

```bash
read -s ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY    # cola a chave e Enter; não aparece na tela
```

Para não precisar colar toda vez, guarde no Keychain e leia de lá:

```bash
security add-generic-password -a "$USER" -s anthropic-api-key -w        # pede a chave, sem mostrar
export ANTHROPIC_API_KEY="$(security find-generic-password -a "$USER" -s anthropic-api-key -w)"
```

A segunda linha pode ir no `~/.zshrc`. A chave em si fica no Keychain, não no arquivo.

### Linux (bash)

Só nesta sessão:

```bash
read -s ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
```

Num servidor, um arquivo só legível pelo usuário, fora de qualquer repositório:

```bash
install -m 600 /dev/null ~/.config/kb.env
echo 'ANTHROPIC_API_KEY=...' > ~/.config/kb.env        # edite com um editor para não ficar no histórico
set -a; . ~/.config/kb.env; set +a
```

### Windows (PowerShell)

Só nesta sessão:

```powershell
$env:ANTHROPIC_API_KEY = Read-Host -MaskInput "Chave"
```

Para manter entre sessões (fica no perfil do usuário do Windows):

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", (Read-Host -MaskInput "Chave"), "User")
# feche e abra o terminal
```

No Windows, rode o kb pelo PowerShell (`node ..\agents-ola-doutor\kb\bin\kb.mjs ...`) ou pelo WSL; no WSL, siga
as instruções de Linux.

### Conferir sem mostrar a chave

```bash
[ -n "$ANTHROPIC_API_KEY" ] && echo definida || echo vazia          # Mac e Linux
```

```powershell
if ($env:ANTHROPIC_API_KEY) { "definida" } else { "vazia" }          # Windows
```

## 4. Ensaio sem gastar nada

```bash
cd ola-doutor
KB_DRY_RUN=1 node ../agents-ola-doutor/kb/bin/kb.mjs start
ls .kb/prompts/          # o que seria enviado; confira que não há código nem dado pessoal
rm -rf .kb               # limpa o ensaio
```

No PowerShell: `$env:KB_DRY_RUN = "1"` antes do comando e `Remove-Item Env:KB_DRY_RUN` depois.

## 5. Rodar sem a máquina dormir

O `resume` pode levar de minutos a horas, conforme o tamanho do app. Cada módulo pronto já é commitado e enviado, e
rodar de novo continua de onde parou. Mesmo assim, evite que a máquina durma:

| Sistema | Como |
|---|---|
| Mac | `caffeinate -i node ../agents-ola-doutor/kb/bin/kb.mjs resume --push` |
| Linux | `tmux` ou `nohup ... &`, e desligar a suspensão se for notebook |
| Windows | Configurações › Energia › "Nunca" suspender enquanto roda |

## 6. Depois de rodar

- Abra `docs/kb/AUDIT.md` na branch `kb/inicial` no GitHub: quem rodou, quando, com que parâmetros e o que foi enviado.
- Feche o terminal (ou `unset ANTHROPIC_API_KEY`) se a chave foi definida só para a sessão.
- Se a chave vazou (colada num chat, num commit, num print), revogue no console da Anthropic e gere outra.
