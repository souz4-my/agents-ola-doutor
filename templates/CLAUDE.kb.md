<!-- Cole este bloco no CLAUDE.md do repositório do app. Mantenha o CLAUDE.md curto (menos de 200 linhas). -->

## Base de conhecimento

- Antes de planejar ou mexer em código, leia `docs/kb/INDEX.md` e o doc do módulo em `docs/kb/modules/`.
- Para saber o que uma mudança afeta, veja "Depende de" e "Usado por" em `docs/kb/generated/repo-map.md`.
- Para testar, comece por `docs/kb/generated/testes-map.md` e pela seção "Como testar" do módulo.
- Dados de pacientes: siga `docs/kb/domain/lgpd.md`. Nunca coloque dados reais em testes, logs, prompts ou docs.
- A base diz onde olhar e por quê; o código é a verdade. Se o código contradizer o doc, siga o código e
  diga no PR que o doc precisa ser corrigido.
- Não edite `docs/kb/generated/`: é gerado pelo `kb map`.
