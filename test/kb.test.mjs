// Testa o kb num app de exemplo, com a API da Anthropic e a do GitHub simuladas localmente.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redact } from '../kb/lib/redact.mjs';
import { globToRegExp, walk } from '../kb/lib/fsutil.mjs';
import { parseAnswersText, renderQuestions } from '../kb/lib/questions.mjs';
import { mergeCommentAnswers } from '../kb/lib/github.mjs';

const execFileP = promisify(execFile);
const CLI = path.resolve('kb/bin/kb.mjs');
let server, calls = [], gh = { issues: [], comments: {}, files: {} };
const tmp = [];

const DISCOVERY = {
  stack: { resumo: 'App React Native com Expo', linguagens: ['TypeScript'], frameworks: ['React Native'], testes: { unitarios: 'jest', e2e: 'Maestro' }, comandos: { instalar: 'npm i', rodar: 'npx expo start', testar: 'npm test', lint: 'npm run lint' } },
  modules: [
    { name: 'Agendamento', paths: ['src/features/agendamento/**'], description: 'Marcar consultas', confidence: 'alta' },
    { name: 'Pacientes', paths: ['src/features/pacientes/**'], description: 'Cadastro de pacientes', confidence: 'media' },
    { name: 'Compartilhado', paths: ['src/**'], description: 'Componentes e serviços comuns', confidence: 'media' },
  ],
  exclude: ['src/generated/**'],
  sensitive: ['fixtures/**'],
  questions: [
    { id: 'Q1', question: 'O backend fica neste repo?', why: 'define onde está a regra de negócio' },
    { id: 'Q2', question: 'Quais dados de saúde o app mostra?', why: 'LGPD' },
  ],
};
let noQuestions = false;
let failModule = null; // nome de um módulo cujo doc a API simulada recusa

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
  tmp.push(root);
  const write = (rel, c) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };
  write('package.json', JSON.stringify({ name: 'ola-doutor', dependencies: { 'react-native': '0.76', expo: '52' }, devDependencies: { jest: '29' }, scripts: { test: 'jest' } }));
  write('src/features/agendamento/AgendaScreen.tsx', "import { api } from '../../services/api';\nimport { Paciente } from '../pacientes/tipos';\nexport function AgendaScreen() { return null; }\n// contato: joao@exemplo.com.br CPF 123.456.789-09\n");
  write('src/features/agendamento/regras.ts', 'export const ANTECEDENCIA_MINIMA_HORAS = 24;\n');
  write('src/features/agendamento/__tests__/regras.test.ts', "import { ANTECEDENCIA_MINIMA_HORAS } from '../regras';\ntest('x', () => {});\n");
  write('src/features/pacientes/tipos.ts', "export type Paciente = { nome: string };\nconst apiKey = 'abcd1234segredo';\n");
  write('src/services/api.ts', 'export const api = {};\n');
  write('src/generated/schema.ts', 'export const gerado = 1;\n');
  write('.maestro/agendar-consulta.yaml', 'appId: br.com.oladoutor\nname: Agendar consulta\n---\n- launchApp\n- tapOn: "Agenda"\n- assertVisible: "Agendamento confirmado"\n');
  write('fixtures/pacientes-reais.json', '[{"nome":"Maria"}]');
  write('.env', 'SECRET=1');
  const sh = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  sh('init', '-q'); sh('remote', 'add', 'origin', 'https://github.com/souz4-my/ola-doutor.git');
  sh('add', '-A'); sh('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'inicial');
  return { root, write, sh, commit: (m) => { sh('add', '-A'); sh('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', m); } };
}

const base = () => `http://127.0.0.1:${server.address().port}`;
async function kb(root, args, env = {}) {
  const { stdout } = await execFileP('node', [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, ANTHROPIC_API_KEY: 'teste', KB_API_URL: `${base()}/v1/messages`, KB_GITHUB_API: `${base()}/gh`, GITHUB_TOKEN: 'gh-teste', GITHUB_REPOSITORY: '', GITHUB_STEP_SUMMARY: '', KB_DRY_RUN: '', ...env },
  });
  return stdout;
}

