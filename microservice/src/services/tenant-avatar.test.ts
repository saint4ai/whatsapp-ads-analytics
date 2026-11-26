// validatePng (ТЗ §8): сервер принимает только готовые PNG нужного размера; текстовые и
// метаданные-чанки вырезаются, IDAT не трогается. Тестовые PNG собираются в коде:
// IHDR + IDAT + IEND с правильным CRC (PNG-файл не распаковывается — проверяется структура).

import { describe, it, expect, vi } from 'vitest';
import { deflateSync } from 'node:zlib';

// prisma не нужен для валидации: гасим загрузку config/prisma (иначе config делает process.exit)
vi.mock('../lib/prisma.ts', () => ({ prisma: {} }));

import { validatePng } from './tenant-avatar.ts';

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
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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
/** Валидный PNG size×size (RGB, один IDAT) с опциональными доп. чанками после IHDR. */
function makePng(size: number, extra: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type RGB
  const raw = Buffer.alloc(size * (size * 3 + 1), 0x55);
  return Buffer.concat([SIG, chunk('IHDR', ihdr), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('validatePng — сервер принимает только чистые PNG нужного размера', () => {
  it('SVG → отказ', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"></svg>');
    expect(validatePng(svg, 512)).toMatchObject({ ok: false, error: 'not_png' });
  });

  it('JPEG под видом PNG → отказ', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024, 0x11)]);
    expect(validatePng(jpeg, 512)).toMatchObject({ ok: false, error: 'not_png' });
  });

  it('мусор → отказ', () => {
    expect(validatePng(Buffer.from('hello world, not an image at all'), 512)).toMatchObject({ ok: false, error: 'not_png' });
    expect(validatePng(Buffer.alloc(0), 512)).toMatchObject({ ok: false, error: 'empty' });
  });

  it('PNG больше 2 МБ → отказ', () => {
    const big = Buffer.concat([makePng(512), Buffer.alloc(2 * 1024 * 1024, 0)]);
    expect(validatePng(big, 512)).toMatchObject({ ok: false, error: 'too_big' });
  });

  it('не тот размер (500×500 вместо 512) → отказ', () => {
    expect(validatePng(makePng(500), 512)).toMatchObject({ ok: false, error: 'wrong_size' });
    expect(validatePng(makePng(512), 256)).toMatchObject({ ok: false, error: 'wrong_size' });
  });

  it('битый CRC → отказ', () => {
    const png = makePng(512);
    png[png.length - 6] ^= 0xff; // CRC чанка IDAT
    expect(validatePng(png, 512)).toMatchObject({ ok: false, error: 'corrupt' });
  });

  it('правильный PNG: tEXt вырезан, IDAT и IHDR не тронуты, IEND в конце', () => {
    const text = chunk('tEXt', Buffer.from('Comment\x00hello'));
    const src = makePng(512, [text]);
    const r = validatePng(src, 512);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.includes(Buffer.from('tEXt'))).toBe(false);
    expect(r.data.includes(Buffer.from('hello'))).toBe(false);
    // IDAT-чанк скопирован байт в байт
    const idat = src.subarray(src.indexOf(Buffer.from('IDAT')) - 4, src.indexOf(Buffer.from('IEND')));
    expect(r.data.includes(idat)).toBe(true);
    // структура: сигнатура, IHDR первым, IEND последним
    expect(r.data.subarray(0, 8).equals(SIG)).toBe(true);
    expect(r.data.toString('latin1', 12, 16)).toBe('IHDR');
    expect(r.data.toString('latin1', r.data.length - 8, r.data.length - 4)).toBe('IEND');
  });
});
