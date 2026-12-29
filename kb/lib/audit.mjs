// Auditoria de cada execução do kb: quem rodou, quando, com que parâmetros, o que varreu e o que saiu.
//   .kb/audit/<id>.json   → um arquivo por execução (versionado, vai no commit do kb)
//   docs/kb/AUDIT.md      → resumo legível: todas as execuções e o detalhe da última
// Nada de segredo entra aqui: das variáveis de ambiente só se registra se a chave existe, nunca o valor.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJSON, writeJSON, writeFile } from './fsutil.mjs';
import { paths, loadConfig, readFrontMatter } from './config.mjs';
import { collectFacts } from './facts.mjs';
import { parseAnswers } from './questions.mjs';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const auditDir = (root) => path.join(root, '.kb', 'audit');
export const AUDIT_MD = (root) => path.join(root, 'docs', 'kb', 'AUDIT.md');

let current = null; // execução em andamento, para os estágios anotarem eventos sem passar parâmetro

function sh(cwd, args) {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// Hora local com fuso, para quem lê no Brasil: 2026-12-29 15:02:11 -03:00
export function localTime(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const pad = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const local = new Date(d.getTime() + off * 60000).toISOString().slice(0, 19).replace('T', ' ');
  return `${local} ${off >= 0 ? '+' : '-'}${pad(off / 60)}:${pad(off % 60)}`;
}

// Tira usuário e token de um remote https (https://user:token@github.com/...).
export function cleanRemote(url) {
  return url ? url.replace(/^(https?:\/\/)[^@/]+@/, '$1') : null;
}

// Impressão digital do código do kb que rodou: muda se alguém editar qualquer arquivo dele.
function toolHash() {
  const h = crypto.createHash('sha256');
  const walkDir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkDir(p);
      else if (e.isFile()) { h.update(path.relative(TOOL_ROOT, p)); h.update(fs.readFileSync(p)); }
    }
  };
  walkDir(path.join(TOOL_ROOT, 'kb'));
  return h.digest('hex').slice(0, 16);
}

function toolInfo() {
  const pkg = readJSON(path.join(TOOL_ROOT, 'package.json'), {});
  const commit = sh(TOOL_ROOT, ['rev-parse', '--short=12', 'HEAD']) || null;
  const dirty = commit ? sh(TOOL_ROOT, ['status', '--porcelain', '--', 'kb']) !== '' : null;
  return { version: pkg.version || null, commit, branch: sh(TOOL_ROOT, ['rev-parse', '--abbrev-ref', 'HEAD']) || null, kb_alterado_localmente: dirty, sha256_kb: toolHash() };
}

function scanSnapshot(root) {
  const cfg = loadConfig(root);
  const f = collectFacts(root, { exclude: cfg?.exclude || [] });
  const dirs = Object.entries(f.dirs);
  return {
    arquivos: f.totalFiles,
    bytes: f.totalBytes,
    pastas: dirs.length,
    pastas_da_raiz: f.topDirs,
    estrutura: Object.fromEntries(dirs.slice(0, 500)),
    estrutura_cortada: dirs.length > 500,
    linguagens: f.languages,
    manifestos: Object.keys(f.manifests),
    testes: f.tests.count,
    e2e: f.e2e.count,
    ci: f.ci,
    exclusoes_da_config: cfg?.exclude || [],
    sensiveis_da_config: cfg?.sensitive || [],
  };
}