function anthropic(j, res) {
  calls.push(j);
  const prompt = j.messages[0].content;
  if (failModule && prompt.includes(`Módulo: **${failModule}**`)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"falha simulada"}}'); return; }
  let text;
  if (/engenheiro de software sênior mapeando/.test(j.system)) text = '```json\n' + JSON.stringify(noQuestions ? { ...DISCOVERY, questions: [] } : DISCOVERY) + '\n```';
  else if (/fecha a configuração/.test(j.system)) {
    const open = /\(sem resposta\)/.test(prompt) ? [{ id: 'Q2', question: 'Quais dados de saúde o app mostra?', assumed: 'nome e histórico' }] : [];
    text = JSON.stringify({ ...DISCOVERY, glossary: [{ termo: 'Consulta', significado: 'atendimento marcado', no_codigo: 'agendamento' }], lgpd: [{ dado: 'nome do paciente', onde: ['pacientes'], cuidado: 'não logar' }], legacy: [], notes: [], open_questions: open });
  } else if (/agente de código que vai começar uma demanda/.test(j.system)) {
    text = JSON.stringify({ modulos: ['agendamento'], arquivos: ['src/features/agendamento/regras.ts'], pastas: ['src/features/agendamento'], abordagem: 'Mudar a regra de antecedência.', docs_usados: ['docs/kb/modules/agendamento.md'], o_que_faltou_na_base: ['onde fica a tela de confirmação'], confianca: 'media' });
  } else if (/avalia se a base de conhecimento/.test(j.system)) text = '# Demanda de teste\n\n## O que a demanda fez\nMudou a regra.\n';
  else if (/visão geral da base de conhecimento/.test(j.system)) text = '# Visão geral\n\n## O produto\nApp de teste.\n';
  else { const name = (prompt.match(/Módulo: \*\*(.+?)\*\*/) || [])[1]; text = `# ${name}\n\n## Propósito\nDoc de teste.\n`; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 }, model: j.model }));
}

function github(req, body, res) {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.headers.authorization !== 'Bearer gh-teste') return send(401, { message: 'sem token' });
  const u = new URL(req.url, base());
  let m;
  if (req.method === 'POST' && (m = u.pathname.match(/^\/gh\/repos\/([^/]+\/[^/]+)\/issues$/))) {
    const j = JSON.parse(body);
    const number = gh.issues.length + 1;
    gh.issues.push({ repo: m[1], number, ...j, html_url: `https://github.com/${m[1]}/issues/${number}` });
    return send(201, gh.issues.at(-1));
  }
  if ((m = u.pathname.match(/^\/gh\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/))) return send(200, gh.issues[m[1] - 1]);
  if ((m = u.pathname.match(/^\/gh\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/))) return send(200, (gh.comments[m[1]] || []).map((b) => ({ body: b })));
  if ((m = u.pathname.match(/^\/gh\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/))) return gh.files[m[1]] ? send(200, { content: Buffer.from(gh.files[m[1]]).toString('base64') }) : send(404, {});
  send(404, { message: 'rota desconhecida' });
}

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => (req.url.startsWith('/gh/') ? github(req, body, res) : anthropic(JSON.parse(body), res)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => { server.close(); for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });

test('glob casa ** e *', () => {
  assert.ok(globToRegExp('src/**').test('src/a/b.ts'));
  assert.ok(globToRegExp('**/*.test.*').test('a/b/c.test.ts'));
  assert.ok(globToRegExp('**/*.test.*').test('c.test.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'));
});

test('redação mascara segredos e dados pessoais', () => {
  const { text, hits } = redact("email joao@x.com cpf 123.456.789-09 tel (11) 91234-5678 password = 'segredo123' n=1700000000");
  assert.ok(!text.includes('joao@x.com') && !text.includes('123.456.789-09') && !text.includes('91234-5678') && !text.includes('segredo123'));
  assert.ok(text.includes('1700000000'), 'não mascara números comuns');
  assert.ok(hits >= 4);
});

test('perguntas: renderiza, lê respostas e junta respostas de comentários', () => {
  const md = renderQuestions([{ id: 'Q1', question: 'A?' }, { id: 'Q2', question: 'B?' }, { id: 'Q3', question: 'C?' }], {});
  const a = parseAnswersText(md.replace('**Resposta:** (preencher)', '**Resposta:** sim, no repo api'));
  assert.equal(a[0].answered, true); assert.equal(a[0].answer, 'sim, no repo api'); assert.equal(a[1].answered, false);
  const merged = parseAnswersText(mergeCommentAnswers(md, ['Q2: nome e CPF\nQ3: Maestro no CI']));
  assert.equal(merged[1].answer, 'nome e CPF');
  assert.equal(merged[2].answer, 'Maestro no CI');
});

