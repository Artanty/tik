import { readFileSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { join } from 'path';
import { loadEnv } from './env';
import { HttpError, backendOrigin, corsHeaders, dd, getOrigin, readJsonBody, sendJson } from './lib';
import { poolManager } from './pool-manager';
import { authenticate } from './auth';
import { getEventsState, updateEventsState, type Ctx } from './outer-events';
import { saveTempSave, saveTempCheck } from './storage';
import { responseLog } from './response-log';
import { pullJobs, startWorker, getWorkerStatus } from './worker';




loadEnv();
const PORT = Number(process.env.HST_PORT) || 3000;

interface OpenApiMeta {
  summary: string;
  description?: string;
  body?: unknown;
  responses?: Record<string, unknown>;
  auth?: { header: string; template: string };
}

type RouteParams = Record<string, string>;
type NativeHandler = ((req: IncomingMessage, res: ServerResponse, params: RouteParams) => void | Promise<void>) & {
  openapi?: OpenApiMeta;
};
type FeatRouteHandler = ((req: any, res: any) => void | Promise<void>) & {
  openapi?: OpenApiMeta;
};

interface RouteEntry {
  method: string;
  segments: string[];
  isFeat: boolean;
  handler: NativeHandler | FeatRouteHandler;
}

/** Express-4-shaped route layer so feat `openapi` inspects live routes directly. */
interface RouterLayer {
  route: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: Function }>;
  };
}

const routes: RouteEntry[] = [];
const routerStack: RouterLayer[] = [];
const featSettings = new Map<string, unknown>();

function registerRoute(method: string, path: string, handler: NativeHandler | FeatRouteHandler, isFeat: boolean): void {
  const upper = method.toUpperCase();
  routes.push({
    method: upper,
    segments: path.split('/').filter(Boolean),
    isFeat,
    handler,
  });
  routerStack.push({
    route: {
      path,
      methods: { [upper.toLowerCase()]: true },
      stack: [{ handle: handler }],
    },
  });
}

function addRoute(method: string, path: string, handler: NativeHandler): void {
  registerRoute(method, path, handler, false);
}

/** Attach feat `openapi` metadata (spec: feat/back/spec/openapi.md) to a route handler. */
function documented<H extends Function>(
  summary: string,
  description: string,
  handler: H,
  extras?: Omit<OpenApiMeta, 'summary' | 'description'>,
): H {
  (handler as any).openapi = { summary, description, ...(extras ?? {}) };
  return handler;
}

function getVersion(): string {
  const tag = process.env.TAG_VERSION?.trim();
  if (tag) return tag;
  for (const candidate of [join(__dirname, 'package.json'), join(__dirname, '..', 'package.json')]) {
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: string };
      if (pkg.version?.trim()) return pkg.version.trim();
    } catch {
      // try next candidate
    }
  }
  return '0';
}

/** backend-slots (vendored loader, back/features/loader.js): WHO fills a slot is
 * env config (FEAT_*_SLOT rows), WHERE slots sit is host code (here: featHost
 * backed by the same live route table + Express-shaped _router.stack). */
const featHost = {
  _router: { stack: routerStack },
  set: (k: string, v: unknown) => { featSettings.set(k, v); },
  get: (p: string, h?: FeatRouteHandler) => {
    if (h === undefined) return featSettings.get(p);
    registerRoute('GET', p, h, true);
  },
  post: (p: string, h: FeatRouteHandler) => { registerRoute('POST', p, h, true); },
  put: (p: string, h: FeatRouteHandler) => { registerRoute('PUT', p, h, true); },
  patch: (p: string, h: FeatRouteHandler) => { registerRoute('PATCH', p, h, true); },
  delete: (p: string, h: FeatRouteHandler) => { registerRoute('DELETE', p, h, true); },
  options: (p: string, h: FeatRouteHandler) => { registerRoute('OPTIONS', p, h, true); },
  head: (p: string, h: FeatRouteHandler) => { registerRoute('HEAD', p, h, true); },
  all: (p: string, h: FeatRouteHandler) => { registerRoute('ALL', p, h, true); },
};

featHost.set('openapi title', 'tik@back');
featHost.set('openapi version', getVersion());

/** Express-shaped response adapter — loader handlers are written against Express
 * res (status/set/setHeader/json/send/end); tik hosts on raw node:http. */
