// Estágio 1 · descobrir: fatos do repo (sem IA) + leitura da IA → stack, módulos propostos e perguntas.
// Não manda código para a API: só estrutura de pastas, contagens e manifestos (nomes de dependências).
import path from 'node:path';
import { collectFacts } from '../lib/facts.mjs';
import { writeJSON, writeFile, slug } from '../lib/fsutil.mjs';
import { paths, loadConfig, saveConfig } from '../lib/config.mjs';
import { ask, parseJSON, DryRun } from '../lib/claude.mjs';
import { renderQuestions } from '../lib/questions.mjs';
import { headCommit } from '../lib/git.mjs';
import { redact } from '../lib/redact.mjs';

const SYSTEM = `Você é um engenheiro de software sênior mapeando um repositório para montar a base de conhecimento
que agentes de código (Claude Code) e o QA vão usar. Você recebe só a estrutura do repositório, contagens e manifestos.
Responda em português do Brasil, apenas com um objeto JSON válido, sem texto fora dele.
Não invente: o que não der para afirmar pelos fatos vira pergunta para o time.`;

function buildPrompt(facts, repoName) {
  const view = {
    repo: repoName,
    totalFiles: facts.totalFiles,
    languages: facts.languages,
    topDirs: facts.topDirs,
    dirs: facts.dirs,
    manifests: facts.manifests,
    tests: facts.tests,
    e2e: facts.e2e,
    ci: facts.ci,
    docs: facts.docs,
  };
  return `Fatos do repositório:

\`\`\`json
${JSON.stringify(view, null, 2)}
\`\`\`

Devolva este JSON:
{
  "stack": {
    "resumo": "uma frase",
    "plataforma": "ex.: app mobile React Native com Expo; backend Node no mesmo repo",
    "linguagens": ["..."],
    "frameworks": ["..."],
    "gerenciador": "npm|yarn|pnpm|flutter|gradle|...",
    "testes": { "unitarios": "framework ou null", "e2e": "Maestro|Detox|... ou null", "onde": ["pastas"] },
    "comandos": { "instalar": "...", "rodar": "...", "testar": "...", "lint": "..." }
  },
  "modules": [
    { "name": "nome curto em português", "paths": ["globs relativos à raiz, ex.: src/features/agenda/**"],
      "description": "o que parece ser", "confidence": "alta|media|baixa" }
  ],
  "exclude": ["globs a ignorar além de builds e dependências: código gerado, vendor, assets"],
  "sensitive": ["globs de arquivos que nunca devem ir para a API: fixtures com dados reais, dumps, configs com segredo"],
  "questions": [
    { "id": "Q1", "question": "pergunta objetiva, que dê para responder em uma ou duas frases", "why": "o que muda na base com a resposta", "assumed": "o que a base vai supor se ninguém responder", "para": "produto|tech lead|QA|dev", "options": ["opcional"] }
  ]
}

Regras para os módulos: de 4 a 20, recortados por funcionalidade de negócio quando a estrutura permitir
(agendamento, prontuário, pagamento…), senão por camada. Cada arquivo de código deve cair em no máximo um módulo;
ordene do mais específico para o mais genérico (o primeiro glob que casa ganha).

Regras para as perguntas: de 5 a 12, só o que muda a base. Cubra: confirmação da stack e dos comandos; se o recorte
de módulos faz sentido; onde mora a regra de negócio (app, backend, outro repo); quais dados de saúde ou pessoais
passam por quais partes (LGPD); como o QA testa hoje e onde ficam os fluxos Maestro; termos do domínio que o código
usa com outro nome; partes legadas ou em migração que os agentes devem evitar copiar; padrões de projeto que o time segue
(estado, chamadas de API e GraphQL, erros, testes) e qual pasta é o melhor exemplo a copiar. Numere Q1, Q2… e diga
para quem é cada pergunta.`;
}

export async function discover(root, { repoName = path.basename(path.resolve(root)), resumeHint, branch, log = console.log } = {}) {
  const p = paths(root);
  const prev = loadConfig(root);
  const facts = collectFacts(root, { exclude: prev?.exclude || [] });
  const commit = headCommit(root);
  writeJSON(p.discovery, { commit, date: new Date().toISOString(), facts: { ...facts, files: undefined } });
  log(`Fatos coletados: ${facts.totalFiles} arquivos, ${Object.keys(facts.manifests).length} manifestos.`);

  const { text: prompt, hits } = redact(buildPrompt(facts, repoName));
  if (hits) log(`Redação: ${hits} trecho(s) mascarado(s) antes do envio.`);

  let result;
  try {
    const r = await ask({ system: SYSTEM, prompt, maxTokens: 6000, label: 'discover', root });
    result = parseJSON(r.text);
  } catch (e) {
    if (e instanceof DryRun) { log(`KB_DRY_RUN: prompt gravado em ${e.message}`); return { dryRun: true }; }
    throw e;
  }

  const modules = (result.modules || []).map((m) => ({ ...m, slug: slug(m.name) }));
  const cfg = {
    version: 1,
    repoName,
    status: 'aguardando_respostas',
    stack: result.stack || {},
    modules,
    exclude: [...new Set([...(prev?.exclude || []), ...(result.exclude || [])])],
    sensitive: [...new Set([...(prev?.sensitive || []), ...(result.sensitive || [])])],
    answers: prev?.answers || {},
    discovery: { commit, date: new Date().toISOString() },
  };
  saveConfig(root, cfg);
  if ((result.questions || []).length) writeFile(p.questions, renderQuestions(result.questions, { repoName, commit, resume: resumeHint, branch }));
  log(`Stack: ${cfg.stack.resumo || '(sem resumo)'}`);
  log(`${modules.length} módulos propostos e ${(result.questions || []).length} pergunta(s)${(result.questions || []).length ? ' em .kb/perguntas.md' : ''}.`);
  return { config: cfg, questions: result.questions || [] };
}
