import type { Tx } from '../db/index.js';
import type { ProjectRow } from '../db/schema.js';
import { conflict, forbidden, invalid, notFound } from '../lib/errors.js';
import { parseJson, toJson } from '../lib/json.js';
import { iso } from '../lib/time.js';
import { SecretBox } from '../lib/crypto.js';
import type { ActivityService } from './activity.js';
import { canAccessProject, hasScope, requireProjectAccess, type Actor, type Deps } from './context.js';

export interface ImportantDir {
  path: string;
  description: string;
}

export interface Project {
  id: string;
  name: string;
  kind: 'game' | 'library' | 'tool';
  packageIdent: string | null;
  defaultBranch: string;
  repos: { fullName: string; defaultBranch: string | null }[];
  summary: string;
  conventions: string;
  milestone: string;
  importantDirs: ImportantDir[];
  structure: string;
  /** A Discord webhook is set for this project (the URL itself is never returned). */
  discordConfigured: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInput {
  id: string;
  name: string;
  kind: Project['kind'];
  repos?: string[];
  defaultBranch?: string;
  packageIdent?: string | null;
  summary?: string;
  conventions?: string;
  milestone?: string;
  importantDirs?: ImportantDir[];
  structure?: string;
}

export type ProjectPatch = Partial<Omit<ProjectInput, 'id'>> & { discordWebhookUrl?: string | null };

/** owner/name. "." and ".." are refused: the name becomes part of a GitHub API path sent with the server's token. */
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

export function parseRepo(fullName: string): { owner: string; name: string } {
  const clean = fullName
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!REPO.test(clean)) throw invalid(`"${fullName}" is not a GitHub repository (use owner/name)`);
  const [owner, name] = clean.split('/') as [string, string];
  return { owner, name };
}

