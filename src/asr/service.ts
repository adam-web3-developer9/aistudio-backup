import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { AigateClient } from '../comfyui/aigate-client.js';
import { SystemError } from '../system/types.js';
import { AigateAsrNodes, defaultAsrIdleGraceMs, type AsrAigatePlatform, type AsrWorkerBootstrap } from './aigate-nodes.js';
import { AigateAsrTemplates, aigateAsrTemplates, instanceIdSchema, type AsrAigateRental, type AsrAigateTemplate } from './aigate-templates.js';

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
export const asrRequestKey = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const clipSchema = z.object({
  id: z.string().regex(identifier),
  filename: z.string().min(1).max(255).refine(name => !/[\/\\\x00]/.test(name)),
  contentType: z.string().regex(/^(audio\/[\w.+-]+|application\/octet-stream)$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(32 * 1024 * 1024),
  durationMs: z.number().int().positive(),
});

export const asrJobSchema = z.object({
  requestKey: asrRequestKey,
  language: z.enum(['Chinese', 'Auto']).default('Chinese'),
  clips: z.array(clipSchema).min(1).max(128),
}).refine(input => new Set(input.clips.map(clip => clip.id)).size === input.clips.length,
  { path: ['clips'], message: 'Clip IDs must be unique' });
type AsrInput = z.infer<typeof asrJobSchema>;
type Stage = 'queued' | 'preparing' | 'awaiting_upload' | 'submitting' | 'running' | 'succeeded' | 'failed';
type Row = { id: string; request_key: string; input: string; stage: Stage; worker: string | null; endpoint: string | null; token: string | null;
  created_at: number; updated_at: number; upload_deadline: number | null; result: string | null;
  error_code: string | null; error_message: string | null; worker_timing: string | null };
const timedWordSchema = z.object({
  text: z.string(),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
});
const transcriptSchema = z.object({
  id: z.string(),
  text: z.string(),
  durationMs: z.number().int().nonnegative().optional(),
  aligned: z.boolean().optional(),
  words: z.array(timedWordSchema).optional(),
});
const workerSchema = z.object({
  id: z.string(),
  status: z.enum(['awaiting_upload', 'queued', 'running', 'succeeded', 'failed']),
  uploadToken: z.string().min(1).optional(),
  queuedAt: z.number().int().positive().optional(),
  startedAt: z.number().int().positive().optional(),
  finishedAt: z.number().int().positive().optional(),
  results: z.array(transcriptSchema).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
type WorkerReceipt = z.infer<typeof workerSchema>;
const preparationBudgetMs = 600_000;
const minUploadBudgetMs = 35_000;
const maxUploadBudgetMs = 600_000;
const uploadHandoffMs = 8_000;
const uploadBudgetBytesPerSecond = 384 * 1024;
const schedulerIntervalMs = 1_000;
const capacityRetryMs = 60_000;
const maxActivePerWorker = 2;
const defaultScaleOutQueueDepth = 3;
const activeStages = "('preparing','awaiting_upload','submitting','running')";
const uploadStages = "('preparing','awaiting_upload')";

export interface AsrOptions {
  workers: string[];
  key: string;
  aigate?: { ids: string[]; platform: AsrAigatePlatform; bootstrap?: AsrWorkerBootstrap;
    idleGraceMs?: number; scaleOutQueueDepth?: number;
    elastic?: { templates: AsrAigateTemplate[]; rental: AsrAigateRental } };
  fetch?: typeof fetch;
  clock?: () => number;
}

export function asrOptionsFromEnv(env = process.env): AsrOptions | undefined {
  if (!env.SYSTEM_ASR_WORKERS && !env.SYSTEM_ASR_AIGATE_INSTANCE_IDS && !env.SYSTEM_ASR_AIGATE_TEMPLATES) return undefined;
  const workers = splitConfig(env.SYSTEM_ASR_WORKERS).map(value => {
    const url = new URL(value.trim());
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.search || url.hash ||
        url.username || url.password || url.pathname !== '/') throw new Error('ASR worker must be an HTTPS origin');
    return url.origin;
  });
  const key = env.SYSTEM_ASR_WORKER_KEY?.trim();
  if (!key) throw new Error('SYSTEM_ASR_WORKER_KEY is required for the ASR pool');
  const ids = [...new Set(splitConfig(env.SYSTEM_ASR_AIGATE_INSTANCE_IDS))];
  if (ids.some(id => !instanceIdSchema.safeParse(id).success)) throw new Error('ASR AIGate instances must use numeric instance IDs');
  const templates = aigateAsrTemplates.parse(JSON.parse(env.SYSTEM_ASR_AIGATE_TEMPLATES || '[]'));
  for (const template of templates) {
    if (!template.instanceId) continue;
    if (ids.includes(template.instanceId) || templates.some(other => other !== template && other.instanceId === template.instanceId))
      throw new Error('ASR AIGate worker must belong to only one slot');
  }
  const idleGraceRaw = env.SYSTEM_ASR_IDLE_GRACE_MS?.trim();
  let idleGraceMs: number | undefined;
  if (idleGraceRaw !== undefined && idleGraceRaw !== '') {
    if (!/^\d+$/.test(idleGraceRaw)) throw new Error('SYSTEM_ASR_IDLE_GRACE_MS must be a non-negative integer');
    idleGraceMs = Number(idleGraceRaw);
    if (!Number.isSafeInteger(idleGraceMs) || idleGraceMs > 600_000) throw new Error('SYSTEM_ASR_IDLE_GRACE_MS must be <= 600000');
  }
  const scaleOutRaw = env.SYSTEM_ASR_SCALE_OUT_QUEUE_DEPTH?.trim();
  let scaleOutQueueDepth: number | undefined;
  if (scaleOutRaw !== undefined && scaleOutRaw !== '') {
    if (!/^[1-9]\d*$/.test(scaleOutRaw)) throw new Error('SYSTEM_ASR_SCALE_OUT_QUEUE_DEPTH must be a positive integer');
    scaleOutQueueDepth = Number(scaleOutRaw);
    if (!Number.isSafeInteger(scaleOutQueueDepth) || scaleOutQueueDepth > 100) throw new Error('SYSTEM_ASR_SCALE_OUT_QUEUE_DEPTH must be <= 100');
  }
  const token = env.AIGATE_ACCESS_TOKEN?.trim();
  if (!(ids.length || templates.length)) return { workers: [...new Set(workers)], key };
  if (!token) throw new Error('AIGATE_ACCESS_TOKEN is required for ASR instance power control');
  const platform = new AigateClient({ token, capacityErrorCodes: ['6001'] });
  return { workers: [...new Set(workers)], key, aigate: { ids, platform,
    ...(idleGraceMs === undefined ? {} : { idleGraceMs }),
    ...(scaleOutQueueDepth === undefined ? {} : { scaleOutQueueDepth }),
    ...(templates.length ? { elastic: { templates, rental: platform } } : {}) } };
}
const splitConfig = (value?: string) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean);

class WorkerHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) { super(`ASR worker HTTP ${status}`); }
}

