// Chamada à IA sem dependências, por um de dois caminhos:
//   api          → Messages API da Anthropic, com ANTHROPIC_API_KEY (o padrão quando a chave existe)
//   claude-code  → o Claude Code instalado na máquina (`claude -p`), com o login de quem roda e sem ferramentas
// Variáveis: KB_BACKEND (api|claude-code; sem ela: api se houver chave, senão claude-code), ANTHROPIC_API_KEY,
// KB_MODEL, KB_API_URL (testes), KB_CLAUDE_BIN (testes), KB_TIMEOUT_MIN (claude-code, padrão 20), KB_DRY_RUN=1.
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { writeFile } from './fsutil.mjs';
import { noteUsage } from './audit.mjs';

export const DEFAULT_MODEL = 'claude-sonnet-5-6';

export function backend() {
  const b = process.env.KB_BACKEND || (process.env.ANTHROPIC_API_KEY ? 'api' : 'claude-code');
  if (!['api', 'claude-code'].includes(b)) throw new Error(`KB_BACKEND deve ser api ou claude-code (veio "${b}").`);
  return b;
}

// Modelo registrado nos docs: o que foi pedido, ou o padrão de cada caminho.
export const modelLabel = () => process.env.KB_MODEL || (backend() === 'api' ? DEFAULT_MODEL : 'claude-code (modelo padrão do login)');

// `claude -p` sem ferramentas: só gera texto a partir do prompt. Roda fora do repositório para não carregar o
// CLAUDE.md, os hooks e as configurações do app.
function askClaudeCode({ system, prompt, label }) {
  const bin = process.env.KB_CLAUDE_BIN || 'claude';
  const args = ['-p', '--output-format', 'json', '--tools', '', '--system-prompt', system, '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands'];
  if (process.env.KB_MODEL) args.push('--model', process.env.KB_MODEL);
  const timeoutMs = Number(process.env.KB_TIMEOUT_MIN || 20) * 60_000;
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let child;
    try { child = spawn(bin, args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }); }
    catch (e) { reject(new Error(`Não consegui rodar o Claude Code ("${bin}"): ${e.message}`)); return; }
    const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `Claude Code não encontrado ("${bin}"). Instale e faça login, ou use KB_BACKEND=api com ANTHROPIC_API_KEY.` : e.message)); });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop()); } catch {}
      if (signal) return reject(new Error(`Claude Code parou em ${label} (${signal}; limite de ${timeoutMs / 60000} min por chamada).`));
      if (!j) return reject(new Error(`Claude Code não devolveu JSON em ${label} (código ${code}): ${(err || out).trim().slice(0, 300)}`));
      if (j.is_error || code !== 0) return reject(new Error(`Claude Code em ${label}: ${String(j.result || err || `código ${code}`).slice(0, 300)}`));
      const usage = { input_tokens: (j.usage?.input_tokens || 0) + (j.usage?.cache_read_input_tokens || 0) + (j.usage?.cache_creation_input_tokens || 0), output_tokens: j.usage?.output_tokens || 0 };
      resolve({ text: String(j.result || ''), usage, model: process.env.KB_MODEL || 'claude-code', cost: j.total_cost_usd || 0 });
    });
    child.stdin.end(prompt);
  });
}

export class DryRun extends Error {}

export async function ask({ system, prompt, maxTokens = 8000, label = 'chamada', root, dryRun }) {
  const model = process.env.KB_MODEL || DEFAULT_MODEL;
  const isDry = dryRun ?? process.env.KB_DRY_RUN === '1';
  if (isDry) {
    // Modo auditoria: grava exatamente o que sairia e não chama nada.
    const file = path.join(root || '.', '.kb', 'prompts', `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.md`);
    writeFile(file, `# ${label}\nmodelo: ${model}\n\n## system\n\n${system}\n\n## prompt\n\n${prompt}\n`);
    throw new DryRun(file);
  }
  if (backend() === 'claude-code') {
    const r = await askClaudeCode({ system, prompt, label });
    noteUsage(label, r.usage, { cost: r.cost });
    return r;
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('KB_BACKEND=api pede ANTHROPIC_API_KEY. Sem chave, use o login do Claude Code (tire KB_BACKEND) ou KB_DRY_RUN=1 para só gerar os prompts.');
  const url = process.env.KB_API_URL || 'https://api.anthropic.com/v1/messages';

  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] }),
    });
    if (res.ok) {
      const data = await res.json();
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      noteUsage(label, data.usage || {});
      return { text, usage: data.usage || {}, model: data.model || model };
    }
    const body = await res.text();
    lastErr = new Error(`API ${res.status}: ${body.slice(0, 400)}`);
    if (![429, 500, 502, 503, 529].includes(res.status)) break;
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  throw lastErr;
}

// Extrai o primeiro bloco JSON da resposta (com ou sem ```json).
export function parseJSON(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  return JSON.parse(raw);
}
