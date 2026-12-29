// Estágio 2 · confirmar: lê as respostas do time e fecha a config (módulos, exclusões, glossário).
// Assíncrono: as respostas vêm de um arquivo, de um link do GitHub ou de uma issue. Pergunta sem
// resposta não trava (a IA assume o mais provável e a pergunta fica "em aberto"), a menos que venha --strict.
import fs from 'node:fs';
import path from 'node:path';
import { paths, loadConfig, saveConfig } from '../lib/config.mjs';
import { parseAnswers } from '../lib/questions.mjs';
import { ask, parseJSON, DryRun } from '../lib/claude.mjs';
import { readJSON, writeFile, slug } from '../lib/fsutil.mjs';
import { parseAnswersText } from '../lib/questions.mjs';
import { loadAnswersText } from '../lib/github.mjs';
import { redact } from '../lib/redact.mjs';

const SYSTEM = `Você fecha a configuração da base de conhecimento de um repositório a partir da proposta inicial
e das respostas do time. As respostas do time valem mais que a proposta. Responda em português do Brasil,
apenas com um objeto JSON válido. Não invente termos de domínio: o glossário só leva o que o time disse ou o que
aparece literalmente nos fatos.`;

export async function confirm(root, { answers: answersSource, strict = false, log = console.log } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` (ou `kb discover`) primeiro.');

  let answers;
  if (answersSource) {
    const { text, from } = await loadAnswersText(answersSource, root);
    answers = parseAnswersText(text);
    if (!answers.length) throw new Error(`Nenhuma pergunta "### Qn · …" encontrada em ${from}.`);
    writeFile(p.questions, text.endsWith('\n') ? text : text + '\n'); // guarda as respostas junto da base
    log(`Respostas lidas de ${from}.`);
  } else {
    answers = parseAnswers(p.questions) || [];
  }
  const pending = answers.filter((a) => !a.answered);
  if (pending.length) {
    log(`${answers.length - pending.length} de ${answers.length} perguntas respondidas.`);
    if (strict) {
      for (const q of pending) log(`  - ${q.id} · ${q.question}`);
      log('Modo --strict: parando. Responda e rode de novo.');
      return { pending };
    }
    log(`Seguindo assim mesmo: ${pending.map((q) => q.id).join(', ')} ficam como perguntas em aberto na base.`);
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

Para as perguntas sem resposta, assuma o mais provável pelos fatos e liste-as em "open_questions", com a suposição feita.

Devolva:
{
  "stack": { ...mesma forma da proposta, corrigida },
  "modules": [ { "name": "...", "paths": ["globs"], "description": "...", "owners": ["se o time disse"] } ],
  "exclude": ["globs"],
  "sensitive": ["globs"],
  "glossary": [ { "termo": "...", "significado": "...", "no_codigo": "nome usado no código, se diferente" } ],
  "lgpd": [ { "dado": "categoria (nunca valores)", "onde": ["módulos"], "cuidado": "o que o agente deve fazer" } ],
  "legacy": [ { "onde": "globs ou módulo", "orientacao": "ex.: não copiar este padrão; usar X" } ],
  "notes": ["outras orientações gerais para os agentes, curtas"],
  "open_questions": [ { "id": "Qn", "question": "...", "assumed": "o que foi suposto até alguém responder" } ]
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
    openQuestions: result.open_questions || pending.map((q) => ({ id: q.id, question: q.question, assumed: null })),
    answers: Object.fromEntries(answers.map((a) => [a.id, { question: a.question, answer: a.answer }])),
    confirmedAt: new Date().toISOString(),
  };
  saveConfig(root, next);

  // Glossário e LGPD viram docs de domínio. Só cria se ainda não existir: depois disso o time é o dono.
  const gloss = path.join(p.domain, 'glossario.md');
  if (!fs.existsSync(gloss) && result.glossary?.length) {
    writeFile(gloss, `# Glossário do domínio\n\nRascunho gerado no \`kb resume\` a partir das respostas do time. Revise e mantenha à mão.\n\n| Termo | Significado | No código |\n|---|---|---|\n${result.glossary.map((g) => `| ${g.termo} | ${g.significado} | ${g.no_codigo || ''} |`).join('\n')}\n`);
  }
  const lgpd = path.join(p.domain, 'lgpd.md');
  if (!fs.existsSync(lgpd) && next.lgpd.length) {
    writeFile(lgpd, `# Dados sensíveis e LGPD\n\nOnde passam dados pessoais e de saúde, e o que os agentes devem fazer. Nunca coloque valores reais aqui.\n\n| Dado | Onde | Cuidado |\n|---|---|---|\n${next.lgpd.map((d) => `| ${d.dado} | ${(d.onde || []).join(', ')} | ${d.cuidado} |`).join('\n')}\n`);
  }
  log(`Config fechada: ${next.modules.length} módulos. Próximo passo: \`kb map\` e depois \`kb synthesize --all\`.`);
  return { config: next };
}
