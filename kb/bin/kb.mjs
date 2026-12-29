#!/usr/bin/env node
// kb — base de conhecimento do código para agentes e QA.
// Uso: node kb/bin/kb.mjs <comando> [--root <repo>] [opções]
import path from 'node:path';
import fs from 'node:fs';
import { discover } from '../stages/discover.mjs';
import { confirm } from '../stages/confirm.mjs';
import { map } from '../stages/map.mjs';
import { synthesize } from '../stages/synthesize.mjs';
import { check, renderCheck, changed } from '../stages/check.mjs';
import { start, resume } from '../stages/flow.mjs';
import { overview } from '../stages/overview.mjs';
import { demand } from '../stages/demand.mjs';
import * as audit from '../lib/audit.mjs';
import { commitAndPush, syncBranch, DEFAULT_BRANCH } from '../lib/gitops.mjs';
import { readJSON } from '../lib/fsutil.mjs';
import { loadConfig, paths } from '../lib/config.mjs';
import { parseAnswers } from '../lib/questions.mjs';

const HELP = `kb — base de conhecimento do código

Fluxo assíncrono (o normal):
  start [--send git | issue | git,issue] [--branch kb/inicial] [--repo dono/repo]
                      descobre a stack e propõe módulos; se houver perguntas, grava .kb/perguntas.md e envia:
                        git   = commit e push na branch (o time edita o arquivo lá, pelo GitHub)
                        issue = abre uma issue (com git, a issue só aponta para o arquivo)
                      e para. Sem perguntas, já monta a base.
  resume [--answers <fonte>] [--push] [--strict] [--all] [--sem-demanda] [--base <ref>]
                      busca as respostas (as que houver) de onde o start mandou, fecha a config,
                      gera mapas, docs dos módulos e a visão geral, e testa a base com a demanda mais recente.
                      --push faz commit e push na mesma branch: no início, a cada módulo e no fim.
                      Se parar no meio, rodar de novo continua dos módulos que faltam.
                      Fontes: git:<branch>[:<arquivo>] · link da issue · link do arquivo no GitHub · caminho.
                      --strict para se faltar resposta; --all reescreve todos os docs (para novas respostas).

Estágios avulsos, em ordem:
  discover            descobre a stack e propõe módulos; grava .kb/perguntas.md        (usa a API, sem código)
  confirm [--answers <fonte>] [--strict]
                      lê as respostas e fecha .kb/config.json                            (usa a API)
  map                 gera docs/kb/generated/*, INDEX.md e .claude/rules/kb-*.md          (sem IA)
  synthesize          escreve/atualiza docs/kb/modules/<modulo>.md                        (usa a API, com código)
      --all | --modules a,b | --missing | --changed <base>..<head>
  overview            escreve docs/kb/visao-geral.md a partir dos docs dos módulos         (usa a API, sem código)
  demand [--base <ref>] [--force]
                      testa a base com o último merge da branch principal, em docs/kb/demandas/<id>/:
                      previsão às cegas, nota contra o diff real e análise do que faltou   (usa a API, com o diff)

Manutenção:
  status              mostra em que estágio o repo está
  check [--strict]    docs velhos ou faltando (--strict sai com erro se houver)
  changed <base>..<head> [--github-output]   módulos tocados num intervalo de commits

Opções gerais:
  --root <pasta>      repositório-alvo (padrão: pasta atual)

Toda execução de start, resume e demand grava a auditoria em docs/kb/AUDIT.md e .kb/audit/<id>.json (quem, quando,
parâmetros, pastas varridas, estrutura, commits e pushes), que vai junto nos commits do kb.

Variáveis: KB_BACKEND (api ou claude-code; sem ela, api se houver ANTHROPIC_API_KEY, senão o login do Claude Code),
ANTHROPIC_API_KEY, KB_MODEL (padrão na API: claude-sonnet-5-6; no Claude Code, o do login), KB_TIMEOUT_MIN (Claude Code,
por chamada, padrão 20), GITHUB_TOKEN ou GH_TOKEN (abrir issue e ler links privados), KB_DRY_RUN=1 (só grava os prompts
em .kb/prompts/ para auditoria, sem chamar a API), KB_MAX_CHARS (código por módulo, padrão 160000).`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[k] = next; i++; } else args[k] = true;
    } else args._.push(a);
  }
  return args;
}

function range(s) {
  if (!s || typeof s !== 'string' || !s.includes('..')) throw new Error('Informe o intervalo como <base>..<head>.');
  const [base, head] = s.split('..');
  return { base, head: head || 'HEAD' };
}

