// Fluxo assíncrono, sem ninguém olhando o terminal:
//   kb start [--send git,issue]
//       descobre; se houver perguntas, grava .kb/perguntas.md e envia:
//         git   → commit e push numa branch (padrão kb/inicial); o time edita o arquivo lá mesmo, pelo GitHub
//         issue → abre uma issue (com as perguntas, ou com o link do arquivo se também for por git)
//       e para. Se não houver perguntas, segue direto para o resume.
//   kb resume [--answers <fonte>] [--push]
//       busca as respostas (por padrão, de onde o start mandou), fecha a config, gera mapas e docs;
//       com --push, faz commit e push da base na mesma branch.
import fs from 'node:fs';
import path from 'node:path';
import { discover } from './discover.mjs';
import { confirm } from './confirm.mjs';
import { map } from './map.mjs';
import { synthesize } from './synthesize.mjs';
import { check, renderCheck } from './check.mjs';
import { overview } from './overview.mjs';
import { demand } from './demand.mjs';
import { note, save as saveAudit } from '../lib/audit.mjs';
import { paths, loadConfig } from '../lib/config.mjs';
import { writeJSON, readJSON } from '../lib/fsutil.mjs';
import { repoSlug, createIssue } from '../lib/github.mjs';
import { commitAndPush, githubEditUrl, syncBranch, DEFAULT_BRANCH } from '../lib/gitops.mjs';

const pendingFile = (root) => path.join(root, '.kb', 'pendente.json');
const QFILE = '.kb/perguntas.md';

function summary(lines) {
  const md = lines.filter((l) => l != null).join('\n') + '\n';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  return md;
}

export async function start(root, { send = 'none', repo, branch = DEFAULT_BRANCH, noDemand = false, base, log = console.log } = {}) {
  const channels = new Set(String(send).split(',').map((s) => s.trim()).filter((s) => s && s !== 'none'));
  for (const c of channels) if (!['git', 'issue'].includes(c)) throw new Error(`--send aceita git, issue ou git,issue (veio "${c}").`);
  const slugRepo = repoSlug(root, repo);
  const editUrl = channels.has('git') ? githubEditUrl(slugRepo, branch, QFILE) : null;

  const resumeHint = channels.has('git')
    ? `kb resume      # busca este arquivo em origin/${branch}`
    : 'kb resume --answers <link da issue, link do arquivo no GitHub ou caminho local>';
  const r = await discover(root, { resumeHint, branch: channels.has('git') ? branch : undefined, log });
  if (r.dryRun) return r;
  const questions = r.questions || [];

  if (!questions.length) {
    log('A descoberta não gerou perguntas: seguindo direto para a base inicial.');
    return resume(root, { push: channels.has('git'), branch, noDemand, base, log });
  }

  const pending = {
    createdAt: new Date().toISOString(),
    questions: questions.length,
    file: QFILE,
    git: channels.has('git') ? { branch, file: QFILE, editUrl } : null,
    issue: null,
  };

  // Primeiro o git: assim a issue já pode apontar para o arquivo na branch.
  if (channels.has('git')) {
    writeJSON(pendingFile(root), pending);
    const sha = commitAndPush(root, { branch, message: `kb: ${questions.length} perguntas para montar a base de conhecimento` });
    log(`Perguntas publicadas em origin/${branch}${sha ? ` (commit ${sha})` : ''}.`);
    if (editUrl) log(`Para responder pelo GitHub: ${editUrl}`);
  }

  if (channels.has('issue')) {
    if (!slugRepo) throw new Error('Não sei em que repositório abrir a issue: use --repo dono/repo.');
    const body = channels.has('git')
      ? `O kb gerou ${questions.length} perguntas para montar a base de conhecimento do código.\n\n` +
        `**Responda editando o arquivo na branch \`${branch}\`:** ${editUrl || `\`${QFILE}\` na branch \`${branch}\``}\n\n` +
        'Troque "(preencher)" pela resposta e faça commit direto na branch. Não precisa responder tudo: ' +
        'o que ficar sem resposta vira pergunta em aberto na base.\n\nQuando estiver bom, feche esta issue.'
      : fs.readFileSync(paths(root).questions, 'utf8');
    const issue = await createIssue(slugRepo, { title: `kb: ${questions.length} perguntas para montar a base de conhecimento`, body, labels: ['kb'] });
    pending.issue = issue.url;
    log(`Issue aberta: ${issue.url}`);
  }

  pending.next = pending.git ? 'kb resume' : `kb resume --answers ${pending.issue || QFILE}`;
  writeJSON(pendingFile(root), pending);
  if (channels.has('git') && pending.issue) commitAndPush(root, { branch, message: 'kb: registra a issue das perguntas' });

  summary([
    '## kb start',
    '',
    `${questions.length} perguntas geradas em \`${QFILE}\`.`,
    pending.git ? `- No repositório: \`origin/${branch}\`${editUrl ? ` · [editar no GitHub](${editUrl})` : ''}` : null,
    pending.issue ? `- Na issue: ${pending.issue}` : null,
    '',
    `Quando houver respostas (não precisam ser todas): \`${pending.next}\``,
  ]);
  log(`Perguntas prontas. Para continuar depois: ${pending.next}`);
  return { pending };
}

