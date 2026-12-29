// Estágio 4 · sintetizar: a IA escreve (ou atualiza) o doc de cada módulo a partir do código,
// do mapa gerado e do domínio. O doc sai como rascunho (revisado: false) para uma pessoa revisar.
import fs from 'node:fs';
import path from 'node:path';
import { readText, readJSON, writeFile } from '../lib/fsutil.mjs';
import { paths, loadConfig, isSensitive, readFrontMatter, writeFrontMatter } from '../lib/config.mjs';
import { ask, DryRun, modelLabel } from '../lib/claude.mjs';
import { note } from '../lib/audit.mjs';
import { redact } from '../lib/redact.mjs';
import { headCommit } from '../lib/git.mjs';

const MAX_CHARS = Number(process.env.KB_MAX_CHARS || 160_000); // ~40k tokens de código por módulo

const SYSTEM = `Você escreve a documentação de um módulo de código para a base de conhecimento do time.
Quem lê: agentes de código (Claude Code), devs, QA e tech lead. Escreva em português do Brasil, direto, sem enfeite.

Regras:
- Afirme só o que o código mostra. Cite o arquivo (\`caminho/arquivo.ext\`) ao lado de cada afirmação importante.
- O que você não conseguir confirmar vai para "Perguntas em aberto", não para o texto. Se uma pergunta do repositório
  ainda sem resposta (perguntas_em_aberto) afetar este módulo, repita-a ali com a suposição usada.
- Nunca copie valores de dados pessoais, de saúde ou segredos; fale de categorias ("CPF do paciente", "token da API").
- Não repita o mapa gerado (lista de arquivos, contagens): aponte para ele.
- Se já existir um doc, preserve o que as pessoas escreveram (sobretudo "Armadilhas" e trechos marcados como revisados)
  e só mude o que o código atual desmente ou o que é novo. Diga em "Mudanças nesta versão" o que mudou.
- Devolva só o markdown do corpo, começando pelo título "# <nome do módulo>", sem front-matter.

Seções, nesta ordem:
# <nome>
## Propósito            (2 a 4 frases: o que o módulo faz para o usuário ou para o sistema)
## Onde fica             (pastas e os 3 a 8 arquivos que importam, com uma linha cada)
## Como funciona         (fluxo principal, estados, chamadas a API/serviços)
## Regras de negócio     (lista; cada regra com o arquivo onde está)
## Dependências          (usa / é usado por, e o que quebra se mudar)
## Padrões de código     (como o código deste módulo é escrito: organização das pastas, componentes, estado,
                          chamadas de API e GraphQL, tratamento de erro, nomes; cite um arquivo que sirva de exemplo
                          para copiar e diga o que não copiar)
## Como fazer uma mudança aqui (passo a passo para uma demanda típica neste módulo: que arquivos criar ou mudar,
                          em que ordem, que testes escrever e que comando rodar para conferir)
## Dados sensíveis       (que categorias de dado passam aqui e o cuidado necessário; "nenhum identificado" se for o caso)
## Como testar           (testes existentes, fluxos e2e, o que falta cobrir, como rodar)
## Armadilhas            (o que um agente erraria aqui; legado a não copiar)
## Perguntas em aberto
## Mudanças nesta versão (só ao atualizar um doc existente)`;

function pickFiles(root, cfg, mod, info) {
  // Ordem: principais primeiro, depois o resto do módulo; testes por último.
  const ordered = [...new Set([...info.mainFiles, ...info.files.filter((f) => !info.tests.includes(f)), ...info.tests])];
  const parts = [];
  const skipped = [];
  let used = 0;
  for (const f of ordered) {
    if (isSensitive(cfg, f)) { skipped.push(`${f} (sensível)`); continue; }
    const src = readText(root, f, 60_000);
    if (src == null) continue;
    const block = `\n### ${f}\n\`\`\`\n${src}\n\`\`\`\n`;
    if (used + block.length > MAX_CHARS) {
      // Sem espaço: manda só as linhas de declaração, para o modelo ainda saber que existe.
      const sig = src.split('\n').filter((l) => /^\s*(export |public |class |interface |type |enum |fun |func |def |abstract |final |@\w+)/.test(l)).slice(0, 30).join('\n');
      const small = `\n### ${f} (só declarações)\n\`\`\`\n${sig}\n\`\`\`\n`;
      if (used + small.length > MAX_CHARS) { skipped.push(f); continue; }
      parts.push(small); used += small.length; continue;
    }
    parts.push(block); used += block.length;
  }
  return { text: parts.join(''), skipped };
}