const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export class ProjectService {
  readonly #box: SecretBox;

  constructor(
    private readonly deps: Deps,
    private readonly activity: ActivityService,
  ) {
    this.#box = new SecretBox(deps.config.secretKey, 'discord-webhook');
  }

  /** The Discord webhook for a project: its own, else the server default. */
  async discordWebhook(projectId: string): Promise<string | null> {
    const row = await this.deps.db.selectFrom('projects').select('discordWebhook').where('id', '=', projectId).executeTakeFirst();
    return this.#box.open(row?.discordWebhook) ?? this.deps.config.discordWebhookUrl;
  }

  async #view(row: ProjectRow): Promise<Project> {
    const repos = await this.deps.db
      .selectFrom('projectRepos')
      .select(['displayName', 'defaultBranch'])
      .where('projectId', '=', row.id)
      .orderBy('displayName')
      .execute();
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      packageIdent: row.packageIdent,
      defaultBranch: row.defaultBranch,
      repos: repos.map((r) => ({ fullName: r.displayName, defaultBranch: r.defaultBranch })),
      summary: row.summary,
      conventions: row.conventions,
      milestone: row.milestone,
      importantDirs: parseJson<ImportantDir[]>(row.importantDirs, []),
      structure: row.structure,
      discordConfigured: !!row.discordWebhook,
      createdAt: iso(row.createdAt)!,
      updatedAt: iso(row.updatedAt)!,
    };
  }

  async list(actor: Actor): Promise<Project[]> {
    const rows = await this.deps.db.selectFrom('projects').selectAll().where('archivedAt', 'is', null).orderBy('name').execute();
    return Promise.all(rows.filter((r) => canAccessProject(actor, r.id)).map((r) => this.#view(r)));
  }

  async row(projectId: string): Promise<ProjectRow> {
    const row = await this.deps.db.selectFrom('projects').selectAll().where('id', '=', projectId).executeTakeFirst();
    if (!row || row.archivedAt) throw notFound(`Project "${projectId}"`);
    return row;
  }

  async get(actor: Actor, projectId: string): Promise<Project> {
    requireProjectAccess(actor, projectId);
    return this.#view(await this.row(projectId));
  }

  /** The project a GitHub repository belongs to (webhooks). */
  async byRepo(fullName: string): Promise<string | null> {
    const row = await this.deps.db.selectFrom('projectRepos').select('projectId').where('fullName', '=', fullName.toLowerCase()).executeTakeFirst();
    return row?.projectId ?? null;
  }

  async repos(projectId: string): Promise<{ fullName: string; defaultBranch: string | null }[]> {
    const rows = await this.deps.db.selectFrom('projectRepos').select(['displayName', 'defaultBranch']).where('projectId', '=', projectId).execute();
    return rows.map((r) => ({ fullName: r.displayName, defaultBranch: r.defaultBranch }));
  }

  async create(actor: Actor | null, input: ProjectInput): Promise<Project> {
    if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(input.id)) throw invalid('Project id must be 2-48 lowercase letters, digits or dashes');
    const now = this.deps.clock.now();
    const repos = (input.repos ?? []).map(parseRepo);
    await this.deps.db.transaction().execute(async (trx) => {
      const existing = await trx.selectFrom('projects').select('id').where('id', '=', input.id).executeTakeFirst();
      if (existing) throw conflict(`Project "${input.id}" already exists`);
      await trx
        .insertInto('projects')
        .values({
          id: input.id,
          name: input.name,
          kind: input.kind,
          packageIdent: input.packageIdent ?? null,
          defaultBranch: input.defaultBranch ?? 'main',
          summary: input.summary ?? '',
          conventions: input.conventions ?? '',
          milestone: input.milestone ?? '',
          importantDirs: toJson(input.importantDirs ?? []),
          structure: input.structure ?? '',
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
        })
        .execute();
      for (const repo of repos) await this.#addRepo(trx, input.id, repo);
    });
    const project = await this.get(actor ?? SYSTEM, input.id);
    if (actor) {
      const row = await this.activity.record({ projectId: input.id, actor, kind: 'project', summary: `created project ${input.name}`, importance: 1 });
      await this.activity.publish('project_updated', input.id, actor, project, row);
    }
    return project;
  }

  async #addRepo(trx: Tx, projectId: string, repo: { owner: string; name: string }) {
    const displayName = `${repo.owner}/${repo.name}`;
    const taken = await trx.selectFrom('projectRepos').select('projectId').where('fullName', '=', displayName.toLowerCase()).executeTakeFirst();
    if (taken && taken.projectId !== projectId) throw conflict(`Repository ${displayName} already belongs to project "${taken.projectId}"`);
    if (!taken) await trx.insertInto('projectRepos').values({ fullName: displayName.toLowerCase(), projectId, displayName, defaultBranch: null }).execute();
  }

  async update(actor: Actor, projectId: string, patch: ProjectPatch): Promise<Project> {
    requireProjectAccess(actor, projectId);
    await this.row(projectId);
    const changed: string[] = [];
    await this.deps.db.transaction().execute(async (trx) => {
      const values: Record<string, unknown> = { updatedAt: this.deps.clock.now() };
      for (const key of ['name', 'kind', 'packageIdent', 'defaultBranch', 'summary', 'conventions', 'milestone', 'structure'] as const) {
        if (patch[key] !== undefined) {
          values[key] = patch[key];
          changed.push(key);
        }
      }
      if (patch.discordWebhookUrl !== undefined) {
        const url = patch.discordWebhookUrl?.trim() ?? '';
        if (url && !DISCORD_WEBHOOK.test(url)) throw invalid('That is not a Discord webhook URL (https://discord.com/api/webhooks/…)');
        values.discordWebhook = url ? this.#box.seal(url) : null;
        changed.push('discord');
      }
      if (patch.importantDirs !== undefined) {
        values.importantDirs = toJson(patch.importantDirs);
        changed.push('importantDirs');
      }
      await trx.updateTable('projects').set(values).where('id', '=', projectId).execute();
      if (patch.repos !== undefined) {
        const repos = patch.repos.map(parseRepo);
        if (actor.projectIds !== null && !hasScope(actor, 'admin')) {
          // The server's GitHub token reads every linked repository, including other projects'.
          const linked = new Set((await trx.selectFrom('projectRepos').select('fullName').where('projectId', '=', projectId).execute()).map((r) => r.fullName));
          const added = repos.find((r) => !linked.has(`${r.owner}/${r.name}`.toLowerCase()));
          if (added) throw forbidden(`Access limited to specific projects cannot link another repository (${added.owner}/${added.name}). Ask an admin.`);
        }
        await trx.deleteFrom('projectRepos').where('projectId', '=', projectId).execute();
        for (const repo of repos) await this.#addRepo(trx, projectId, repo);
        changed.push('repos');
      }
    });
    const project = await this.get(actor, projectId);
    if (changed.length) {
      const summary = changed.includes('milestone') ? `set milestone: ${project.milestone}` : `updated project ${changed.join(', ')}`;
      const row = await this.activity.record({ projectId, actor, kind: 'project', summary, importance: changed.includes('milestone') ? 2 : 1 });
      await this.activity.publish('project_updated', projectId, actor, project, row);
    }
    return project;
  }

  async archive(projectId: string): Promise<void> {
    await this.deps.db.updateTable('projects').set({ archivedAt: this.deps.clock.now() }).where('id', '=', projectId).execute();
  }
}

/** Internal actor for server-side work (webhooks, sweeper, CLI). */
export const SYSTEM: Actor = {
  developerId: 'system',
  displayName: 'server',
  role: 'admin',
  keyId: null,
  scopes: ['admin'],
  projectIds: null,
  agentId: null,
};
