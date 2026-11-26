// SSRF-guard: запрещает URL, ведущие на приватные/loopback/link-local адреса.
// Используется для user-заданных URL (исходящие вебхуки, Bitrix REST base) на write-time И на
// delivery-time (ловит строки, сохранённые до появления проверки).
// ⚠️ НЕ защищает от DNS-rebinding (TOCTOU): проверка резолвит хост ЗДЕСЬ, а fetch резолвит его
// ЗАНОВО — доверенный админ может вернуть публичный IP на проверку и приватный на доставку. Полная
// защита = коннект по уже проверенному IP (не реализовано; low severity — нужен доверенный админ).

import dns from 'node:dns/promises';
import net from 'node:net';

const PRIVATE_V4 = [
  /^0\./, /^10\./, /^127\./, /^169\.254\./, /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,               // 172.16/12
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // 100.64/10 (CGNAT)
];

function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) return PRIVATE_V4.some((re) => re.test(ip));
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::') return true;
    if (l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80')) return true; // ULA + link-local
    // IPv4-mapped (::ffff:a.b.c.d)
    const m = l.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m && PRIVATE_V4.some((re) => re.test(m[1]))) return true;
  }
  return false;
}

/**
 * Бросает, если URL небезопасен: неразрешённая схема, литеральный приватный IP,
 * внутреннее имя, или хост резолвится в приватный диапазон.
 * @param opts.httpsOnly — требовать https (для Bitrix/прод-приёмников).
 */
export async function assertPublicUrl(raw: string, opts: { httpsOnly?: boolean } = {}): Promise<void> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('невалидный URL'); }
  const scheme = u.protocol.replace(':', '');
  const allowed = opts.httpsOnly ? ['https'] : ['http', 'https'];
  if (!allowed.includes(scheme)) throw new Error(`схема "${scheme}" запрещена (нужен ${allowed.join('/')})`);

  const host = u.hostname.replace(/^\[|\]$/g, ''); // снять скобки IPv6
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error('приватный/loopback адрес запрещён');
    return;
  }
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(host)) throw new Error('внутренний хост запрещён');

  const addrs = await dns.lookup(host, { all: true }).catch(() => [] as { address: string }[]);
  if (!addrs.length) throw new Error('хост не резолвится');
  for (const a of addrs) if (isBlockedIp(a.address)) throw new Error('хост резолвится в приватный адрес');
}
