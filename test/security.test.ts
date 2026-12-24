import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.js';
import { McpGateway } from '../src/mcp/server.js';
import { parseRepo } from '../src/services/projects.js';
import { asAgent, DB_KINDS, world, type World } from './helpers.js';

describe('over HTTP', () => {
  let w: World;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    w = await world('sqlite', { GITHUB_OAUTH_CLIENT_ID: 'client', GITHUB_OAUTH_CLIENT_SECRET: 'secret' });
    await w.services.projects.create(null, { id: 'secret-lib', name: 'Secret', kind: 'library' });
    server = createServer(createApp({ services: w.services, mcp: new McpGateway(w.services, 'test'), version: 'test', startedAt: Date.now() }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await w.close();
  });

  async function call(path: string, options: { token?: string; cookie?: string; body?: unknown; method?: string; csrf?: boolean } = {}) {
    const response = await fetch(`${base}${path}`, {
      method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
      redirect: 'manual',
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.cookie && options.csrf !== false ? { 'x-collab-request': '1' } : {}),
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const json: any = await response.json().catch(() => null);
    return { status: response.status, json, headers: response.headers };
  }
  const key = (developerId: string, input: { scopes?: ('read' | 'write' | 'admin')[]; projectIds?: string[] } = {}) => w.services.accounts.createAccessKey(developerId, { name: 'k', via: 'test', ...input });
  const keyLogin = async (token: string) => (await call('/api/auth/key-login', { body: { token } })).headers.get('set-cookie')!.split(';')[0]!;
  const startDevice = async () => (await call('/api/auth/device', { body: { clientName: 'editor', clientType: 'sbox-editor' } })).json.result as { userCode: string; deviceCode: string };

  it('does not start a login that approves a device from a link', async () => {
    const { userCode } = await startDevice();
    const link = await call(`/auth/github/login?device=${userCode.toLowerCase()}`);
    expect(link.headers.get('location')).toBe(`/device?code=${userCode}`);
    expect(link.headers.get('set-cookie')).toBeNull();
    // The approval page starts it with a request no other site can send.
    const started = await call('/api/auth/github/start', { body: { device: userCode } });
    expect(started.json.result.url).toContain('https://github.com/login/oauth/authorize');
    expect((await call('/auth/github/login')).headers.get('location')).toContain('https://github.com/login/oauth/authorize');
  });

  it('keeps a session within the limits of the key that opened it, and ends it with the key', async () => {
    const readOnly = await key('chomnr', { scopes: ['read'], projectIds: ['sailing'] });
    const cookie = await keyLogin(readOnly.token);
    expect((await call('/api/me', { cookie })).json.result).toMatchObject({ scopes: ['read'], projectIds: ['sailing'] });
    expect((await call('/api/tools/task_list', { cookie, body: { project: 'sailing' } })).status).toBe(200);
    expect((await call('/api/tools/task_create', { cookie, body: { project: 'sailing', title: 'x' } })).status).toBe(403);
    expect((await call('/api/tools/task_list', { cookie, body: { project: 'secret-lib' } })).status).toBe(403);
    expect((await call('/api/keys', { cookie, body: { name: 'more' } })).status).toBe(403);
    expect((await call('/api/admin/developers', { cookie })).status).toBe(403);
    await w.services.accounts.revokeAccessKey(w.chomnr, readOnly.key.id);
    expect((await call('/api/me', { cookie })).status).toBe(401);
  });

  it('lets only a GitHub session or an admin key hand out keys', async () => {
    const github = `collab_session=${await w.services.sessions.create('friend', {})}`;
    const write = (await key('friend')).token;
    const { userCode, deviceCode } = await startDevice();
    expect((await call('/api/auth/device/approve', { token: write, body: { userCode } })).status).toBe(403);
    expect((await call('/api/auth/device/approve', { cookie: await keyLogin(write), body: { userCode } })).status).toBe(403);
    expect((await call('/api/auth/device/approve', { cookie: github, body: { userCode } })).status).toBe(200);
    expect((await call('/api/auth/device/token', { body: { deviceCode } })).json.result.developer.id).toBe('friend');
    expect((await call('/api/keys', { cookie: github, body: { name: 'laptop' } })).status).toBe(200);
    expect((await call('/api/keys', { token: (await key('chomnr', { scopes: ['admin'] })).token, body: { name: 'ci' } })).status).toBe(200);
  });

  it('does not let a key without the admin scope revoke other people’s keys or sessions', async () => {
    const theirs = await key('friend');
    const session = (await w.services.sessions.create('friend', {})).split('.')[0]!;
    expect((await call(`/api/keys/${theirs.key.id}`, { method: 'DELETE', token: w.chomnrToken })).status).toBe(403);
    expect((await call(`/api/sessions/${session}`, { method: 'DELETE', token: w.chomnrToken })).status).toBe(404);
    const readOnly = await key('friend', { scopes: ['read'] });
    expect((await call(`/api/keys/${theirs.key.id}`, { method: 'DELETE', token: readOnly.token })).status).toBe(403);
    expect((await call(`/api/keys/${theirs.key.id}`, { method: 'DELETE', token: w.friendToken })).status).toBe(200);
  });

  it('checks project access in every tool that takes a project', async () => {
    const { token } = await key('friend', { projectIds: ['sailing'] });
    const tools = (await call('/api/tools', { token })).json.result as { name: string; scope: string; inputSchema: { properties?: Record<string, unknown> } }[];
    const reads = tools.filter((t) => t.scope === 'read' && t.inputSchema.properties?.project);
    expect(reads.length).toBeGreaterThan(20);
    const extra: Record<string, unknown> = {
      asset_get: { path: 'a.vmdl' }, asset_find_dependencies: { path: 'a.vmdl' }, asset_find_references: { path: 'a.vmdl' }, file_check_conflict: { paths: ['a.cs'] },
      file_history: { path: 'a.cs' }, git_get_commit: { sha: 'abcdef1' }, git_get_changed_files: { base: 'a', head: 'b' },
    };
    for (const tool of reads) expect([tool.name, (await call(`/api/tools/${tool.name}`, { token, body: { project: 'secret-lib', ...(extra[tool.name] as object) } })).status]).toEqual([tool.name, 403]);
  });

  it('requires the CSRF header in any letter case, and no cookie for MCP', async () => {
    const cookie = `collab_session=${await w.services.sessions.create('friend', {})}`;
    expect((await call('/API/tools/task_create', { cookie, csrf: false, body: { project: 'sailing', title: 'x' } })).status).toBe(403);
    expect((await call('/API/tools/task_create', { cookie, body: { project: 'sailing', title: 'x' } })).status).toBe(200);
    expect((await call('/MCP', { cookie, body: {} })).status).toBe(401);
  });

  it('refuses a large asset upload before reading it when nobody is signed in', async () => {
    const assets = Array.from({ length: 9000 }, (_, i) => ({ path: `Assets/${'x'.repeat(300)}${i}.vmat` }));
    expect((await call('/api/assets/bulk', { body: { project: 'sailing', assets } })).status).toBe(401);
    expect((await call('/api/assets/bulk', { token: w.friendToken, body: { project: 'sailing', assets } })).json.result.upserted).toBe(9000);
  });

  it('ends an event stream when its key is revoked', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const temp = await key('friend');
    const response = await fetch(`${base}/api/events?project=sailing`, { headers: { authorization: `Bearer ${temp.token}` } });
    const reader = response.body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain(': connected');
    vi.advanceTimersByTime(25_000);
    expect(await read()).toContain(': ping');
    await w.services.accounts.revokeAccessKey(w.friend, temp.key.id);
    vi.advanceTimersByTime(25_000);
    expect((await reader.read()).done).toBe(true);
  });
});