test('walk ignora .env, lockfiles e binários', () => {
  const { root } = makeRepo();
  const files = walk(root);
  assert.ok(!files.includes('.env'));
  assert.ok(files.includes('src/services/api.ts'));
});

test('assíncrono por arquivo: start → resume --strict para → resume parcial → resposta nova → manutenção', async () => {
  const r = makeRepo();
  calls = [];
  let out = await kb(r.root, ['start']);
  assert.match(out, /3 módulos propostos e 2 pergunta/);
  assert.match(out, /Para continuar depois: kb resume --answers \.kb\/perguntas\.md/);
  assert.ok(fs.existsSync(path.join(r.root, '.kb/pendente.json')));
  assert.ok(!calls[0].messages[0].content.includes('ANTECEDENCIA_MINIMA_HORAS'), 'discover não manda código');

  out = await kb(r.root, ['resume', '--strict']);
  assert.match(out, /Modo --strict: parando/);
  assert.ok(!fs.existsSync(path.join(r.root, 'docs/kb/modules')));

  // Respostas chegam num arquivo à parte, só a Q1 respondida.
  const answersFile = path.join(r.root, '..', `respostas-${path.basename(r.root)}.md`);
  tmp.push(answersFile);
  fs.writeFileSync(answersFile, fs.readFileSync(path.join(r.root, '.kb/perguntas.md'), 'utf8').replace('**Resposta:** (preencher)', '**Resposta:** não, fica no repo api'));
  calls = [];
  out = await kb(r.root, ['resume', '--answers', answersFile]);
  assert.match(out, /1 de 2 perguntas respondidas/);
  assert.match(out, /Q2 ficam como perguntas em aberto/);
  assert.match(out, /3 módulos documentados/);
  assert.ok(!fs.existsSync(path.join(r.root, '.kb/pendente.json')), 'pendência some depois do resume');
  const sent = calls.map((c) => c.messages[0].content).join('\n');
  assert.ok(sent.includes('ANTECEDENCIA_MINIMA_HORAS'), 'synthesize manda o código do módulo');
  assert.ok(!sent.includes('joao@exemplo.com.br') && !sent.includes('123.456.789-09') && !sent.includes('abcd1234segredo'), 'código vai redigido');
  assert.ok(!sent.includes('pacientes-reais'), 'arquivo sensível não vai');
  assert.ok(sent.includes('perguntas_em_aberto'), 'docs recebem as perguntas em aberto');
  assert.match(fs.readFileSync(path.join(r.root, '.kb/perguntas.md'), 'utf8'), /não, fica no repo api/, 'respostas ficam guardadas no repo');

  const index = JSON.parse(fs.readFileSync(path.join(r.root, 'docs/kb/generated/index.json'), 'utf8'));
  const ag = index.modules.find((m) => m.slug === 'agendamento');
  assert.equal(ag.dependsOn.pacientes, 1, 'grafo: agendamento usa pacientes');
  assert.equal(ag.dependsOn.compartilhado, 1, 'grafo: agendamento usa services');
  assert.equal(ag.tests.length, 1);
  assert.ok(ag.screens.some((s) => s.tela === 'AgendaScreen'));
  assert.ok(ag.e2e.some((e) => e.fluxo === '.maestro/agendar-consulta.yaml'), 'fluxo Maestro ligado ao módulo');
  assert.ok(!index.modules.flatMap((m) => m.files).includes('src/generated/schema.ts'), 'exclude da config');
  assert.ok(fs.existsSync(path.join(r.root, '.claude/rules/kb-agendamento.md')));
  const indexMd = fs.readFileSync(path.join(r.root, 'docs/kb/INDEX.md'), 'utf8');
  assert.match(indexMd, /rascunho da IA/);
  assert.match(indexMd, /## Perguntas em aberto[\s\S]*Q2/);
  assert.match(fs.readFileSync(path.join(r.root, 'docs/kb/modules/agendamento.md'), 'utf8'), /^---\nmodulo: Agendamento[\s\S]*revisado: false/);

  // Resposta nova para a Q2: resume --all reescreve os docs e a pergunta sai de "em aberto".
  fs.writeFileSync(answersFile, fs.readFileSync(answersFile, 'utf8').replace('**Resposta:** (preencher)', '**Resposta:** nome e histórico de consultas'));
  calls = [];
  out = await kb(r.root, ['resume', '--answers', answersFile, '--all']);
  assert.match(out, /3 módulos documentados/);
  assert.equal(calls.filter((c) => /Módulo: \*\*/.test(c.messages[0].content)).length, 3, '--all reescreve os 3 docs');
  assert.doesNotMatch(fs.readFileSync(path.join(r.root, 'docs/kb/INDEX.md'), 'utf8'), /## Perguntas em aberto/);

  // Manutenção: check e changed depois de um merge que muda uma regra.
  r.commit('kb');
  const head = r.sh('rev-parse', 'HEAD').trim();
  out = await kb(r.root, ['check']);
  assert.match(out, /Agendamento \| 📝/);
  r.write('src/features/agendamento/regras.ts', 'export const ANTECEDENCIA_MINIMA_HORAS = 48;\n');
  r.commit('muda regra');
  out = await kb(r.root, ['check']);
  assert.match(out, /Agendamento \| ⚠️/);
  assert.match(out, /Pacientes \| 📝/);
  assert.equal((await kb(r.root, ['changed', `${head}..HEAD`])).trim(), 'agendamento');
  calls = [];
  await kb(r.root, ['synthesize', '--changed', `${head}..HEAD`]);
  assert.equal(calls.length, 1, 'só o módulo tocado é ressintetizado');
  assert.match(calls[0].messages[0].content, /Doc atual \(atualize/);
});

test('assíncrono por issue: start --send issue → time responde na issue e em comentário → resume pela issue', async () => {
  const r = makeRepo();
  gh = { issues: [], comments: {}, files: {} };
  let out = await kb(r.root, ['start', '--send', 'issue']);
  assert.equal(gh.issues.length, 1);
  const issue = gh.issues[0];
  assert.equal(issue.repo, 'souz4-my/ola-doutor', 'repo vem do remote origin');
  assert.match(issue.title, /^kb: 2 perguntas/);
  assert.deepEqual(issue.labels, ['kb']);
  assert.match(out, /Issue aberta: https:\/\/github.com\/souz4-my\/ola-doutor\/issues\/1/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.root, '.kb/pendente.json'), 'utf8')).issue, issue.html_url);

  // O time edita a descrição (Q1) e comenta a Q2.
  issue.body = issue.body.replace('**Resposta:** (preencher)', '**Resposta:** sim, monorepo');
  gh.comments['1'] = ['Q2: nome, CPF e histórico de consultas'];
  calls = [];
  out = await kb(r.root, ['resume']); // sem --answers: usa a issue do start
  assert.match(out, /Respostas lidas de https:\/\/github.com\/souz4-my\/ola-doutor\/issues\/1/);
  assert.doesNotMatch(out, /em aberto/);
  const confirmPrompt = calls.find((c) => /fecha a configuração/.test(c.system)).messages[0].content;
  assert.match(confirmPrompt, /sim, monorepo/);
  assert.match(confirmPrompt, /nome, <CPF>|nome, CPF e histórico/);
  assert.ok(fs.existsSync(path.join(r.root, 'docs/kb/modules/pacientes.md')));
});

