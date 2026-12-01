import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { SystemError } from '../system/types.js';
import {
  VolcTosStorage,
  type ManagedTosStorage,
  type MultipartPartInfo,
  type PresignedUploadTarget,
  validObjectKey,
} from './tos-storage.js';

export const STORAGE_RETENTION_DAYS = [7, 15, 30] as const;
export type StorageRetentionDays = (typeof STORAGE_RETENTION_DAYS)[number];
export type StoragePurpose = 'reference' | 'share';
export const STORAGE_REGIONS = ['cn', 'ap'] as const;
export type StorageRegion = (typeof STORAGE_REGIONS)[number];

const DAY_MS = 86_400_000;
const SINGLE_UPLOAD_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_PART_SIZE = 8 * 1024 * 1024;
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PART_SIZE = 64 * 1024 * 1024;
const MAX_OBJECT_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB
const PRESIGN_EXPIRES_SECONDS = 900;

export const storageRequestKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
export const storageOwnerKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const storageRetentionSchema = z.union([z.literal(7), z.literal(15), z.literal(30)]).default(7);
export const storageRegionSchema = z.enum(STORAGE_REGIONS).default('cn');
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const md5Base64Schema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{22}==$/)
  .refine(value => Buffer.from(value, 'base64').toString('base64') === value, 'Invalid base64 MD5');

export const createUploadSchema = z
  .object({
    requestKey: storageRequestKeySchema,
    ownerKey: storageOwnerKeySchema,
    region: storageRegionSchema,
    purpose: z.enum(['reference', 'share']).default('reference'),
    retentionDays: storageRetentionSchema,
    sha256: sha256Schema,
    size: z.number().int().min(1).max(MAX_OBJECT_BYTES),
    contentMd5: md5Base64Schema.optional(),
    mime: z
      .string()
      .trim()
      .min(1)
      .max(150)
      .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i)
      .default('application/octet-stream'),
    filename: z.string().trim().min(1).max(200).default('object.bin'),
    multipart: z.boolean().optional(),
    partSize: z.number().int().min(MIN_PART_SIZE).max(MAX_PART_SIZE).optional(),
  })
  .strict();

export const lookupObjectSchema = z
  .object({
    ownerKey: storageOwnerKeySchema,
    region: storageRegionSchema,
    purpose: z.enum(['reference', 'share']).default('reference'),
    retentionDays: storageRetentionSchema,
    sha256: sha256Schema,
    size: z.number().int().min(1).max(MAX_OBJECT_BYTES),
  })
  .strict();

