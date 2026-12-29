// Testa o fluxo todo num app de exemplo, com a API da Anthropic simulada localmente.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import { redact } from '../kb/lib/redact.mjs';
import { globToRegExp, walk } from '../kb/lib/fsutil.mjs';
import { parseAnswers, renderQuestions } from '../kb/lib/questions.mjs';

const CLI = path.resolve('kb/bin/kb.mjs');
let root, server, calls = [];

function write(rel, content) { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); }
function sh(cmd, args) { return execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }); }
// Assíncrono: o servidor falso roda neste mesmo processo e precisa do event loop livre.
async function kb(...args) {
  const { stdout } = await execFileP('node', [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, ANTHROPIC_API_KEY: 'teste', KB_API_URL: `http://127.0.0.1:${server.address().port}/v1/messages`, KB_DRY_RUN: '' },
  });
  return stdout;
}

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

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
  write('package.json', JSON.stringify({ name: 'ola-doutor', dependencies: { 'react-native': '0.76', expo: '52' }, devDependencies: { jest: '29' }, scripts: { test: 'jest' } }));
  write('src/features/agendamento/AgendaScreen.tsx', "import { api } from '../../services/api';\nimport { Paciente } from '../pacientes/tipos';\nexport function AgendaScreen() { return null; }\n// contato: joao@exemplo.com.br CPF 123.456.789-09\n");
  write('src/features/agendamento/regras.ts', "export const ANTECEDENCIA_MINIMA_HORAS = 24;\n");
  write('src/features/agendamento/__tests__/regras.test.ts', "import { ANTECEDENCIA_MINIMA_HORAS } from '../regras';\ntest('x', () => {});\n");
  write('src/features/pacientes/tipos.ts', "export type Paciente = { nome: string };\nconst apiKey = 'abcd1234segredo';\n");
  write('src/services/api.ts', "export const api = {};\n");
  write('src/generated/schema.ts', "export const gerado = 1;\n");
  write('.maestro/agendar-consulta.yaml', "appId: br.com.oladoutor\nname: Agendar consulta\n---\n- launchApp\n- tapOn: \"Agenda\"\n- assertVisible: \"Agendamento confirmado\"\n");
  write('fixtures/pacientes-reais.json', '[{"nome":"Maria"}]');
  write('.env', 'SECRET=1');
  sh('git', ['init', '-q']); sh('git', ['add', '-A']); sh('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'inicial']);

  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const j = JSON.parse(body);
      calls.push(j);
      const prompt = j.messages[0].content;
      let text;
      if (/engenheiro de software sênior mapeando/.test(j.system)) text = '```json\n' + JSON.stringify(DISCOVERY) + '\n```';
      else if (/fecha a configuração/.test(j.system)) text = JSON.stringify({ ...DISCOVERY, glossary: [{ termo: 'Consulta', significado: 'atendimento marcado', no_codigo: 'agendamento' }], lgpd: [{ dado: 'nome do paciente', onde: ['pacientes'], cuidado: 'não logar' }], legacy: [], notes: [] });
      else { const name = (prompt.match(/Módulo: \*\*(.+?)\*\*/) || [])[1]; text = `# ${name}\n\n## Propósito\nDoc de teste.\n`; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 }, model: j.model }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});

after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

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

test('perguntas: renderiza e lê respostas', () => {
  const f = path.join(os.tmpdir(), `perg-${process.pid}.md`);
  fs.writeFileSync(f, renderQuestions([{ id: 'Q1', question: 'A?' }, { id: 'Q2', question: 'B?' }], {}).replace('**Resposta:** (preencher)', '**Resposta:** sim, no repo api'));
  const a = parseAnswers(f);
  assert.equal(a[0].answered, true); assert.equal(a[0].answer, 'sim, no repo api'); assert.equal(a[1].answered, false);
});

test('walk ignora .env, lockfiles e binários', () => {
  const files = walk(root);
  assert.ok(!files.includes('.env'));
  assert.ok(files.includes('src/services/api.ts'));
});