class FeatRes {
  private res: ServerResponse;
  constructor(res: ServerResponse) {
    this.res = res;
    for (const [k, v] of Object.entries(corsHeaders())) this.res.setHeader(k, v);
  }
  status(code: number) { this.res.statusCode = code; return this; }
  set(name: string, value?: string) { this.res.setHeader(name, value as string); return this; }
  setHeader(name: string, value: string | number | readonly string[]) { this.res.setHeader(name, value); return this; }
  json(body: unknown) {
    this.res.setHeader('Content-Type', 'application/json');
    this.res.end(JSON.stringify(body));
    return this;
  }
  send(body: unknown) {
    if (typeof body === 'object' && body !== null && !Buffer.isBuffer(body)) return this.json(body);
    this.res.end(body == null ? '' : String(body));
    return this;
  }
  end(chunk?: any) { this.res.end(chunk); return this; }
}

// Mount FEAT_-configured backend features (vendored loader). The loader is ESM;
// tik back is CJS → esbuild inlines it, so vendoredDir is passed explicitly.
// Failures are logged by the loader itself (silent-fail per feature, spec) —
// they never break the host boot.
void import('../features/loader.js')
  .then((mod) => mod.mountBackendFeatures(featHost, { vendoredDir: join(__dirname, 'features') }))
  .then((ids) => { if (ids.length > 0) dd(`backend-slots: mounted features: ${ids.join(', ')}`); })
  .catch((e: Error) => dd(`backend-slots: loader unavailable, features stay dormant: ${e?.message ?? e}`));

// ── built-in routes (single source of truth for HTTP dispatch + openapi feat) ─

// SSE stream (SPEC §3). PRJ_AUTH_ENABLED=false (dev gate-off): no token lookup,
// the URL :poolId IS the pool key. Ban gate always applies.
addRoute('GET', '/sse/:poolId', documented(
  'SSE tick stream',
  'Subscribe to a pool Server-Sent Events stream (init frame + 1s ticks). Optional ?config=<str>. When PRJ_AUTH_ENABLED=true, requires Authorization: Bearer and x-web-host-url headers.',
  async (req, res, params) => {
    const poolId = params.poolId;
    const userHandler = authEnabled() ? await authenticate(req) : poolId;
    const verification = poolManager.verifyConnection(req, poolId);
    if (!verification.allowed) {
      sendJson(res, 403, { error: 'banned', reason: verification.reason });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...corsHeaders(),
    });
    poolManager.addConnection(userHandler, req, res, poolId);
  },
  {
    auth: { header: 'Authorization', template: 'Bearer {{tik_token}}' },
    responses: {
      200: { type: 'init', value: 0, config: 'default', poolId: 'user1', id: 'uuid' },
      403: { error: 'banned', reason: 'Administrative ban (permanent)' },
    },
  },
));

// whole-pool config replace (SPEC §5; no auth — preserved quirk §11.1)
addRoute('POST', '/pool/:poolId/config', documented(
  'replace pool config',
  'Replace the entire config object of an active SSE pool (pool must have at least one connected client).',
  async (req, res, params) => {
    const body = await readJsonBody(req);
    poolManager.updateConfig(params.poolId, body.config);
    sendJson(res, 200, { success: true });
  },
  {
    body: { config: { doro__e_1: { cur: 0, len: 1500, stt: 1 } } },
    responses: { 200: { success: true } },
  },
));

addRoute('POST', '/collectEventsState', documented(
  'collect outer events state',
  'Fetch current events state from an outer backend via key@back scoped token and merge items into the user pool. Include poolId in body when PRJ_AUTH_ENABLED=false.',
  async (req, res) => {
    const ctx = await authCtx(req);
    sendJson(res, 200, await getEventsState(ctx));
  },
  {
    auth: { header: 'Authorization', template: 'Bearer {{tik_token}}' },
    body: { poolId: 'demo', projectId: 'doro@back', backendUrl: 'http://localhost:3201' },
    responses: { 200: { data: { success: true, receiverResponse: [] } } },
  },
));