test('assíncrono pelo próprio repo: start --send git → colega responde na branch → resume --push', async () => {
  const r = makeRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-remote-'));
  tmp.push(remote);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  r.sh('remote', 'set-url', 'origin', remote);
  r.sh('push', '-q', 'origin', 'HEAD:main');

  let out = await kb(r.root, ['start', '--send', 'git']);
  assert.match(out, /Perguntas publicadas em origin\/kb\/inicial/);
  assert.equal(r.sh('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'kb/inicial');
  const onRemote = execFileSync('git', ['--git-dir', remote, 'show', 'kb/inicial:.kb/perguntas.md'], { encoding: 'utf8' });
  assert.match(onRemote, /na branch `kb\/inicial`/);
  assert.match(execFileSync('git', ['--git-dir', remote, 'show', 'kb/inicial:.kb/pendente.json'], { encoding: 'utf8' }), /"branch": "kb\/inicial"/);

  // Um colega responde a Q1 direto na branch, de outra máquina.
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-colega-'));
  tmp.push(other);
  execFileSync('git', ['clone', '-q', '-b', 'kb/inicial', remote, other]);
  const f = path.join(other, '.kb/perguntas.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('**Resposta:** (preencher)', '**Resposta:** respondido pelo colega'));
  execFileSync('git', ['-C', other, '-c', 'user.email=c@c', '-c', 'user.name=colega', 'commit', '-qam', 'responde Q1']);
  execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'kb/inicial']);

  calls = [];
  out = await kb(r.root, ['resume', '--push']);
  assert.match(out, /Respostas lidas de origin\/kb\/inicial:\.kb\/perguntas\.md/);
  assert.match(out, /1 de 2 perguntas respondidas/);
  assert.match(out, /Base publicada em origin\/kb\/inicial/);
  assert.match(calls.find((c) => /fecha a configuração/.test(c.system)).messages[0].content, /respondido pelo colega/);
  const tree = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'kb/inicial'], { encoding: 'utf8' });
  assert.match(tree, /docs\/kb\/modules\/agendamento\.md/);
  assert.match(tree, /\.claude\/rules\/kb-agendamento\.md/);
  assert.doesNotMatch(tree, /\.kb\/pendente\.json/, 'pendência sai da branch depois do resume');
  const touched = execFileSync('git', ['--git-dir', remote, 'diff', '--name-only', 'main', 'kb/inicial'], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(touched.every((f) => /^(\.kb\/|docs\/kb\/|\.claude\/rules\/kb-)/.test(f)), `só arquivos do kb entram nos commits: ${touched.join(', ')}`);
  const log = execFileSync('git', ['--git-dir', remote, 'log', '--format=%s', 'kb/inicial'], { encoding: 'utf8' });
  assert.match(log, /^kb: fim da execução \S+ \(resume\)\nkb: base de conhecimento \(3 módulos\)\nkb: visão geral\n(kb: doc do módulo \w+\n){3}kb: início da execução \S+ \(resume\)\nresponde Q1\nkb: fim da execução \S+ \(start\)\nkb: 2 perguntas[^\n]*\nkb: início da execução \S+ \(start\)/);
});