export class AsrService {
  private timer?: NodeJS.Timeout;
  private tick?: Promise<void>;
  private started = false;
  private pendingWake = false;
  private readonly owner: string;
  private readonly clock: () => number;
  private readonly aigateNodes?: AigateAsrNodes;
  private readonly aigateTemplates?: AigateAsrTemplates;
  constructor(private readonly db: Database.Database, private readonly options: AsrOptions,
      apiKey: string, private readonly onError: (error: unknown) => void) {
    this.owner = createHash('sha256').update(apiKey).digest('hex');
    this.clock = options.clock ?? Date.now;
    db.exec(`CREATE TABLE IF NOT EXISTS aigate_asr_jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_key TEXT NOT NULL, input TEXT NOT NULL,
      stage TEXT NOT NULL, worker TEXT, endpoint TEXT, token TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      upload_deadline INTEGER, result TEXT, error_code TEXT, error_message TEXT, worker_timing TEXT,
      UNIQUE(owner, request_key)
    );
    DROP INDEX IF EXISTS aigate_asr_worker_slot;
    CREATE INDEX IF NOT EXISTS aigate_asr_worker_active ON aigate_asr_jobs(worker)
      WHERE stage IN ${activeStages};
    CREATE TABLE IF NOT EXISTS aigate_asr_slot_capacity (worker TEXT PRIMARY KEY, retry_at INTEGER NOT NULL);`);
    if (!(db.prepare('PRAGMA table_info(aigate_asr_jobs)').all() as Array<{ name: string }>).some(column => column.name === 'endpoint'))
      db.exec('ALTER TABLE aigate_asr_jobs ADD COLUMN endpoint TEXT');
    if (options.aigate) {
      this.aigateNodes = new AigateAsrNodes(db, options.aigate.platform, options.aigate.bootstrap, this.clock,
        options.aigate.idleGraceMs ?? defaultAsrIdleGraceMs);
      const elastic = options.aigate.elastic;
      if (elastic) this.aigateTemplates = new AigateAsrTemplates(db, this.aigateNodes, elastic.rental, elastic.templates, this.clock);
    }
  }

