import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { SystemError } from '../system/types.js';
import {
  completeUploadSchema,
  createUploadSchema,
  lookupObjectSchema,
  ownerCheckSchema,
  renewObjectSchema,
  signPartsSchema,
  storageOwnerKeySchema,
  storageRegionSchema,
  storageRequestKeySchema,
  StudioStorageService,
} from './service.js';

const uploadIdPattern = /\/v1\/storage\/uploads\/st_[0-9a-f]{32}/.source;
const lookupByKeyPattern = /^\/v1\/storage\/uploads\/by-request-key\/[A-Za-z0-9_.:-]{1,200}$/;

export function isStorageGatewayRoute(method: string, path: string): boolean {
  if (method === 'POST') {
    return (
      path === '/v1/storage/uploads' ||
      path === '/v1/storage/objects/lookup' ||
      path === '/v1/storage/objects/inspect' ||
      path === '/v1/storage/objects/renew' ||
      new RegExp(`^${uploadIdPattern}/(parts|complete|abort)$`).test(path)
    );
  }
  if (method === 'GET') {
    return (
      path === '/v1/storage/regions' ||
      new RegExp(`^${uploadIdPattern}$`).test(path) ||
      lookupByKeyPattern.test(path)
    );
  }
  return false;
}

async function replyAsync(
  reply: FastifyReply,
  run: () => Promise<{ statusCode: number; body: unknown }>,
) {
  try {
    const result = await run();
    return reply.code(result.statusCode).send(result.body);
  } catch (error) {
    if (error instanceof SystemError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.statusCode === 404 || error.statusCode === 400 ? { providerTerminal: true } : {}),
        },
      });
    }
    throw error;
  }
}

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new SystemError(
      400,
      'STORAGE_REQUEST_INVALID',
      parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', '),
    );
  }
  return parsed.data;
}

const inspectObjectSchema = z
  .object({
    ownerKey: storageOwnerKeySchema,
    region: storageRegionSchema.optional(),
    objectKey: z.string().trim().min(1).max(1024),
  })
  .strict();

export function registerStorageRoutes(app: FastifyInstance, service: StudioStorageService): void {
  app.get('/v1/storage/regions', (_request, reply) =>
    replyAsync(reply, async () => ({ statusCode: 200, body: service.availableRegions() })),
  );

  app.post('/v1/storage/objects/lookup', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(lookupObjectSchema, request.body);
      const found = await service.lookupReusable(input);
      return { statusCode: 200, body: { found: !!found, upload: found } };
    }),
  );

  app.post('/v1/storage/objects/inspect', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(inspectObjectSchema, request.body);
      const object = await service.inspectObjectForRenew(input.ownerKey, input.objectKey, input.region);
      return { statusCode: 200, body: object };
    }),
  );

  app.post('/v1/storage/uploads', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(createUploadSchema, request.body);
      const result = await service.createUpload(input);
      return { statusCode: result.created ? 201 : 200, body: result.upload };
    }),
  );

  app.get<{ Params: { key: string } }>('/v1/storage/uploads/by-request-key/:key', (request, reply) =>
    replyAsync(reply, async () => {
      const key = parseOrThrow(storageRequestKeySchema, request.params.key);
      return { statusCode: 200, body: await service.getByRequestKey(key) };
    }),
  );

  app.get<{ Params: { id: string }; Querystring: { ownerKey?: string } }>(
    '/v1/storage/uploads/:id',
    (request, reply) =>
      replyAsync(reply, async () => {
        const ownerKey = request.query.ownerKey
          ? parseOrThrow(storageOwnerKeySchema, request.query.ownerKey)
          : undefined;
        return { statusCode: 200, body: await service.getUpload(request.params.id, ownerKey) };
      }),
  );

  app.post<{ Params: { id: string } }>('/v1/storage/uploads/:id/parts', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(signPartsSchema, request.body);
      return { statusCode: 200, body: await service.signParts(request.params.id, input) };
    }),
  );

  app.post<{ Params: { id: string } }>('/v1/storage/uploads/:id/complete', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(completeUploadSchema, request.body);
      return { statusCode: 200, body: await service.completeUpload(request.params.id, input) };
    }),
  );

  app.post<{ Params: { id: string } }>('/v1/storage/uploads/:id/abort', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(ownerCheckSchema, request.body);
      return { statusCode: 200, body: await service.abortUpload(request.params.id, input) };
    }),
  );

  app.post('/v1/storage/objects/renew', (request, reply) =>
    replyAsync(reply, async () => {
      const input = parseOrThrow(renewObjectSchema, request.body);
      return { statusCode: 200, body: await service.renewObject(input) };
    }),
  );
}