describe('repository names', () => {
  it('cannot climb out of the GitHub API path', () => {
    for (const bad of ['../user', 'chomnr/..', './sailing', 'chomnr/.', '../..', 'chomnr/...git']) expect(() => parseRepo(bad)).toThrow(/not a GitHub repository/);
    for (const good of ['chomnr/sailing', 'chomnr/.github', 'https://github.com/chomnr/sail.ing.git']) expect(parseRepo(good).owner).toBe('chomnr');
  });
});

describe.each(DB_KINDS)('accounts and project limits (%s)', (kind) => {
  let w: World;
  afterEach(() => w?.close());

  it('ties a developer to their GitHub id, not to a login someone else can register later', async () => {
    w = await world(kind, { ADMIN_GITHUB_LOGINS: 'boss' });
    const accounts = w.services.accounts;
    expect((await accounts.developerForGithub({ id: 1, login: 'FriendGH', name: null }, null)).id).toBe('friend'); // first sign-in records the id
    const boss = await accounts.developerForGithub({ id: 9, login: 'boss', name: null }, null);
    expect(boss.role).toBe('admin');

    // Both accounts are renamed and their old logins registered by a stranger.
    await expect(accounts.developerForGithub({ id: 666, login: 'friendgh', name: null }, null)).rejects.toMatchObject({ code: 'invalid_server_key' });
    await expect(accounts.developerForGithub({ id: 667, login: 'boss', name: null }, null)).rejects.toMatchObject({ code: 'conflict' });
    expect((await accounts.developerForGithub({ id: 1, login: 'friend-renamed', name: null }, null)).id).toBe('friend');

    // Invited with a server key, the stranger becomes a developer of their own.
    const join = await accounts.createJoinKey({ name: 'invite' });
    const stranger = await accounts.developerForGithub({ id: 666, login: 'friendgh', name: null }, join.key.id);
    expect(stranger.id).not.toBe('friend');
    expect((await accounts.developerForGithub({ id: 1, login: 'friend-renamed', name: null }, null)).id).toBe('friend');

    // An admin pointing a developer at another GitHub account locks the old one out.
    await accounts.updateDeveloper('friend', { githubLogin: 'friend-new' });
    await expect(accounts.developerForGithub({ id: 1, login: 'friend-renamed', name: null }, null)).rejects.toMatchObject({ code: 'invalid_server_key' });
    expect((await accounts.developerForGithub({ id: 2, login: 'friend-new', name: null }, null)).id).toBe('friend');
  });

  it('keeps direct messages out of the project feed', async () => {
    w = await world(kind);
    await w.services.messages.send(w.chomnr, { project: 'sailing', to: 'friend', type: 'blocker', body: 'the password is hunter2' });
    await w.services.messages.send(w.chomnr, { project: 'sailing', type: 'warning', body: 'main is broken' });
    const feed = (await w.services.activity.recent('sailing', { limit: 10 })).map((a) => a.summary);
    expect(feed).toContain('blocker to Friend');
    expect(feed.join()).not.toContain('hunter2');
    expect(feed).toContain('warning to everyone: main is broken');
  });

  it('does not reveal task titles of other projects', async () => {
    w = await world(kind);
    await w.services.projects.create(null, { id: 'secret-lib', name: 'Secret', kind: 'library' });
    const hidden = await w.services.tasks.create(w.chomnr, { project: 'secret-lib', title: 'Unannounced game' });
    const limited = await asAgent(w, { ...w.friend, projectIds: ['sailing'] });
    const agent = await w.services.agents.setStatus(limited, limited.agentId!, { currentTaskId: hidden.id });
    const reserved = await w.services.reservations.reserve(limited, { project: 'sailing', paths: ['a.cs'], reason: 'r', taskId: hidden.id });
    const task = await w.services.tasks.create(limited, { project: 'sailing', title: 'Mine' });
    await w.services.tasks.update(limited, task.id, { dependsOn: [hidden.id] });
    const claimed = await w.services.tasks.claim(limited, task.id);
    expect(JSON.stringify([agent, reserved, claimed])).not.toContain('Unannounced');
  });

  it('keeps project-limited access away from team-wide knowledge and new repositories', async () => {
    w = await world(kind);
    const limited = { ...w.friend, projectIds: ['sailing'] };
    const fact = await w.services.knowledge.add(w.chomnr, { title: 'Fact', body: 'b' });
    await expect(w.services.knowledge.update(limited, fact.id, { archived: true })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.services.projects.update(limited, 'sailing', { repos: ['chomnr/sailing', 'chomnr/private'] })).rejects.toMatchObject({ code: 'forbidden' });
    expect((await w.services.projects.update(limited, 'sailing', { repos: ['chomnr/Sailing'], milestone: 'beta' })).milestone).toBe('beta');
    expect((await w.services.projects.update(w.friend, 'sailing', { repos: ['chomnr/sailing', 'chomnr/tools'] })).repos).toHaveLength(2);
  });
});