test('fluxo completo: discover → confirm → map → synthesize → check → changed', async () => {
  let out = await kb('discover');
  assert.match(out, /3 módulos propostos e 2 perguntas/);
  assert.ok(!calls[0].messages[0].content.includes('ANTECEDENCIA_MINIMA_HORAS'), 'discover não manda código');

  out = await kb('confirm');
  assert.match(out, /Faltam 2 resposta/);
  const qf = path.join(root, '.kb/perguntas.md');
  fs.writeFileSync(qf, fs.readFileSync(qf, 'utf8').replace('**Resposta:** (preencher)', '**Resposta:** não, fica no repo api').replace('**Resposta:** (preencher)', '**Resposta:** nome e histórico de consultas'));
  out = await kb('confirm');
  assert.match(out, /Config fechada: 3 módulos/);
  assert.ok(fs.existsSync(path.join(root, 'docs/kb/domain/glossario.md')));
  assert.ok(fs.existsSync(path.join(root, 'docs/kb/domain/lgpd.md')));

  await kb('map');
  const index = JSON.parse(fs.readFileSync(path.join(root, 'docs/kb/generated/index.json'), 'utf8'));
  const ag = index.modules.find((m) => m.slug === 'agendamento');
  assert.equal(ag.dependsOn.pacientes, 1, 'grafo: agendamento usa pacientes');
  assert.equal(ag.dependsOn.compartilhado, 1, 'grafo: agendamento usa services');
  assert.equal(ag.tests.length, 1);
  assert.ok(ag.screens.some((s) => s.tela === 'AgendaScreen'));
  assert.ok(ag.e2e.some((e) => e.fluxo === '.maestro/agendar-consulta.yaml'), 'fluxo Maestro ligado ao módulo');
  assert.ok(!index.modules.flatMap((m) => m.files).includes('src/generated/schema.ts'), 'exclude da config');
  assert.ok(fs.existsSync(path.join(root, '.claude/rules/kb-agendamento.md')));
  assert.match(fs.readFileSync(path.join(root, 'docs/kb/INDEX.md'), 'utf8'), /sem doc/);

  calls = [];
  await kb('synthesize', '--all');
  const sent = calls.map((c) => c.messages[0].content).join('\n');
  assert.ok(sent.includes('ANTECEDENCIA_MINIMA_HORAS'), 'synthesize manda o código do módulo');
  assert.ok(!sent.includes('joao@exemplo.com.br') && !sent.includes('123.456.789-09') && !sent.includes('abcd1234segredo'), 'código vai redigido');
  assert.ok(!sent.includes('pacientes-reais'), 'arquivo sensível não vai');
  const doc = fs.readFileSync(path.join(root, 'docs/kb/modules/agendamento.md'), 'utf8');
  assert.match(doc, /^---\nmodulo: Agendamento/);
  assert.match(doc, /revisado: false/);
  assert.match(fs.readFileSync(path.join(root, 'docs/kb/INDEX.md'), 'utf8'), /rascunho da IA/);

  sh('git', ['add', '-A']); sh('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'kb']);
  const base = sh('git', ['rev-parse', 'HEAD']).trim();
  // O doc foi gerado antes do commit "kb": source_commit aponta para "inicial", e o commit "kb" não tocou código.
  out = await kb('check');
  assert.match(out, /Agendamento \| 📝/);

  write('src/features/agendamento/regras.ts', 'export const ANTECEDENCIA_MINIMA_HORAS = 48;\n');
  sh('git', ['add', '-A']); sh('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'muda regra']);
  out = await kb('check');
  assert.match(out, /Agendamento \| ⚠️/);
  assert.match(out, /Pacientes \| 📝/);

  out = await kb('changed', `${base}..HEAD`);
  assert.equal(out.trim(), 'agendamento');

  calls = [];
  await kb('synthesize', '--changed', `${base}..HEAD`);
  assert.equal(calls.length, 1, 'só o módulo tocado é ressintetizado');
  assert.match(calls[0].messages[0].content, /Doc atual \(atualize/);
});

test('dry-run grava o prompt e não chama a API', () => {
  const before = calls.length;
  const out = execFileSync('node', [CLI, 'synthesize', '--modules', 'pacientes', '--root', root], { encoding: 'utf8', env: { ...process.env, KB_DRY_RUN: '1', ANTHROPIC_API_KEY: '' } });
  assert.match(out, /prompt gravado em/);
  assert.equal(calls.length, before);
  assert.ok(fs.readdirSync(path.join(root, '.kb/prompts')).some((f) => f.includes('synthesize-pacientes')));
});
