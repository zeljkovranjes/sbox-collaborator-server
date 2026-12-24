#!/usr/bin/env node
// Collaborator git hook: before a commit or push, checks the files you are about to commit/push
// against teammates' reservations on the Collaborator server.
//
// Install once per clone (from the repository root):
//   node collab-check.mjs install            # warn only (default)
//   node collab-check.mjs install --block    # refuse commits/pushes that touch others' reservations
// or download it from your server:  curl -o collab-check.mjs https://<server>/hooks/collab-check.mjs
//
// Configuration (nothing secret is written into the repository):
//   .collab.json in the repo root (commit it): { "url": "https://mcp.example.com", "project": "sailing", "mode": "warn" | "block", "root": "" }
//   COLLAB_TOKEN   your personal access key (environment variable, never in a file in the repo)
//   COLLAB_URL / COLLAB_PROJECT / COLLAB_MODE override .collab.json
//   git config collab.url   the only server this clone sends your key to (remembered on first use)
//   COLLAB_ALLOW=1 lets one commit/push through anyway (or git commit --no-verify)
//
// When the server cannot be reached the hook only warns: it never stops you from working.
// Needs Node 18+ (fetch). No dependencies.

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
const say = (line) => process.stderr.write(`${line}\n`);
const color = (code, text) => (process.stderr.isTTY ? `\u001b[${code}m${text}\u001b[0m` : text);

function config(repoRoot) {
  let file = {};
  const path = join(repoRoot, '.collab.json');
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      say(color(33, 'collab: .collab.json is not valid JSON, ignoring it'));
    }
  }
  return {
    url: (process.env.COLLAB_URL || file.url || '').replace(/\/+$/, ''),
    project: process.env.COLLAB_PROJECT || file.project || '',
    mode: process.env.COLLAB_MODE || file.mode || 'warn',
    root: (file.root || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
    token: process.env.COLLAB_TOKEN || '',
  };
}

/**
 * Whether the access key may go to this server. .collab.json is part of the repository, so any
 * branch can change it: the first address is remembered in this clone and another one is refused.
 */
function trustedServer(cfg) {
  if (process.env.COLLAB_URL) return true;
  let known = '';
  try {
    known = git('config', '--local', '--get', 'collab.url');
  } catch {
    /* not set yet */
  }
  if (!known) git('config', '--local', 'collab.url', cfg.url);
  else if (known !== cfg.url) {
    say(color(31, `collab: .collab.json now names ${cfg.url}, but this clone uses ${known}. Your access key was not sent – not checked`));
    say(color(33, `collab: if the server really moved, run: git config collab.url ${JSON.stringify(cfg.url)}`));
    return false;
  }
  return true;
}

/** Files in the commit being made. */
function stagedFiles() {
  const out = git('diff', '--cached', '--name-only', '--diff-filter=ACMRD', '-z');
  return out.split('\0').filter(Boolean);
}

/** Files in the commits being pushed (git passes "<local ref> <local sha> <remote ref> <remote sha>" lines on stdin). */
function pushedFiles(stdin) {
  const files = new Set();
  const zero = /^0+$/;
  for (const line of stdin.split('\n')) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || zero.test(localSha)) continue; // deleting a remote branch
    let range;
    if (remoteSha && !zero.test(remoteSha)) range = [`${remoteSha}..${localSha}`];
    else range = [localSha, '--not', '--remotes']; // new branch: commits no remote has yet
    let commits = [];
    try {
      commits = git('rev-list', ...range).split('\n').filter(Boolean);
    } catch {
      continue;
    }
    for (const sha of commits.slice(0, 500)) {
      for (const f of git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', sha).split('\0')) if (f) files.add(f);
    }
  }
  return [...files];
}