test('start --send git recusa se houver mudanças fora do kb', async () => {
  const r = makeRepo();
  r.write('src/services/api.ts', 'export const api = { mudou: true };\n');
  await assert.rejects(kb(r.root, ['start', '--send', 'git']), /mudanças fora do kb/);
});

test('resume por link de arquivo no GitHub (blob) e start sem perguntas segue direto', async () => {
  const r = makeRepo();
  await kb(r.root, ['start']);
  gh.files['.kb/perguntas.md'] = fs.readFileSync(path.join(r.root, '.kb/perguntas.md'), 'utf8').replace('**Resposta:** (preencher)', '**Resposta:** via link');
  const out = await kb(r.root, ['resume', '--answers', 'https://github.com/souz4-my/ola-doutor/blob/kb/inicial/.kb/perguntas.md']);
  assert.match(out, /Respostas lidas de https:\/\/github.com\/souz4-my\/ola-doutor\/blob/);
  assert.match(out, /1 de 2 perguntas respondidas/);

  const r2 = makeRepo();
  noQuestions = true;
  try {
    const out2 = await kb(r2.root, ['start']);
    assert.match(out2, /não gerou perguntas: seguindo direto/);
    assert.match(out2, /3 módulos documentados/);
    assert.ok(!fs.existsSync(path.join(r2.root, '.kb/perguntas.md')));
  } finally { noQuestions = false; }
});

test('dry-run grava o prompt e não chama a API', async () => {
  const r = makeRepo();
  const before = calls.length;
  const out = await kb(r.root, ['start'], { KB_DRY_RUN: '1', ANTHROPIC_API_KEY: '' });
  assert.match(out, /prompt gravado em/);
  assert.equal(calls.length, before);
  assert.ok(fs.readdirSync(path.join(r.root, '.kb/prompts')).some((f) => f.includes('discover')));
});


// ---------- auditoria, visão geral, demanda mais recente, retomada e Claude Code ----------

