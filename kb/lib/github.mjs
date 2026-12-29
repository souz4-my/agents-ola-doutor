// GitHub: descobrir o repositório, abrir issue com as perguntas e ler respostas de um link.
// Token: GITHUB_TOKEN ou GH_TOKEN (no Actions, o GITHUB_TOKEN do próprio workflow basta).
// KB_GITHUB_API troca a URL da API (testes ou GitHub Enterprise).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFromRemote } from './gitops.mjs';

const API = () => process.env.KB_GITHUB_API || 'https://api.github.com';
const token = () => process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const GITHUB_HOSTS = new Set(['github.com', 'api.github.com', 'raw.githubusercontent.com']);

function headers(url) {
  const h = { accept: 'application/vnd.github+json', 'user-agent': 'kb-agents-ola-doutor' };
  const host = new URL(url).hostname;
  // O token só vai para o GitHub (ou para a API configurada), nunca para outro endereço.
  if (token() && (GITHUB_HOSTS.has(host) || url.startsWith(API()))) h.authorization = `Bearer ${token()}`;
  return h;
}

async function getJSON(url) {
  const res = await fetch(url, { headers: headers(url) });
  if (!res.ok) throw new Error(`GitHub ${res.status} em ${url}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// owner/repo: do Actions, de --repo ou do remote "origin".
export function repoSlug(root, explicit) {
  if (explicit) return explicit;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const url = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    return m ? m[1] : null;
  } catch { return null; }
}

export async function createIssue(repo, { title, body, labels = [] }) {
  if (!token()) throw new Error('Para abrir a issue, defina GITHUB_TOKEN ou GH_TOKEN (no Actions já existe).');
  const url = `${API()}/repos/${repo}/issues`;
  const post = (payload) => fetch(url, { method: 'POST', headers: { ...headers(url), 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  let res = await post({ title, body, labels });
  if (res.status === 422 && labels.length) res = await post({ title, body }); // etiqueta sem permissão: abre sem ela
  if (!res.ok) throw new Error(`Não consegui abrir a issue (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return { number: j.number, url: j.html_url };
}

// Lê o texto das respostas de: caminho local, issue do GitHub, arquivo no GitHub (blob ou raw) ou outra URL https.
export async function loadAnswersText(src, root) {
  if (src.startsWith('git:')) {
    // git:<branch>[:<arquivo>] — lê de origin/<branch> com as credenciais git de quem roda.
    const [, ...rest] = src.split(':');
    const file = rest.length > 1 ? rest.pop() : '.kb/perguntas.md';
    const branch = rest.join(':');
    return { text: readFromRemote(root, branch, file), from: `origin/${branch}:${file}` };
  }
  if (!/^https?:\/\//.test(src)) {
    const p = path.isAbsolute(src) ? src : path.join(root, src);
    if (!fs.existsSync(p)) throw new Error(`Arquivo de respostas não encontrado: ${p}`);
    return { text: fs.readFileSync(p, 'utf8'), from: p };
  }
  const u = new URL(src);
  if (u.hostname === 'github.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    const [owner, repo, kind, ...rest] = parts;
    if (kind === 'issues' && rest[0]) {
      // Corpo da issue (o time edita a própria issue) + comentários com "Resposta:" (quem preferir comentar).
      const issue = await getJSON(`${API()}/repos/${owner}/${repo}/issues/${rest[0]}`);
      let text = issue.body || '';
      const comments = await getJSON(`${API()}/repos/${owner}/${repo}/issues/${rest[0]}/comments?per_page=100`);
      text = mergeCommentAnswers(text, comments.map((c) => c.body || ''));
      return { text, from: issue.html_url || src };
    }
    if (kind === 'blob' && rest.length >= 2) {
      // github.com/o/r/blob/<ref>/<caminho>: a API de conteúdo funciona em repo privado com token.
      // A branch pode ter "/" (kb/inicial), então tenta cada corte entre ref e caminho.
      let lastErr;
      for (let k = 1; k < rest.length; k++) {
        const ref = rest.slice(0, k).join('/');
        const file = rest.slice(k).join('/');
        try {
          const j = await getJSON(`${API()}/repos/${owner}/${repo}/contents/${file}?ref=${encodeURIComponent(ref)}`);
          return { text: Buffer.from(j.content, 'base64').toString('utf8'), from: src };
        } catch (e) { lastErr = e; }
      }
      throw lastErr;
    }
  }
  const res = await fetch(src, { headers: headers(src) });
  if (!res.ok) throw new Error(`Não consegui ler ${src} (${res.status}).`);
  return { text: await res.text(), from: src };
}

// Um comentário "Q3: resposta" ou "### Q3 … **Resposta:** …" preenche a Q3 se ela estiver vazia no corpo.
export function mergeCommentAnswers(body, comments) {
  let out = body;
  for (const c of comments) {
    for (const m of c.matchAll(/(?:^|\n)\s*(?:###\s*)?(Q\d+)\s*[:·-]\s*([\s\S]*?)(?=\n\s*(?:###\s*)?Q\d+\s*[:·-]|$)/g)) {
      const id = m[1];
      const answer = m[2].replace(/^[\s\S]*?\*\*Resposta:\*\*\s*/, '').trim();
      if (!answer) continue;
      const rx = new RegExp(`(### ${id} · [^\\n]*\\n[\\s\\S]*?\\*\\*Resposta:\\*\\*)\\s*\\(preencher\\)`);
      out = out.replace(rx, `$1 ${answer}`);
    }
  }
  return out;
}
