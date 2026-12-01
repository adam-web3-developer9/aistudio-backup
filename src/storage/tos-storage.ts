import { ACLType, TosClient } from '@volcengine/tos-sdk';
import { createHash, createHmac } from 'node:crypto';
import { SystemError } from '../system/types.js';

export interface PresignedUploadTarget {
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface MultipartPartInfo {
  partNumber: number;
  etag: string;
  size: number;
}

export interface HeadObjectInfo {
  size: number;
  sha256?: string;
  contentType?: string;
  lastModifiedMs?: number;
}

export interface ManagedTosStorage {
  readonly publicRead: boolean;
  publicUrl(key: string): string;
  presignPut(input: {
    key: string;
    size: number;
    contentType: string;
    contentMd5?: string;
    sha256: string;
    retentionDays: number;
    expireAt: string;
    expiresSeconds?: number;
  }): PresignedUploadTarget;
  createMultipartUpload(input: {
    key: string;
    contentType: string;
    sha256: string;
    retentionDays: number;
    expireAt: string;
  }): Promise<{ uploadId: string }>;
  presignUploadPart(input: {
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    contentMd5?: string;
    expiresSeconds?: number;
  }): PresignedUploadTarget;
  listParts(key: string, uploadId: string): Promise<MultipartPartInfo[]>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
  head(key: string): Promise<HeadObjectInfo | null>;
  copyInPlace(input: {
    key: string;
    contentType?: string;
    sha256?: string;
    retentionDays: number;
    expireAt: string;
  }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface VolcTosStorageOptions {
  bucket: string;
  region: string;
  endpoint: string;
  accessKeyId: string;
  accessKeySecret: string;
  publicBaseUrl?: string;
  keyPrefix?: string;
  publicRead?: boolean;
}

type SdkClient = {
  [Method in
    | 'createMultipartUpload'
    | 'completeMultipartUpload'
    | 'abortMultipartUpload'
    | 'listParts'
    | 'headObject'
    | 'copyObject'
    | 'deleteObject']: OmitThisParameter<TosClient[Method]>;
};

function encodePart(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeObjectPath(key: string): string {
  return '/' + key.split('/').map(encodePart).join('/');
}

export function validObjectKey(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 1024 &&
    !/[\\\u0000-\u001f\u007f]/.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
  );
}

export function signTosV4PutUrl(params: {
  origin: string;
  key: string;
  query?: Record<string, string>;
  headers: Record<string, string>;
  region: string;
  accessKeyId: string;
  accessKeySecret: string;
  expiresSeconds: number;
  now?: Date;
}): { url: string; expiresAt: string } {
  const now = params.now ?? new Date();
  const datetime = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const date = datetime.slice(0, 8);
  const scope = `${date}/${params.region}/tos/request`;
  const path = encodeObjectPath(params.key);
  const signedEntries = Object.entries({ ...params.headers, host: new URL(params.origin).host })
    .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const signedHeaders = signedEntries.map(([name]) => name).join(';');
  const queryEntries = Object.entries({
    ...(params.query ?? {}),
    'X-Tos-Algorithm': 'TOS4-HMAC-SHA256',
    'X-Tos-Credential': `${params.accessKeyId}/${scope}`,
    'X-Tos-Date': datetime,
    'X-Tos-Expires': String(params.expiresSeconds),
    'X-Tos-SignedHeaders': signedHeaders,
  })
    .map(([name, value]) => [encodePart(name), encodePart(value)] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalHeaders = signedEntries.map(([name, value]) => `${name}:${value}\n`).join('');
  const canonical = ['PUT', path, canonicalQuery, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = [
    'TOS4-HMAC-SHA256',
    datetime,
    scope,
    createHash('sha256').update(canonical).digest('hex'),
  ].join('\n');
  let signingKey: Buffer = Buffer.from(params.accessKeySecret, 'utf8');
  for (const part of [date, params.region, 'tos', 'request']) {
    signingKey = createHmac('sha256', signingKey).update(part).digest();
  }
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  const expiresAt = new Date(now.getTime() + params.expiresSeconds * 1000).toISOString();
  return {
    url: `${params.origin}${path}?${canonicalQuery}&X-Tos-Signature=${signature}`,
    expiresAt,
  };
}

function statusCodeOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const code = (error as { statusCode?: unknown }).statusCode;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

export class VolcTosStorage implements ManagedTosStorage {
  readonly publicRead: boolean;
  readonly #client: SdkClient;
  readonly #bucket: string;
  readonly #region: string;
  readonly #uploadOrigin: string;
  readonly #publicOrigin: string;
  readonly #accessKeyId: string;
  readonly #accessKeySecret: string;

  constructor(options: VolcTosStorageOptions, client?: SdkClient) {
    const bucket = options.bucket.trim();
    const region = options.region.trim();
    const accessKeyId = options.accessKeyId.trim();
    const accessKeySecret = options.accessKeySecret.trim();
    if (!/^[a-z]{2}(?:-[a-z0-9]+)+$/.test(region)) {
      throw new SystemError(500, 'STORAGE_TOS_CONFIG_INVALID', 'Invalid TOS region');
    }
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !accessKeyId || !accessKeySecret) {
      throw new SystemError(500, 'STORAGE_TOS_CONFIG_INVALID', 'Invalid TOS bucket or credentials');
    }
    const rawEndpoint = options.endpoint.trim() || `https://tos-${region}.volces.com`;
    const normalizedEndpoint = /^https?:\/\//i.test(rawEndpoint) ? rawEndpoint : `https://${rawEndpoint}`;
    const parsedEndpoint = new URL(normalizedEndpoint);
    if (!['https:', 'http:'].includes(parsedEndpoint.protocol) || !parsedEndpoint.hostname) {
      throw new SystemError(500, 'STORAGE_TOS_CONFIG_INVALID', 'Invalid TOS endpoint');
    }
    const endpointHost = parsedEndpoint.host;
    this.#bucket = bucket;
    this.#region = region;
    this.#accessKeyId = accessKeyId;
    this.#accessKeySecret = accessKeySecret;
    this.publicRead = options.publicRead !== false;
    this.#uploadOrigin = `${parsedEndpoint.protocol}//${bucket}.${endpointHost}`;
    const publicBase = (options.publicBaseUrl ?? '').trim().replace(/\/+$/, '');
    this.#publicOrigin = publicBase || this.#uploadOrigin;
    this.#client =
      client ??
      new TosClient({
        bucket,
        region,
        endpoint: endpointHost,
        accessKeyId,
        accessKeySecret,
        secure: parsedEndpoint.protocol === 'https:',
        enableVerifySSL: parsedEndpoint.protocol === 'https:',
        requestTimeout: 30_000,
        connectionTimeout: 10_000,
        maxRetryCount: 1,
        enableCRC: false,
      });
  }

  publicUrl(key: string): string {
    if (!validObjectKey(key)) throw new SystemError(400, 'STORAGE_KEY_INVALID', 'Invalid storage object key');
    return `${this.#publicOrigin}${encodeObjectPath(key)}`;
  }

  presignPut(input: {
    key: string;
    size: number;
    contentType: string;
    contentMd5?: string;
    sha256: string;
    retentionDays: number;
    expireAt: string;
    expiresSeconds?: number;
  }): PresignedUploadTarget {
    if (!validObjectKey(input.key)) throw new SystemError(400, 'STORAGE_KEY_INVALID', 'Invalid storage object key');
    const headers: Record<string, string> = {
      'Content-Length': String(input.size),
      'Content-Type': input.contentType,
      'x-tos-meta-sha256': input.sha256.toLowerCase(),
      'x-tos-meta-aistudio-retention-days': String(input.retentionDays),
      'x-tos-meta-aistudio-expire-at': input.expireAt,
    };
    if (input.contentMd5) headers['Content-MD5'] = input.contentMd5;
    if (this.publicRead) headers['x-tos-acl'] = 'public-read';
    const { url, expiresAt } = signTosV4PutUrl({
      origin: this.#uploadOrigin,
      key: input.key,
      headers,
      region: this.#region,
      accessKeyId: this.#accessKeyId,
      accessKeySecret: this.#accessKeySecret,
      expiresSeconds: input.expiresSeconds ?? 900,
    });
    return { url, headers, expiresAt };
  }

  async createMultipartUpload(input: {
    key: string;
    contentType: string;
    sha256: string;
    retentionDays: number;
    expireAt: string;
  }): Promise<{ uploadId: string }> {
    if (!validObjectKey(input.key)) throw new SystemError(400, 'STORAGE_KEY_INVALID', 'Invalid storage object key');
    try {
      const response = await this.#client.createMultipartUpload({
        bucket: this.#bucket,
        key: input.key,
        contentType: input.contentType,
        acl: this.publicRead ? ACLType.ACLPublicRead : undefined,
        meta: {
          sha256: input.sha256.toLowerCase(),
          'aistudio-retention-days': String(input.retentionDays),
          'aistudio-expire-at': input.expireAt,
        },
      });
      const uploadId = response.data?.UploadId;
      if (!uploadId) throw new Error('missing UploadId');
      return { uploadId };
    } catch (error) {
      if (error instanceof SystemError) throw error;
      throw new SystemError(502, 'STORAGE_TOS_MULTIPART_INIT_FAILED', 'Failed to initialize multipart upload');
    }
  }

  presignUploadPart(input: {
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    contentMd5?: string;
    expiresSeconds?: number;
  }): PresignedUploadTarget {
    if (!validObjectKey(input.key)) throw new SystemError(400, 'STORAGE_KEY_INVALID', 'Invalid storage object key');
    const headers: Record<string, string> = {
      'Content-Length': String(input.contentLength),
    };
    if (input.contentMd5) headers['Content-MD5'] = input.contentMd5;
    const { url, expiresAt } = signTosV4PutUrl({
      origin: this.#uploadOrigin,
      key: input.key,
      query: {
        partNumber: String(input.partNumber),
        uploadId: input.uploadId,
      },
      headers,
      region: this.#region,
      accessKeyId: this.#accessKeyId,
      accessKeySecret: this.#accessKeySecret,
      expiresSeconds: input.expiresSeconds ?? 900,
    });
    return { url, headers, expiresAt };
  }

  async listParts(key: string, uploadId: string): Promise<MultipartPartInfo[]> {
    const parts: MultipartPartInfo[] = [];
    let marker = 0;
    try {
      while (true) {
        const response = await this.#client.listParts({
          bucket: this.#bucket,
          key,
          uploadId,
          maxParts: 1000,
          ...(marker > 0 ? { partNumberMarker: marker } : {}),
        });
        for (const part of response.data?.Parts ?? []) {
          parts.push({
            partNumber: part.PartNumber,
            etag: part.ETag,
            size: part.Size,
          });
        }
        if (!response.data?.IsTruncated || !response.data.NextPartNumberMarker) break;
        marker = response.data.NextPartNumberMarker;
      }
      return parts.sort((a, b) => a.partNumber - b.partNumber);
    } catch (error) {
      if (statusCodeOf(error) === 404) return [];
      throw new SystemError(502, 'STORAGE_TOS_LIST_PARTS_FAILED', 'Failed to list uploaded parts');
    }
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    try {
      await this.#client.completeMultipartUpload({
        bucket: this.#bucket,
        key,
        uploadId,
        parts: parts
          .slice()
          .sort((a, b) => a.partNumber - b.partNumber)
          .map(part => ({ partNumber: part.partNumber, eTag: part.etag })),
      });
    } catch (error) {
      const status = statusCodeOf(error);
      if (status && status >= 400 && status < 500) {
        throw new SystemError(409, 'STORAGE_TOS_MULTIPART_COMPLETE_REJECTED', 'Uploaded parts are incomplete or invalid');
      }
      throw new SystemError(502, 'STORAGE_TOS_MULTIPART_COMPLETE_FAILED', 'Failed to complete multipart upload');
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.#client.abortMultipartUpload({ bucket: this.#bucket, key, uploadId });
    } catch (error) {
      if (statusCodeOf(error) === 404) return;
      throw new SystemError(502, 'STORAGE_TOS_MULTIPART_ABORT_FAILED', 'Failed to abort multipart upload');
    }
  }

  async head(key: string): Promise<HeadObjectInfo | null> {
    try {
      const response = await this.#client.headObject({ bucket: this.#bucket, key });
      if (response.statusCode === 404) return null;
      if (response.statusCode !== 200) {
        throw new SystemError(502, 'STORAGE_TOS_HEAD_FAILED', 'Failed to inspect stored object');
      }
      const data = response.data as Record<string, string | undefined> | undefined;
      const size = Number(data?.['content-length']);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new SystemError(502, 'STORAGE_TOS_HEAD_INVALID', 'Stored object metadata is invalid');
      }
      const lastModified = data?.['last-modified'] ? Date.parse(data['last-modified']) : undefined;
      return {
        size,
        sha256: data?.['x-tos-meta-sha256']?.toLowerCase(),
        contentType: data?.['content-type'],
        lastModifiedMs: Number.isFinite(lastModified) ? lastModified : undefined,
      };
    } catch (error) {
      if (error instanceof SystemError) throw error;
      if (statusCodeOf(error) === 404) return null;
      throw new SystemError(502, 'STORAGE_TOS_HEAD_FAILED', 'Failed to inspect stored object');
    }
  }

  async copyInPlace(input: {
    key: string;
    contentType?: string;
    sha256?: string;
    retentionDays: number;
    expireAt: string;
  }): Promise<void> {
    const meta: Record<string, string> = {
      'aistudio-retention-days': String(input.retentionDays),
      'aistudio-expire-at': input.expireAt,
    };
    if (input.sha256) meta.sha256 = input.sha256.toLowerCase();
    try {
      await this.#client.copyObject({
        bucket: this.#bucket,
        key: input.key,
        srcBucket: this.#bucket,
        srcKey: input.key,
        metadataDirective: 'REPLACE',
        contentType: input.contentType || 'application/octet-stream',
        acl: this.publicRead ? ACLType.ACLPublicRead : undefined,
        meta,
      });
    } catch (error) {
      if (statusCodeOf(error) === 404) {
        throw new SystemError(404, 'STORAGE_OBJECT_NOT_FOUND', 'Stored object no longer exists');
      }
      throw new SystemError(502, 'STORAGE_TOS_RENEW_FAILED', 'Failed to renew stored object');
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.#client.deleteObject({ bucket: this.#bucket, key });
    } catch (error) {
      if (statusCodeOf(error) === 404) return;
      throw new SystemError(502, 'STORAGE_TOS_DELETE_FAILED', 'Failed to delete stored object');
    }
  }
}