function withRemoteAndMerge() {
  const r = makeRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-remote-'));
  tmp.push(remote);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  r.sh('remote', 'set-url', 'origin', remote);
  r.sh('branch', '-M', 'main');
  // Uma demanda de verdade: branch, dois arquivos, merge com a mensagem do GitHub.
  r.sh('checkout', '-qb', 'feat/antecedencia');
  r.write('src/features/agendamento/regras.ts', 'export const ANTECEDENCIA_MINIMA_HORAS = 48;\n');
  r.write('src/features/agendamento/ConfirmacaoScreen.tsx', 'export function ConfirmacaoScreen() { return null; }\n');
  r.commit('feat(agenda): antecedência de 48h');
  r.sh('checkout', '-q', 'main');
  r.sh('-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '--no-ff', '-q', '-m', 'Merge pull request #7 from souz4-my/feat/antecedencia\n\nAntecedência mínima de 48h para marcar consulta', 'feat/antecedencia');
  r.sh('push', '-q', '-u', 'origin', 'main');
  r.sh('remote', 'set-head', 'origin', 'main');
  r.sh('config', 'user.name', 'Yuri');
  r.sh('config', 'user.email', 'y@y');
  return { ...r, remote, show: (ref) => execFileSync('git', ['--git-dir', remote, 'show', ref], { encoding: 'utf8' }) };
}

test('auditoria com push no início e no fim, visão geral, padrões e a demanda mais recente', async () => {
  const r = withRemoteAndMerge();
  await kb(r.root, ['start', '--send', 'git']);
  const audit1 = r.show('kb/inicial:docs/kb/AUDIT.md');
  assert.match(audit1, /\*\*Comando exato:\*\* `kb start --send git --root /);
  assert.match(audit1, /git user\.name `Yuri`/);
  assert.match(audit1, /\| --send \| `git` \|/);
  assert.match(audit1, /\| src\/ \| \d+ \|/, 'pastas da raiz varridas');
  assert.match(audit1, /### Estrutura de pastas/);
  assert.match(audit1, /ANTHROPIC_API_KEY \| `definida \(valor não registrado\)`/);
  const log1 = execFileSync('git', ['--git-dir', r.remote, 'log', '--format=%s', 'kb/inicial'], { encoding: 'utf8' });
  assert.match(log1, /kb: início da execução \S+ \(start\)/, 'push logo no início');
  const q = r.show('kb/inicial:.kb/perguntas.md');
  assert.match(q, /## Como responder/);
  assert.match(q, /## Para /);

  calls = [];
  const out = await kb(r.root, ['resume', '--push']);
  assert.match(out, /Demanda mais recente: Antecedência mínima de 48h para marcar consulta/);
  assert.match(calls.find((c) => /Módulo: \*\*Agendamento\*\*/.test(c.messages[0].content)).system, /## Padrões de código[\s\S]*## Como fazer uma mudança aqui/);
  const pred = calls.find((c) => /agente de código que vai começar uma demanda/.test(c.system)).messages[0].content;
  assert.doesNotMatch(pred, /ConfirmacaoScreen/, 'a previsão às cegas não vê os arquivos da demanda');
  assert.match(pred, /docs\/kb\/modules\/agendamento\.md/);
  const tree = execFileSync('git', ['--git-dir', r.remote, 'ls-tree', '-r', '--name-only', 'kb/inicial'], { encoding: 'utf8' });
  assert.match(tree, /docs\/kb\/visao-geral\.md/);
  const dem = tree.match(/docs\/kb\/demandas\/([^/]+)\/pontuacao\.json/)[1];
  for (const f of ['previsao.json', 'contexto.md', 'analise.md']) assert.match(tree, new RegExp(`docs/kb/demandas/${dem}/${f.replace('.', '\\.')}`));
  const sc = JSON.parse(r.show(`kb/inicial:docs/kb/demandas/${dem}/pontuacao.json`));
  assert.equal(sc.arquivos_reais, 2);
  assert.equal(sc.acerto_modulos, 100);
  assert.equal(sc.acerto_pasta, 100);
  assert.equal(sc.acerto_arquivo, 50);
  assert.equal(sc.nota, 90);
  assert.match(r.show(`kb/inicial:docs/kb/demandas/${dem}/contexto.md`), /PR #7/);
  const audit2 = r.show('kb/inicial:docs/kb/AUDIT.md');
  assert.match(audit2, /\| \S+ \| `kb resume --push --root [^`]+` \| Yuri/);
  assert.match(audit2, /\| \S+ \| `kb start --send git --root [^`]+` \| Yuri/);
  assert.match(audit2, /### Demandas analisadas[\s\S]*\| 90 \|/);
  assert.match(audit2, /### Commits e pushes desta execução[\s\S]*push para origin\/kb\/inicial · ok/);
  assert.match(audit2, /\*\*Situação:\*\* concluída/);
  const index = r.show('kb/inicial:docs/kb/INDEX.md');
  assert.match(index, /\[visão geral\]\(visao-geral\.md\)/);
  assert.match(index, /## Demandas usadas para testar a base/);
  const log2 = execFileSync('git', ['--git-dir', r.remote, 'log', '--format=%s', 'kb/inicial'], { encoding: 'utf8' });
  assert.match(log2, /kb: doc do módulo Agendamento/);
  const touched = execFileSync('git', ['--git-dir', r.remote, 'diff', '--name-only', 'main', 'kb/inicial'], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(touched.every((f) => /^(\.kb\/|docs\/kb\/|\.claude\/rules\/kb-)/.test(f)), touched.join(', '));
  for (const f of touched.filter((x) => x.startsWith('.kb/audit/'))) assert.doesNotMatch(r.show(`kb/inicial:${f}`), /"teste"|gh-teste/, 'nenhuma chave na auditoria');

  // Rodar de novo não refaz a mesma demanda.
  const again = await kb(r.root, ['demand']);
  assert.match(again, /já analisada: nota 90/);
});

test('falha no meio fica na auditoria e no remoto; o resume seguinte continua do que falta', async () => {
  const r = withRemoteAndMerge();
  await kb(r.root, ['start', '--send', 'git']);
  failModule = 'Pacientes';
  await assert.rejects(kb(r.root, ['resume', '--push']));
  failModule = null;
  const audit = r.show('kb/inicial:docs/kb/AUDIT.md');
  assert.match(audit, /\*\*Situação:\*\* falhou \(API 400/);
  assert.match(execFileSync('git', ['--git-dir', r.remote, 'log', '--format=%s', 'kb/inicial'], { encoding: 'utf8' }), /kb: execução \S+ falhou\n(.*\n)*kb: doc do módulo Agendamento/);
  calls = [];
  await kb(r.root, ['resume', '--push']);
  const synth = calls.filter((c) => /Módulo: \*\*/.test(c.messages[0].content)).map((c) => c.messages[0].content.match(/Módulo: \*\*(.+?)\*\*/)[1]);
  assert.deepEqual(synth, ['Pacientes', 'Compartilhado'], 'Agendamento já estava pronto e não foi refeito');
  assert.match(r.show('kb/inicial:docs/kb/AUDIT.md'), /\*\*Situação:\*\* concluída/);
});

test('sem chave da API, usa o login do Claude Code (claude -p sem ferramentas)', async () => {
  const r = withRemoteAndMerge();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-claude-'));
  tmp.push(dir);
  const fake = path.join(dir, 'claude.mjs');
  // Simula o `claude -p`: lê o prompt da entrada, o system dos argumentos e repassa à API simulada.
  fs.writeFileSync(fake, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'args.log'))}, JSON.stringify({ args: args.filter((a, i) => args[i - 1] !== '--system-prompt'), cwd: process.cwd() }) + '\\n');
const system = args[args.indexOf('--system-prompt') + 1];
const prompt = fs.readFileSync(0, 'utf8');
const res = await fetch(process.env.KB_API_URL, { method: 'POST', body: JSON.stringify({ model: 'x', system, messages: [{ role: 'user', content: prompt }] }) });
const j = await res.json();
console.log(JSON.stringify({ type: 'result', is_error: false, result: j.content[0].text, usage: { input_tokens: 7, output_tokens: 3 }, total_cost_usd: 0.002 }));
`);
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  noQuestions = true;
  try { await kb(r.root, ['start', '--send', 'git'], { ANTHROPIC_API_KEY: '', KB_CLAUDE_BIN: bin }); }
  finally { noQuestions = false; }
  const runs = fs.readFileSync(path.join(dir, 'args.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(runs.length >= 5, 'descoberta, confirmação, módulos, visão geral e demanda');
  for (const c of runs) {
    assert.deepEqual(c.args.slice(0, 5), ['-p', '--output-format', 'json', '--tools', '']);
    assert.notEqual(fs.realpathSync(c.cwd), fs.realpathSync(r.root), 'roda fora do repositório');
  }
  const audit = r.show('kb/inicial:docs/kb/AUDIT.md');
  assert.match(audit, /ANTHROPIC_API_KEY \| `não definida`/);
  assert.match(audit, /custo informado US\$ 0\.0\d/);
  assert.match(r.show('kb/inicial:docs/kb/modules/agendamento.md'), /gerado_por: "claude-code \(modelo padrão do login\)"/);
});
