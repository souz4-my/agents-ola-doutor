// Fluxo assíncrono, sem ninguém olhando o terminal:
//   kb start            → descobre; se houver perguntas, grava .kb/perguntas.md e (opcional) abre issue. Para.
//                         Se não houver perguntas, segue direto para o resume.
//   kb resume --answers → lê as respostas (arquivo, link do GitHub ou issue), fecha a config, gera mapas e docs.
import fs from 'node:fs';
import path from 'node:path';
import { discover } from './discover.mjs';
import { confirm } from './confirm.mjs';
import { map } from './map.mjs';
import { synthesize } from './synthesize.mjs';
import { check, renderCheck } from './check.mjs';
import { paths, loadConfig } from '../lib/config.mjs';
import { writeJSON, readJSON } from '../lib/fsutil.mjs';
import { repoSlug, createIssue } from '../lib/github.mjs';

const pendingFile = (root) => path.join(root, '.kb', 'pendente.json');

function summary(lines) {
  const md = lines.join('\n') + '\n';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  return md;
}

export async function start(root, { send = 'none', repo, log = console.log } = {}) {
  const slugRepo = repoSlug(root, repo);
  const resumeHint = 'kb resume --answers <link desta issue, link do arquivo no GitHub ou caminho local>';
  const r = await discover(root, { resumeHint, log });
  if (r.dryRun) return r;
  const questions = r.questions || [];

  if (!questions.length) {
    log('A descoberta não gerou perguntas: seguindo direto para a base inicial.');
    return resume(root, { log });
  }

  let issue = null;
  if (send === 'issue') {
    if (!slugRepo) throw new Error('Não sei em que repositório abrir a issue: use --repo dono/repo.');
    const body = fs.readFileSync(paths(root).questions, 'utf8');
    issue = await createIssue(slugRepo, {
      title: `kb: ${questions.length} perguntas para montar a base de conhecimento`,
      body,
      labels: ['kb'],
    });
    log(`Issue aberta: ${issue.url}`);
  }
  const pending = {
    createdAt: new Date().toISOString(),
    questions: questions.length,
    file: '.kb/perguntas.md',
    issue: issue?.url || null,
    next: `kb resume --answers ${issue?.url || '.kb/perguntas.md'}`,
  };
  writeJSON(pendingFile(root), pending);
  summary([
    '## kb start',
    '',
    `${questions.length} perguntas geradas em \`.kb/perguntas.md\`${issue ? ` e enviadas na issue ${issue.url}` : ''}.`,
    '',
    `Quando houver respostas (não precisam ser todas): \`${pending.next}\``,
  ]);
  log(`Perguntas prontas. Para continuar depois: ${pending.next}`);
  return { pending };
}

export async function resume(root, { answers, strict = false, all = false, log = console.log } = {}) {
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` primeiro.');
  const src = answers || readJSON(pendingFile(root))?.issue || (fs.existsSync(paths(root).questions) ? '.kb/perguntas.md' : null);

  if (src || cfg.status !== 'pronto') {
    const c = await confirm(root, { answers: src || undefined, strict, log });
    if (c.pending || c.dryRun) return c;
  }
  map(root, { log });
  await synthesize(root, { onlyMissing: !all, log });
  const index = map(root, { log });
  const report = check(root);
  const done = loadConfig(root);
  try { fs.rmSync(pendingFile(root)); } catch {}

  const md = summary([
    '## kb resume · base inicial',
    '',
    `${index.modules.length} módulos documentados. Revise os docs em \`docs/kb/modules/\` e marque \`revisado: true\`.`,
    '',
    renderCheck(report),
    (done.openQuestions || []).length ? `Perguntas ainda em aberto: ${done.openQuestions.map((q) => q.id).join(', ')}. Responda e rode \`kb resume --all\` de novo para atualizar os docs.` : '',
  ]);
  log(md);
  return { report, openQuestions: done.openQuestions || [] };
}
