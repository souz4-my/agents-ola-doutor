// .kb/perguntas.md — o time responde no arquivo, na issue ou num comentário, de forma assíncrona.
import fs from 'node:fs';

const EMPTY = /^\s*(\(preencher\)|-|tbd|\?)?\s*$/i;

export function renderQuestions(questions, { repoName, commit, resume, branch } = {}) {
  const head = `# Perguntas para montar a base de conhecimento${repoName ? ` · ${repoName}` : ''}

Geradas pelo \`kb start\`${commit ? ` no commit \`${commit}\`` : ''}. Responda quando puder, sem pressa:

${branch
    ? `- **Neste arquivo, na branch \`${branch}\`:** abra no GitHub, clique no lápis, troque "(preencher)" pela resposta e faça commit direto na branch.\n`
    : '- **Na issue:** edite esta descrição e troque "(preencher)" pela resposta, ou comente `Q3: sua resposta`.\n- **No arquivo:** edite `.kb/perguntas.md` num PR.\n'}
Pergunta sem resposta não trava nada: a base sai com a melhor suposição e a pergunta fica listada como "em aberto".
Se uma pergunta não fizer sentido, responda "não se aplica" e diga o porquê.
${resume ? `\nQuando estiver bom, quem for rodar continua com:\n\n\`\`\`\n${resume}\n\`\`\`\n` : ''}
`;
  const body = questions.map((q, i) => {
    const id = q.id || `Q${i + 1}`;
    const opts = q.options?.length ? `\nOpções sugeridas: ${q.options.join(' · ')}` : '';
    const why = q.why ? `\n_Por que importa:_ ${q.why}` : '';
    return `### ${id} · ${q.question}${why}${opts}\n\n**Resposta:** (preencher)\n`;
  }).join('\n');
  return head + body;
}

export function parseAnswersText(txt) {
  const blocks = txt.replace(/\r\n/g, '\n').split(/^### /m).slice(1);
  return blocks.map((b) => {
    const [titleLine, ...rest] = b.split('\n');
    const [id, ...q] = titleLine.split(' · ');
    const restTxt = rest.join('\n');
    const i = restTxt.indexOf('**Resposta:**');
    const answer = i < 0 ? '' : restTxt.slice(i + '**Resposta:**'.length).trim();
    return { id: id.trim(), question: q.join(' · ').trim(), answer, answered: !EMPTY.test(answer) };
  }).filter((a) => /^Q\d+$/.test(a.id));
}

export function parseAnswers(file) {
  try { return parseAnswersText(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
