/**
 * Every project is a git repository. After each Claude turn the server makes a
 * checkpoint commit, so users can browse history and restore any version.
 * git always runs as the project owner.
 */
import type { ChildProcess } from 'node:child_process';
import { HttpError } from './lib/http.js';
import { type RunResult, type SysUser, baseUserEnv, runAs, spawnAs } from './lib/system.js';

function gitEnv(su: SysUser, name: string, email: string): NodeJS.ProcessEnv {
  return baseUserEnv(su, {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: 'Everything Studio',
    GIT_COMMITTER_EMAIL: 'studio@localhost',
    GIT_TERMINAL_PROMPT: '0',
  });
}

export async function git(su: SysUser, dir: string, args: string[], author = { name: 'Studio', email: 'studio@localhost' }, timeoutMs = 120_000) {
  return runAs(su, 'git', ['-C', dir, ...args], { env: gitEnv(su, author.name, author.email), timeoutMs, gentle: true });
}
/** saving a project with very many (or very large) files takes a while */
const SAVE_TIMEOUT = 15 * 60_000;

export async function gitInit(su: SysUser, dir: string, author: { name: string; email: string }): Promise<void> {
  await git(su, dir, ['init', '-q', '-b', 'main'], author);
  await git(su, dir, ['add', '-A'], author);
  await git(su, dir, ['commit', '-q', '-m', 'Project created'], author);
}

const lastLines = (r: RunResult) => r.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300) || `git ended with code ${r.code}`;

/**
 * Stages everything. A git process that was killed (container stopped, out of memory) leaves its
 * lock file behind, and from then on nothing could be saved any more: an old lock is removed.
 */
async function stageAll(su: SysUser, dir: string, author: { name: string; email: string }): Promise<void> {
  // one file that cannot be read must not keep all the others out of the history
  const add = () => git(su, dir, ['add', '-A', '--ignore-errors'], author, SAVE_TIMEOUT);
  let r = await add();
  if (r.code !== 0 && /index\.lock/.test(r.stderr)) {
    const lock = (await git(su, dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], author)).stdout.trim();
    const old = lock.endsWith('/index.lock') ? await runAs(su, 'find', [lock, '-maxdepth', '0', '-mmin', '+60', '-delete', '-print'], { timeoutMs: 10_000 }) : null;
    if (!old?.stdout.trim()) throw new HttpError(409, 'Another git process is working in this project — try again in a moment');
    r = await add();
  }
  // (a repository inside the project that has no commit yet cannot be recorded — nothing is wrong with the rest)
  const problems = r.stderr.split('\n').filter((l) => /^(error|fatal):/.test(l) && !/does not have a commit checked out/.test(l));
  if (r.code !== 0 && (problems.length || !/does not have a commit checked out/.test(r.stderr))) {
    console.warn(`[git] ${dir}: some files could not be saved: ${lastLines(r)}`);
    const staged = await git(su, dir, ['diff', '--cached', '--quiet'], author);
    if (staged.code !== 1) throw new HttpError(500, `The history could not be saved: ${lastLines(r)}`);
  }
}

/**
 * Commit everything that changed. Returns the new sha, or null when nothing changed (or the project
 * has no repository). Throws when there are changes that could not be saved.
 */
export async function checkpoint(
  su: SysUser,
  dir: string,
  message: string,
  author: { name: string; email: string },
): Promise<{ sha: string; files: number } | null> {
  const status = await git(su, dir, ['status', '--porcelain'], author, SAVE_TIMEOUT);
  if (status.code !== 0) {
    if (/not a git repository/i.test(status.stderr)) return null; // user removed .git? — skip silently
    throw new HttpError(500, `The history could not be read: ${lastLines(status)}`);
  }
  const files = status.stdout.split('\n').filter((l) => l.trim()).length;
  if (!files) return null;
  await stageAll(su, dir, author);
  // changes inside a repository of its own (a cloned project) are listed, but there is nothing to commit here
  if ((await git(su, dir, ['diff', '--cached', '--quiet'], author)).code === 0) return null;
  const c = await git(su, dir, ['commit', '-q', '--no-verify', '-m', message], author, SAVE_TIMEOUT);
  if (c.code !== 0) throw new HttpError(500, `The history could not be saved: ${lastLines(c)}`);
  const sha = (await git(su, dir, ['rev-parse', 'HEAD'], author)).stdout.trim();
  return { sha, files };
}

export interface Commit {
  sha: string;
  short: string;
  date: string;
  author: string;
  message: string;
  files: number;
}

