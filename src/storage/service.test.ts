import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { assertVideoGatewayRequest } from '../system-channels/video-gateway.js';
import { registerStorageRoutes } from './routes.js';
import { StudioStorageService } from './service.js';
import {
  signTosV4PutUrl,
  type HeadObjectInfo,
  type ManagedTosStorage,
  type MultipartPartInfo,
  type PresignedUploadTarget,
} from './tos-storage.js';

class MemoryTosStorage implements ManagedTosStorage {
  readonly publicRead = true;
  readonly objects = new Map<string, HeadObjectInfo>();
  readonly multiparts = new Map<string, { key: string; parts: MultipartPartInfo[] }>();
  copyCount = 0;
  abortCount = 0;
  deleteCount = 0;

  publicUrl(key: string): string {
    return `https://bucket.tos-cn-beijing.volces.com/${key}`;
  }

  presignPut(input: {
    key: string;
    size: number;
    contentType: string;
    contentMd5?: string;
    sha256: string;
    retentionDays: number;
    expireAt: string;
  }): PresignedUploadTarget {
    const headers: Record<string, string> = {
      'Content-Length': String(input.size),
      'Content-Type': input.contentType,
      'x-tos-meta-sha256': input.sha256,
      'x-tos-meta-aistudio-retention-days': String(input.retentionDays),
      'x-tos-meta-aistudio-expire-at': input.expireAt,
      'x-tos-acl': 'public-read',
    };
    if (input.contentMd5) headers['Content-MD5'] = input.contentMd5;
    return {
      url: `${this.publicUrl(input.key)}?X-Tos-Signature=mock`,
      headers,
      expiresAt: '2026-12-01T01:15:00.000Z',
    };
  }

  async createMultipartUpload(input: { key: string }): Promise<{ uploadId: string }> {
    const uploadId = `mp_${this.multiparts.size + 1}`;
    this.multiparts.set(uploadId, { key: input.key, parts: [] });
    return { uploadId };
  }

  presignUploadPart(input: {
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    contentMd5?: string;
  }): PresignedUploadTarget {
    const headers: Record<string, string> = { 'Content-Length': String(input.contentLength) };
    if (input.contentMd5) headers['Content-MD5'] = input.contentMd5;
    return {
      url: `${this.publicUrl(input.key)}?partNumber=${input.partNumber}&uploadId=${input.uploadId}&X-Tos-Signature=mock`,
      headers,
      expiresAt: '2026-12-01T01:15:00.000Z',
    };
  }

  async listParts(_key: string, uploadId: string): Promise<MultipartPartInfo[]> {
    return [...(this.multiparts.get(uploadId)?.parts ?? [])];
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    const entry = this.multiparts.get(uploadId);
    if (!entry || entry.key !== key) throw new Error('missing multipart');
    const total = parts.reduce((sum, part) => {
      const stored = entry.parts.find(item => item.partNumber === part.partNumber);
      return sum + (stored?.size ?? 0);
    }, 0);
    this.objects.set(key, { size: total, lastModifiedMs: Date.now() });
    this.multiparts.delete(uploadId);
  }

  async abortMultipartUpload(_key: string, uploadId: string): Promise<void> {
    this.abortCount += 1;
    this.multiparts.delete(uploadId);
  }

  async head(key: string): Promise<HeadObjectInfo | null> {
    return this.objects.get(key) ?? null;
  }

  async copyInPlace(input: { key: string }): Promise<void> {
    if (!this.objects.has(input.key)) throw new Error('missing');
    this.copyCount += 1;
  }

  async delete(key: string): Promise<void> {
    this.deleteCount += 1;
    this.objects.delete(key);
  }
}

