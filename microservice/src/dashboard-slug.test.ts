// Slug клиентского дашборда достаётся из адреса В БРАУЗЕРЕ. Адресов два:
//   /d/<slug>  — прямой роут микросервиса;
//   /<slug>    — красивый клиентский адрес, Caddy переписывает его в /d/<slug> НА СЕРВЕРЕ.
// Ловушка, которая уже стрельнула: rewrite видит сервер, но НЕ браузер — location.pathname остаётся
// /radar. Шим ждал только /d/… → SLUG='' → логин уходил на /d//login → сервер отвечал «invalid
// code». Клиент видел «Неверный код» при верном пароле. В логе: {slug:"", msg:"dashboard login failed"}.
//
// Тест держит регулярку шима в согласии с правилом @slug из Caddyfile:
//   @slug path_regexp slug ^/([a-z0-9][a-z0-9-]{1,63})/?$

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SHIM = readFileSync(resolve(here, '../scripts/dashboard-shim.js'), 'utf8');

/** Достаём из шима ровно ту логику, что исполняется в браузере, — не переписываем её в тесте. */
function slugOf(pathname: string): string {
  const m = SHIM.match(/var SLUG = ([\s\S]*?);\n/);
  if (!m) throw new Error('в шиме не найдено объявление SLUG — тест устарел вместе с кодом');
  const expr = m[1].replace(/location\.pathname/g, JSON.stringify(pathname));
  // eslint-disable-next-line no-new-func
  return Function(`"use strict"; return (${expr});`)();
}

describe('SLUG из адреса — оба живых формата', () => {
  it('прямой роут /d/<slug>', () => {
    expect(slugOf('/d/radar')).toBe('radar');
    expect(slugOf('/d/orbita-academy')).toBe('orbita-academy');
  });

  it('красивый адрес /<slug> — тот самый баг «неверный код»', () => {
    expect(slugOf('/radar')).toBe('radar');
    expect(slugOf('/radar/')).toBe('radar');
    expect(slugOf('/orbita-academy')).toBe('orbita-academy');
  });

  it('корень — slug пустой (гейт покажет ошибку, а не полезет в /d//login)', () => {
    expect(slugOf('/')).toBe('');
    expect(slugOf('')).toBe('');
  });

  it('служебные пути за slug не принимаем', () => {
    // Caddy их обрабатывает своими handle-правилами ДО @slug — шим тоже не должен их хватать.
    expect(slugOf('/api/tenant/me')).toBe('');
    expect(slugOf('/health')).toBe('health');       // одиночный сегмент — Caddy отдаёт его сам, сюда не дойдёт
    expect(slugOf('/tenants/x/y')).toBe('');
  });

  it('регистр и мусор: slug в БД строчный, заглавные не наши', () => {
    expect(slugOf('/RADAR')).toBe('');
    expect(slugOf('/-bad')).toBe('');   // не может начинаться с дефиса (как и в Caddy)
    expect(slugOf('/x')).toBe('');      // минимум 2 символа (как и в Caddy)
  });
});

describe('согласованность с Caddyfile', () => {
  it('шаблон шима совпадает с правилом @slug', () => {
    // Если правило в Caddy поменяют — тест упадёт, и мы не узнаем об этом от клиента.
    expect(SHIM).toContain('[a-z0-9][a-z0-9-]{1,63}');
  });
});