async function check(stage) {
  const repoRoot = git('rev-parse', '--show-toplevel');
  const cfg = config(repoRoot);
  if (!cfg.url || !cfg.project) {
    say(color(33, 'collab: no server configured (.collab.json with url + project, or COLLAB_URL/COLLAB_PROJECT) – skipping reservation check'));
    return 0;
  }
  if (!cfg.token) {
    say(color(33, 'collab: COLLAB_TOKEN is not set – skipping reservation check'));
    return 0;
  }
  if (!trustedServer(cfg)) return 0;
  const stdin = stage === 'pre-push' ? readFileSync(0, 'utf8') : '';
  let files = stage === 'pre-push' ? pushedFiles(stdin) : stagedFiles();
  if (cfg.root) files = files.filter((f) => f === cfg.root || f.startsWith(`${cfg.root}/`)).map((f) => f.slice(cfg.root.length + 1));
  if (!files.length) return 0;

  const conflicts = [];
  try {
    for (let i = 0; i < files.length; i += 200) {
      const response = await fetch(`${cfg.url}/api/tools/file_check_conflict`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', 'x-collab-client': 'git-hook' },
        body: JSON.stringify({ project: cfg.project, paths: files.slice(i, i + 200) }),
        signal: AbortSignal.timeout(6000),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) {
        say(color(33, `collab: server answered ${response.status}${body.error ? ` (${body.error.message})` : ''} – not checked`));
        return 0;
      }
      conflicts.push(...(body.result.conflicts ?? []));
    }
  } catch (error) {
    say(color(33, `collab: cannot reach ${cfg.url} (${error.message}) – not checked`));
    return 0;
  }
  if (!conflicts.length) return 0;

  const blocking = cfg.mode === 'block' && process.env.COLLAB_ALLOW !== '1';
  say('');
  say(color(blocking ? 31 : 33, `collab: ${conflicts.length} file(s) in this ${stage === 'pre-push' ? 'push' : 'commit'} are reserved by a teammate:`));
  for (const c of conflicts.slice(0, 20)) say(`  - ${c.message}`);
  if (conflicts.length > 20) say(`  … ${conflicts.length - 20} more`);
  say('');
  if (blocking) {
    say(color(31, 'collab: stopped. Coordinate with them first, or override once with COLLAB_ALLOW=1 (or --no-verify).'));
    return 1;
  }
  say(color(33, 'collab: continuing (warn mode). Tell them you changed these files.'));
  return 0;
}

function install(block) {
  const repoRoot = git('rev-parse', '--show-toplevel');
  const hooksDir = resolve(repoRoot, git('rev-parse', '--git-path', 'hooks'));
  const script = fileURLToPath(import.meta.url);
  // The hooks run the copy in the git directory: one in the working tree changes with every checkout,
  // so committing on someone else's branch would run their version. The other copy is for teammates.
  const installed = join(resolve(git('rev-parse', '--git-common-dir')), 'collab-check.mjs');
  const shared = join(repoRoot, '.collab', 'collab-check.mjs');
  mkdirSync(dirname(shared), { recursive: true });
  for (const target of [installed, shared]) if (resolve(script) !== resolve(target)) copyFileSync(script, target);
  for (const stage of ['pre-commit', 'pre-push']) {
    const hook = join(hooksDir, stage);
    // core.hooksPath can point every repository at the same hooks: do nothing where this is not installed.
    const copy = '"$(git rev-parse --git-common-dir)/collab-check.mjs"';
    const line = `[ ! -f ${copy} ] || node ${copy} check ${stage} || exit 1`;
    const lines = (existsSync(hook) ? readFileSync(hook, 'utf8').trimEnd() : '#!/bin/sh').split('\n');
    const at = lines.findIndex((l) => l.includes('collab-check.mjs'));
    if (at >= 0) lines[at] = line;
    else lines.push('# Collaborator: reservation check', line);
    writeFileSync(hook, `${lines.join('\n')}\n`);
    try {
      chmodSync(hook, 0o755);
    } catch {
      /* Windows */
    }
    say(`collab: installed ${stage} hook`);
  }
  const cfgPath = join(repoRoot, '.collab.json');
  if (!existsSync(cfgPath)) {
    writeFileSync(cfgPath, `${JSON.stringify({ url: 'https://mcp.example.com', project: 'your-project-id', mode: block ? 'block' : 'warn' }, null, 2)}\n`);
    say('collab: wrote .collab.json – set url and project, then commit it (it contains no secrets)');
  }
  say('collab: set COLLAB_TOKEN to your access key in your environment (never in the repo)');
}

const [command, stage] = process.argv.slice(2);
if (command === 'install') install(process.argv.includes('--block'));
else if (command === 'check' && (stage === 'pre-commit' || stage === 'pre-push')) process.exit(await check(stage));
else {
  say('usage: node collab-check.mjs install [--block] | check <pre-commit|pre-push>');
  process.exit(2);
}