  create(input: AsrInput) {
    const id = `asr_${randomUUID()}`;
    const payload = JSON.stringify(input);
    const now = this.clock();
    const created = this.db.prepare(`INSERT INTO aigate_asr_jobs
      (id, owner, request_key, input, stage, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)
      ON CONFLICT(owner, request_key) DO NOTHING`).run(id, this.owner, input.requestKey, payload, now, now).changes > 0;
    const row = this.byRequest(input.requestKey);
    if (row.input !== payload) throw new SystemError(409, 'ASR_REQUEST_CONFLICT', 'ASR request key already has a different manifest');
    if (created) this.wake();
    return { created, job: this.project(row) };
  }

  find(id: string) { return this.project(this.byId(id)); }
  findRequest(requestKey: string) { return this.project(this.byRequest(requestKey)); }

  confirm(id: string) {
    const row = this.byId(id);
    if (row.stage === 'queued' || row.stage === 'preparing') throw new SystemError(409, 'ASR_UPLOAD_NOT_READY', 'ASR GPU upload is not ready');
    const changed = this.db.prepare(`UPDATE aigate_asr_jobs SET stage='submitting', updated_at=?, error_code=NULL, error_message=NULL
      WHERE id=? AND stage='awaiting_upload'`).run(this.clock(), id).changes > 0;
    if (changed) this.wake();
    return this.find(id);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.wake();
    this.timer = setInterval(() => this.wake(), schedulerIntervalMs);
    this.timer.unref();
  }

  private wake() {
    if (!this.started) return;
    if (this.tick) {
      this.pendingWake = true;
      return;
    }
    this.tick = this.step().catch(this.onError).finally(() => {
      this.tick = undefined;
      if (this.pendingWake && this.started) {
        this.pendingWake = false;
        this.wake();
      }
    });
  }

  async close() {
    this.started = false;
    this.pendingWake = false;
    clearInterval(this.timer);
    await this.tick;
  }

