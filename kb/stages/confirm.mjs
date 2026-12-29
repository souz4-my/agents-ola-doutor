// Estágio 2 · confirmar: lê as respostas do time e fecha a config (módulos, exclusões, glossário).
// Para enquanto houver pergunta sem resposta, a menos que venha --force.
import fs from 'node:fs';
import path from 'node:path';
import { paths, loadConfig, saveConfig } from '../lib/config.mjs';
import { parseAnswers } from '../lib/questions.mjs';
import { ask, parseJSON, DryRun } from '../lib/claude.mjs';
import { readJSON, writeFile, slug } from '../lib/fsutil.mjs';
import { redact } from '../lib/redact.mjs';

const SYSTEM = `Você fecha a configuração da base de conhecimento de um repositório a partir da proposta inicial
e das respostas do time. As respostas do time valem mais que a proposta. Responda em português do Brasil,
apenas com um objeto JSON válido. Não invente termos de domínio: o glossário só leva o que o time disse ou o que
aparece literalmente nos fatos.`;

export async function confirm(root, { force = false, log = console.log } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb discover` primeiro.');
  const answers = parseAnswers(p.questions) || [];
  const pending = answers.filter((a) => !a.answered);
  if (pending.length && !force) {
    log(`Faltam ${pending.length} resposta(s) em .kb/perguntas.md:`);
    for (const q of pending) log(`  - ${q.id} · ${q.question}`);
    log('Responda e rode `kb confirm` de novo (ou `kb confirm --force` para seguir assim mesmo).');
    return { pending };
  }

  const discovery = readJSON(p.discovery, {});
  const prompt = `Proposta inicial:

\`\`\`json
${JSON.stringify({ stack: cfg.stack, modules: cfg.modules, exclude: cfg.exclude, sensitive: cfg.sensitive }, null, 2)}
\`\`\`

Pastas do repositório (contagem de arquivos):

\`\`\`json
${JSON.stringify(discovery.facts?.dirs || {}, null, 2)}
\`\`\`

Respostas do time:

${answers.map((a) => `- **${a.id} · ${a.question}**\n  ${a.answered ? a.answer.replace(/\n/g, '\n  ') : '(sem resposta)'}`).join('\n')}

Devolva:
{
  "stack": { ...mesma forma da proposta, corrigida },
  "modules": [ { "name": "...", "paths": ["globs"], "description": "...", "owners": ["se o time disse"] } ],
  "exclude": ["globs"],
  "sensitive": ["globs"],
  "glossary": [ { "termo": "...", "significado": "...", "no_codigo": "nome usado no código, se diferente" } ],
  "lgpd": [ { "dado": "categoria (nunca valores)", "onde": ["módulos"], "cuidado": "o que o agente deve fazer" } ],
  "legacy": [ { "onde": "globs ou módulo", "orientacao": "ex.: não copiar este padrão; usar X" } ],
  "notes": ["outras orientações gerais para os agentes, curtas"]
}`;

  const { text } = redact(prompt);
  let result;
  try {
    const r = await ask({ system: SYSTEM, prompt: text, maxTokens: 8000, label: 'confirm', root });
    result = parseJSON(r.text);
  } catch (e) {
    if (e instanceof DryRun) { log(`KB_DRY_RUN: prompt gravado em ${e.message}`); return { dryRun: true }; }
    throw e;
  }

  const next = {
    ...cfg,
    status: 'pronto',
    stack: result.stack || cfg.stack,
    modules: (result.modules || cfg.modules).map((m) => ({ ...m, slug: slug(m.name) })),
    exclude: result.exclude || cfg.exclude,
    sensitive: result.sensitive || cfg.sensitive,
    lgpd: result.lgpd || [],
    legacy: result.legacy || [],
    notes: result.notes || [],
    answers: Object.fromEntries(answers.map((a) => [a.id, { question: a.question, answer: a.answer }])),
    confirmedAt: new Date().toISOString(),
  };
  saveConfig(root, next);

  // Glossário e LGPD viram docs de domínio. Só cria se ainda não existir: depois disso o time é o dono.
  const gloss = path.join(p.domain, 'glossario.md');
  if (!fs.existsSync(gloss) && result.glossary?.length) {
    writeFile(gloss, `# Glossário do domínio\n\nRascunho gerado no \`kb confirm\` a partir das respostas do time. Revise e mantenha à mão.\n\n| Termo | Significado | No código |\n|---|---|---|\n${result.glossary.map((g) => `| ${g.termo} | ${g.significado} | ${g.no_codigo || ''} |`).join('\n')}\n`);
  }
  const lgpd = path.join(p.domain, 'lgpd.md');
  if (!fs.existsSync(lgpd) && next.lgpd.length) {
    writeFile(lgpd, `# Dados sensíveis e LGPD\n\nOnde passam dados pessoais e de saúde, e o que os agentes devem fazer. Nunca coloque valores reais aqui.\n\n| Dado | Onde | Cuidado |\n|---|---|---|\n${next.lgpd.map((d) => `| ${d.dado} | ${(d.onde || []).join(', ')} | ${d.cuidado} |`).join('\n')}\n`);
  }
  log(`Config fechada: ${next.modules.length} módulos. Próximo passo: \`kb map\` e depois \`kb synthesize --all\`.`);
  return { config: next };
}
