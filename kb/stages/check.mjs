// check: quais docs de módulo estão velhos (o código mudou depois do source_commit) ou faltando.
// changed: quais módulos um intervalo de commits tocou (usado pelo GitHub Action).
import path from 'node:path';
import { paths, loadConfig, moduleOf, readFrontMatter } from '../lib/config.mjs';
import { changedFiles, commitsTouching } from '../lib/git.mjs';

export function check(root) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json.');
  const report = [];
  for (const m of cfg.modules) {
    const fm = readFrontMatter(path.join(p.modules, `${m.slug}.md`));
    if (!fm) { report.push({ slug: m.slug, name: m.name, state: 'sem_doc' }); continue; }
    const commits = commitsTouching(root, fm.meta.source_commit, m.paths.map((g) => `:(glob)${g}`));
    if (commits == null) report.push({ slug: m.slug, name: m.name, state: 'sem_referencia', since: fm.meta.source_commit });
    else if (commits.length) report.push({ slug: m.slug, name: m.name, state: 'desatualizado', since: fm.meta.source_commit, commits });
    else report.push({ slug: m.slug, name: m.name, state: fm.meta.revisado ? 'ok' : 'rascunho', since: fm.meta.source_commit });
  }
  return report;
}

export function renderCheck(report) {
  const icon = { ok: '✅', rascunho: '📝', desatualizado: '⚠️', sem_doc: '❌', sem_referencia: '❔' };
  const label = { ok: 'revisado e atual', rascunho: 'atual, falta revisão humana', desatualizado: 'código mudou depois do doc', sem_doc: 'sem doc', sem_referencia: 'commit de referência não encontrado' };
  return `| Módulo | Estado | Detalhe |\n|---|---|---|\n${report.map((r) => `| ${r.name} | ${icon[r.state]} ${label[r.state]} | ${r.commits ? `${r.commits.length} commit(s) desde \`${r.since}\`` : r.since ? `desde \`${r.since}\`` : ''} |`).join('\n')}\n`;
}

export function changed(root, base, head = 'HEAD') {
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json.');
  const files = changedFiles(root, base, head);
  if (files == null) return { all: true, modules: cfg.modules.map((m) => m.slug), files: [] };
  const mods = new Set();
  for (const f of files) {
    if (f.startsWith('docs/kb/') || f.startsWith('.kb/') || f.startsWith('.claude/rules/kb-')) continue;
    const m = moduleOf(cfg, f);
    if (m) mods.add(m);
  }
  return { all: false, modules: [...mods], files };
}