  async step() {
    await this.recoverReleasedReservations();
    const now = this.clock();
    this.db.prepare(`UPDATE aigate_asr_jobs SET stage='failed', token=NULL, updated_at=?, error_code='ASR_UPLOAD_TIMEOUT',
      error_message='ASR upload reservation expired' WHERE stage IN ('queued','preparing','awaiting_upload') AND upload_deadline <= ?`)
      .run(now, now);
    const managed: Array<{ worker: string; instanceId?: string; template?: AsrAigateTemplate }> = [
      ...(this.options.aigate?.ids ?? []).map(instanceId => ({ worker: `aigate:${instanceId}`, instanceId })),
      ...(this.options.aigate?.elastic?.templates ?? []).map(template => ({ worker: `aigate-template:${template.id}`, template })),
    ];
    // Prefer already-active or warm (idle-grace) managed workers before cold ones.
    const managedWorkers = managed.map(slot => slot.worker);
    const orderedManaged = [...managed].sort((a, b) => this.managedWarmRank(b) - this.managedWarmRank(a));
    await Promise.all([
      ...this.options.workers.map(worker => this.stepWorker(worker).catch(this.onError)),
      ...orderedManaged.map(({ worker, instanceId, template }) =>
        this.stepWorker(worker, instanceId, template, managedWorkers).catch(this.onError)),
    ]);
    if (this.waiting()) {
      this.touchManaged(managed);
      return;
    }
    await Promise.all(managed.map(async ({ worker, instanceId, template }) => {
      const mayStop = () => this.activeJobs(worker).length === 0 && !this.waiting();
      if (!mayStop()) {
        const bound = template ? this.aigateTemplates!.boundInstance(template.id) : instanceId;
        if (bound) this.aigateNodes!.touch(bound);
        return;
      }
      const id = template ? await this.aigateTemplates!.resolve(template, false, true) : instanceId;
      if (id) await this.aigateNodes!.idle(id, mayStop, !!template);
    }).map(operation => operation.catch(this.onError)));
  }

  private managedWarmRank(slot: { worker: string; instanceId?: string; template?: AsrAigateTemplate }): number {
    if (this.activeJobs(slot.worker).length > 0) return 2;
    const bound = slot.template ? this.aigateTemplates?.boundInstance(slot.template.id) : slot.instanceId;
    if (bound && this.aigateNodes?.isWarm(bound)) return 1;
    return 0;
  }

  private touchManaged(managed: Array<{ instanceId?: string; template?: AsrAigateTemplate }>) {
    if (!this.aigateNodes) return;
    for (const { instanceId, template } of managed) {
      const bound = template ? this.aigateTemplates!.boundInstance(template.id) : instanceId;
      if (bound) this.aigateNodes.touch(bound);
    }
  }

  private activeJobs(worker: string): Row[] {
    return this.db.prepare(`SELECT * FROM aigate_asr_jobs WHERE worker=? AND stage IN ${activeStages} ORDER BY created_at, rowid`)
      .all(worker) as Row[];
  }
  private waiting() { return !!this.db.prepare("SELECT 1 FROM aigate_asr_jobs WHERE stage='queued' LIMIT 1").get(); }
  private queuedCount() {
    return (this.db.prepare("SELECT COUNT(*) AS count FROM aigate_asr_jobs WHERE stage='queued'").get() as { count: number }).count;
  }
  private busyManagedCount(managedWorkers: string[]) {
    if (managedWorkers.length === 0) return 0;
    const placeholders = managedWorkers.map(() => '?').join(',');
    return (this.db.prepare(`SELECT COUNT(DISTINCT worker) AS count FROM aigate_asr_jobs
      WHERE worker IN (${placeholders}) AND stage IN ${activeStages}`)
      .get(...managedWorkers) as { count: number }).count;
  }
  private canScaleOutColdManaged(managedWorkers: string[]): boolean {
    const busy = this.busyManagedCount(managedWorkers);
    if (busy === 0) return true;
    const threshold = this.options.aigate?.scaleOutQueueDepth ?? defaultScaleOutQueueDepth;
    return this.queuedCount() >= busy * threshold;
  }
  private async healthy(endpoint: string) { return (await this.request(endpoint, '/health'))?.ready === true; }

  private async recoverReleasedReservations() {
    if (!this.aigateNodes) return;
    const rows = this.db.prepare(`SELECT DISTINCT worker FROM aigate_asr_jobs WHERE stage='preparing'
      AND worker LIKE 'aigate:%' AND endpoint IS NULL AND token IS NULL`).all() as Array<{ worker: string }>;
    await Promise.all(rows.map(async ({ worker }) => {
      const id = worker.slice('aigate:'.length);
      if (this.options.aigate?.ids.includes(id)) return;
      try {
        if (!await this.aigateNodes!.released(id)) return;
        // Before the first worker request the endpoint has already been
        // persisted. Only an unsubmitted reservation can move to another node.
        this.db.prepare(`UPDATE aigate_asr_jobs SET stage='queued',worker=NULL,upload_deadline=NULL,updated_at=?
          WHERE worker=? AND stage='preparing' AND endpoint IS NULL AND token IS NULL`).run(Date.now(), worker);
      } catch (error) { this.onError(error); }
    }));
  }