export async function history(su: SysUser, dir: string, limit = 100): Promise<Commit[]> {
  const SEP = '\x1f';
  const r = await git(su, dir, [
    'log', `-n${limit}`, '--shortstat', `--pretty=format:%x1e%H${SEP}%h${SEP}%aI${SEP}%an${SEP}%s`,
  ]);
  if (r.code !== 0) return [];
  const out: Commit[] = [];
  for (const block of r.stdout.split('\x1e')) {
    const lines = block.trim().split('\n');
    if (!lines[0]) continue;
    const [sha, short, date, author, message] = lines[0].split(SEP);
    const stat = lines.slice(1).join(' ');
    const m = /(\d+) files? changed/.exec(stat);
    out.push({ sha, short, date, author, message, files: m ? Number(m[1]) : 0 });
  }
  return out;
}

/** Restore the working tree to a commit (as a new commit, history is kept). */
export async function restore(
  su: SysUser,
  dir: string,
  sha: string,
  author: { name: string; email: string },
): Promise<{ sha: string; files: number } | null> {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('invalid commit');
  // save any uncommitted work first, so nothing is lost
  await checkpoint(su, dir, 'Auto-save before restore', author);
  // reset index + working tree to the target tree (removes files it did not have)
  const rt = await git(su, dir, ['read-tree', '-u', '--reset', sha], author, SAVE_TIMEOUT);
  if (rt.code !== 0) throw new Error(rt.stderr.trim() || 'restore failed');
  return checkpoint(su, dir, `Restored version ${sha.slice(0, 7)}`, author);
}

export async function diffStat(su: SysUser, dir: string, sha: string): Promise<string> {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return '';
  const r = await git(su, dir, ['show', '--stat', '--format=', sha]);
  return r.stdout.slice(0, 20_000);
}

// ---------------------------------------------------------------------------
// Releases: annotated tags (releases.ts)
// ---------------------------------------------------------------------------
const TAG_RE = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

export async function headSha(su: SysUser, dir: string): Promise<string | null> {
  const r = await git(su, dir, ['rev-parse', '--verify', '-q', 'HEAD']);
  const sha = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export async function tagExists(su: SysUser, dir: string, tag: string): Promise<boolean> {
  if (!TAG_RE.test(tag)) return false;
  return (await git(su, dir, ['rev-parse', '--verify', '-q', `refs/tags/${tag}`])).code === 0;
}

/** Annotated tag on HEAD (the message is read from stdin: no quoting problems). */
export async function createTag(su: SysUser, dir: string, tag: string, message: string, author: { name: string; email: string }): Promise<void> {
  if (!TAG_RE.test(tag)) throw new Error('invalid tag name');
  const r = await runAs(su, 'git', ['-C', dir, 'tag', '-a', tag, '-F', '-'], {
    env: gitEnv(su, author.name, author.email),
    input: message.trim() || tag,
    timeoutMs: 60_000,
  });
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'could not create the tag');
}

export async function deleteTag(su: SysUser, dir: string, tag: string): Promise<void> {
  if (!TAG_RE.test(tag)) return;
  await git(su, dir, ['tag', '-d', tag]);
}

/** Subjects of the commits made after `ref` (all commits when `ref` is null or unknown). */
export async function commitsSince(su: SysUser, dir: string, ref: string | null, limit = 200): Promise<{ count: number; messages: string[] }> {
  const range = ref && (TAG_RE.test(ref) || /^[0-9a-f]{7,40}$/.test(ref)) ? [`${ref}..HEAD`] : ['HEAD'];
  const count = await git(su, dir, ['rev-list', '--count', ...range]);
  if (count.code !== 0) return { count: 0, messages: [] };
  const log = await git(su, dir, ['log', `-n${limit}`, '--pretty=format:%s', ...range]);
  return {
    count: Number(count.stdout.trim()) || 0,
    messages: log.code === 0 ? log.stdout.split('\n').filter((l) => l.trim()) : [],
  };
}

/** The tracked files of a tag or commit as a zip stream (stdout of the returned process). */
export function archiveZip(su: SysUser, dir: string, ref: string, prefix: string): ChildProcess {
  if (!TAG_RE.test(ref) && !/^[0-9a-f]{7,40}$/.test(ref)) throw new Error('invalid version');
  const safePrefix = prefix.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return spawnAs(su, 'git', ['-C', dir, 'archive', '--format=zip', `--prefix=${safePrefix}/`, ref], {
    env: gitEnv(su, 'Studio', 'studio@localhost'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
