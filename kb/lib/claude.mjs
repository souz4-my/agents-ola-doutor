// Chamada à API da Anthropic (Messages API) sem dependências.
// Variáveis: ANTHROPIC_API_KEY (obrigatória), KB_MODEL, KB_API_URL (testes), KB_DRY_RUN=1.
import path from 'node:path';
import { writeFile } from './fsutil.mjs';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';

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
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY não definida. Use KB_DRY_RUN=1 para só gerar os prompts.');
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
