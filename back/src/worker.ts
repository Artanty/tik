import { attachApiToken, projectId } from './key-client';
import { dd } from './lib';
import { responseLog } from './response-log';

/**
 * Worker (repeat-actions, SPEC: tik only fires actions at the right time).
 *
 * Jobs are NOT stored here: the owning project (safe@back) is the single source
 * of truth. tik pulls the job list at boot + heartbeat (PRJ_JOBS_PULL_MS) via
 * key@back scoped token — same pull-model as /collectEventsState — and fires
 * each job's callback whenever it becomes due. Restart-safe: in-memory only,
 * nextRunAt recomputed from pull time, missed windows fire once on next tick.
 *
 * Owns a SECOND global timer (1s), independent of the pool tick and the
 * 5-min cleanup timer.
 */

export interface JobCallback {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface PulledJob {
  id: string;
  name?: string;
  intervalMs: number;
  callback: JobCallback;
}

interface WorkerState {
  job: PulledJob;
  nextRunAt: number;
  lastRunAt: number | null;
  lastResult: unknown;
}

const state = new Map<string, WorkerState>();
const pendingFires = new Set<string>();

let timer: ReturnType<typeof setInterval> | null = null;
let lastPullAt: number | null = null;
let lastPullError: string | null = null;

const jobsBackUrl = () => process.env.PRJ_JOBS_BACK_URL;
const jobsProjectId = () => process.env.PRJ_JOBS_PROJECT_ID ?? 'safe@back';
const jobsPullMs = () => {
  const raw = Number(process.env.PRJ_JOBS_PULL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60 * 1000;
};

/** Pull the job list from the owning back and replace local state. */
export async function pullJobs(): Promise<{ pulled: number }> {
  const backUrl = jobsBackUrl();
  if (!backUrl) throw new Error('PRJ_JOBS_BACK_URL is not configured');

  const { token } = await attachApiToken(jobsProjectId(), backUrl, backendOrigin());
  const response = await fetch(`${backUrl.replace(/\/+$/, '')}/service/jobs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': token,
      'X-Requester-Project': projectId(), // canonical tik@back form — key@back tokens are keyed on it
      'X-Requester-Url': backendOrigin(),
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`jobs back responded ${response.status}`);
  const data = (await response.json()) as { jobs?: PulledJob[] };
  const pulled = Array.isArray(data.jobs) ? data.jobs : [];

  // replace set; preserve lastRunAt/lastResult for ids that survive the pull
  const next = new Map<string, WorkerState>();
  for (const job of pulled) {
    if (!job?.id || !job?.callback?.url || !Number.isFinite(job.intervalMs) || job.intervalMs <= 0) {
      dd(`worker: skipping malformed job entry`);
      continue;
    }
    const prev = state.get(job.id);
    next.set(job.id, {
      job,
      nextRunAt: prev ? prev.nextRunAt : Date.now() + job.intervalMs,
      lastRunAt: prev?.lastRunAt ?? null,
      lastResult: prev?.lastResult ?? null,
    });
  }
  state.clear();
  for (const [id, entry] of next) state.set(id, entry);

  lastPullAt = Date.now();
  lastPullError = null;
  return { pulled: state.size };
}

/** Master loop: run due jobs; fire-and-forget with a pending guard (finishEntry pattern). */
function tick(): void {
  const now = Date.now();
  for (const [id, entry] of state) {
    if (now < entry.nextRunAt || pendingFires.has(id)) continue;
    pendingFires.add(id);
    fireJob(id, entry)
      .catch((e: Error) => dd(`worker: fire ${id} failed: ${e.message}`))
      .finally(() => pendingFires.delete(id));
  }
}

async function fireJob(id: string, entry: WorkerState): Promise<void> {
  const { method, url, headers, body } = entry.job.callback;
  const startedAt = Date.now();
  let result: unknown;
  try {
    const response = await fetch(url, {
      method: method ?? 'POST',
      headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    result = { ok: response.ok, status: response.status, response: await response.json().catch(() => null) };
  } catch (error: any) {
    result = { ok: false, error: error.message };
  }
  entry.lastRunAt = Date.now();
  entry.lastResult = result;
  entry.nextRunAt = Date.now() + entry.job.intervalMs; // from completion, not start
  responseLog.save(
    { method: method ?? 'POST', url, status: (result as any)?.status ?? 0, requestBody: JSON.stringify(body ?? null), response: JSON.stringify(result) },
    { worker: { jobId: id, durationMs: Date.now() - startedAt } },
  );
  dd(`worker: fired ${id} -> ${JSON.stringify(result).slice(0, 120)}`);
}

/** Boot the worker: first pull, heartbeat pull, master timer. Idempotent. */
export function startWorker(): void {
  if (timer) return;
  if (!jobsBackUrl()) {
    dd('worker: PRJ_JOBS_BACK_URL not set — repeat-actions stay dormant');
    return;
  }
  const pull = () => {
    pullJobs().catch((e: Error) => {
      lastPullError = e.message;
      dd(`worker: pull failed: ${e.message}`);
    });
  };
  pull();
  setInterval(pull, jobsPullMs());
  timer = setInterval(tick, 1000);
  dd('worker: second global timer started (jobs pull-model)');
}

/** GET /jobs/status — what safe's UI proxy reads. */
export function getWorkerStatus(jobId?: string): unknown {
  const jobs = [...state.values()].map((e) => ({
    id: e.job.id,
    name: e.job.name ?? null,
    intervalMs: e.job.intervalMs,
    callbackUrl: e.job.callback.url,
    nextRunAt: new Date(e.nextRunAt).toISOString(),
    lastRunAt: e.lastRunAt ? new Date(e.lastRunAt).toISOString() : null,
    lastResult: e.lastResult,
  }));
  if (jobId) {
    const hit = jobs.find((j) => j.id === jobId);
    return { jobs: hit ? [hit] : [], found: !!hit, lastPullAt, lastPullError };
  }
  return { jobs, lastPullAt: lastPullAt ? new Date(lastPullAt).toISOString() : null, lastPullError, timerRunning: !!timer };
}

function backendOrigin(): string {
  return process.env.PRJ_BACKEND_ORIGIN ?? process.env.BACKEND_ORIGIN ?? 'http://localhost:3000';
}