describe('StudioStorageService', () => {
  const apiKey = '0123456789abcdef0123456789abcdef';
  const sha = 'a'.repeat(64);
  const md5 = Buffer.alloc(16, 1).toString('base64');

  it('signs TOS V4 presigned PUT URLs with locked content-length and part query params', () => {
    const signed = signTosV4PutUrl({
      origin: 'https://demo.tos-cn-beijing.volces.com',
      key: 'studio-storage/ttl-7d/reference/abc/file.png',
      query: { partNumber: '2', uploadId: 'up_123' },
      headers: { 'Content-Length': '1024', 'Content-MD5': md5 },
      region: 'cn-beijing',
      accessKeyId: 'AKTEST',
      accessKeySecret: 'SKTEST',
      expiresSeconds: 900,
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(signed.url).toContain('X-Tos-Algorithm=TOS4-HMAC-SHA256');
    expect(signed.url).toContain('partNumber=2');
    expect(signed.url).toContain('uploadId=up_123');
    expect(signed.url).toContain('X-Tos-SignedHeaders=content-length%3Bcontent-md5%3Bhost');
    expect(signed.url).toContain('X-Tos-Signature=');
    expect(signed.expiresAt).toBe('2026-12-01T00:15:00.000Z');
  });

  it('handles single upload, dedupe reuse, size mismatch terminal failure, multipart and renew over HTTP', async () => {
    const db = new Database(':memory:');
    const fake = new MemoryTosStorage();
    let now = Date.parse('2026-12-01T00:00:00.000Z');
    const service = new StudioStorageService(db, { storage: fake, keyPrefix: 'studio-storage', clock: () => now });
    const app = Fastify();
    app.addHook('onRequest', async (request, reply) => {
      try {
        assertVideoGatewayRequest(request, true, apiKey, false, true);
      } catch (error: any) {
        return reply.code(error.statusCode ?? 401).send({ error: { code: error.code, message: error.message } });
      }
    });
    registerStorageRoutes(app, service);

    // 1. Create single upload (default 7d)
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: {
        requestKey: 'req-1',
        ownerKey: 'user:801',
        purpose: 'reference',
        sha256: sha,
        size: 2048,
        contentMd5: md5,
        mime: 'image/png',
        filename: 'hero.png',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.retentionDays).toBe(7);
    expect(created.objectKey).toContain('studio-storage/ttl-7d/reference/');
    expect(created.uploadTarget.headers['Content-Length']).toBe('2048');
    expect(created.uploadTarget.headers['Content-MD5']).toBe(md5);

    // Simulate client PUT directly to TOS and complete
    fake.objects.set(created.objectKey, { size: 2048, sha256: sha });
    const completeRes = await app.inject({
      method: 'POST',
      url: `/v1/storage/uploads/${created.id}/complete`,
      headers: { 'x-api-key': apiKey },
      payload: { ownerKey: 'user:801' },
    });
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json().status).toBe('active');

    // 2. Reuse active object for same owner/purpose/retention/sha/size
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: {
        requestKey: 'req-2',
        ownerKey: 'user:801',
        purpose: 'reference',
        retentionDays: 7,
        sha256: sha,
        size: 2048,
        mime: 'image/png',
        filename: 'hero.png',
      },
    });
    expect(reuseRes.statusCode).toBe(200);
    expect(reuseRes.json().reused).toBe(true);
    expect(reuseRes.json().objectKey).toBe(created.objectKey);

    // 3. Renew in-place extends expireAt and keeps URL
    now += 4 * 86_400_000;
    const renewRes = await app.inject({
      method: 'POST',
      url: '/v1/storage/objects/renew',
      headers: { 'x-api-key': apiKey },
      payload: {
        requestKey: 'renew-1',
        ownerKey: 'user:801',
        objectKey: created.objectKey,
        retentionDays: 7,
      },
    });
    expect(renewRes.statusCode).toBe(200);
    expect(renewRes.json().url).toBe(created.url);
    expect(fake.copyCount).toBe(1);

    // 4. Size mismatch marks terminal failed & deletes mismatched object
    const mismatchCreate = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: {
        requestKey: 'req-mismatch',
        ownerKey: 'user:801',
        purpose: 'reference',
        retentionDays: 15,
        sha256: 'b'.repeat(64),
        size: 1024,
        mime: 'image/png',
        filename: 'bad.png',
      },
    });
    const bad = mismatchCreate.json();
    fake.objects.set(bad.objectKey, { size: 4096 });
    const badComplete = await app.inject({
      method: 'POST',
      url: `/v1/storage/uploads/${bad.id}/complete`,
      headers: { 'x-api-key': apiKey },
      payload: { ownerKey: 'user:801' },
    });
    expect(badComplete.statusCode).toBe(200);
    expect(badComplete.json().status).toBe('failed');
    expect(badComplete.json().providerTerminal).toBe(true);
    expect(fake.deleteCount).toBe(1);

    // 5. Multipart share upload (30d) + abort
    const mpCreate = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: {
        requestKey: 'req-mp',
        ownerKey: 'user:801',
        purpose: 'share',
        retentionDays: 30,
        sha256: 'c'.repeat(64),
        size: 20 * 1024 * 1024,
        mime: 'video/mp4',
        filename: 'clip.mp4',
      },
    });
    expect(mpCreate.statusCode).toBe(201);
    const mp = mpCreate.json();
    expect(mp.mode).toBe('multipart');
    expect(mp.totalParts).toBe(3);
    expect(mp.objectKey).toContain('studio-storage/ttl-30d/share/');

    const partsRes = await app.inject({
      method: 'POST',
      url: `/v1/storage/uploads/${mp.id}/parts`,
      headers: { 'x-api-key': apiKey },
      payload: { ownerKey: 'user:801', parts: [{ partNumber: 1 }, { partNumber: 3 }] },
    });
    expect(partsRes.statusCode).toBe(200);
    expect(partsRes.json().parts[0].expectedLength).toBe(8 * 1024 * 1024);
    expect(partsRes.json().parts[1].expectedLength).toBe(4 * 1024 * 1024);

    const abortRes = await app.inject({
      method: 'POST',
      url: `/v1/storage/uploads/${mp.id}/abort`,
      headers: { 'x-api-key': apiKey },
      payload: { ownerKey: 'user:801' },
    });
    expect(abortRes.statusCode).toBe(200);
    expect(abortRes.json().status).toBe('failed');
    expect(abortRes.json().providerTerminal).toBe(true);
    expect(fake.abortCount).toBe(1);

    await app.close();
    db.close();
  });

  it('routes cn and ap regions to separate buckets and isolates dedupe by region', async () => {
    const db = new Database(':memory:');
    const cnStorage = new MemoryTosStorage();
    const apStorage = new MemoryTosStorage();
    apStorage.publicUrl = (key: string) => `https://ap-bucket.tos-ap-southeast-1.volces.com/${key}`;
    const service = new StudioStorageService(db, {
      regions: {
        cn: { storage: cnStorage, keyPrefix: 'studio-storage' },
        ap: { storage: apStorage, keyPrefix: 'studio-storage' },
      },
      clock: () => Date.parse('2026-12-01T00:00:00.000Z'),
    });
    const app = Fastify();
    app.addHook('onRequest', async (request, reply) => {
      try {
        assertVideoGatewayRequest(request, true, apiKey, false, true);
      } catch (error: any) {
        return reply.code(error.statusCode ?? 401).send({ error: { code: error.code, message: error.message } });
      }
    });
    registerStorageRoutes(app, service);

    const regionsRes = await app.inject({
      method: 'GET',
      url: '/v1/storage/regions',
      headers: { 'x-api-key': apiKey },
    });
    expect(regionsRes.statusCode).toBe(200);
    expect(regionsRes.json()).toEqual({ regions: ['cn', 'ap'], defaultRegion: 'cn' });

    const cnCreate = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: { requestKey: 'r-cn', ownerKey: 'u:1', region: 'cn', purpose: 'reference', retentionDays: 7, sha256: sha, size: 1024, mime: 'image/png', filename: 'x.png' },
    });
    expect(cnCreate.statusCode).toBe(201);
    const cnObj = cnCreate.json();
    expect(cnObj.region).toBe('cn');
    expect(cnObj.url).toContain('bucket.tos-cn-beijing.volces.com');
    cnStorage.objects.set(cnObj.objectKey, { size: 1024, sha256: sha });
    await app.inject({ method: 'POST', url: `/v1/storage/uploads/${cnObj.id}/complete`, headers: { 'x-api-key': apiKey }, payload: { ownerKey: 'u:1' } });

    // Same file uploaded to 'ap' must NOT reuse 'cn' object; it must upload to apStorage.
    const apCreate = await app.inject({
      method: 'POST',
      url: '/v1/storage/uploads',
      headers: { 'x-api-key': apiKey },
      payload: { requestKey: 'r-ap', ownerKey: 'u:1', region: 'ap', purpose: 'reference', retentionDays: 7, sha256: sha, size: 1024, mime: 'image/png', filename: 'x.png' },
    });
    expect(apCreate.statusCode).toBe(201);
    const apObj = apCreate.json();
    expect(apObj.region).toBe('ap');
    expect(apObj.reused).toBe(false);
    expect(apObj.url).toContain('ap-bucket.tos-ap-southeast-1.volces.com');
    apStorage.objects.set(apObj.objectKey, { size: 1024, sha256: sha });
    const apComplete = await app.inject({ method: 'POST', url: `/v1/storage/uploads/${apObj.id}/complete`, headers: { 'x-api-key': apiKey }, payload: { ownerKey: 'u:1' } });
    expect(apComplete.json().status).toBe('active');

    // Renewing ap object hits apStorage.copyInPlace, not cnStorage.
    const apRenew = await app.inject({
      method: 'POST',
      url: '/v1/storage/objects/renew',
      headers: { 'x-api-key': apiKey },
      payload: { requestKey: 'renew-ap', ownerKey: 'u:1', region: 'ap', objectKey: apObj.objectKey, retentionDays: 7 },
    });
    expect(apRenew.statusCode).toBe(200);
    expect(apRenew.json().region).toBe('ap');
    expect(apStorage.copyCount).toBe(1);
    expect(cnStorage.copyCount).toBe(0);

    await app.close();
    db.close();
  });
});
