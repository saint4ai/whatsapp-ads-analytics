// Аватар компании (ТЗ §8, хранение в Postgres — решение главного агента): валидация PNG
// на месте (сигнатура, размер, IHDR, CRC, вырезание посторонних чанков) и доступ к строке аватара.
// Перекодирование делает браузер (canvas → PNG 512/256, EXIF/GPS теряются при перекодировании),
// поэтому сервер принимает только готовые PNG и сам их проверяет.

import { prisma } from '../lib/prisma.ts';

const MAX_BYTES = 2 * 1024 * 1024; // 2 МБ
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Оставляем только структурные чанки: текстовые (tEXt/zTXt/iTXt), eXIf, tIME и прочие — вон.
const KEEP_TYPES = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export type AvatarResult = { ok: true; data: Buffer } | { ok: false; error: string };

/**
 * Проверяет PNG под размер size×size и возвращает очищенный буфер: только сигнатура +
 * IHDR/PLTE/tRNS/IDAT/IEND с корректными длинами и CRC. Любое отклонение — ошибка с причиной.
 */
export function validatePng(buf: Buffer | null | undefined, size: number): AvatarResult {
  if (!buf || buf.length === 0) return { ok: false, error: 'empty' };
  if (buf.length > MAX_BYTES) return { ok: false, error: 'too_big' };
  if (buf.length < 8 + 25 || !buf.subarray(0, 8).equals(PNG_SIG)) return { ok: false, error: 'not_png' };
  let off = 8;
  const chunks: Buffer[] = [];
  let sawIhdr = false, sawIend = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const dataEnd = off + 8 + len;
    if (len > MAX_BYTES || dataEnd + 4 > buf.length) return { ok: false, error: 'corrupt' };
    if (crc32(buf.subarray(off + 4, dataEnd)) !== buf.readUInt32BE(dataEnd)) return { ok: false, error: 'corrupt' };
    if (type === 'IHDR') {
      if (sawIhdr) return { ok: false, error: 'corrupt' };
      sawIhdr = true;
      const w = buf.readUInt32BE(off + 8), h = buf.readUInt32BE(off + 12);
      if (w !== size || h !== size) return { ok: false, error: 'wrong_size' };
    }
    if (KEEP_TYPES.has(type)) chunks.push(buf.subarray(off, dataEnd + 4));
    if (type === 'IEND') { sawIend = true; break; }
    off = dataEnd + 4;
  }
  if (!sawIhdr || !sawIend || !chunks.length) return { ok: false, error: 'corrupt' };
  if (chunks[0].toString('latin1', 4, 8) !== 'IHDR' || chunks[chunks.length - 1].toString('latin1', 4, 8) !== 'IEND') {
    return { ok: false, error: 'corrupt' };
  }
  return { ok: true, data: Buffer.concat([PNG_SIG, ...chunks]) };
}

/** Сохраняет аватар и ставит Tenant.avatarUpdatedAt = now() — версия для ?v= в URL. */
export async function saveAvatar(tenantId: string, png512: Buffer, png256: Buffer): Promise<void> {
  const b512 = new Uint8Array(png512);   // Prisma Bytes ждёт Uint8Array на обычном ArrayBuffer
  const b256 = new Uint8Array(png256);
  await prisma.$transaction([
    prisma.tenantAvatar.upsert({
      where: { tenantId },
      create: { tenantId, png512: b512, png256: b256 },
      update: { png512: b512, png256: b256, updatedAt: new Date() },
    }),
    prisma.tenant.update({ where: { id: tenantId }, data: { avatarUpdatedAt: new Date() } }),
  ]);
}

/** Удаляет аватар и сбрасывает версию. */
export async function deleteAvatar(tenantId: string): Promise<void> {
  await prisma.$transaction([
    prisma.tenantAvatar.deleteMany({ where: { tenantId } }),
    prisma.tenant.update({ where: { id: tenantId }, data: { avatarUpdatedAt: null } }),
  ]);
}

/** Байты аватара нужного размера или null. */
export async function getAvatar(tenantId: string, size: 256 | 512): Promise<Buffer | null> {
  const row = await prisma.tenantAvatar.findUnique({ where: { tenantId }, select: { png256: true, png512: true } });
  if (!row) return null;
  return Buffer.from(size === 256 ? row.png256 : row.png512);
}

/** Публичный URL аватара с версией или null. */
export function avatarUrlOf(tenantId: string, avatarUpdatedAt: Date | null): string | null {
  if (!avatarUpdatedAt) return null;
  return `/media/tenants/${tenantId}/avatar-256.png?v=${avatarUpdatedAt.getTime()}`;
}

/** Тело {png512, png256} base64 → проверенные буферы (общее для клиентского и админского роутов). */
export function decodeAvatarPair(body: unknown): { png512: Buffer; png256: Buffer } | { error: string; reason: string } {
  const b = (body ?? {}) as { png512?: unknown; png256?: unknown };
  if (typeof b.png512 !== 'string' || typeof b.png256 !== 'string') return { error: 'bad body', reason: 'bad body' };
  const v512 = validatePng(Buffer.from(b.png512, 'base64'), 512);
  if (!v512.ok) return { error: v512.error, reason: v512.error };
  const v256 = validatePng(Buffer.from(b.png256, 'base64'), 256);
  if (!v256.ok) return { error: v256.error, reason: v256.error };
  return { png512: v512.data, png256: v256.data };
}
