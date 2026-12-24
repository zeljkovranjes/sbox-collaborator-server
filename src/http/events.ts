import type { Request, Response } from 'express';
import type { CollabEvent } from '../events/bus.js';
import { invalid } from '../lib/errors.js';
import { canAccessProject, hasScope, requireScope, type Actor } from '../services/context.js';
import type { Services } from '../services/index.js';
import { queryString, requireActor } from './util.js';

const PING_MS = 25_000;

/** GET /api/events?project=<id> – Server-Sent Events for dashboards and the s&box editor. */
export function eventStream(services: Services) {
  return (req: Request, res: Response) => {
    let actor = requireActor(req);
    requireScope(actor, 'read');
    const project = queryString(req, 'project');
    if (project && !canAccessProject(actor, project)) throw invalid(`No access to project "${project}"`);

    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no'); // nginx: do not buffer the stream
    res.flushHeaders();
    res.write(`retry: 5000\n: connected\n\n`);

    const send = (event: CollabEvent) => {
      if (project && event.projectId !== project) return;
      if (!canAccessProject(actor, event.projectId)) return;
      if (event.audience && !event.audience.includes(actor.developerId)) return;
      const { audience: _audience, ...payload } = event;
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const unsubscribe = services.deps.bus.subscribe(send);
    let closed = false;
    const close = () => {
      closed = true;
      clearInterval(ping);
      unsubscribe();
    };
    // The stream outlives the request that was authenticated: a key or session that was revoked, or
    // that lost the project, must stop receiving events.
    const allowed = (current: Actor | null): current is Actor => !!current && hasScope(current, 'read') && (!project || canAccessProject(current, project));
    const ping = setInterval(async () => {
      const current = await req.reauthenticate!().catch(() => actor); // database hiccup: ask again next time
      if (closed) return;
      if (!allowed(current)) {
        close();
        res.end();
        return;
      }
      actor = current;
      res.write(': ping\n\n');
    }, PING_MS);
    req.on('close', close);
    res.on('error', close);
  };
}
