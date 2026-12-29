// Fatos do repositório coletados sem IA: linguagens, manifestos, pastas, testes.
// É a matéria-prima da descoberta e também vai para o repo-map.
import path from 'node:path';
import { walk, readText, fileSize, matchAny } from './fsutil.mjs';

const LANG = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript (TSX)', '.js': 'JavaScript', '.jsx': 'JavaScript (JSX)',
  '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.dart': 'Dart', '.kt': 'Kotlin', '.kts': 'Kotlin script',
  '.java': 'Java', '.swift': 'Swift', '.m': 'Objective-C', '.mm': 'Objective-C++', '.py': 'Python',
  '.rb': 'Ruby', '.go': 'Go', '.php': 'PHP', '.cs': 'C#', '.sql': 'SQL', '.graphql': 'GraphQL',
  '.gql': 'GraphQL', '.yaml': 'YAML', '.yml': 'YAML', '.json': 'JSON', '.md': 'Markdown',
  '.html': 'HTML', '.css': 'CSS', '.scss': 'SCSS', '.vue': 'Vue', '.svelte': 'Svelte', '.prisma': 'Prisma',
};

const MANIFESTS = [
  'package.json', 'pubspec.yaml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'Podfile', 'Package.swift', 'app.json', 'app.config.js', 'app.config.ts', 'eas.json', 'tsconfig.json',
  'babel.config.js', 'metro.config.js', 'requirements.txt', 'pyproject.toml', 'go.mod', 'Gemfile',
  'composer.json', 'docker-compose.yml', 'Dockerfile', 'firebase.json', 'nx.json', 'turbo.json', 'lerna.json',
];

export const TEST_GLOBS = [
  '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/test/**', '**/tests/**', '**/*_test.dart',
  '**/androidTest/**', '**/*Tests.swift', '**/*Test.kt', '**/*Test.java',
];
export const E2E_GLOBS = ['.maestro/**', '**/.maestro/**', 'maestro/**', '**/maestro/**', '**/e2e/**', '**/*.e2e.*', '**/detox/**'];

function summarizeManifest(rel, txt) {
  const base = path.basename(rel);
  if (base === 'package.json') {
    try {
      const j = JSON.parse(txt);
      return {
        name: j.name, scripts: Object.keys(j.scripts || {}),
        dependencies: Object.keys(j.dependencies || {}), devDependencies: Object.keys(j.devDependencies || {}),
        workspaces: j.workspaces,
      };
    } catch { return { erro: 'package.json inválido' }; }
  }
  // Para os demais, só as primeiras linhas: dá para reconhecer a stack sem mandar o arquivo todo.
  return { trecho: txt.split('\n').slice(0, 60).join('\n') };
}

export function collectFacts(root, { exclude = [] } = {}) {
  const files = walk(root, { exclude });
  const byExt = {};
  const byTopDir = {};
  let totalBytes = 0;
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    const lang = LANG[ext] || (ext || '(sem extensão)');
    byExt[lang] = (byExt[lang] || 0) + 1;
    const top = f.includes('/') ? f.split('/')[0] + '/' : '(raiz)';
    byTopDir[top] = (byTopDir[top] || 0) + 1;
    totalBytes += fileSize(root, f);
  }

  // Árvore de pastas até 3 níveis, com contagem de arquivos.
  const dirs = {};
  for (const f of files) {
    const parts = f.split('/').slice(0, -1);
    for (let d = 1; d <= Math.min(3, parts.length); d++) {
      const k = parts.slice(0, d).join('/') + '/';
      dirs[k] = (dirs[k] || 0) + 1;
    }
  }

  const manifests = {};
  for (const f of files) {
    if (MANIFESTS.includes(path.basename(f)) && f.split('/').length <= 4) {
      const txt = readText(root, f, 60_000);
      if (txt != null) manifests[f] = summarizeManifest(f, txt);
    }
  }

  const tests = files.filter((f) => matchAny(f, TEST_GLOBS));
  const e2e = files.filter((f) => matchAny(f, E2E_GLOBS));
  const ci = files.filter((f) => f.startsWith('.github/workflows/') || f === '.gitlab-ci.yml' || f.startsWith('.circleci/') || f === 'bitrise.yml' || f === 'codemagic.yaml');
  const docs = files.filter((f) => /(^|\/)(README|CONTRIBUTING|ARCHITECTURE|CLAUDE|AGENTS)\.md$/i.test(f) || f.startsWith('.claude/'));

  return {
    totalFiles: files.length,
    totalBytes,
    languages: Object.fromEntries(Object.entries(byExt).sort((a, b) => b[1] - a[1])),
    topDirs: byTopDir,
    dirs: Object.fromEntries(Object.entries(dirs).sort()),
    manifests,
    tests: { count: tests.length, sample: tests.slice(0, 40) },
    e2e: { count: e2e.length, sample: e2e.slice(0, 40) },
    ci,
    docs,
    files,
  };
}
