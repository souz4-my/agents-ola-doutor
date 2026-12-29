// Estágio 3 · mapear: gera a camada determinística da base (sem IA).
//   docs/kb/generated/index.json   → tudo em formato de máquina
//   docs/kb/generated/repo-map.md  → módulos, tamanho, dependências entre módulos
//   docs/kb/generated/telas.md     → telas e rotas encontradas por heurística
//   docs/kb/generated/testes-map.md→ testes e fluxos e2e ligados aos módulos
//   docs/kb/INDEX.md               → porta de entrada para agentes e pessoas
//   .claude/rules/kb-<modulo>.md   → regra carregada quando o agente mexe no módulo
import fs from 'node:fs';
import path from 'node:path';
import { walk, readText, writeFile, writeJSON, matchAny } from '../lib/fsutil.mjs';
import { paths, loadConfig, moduleOf, readFrontMatter } from '../lib/config.mjs';
import { TEST_GLOBS, E2E_GLOBS } from '../lib/facts.mjs';
import { headCommit } from '../lib/git.mjs';
import { listDemands } from './demand.mjs';

const CODE_EXT = /\.(m?[jt]sx?|cjs|dart|kt|kts|java|swift|py|go|rb|php|cs|vue|svelte)$/;
const RESOLVE_EXT = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.dart', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'];

