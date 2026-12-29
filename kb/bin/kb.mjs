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
import { loadConfig, paths } from '../lib/config.mjs';
import { parseAnswers } from '../lib/questions.mjs';

const HELP = `kb — base de conhecimento do código

Estágios, em ordem:
  discover            descobre a stack e propõe módulos; grava .kb/perguntas.md        (usa a API, sem código)
  confirm [--force]   lê as respostas do time e fecha .kb/config.json                    (usa a API)
  map                 gera docs/kb/generated/*, INDEX.md e .claude/rules/kb-*.md          (sem IA)
  synthesize          escreve/atualiza docs/kb/modules/<modulo>.md                        (usa a API, com código)
      --all | --modules a,b | --missing | --changed <base>..<head>

Atalho:
  run                 roda o próximo estágio que falta e para onde precisa de gente

Manutenção:
  status              mostra em que estágio o repo está
  check [--strict]    docs velhos ou faltando (--strict sai com erro se houver)
  changed <base>..<head> [--github-output]   módulos tocados num intervalo de commits

Opções gerais:
  --root <pasta>      repositório-alvo (padrão: pasta atual)

Variáveis: ANTHROPIC_API_KEY, KB_MODEL (padrão claude-sonnet-5-5), KB_DRY_RUN=1 (só grava os prompts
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
  if (!cfg) return { stage: 'discover', msg: 'Nada feito ainda. Próximo: `kb discover`.' };
  if (cfg.status === 'aguardando_respostas') {
    const pending = (parseAnswers(p.questions) || []).filter((a) => !a.answered);
    return pending.length
      ? { stage: 'answers', msg: `Aguardando ${pending.length} resposta(s) em .kb/perguntas.md. Depois: \`kb confirm\`.` }
      : { stage: 'confirm', msg: 'Perguntas respondidas. Próximo: `kb confirm`.' };
  }
  if (!fs.existsSync(path.join(p.generated, 'index.json'))) return { stage: 'map', msg: 'Config pronta. Próximo: `kb map`.' };
  const missing = cfg.modules.filter((m) => !fs.existsSync(path.join(p.modules, `${m.slug}.md`)));
  if (missing.length) return { stage: 'synthesize', msg: `${missing.length} módulo(s) sem doc. Próximo: \`kb synthesize --missing\`.` };
  return { stage: 'done', msg: 'Base completa. Mantenha com `kb check` e o GitHub Action.' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const root = path.resolve(args.root || process.cwd());
  if (!cmd || cmd === 'help' || args.help) { console.log(HELP); return; }

  switch (cmd) {
    case 'discover': await discover(root); break;
    case 'confirm': await confirm(root, { force: !!args.force }); break;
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
    case 'run': {
      const s = status(root);
      console.log(s.msg);
      if (s.stage === 'discover') await discover(root);
      else if (s.stage === 'confirm') await confirm(root);
      else if (s.stage === 'map') map(root);
      else if (s.stage === 'synthesize') { await synthesize(root, { onlyMissing: true }); map(root); }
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
