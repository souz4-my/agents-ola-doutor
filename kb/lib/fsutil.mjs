// Leitura do repositório-alvo: caminhar pelos arquivos respeitando exclusões,
// casar globs simples e ler arquivos de texto com limite de tamanho.
import fs from 'node:fs';
import path from 'node:path';

// Sempre fora, mesmo que a config não diga: dependências, builds, binários e segredos.
export const ALWAYS_EXCLUDE = [
  '.git/**', 'node_modules/**', '**/node_modules/**', '.kb/prompts/**', '.kb/state/**',
  'build/**', '**/build/**', 'dist/**', '**/dist/**', '.dart_tool/**', '**/.dart_tool/**',
  'ios/Pods/**', '**/Pods/**', '.gradle/**', '**/.gradle/**', '.expo/**', 'coverage/**',
  '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.keystore', '**/*.jks',
  '**/google-services.json', '**/GoogleService-Info.plist', '**/*.mobileprovision',
  '**/*.lock', '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/pubspec.lock',
  '**/Podfile.lock', 'docs/kb/**',
];

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.ttf', '.otf', '.woff', '.woff2',
  '.mp3', '.mp4', '.mov', '.wav', '.pdf', '.zip', '.gz', '.jar', '.aar', '.so', '.a', '.dylib',
  '.class', '.o', '.bin', '.db', '.sqlite', '.realm', '.apk', '.aab', '.ipa', '.xcassets',
]);

const globCache = new Map();
export function globToRegExp(glob) {
  if (globCache.has(glob)) return globCache.get(glob);
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" casa zero ou mais pastas; "**" no fim casa tudo
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  const rx = new RegExp('^' + re + '$');
  globCache.set(glob, rx);
  return rx;
}

export function matchAny(rel, globs = []) {
  return globs.some((g) => globToRegExp(g).test(rel));
}

export function isBinary(rel) {
  return BINARY_EXT.has(path.extname(rel).toLowerCase());
}

// Lista arquivos do repo (caminhos relativos com "/"), ordenados.
export function walk(root, { exclude = [], maxFiles = 50000 } = {}) {
  const all = [...ALWAYS_EXCLUDE, ...exclude];
  const out = [];
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (matchAny(rel + '/', all) || matchAny(rel + '/x', all)) continue;
        stack.push(rel);
      } else if (e.isFile()) {
        if (matchAny(rel, all) || isBinary(rel)) continue;
        out.push(rel);
        if (out.length >= maxFiles) return out.sort();
      }
    }
  }
  return out.sort();
}

export function readText(root, rel, maxBytes = 200_000) {
  const p = path.join(root, rel);
  const st = fs.statSync(p);
  const fd = fs.openSync(p, 'r');
  try {
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    if (buf.includes(0)) return null; // binário disfarçado
    const txt = buf.toString('utf8');
    return st.size > maxBytes ? txt + '\n/* … arquivo cortado pelo kb … */\n' : txt;
  } finally { fs.closeSync(fd); }
}

export function fileSize(root, rel) {
  try { return fs.statSync(path.join(root, rel)).size; } catch { return 0; }
}

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

export function writeFile(p, content) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, content);
}

export function readJSON(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

export function writeJSON(p, obj) { writeFile(p, JSON.stringify(obj, null, 2) + '\n'); }

export function slug(s) {
  return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'modulo';
}
