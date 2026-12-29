// .kb/perguntas.md — o time responde no arquivo, na issue ou num comentário, de forma assíncrona.
import fs from 'node:fs';

const EMPTY = /^\s*(\(preencher\)|-|tbd|\?)?\s*$/i;

export function renderQuestions(questions, { repoName, commit, resume, branch } = {}) {
  const groups = {};
  for (const q of questions) (groups[q.para || q.for || 'time'] ||= []).push(q);
  const head = `# Perguntas para montar a base de conhecimento${repoName ? ` · ${repoName}` : ''}

Geradas pelo \`kb start\`${commit ? ` no commit \`${commit}\`` : ''}. São ${questions.length} perguntas que o código sozinho não responde.
Cada resposta vira parte da base que os agentes leem antes de mexer no app.

## Como responder

${branch
    ? `1. Abra este arquivo no GitHub, na branch \`${branch}\`, e clique no lápis (Edit this file).
2. Em cada pergunta, troque \`(preencher)\` pela resposta, na mesma linha ou nas linhas logo abaixo. Pode ser curta.
3. Faça commit direto na branch \`${branch}\` (Commit changes). Várias pessoas podem responder, cada uma a sua parte.
4. Avise quem roda o kb. Ele continua com o comando do fim desta seção, que busca o arquivo na branch.
`
    : `- **Na issue:** edite a descrição e troque "(preencher)" pela resposta, ou comente \`Q3: sua resposta\`.
- **No arquivo:** edite \`.kb/perguntas.md\` num PR, trocando "(preencher)" pela resposta.
`}
- Não precisa responder tudo: pergunta sem resposta não trava nada. A base sai com a melhor suposição e a pergunta fica
  listada como "em aberto" no \`docs/kb/INDEX.md\`. Quando a resposta vier, rode o kb de novo com \`--all\`.
- Se uma pergunta não fizer sentido, responda "não se aplica" e diga o porquê.
- Não escreva senhas, tokens nem dados de pacientes aqui: este arquivo fica no repositório.
${resume ? `\nPara continuar depois das respostas:\n\n\`\`\`\n${resume}\n\`\`\`\n` : ''}
`;
  const body = Object.entries(groups).map(([who, qs]) => `## Para ${who}\n\n` + qs.map((q) => {
    const id = q.id || `Q${questions.indexOf(q) + 1}`;
    const opts = q.options?.length ? `\n_Opções sugeridas:_ ${q.options.join(' · ')}` : '';
    const why = q.why ? `\n_Por que importa:_ ${q.why}` : '';
    const assumed = q.assumed || q.suposicao ? `\n_Se ninguém responder, a base assume:_ ${q.assumed || q.suposicao}` : '';
    return `### ${id} · ${q.question}${why}${assumed}${opts}\n\n**Resposta:** (preencher)\n`;
  }).join('\n')).join('\n');
  return head + body;
}

export function parseAnswersText(txt) {
  const blocks = txt.replace(/\r\n/g, '\n').split(/^### /m).slice(1);
  return blocks.map((b) => {
    const [titleLine, ...rest] = b.split('\n');
    const [id, ...q] = titleLine.split(' · ');
    const restTxt = rest.join('\n');
    const i = restTxt.indexOf('**Resposta:**');
    const answer = i < 0 ? '' : restTxt.slice(i + '**Resposta:**'.length).split(/^## /m)[0].trim();
    return { id: id.trim(), question: q.join(' · ').trim(), answer, answered: !EMPTY.test(answer) };
  }).filter((a) => /^Q\d+$/.test(a.id));
}

export function parseAnswers(file) {
  try { return parseAnswersText(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