function status(root) {
  const cfg = loadConfig(root);
  const p = paths(root);
  if (!cfg) return { stage: 'discover', msg: 'Nada feito ainda. Próximo: `kb start`.' };
  if (cfg.status === 'aguardando_respostas') {
    const pending = (parseAnswers(p.questions) || []).filter((a) => !a.answered);
    return pending.length
      ? { stage: 'answers', msg: `${pending.length} pergunta(s) sem resposta em .kb/perguntas.md (ou na issue). Quando quiser: \`kb resume --answers <fonte>\`.` }
      : { stage: 'confirm', msg: 'Perguntas respondidas. Próximo: `kb resume`.' };
  }
  if (!fs.existsSync(path.join(p.generated, 'index.json'))) return { stage: 'map', msg: 'Config pronta. Próximo: `kb map`.' };
  const missing = cfg.modules.filter((m) => !fs.existsSync(path.join(p.modules, `${m.slug}.md`)));
  if (missing.length) return { stage: 'synthesize', msg: `${missing.length} módulo(s) sem doc. Próximo: \`kb synthesize --missing\`.` };
  return { stage: 'done', msg: 'Base completa. Mantenha com `kb check` e o GitHub Action.' };
}

// Parâmetros que entram na auditoria: os flags, sem a pasta.
const PARAM_KEYS = ['send', 'branch', 'repo', 'answers', 'push', 'strict', 'all', 'sem-demanda', 'base', 'force', 'modules', 'missing', 'changed'];

async function audited(root, cmd, args, fn) {
  const params = Object.fromEntries(PARAM_KEYS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
  const pushes = (cmd === 'start' && String(args.send || '').includes('git')) || (cmd === 'resume' && args.push);
  const branch = typeof args.branch === 'string' ? args.branch : readJSON(`${root}/.kb/pendente.json`)?.git?.branch || DEFAULT_BRANCH;
  // No resume, a branch local primeiro fica igual à remota (o time pode ter respondido lá).
  if (cmd === 'resume' && args.push) syncBranch(root, branch);
  audit.begin(root, { command: cmd, argv: process.argv.slice(2), params });
  const checkpoint = (msg) => {
    if (!pushes) return;
    audit.save(root);
    try { commitAndPush(root, { branch, message: msg }); } catch (e) { console.error(`kb: aviso: ${e.message}`); }
  };
  const id = audit.run().id;
  // Commit e push logo no início: quem acompanha vê no repositório que rodou, quando e com que parâmetros.
  checkpoint(`kb: início da execução ${id} (${cmd})`);
  const onSignal = (sig) => {
    audit.note(`interrompida (${sig})`);
    audit.finish(root, 'interrompida');
    checkpoint(`kb: execução ${id} interrompida`);
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const r = await fn();
    audit.finish(root, r?.pending ? 'parada esperando respostas' : r?.dryRun ? 'dry-run' : 'concluída');
    checkpoint(`kb: fim da execução ${id} (${cmd})`);
    return r;
  } catch (e) {
    audit.note(`erro: ${e.message}`);
    audit.finish(root, 'falhou', e);
    checkpoint(`kb: execução ${id} falhou`);
    throw e;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const root = path.resolve(args.root || process.cwd());
  if (!cmd || cmd === 'help' || args.help) { console.log(HELP); return; }
  const str = (k) => (typeof args[k] === 'string' ? args[k] : undefined);

  switch (cmd) {
    case 'discover': await discover(root); break;
    case 'start': await audited(root, cmd, args, () => start(root, { send: args.send || 'none', repo: args.repo, branch: str('branch'), noDemand: !!args['sem-demanda'], base: str('base') })); break;
    case 'resume': await audited(root, cmd, args, () => resume(root, { answers: str('answers'), strict: !!args.strict, all: !!args.all, push: !!args.push, branch: str('branch'), noDemand: !!args['sem-demanda'], base: str('base') })); break;
    case 'demand': await audited(root, cmd, args, async () => { const r = await demand(root, { base: str('base'), force: !!args.force }); map(root, { log: () => {} }); return r; }); break;
    case 'overview': await overview(root); map(root, { log: () => {} }); break;
    case 'confirm': await confirm(root, { answers: typeof args.answers === 'string' ? args.answers : undefined, strict: !!args.strict }); break;
    case 'map': map(root); break;
    case 'synthesize': {
      let modules;
      if (args.modules) modules = String(args.modules).split(',').map((s) => s.trim()).filter(Boolean);
      if (args.changed) { const r = changed(root, ...Object.values(range(args.changed))); modules = r.modules; }
      if (!args.all && !modules && !args.missing) throw new Error('Diga quais: --all, --missing, --modules a,b ou --changed base..head.');
      if (modules && !modules.length) { console.log('Nenhum módulo tocado: nada a sintetizar.'); break; }
      await synthesize(root, { modules, onlyMissing: !!args.missing });
      map(root); // atualiza o INDEX com o estado dos docs
      break;
    }
    case 'status': console.log(status(root).msg); break;
    case 'check': {
      const report = check(root);
      console.log(renderCheck(report));
      if (args.strict && report.some((r) => ['desatualizado', 'sem_doc'].includes(r.state))) process.exitCode = 1;
      break;
    }
    case 'changed': {
      const r = changed(root, ...Object.values(range(args._[1])));
      const list = r.modules.join(',');
      if (args['github-output'] && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `modules=${list}\nall=${r.all}\n`);
      console.log(list);
      break;
    }
    default: console.error(`Comando desconhecido: ${cmd}\n`); console.log(HELP); process.exitCode = 2;
  }
}

main().catch((e) => { console.error(`kb: ${e.message}`); process.exitCode = 1; });
