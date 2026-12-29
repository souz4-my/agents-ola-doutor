// Estágio 6 · demanda mais recente: testa se a base basta para fazer uma demanda sem perguntar nada.
// Pega o último merge na branch principal e, numa pasta separada da base (docs/kb/demandas/<data>-<sha>/):
//   1. previsao.json   → às cegas: a IA lê só a base e o título/descrição do PR e diz onde mexeria e como
//   2. pontuacao.json  → o kb compara a previsão com o que o merge mudou de verdade (sem IA), nota de 0 a 100
//   3. contexto.md     → o que a demanda mudou (commits e arquivos), escrito só depois da previsão
//   4. analise.md      → a IA lê a base, o diff e a previsão e diz o que a demanda fez, como, e o que faltou na base
// A base geral não muda aqui: as lacunas ficam na análise, para o time decidir o que entra.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJSON, writeJSON, writeFile, matchAny, slug, ALWAYS_EXCLUDE } from '../lib/fsutil.mjs';
import { paths, loadConfig, moduleOf, isSensitive, readFrontMatter, writeFrontMatter } from '../lib/config.mjs';
import { ask, parseJSON, DryRun, modelLabel } from '../lib/claude.mjs';
import { redact } from '../lib/redact.mjs';
import { note } from '../lib/audit.mjs';

const MAX_CHARS = Number(process.env.KB_MAX_CHARS || 160_000);
const KB_ONLY = (f) => f.startsWith('docs/kb/') || f.startsWith('.kb/') || f.startsWith('.claude/rules/');

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
const tryGit = (root, args) => { try { return git(root, args); } catch { return null; } };

export function defaultBranchRef(root) {
  const head = tryGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  for (const b of ['origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop']) if (tryGit(root, ['rev-parse', '--verify', '--quiet', b])) return b;
  return 'HEAD';
}

const changedOf = (root, from, to) => (tryGit(root, ['diff', '--name-only', '-M', from, to]) || '').split('\n').filter(Boolean);