function domainContext(p) {
  if (!fs.existsSync(p.domain)) return '';
  return fs.readdirSync(p.domain).filter((f) => f.endsWith('.md'))
    .map((f) => `\n### docs/kb/domain/${f}\n${fs.readFileSync(path.join(p.domain, f), 'utf8').slice(0, 12_000)}`).join('\n');
}

export async function synthesize(root, { modules: only, log = console.log, onlyMissing = false, onModule } = {}) {
  const p = paths(root);
  const cfg = loadConfig(root);
  if (!cfg) throw new Error('Sem .kb/config.json. Rode `kb start` e `kb resume` primeiro.');
  if (cfg.status !== 'pronto') log('Aviso: a config ainda não foi confirmada (`kb resume`). Seguindo mesmo assim.');
  const index = readJSON(path.join(p.generated, 'index.json'));
  if (!index) throw new Error('Sem docs/kb/generated/index.json. Rode `kb map` antes.');
  const commit = headCommit(root);
  const domain = domainContext(p);

  const targets = index.modules.filter((m) => !only || only.includes(m.slug));
  const results = [];
  for (const info of targets) {
    const mod = cfg.modules.find((m) => m.slug === info.slug);
    const docPath = path.join(p.modules, `${info.slug}.md`);
    const existing = readFrontMatter(docPath);
    if (onlyMissing && existing) { results.push({ slug: info.slug, skipped: 'já existe' }); continue; }
    if (!info.files.length) { log(`- ${info.name}: nenhum arquivo, pulando.`); results.push({ slug: info.slug, skipped: 'vazio' }); continue; }

    const { text: code, skipped } = pickFiles(root, cfg, mod, info);
    const mapView = {
      name: info.name, description: info.description, paths: info.paths, mainFiles: info.mainFiles,
      dependsOn: info.dependsOn, usedBy: info.usedBy, screens: info.screens, tests: info.tests, e2e: info.e2e,
      external: Object.keys(info.external).slice(0, 25),
    };
    const prompt = `Módulo: **${info.name}**

Contexto do repositório:
\`\`\`json
${JSON.stringify({ stack: cfg.stack, lgpd: cfg.lgpd || [], legacy: cfg.legacy || [], notes: cfg.notes || [], perguntas_em_aberto: cfg.openQuestions || [] }, null, 2)}
\`\`\`

Mapa gerado deste módulo:
\`\`\`json
${JSON.stringify(mapView, null, 2)}
\`\`\`
${domain ? `\nDocs de domínio:\n${domain}\n` : ''}
${existing ? `\nDoc atual (atualize, não reescreva do zero):\n\n${existing.body}\n` : ''}
Código do módulo:
${code}
${skipped.length ? `\nArquivos que não couberam ou foram excluídos (não invente o conteúdo deles): ${skipped.join(', ')}` : ''}`;

    const { text: safe, hits } = redact(prompt);
    let body;
    try {
      const r = await ask({ system: SYSTEM, prompt: safe, maxTokens: 8000, label: `synthesize-${info.slug}`, root });
      body = r.text.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1');
      results.push({ slug: info.slug, usage: r.usage, redacted: hits });
    } catch (e) {
      if (e instanceof DryRun) { log(`- ${info.name}: prompt gravado em ${e.message}`); results.push({ slug: info.slug, dryRun: e.message }); continue; }
      throw e;
    }

    const meta = {
      modulo: info.name,
      paths: info.paths,
      donos: existing?.meta.donos || mod?.owners || [],
      source_commit: commit,
      gerado_em: new Date().toISOString().slice(0, 10),
      gerado_por: modelLabel(),
      revisado: false,
      score: null,
    };
    writeFile(docPath, writeFrontMatter(meta) + '\n' + body + '\n');
    log(`- ${info.name}: doc ${existing ? 'atualizado' : 'criado'}${hits ? ` (${hits} trecho(s) mascarado(s))` : ''}.`);
    note(`doc do módulo ${info.name} ${existing ? 'atualizado' : 'criado'} (${info.files.length} arquivos${skipped.length ? `, ${skipped.length} de fora por tamanho ou sensibilidade` : ''})`);
    if (onModule) onModule(info); // ex.: commit e push a cada módulo, para a execução poder ser retomada e acompanhada
  }
  return results;
}