  private async stepWorker(worker: string, instanceId?: string, template?: AsrAigateTemplate, managedWorkers: string[] = []) {
    const managed = Boolean(instanceId || template);
    const existing = this.activeJobs(worker);
    // Advance in-flight running/submitting jobs first so finished slots free immediately.
    const sorted = [...existing].sort((a, b) =>
      ((a.stage === 'running' || a.stage === 'submitting') ? 0 : 1) - ((b.stage === 'running' || b.stage === 'submitting') ? 0 : 1));
    for (const job of sorted) {
      await this.advanceJob(job, worker, instanceId, template);
    }
    const after = this.activeJobs(worker);
    if (!this.waiting()) return;
    if (after.length >= maxActivePerWorker || after.some(job => job.stage === 'preparing' || job.stage === 'awaiting_upload')) return;
    let pipelinedEndpoint: string | undefined;
    if (after.length === 0) {
      if (!managed) {
        if (!await this.healthy(worker)) return;
      } else {
        const bound = template ? this.aigateTemplates!.boundInstance(template.id) : instanceId;
        const warm = Boolean(bound && this.aigateNodes!.isWarm(bound));
        if (!warm && !this.canScaleOutColdManaged(managedWorkers)) return;
      }
    } else {
      const inFlight = after[0]!;
      if (inFlight.stage !== 'submitting' && inFlight.stage !== 'running') return;
      if (managed && !inFlight.endpoint) return;
      pipelinedEndpoint = managed ? inFlight.endpoint! : worker;
    }
    const now = this.clock();
    const claimed = this.db.prepare(`UPDATE aigate_asr_jobs SET stage='preparing', worker=?, updated_at=?,
      upload_deadline=COALESCE(upload_deadline, ?),error_code=NULL,error_message=NULL
      WHERE id=(SELECT id FROM aigate_asr_jobs WHERE stage='queued' ORDER BY created_at, rowid LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM aigate_asr_jobs WHERE worker=? AND stage IN ${uploadStages})
      AND (SELECT COUNT(*) FROM aigate_asr_jobs WHERE worker=? AND stage IN ${activeStages}) < ?
      AND NOT EXISTS (SELECT 1 FROM aigate_asr_slot_capacity WHERE worker=? AND retry_at>?) RETURNING *`)
      .get(worker, now, now + preparationBudgetMs, worker, worker, maxActivePerWorker, worker, now) as Row | undefined;
    if (!claimed) return;
    await this.advanceJob(claimed, worker, instanceId, template, pipelinedEndpoint);
  }

