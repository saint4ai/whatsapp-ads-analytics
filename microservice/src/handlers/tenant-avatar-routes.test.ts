// Роуты аватара (ТЗ §8): клиентские POST/DELETE + публичная отдача /media; админские POST/DELETE.
// Prisma мокается на in-memory map; авторизации (tenant-context/admin) мокаются.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// in-memory хранилище аватаров и «версии» тенанта
const avatars = new Map<string, { png256: Uint8Array; png512: Uint8Array }>();
const versions: Record<string, Date | null> = { t1: null };

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    $transaction: async (ops: any[]) => { for (const op of ops) await op; },
    tenantAvatar: {
      upsert: async ({ where, create, update }: any) => {
        avatars.set(where.tenantId, { png256: update?.png256 ?? create.png256, png512: update?.png512 ?? create.png512 });
        return create;
      },
      deleteMany: async ({ where }: any) => { avatars.delete(where.tenantId); return { count: 1 }; },
      findUnique: async ({ where, select }: any) => {
        const a = avatars.get(where.tenantId);
        return a ? { png256: select.png256 ? a.png256 : undefined, png512: select.png512 ? a.png512 : undefined } : null;
      },
    },
    tenant: {
      update: async ({ where, data }: any) => { versions[where.id] = data.avatarUpdatedAt; return {}; },
      findFirst: async ({ where }: any) => (where.deletedAt === null && where.id === 't1' ? { id: 't1' } : null),
    },
  },
}));

vi.mock('../lib/tenant-context.ts', () => ({
  requireTenantApiKey: async (req: any, reply: any) => {
    if (req.headers['x-api-key'] !== 'key-t1') { reply.code(401).send({ error: 'unauthorized' }); return null; }
    return { tenantId: 't1', tenant: { slug: 't1', name: 'T1', shortName: null, crmType: 'altegio', avatarUpdatedAt: versions.t1 } };
  },
}));

vi.mock('./admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantProxy } = await import('./tenant-proxy.ts');
  const { registerTenantAdmin } = await import('./tenant-admin.ts');
  app = Fastify();
  await app.register(registerTenantProxy);
  await app.register(registerTenantAdmin);
  await app.ready();
});

// Сборка валидного PNG size×size (IHDR+IDAT+IEND с CRC), как в tenant-avatar.test.ts
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, crc]);
}
function makePng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const { deflateSync } = require('node:zlib') as typeof import('node:zlib');
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(size * (size * 3 + 1), 7))), chunk('IEND', Buffer.alloc(0))]);
}
const b64 = (b: Buffer) => b.toString('base64');

describe('роуты аватара компании', () => {
  it('POST без авторизации → 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tenant/avatar', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('POST клиента: SVG и JPEG под видом PNG → 400 not_png', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(600, 1)]);
    for (const bad of [svg, jpeg]) {
      const res = await app.inject({
        method: 'POST', url: '/api/tenant/avatar',
        headers: { 'x-api-key': 'key-t1' },
        payload: { png512: b64(bad), png256: b64(bad) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('not_png');
    }
  });

  it('POST валидного PNG → 200; GET /media отдаёт байты и заголовки', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/tenant/avatar',
      headers: { 'x-api-key': 'key-t1' },
      payload: { png512: b64(makePng(512)), png256: b64(makePng(256)) },
    });
    expect(res.statusCode).toBe(200);
    const get = await app.inject({ method: 'GET', url: '/media/tenants/t1/avatar-256.png' });
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/png');
    expect(get.headers['cache-control']).toContain('immutable');
    expect(get.headers['x-content-type-options']).toBe('nosniff');
    expect(get.body.length).toBeGreaterThan(100); // PNG-байты на месте (равенство байт — тестом сервиса)
    expect((await app.inject({ method: 'GET', url: '/media/tenants/t1/avatar-512.png' })).statusCode).toBe(200);
  });

  it('нет аватара → GET 404', async () => {
    expect((await app.inject({ method: 'GET', url: '/media/tenants/other/avatar-256.png' })).statusCode).toBe(404);
  });

  it('DELETE → GET 404 и avatarUrl null', async () => {
    const del = await app.inject({ method: 'DELETE', url: '/api/tenant/avatar', headers: { 'x-api-key': 'key-t1' } });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/media/tenants/t1/avatar-256.png' })).statusCode).toBe(404);
    const { avatarUrlOf } = await import('../services/tenant-avatar.ts');
    expect(avatarUrlOf('t1', versions.t1)).toBe(null);   // /api/tenant/me отдаст avatarUrl: null
  });

  it('админ: POST и DELETE на своего; чужой id → 404', async () => {
    const post = await app.inject({
      method: 'POST', url: '/admin/tenants/t1/avatar', headers: { 'x-admin': '1' },
      payload: { png512: b64(makePng(512)), png256: b64(makePng(256)) },
    });
    expect(post.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/media/tenants/t1/avatar-512.png' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/admin/tenants/ghost/avatar', headers: { 'x-admin': '1' }, payload: { png512: b64(makePng(512)), png256: b64(makePng(256)) } })).statusCode).toBe(404);
    const del = await app.inject({ method: 'DELETE', url: '/admin/tenants/t1/avatar', headers: { 'x-admin': '1' } });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/media/tenants/t1/avatar-256.png' })).statusCode).toBe(404);
  });

  it('админ без авторизации → 401-эквивалент (requireAuth рисует 401 сам)', async () => {
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/avatar', payload: {} });
    expect([401, 403]).toContain(res.statusCode);
  });
});