export const signPartsSchema = z
  .object({
    ownerKey: storageOwnerKeySchema,
    parts: z
      .array(
        z
          .object({
            partNumber: z.number().int().min(1).max(10_000),
            contentMd5: md5Base64Schema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export const completeUploadSchema = z
  .object({
    ownerKey: storageOwnerKeySchema,
    parts: z
      .array(
        z
          .object({
            partNumber: z.number().int().min(1).max(10_000),
            etag: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .max(10_000)
      .optional(),
  })
  .strict();

export const ownerCheckSchema = z
  .object({
    ownerKey: storageOwnerKeySchema,
  })
  .strict();

export const renewObjectSchema = z
  .object({
    requestKey: storageRequestKeySchema,
    ownerKey: storageOwnerKeySchema,
    region: storageRegionSchema.optional(),
    objectKey: z.string().trim().min(1).max(1024),
    retentionDays: storageRetentionSchema,
  })
  .strict();

export interface StudioStorageRegionConfig {
  storage: ManagedTosStorage;
  keyPrefix?: string;
}

export interface StudioStorageOptions {
  regions?: Partial<Record<StorageRegion, StudioStorageRegionConfig>>;
  defaultRegion?: StorageRegion;
  storage?: ManagedTosStorage;
  keyPrefix?: string;
  clock?: () => number;
}

type UploadRow = {
  id: string;
  request_key: string;
  owner_key: string;
  storage_region: StorageRegion;
  purpose: StoragePurpose;
  retention_days: StorageRetentionDays;
  status: 'pending' | 'active' | 'failed';
  mode: 'single' | 'multipart';
  object_key: string;
  url: string;
  sha256: string;
  size: number;
  content_md5: string | null;
  mime: string;
  filename: string;
  tos_upload_id: string | null;
  part_size: number | null;
  total_parts: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  error_code: string | null;
  error_message: string | null;
  provider_terminal: number;
};

type RenewRow = {
  request_key: string;
  owner_key: string;
  storage_region: StorageRegion;
  object_key: string;
  retention_days: StorageRetentionDays;
  url: string;
  size: number;
  expires_at: number;
  created_at: number;
};

export interface PublicUploadRecord {
  id: string;
  status: 'pending' | 'active' | 'failed';
  reused?: boolean;
  region: StorageRegion;
  mode: 'single' | 'multipart';
  purpose: StoragePurpose;
  retentionDays: StorageRetentionDays;
  objectKey: string;
  url: string;
  sha256: string;
  size: number;
  mime: string;
  expireAt: string;
  partSize?: number;
  totalParts?: number;
  uploadTarget?: PresignedUploadTarget;
  uploadedParts?: MultipartPartInfo[];
  providerTerminal?: boolean;
  error?: { code: string; message: string; providerTerminal?: boolean };
}

function readRegionFromEnv(
  env: NodeJS.ProcessEnv,
  code: StorageRegion,
  fallbackLegacy: boolean,
): StudioStorageRegionConfig | undefined {
  const tag = code.toUpperCase();
  const pick = (suffix: string, defaultVal = '') => {
    const specific = env[`SYSTEM_STORAGE_TOS_${tag}_${suffix}`]?.trim();
    if (specific) return specific;
    if (fallbackLegacy) {
      const legacy = env[`SYSTEM_STORAGE_TOS_${suffix}`]?.trim();
      if (legacy) return legacy;
    }
    return defaultVal;
  };
  const bucket = pick('BUCKET');
  if (!bucket) return undefined;
  const defaultTosRegion = code === 'ap' ? 'ap-southeast-1' : 'cn-beijing';
  const region = pick('REGION', defaultTosRegion);
  const endpoint = pick('ENDPOINT', `https://tos-${region}.volces.com`);
  const accessKeyId =
    env[`SYSTEM_STORAGE_TOS_${tag}_ACCESS_KEY_ID`]?.trim() ||
    env.SYSTEM_STORAGE_TOS_ACCESS_KEY_ID?.trim() ||
    '';
  const accessKeySecret =
    env[`SYSTEM_STORAGE_TOS_${tag}_ACCESS_KEY_SECRET`]?.trim() ||
    env.SYSTEM_STORAGE_TOS_ACCESS_KEY_SECRET?.trim() ||
    '';
  if (!accessKeyId || !accessKeySecret) {
    throw new Error(
      `SYSTEM_STORAGE_TOS_${tag}_ACCESS_KEY_ID and SYSTEM_STORAGE_TOS_${tag}_ACCESS_KEY_SECRET are required when SYSTEM_STORAGE_TOS_${tag}_BUCKET is set`,
    );
  }
  const keyPrefix = pick('KEY_PREFIX', 'studio-storage').replace(/^\/+|\/+$/g, '');
  const publicBaseUrl = pick('PUBLIC_BASE_URL');
  const publicReadRaw =
    env[`SYSTEM_STORAGE_TOS_${tag}_PUBLIC_READ`] ??
    (fallbackLegacy ? env.SYSTEM_STORAGE_TOS_PUBLIC_READ : undefined);
  const storage = new VolcTosStorage({
    bucket,
    region,
    endpoint,
    accessKeyId,
    accessKeySecret,
    publicBaseUrl: publicBaseUrl || undefined,
    keyPrefix,
    publicRead: publicReadRaw !== 'false',
  });
  return { storage, keyPrefix };
}

export function storageOptionsFromEnv(env = process.env): StudioStorageOptions | undefined {
  const cn = readRegionFromEnv(env, 'cn', true);
  const ap = readRegionFromEnv(env, 'ap', false);
  const regions: Partial<Record<StorageRegion, StudioStorageRegionConfig>> = {};
  if (cn) regions.cn = cn;
  if (ap) regions.ap = ap;
  if (!cn && !ap) return undefined;
  return { regions, defaultRegion: cn ? 'cn' : 'ap' };
}

function safeFileName(value: string): string {
  const base = value.split(/[\\/]/).pop() ?? 'object.bin';
  const dot = base.lastIndexOf('.');
  const rawStem = dot > 0 ? base.slice(0, dot) : base;
  const rawExt = dot > 0 ? base.slice(dot).toLowerCase().replace(/[^.a-z0-9]/g, '') : '';
  const ext = rawExt.length <= 16 ? rawExt : '';
  const stem = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${stem || 'object'}${ext}`;
}

function ownerHash(ownerKey: string): string {
  return createHash('sha256').update(ownerKey).digest('hex').slice(0, 16);
}

function ensureColumn(db: Database.Database, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some(col => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export class StudioStorageService {
  readonly #db: Database.Database;
  readonly #regions: Map<StorageRegion, { storage: ManagedTosStorage; keyPrefix: string }>;
  readonly #defaultRegion: StorageRegion;
  readonly #clock: () => number;

  constructor(db: Database.Database, options: StudioStorageOptions) {
    this.#db = db;
    this.#clock = options.clock ?? Date.now;
    this.#regions = new Map();
    if (options.regions) {
      for (const region of STORAGE_REGIONS) {
        const entry = options.regions[region];
        if (entry) {
          this.#regions.set(region, {
            storage: entry.storage,
            keyPrefix: (entry.keyPrefix ?? 'studio-storage').replace(/^\/+|\/+$/g, ''),
          });
        }
      }
    }
    if (this.#regions.size === 0 && options.storage) {
      this.#regions.set('cn', {
        storage: options.storage,
        keyPrefix: (options.keyPrefix ?? 'studio-storage').replace(/^\/+|\/+$/g, ''),
      });
    }
    if (this.#regions.size === 0) {
      throw new Error('StudioStorageService requires at least one configured storage region');
    }
    this.#defaultRegion =
      options.defaultRegion && this.#regions.has(options.defaultRegion)
        ? options.defaultRegion
        : this.#regions.has('cn')
          ? 'cn'
          : ([...this.#regions.keys()][0]!);

    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS studio_storage_uploads (
        id TEXT PRIMARY KEY,
        request_key TEXT NOT NULL UNIQUE,
        owner_key TEXT NOT NULL,
        storage_region TEXT NOT NULL DEFAULT 'cn',
        purpose TEXT NOT NULL,
        retention_days INTEGER NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        object_key TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_md5 TEXT,
        mime TEXT NOT NULL,
        filename TEXT NOT NULL,
        tos_upload_id TEXT,
        part_size INTEGER,
        total_parts INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        error_code TEXT,
        error_message TEXT,
        provider_terminal INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS studio_storage_renews (
        request_key TEXT PRIMARY KEY,
        owner_key TEXT NOT NULL,
        storage_region TEXT NOT NULL DEFAULT 'cn',
        object_key TEXT NOT NULL,
        retention_days INTEGER NOT NULL,
        url TEXT NOT NULL,
        size INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    ensureColumn(this.#db, 'studio_storage_uploads', 'storage_region', "TEXT NOT NULL DEFAULT 'cn'");
    ensureColumn(this.#db, 'studio_storage_renews', 'storage_region', "TEXT NOT NULL DEFAULT 'cn'");
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS idx_studio_storage_dedupe_region
        ON studio_storage_uploads(owner_key, storage_region, purpose, retention_days, sha256, size, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_studio_storage_owner_object
        ON studio_storage_uploads(owner_key, object_key);
    `);
  }

  availableRegions(): { regions: StorageRegion[]; defaultRegion: StorageRegion } {
    return {
      regions: STORAGE_REGIONS.filter(region => this.#regions.has(region)),
      defaultRegion: this.#defaultRegion,
    };
  }

  private resolveRegion(region?: StorageRegion): {
    region: StorageRegion;
    storage: ManagedTosStorage;
    keyPrefix: string;
  } {
    const selected = region ?? this.#defaultRegion;
    const target = this.#regions.get(selected);
    if (!target) {
      throw new SystemError(
        400,
        'STORAGE_REGION_UNAVAILABLE',
        `Storage region "${selected}" is not configured on this server`,
      );
    }
    return { region: selected, ...target };
  }

  private buildObjectKey(
    keyPrefix: string,
    purpose: StoragePurpose,
    retentionDays: StorageRetentionDays,
    ownerKey: string,
    id: string,
    filename: string,
    now: number,
  ): string {
    const date = new Date(now).toISOString().slice(0, 10);
    const segments = [
      ...(keyPrefix ? [keyPrefix] : []),
      `ttl-${retentionDays}d`,
      purpose,
      ownerHash(ownerKey),
      date,
      `${id}-${safeFileName(filename)}`,
    ];
    return segments.join('/');
  }

  private reuseMinRemainingMs(retentionDays: StorageRetentionDays): number {
    return Math.min(Math.max(Math.floor((retentionDays * DAY_MS) / 2), 12 * 3600_000), 2 * DAY_MS);
  }

  private project(row: UploadRow, extra?: Partial<PublicUploadRecord>): PublicUploadRecord {
    return {
      id: row.id,
      status: row.status,
      region: row.storage_region || 'cn',
      mode: row.mode,
      purpose: row.purpose,
      retentionDays: row.retention_days,
      objectKey: row.object_key,
      url: row.url,
      sha256: row.sha256,
      size: row.size,
      mime: row.mime,
      expireAt: new Date(row.expires_at).toISOString(),
      ...(row.part_size ? { partSize: row.part_size } : {}),
      ...(row.total_parts ? { totalParts: row.total_parts } : {}),
      ...(row.provider_terminal ? { providerTerminal: true } : {}),
      ...(row.error_code
        ? {
            error: {
              code: row.error_code,
              message: row.error_message || row.error_code,
              ...(row.provider_terminal ? { providerTerminal: true } : {}),
            },
          }
        : {}),
      ...(extra ?? {}),
    };
  }

  private freshSingleTarget(row: UploadRow): PresignedUploadTarget {
    const { storage } = this.resolveRegion(row.storage_region || 'cn');
    return storage.presignPut({
      key: row.object_key,
      size: row.size,
      contentType: row.mime,
      contentMd5: row.content_md5 ?? undefined,
      sha256: row.sha256,
      retentionDays: row.retention_days,
      expireAt: new Date(row.expires_at).toISOString(),
      expiresSeconds: PRESIGN_EXPIRES_SECONDS,
    });
  }

  async lookupReusable(input: z.infer<typeof lookupObjectSchema>): Promise<PublicUploadRecord | null> {
    const { region, storage } = this.resolveRegion(input.region);
    const now = this.#clock();
    const minExpiresAt = now + this.reuseMinRemainingMs(input.retentionDays);
    const candidate = this.#db
      .prepare(
        `SELECT * FROM studio_storage_uploads
         WHERE owner_key = ? AND storage_region = ? AND purpose = ? AND retention_days = ? AND sha256 = ? AND size = ?
           AND status = 'active' AND expires_at > ?
         ORDER BY expires_at DESC LIMIT 1`,
      )
      .get(
        input.ownerKey,
        region,
        input.purpose,
        input.retentionDays,
        input.sha256,
        input.size,
        minExpiresAt,
      ) as UploadRow | undefined;
    if (!candidate) return null;
    const head = await storage.head(candidate.object_key);
    if (!head || head.size !== candidate.size) return null;
    return this.project(candidate, { reused: true });
  }

  async createUpload(
    input: z.infer<typeof createUploadSchema>,
  ): Promise<{ created: boolean; upload: PublicUploadRecord }> {
    const { region, storage, keyPrefix } = this.resolveRegion(input.region);
    const existing = this.#db
      .prepare('SELECT * FROM studio_storage_uploads WHERE request_key = ?')
      .get(input.requestKey) as UploadRow | undefined;
    if (existing) {
      if (
        existing.owner_key !== input.ownerKey ||
        (existing.storage_region || 'cn') !== region ||
        existing.purpose !== input.purpose ||
        existing.retention_days !== input.retentionDays ||
        existing.sha256 !== input.sha256 ||
        existing.size !== input.size
      ) {
        throw new SystemError(409, 'STORAGE_REQUEST_CONFLICT', 'Request key was already used with a different object');
      }
      const extra: Partial<PublicUploadRecord> = {};
      if (existing.status === 'pending') {
        if (existing.mode === 'single') extra.uploadTarget = this.freshSingleTarget(existing);
        else if (existing.tos_upload_id) {
          extra.uploadedParts = await storage.listParts(existing.object_key, existing.tos_upload_id);
        }
      }
      return { created: false, upload: this.project(existing, extra) };
    }

    const reusable = await this.lookupReusable({
      ownerKey: input.ownerKey,
      region,
      purpose: input.purpose,
      retentionDays: input.retentionDays,
      sha256: input.sha256,
      size: input.size,
    });
    if (reusable) {
      return { created: false, upload: reusable };
    }

    const now = this.#clock();
    const id = `st_${randomUUID().replace(/-/g, '')}`;
    const expiresAt = now + input.retentionDays * DAY_MS;
    const expireAtIso = new Date(expiresAt).toISOString();
    const objectKey = this.buildObjectKey(
      keyPrefix,
      input.purpose,
      input.retentionDays,
      input.ownerKey,
      id,
      input.filename,
      now,
    );
    const url = storage.publicUrl(objectKey);
    const useMultipart = input.multipart === true || input.size > SINGLE_UPLOAD_MAX_BYTES;
    const mode: 'single' | 'multipart' = useMultipart ? 'multipart' : 'single';
    let tosUploadId: string | null = null;
    let partSize: number | null = null;
    let totalParts: number | null = null;
    let uploadTarget: PresignedUploadTarget | undefined;

    if (useMultipart) {
      partSize = input.partSize ?? DEFAULT_PART_SIZE;
      totalParts = Math.ceil(input.size / partSize);
      if (totalParts > 10_000) {
        partSize = Math.min(MAX_PART_SIZE, Math.ceil(input.size / 10_000));
        totalParts = Math.ceil(input.size / partSize);
      }
      if (totalParts > 10_000) {
        throw new SystemError(400, 'STORAGE_FILE_TOO_LARGE', 'File exceeds maximum multipart part limit');
      }
      const initiated = await storage.createMultipartUpload({
        key: objectKey,
        contentType: input.mime,
        sha256: input.sha256,
        retentionDays: input.retentionDays,
        expireAt: expireAtIso,
      });
      tosUploadId = initiated.uploadId;
    } else {
      uploadTarget = storage.presignPut({
        key: objectKey,
        size: input.size,
        contentType: input.mime,
        contentMd5: input.contentMd5,
        sha256: input.sha256,
        retentionDays: input.retentionDays,
        expireAt: expireAtIso,
        expiresSeconds: PRESIGN_EXPIRES_SECONDS,
      });
    }

    const row: UploadRow = {
      id,
      request_key: input.requestKey,
      owner_key: input.ownerKey,
      storage_region: region,
      purpose: input.purpose,
      retention_days: input.retentionDays,
      status: 'pending',
      mode,
      object_key: objectKey,
      url,
      sha256: input.sha256,
      size: input.size,
      content_md5: input.contentMd5 ?? null,
      mime: input.mime,
      filename: input.filename,
      tos_upload_id: tosUploadId,
      part_size: partSize,
      total_parts: totalParts,
      created_at: now,
      updated_at: now,
      expires_at: expiresAt,
      error_code: null,
      error_message: null,
      provider_terminal: 0,
    };

    try {
      this.#db
        .prepare(
          `INSERT INTO studio_storage_uploads (
            id, request_key, owner_key, storage_region, purpose, retention_days, status, mode, object_key, url,
            sha256, size, content_md5, mime, filename, tos_upload_id, part_size, total_parts,
            created_at, updated_at, expires_at, error_code, error_message, provider_terminal
          ) VALUES (
            @id, @request_key, @owner_key, @storage_region, @purpose, @retention_days, @status, @mode, @object_key, @url,
            @sha256, @size, @content_md5, @mime, @filename, @tos_upload_id, @part_size, @total_parts,
            @created_at, @updated_at, @expires_at, @error_code, @error_message, @provider_terminal
          )`,
        )
        .run(row);
    } catch (error) {
      if (tosUploadId) {
        await storage.abortMultipartUpload(objectKey, tosUploadId).catch(() => {});
      }
      const raced = this.#db
        .prepare('SELECT * FROM studio_storage_uploads WHERE request_key = ?')
        .get(input.requestKey) as UploadRow | undefined;
      if (raced) {
        if (
          raced.owner_key !== input.ownerKey ||
          (raced.storage_region || 'cn') !== region ||
          raced.purpose !== input.purpose ||
          raced.retention_days !== input.retentionDays ||
          raced.sha256 !== input.sha256 ||
          raced.size !== input.size
        ) {
          throw new SystemError(409, 'STORAGE_REQUEST_CONFLICT', 'Request key was already used with a different object');
        }
        return {
          created: false,
          upload: this.project(
            raced,
            raced.status === 'pending' && raced.mode === 'single'
              ? { uploadTarget: this.freshSingleTarget(raced) }
              : undefined,
          ),
        };
      }
      throw error;
    }

    return {
      created: true,
      upload: this.project(row, {
        reused: false,
        ...(uploadTarget ? { uploadTarget } : {}),
        ...(useMultipart ? { uploadedParts: [] } : {}),
      }),
    };
  }

  private requireRow(id: string, ownerKey?: string): UploadRow {
    const row = this.#db.prepare('SELECT * FROM studio_storage_uploads WHERE id = ?').get(id) as
      | UploadRow
      | undefined;
    if (!row || (ownerKey && row.owner_key !== ownerKey)) {
      throw new SystemError(404, 'STORAGE_UPLOAD_NOT_FOUND', 'Storage upload was not found');
    }
    return row;
  }

  async getUpload(id: string, ownerKey?: string): Promise<PublicUploadRecord> {
    const row = this.requireRow(id, ownerKey);
    const { storage } = this.resolveRegion(row.storage_region || 'cn');
    const extra: Partial<PublicUploadRecord> = {};
    if (row.status === 'pending') {
      if (row.mode === 'single') extra.uploadTarget = this.freshSingleTarget(row);
      else if (row.tos_upload_id) {
        extra.uploadedParts = await storage.listParts(row.object_key, row.tos_upload_id);
      }
    }
    return this.project(row, extra);
  }

  async getByRequestKey(requestKey: string): Promise<PublicUploadRecord> {
    const row = this.#db
      .prepare('SELECT * FROM studio_storage_uploads WHERE request_key = ?')
      .get(requestKey) as UploadRow | undefined;
    if (!row) throw new SystemError(404, 'STORAGE_UPLOAD_NOT_FOUND', 'Storage upload was not found');
    return this.getUpload(row.id);
  }

  async signParts(
    id: string,
    input: z.infer<typeof signPartsSchema>,
  ): Promise<{
    id: string;
    region: StorageRegion;
    partSize: number;
    totalParts: number;
    parts: Array<{ partNumber: number; expectedLength: number } & PresignedUploadTarget>;
  }> {
    const row = this.requireRow(id, input.ownerKey);
    if (row.status !== 'pending' || row.mode !== 'multipart' || !row.tos_upload_id || !row.part_size || !row.total_parts) {
      throw new SystemError(409, 'STORAGE_MULTIPART_UNAVAILABLE', 'Upload is not an active multipart upload');
    }
    const { region, storage } = this.resolveRegion(row.storage_region || 'cn');
    const seen = new Set<number>();
    const signed: Array<{ partNumber: number; expectedLength: number } & PresignedUploadTarget> = [];
    for (const item of input.parts) {
      if (item.partNumber < 1 || item.partNumber > row.total_parts) {
        throw new SystemError(400, 'STORAGE_PART_NUMBER_INVALID', `Part number ${item.partNumber} is out of range`);
      }
      if (seen.has(item.partNumber)) continue;
      seen.add(item.partNumber);
      const expectedLength =
        item.partNumber === row.total_parts
          ? row.size - (row.total_parts - 1) * row.part_size
          : row.part_size;
      const target = storage.presignUploadPart({
        key: row.object_key,
        uploadId: row.tos_upload_id,
        partNumber: item.partNumber,
        contentLength: expectedLength,
        contentMd5: item.contentMd5,
        expiresSeconds: PRESIGN_EXPIRES_SECONDS,
      });
      signed.push({ partNumber: item.partNumber, expectedLength, ...target });
    }
    return {
      id: row.id,
      region,
      partSize: row.part_size,
      totalParts: row.total_parts,
      parts: signed,
    };
  }

  async completeUpload(id: string, input: z.infer<typeof completeUploadSchema>): Promise<PublicUploadRecord> {
    const row = this.requireRow(id, input.ownerKey);
    if (row.status === 'active' || row.status === 'failed') return this.project(row);
    const { storage } = this.resolveRegion(row.storage_region || 'cn');
    if (row.mode === 'multipart') {
      if (!row.tos_upload_id || !row.total_parts) {
        throw new SystemError(500, 'STORAGE_MULTIPART_STATE_INVALID', 'Multipart upload metadata is missing');
      }
      let parts = input.parts ?? [];
      if (parts.length === 0) {
        const listed = await storage.listParts(row.object_key, row.tos_upload_id);
        parts = listed.map(item => ({ partNumber: item.partNumber, etag: item.etag }));
      }
      const unique = new Map<number, string>();
      for (const part of parts) {
        if (part.partNumber < 1 || part.partNumber > row.total_parts) {
          throw new SystemError(400, 'STORAGE_PART_NUMBER_INVALID', 'Invalid part number in completion request');
        }
        unique.set(part.partNumber, part.etag);
      }
      if (unique.size !== row.total_parts) {
        throw new SystemError(409, 'STORAGE_PARTS_INCOMPLETE', 'Not all parts have been uploaded');
      }
      const preHead = await storage.head(row.object_key);
      if (!preHead) {
        await storage.completeMultipartUpload(
          row.object_key,
          row.tos_upload_id,
          [...unique.entries()].map(([partNumber, etag]) => ({ partNumber, etag })),
        );
      }
    }

    const head = await storage.head(row.object_key);
    if (!head) {
      throw new SystemError(409, 'STORAGE_OBJECT_NOT_UPLOADED', 'Uploaded object was not found in TOS');
    }
    const now = this.#clock();
    if (head.size !== row.size) {
      await storage.delete(row.object_key).catch(() => {});
      this.#db
        .prepare(
          `UPDATE studio_storage_uploads
           SET status = 'failed', updated_at = ?, error_code = ?, error_message = ?, provider_terminal = 1
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, 'STORAGE_SIZE_MISMATCH', 'Uploaded byte size does not match billed declaration', row.id);
      return this.project(this.requireRow(row.id));
    }

    const expiresAt = now + row.retention_days * DAY_MS;
    this.#db
      .prepare(
        `UPDATE studio_storage_uploads
         SET status = 'active', updated_at = ?, expires_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, expiresAt, row.id);
    return this.project(this.requireRow(row.id));
  }

  async abortUpload(id: string, input: z.infer<typeof ownerCheckSchema>): Promise<PublicUploadRecord> {
    const row = this.requireRow(id, input.ownerKey);
    if (row.status === 'active' || row.status === 'failed') return this.project(row);
    const { storage } = this.resolveRegion(row.storage_region || 'cn');

    const head = await storage.head(row.object_key);
    const now = this.#clock();
    if (head && head.size === row.size) {
      const expiresAt = now + row.retention_days * DAY_MS;
      this.#db
        .prepare(
          `UPDATE studio_storage_uploads
           SET status = 'active', updated_at = ?, expires_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(now, expiresAt, row.id);
      return this.project(this.requireRow(row.id));
    }
    if (head) {
      await storage.delete(row.object_key).catch(() => {});
    }
    if (row.mode === 'multipart' && row.tos_upload_id) {
      await storage.abortMultipartUpload(row.object_key, row.tos_upload_id);
    }
    this.#db
      .prepare(
        `UPDATE studio_storage_uploads
         SET status = 'failed', updated_at = ?, error_code = ?, error_message = ?, provider_terminal = 1
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, 'STORAGE_UPLOAD_ABORTED', 'Upload aborted before completion', row.id);
    return this.project(this.requireRow(row.id));
  }

  async inspectObjectForRenew(
    ownerKey: string,
    objectKey: string,
    requestedRegion?: StorageRegion,
  ): Promise<{
    region: StorageRegion;
    objectKey: string;
    url: string;
    size: number;
    retentionDays: StorageRetentionDays;
    sha256?: string;
    mime?: string;
  }> {
    if (!validObjectKey(objectKey)) {
      throw new SystemError(400, 'STORAGE_KEY_INVALID', 'Invalid storage object key');
    }
    const row = (
      requestedRegion
        ? this.#db
            .prepare(
              'SELECT * FROM studio_storage_uploads WHERE owner_key = ? AND object_key = ? AND storage_region = ? ORDER BY created_at DESC LIMIT 1',
            )
            .get(ownerKey, objectKey, requestedRegion)
        : this.#db
            .prepare(
              'SELECT * FROM studio_storage_uploads WHERE owner_key = ? AND object_key = ? ORDER BY created_at DESC LIMIT 1',
            )
            .get(ownerKey, objectKey)
    ) as UploadRow | undefined;
    if (!row) {
      throw new SystemError(404, 'STORAGE_OBJECT_NOT_FOUND', 'Storage object was not found for this owner');
    }
    const { region, storage } = this.resolveRegion(row.storage_region || 'cn');
    const head = await storage.head(objectKey);
    if (!head) {
      throw new SystemError(404, 'STORAGE_OBJECT_NOT_FOUND', 'Stored object no longer exists in TOS');
    }
    return {
      region,
      objectKey: row.object_key,
      url: row.url,
      size: head.size,
      retentionDays: row.retention_days,
      sha256: row.sha256,
      mime: row.mime,
    };
  }

  async renewObject(input: z.infer<typeof renewObjectSchema>): Promise<{
    requestKey: string;
    region: StorageRegion;
    objectKey: string;
    url: string;
    size: number;
    retentionDays: StorageRetentionDays;
    expireAt: string;
  }> {
    const existing = this.#db
      .prepare('SELECT * FROM studio_storage_renews WHERE request_key = ?')
      .get(input.requestKey) as RenewRow | undefined;
    if (existing) {
      if (existing.owner_key !== input.ownerKey || existing.object_key !== input.objectKey) {
        throw new SystemError(409, 'STORAGE_REQUEST_CONFLICT', 'Renew request key was already used for another object');
      }
      return {
        requestKey: existing.request_key,
        region: existing.storage_region || 'cn',
        objectKey: existing.object_key,
        url: existing.url,
        size: existing.size,
        retentionDays: existing.retention_days,
        expireAt: new Date(existing.expires_at).toISOString(),
      };
    }

    const inspected = await this.inspectObjectForRenew(input.ownerKey, input.objectKey, input.region);
    const { storage } = this.resolveRegion(inspected.region);
    const effectiveDays = inspected.retentionDays;
    const now = this.#clock();
    const expiresAt = now + effectiveDays * DAY_MS;
    const expireAtIso = new Date(expiresAt).toISOString();

    await storage.copyInPlace({
      key: inspected.objectKey,
      contentType: inspected.mime,
      sha256: inspected.sha256,
      retentionDays: effectiveDays,
      expireAt: expireAtIso,
    });

    this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO studio_storage_renews (
            request_key, owner_key, storage_region, object_key, retention_days, url, size, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.requestKey,
          input.ownerKey,
          inspected.region,
          inspected.objectKey,
          effectiveDays,
          inspected.url,
          inspected.size,
          expiresAt,
          now,
        );
      this.#db
        .prepare(
          `UPDATE studio_storage_uploads
           SET updated_at = ?, expires_at = ?
           WHERE owner_key = ? AND object_key = ? AND storage_region = ?`,
        )
        .run(now, expiresAt, input.ownerKey, inspected.objectKey, inspected.region);
    })();

    return {
      requestKey: input.requestKey,
      region: inspected.region,
      objectKey: inspected.objectKey,
      url: inspected.url,
      size: inspected.size,
      retentionDays: effectiveDays,
      expireAt: expireAtIso,
    };
  }
}