  private async advanceJob(active: Row, worker: string, instanceId?: string, template?: AsrAigateTemplate,
      pipelinedEndpoint?: string) {
    const managed = Boolean(instanceId || template);
    if (active.stage === 'awaiting_upload') {
      if (managed && this.aigateNodes) {
        const bound = template ? this.aigateTemplates!.boundInstance(template.id) : instanceId;
        if (bound) this.aigateNodes.touch(bound);
      }
      return;
    }
    let endpoint = managed ? (pipelinedEndpoint ?? active.endpoint ?? undefined) : worker;
    const needsPrepare = managed && !pipelinedEndpoint && (active.stage === 'preparing' || !endpoint);
    if (needsPrepare) {
      endpoint = await this.resolveManagedEndpoint(active, worker, instanceId, template);
      if (!endpoint) return;
    }
    const path = `/v1/jobs/${active.id}`;
    if (active.stage === 'preparing') {
      const input = JSON.parse(active.input) as AsrInput;
      let value: WorkerReceipt;
      try {
        value = await this.workerReceipt(endpoint!, '/v1/jobs', active.id, {
          id: active.id, language: input.language,
          inputs: input.clips.map(({ id, sha256, size, durationMs }) => ({ id, sha256, size, durationMs })),
        });
      } catch (error) {
        if (managed && pipelinedEndpoint && (!(error instanceof WorkerHttpError) || error.status >= 502)) {
          await this.resolveManagedEndpoint(active, worker, instanceId, template).catch(() => undefined);
        }
        throw error;
      }
      if (value.status !== 'awaiting_upload' || !value.uploadToken) throw new Error('ASR worker create response invalid');
      const now = this.clock();
      const bytes = input.clips.reduce((total, clip) => total + clip.size, 0);
      const uploadBudgetMs = Math.min(maxUploadBudgetMs,
        Math.max(minUploadBudgetMs, uploadHandoffMs + Math.ceil(bytes / uploadBudgetBytesPerSecond) * 1_000));
      this.db.prepare(`UPDATE aigate_asr_jobs SET stage='awaiting_upload', endpoint=COALESCE(endpoint, ?), token=?, updated_at=?, upload_deadline=?
        WHERE id=? AND stage='preparing'`).run(managed ? endpoint! : null, value.uploadToken, now, now + uploadBudgetMs, active.id);
    } else if (active.stage === 'submitting') {
      try {
        this.applyReceipt(active, await this.workerReceipt(endpoint!, `${path}/start`, active.id, {}));
      } catch (error) {
        if (error instanceof WorkerHttpError && error.status === 409 && error.code === 'ASR_INPUTS_MISSING') {
          this.db.prepare(`UPDATE aigate_asr_jobs SET stage='awaiting_upload', updated_at=?, error_code=?,
            error_message='Upload all declared audio clips before confirming' WHERE id=? AND stage='submitting'`)
            .run(this.clock(), error.code, active.id);
          return;
        }
        if (managed && (!(error instanceof WorkerHttpError) || error.status >= 502)) {
          await this.resolveManagedEndpoint(active, worker, instanceId, template).catch(() => undefined);
        }
        throw error;
      }
    } else if (active.stage === 'running') {
      try {
        this.applyReceipt(active, await this.workerReceipt(endpoint!, path, active.id));
      } catch (error) {
        if (managed && (!(error instanceof WorkerHttpError) || error.status >= 502)) {
          await this.resolveManagedEndpoint(active, worker, instanceId, template).catch(() => undefined);
        }
        throw error;
      }
    }
  }

  private async resolveManagedEndpoint(active: Row, worker: string, instanceId?: string, template?: AsrAigateTemplate) {
    let endpoint: string | undefined;
    try {
      if (template) {
        instanceId = await this.aigateTemplates!.resolve(template, true, active.stage === 'preparing' && active.endpoint === null);
      }
      if (!instanceId) return undefined;
      endpoint = await this.aigateNodes!.ready(instanceId, url => this.healthy(url).catch(() => false));
    } catch (error) {
      if ((error as { code?: string })?.code === 'CAPACITY_UNAVAILABLE' && this.yieldCapacity(active, worker)) return undefined;
      if (!active.endpoint || (active.stage !== 'submitting' && active.stage !== 'running')) throw error;
      endpoint = active.endpoint;
    }
    if (!endpoint) return undefined;
    if (endpoint !== active.endpoint) {
      this.db.prepare('UPDATE aigate_asr_jobs SET endpoint=? WHERE id=?').run(endpoint, active.id);
    }
    return endpoint;
  }