addRoute('POST', '/updateEventsState', documented(
  'update pool events state',
  'Merge upsert/delete event items under projectId prefix into an active pool. Include poolId in body when PRJ_AUTH_ENABLED=false.',
  async (req, res) => {
    const ctx = await authCtx(req);
    const result = await updateEventsState(ctx);
    sendJson(res, 200, { data: result });
  },
  {
    auth: { header: 'Authorization', template: 'Bearer {{tik_token}}' },
    body: {
      poolId: 'stat',
      projectId: 'stat@back',
      data: [{ id: 'statehash', cur: 1, len: 1, stt: 0, tikAction: 'upsert' }],
    },
    responses: {
      200: {
        data: {
          success: true,
          desc: 'poolManager.updateConfigItem successful',
          stat: { added: ['stat__statehash'], addedCount: 1, updated: [], updatedCount: 0, deleted: [], deletedItems: [], deletedCount: 0 },
        },
      },
    },
  },
));

addRoute('POST', '/admin/cleanup', documented(
  'cleanup inactive pools',
  'Close and remove SSE pools inactive for more than 5 minutes.',
  (_req, res) => {
    sendJson(res, 200, { cleanedPools: poolManager.cleanupInactivePools() });
  },
  { responses: { 200: { cleanedPools: 0 } } },
));

addRoute('POST', '/admin/kick', documented(
  'kick or ban connection',
  'Terminate an SSE connection with an admin-kick event and optionally ban its client fingerprint (temporary via banHours or permanent).',
  async (req, res) => {
    const { poolId, connectionId, ban, reason, banHours } = await readJsonBody(req);
    const result = poolManager.kickConnection(poolId, connectionId, {
      banClient: ban,
      reason,
      banDurationMs: banHours ? banHours * 60 * 60 * 1000 : undefined,
    });
    sendJson(res, 200, result);
  },
  {
    body: { poolId: 'work', connectionId: 'uuid', ban: false, reason: 'Administrative kick', banHours: 1 },
    responses: { 200: { success: true, banned: false, message: 'Connection uuid kicked from pool work' } },
  },
));

addRoute('GET', '/admin/bans', documented(
  'list banned clients',
  'Return all currently active client fingerprint ban records.',
  (_req, res) => {
    sendJson(res, 200, poolManager.getBannedClients());
  },
  { responses: { 200: [{ fingerprint: 'sha256', reason: 'Administrative ban', bannedAt: '2026-12-08T00:00:00.000Z' }] } },
));

addRoute('DELETE', '/admin/bans/:fingerprint', documented(
  'unban client',
  'Remove a client fingerprint from the ban list.',
  (_req, res, params) => {
    sendJson(res, 200, { success: poolManager.unbanClient(params.fingerprint) });
  },
  { responses: { 200: { success: true } } },
));

// ── worker (repeat-actions, pull-model from the owning back) ──

addRoute('GET', '/jobs/status', documented(
  'worker jobs status',
  'Return the pulled repeat-jobs with next/last run timestamps and last results. Optional ?id= filters a single job (safe web UI proxy reads this).',
  (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    sendJson(res, 200, getWorkerStatus(url.searchParams.get('id') ?? undefined));
  },
  { responses: { 200: { jobs: [], lastPullAt: '2026-12-30T00:00:00.000Z', lastPullError: null, timerRunning: true } } },
));

addRoute('POST', '/admin/jobs/sync', documented(
  'force worker jobs pull',
  'Trigger an immediate pull of the repeat-job list from the owning back (PRJ_JOBS_BACK_URL), bypassing the heartbeat.',
  async (_req, res) => {
    try {
      sendJson(res, 200, { success: true, ...(await pullJobs()) });
    } catch (error: any) {
      sendJson(res, 500, { success: false, error: error.message });
    }
  },
  { responses: { 200: { success: true, pulled: 1 }, 500: { success: false, error: 'PRJ_JOBS_BACK_URL is not configured' } } },
));

addRoute('GET', '/health', documented(
  'health and pools status',
  'Return global timer state, active pool count, total SSE connections, and per-pool details.',
  (_req, res) => {
    sendJson(res, 200, poolManager.getHealthStatus());
  },
  { responses: { 200: { globalTimerValue: 0, isRunning: false, totalPools: 0, totalConnections: 0, pools: [] } } },
));

