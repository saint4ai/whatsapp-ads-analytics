// Кэш-политика статики и версионирование service worker (ревью DevOps В4).
// Было: sw.js без Cache-Control (браузер держит старый воркер до 24ч), имя кэша dash-shell-v1 —
// константа, офлайн-оболочка не обновлялась никогда. Стало: BUILD_SHA подставляется при отдаче.

import { describe, it, expect } from 'vitest';
import { renderSwSource, staticCacheHeader, SW_CACHE_PLACEHOLDER } from './lib/static-cache.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SW_SRC = readFileSync(resolve(here, '../public/sw.js'), 'utf8');

describe('renderSwSource', () => {
  it('публичный sw.js содержит плейсхолдер — иначе подстановка мёртвый код', () => {
    expect(SW_SRC).toContain(`dash-shell-${SW_CACHE_PLACEHOLDER}`);
  });

  it('подставляет BUILD_SHA в имя кэша', () => {
    const out = renderSwSource(SW_SRC, '75e11c5');
    expect(out).toContain("var CACHE = 'dash-shell-75e11c5'");
    expect(out).not.toContain(SW_CACHE_PLACEHOLDER);
  });

  it('другой BUILD_SHA → другое имя кэша → активация нового воркера чистит старый кэш', () => {
    expect(renderSwSource(SW_SRC, 'aaa1111')).not.toBe(renderSwSource(SW_SRC, 'bbb2222'));
  });

  it('SHA чистится до безопасных символов, пустой → dev', () => {
    expect(renderSwSource(SW_SRC, '../../evil; drop')).toContain("var CACHE = 'dash-shell-....evildrop'");
    expect(renderSwSource(SW_SRC, '')).toContain("var CACHE = 'dash-shell-dev'");
  });
});

describe('staticCacheHeader', () => {
  it('/sw.js — no-cache: деплой воркера доезжает сразу', () => {
    expect(staticCacheHeader('/app/public/sw.js')).toBe('no-cache');
  });

  it('/brand/* — неделя кэша (иконки PWA)', () => {
    expect(staticCacheHeader('/app/public/brand/app/client/icon-192.png')).toBe('public, max-age=604800');
    expect(staticCacheHeader(`/app/public${'/'}brand${'/'}favicon-32.png`)).toBe('public, max-age=604800');
  });

  it('остальная статика — без заголовка (как раньше)', () => {
    expect(staticCacheHeader('/app/public/dashboard.html')).toBeUndefined();
    expect(staticCacheHeader('/app/public/tenants.html')).toBeUndefined();
  });
});