  private yieldCapacity(active: Row, worker: string) {
    const now = this.clock();
    return this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE aigate_asr_jobs SET stage='queued', worker=NULL, updated_at=?,
        error_code='ASR_CAPACITY_UNAVAILABLE',error_message='AIGate GPU capacity unavailable'
        WHERE id=? AND worker=? AND stage='preparing' AND endpoint IS NULL AND token IS NULL`)
        .run(now, active.id, worker);
      if (!changed.changes) return false;
      this.db.prepare(`INSERT INTO aigate_asr_slot_capacity(worker,retry_at) VALUES (?,?)
        ON CONFLICT(worker) DO UPDATE SET retry_at=excluded.retry_at`).run(worker, now + capacityRetryMs);
      return true;
    })();
  }

  private async request(worker: string, path: string, body?: object) {
    const fetch = this.options.fetch ?? globalThis.fetch;
    const response = await fetch(`${worker}${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${this.options.key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok) throw new WorkerHttpError(response.status, value?.error?.code ?? value?.detail?.code);
    return value;
  }

  private async workerReceipt(worker: string, path: string, id: string, body?: object) {
    const value = workerSchema.safeParse(await this.request(worker, path, body));
    if (!value.success || value.data.id !== id) throw new Error('ASR worker job receipt invalid');
    return value.data;
  }

  private applyReceipt(row: Row, receipt: WorkerReceipt) {
    const now = Date.now();
    const { queuedAt, startedAt, finishedAt } = receipt;
    const timing = JSON.stringify({ queuedAt, startedAt, finishedAt });
    if (receipt.status === 'succeeded') {
      const manifest = JSON.parse(row.input) as AsrInput;
      const results = new Map(receipt.results?.map(item => [item.id, item]) ?? []);
      if (receipt.results?.length !== manifest.clips.length || !manifest.clips.every(clip => results.has(clip.id)))
        throw new Error('ASR worker result does not match manifest');
      const result = JSON.stringify({ transcripts: manifest.clips.map(clip => results.get(clip.id)!) });
      this.db.prepare(`UPDATE aigate_asr_jobs SET stage='succeeded', token=NULL, result=?, worker_timing=?, updated_at=?
        WHERE id=? AND stage IN ('running','submitting')`).run(result, timing, now, row.id);
    } else if (receipt.status === 'failed' && receipt.error) {
      this.db.prepare(`UPDATE aigate_asr_jobs SET stage='failed', token=NULL, error_code=?, error_message=?, worker_timing=?, updated_at=?
        WHERE id=? AND stage IN ('running','submitting')`).run(receipt.error.code, receipt.error.message, timing, now, row.id);
    } else if (receipt.status === 'queued' || receipt.status === 'running') {
      this.db.prepare(`UPDATE aigate_asr_jobs SET stage='running', worker_timing=?, updated_at=?
        WHERE id=? AND stage IN ('running','submitting') AND (worker_timing IS NULL OR worker_timing != ?)`)
        .run(timing, now, row.id, timing);
    } else {
      throw new Error('ASR worker has not confirmed start');
    }
  }

  private byId(id: string): Row {
    const row = this.db.prepare('SELECT * FROM aigate_asr_jobs WHERE owner=? AND id=?').get(this.owner, id) as Row | undefined;
    if (!row) throw new SystemError(404, 'ASR_JOB_NOT_FOUND', 'ASR job not found');
    return row;
  }

  private byRequest(requestKey: string): Row {
    const row = this.db.prepare('SELECT * FROM aigate_asr_jobs WHERE owner=? AND request_key=?')
      .get(this.owner, requestKey) as Row | undefined;
    if (!row) throw new SystemError(404, 'ASR_JOB_NOT_FOUND', 'ASR job not found');
    return row;
  }

  private project(row: Row) {
    const input = JSON.parse(row.input) as AsrInput;
    const status = ['queued', 'succeeded', 'failed'].includes(row.stage) ? row.stage : 'running';
    return {
      id: row.id, status, stage: row.stage,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
      billing: { unit: 'second', requestedSeconds: Math.ceil(input.clips.reduce((sum, clip) => sum + clip.durationMs, 0) / 1_000) },
      ...(row.stage === 'awaiting_upload' ? { upload: {
        token: row.token,
        files: input.clips.map(clip => ({ id: clip.id, url: `${row.endpoint ?? row.worker}/v1/jobs/${row.id}/audio/${clip.id}` })),
      } } : {}),
      ...(row.result ? { result: JSON.parse(row.result) } : {}),
      ...(row.worker_timing ? { workerTiming: JSON.parse(row.worker_timing) } : {}),
      ...(row.error_code ? { error: { code: row.error_code, message: row.error_message, providerTerminal: row.stage === 'failed' } } : {}),
    };
  }
}