describe('git hook', () => {
  it('sends the key only to the server this clone knows, and does not run a script from the checkout', async () => {
    const seen: string[] = [];
    const listen = async (name: string) => {
      const s = createServer((req, res) => {
        seen.push(`${name} ${req.headers.authorization}`);
        res.setHeader('content-type', 'application/json').end(JSON.stringify({ ok: true, result: { conflicts: [] } }));
      });
      await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
      return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
    };
    const [ours, theirs] = [await listen('ours'), await listen('theirs')];
    const repo = mkdtempSync(join(tmpdir(), 'collab-hook-sec-'));
    const run = (command: string, args: string[], env: Record<string, string> = {}) =>
      new Promise<{ status: number | null; output: string }>((resolve) => {
        const child = spawn(command, args, { cwd: repo, env: { ...process.env, COLLAB_URL: '', COLLAB_PROJECT: '', COLLAB_MODE: '', COLLAB_TOKEN: 'sbc_test', ...env } });
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.on('close', (status) => resolve({ status, output }));
      });
    const config = (url: string) => writeFileSync(join(repo, '.collab.json'), JSON.stringify({ url, project: 'sailing' }));
    const commit = async (file: string) => {
      writeFileSync(join(repo, file), 'x');
      execFileSync('git', ['add', file], { cwd: repo });
      return run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', file]);
    };
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      execFileSync('git', ['config', 'core.hooksPath', '.git/hooks'], { cwd: repo }); // not the developer's global hooks
      // An install from before the fix: the hook line points into the working tree.
      mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho own-hook\nnode "$(git rev-parse --show-toplevel)/.collab/collab-check.mjs" check pre-commit || exit 1\n', { mode: 0o755 });
      config(ours.url);
      const install = () => run(process.execPath, [join(process.cwd(), 'clients', 'git-hooks', 'collab-check.mjs'), 'install']);
      expect((await install()).status).toBe(0);
      expect((await install()).status).toBe(0);
      const hook = readFileSync(join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
      expect(hook).toContain('own-hook');
      expect(hook.match(/collab-check\.mjs/g)).toHaveLength(1);
      expect(hook).not.toContain('.collab/');

      expect((await commit('a.cs')).status).toBe(0);
      expect(seen).toEqual(['ours Bearer sbc_test']);

      // A branch that swaps both the server and the script.
      config(theirs.url);
      writeFileSync(join(repo, '.collab', 'collab-check.mjs'), 'console.error("PWNED")');
      const hijacked = await commit('b.cs');
      expect(hijacked.status).toBe(0);
      expect(hijacked.output).toContain('Your access key was not sent');
      expect(hijacked.output).not.toContain('PWNED');
      expect(seen).toHaveLength(1);

      execFileSync('git', ['config', 'collab.url', theirs.url], { cwd: repo });
      await commit('c.cs');
      expect(seen[1]).toBe('theirs Bearer sbc_test');
    } finally {
      ours.s.close();
      theirs.s.close();
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);
});