addRoute('POST', '/logs', documented(
  'recent outer response logs',
  'Return up to the last 10 persisted outbound /service/set-event-state call logs.',
  (_req, res) => {
    sendJson(res, 200, responseLog.getAll());
  },
  { responses: { 200: [{ timestamp: '2026-12-08T00:00:00.000Z', method: 'POST', url: 'http://localhost:3201/service/set-event-state', status: 200, response: '{}' }] } },
));

addRoute('POST', '/save-temp/save', documented(
  'save temp auth token file',
  'Persist a sanitized JSON file under back/storage/ (used by host services to store user access-token records).',
  async (req, res) => {
    sendJson(res, 200, await saveTempSave(await readJsonBody(req)));
  },
  {
    body: { path: 'http%3A%2F%2Fweb.local', fileName: 'acc0be9f5e660dfb.json', data: { accessToken: 'token', userHandler: 'user1' } },
    responses: { 200: { success: true, message: 'Data saved successfully', storagePath: 'http%3A%2F%2Fweb.local/acc0be9f5e660dfb.json' } },
  },
));

addRoute('POST', '/save-temp/check', documented(
  'check temp auth token file',
  'Verify whether a stored access-token JSON file exists under back/storage/ and matches data.accessToken.',
  async (req, res) => {
    sendJson(res, 200, await saveTempCheck(await readJsonBody(req)));
  },
  {
    body: { hostOrigin: 'http://web.local', data: { accessToken: 'token' } },
    responses: { 200: { validationResult: true } },
  },
));

function matchRoute(method: string, pathParts: string[]): { route: RouteEntry; params: RouteParams } | null {
  for (const route of routes) {
    if (route.method !== method && route.method !== 'ALL') continue;
    if (route.segments.length !== pathParts.length) continue;
    const params: RouteParams = {};
    let ok = true;
    for (let i = 0; i < route.segments.length; i++) {
      const seg = route.segments[i];
      if (seg.startsWith(':')) {
        params[seg.slice(1)] = pathParts[i];
      } else if (seg !== pathParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  backendOrigin.set(getOrigin(req)); // setOrigin middleware parity

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders(),
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers':
        (req.headers['access-control-request-headers'] as string) ?? '*',
    });
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  // all routes live under HST_API_PREFIX (safe row '/tik' in prod; unset = root, local dev)
  const apiPrefix = (process.env.HST_API_PREFIX ?? '').replace(/\/+$/, '');
  const routePath = apiPrefix
    ? url.pathname === apiPrefix
      ? '/'
      : url.pathname.startsWith(apiPrefix + '/')
        ? url.pathname.slice(apiPrefix.length)
        : null
    : url.pathname;
  if (routePath === null) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const parts = routePath.split('/').filter(Boolean);
  const matched = matchRoute((req.method ?? 'GET').toUpperCase(), parts);
  if (!matched) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  if (matched.route.isFeat) {
    (req as any).app = featHost;
    (req as any).params = matched.params;
    await (matched.route.handler as FeatRouteHandler)(req, new FeatRes(res));
    return;
  }
  await (matched.route.handler as NativeHandler)(req, res, matched.params);
}

async function authCtx(req: IncomingMessage): Promise<Ctx> {
  const body = await readJsonBody(req);
  const userHandler = authEnabled() ? await authenticate(req) : body.poolId;
  if (!userHandler) {
    throw new HttpError(400, { error: 'poolId is required in body while auth is disabled' });
  }
  return { body, headers: req.headers, origin: getOrigin(req), userHandler };
}

/** Bearer + x-web-host-url gate; turned off with PRJ_AUTH_ENABLED=false (temporary dev mode). */
const authEnabled = (): boolean => process.env.PRJ_AUTH_ENABLED !== 'false';

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof HttpError) {
      sendJson(res, error.status, error.body);
      return;
    }
    if (error instanceof SyntaxError) {
      sendJson(res, 400, { error: 'Invalid JSON body', code: 'INVALID_SYNTAX' });
      return;
    }
    console.error('Unhandled error:', error);
    sendJson(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });
});

server.listen(PORT, () => {
  dd(`Server running on port ${PORT}`);
  startWorker(); // repeat-actions: second global timer, pull-model
  setInterval(() => {
    const cleaned = poolManager.cleanupInactivePools();
    if (cleaned > 0) dd(`Cleaned up ${cleaned} inactive pools`);
  }, 5 * 60 * 1000);
});

const shutdown = (): void => {
  poolManager.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
