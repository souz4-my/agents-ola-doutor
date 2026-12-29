// .kb/perguntas.md — o time responde no próprio arquivo, numa linha "Resposta:".
import fs from 'node:fs';

const EMPTY = /^\s*(\(preencher\)|-|tbd|\?)?\s*$/i;

export function renderQuestions(questions, { repoName, commit }) {
  const head = `# Perguntas para montar a base de conhecimento${repoName ? ` · ${repoName}` : ''}

Geradas pelo \`kb discover\`${commit ? ` no commit \`${commit}\`` : ''}. Responda na linha **Resposta:** de cada uma
(pode escrever várias linhas logo abaixo dela). Quando todas estiverem respondidas, rode \`kb confirm\`.
Se uma pergunta não fizer sentido, responda "não se aplica" e diga o porquê.

`;
  const body = questions.map((q, i) => {
    const id = q.id || `Q${i + 1}`;
    const opts = q.options?.length ? `\nOpções sugeridas: ${q.options.join(' · ')}` : '';
    const why = q.why ? `\n_Por que importa:_ ${q.why}` : '';
    return `### ${id} · ${q.question}${why}${opts}\n\n**Resposta:** (preencher)\n`;
  }).join('\n');
  return head + body;
}

export function parseAnswers(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const blocks = txt.split(/^### /m).slice(1);
  return blocks.map((b) => {
    const [titleLine, ...rest] = b.split('\n');
    const [id, ...q] = titleLine.split(' · ');
    const restTxt = rest.join('\n');
    const i = restTxt.indexOf('**Resposta:**');
    const answer = i < 0 ? '' : restTxt.slice(i + '**Resposta:**'.length).trim();
    return { id: id.trim(), question: q.join(' · ').trim(), answer, answered: !EMPTY.test(answer) };
  });
}
