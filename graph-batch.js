import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const graphOrigin = 'https://graph.microsoft.com';
export const retryable = (status) => [429, 500, 502, 503, 504].includes(status);

export function retryDelay(header, attempt) {
  const value = header == null ? '' : String(header).trim();
  // Date.parse also accepts some malformed numeric values, such as '1.5'.
  const requested = /^\d+$/.test(value) ? Number(value) * 1000
    : /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value) ? Date.parse(value) - Date.now() : NaN;
  if (requested > 120_000) throw new Error('Service requested a retry in more than two minutes.');
  return Number.isFinite(requested) ? Math.max(0, requested) : 1000 * 2 ** (attempt - 1);
}

const header = (headers, name) => Object.entries(headers ?? {})
  .find(([key]) => key.toLowerCase() === name)?.[1];
const requestId = (value) => typeof value === 'string' && /^[\da-f-]{36}$/i.test(value) ? value : undefined;
const delay = (ms, signal) => sleep(ms, undefined, { signal });
const elapsed = (start) => Math.round(performance.now() - start);

export async function runGraphQueue(initial, processResult, {
  fetcher, headers, logicalLimit, workers, wait = delay, log, onProgress,
}) {
  const started = performance.now();
  const run = randomUUID();
  const controller = new AbortController();
  const ready = [];
  const events = [];
  const active = new Map();
  const delayed = new Map();
  let wake;
  let opId = 0;
  let batchId = 0;
  let retryId = 0;
  let reads = 0;
  let completed = 0;
  let retries = 0;
  let inFlight = 0;
  let peakQueuedReads = 0;
  let current;
  const reportProgress = () => onProgress?.({
    queuedReads: ready.length, peakQueuedReads,
  });
  const queue = (job) => {
    ready.push(job);
    peakQueuedReads = Math.max(peakQueuedReads, ready.length);
  };

  const trace = (event, details = {}) => log?.(`Graph queue ${JSON.stringify({
    at: new Date().toISOString(), ms: elapsed(started), run, event,
    ready: ready.length, batchesInFlight: active.size, readsInFlight: inFlight,
    delayedReads: [...delayed.values()].reduce((sum, entry) => sum + entry.jobs.length, 0),
    ...details,
  })}`);
  const enqueue = (job, from) => {
    const op = { ...job, op: ++opId, attempt: 1, queuedAt: performance.now() };
    queue(op);
    trace('enqueue', { op: op.op, kind: op.kind, page: op.page, from });
  };
  const notify = (event) => {
    events.push(event);
    wake?.();
    wake = undefined;
  };

  async function send(jobs, clientRequestId) {
    const response = await fetcher(`${graphOrigin}/v1.0/$batch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json',
        'client-request-id': clientRequestId, 'return-client-request-id': 'true' },
      body: JSON.stringify({
        requests: jobs.map(({ op, url }) => ({ id: String(op), method: 'GET', url })),
      }),
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    });
    const graphRequestId = requestId(response.headers.get('request-id'));
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, graphRequestId, results: new Map(jobs.map(({ op }) => [
        String(op), { status: response.status, headers: { 'retry-after': response.headers.get('retry-after') } },
      ])) };
    }
    const body = await response.json();
    const expected = new Set(jobs.map(({ op }) => String(op)));
    if (!Array.isArray(body?.responses) || body.responses.length !== jobs.length
      || !body.responses.every((entry) => expected.delete(entry?.id) && Number.isInteger(entry.status))) {
      throw new Error('Graph batch returned invalid, missing, or duplicate subresponses.');
    }
    return { status: response.status, graphRequestId, results: new Map(body.responses.map((entry) => [entry.id, entry])) };
  }

  function dispatch(jobs) {
    const batch = ++batchId;
    const clientRequestId = randomUUID();
    const sentAt = performance.now();
    reads += jobs.length;
    inFlight += jobs.length;
    const done = send(jobs, clientRequestId).then(
      (result) => notify({ batch, result, durationMs: elapsed(sentAt) }),
      (error) => notify({ batch, error, failed: true, durationMs: elapsed(sentAt) }),
    );
    active.set(batch, { jobs, done });
    reportProgress();
    trace('dispatch', { batch, clientRequestId, jobs: jobs.map(({ op, attempt, queuedAt }) =>
      ({ op, attempt, queueMs: elapsed(queuedAt) })) });
  }

  try {
    trace('start', { logicalLimit, workers });
    enqueue(initial);
    while (ready.length || active.size || delayed.size) {
      while (ready.length && active.size < workers && inFlight < logicalLimit) {
        dispatch(ready.splice(0, Math.min(20, logicalLimit - inFlight)));
      }
      if (!events.length) await new Promise((resolve) => { wake = resolve; });
      const event = events.shift();
      if (event.retry !== undefined) {
        const { jobs, scheduledAt } = delayed.get(event.retry);
        delayed.delete(event.retry);
        if (event.error) throw event.error;
        for (const job of jobs) queue({ ...job, attempt: job.attempt + 1, queuedAt: performance.now() });
        trace('retry-ready', { retry: event.retry, waitedMs: elapsed(scheduledAt), ops: jobs.map(({ op }) => op) });
        continue;
      }
      const { batch, result, error, failed, durationMs } = event;
      const { jobs } = active.get(batch);
      active.delete(batch);
      inFlight -= jobs.length;
      current = { batch };
      trace('batch-result', { batch, durationMs, status: result?.status, graphRequestId: result?.graphRequestId,
        error: error?.name });
      if (failed) {
        throw new Error(error instanceof SyntaxError ? `Graph batch ${batch} returned invalid JSON.`
          : error?.message?.startsWith('Graph batch returned') ? error.message : `Graph batch ${batch} request failed or timed out.`);
      }
      const pending = new Map();
      for (const job of jobs) {
        const entry = result.results.get(String(job.op));
        const { status } = entry;
        current = { batch, op: job.op, attempt: job.attempt, status };
        trace('subresponse', { ...current, kind: job.kind, page: job.page,
          graphRequestId: requestId(header(entry.headers, 'request-id')) });
        if (status >= 200 && status < 300) {
          processResult(job, entry.body, (child) => enqueue(child, job.op));
          completed++;
        } else if (retryable(status) && job.attempt < 4) {
          const ms = retryDelay(header(entry.headers, 'retry-after'), job.attempt);
          if (!pending.has(ms)) pending.set(ms, []);
          pending.get(ms).push(job);
        } else {
          throw new Error(`Graph ${job.kind} lookup: HTTP ${status} (operation ${job.op}, attempt ${job.attempt}).`);
        }
      }
      for (const [ms, jobs] of pending) {
        const retry = ++retryId;
        const scheduledAt = performance.now();
        delayed.set(retry, { jobs, scheduledAt });
        void Promise.resolve().then(() => wait(ms, controller.signal)).then(
          () => notify({ retry }), (error) => notify({ retry, error }),
        );
        retries += jobs.length;
        trace('retry-scheduled', { batch, retry, delayMs: ms, ops: jobs.map(({ op }) => op) });
      }
      current = undefined;
      reportProgress();
    }
    trace('complete', { batches: batchId, reads, completed, retries });
  } catch (error) {
    trace('abort', { ...current, completed, retries, reason: error.message });
    controller.abort();
    await Promise.all([...active.values()].map(({ done }) => done));
    throw error;
  }
}