// Último merge da branch principal que mexeu em código (não só na base). Sem merges (squash), o último commit com
// "(#123)" no título; sem isso, o último commit da branch.
export function lastDemand(root, base = defaultBranchRef(root)) {
  const merges = (tryGit(root, ['log', '--first-parent', '--merges', '-n', '30', '--format=%H', base]) || '').split('\n').filter(Boolean);
  for (const sha of merges) {
    const files = changedOf(root, `${sha}^1`, sha).filter((f) => !KB_ONLY(f));
    if (files.length) return describe(root, sha, `${sha}^1`, 'merge', base);
  }
  const squash = (tryGit(root, ['log', '--first-parent', '-n', '50', '--format=%H%x09%s', base]) || '').split('\n').filter(Boolean);
  for (const line of squash) {
    const [sha, subject] = line.split('\t');
    if (!/\(#\d+\)|Merge pull request|Merged in/.test(subject)) continue;
    if (changedOf(root, `${sha}^`, sha).some((f) => !KB_ONLY(f))) return describe(root, sha, `${sha}^`, 'squash', base);
  }
  const tip = tryGit(root, ['rev-parse', base]);
  if (!tip || !tryGit(root, ['rev-parse', '--verify', '--quiet', `${tip}^`])) return null;
  return describe(root, tip, `${tip}^`, 'commit', base);
}

function describe(root, sha, parent, kind, base) {
  const [date, subject, ...body] = git(root, ['show', '-s', '--format=%cs%n%s%n%b', sha]).split('\n');
  const commits = kind === 'merge' ? (tryGit(root, ['log', '--format=%h %s', `${parent}..${sha}^2`]) || '').split('\n').filter(Boolean) : [`${sha.slice(0, 7)} ${subject}`];
  const numstat = (tryGit(root, ['diff', '--numstat', '-M', parent, sha]) || '').split('\n').filter(Boolean).map((l) => {
    const [add, del, ...f] = l.split('\t');
    const file = f.join('\t').replace(/^(.*)\{(.*) => (.*)\}(.*)$/, '$1$3$4').replace(/^.* => /, '');
    return { file, add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) };
  });
  const pr = (subject.match(/#(\d+)/) || [])[1] || null;
  // No merge do GitHub, o título do PR vem na primeira linha do corpo.
  const bodyTxt = body.join('\n').trim();
  const title = kind === 'merge' && /^Merge pull request/.test(subject) && bodyTxt ? bodyTxt.split('\n')[0] : subject;
  return {
    id: `${date}-${sha.slice(0, 7)}`, sha, short: sha.slice(0, 12), parent, kind, base, date, subject, title, pr,
    description: kind === 'merge' && title !== subject ? bodyTxt.split('\n').slice(1).join('\n').trim() : bodyTxt,
    commits, files: numstat.filter((f) => !KB_ONLY(f.file) && !matchAny(f.file, ALWAYS_EXCLUDE)),
    added: (tryGit(root, ['diff', '--name-only', '--diff-filter=A', parent, sha]) || '').split('\n').filter(Boolean),
  };
}

// O que a base tem, para os dois pedidos. Nunca inclui docs/kb/demandas (mostraria a resposta).
// A base foi gerada do código atual, que já tem a demanda. Para a previsão não "colar", as linhas da base que citam
// arquivos criados pela demanda (caminho ou nome) são tiradas dela (hide).
function kbContext(root, budget, hide = []) {
  const keys = [...new Set(hide.flatMap((f) => [f, path.posix.basename(f).replace(/\.[^.]+$/, '')]))].filter((k) => k.length >= 4);
  const clean = (txt) => (keys.length ? txt.split('\n').filter((l) => !keys.some((k) => l.includes(k))).join('\n') : txt);
  const p = paths(root);
  const files = [];
  const add = (rel) => { const f = path.join(root, rel); if (fs.existsSync(f)) files.push(rel); };
  add('docs/kb/INDEX.md');
  add('docs/kb/visao-geral.md');
  add('docs/kb/generated/repo-map.md');
  add('docs/kb/generated/telas.md');
  add('docs/kb/generated/testes-map.md');
  if (fs.existsSync(p.modules)) for (const f of fs.readdirSync(p.modules).sort()) if (f.endsWith('.md')) add(`docs/kb/modules/${f}`);
  if (fs.existsSync(p.domain)) for (const f of fs.readdirSync(p.domain).sort()) if (f.endsWith('.md')) add(`docs/kb/domain/${f}`);
  const parts = [];
  let used = 0;
  for (const rel of files) {
    const txt = clean(fs.readFileSync(path.join(root, rel), 'utf8'));
    const room = budget - used;
    if (room < 2000) { parts.push(`\n### ${rel}\n(não coube)`); continue; }
    const cut = txt.length > room ? txt.slice(0, room) + '\n… (cortado)' : txt;
    parts.push(`\n### ${rel}\n${cut}`);
    used += cut.length;
  }
  return { text: parts.join('\n'), files };
}

const norm = (s) => String(s || '').replace(/^\.?\//, '').replace(/\*+.*$/, '').replace(/\/+$/, '');
const pct = (a, b) => (b ? Math.round((100 * a) / b) : null);

export function score(cfg, demand, pred) {
  const real = demand.files.map((f) => f.file);
  const realMods = [...new Set(real.map((f) => moduleOf(cfg, f)).filter(Boolean))];
  const predMods = new Set((pred.modulos || []).map((m) => slug(m)));
  const predFiles = new Set((pred.arquivos || []).map(norm));
  const predDirs = [...new Set([...(pred.pastas || []).map(norm), ...[...predFiles].map((f) => path.posix.dirname(f))])].filter((d) => d && d !== '.');
  const fileHits = real.filter((f) => predFiles.has(f));
  const dirHits = real.filter((f) => predDirs.some((d) => f === d || f.startsWith(d + '/')));
  const modHits = realMods.filter((m) => predMods.has(m));
  const r = {
    commit: demand.short, titulo: demand.title, arquivos_reais: real.length, modulos_reais: realMods,
    acerto_modulos: pct(modHits.length, realMods.length), acerto_pasta: pct(dirHits.length, real.length), acerto_arquivo: pct(fileHits.length, real.length),
    previstos_que_nao_mudaram: [...predFiles].filter((f) => !real.includes(f)),
    reais_nao_previstos: real.filter((f) => !dirHits.includes(f)),
    confianca_da_previsao: pred.confianca || null,
  };
  const parts = [[r.acerto_modulos, 0.4], [r.acerto_pasta, 0.4], [r.acerto_arquivo, 0.2]].filter(([v]) => v != null);
  const w = parts.reduce((s, [, k]) => s + k, 0);
  r.nota = w ? Math.round(parts.reduce((s, [v, k]) => s + v * k, 0) / w) : null;
  r.como_ler = 'Nota = 40% módulos certos + 40% arquivos na pasta certa + 20% arquivo exato, contra o que o merge mudou de verdade.';
  return r;
}

const PRED_SYSTEM = `Você é um agente de código que vai começar uma demanda num repositório que nunca viu. Você não tem acesso
ao código: só à base de conhecimento do time e ao título e à descrição da demanda. O objetivo é medir se a base basta.
Responda em português do Brasil, só com um objeto JSON válido. Se a base não disser onde fica algo, diga isso em
"o_que_faltou_na_base" em vez de chutar com confiança.`;

const ANALYSIS_SYSTEM = `Você avalia se a base de conhecimento de um repositório bastou para uma demanda já feita.
Recebe a base, a demanda (título, descrição, commits e diff), o que um agente previu só com a base e a pontuação.
Escreva em português do Brasil, direto, citando arquivos. Nunca copie dados pessoais, de saúde ou segredos.
Devolva só o markdown do corpo, começando por "# <título da demanda>", sem front-matter.

Seções, nesta ordem:
# <título>
## O que a demanda fez     (para o usuário ou para o sistema, em 2 a 5 frases)
## Como foi feita          (módulos e arquivos, a abordagem, padrões seguidos, testes incluídos)
## O que a base previa     (resumo da previsão às cegas)
## O que a base acertou
## O que faltou na base    (lista: cada lacuna com o doc onde deveria estar e o texto sugerido em uma ou duas frases)
## Nota de suficiência     (repita a nota e diga, em uma frase, se um agente faria esta demanda só com a base)`;

function diffText(root, cfg, demand, budget) {
  const files = demand.files.map((f) => f.file).filter((f) => !isSensitive(cfg, f));
  const skipped = demand.files.map((f) => f.file).filter((f) => isSensitive(cfg, f));
  if (!files.length) return { text: '', skipped };
  let d = tryGit(root, ['diff', '-M', '--unified=3', demand.parent, demand.sha, '--', ...files]) || '';
  if (d.length > budget) d = d.slice(0, budget) + '\n… (diff cortado pelo kb)';
  return { text: d, skipped };
}

export async function demand(root, { base, force = false, log = console.log } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` e `kb resume` primeiro.');
  const d = lastDemand(root, base || defaultBranchRef(root));
  if (!d) { log('Demanda: não achei um merge nem um commit de código na branch principal para testar a base.'); note('demanda: nenhum merge encontrado'); return { none: true }; }
  const dir = path.join(p.docs, 'demandas', d.id);
  const prev = readJSON(path.join(dir, 'pontuacao.json'));
  if (prev && !force) { log(`Demanda ${d.id} (${d.title}) já analisada: nota ${prev.nota ?? '—'}. Use --force para refazer.`); return { id: d.id, score: prev, skipped: true }; }
  log(`Demanda mais recente: ${d.title} (${d.kind} ${d.short} em ${d.base}, ${d.files.length} arquivos).`);
  note(`demanda: ${d.kind} ${d.short} "${d.title}" (${d.files.length} arquivos)`);

  // 1. Às cegas.
  const kb = kbContext(root, Math.floor(MAX_CHARS * 0.75), d.added);
  const predPrompt = `Base de conhecimento:
${kb.text}

Demanda:
- Título: ${d.title}
- Descrição: ${d.description || '(sem descrição)'}

Devolva:
{
  "modulos": ["slug dos módulos da base onde a mudança acontece"],
  "arquivos": ["caminhos relativos à raiz que você mudaria ou criaria"],
  "pastas": ["pastas onde a mudança acontece"],
  "abordagem": "como você faria, em 3 a 6 frases",
  "docs_usados": ["docs da base que te levaram até lá"],
  "o_que_faltou_na_base": ["o que você precisaria saber e a base não diz"],
  "confianca": "alta|media|baixa"
}
Os slugs dos módulos são: ${cfg.modules.map((m) => m.slug).join(', ')}.`;
  let pred;
  try {
    const r = await ask({ system: PRED_SYSTEM, prompt: redact(predPrompt).text, maxTokens: 4000, label: `demanda-previsao-${d.id}`, root });
    pred = parseJSON(r.text);
  } catch (e) {
    if (e instanceof DryRun) { log(`- demanda: prompt gravado em ${e.message}`); return { dryRun: e.message }; }
    throw e;
  }
  writeJSON(path.join(dir, 'previsao.json'), { ...pred, base_lida: kb.files, gerado_em: new Date().toISOString(), gerado_por: modelLabel() });

  // 2. Nota, sem IA.
  const sc = score(cfg, d, pred);
  sc.arquivos_criados_escondidos = d.added.length;
  if (d.added.length) sc.observacao = `A base foi gerada do código atual, que já inclui esta demanda. Os ${d.added.length} arquivo(s) criados por ela foram tirados do que a previsão leu; os arquivos alterados continuam citados na base, o que deixa a nota um pouco otimista.`;
  writeJSON(path.join(dir, 'pontuacao.json'), sc);
  log(`  previsão às cegas: nota ${sc.nota ?? '—'} (módulos ${sc.acerto_modulos ?? '—'}%, pasta ${sc.acerto_pasta ?? '—'}%, arquivo ${sc.acerto_arquivo ?? '—'}%).`);
  note(`demanda: nota ${sc.nota ?? '—'} da base`);

  // 3. O que mudou de verdade (só agora vai para o disco).
  writeFile(path.join(dir, 'contexto.md'), `<!-- gerado pelo kb demand -->
# ${d.title}

- **Commit:** \`${d.short}\` (${d.kind} em \`${d.base}\`, ${d.date})${d.pr ? ` · PR #${d.pr}` : ''}
- **Arquivos de código mudados:** ${d.files.length}

${d.description ? `## Descrição\n\n${d.description}\n\n` : ''}## Commits

${d.commits.map((c) => `- ${c}`).join('\n') || '- (um só)'}

## Arquivos

| Arquivo | Módulo | + | − |
|---|---|---|---|
${d.files.map((f) => `| \`${f.file}\` | ${moduleOf(cfg, f.file) || 'fora de módulo'} | ${f.add ?? 'bin'} | ${f.del ?? 'bin'} |`).join('\n')}
`);

  // 4. Análise.
  const diff = diffText(root, cfg, d, Math.floor(MAX_CHARS * 0.5));
  const kbShort = kbContext(root, Math.floor(MAX_CHARS * 0.4));
  const anPrompt = `Base de conhecimento:
${kbShort.text}

Demanda: ${d.title}${d.pr ? ` (PR #${d.pr})` : ''}
Descrição: ${d.description || '(sem descrição)'}
Commits:
${d.commits.map((c) => `- ${c}`).join('\n')}

Arquivos mudados (módulo):
${d.files.map((f) => `- ${f.file} (${moduleOf(cfg, f.file) || 'fora de módulo'}) +${f.add ?? '?'} −${f.del ?? '?'}`).join('\n')}

Diff:
\`\`\`diff
${diff.text}
\`\`\`
${diff.skipped.length ? `\nArquivos sensíveis fora do diff (não invente o conteúdo): ${diff.skipped.join(', ')}` : ''}

Previsão às cegas:
\`\`\`json
${JSON.stringify(pred, null, 2)}
\`\`\`

Pontuação:
\`\`\`json
${JSON.stringify(sc, null, 2)}
\`\`\``;
  let body;
  try {
    const r = await ask({ system: ANALYSIS_SYSTEM, prompt: redact(anPrompt).text, maxTokens: 6000, label: `demanda-analise-${d.id}`, root });
    body = r.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1');
  } catch (e) {
    if (e instanceof DryRun) { log(`- demanda: prompt gravado em ${e.message}`); return { dryRun: e.message, score: sc }; }
    throw e;
  }
  const meta = { demanda: d.title, commit: d.short, nota: sc.nota, gerado_em: new Date().toISOString().slice(0, 10), gerado_por: modelLabel(), revisado: false };
  writeFile(path.join(dir, 'analise.md'), writeFrontMatter(meta) + '\n' + body + '\n');
  log(`  análise em docs/kb/demandas/${d.id}/analise.md`);
  return { id: d.id, score: sc };
}

// Para o INDEX e a auditoria.
export function listDemands(root) {
  const d = path.join(paths(root).docs, 'demandas');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).sort().map((id) => ({ id, ...readJSON(path.join(d, id, 'pontuacao.json'), {}), analise: readFrontMatter(path.join(d, id, 'analise.md')) ? `demandas/${id}/analise.md` : null }));
}