export function begin(root, { command, argv = [], params = {} }) {
  const id = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`;
  const remote = cleanRemote(sh(root, ['remote', 'get-url', 'origin']));
  current = {
    id,
    comando: command,
    linha_de_comando: ['kb', ...argv].join(' '),
    situacao: 'rodando',
    inicio: localTime(),
    inicio_iso: new Date().toISOString(),
    fim: null,
    quem: { git_user_name: sh(root, ['config', 'user.name']) || null, maquina: os.hostname(), sistema: `${os.type()} ${os.release()}`, usuario_do_sistema: os.userInfo().username },
    ferramenta: { ...toolInfo(), node: process.version },
    repositorio: { pasta: root, remoto: remote, branch_no_inicio: sh(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || null, commit_no_inicio: sh(root, ['rev-parse', '--short=12', 'HEAD']) || null },
    parametros: {
      ...params,
      ambiente: {
        KB_BACKEND: process.env.KB_BACKEND || null,
        KB_MODEL: process.env.KB_MODEL || null,
        KB_MAX_CHARS: process.env.KB_MAX_CHARS || null,
        KB_DRY_RUN: process.env.KB_DRY_RUN || null,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ? 'definida (valor não registrado)' : 'não definida',
        GITHUB_ACTIONS: process.env.GITHUB_ACTIONS || null,
      },
    },
    varredura: scanSnapshot(root),
    eventos: [],
    chamadas_ia: { quantidade: 0, tokens_entrada: 0, tokens_saida: 0, custo_usd: 0 },
    eventos_git: [],
  };
  save(root);
  return current;
}

export const run = () => current;

export function note(msg) {
  if (current) current.eventos.push({ hora: localTime(), msg: String(msg).slice(0, 300) });
}

export function noteGit(acao, ok, detalhe) {
  if (current) current.eventos_git.push({ hora: localTime(), acao, ok, ...(detalhe ? { detalhe: String(detalhe).slice(0, 200) } : {}) });
}

export function noteUsage(label, usage = {}, extra = {}) {
  if (!current) return;
  const c = current.chamadas_ia;
  c.quantidade++;
  c.tokens_entrada += usage.input_tokens || 0;
  c.tokens_saida += usage.output_tokens || 0;
  if (extra.cost) c.custo_usd = Math.round((c.custo_usd + extra.cost) * 10000) / 10000;
  c.ultima = label;
}

export function finish(root, situacao, error) {
  if (!current) return null;
  current.situacao = situacao;
  current.fim = localTime();
  current.duracao_s = Math.round((Date.now() - Date.parse(current.inicio_iso)) / 1000);
  if (error) current.erro = String(error.message || error).slice(0, 500);
  current.repositorio.branch_no_fim = sh(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || null;
  save(root);
  return current;
}

export function save(root) {
  if (!current) return;
  writeJSON(path.join(auditDir(root), `${current.id}.json`), current);
  writeFile(AUDIT_MD(root), render(root));
}

function allRuns(root) {
  const d = auditDir(root);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => readJSON(path.join(d, f))).filter(Boolean);
}

const tree = (estrutura) => Object.entries(estrutura).map(([dir, n]) => `${'  '.repeat(dir.split('/').length - 2)}${dir.split('/').slice(-2, -1)[0]}/ (${n})`).join('\n');

function render(root) {
  const p = paths(root);
  const runs = allRuns(root);
  const last = runs.at(-1);
  const cfg = loadConfig(root);
  const index = readJSON(path.join(p.generated, 'index.json'));
  const answers = parseAnswers(p.questions) || [];
  const demandas = fs.existsSync(path.join(p.docs, 'demandas'))
    ? fs.readdirSync(path.join(p.docs, 'demandas')).sort().map((d) => ({ id: d, ...readJSON(path.join(p.docs, 'demandas', d, 'pontuacao.json'), {}) }))
    : [];
  const L = [];
  L.push('<!-- gerado pelo kb a cada execução — não edite à mão -->');
  L.push('# Auditoria do kb');
  L.push('');
  L.push('Cada execução do kb deixa aqui o que rodou, quem rodou, com quais parâmetros e o que varreu. O detalhe de cada uma');
  L.push('fica em `.kb/audit/<id>.json`.');
  L.push('');
  L.push('## Execuções');
  L.push('');
  L.push('| Execução | Comando | Quem | Início | Fim | Situação |');
  L.push('|---|---|---|---|---|---|');
  for (const r of runs.slice().reverse()) L.push(`| ${r.id} | \`${r.linha_de_comando}\` | ${r.quem?.git_user_name || '?'} (${r.quem?.maquina || '?'}) | ${r.inicio} | ${r.fim || 'em andamento'} | ${r.situacao}${r.erro ? `: ${r.erro.replace(/\|/g, '/').slice(0, 120)}` : ''} |`);
  if (!last) return L.join('\n') + '\n';

  L.push('');
  L.push(`## Última execução: ${last.id}`);
  L.push('');
  L.push(`- **Comando exato:** \`${last.linha_de_comando}\``);
  L.push(`- **Situação:** ${last.situacao}${last.erro ? ` (${last.erro})` : ''}`);
  L.push(`- **Início:** ${last.inicio} · **Fim:** ${last.fim || 'em andamento'}${last.duracao_s != null ? ` · **Duração:** ${Math.round(last.duracao_s / 60)} min` : ''}`);
  L.push(`- **Quem:** git user.name \`${last.quem.git_user_name || '(não configurado)'}\`, máquina \`${last.quem.maquina}\` (${last.quem.sistema}), usuário \`${last.quem.usuario_do_sistema}\``);
  L.push(`- **Repositório:** ${last.repositorio.remoto || '(sem remote)'} · branch no início \`${last.repositorio.branch_no_inicio}\` no commit \`${last.repositorio.commit_no_inicio}\`${last.repositorio.branch_no_fim ? ` · branch no fim \`${last.repositorio.branch_no_fim}\`` : ''}`);
  L.push(`- **kb usado:** versão ${last.ferramenta.version || '?'}, commit \`${last.ferramenta.commit || '?'}\` (${last.ferramenta.branch || '?'})${last.ferramenta.kb_alterado_localmente ? ', **com mudanças locais no código do kb**' : ''}, impressão do código \`${last.ferramenta.sha256_kb}\`, Node ${last.ferramenta.node}`);
  const ia = last.chamadas_ia;
  L.push(`- **Chamadas à IA:** ${ia.quantidade} · tokens de entrada ${ia.tokens_entrada} · de saída ${ia.tokens_saida}${ia.custo_usd ? ` · custo informado US$ ${ia.custo_usd}` : ''}`);
  L.push('');
  L.push('### Parâmetros usados');
  L.push('');
  L.push('| Parâmetro | Valor |');
  L.push('|---|---|');
  for (const [k, v] of Object.entries(last.parametros)) {
    if (k === 'ambiente') continue;
    L.push(`| --${k} | ${v === true ? 'sim' : v === false ? 'não' : v == null ? '—' : `\`${v}\``} |`);
  }
  for (const [k, v] of Object.entries(last.parametros.ambiente || {})) L.push(`| ${k} | ${v == null ? '—' : `\`${v}\``} |`);
  L.push('');
  const v = last.varredura;
  L.push('### O que foi varrido');
  L.push('');
  L.push(`${v.arquivos} arquivos de texto em ${v.pastas} pastas (${Math.round(v.bytes / 1024)} KB), depois de tirar dependências, builds, binários,`);
  L.push('lockfiles e segredos (`.env*`, chaves, `google-services.json`…), que o kb nunca lê.');
  L.push('');
  L.push(`- **Manifestos lidos:** ${v.manifestos.map((m) => `\`${m}\``).join(', ') || 'nenhum'}`);
  L.push(`- **Testes:** ${v.testes} arquivos · **Fluxos e2e:** ${v.e2e} · **CI:** ${v.ci.map((c) => `\`${c}\``).join(', ') || 'nenhum'}`);
  L.push(`- **Exclusões da config:** ${v.exclusoes_da_config.map((g) => `\`${g}\``).join(', ') || 'nenhuma'} · **Sensíveis (nunca vão para a IA):** ${v.sensiveis_da_config.map((g) => `\`${g}\``).join(', ') || 'nenhum'}`);
  L.push(`- **Linguagens:** ${Object.entries(v.linguagens).slice(0, 10).map(([k, n]) => `${k} ${n}`).join(' · ')}`);
  L.push('');
  L.push('**Pastas da raiz varridas**');
  L.push('');
  L.push('| Pasta | Arquivos |');
  L.push('|---|---|');
  for (const [d, n] of Object.entries(v.pastas_da_raiz).sort((a, b) => b[1] - a[1])) L.push(`| ${d} | ${n} |`);
  L.push('');
  L.push('### Estrutura de pastas (até 3 níveis, com arquivos em cada uma)');
  L.push('');
  L.push('```');
  L.push(tree(v.estrutura) || '(só arquivos na raiz)');
  if (v.estrutura_cortada) L.push('… (cortado em 500 pastas)');
  L.push('```');
  L.push('');
  if (cfg) {
    L.push('### Módulos e cobertura');
    L.push('');
    if (index) {
      const covered = index.modules.reduce((s, m) => s + m.files.length, 0);
      L.push(`${covered} arquivos de código caem em algum módulo; ${index.orphanFiles.length} ficaram fora de todos${index.orphanFiles.length ? ' (lista em `generated/repo-map.md`)' : ''}.`);
      L.push('');
      L.push('| Módulo | Arquivos | Testes | Doc |');
      L.push('|---|---|---|---|');
      for (const m of index.modules) {
        const fm = readFrontMatter(path.join(p.modules, `${m.slug}.md`));
        L.push(`| ${m.name} | ${m.files.length} | ${m.tests.length} | ${!fm ? 'sem doc' : `${fm.meta.revisado ? 'revisado' : 'rascunho'} no commit \`${fm.meta.source_commit}\``} |`);
      }
    } else L.push(`Config com ${cfg.modules.length} módulos propostos (status: ${cfg.status}); mapa ainda não gerado.`);
    L.push('');
  }
  L.push('### Perguntas');
  L.push('');
  L.push(answers.length ? `${answers.filter((a) => a.answered).length} de ${answers.length} respondidas em \`.kb/perguntas.md\`.${(cfg?.openQuestions || []).length ? ` Em aberto na base: ${cfg.openQuestions.map((q) => q.id).join(', ')}.` : ''}` : 'Nenhuma pergunta gerada ainda.');
  L.push('');
  if (demandas.length) {
    L.push('### Demandas analisadas (teste da base)');
    L.push('');
    L.push('| Demanda | Commit | Nota | Módulos | Pasta | Arquivo |');
    L.push('|---|---|---|---|---|---|');
    for (const d of demandas.slice().reverse()) L.push(`| [${d.titulo || d.id}](demandas/${d.id}/analise.md) | \`${d.commit || '?'}\` | ${d.nota ?? '—'} | ${d.acerto_modulos ?? '—'}% | ${d.acerto_pasta ?? '—'}% | ${d.acerto_arquivo ?? '—'}% |`);
    L.push('');
  }
  if (last.eventos.length) {
    L.push('### Linha do tempo');
    L.push('');
    for (const e of last.eventos.slice(-60)) L.push(`- ${e.hora} · ${e.msg}`);
    L.push('');
  }
  if (last.eventos_git.length) {
    L.push('### Commits e pushes desta execução');
    L.push('');
    for (const e of last.eventos_git) L.push(`- ${e.hora} · ${e.acao} · ${e.ok ? 'ok' : `falhou${e.detalhe ? `: ${e.detalhe}` : ''}`}`);
    L.push('');
  }
  return L.join('\n') + '\n';
}