export async function resume(root, { answers, strict = false, all = false, push = false, branch, noDemand = false, base, log = console.log } = {}) {
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` primeiro.');
  const pending = readJSON(pendingFile(root));
  const targetBranch = branch || pending?.git?.branch || DEFAULT_BRANCH;
  if (push) syncBranch(root, targetBranch); // traz as respostas commitadas pelo time antes de gerar

  // De onde vêm as respostas: --answers, depois o que o start registrou, depois o arquivo local.
  let src = answers;
  if (!src && pending?.git) src = `git:${pending.git.branch}:${pending.git.file}`;
  if (!src && pending?.issue) src = pending.issue;
  if (!src && fs.existsSync(paths(root).questions)) src = QFILE;

  if (src || cfg.status !== 'pronto') {
    const c = await confirm(root, { answers: src || undefined, strict, log });
    if (c.pending || c.dryRun) return c;
  }
  map(root, { log });
  note('mapa gerado; escrevendo os docs dos módulos');
  // A cada módulo, commit e push: quem acompanha vê o andamento e, se parar, o próximo resume continua dali.
  const checkpoint = (msg) => {
    if (!push) return;
    saveAudit(root);
    try { commitAndPush(root, { branch: targetBranch, message: msg }); } catch (e) { log(`Aviso: ${e.message}`); }
  };
  await synthesize(root, { onlyMissing: !all, log, onModule: (m) => { map(root, { log: () => {} }); checkpoint(`kb: doc do módulo ${m.name}`); } });
  map(root, { log: () => {} });
  await overview(root, { log });
  checkpoint('kb: visão geral');
  if (!noDemand) {
    try { await demand(root, { base, log }); } catch (e) { log(`Aviso: a análise da demanda mais recente falhou (${e.message}). A base segue sem ela.`); note(`demanda falhou: ${e.message}`); }
  }
  const index = map(root, { log });
  const report = check(root);
  const done = loadConfig(root);
  try { fs.rmSync(pendingFile(root)); } catch {}

  let pushed = null;
  if (push) {
    saveAudit(root);
    pushed = commitAndPush(root, { branch: targetBranch, message: `kb: base de conhecimento (${index.modules.length} módulos)` });
    log(`Base publicada em origin/${targetBranch}${pushed ? ` (commit ${pushed})` : ' (nada novo para commitar)'}. Abra um PR dessa branch para revisão.`);
  }

  const md = summary([
    '## kb resume · base inicial',
    '',
    `${index.modules.length} módulos documentados. Revise os docs em \`docs/kb/modules/\` e marque \`revisado: true\`.`,
    push ? `Publicada em \`origin/${targetBranch}\`.` : null,
    '',
    renderCheck(report),
    (done.openQuestions || []).length ? `Perguntas ainda em aberto: ${done.openQuestions.map((q) => q.id).join(', ')}. Responda e rode \`kb resume --all\` de novo para atualizar os docs.` : null,
  ]);
  log(md);
  return { report, openQuestions: done.openQuestions || [], pushed };
}
