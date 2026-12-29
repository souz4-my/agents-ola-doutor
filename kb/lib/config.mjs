// Config e estado do kb dentro do repositório-alvo.
//   .kb/config.json        → config versionada (stack, módulos, exclusões, respostas)
//   .kb/perguntas.md       → perguntas para o time responder (versionada)
//   .kb/descoberta.json    → fatos da descoberta (estrutura e contagens, sem código; versionada)
//   .kb/pendente.json      → onde estão as perguntas enquanto se espera resposta
//   docs/kb/               → a base de conhecimento em si
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, matchAny, slug } from './fsutil.mjs';

export const paths = (root) => ({
  root,
  kbDir: path.join(root, '.kb'),
  config: path.join(root, '.kb', 'config.json'),
  questions: path.join(root, '.kb', 'perguntas.md'),
  discovery: path.join(root, '.kb', 'descoberta.json'),
  docs: path.join(root, 'docs', 'kb'),
  generated: path.join(root, 'docs', 'kb', 'generated'),
  modules: path.join(root, 'docs', 'kb', 'modules'),
  domain: path.join(root, 'docs', 'kb', 'domain'),
  rules: path.join(root, '.claude', 'rules'),
});

export function loadConfig(root) {
  const cfg = readJSON(paths(root).config);
  if (!cfg) return null;
  cfg.modules = (cfg.modules || []).map((m) => ({ ...m, slug: m.slug || slug(m.name) }));
  cfg.exclude ||= [];
  cfg.sensitive ||= [];
  return cfg;
}

export function saveConfig(root, cfg) { writeJSON(paths(root).config, cfg); }

// Primeiro módulo cujo glob casa ganha; a ordem na config importa.
export function moduleOf(cfg, rel) {
  for (const m of cfg.modules) if (matchAny(rel, m.paths)) return m.slug;
  return null;
}

export function isSensitive(cfg, rel) { return matchAny(rel, cfg.sensitive); }

// Front-matter simples (chave: valor JSON ou texto) — só o que o kb mesmo escreve.
export function readFrontMatter(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = txt.match(/^---\n([\s\S]*?)\n---\n?/);
  const meta = {};
  if (m) {
    for (const line of m[1].split('\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      try { meta[k] = JSON.parse(v); } catch { meta[k] = v; }
    }
  }
  return { meta, body: m ? txt.slice(m[0].length) : txt };
}

export function writeFrontMatter(meta) {
  // Texto simples vai sem aspas; o que poderia ser lido como número ou booleano (um sha só com dígitos) vai com aspas.
  const bare = (v) => typeof v === 'string' && /^[A-Za-z][\w./@-]*$/.test(v) && !['true', 'false', 'null'].includes(v);
  const lines = Object.entries(meta).map(([k, v]) => `${k}: ${bare(v) ? v : JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n`;
}