// Imports por linguagem. Heurística por regex: suficiente para o grafo entre módulos.
function extractImports(rel, src) {
  const out = [];
  if (/\.(m?[jt]sx?|cjs|vue|svelte)$/.test(rel)) {
    for (const m of src.matchAll(/(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      out.push(m[1] || m[2] || m[3] || m[4]);
    }
  } else if (rel.endsWith('.dart')) {
    for (const m of src.matchAll(/^\s*(?:import|export|part)\s+['"]([^'"]+)['"]/gm)) out.push(m[1]);
  } else if (/\.(kt|kts|java)$/.test(rel)) {
    for (const m of src.matchAll(/^\s*import\s+([\w.]+)/gm)) out.push(m[1]);
  } else if (rel.endsWith('.py')) {
    for (const m of src.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) out.push(m[1] || m[2]);
  }
  return out;
}

function makeResolver(fileSet, cfg) {
  // Aliases comuns: "@/x", "~/x", "src/x" e package:<nome>/ (Dart) apontando para lib/.
  const aliasRoots = cfg.aliases || { '@/': 'src/', '~/': 'src/' };
  const dartPkg = cfg.stack?.dartPackage;
  return (fromRel, spec) => {
    let base = null;
    if (spec.startsWith('.')) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    else if (dartPkg && spec.startsWith(`package:${dartPkg}/`)) base = 'lib/' + spec.slice(`package:${dartPkg}/`.length);
    else {
      for (const [a, target] of Object.entries(aliasRoots)) if (spec.startsWith(a)) { base = target + spec.slice(a.length); break; }
      if (!base && /^(src|app|lib)\//.test(spec)) base = spec;
    }
    if (!base) return null; // pacote externo
    for (const ext of RESOLVE_EXT) if (fileSet.has(base + ext)) return base + ext;
    return null;
  };
}

// Telas e rotas: nomes de arquivo, declarações de navegação e rotas de arquivo (Expo Router).
function findScreens(rel, src) {
  const found = [];
  const name = path.basename(rel).replace(/\.[^.]+$/, '');
  if (/(Screen|Page|View|Activity|Fragment|ViewController)$/.test(name)) found.push({ tela: name, como: 'nome do arquivo' });
  for (const m of src.matchAll(/<(?:Stack|Tab|Drawer)\.Screen[^>]*name=["'`]([^"'`]+)["'`]/g)) found.push({ tela: m[1], como: 'navegação React Navigation' });
  for (const m of src.matchAll(/class\s+(\w+(?:Screen|Page))\s+extends\s+(?:Stateless|Stateful)Widget/g)) found.push({ tela: m[1], como: 'widget Flutter' });
  for (const m of src.matchAll(/GoRoute\(\s*path:\s*['"]([^'"]+)['"]/g)) found.push({ tela: m[1], como: 'rota go_router' });
  if (/^(src\/)?app\/.+\.(t|j)sx$/.test(rel) && !/\/_layout\./.test(rel)) found.push({ tela: '/' + rel.replace(/^(src\/)?app\//, '').replace(/\.(t|j)sx$/, '').replace(/\/?index$/, ''), como: 'rota de arquivo (Expo Router)' });
  return found;
}

// Fluxos Maestro: nome, appId e textos/ids tocados, para ligar o fluxo às telas e módulos.
function parseMaestro(src) {
  const hits = [];
  for (const m of src.matchAll(/(?:tapOn|assertVisible|assertNotVisible|inputText|scrollUntilVisible)\s*:\s*(?:\n\s*(?:text|id)\s*:\s*)?["']?([^"'\n]+)["']?/g)) hits.push(m[1].trim());
  for (const m of src.matchAll(/^\s*(?:id|text)\s*:\s*["']?([^"'\n]+)["']?/gm)) hits.push(m[1].trim());
  const flowName = (src.match(/^name\s*:\s*(.+)$/m) || [])[1]?.trim();
  return { flowName, hits: [...new Set(hits)].slice(0, 40) };
}

function loc(src) { return src.split('\n').filter((l) => l.trim()).length; }

export function map(root, { log = console.log } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` e `kb resume` primeiro.');
  const files = walk(root, { exclude: cfg.exclude });
  const fileSet = new Set(files);
  const resolve = makeResolver(fileSet, cfg);
  const commit = headCommit(root);

  const mods = Object.fromEntries(cfg.modules.map((m) => [m.slug, {
    slug: m.slug, name: m.name, description: m.description || '', paths: m.paths,
    files: [], loc: 0, dependsOn: {}, usedBy: {}, external: {}, screens: [], tests: [], e2e: [],
  }]));
  const orphan = [];
  const fileInfo = {};

  for (const f of files) {
    const mod = moduleOf(cfg, f);
    const isTest = matchAny(f, TEST_GLOBS);
    const isE2E = matchAny(f, E2E_GLOBS) && /\.ya?ml$/.test(f);
    if (!CODE_EXT.test(f) && !isE2E) continue;
    const src = readText(root, f) || '';
    fileInfo[f] = { module: mod, loc: loc(src), test: isTest, e2e: isE2E };
    if (isE2E) { fileInfo[f].maestro = parseMaestro(src); continue; }
    if (!mod) { orphan.push(f); continue; }
    const m = mods[mod];
    m.files.push(f);
    m.loc += fileInfo[f].loc;
    if (isTest) { m.tests.push(f); continue; }
    for (const s of findScreens(f, src)) m.screens.push({ ...s, arquivo: f });
    for (const spec of extractImports(f, src)) {
      const target = resolve(f, spec);
      if (target) {
        const tm = moduleOf(cfg, target);
        if (tm && tm !== mod) { m.dependsOn[tm] = (m.dependsOn[tm] || 0) + 1; mods[tm].usedBy[mod] = (mods[tm].usedBy[mod] || 0) + 1; }
      } else if (!spec.startsWith('.')) {
        const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        m.external[pkg] = (m.external[pkg] || 0) + 1;
      }
    }
  }

  // Ligar fluxos e2e aos módulos: pelo caminho do fluxo ou por texto/tela citados no fluxo.
  const e2eFlows = Object.entries(fileInfo).filter(([, i]) => i.e2e);
  for (const [f, info] of e2eFlows) {
    const flowText = [f, info.maestro.flowName, ...info.maestro.hits].join(' ').toLowerCase();
    for (const m of Object.values(mods)) {
      const keys = [m.slug, m.name, ...m.screens.map((s) => s.tela)].map((k) => String(k).toLowerCase().replace(/screen|page$/, '')).filter((k) => k.length >= 4);
      if (keys.some((k) => flowText.includes(k))) m.e2e.push({ fluxo: f, nome: info.maestro.flowName || null });
    }
  }

  const index = {
    commit, generatedAt: new Date().toISOString(),
    modules: Object.values(mods).map((m) => ({ ...m, files: m.files, mainFiles: mainFiles(m, fileInfo) })),
    orphanFiles: orphan,
    e2eFlows: e2eFlows.map(([f, i]) => ({ arquivo: f, nome: i.maestro.flowName || null })),
  };
  writeJSON(path.join(p.generated, 'index.json'), index);
  writeFile(path.join(p.generated, 'repo-map.md'), renderRepoMap(cfg, index));
  writeFile(path.join(p.generated, 'telas.md'), renderScreens(index));
  writeFile(path.join(p.generated, 'testes-map.md'), renderTests(index));
  writeFile(path.join(p.docs, 'INDEX.md'), renderIndex(cfg, index, p));
  for (const m of cfg.modules) writeFile(path.join(p.rules, `kb-${m.slug}.md`), renderRule(m));

  log(`Mapa gerado: ${index.modules.length} módulos, ${files.length} arquivos, ${orphan.length} sem módulo, ${e2eFlows.length} fluxos e2e.`);
  if (orphan.length) log(`  Arquivos fora de qualquer módulo aparecem em repo-map.md. Ajuste os globs em .kb/config.json se preciso.`);
  return index;
}

// Arquivos principais: entradas, telas e os maiores, até 12.
function mainFiles(m, info) {
  const score = (f) => (/(index|main|app|router|routes|navigation|store|service|api|repository)\.[^/]+$/i.test(f) ? 3 : 0)
    + (m.screens.some((s) => s.arquivo === f) ? 2 : 0) + Math.min(3, (info[f]?.loc || 0) / 200);
  return m.files.filter((f) => !m.tests.includes(f)).sort((a, b) => score(b) - score(a)).slice(0, 12);
}

const top = (obj, n = 8) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);

function renderRepoMap(cfg, index) {
  const s = cfg.stack || {};
  const rows = index.modules.map((m) => `| [${m.name}](../modules/${m.slug}.md) | ${m.files.length - m.tests.length} | ${m.tests.length} | ${m.loc} | ${top(m.dependsOn).map(([k]) => k).join(', ') || '—'} | ${top(m.usedBy).map(([k]) => k).join(', ') || '—'} |`);
  return `<!-- gerado por kb map no commit ${index.commit} — não edite à mão -->
# Mapa do repositório

**Stack:** ${s.resumo || '—'}
${s.comandos ? `\n**Comandos:** instalar \`${s.comandos.instalar || '?'}\` · rodar \`${s.comandos.rodar || '?'}\` · testar \`${s.comandos.testar || '?'}\` · lint \`${s.comandos.lint || '?'}\`\n` : ''}
## Módulos

| Módulo | Arquivos | Testes | Linhas | Depende de | Usado por |
|---|---|---|---|---|---|
${rows.join('\n')}

## Arquivos principais por módulo

${index.modules.map((m) => `### ${m.name}\n${m.description ? `${m.description}\n\n` : ''}Globs: ${m.paths.map((g) => `\`${g}\``).join(', ')}\n\n${m.mainFiles.map((f) => `- \`${f}\``).join('\n') || '- (nenhum arquivo casou)'}\n\nPacotes externos mais usados: ${top(m.external, 10).map(([k]) => `\`${k}\``).join(', ') || '—'}\n`).join('\n')}
${index.orphanFiles.length ? `## Fora de qualquer módulo (${index.orphanFiles.length})\n\n${index.orphanFiles.slice(0, 80).map((f) => `- \`${f}\``).join('\n')}${index.orphanFiles.length > 80 ? '\n- …' : ''}\n` : ''}`;
}

function renderScreens(index) {
  const rows = index.modules.flatMap((m) => m.screens.map((s) => `| ${s.tela} | ${m.name} | \`${s.arquivo}\` | ${s.como} |`));
  return `<!-- gerado por kb map no commit ${index.commit} — heurístico, confira no código -->
# Telas e rotas

| Tela ou rota | Módulo | Arquivo | Encontrada por |
|---|---|---|---|
${rows.join('\n') || '| — | — | — | nenhuma encontrada pelas heurísticas |'}
`;
}

function renderTests(index) {
  return `<!-- gerado por kb map no commit ${index.commit} — ligação de fluxos e2e é heurística -->
# Testes por módulo

| Módulo | Testes unitários/integração | Fluxos e2e ligados |
|---|---|---|
${index.modules.map((m) => `| ${m.name} | ${m.tests.length} | ${m.e2e.length} |`).join('\n')}

${index.modules.map((m) => `## ${m.name}\n\n${m.tests.length ? m.tests.slice(0, 30).map((f) => `- \`${f}\``).join('\n') : '- sem testes no módulo'}\n${m.e2e.length ? `\nFluxos e2e:\n${m.e2e.map((e) => `- \`${e.fluxo}\`${e.nome ? ` — ${e.nome}` : ''}`).join('\n')}\n` : ''}`).join('\n')}
## Todos os fluxos e2e (${index.e2eFlows.length})

${index.e2eFlows.map((e) => `- \`${e.arquivo}\`${e.nome ? ` — ${e.nome}` : ''}`).join('\n') || '- nenhum encontrado'}
`;
}

function renderIndex(cfg, index, p) {
  const rows = index.modules.map((m) => {
    const fm = readFrontMatter(path.join(p.modules, `${m.slug}.md`));
    const st = !fm ? 'sem doc' : fm.meta.revisado ? 'revisado' : 'rascunho da IA';
    return `| [${m.name}](modules/${m.slug}.md) | ${m.description || ''} | ${st} | ${fm?.meta.score ?? '—'} |`;
  });
  const domainDocs = fs.existsSync(p.domain) ? fs.readdirSync(p.domain).filter((f) => f.endsWith('.md')) : [];
  return `<!-- gerado por kb map — o conteúdo de cada doc é editável, esta tabela não -->
# Base de conhecimento · ${cfg.repoName || ''}

Comece aqui. Para mexer num módulo, leia o doc dele e confirme no código: a base diz **onde olhar e por quê**,
o código é a verdade.

## Módulos

| Módulo | O que é | Estado | Nota dos juízes |
|---|---|---|---|
${rows.join('\n')}

${fs.existsSync(path.join(p.docs, 'visao-geral.md')) ? `**Antes de qualquer demanda, leia a [visão geral](visao-geral.md)**: stack, comandos, arquitetura, funcionalidades,
padrões do repositório e o caminho típico de uma mudança.

` : ''}## Mapas gerados (sem IA, sempre atuais)

- [Mapa do repositório](generated/repo-map.md): módulos, tamanho e dependências
- [Telas e rotas](generated/telas.md)
- [Testes por módulo](generated/testes-map.md)

${(cfg.openQuestions || []).length ? `## Perguntas em aberto\n\nA base foi montada com estas suposições até alguém responder (em \`.kb/perguntas.md\` ou na issue). Depois, rode \`kb resume --all\` de novo.\n\n${cfg.openQuestions.map((q) => `- **${q.id}** ${q.question}${q.assumed ? ` — _suposto:_ ${q.assumed}` : ''}`).join('\n')}\n\n` : ''}${(() => { const ds = listDemands(p.root); return ds.length ? `## Demandas usadas para testar a base

Cada uma foi prevista às cegas só com esta base e comparada com o que o merge mudou ([como ler a nota](AUDIT.md)).

| Demanda | Nota | Análise |
|---|---|---|
${ds.slice().reverse().map((d) => `| ${d.titulo || d.id} (\`${d.commit || ''}\`) | ${d.nota ?? '—'} | ${d.analise ? `[análise](${d.analise})` : '—'} |`).join('\n')}

` : ''; })()}## Domínio

${domainDocs.map((f) => `- [${f.replace(/\.md$/, '')}](domain/${f})`).join('\n') || '- (ainda vazio: glossário e LGPD são criados no `kb resume`)'}
`;
}

function renderRule(m) {
  return `---
paths: ${JSON.stringify(m.paths)}
---
<!-- gerado por kb map -->
Antes de alterar arquivos de **${m.name}**, leia \`docs/kb/modules/${m.slug}.md\` (regras de negócio, armadilhas e como testar)
e \`docs/kb/domain/lgpd.md\` se o módulo tocar dados de pacientes. Se o que você encontrar no código contradizer o doc,
confie no código e avise no PR que o doc precisa ser atualizado.
`;
}
