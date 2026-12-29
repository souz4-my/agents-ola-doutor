// Usar o próprio repositório como canal: o start faz commit e push das perguntas numa branch,
// o time responde editando o arquivo nessa branch (pelo GitHub mesmo), e o resume busca de lá.
// Usa as credenciais git de quem roda (gh auth, SSH ou o token do Actions). Nenhum token passa pelo kb.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { noteGit } from './audit.mjs';

export const DEFAULT_BRANCH = 'kb/inicial';
// Tudo o que o kb escreve no repositório do app.
export const KB_PATHS = ['.kb/config.json', '.kb/perguntas.md', '.kb/descoberta.json', '.kb/pendente.json', '.kb/audit', 'docs/kb', '.claude/rules'];

function git(root, args, opts = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

export function currentBranch(root) {
  try { return git(root, ['rev-parse', '--abbrev-ref', 'HEAD']); } catch { return null; }
}

// Deixa o repo na branch do kb sem perder nada: os únicos arquivos mudados são os do kb.
export function ensureBranch(root, branch = DEFAULT_BRANCH) {
  const cur = currentBranch(root);
  if (cur === branch) return branch;
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean)
    .map((l) => l.slice(3)).filter((f) => !KB_PATHS.some((p) => f === p || f.startsWith(p + '/')));
  if (dirty.length) throw new Error(`Há mudanças fora do kb no repositório (${dirty.slice(0, 3).join(', ')}…). Faça commit ou stash antes.`);
  let exists = false;
  try { git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]); exists = true; } catch {}
  git(root, exists ? ['checkout', '-q', branch] : ['checkout', '-q', '-b', branch]);
  return branch;
}

// Commit só dos arquivos do kb e push. Devolve o sha ou null se não havia o que commitar.
export function commitAndPush(root, { branch = DEFAULT_BRANCH, message, push = true }) {
  ensureBranch(root, branch);
  // Só os caminhos que existem no disco ou já estão no git (um apagado, como o pendente.json, entra como remoção).
  const present = KB_PATHS.filter((p) => fs.existsSync(path.join(root, p)) || git(root, ['ls-files', '--', p]) !== '');
  git(root, ['add', '-A', '--', ...present]);
  const staged = git(root, ['diff', '--cached', '--name-only']);
  let sha = null;
  if (staged) {
    git(root, ['-c', 'user.name=' + (process.env.KB_GIT_NAME || gitName(root) || 'kb'), '-c', 'user.email=' + (process.env.KB_GIT_EMAIL || gitEmail(root) || 'kb@localhost'), 'commit', '-q', '-m', message]);
    sha = git(root, ['rev-parse', '--short=12', 'HEAD']);
    noteGit(`commit ${sha} "${message}"`, true);
  }
  if (push) {
    try { git(root, ['push', '-q', '-u', 'origin', branch]); noteGit(`push para origin/${branch}`, true); }
    catch {
      // Alguém mexeu na branch enquanto isso (ex.: respondeu mais perguntas): traz por cima e tenta de novo.
      try { git(root, ['pull', '-q', '--rebase', 'origin', branch]); git(root, ['push', '-q', '-u', 'origin', branch]); noteGit(`push para origin/${branch} (depois de trazer a branch remota)`, true); }
      catch (e) {
        const why = (e.stderr || e.message).toString().trim().split('\n').pop();
        noteGit(`push para origin/${branch}`, false, why);
        throw new Error(`Commit feito, mas o push falhou (${why}). Rode \`git push -u origin ${branch}\` à mão.`);
      }
    }
  }
  return sha;
}

// Antes do resume publicar: deixa a branch local igual à remota (o time pode ter commitado respostas nela).
export function syncBranch(root, branch = DEFAULT_BRANCH) {
  ensureBranch(root, branch);
  try { git(root, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]); } catch { return false; } // branch ainda não existe no remoto
  try { git(root, ['merge', '-q', '--ff-only', `origin/${branch}`]); return true; }
  catch { throw new Error(`A branch ${branch} local e a remota divergiram. Rode \`git pull --rebase origin ${branch}\` e tente de novo.`); }
}

function gitName(root) { try { return git(root, ['config', 'user.name']); } catch { return null; } }
function gitEmail(root) { try { return git(root, ['config', 'user.email']); } catch { return null; } }

// Lê um arquivo da branch remota, sem mexer na branch local: git fetch + git show.
export function readFromRemote(root, branch, file) {
  try { git(root, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]); }
  catch (e) { throw new Error(`Não consegui buscar origin/${branch}: ${(e.stderr || e.message).toString().trim().split('\n').pop()}`); }
  try { return git(root, ['show', `origin/${branch}:${file}`]) + '\n'; }
  catch { throw new Error(`O arquivo ${file} não existe em origin/${branch}.`); }
}

// Link para editar o arquivo no GitHub, se o remote for do GitHub.
export function githubEditUrl(repoSlug, branch, file) {
  return repoSlug ? `https://github.com/${repoSlug}/edit/${branch}/${file}` : null;
}
