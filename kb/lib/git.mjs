import { execFileSync } from 'node:child_process';

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

export function isRepo(root) {
  try { git(root, ['rev-parse', '--is-inside-work-tree']); return true; } catch { return false; }
}

export function headCommit(root) {
  try { return git(root, ['rev-parse', '--short=12', 'HEAD']); } catch { return null; }
}

// Arquivos alterados entre dois commits (inclui renomeados pelo novo nome).
export function changedFiles(root, base, head = 'HEAD') {
  if (!base || /^0+$/.test(base)) return null; // primeiro push: não dá para comparar
  try {
    const out = git(root, ['diff', '--name-only', '-M', `${base}`, `${head}`]);
    return out ? out.split('\n').filter(Boolean) : [];
  } catch { return null; }
}

// Commits que tocaram os caminhos desde um commit (para detectar doc velho).
export function commitsTouching(root, since, pathspecs) {
  if (!since) return null;
  try {
    const out = git(root, ['log', '--format=%h %s', `${since}..HEAD`, '--', ...pathspecs]);
    return out ? out.split('\n') : [];
  } catch { return null; }
}
