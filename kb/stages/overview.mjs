// Estágio 5 · visão geral: um doc só, por cima dos módulos, com o que um agente precisa para começar qualquer
// demanda sem perguntar: stack e comandos, arquitetura, funcionalidades e onde moram, padrões que valem para o
// repositório todo e o caminho típico de uma mudança. A IA lê a config, o mapa e os docs dos módulos (não o código).
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeFile } from '../lib/fsutil.mjs';
import { paths, loadConfig, readFrontMatter, writeFrontMatter } from '../lib/config.mjs';
import { ask, DryRun, modelLabel } from '../lib/claude.mjs';
import { redact } from '../lib/redact.mjs';
import { headCommit } from '../lib/git.mjs';
import { note } from '../lib/audit.mjs';

export const OVERVIEW = 'visao-geral.md';

const SYSTEM = `Você escreve a visão geral da base de conhecimento de um repositório, para agentes de código (Claude Code),
devs e QA. Ela é o primeiro doc que um agente lê antes de qualquer demanda. Escreva em português do Brasil, direto.

Regras:
- Use só o que vem nos docs dos módulos, no mapa e na config. Cite o doc ou o arquivo de onde tirou cada ponto.
- O que não der para afirmar vai para "Perguntas em aberto".
- Nunca copie dados pessoais, de saúde ou segredos.
- Devolva só o markdown do corpo, começando por "# Visão geral", sem front-matter.

Seções, nesta ordem:
# Visão geral
## O produto            (o que o app faz, para quem, em 3 a 5 frases)
## Stack e comandos     (linguagens, frameworks, gerenciador; comandos para instalar, rodar, testar, lint)
## Arquitetura          (como o repositório se divide, como as partes conversam: app, backend, GraphQL, serviços)
## Funcionalidades      (tabela: funcionalidade · módulo · onde começar a ler)
## Padrões do repositório (o que vale em todo lugar: estrutura de pastas, estado, chamadas de API, erros, nomes,
                          testes; com o arquivo de exemplo de cada padrão e o legado a não copiar)
## Como uma demanda costuma ser feita (passo a passo genérico: ler o doc do módulo, onde mexer, que testes escrever,
                          que comandos rodar, o que conferir antes do PR)
## Dados sensíveis      (onde passam dados pessoais e de saúde e o cuidado de cada caso)
## Perguntas em aberto`;

export async function overview(root, { log = console.log } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  const index = readJSON(path.join(p.generated, 'index.json'));
  if (!cfg || !index) throw new Error('Sem config ou mapa. Rode `kb resume` (ou `kb map`) antes.');
  const target = path.join(p.docs, OVERVIEW);
  const existing = readFrontMatter(target);
  if (existing?.meta.revisado === true) { log('Visão geral já revisada por uma pessoa: mantida como está.'); return { skipped: 'revisado' }; }

  const docs = index.modules.map((m) => {
    const fm = readFrontMatter(path.join(p.modules, `${m.slug}.md`));
    return fm ? `\n### docs/kb/modules/${m.slug}.md\n${fm.body.slice(0, 14_000)}` : `\n### ${m.name}\n(sem doc ainda)`;
  }).join('\n');
  const mapView = index.modules.map((m) => ({ name: m.name, slug: m.slug, description: m.description, paths: m.paths, files: m.files.length, tests: m.tests.length, dependsOn: Object.keys(m.dependsOn), screens: m.screens.slice(0, 15).map((s) => s.tela) }));
  const prompt = `Config:
\`\`\`json
${JSON.stringify({ repo: cfg.repoName, stack: cfg.stack, lgpd: cfg.lgpd || [], legacy: cfg.legacy || [], notes: cfg.notes || [], perguntas_em_aberto: cfg.openQuestions || [] }, null, 2)}
\`\`\`

Mapa dos módulos:
\`\`\`json
${JSON.stringify(mapView, null, 2)}
\`\`\`
Arquivos fora de qualquer módulo: ${index.orphanFiles.length}

Docs dos módulos:
${docs}
${existing ? `\nVisão geral atual (atualize, preserve o que as pessoas escreveram):\n\n${existing.body}\n` : ''}`;

  const { text: safe } = redact(prompt);
  let body;
  try {
    const r = await ask({ system: SYSTEM, prompt: safe, maxTokens: 8000, label: 'overview', root });
    body = r.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1');
  } catch (e) {
    if (e instanceof DryRun) { log(`- visão geral: prompt gravado em ${e.message}`); return { dryRun: e.message }; }
    throw e;
  }
  const meta = { doc: 'visao-geral', source_commit: headCommit(root), gerado_em: new Date().toISOString().slice(0, 10), gerado_por: modelLabel(), revisado: false };
  writeFile(target, writeFrontMatter(meta) + '\n' + body + '\n');
  log(`Visão geral ${existing ? 'atualizada' : 'criada'} em docs/kb/${OVERVIEW}.`);
  note(`visão geral ${existing ? 'atualizada' : 'criada'}`);
  return { written: target };
}

export const hasOverview = (root) => fs.existsSync(path.join(paths(root).docs, OVERVIEW));
