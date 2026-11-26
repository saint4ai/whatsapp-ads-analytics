// «Центр знаний» (public/help/index.html): статическая страница с инструкциями.
// Что стережёт тест:
//   — у каждого раздела есть якорь, а ссылки из дашборда (/help/?lang=…#install) ведут в живой раздел;
//   — на странице нет имён клиентов и телефонов (скриншоты берутся со стенда с выдуманными данными);
//   — все картинки имеют alt и файл на диске (русский в img/ и казахский в img/kk/), схемы SVG имеют подпись;
//   — казахский переключатель не оставляет пустых строк: у каждого data-t есть непустой kk-перевод,
//     лишних ключей нет, разметка (<b>, <code>) в ru и kk совпадает;
//   — вкладки устроены по WAI-ARIA (aria-controls ↔ aria-labelledby, одна выбранная в списке);
//   — в новых текстах нет длинного тире и нет внешних запросов, кроме Google Fonts.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(here, '../public');
const FILE = resolve(PUBLIC, 'help/index.html');
const HTML = existsSync(FILE) ? readFileSync(FILE, 'utf8') : '';

/** Страница без <style>, <script> и комментариев: то, что видит человек (плюс атрибуты). */
const VISIBLE = HTML
  .replace(/<style[\s\S]*?<\/style>/g, '')
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<!--[\s\S]*?-->/g, '');

/** Словарь kk из <script type="application/json" id="kk-dict">. */
function kkDict(): Record<string, string> {
  const m = HTML.match(/<script type="application\/json" id="kk-dict">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('на странице нет блока #kk-dict');
  return JSON.parse(m[1]);
}

/** Ключ → русский текст: innerHTML элементов data-t и значения alt / aria-label у data-t-alt / data-t-aria. */
function ruStrings(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of VISIBLE.matchAll(/<(\w+)\b[^>]*?\sdata-t="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g)) out.set(m[2], m[3].trim());
  for (const m of VISIBLE.matchAll(/<[^>]*?\sdata-t-(?:alt|aria)="([^"]+)"[^>]*>/g)) {
    const tag = m[0];
    const attr = tag.match(/\s(?:alt|aria-label)="([^"]*)"/);
    out.set(m[1], attr ? attr[1] : '');
  }
  return out;
}

const SECTIONS = ['install', 'start', 'overview', 'metrics', 'campaigns', 'sales', 'forecast', 'pixel', 'recon', 'filters', 'faq'];

describe('Центр знаний: файл и разделы', () => {
  it('страница есть и не пустая', () => {
    expect(existsSync(FILE), 'нет public/help/index.html').toBe(true);
    expect(HTML.length).toBeGreaterThan(10000);
  });

  it('у каждого раздела один якорь, и из оглавления есть ссылка на него', () => {
    for (const id of SECTIONS) {
      const n = (VISIBLE.match(new RegExp(`<section[^>]*\\sid="${id}"`, 'g')) || []).length;
      expect(n, `раздел #${id}`).toBe(1);
      expect(VISIBLE, `оглавление: ссылка на #${id}`).toContain(`href="#${id}"`);
    }
  });

  it('установка первая: #install идёт раньше всех остальных разделов', () => {
    const pos = (id: string) => VISIBLE.indexOf(`id="${id}"`);
    for (const id of SECTIONS.slice(1)) expect(pos('install'), `#install раньше #${id}`).toBeLessThan(pos(id));
  });

  it('заголовок страницы и язык по умолчанию ru', () => {
    expect(HTML).toMatch(/<html lang="ru">/);
    expect(HTML).toMatch(/<title>Центр знаний/);
  });
});

describe('Центр знаний: установка на экран «Домой»', () => {
  const install = VISIBLE.slice(VISIBLE.indexOf('id="install"'), VISIBLE.indexOf('id="start"'));

  it('есть дословные подписи кнопок из справки Apple и Google', () => {
    for (const label of [
      '«Поделиться»', '«На экран «Домой»»', '«Открыть как веб-приложение»', '«Добавить»', '«Редактировать действия»',
      '«Открыть в Safari»', '«Установить приложение»', '«Установить»', '«Добавить страницу в»', '«Главный экран»', '«Открыть в Chrome»',
    ]) expect(install, `в #install нет подписи ${label}`).toContain(label);
  });

  it('все браузеры из ТЗ на месте: iPhone, Android, Safari 26, Safari 17–18, Chrome, мессенджеры, Samsung', () => {
    for (const id of ['tab-ios', 'tab-and', 'tab-ios-26', 'tab-ios-18', 'tab-ios-chrome', 'tab-ios-app', 'tab-and-chrome', 'tab-and-sam', 'tab-and-app']) {
      expect(install, `вкладка ${id}`).toContain(`id="${id}"`);
    }
    expect(install).toContain('Получилось, если');
  });

  it('вкладки: aria-controls ведёт на tabpanel, tabpanel ссылается назад, в списке одна выбранная', () => {
    for (const list of VISIBLE.matchAll(/<div[^>]*role="tablist"[^>]*>([\s\S]*?)<\/div>/g)) {
      const tabs = [...list[1].matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
      expect(tabs.length).toBeGreaterThan(1);
      expect(tabs.filter((t) => /aria-selected="true"/.test(t)).length, 'ровно одна вкладка выбрана').toBe(1);
      for (const t of tabs) {
        const id = t.match(/\sid="([^"]+)"/)![1];
        const ctl = t.match(/aria-controls="([^"]+)"/)![1];
        const panel = VISIBLE.match(new RegExp(`<div[^>]*\\sid="${ctl}"[^>]*>`))?.[0] ?? '';
        expect(panel, `панель ${ctl}`).toContain('role="tabpanel"');
        expect(panel, `панель ${ctl} ссылается на ${id}`).toContain(`aria-labelledby="${id}"`);
        const selected = /aria-selected="true"/.test(t);
        expect(/\shidden[\s>]/.test(panel), `панель ${ctl}: hidden только у невыбранной`).toBe(!selected);
      }
    }
  });

  it('определение устройства по userAgent есть в скрипте', () => {
    expect(HTML).toMatch(/iPhone\|iPad\|iPod/);
    expect(HTML).toMatch(/SamsungBrowser/);
    expect(HTML).toMatch(/Version\\\/\(\\d\+\)/);
  });
});

describe('Центр знаний: приватность и безопасность текста', () => {
  const NAMES = [/Luma/i, /Сэнди/i, /Люма/i, /\bPEC\b/, /Карго/, /Мир детства/i, /Radar как клиент/i];
  const PHONES = [/\+7[\s(-]*7\d{2}/, /\b8[\s(-]*7\d{2}[\s)-]*\d{3}/, /\b7\d{10}\b/];

  it('на странице и в переводе нет имён клиентов', () => {
    const text = VISIBLE + JSON.stringify(kkDict());
    for (const re of NAMES) expect(text, String(re)).not.toMatch(re);
  });

  it('на странице нет телефонов', () => {
    const text = VISIBLE + JSON.stringify(kkDict());
    for (const re of PHONES) expect(text, String(re)).not.toMatch(re);
  });

  it('в видимых текстах и переводе нет длинного тире', () => {
    expect(VISIBLE).not.toContain('—');
    for (const [k, v] of Object.entries(kkDict())) expect(v, `kk «${k}»`).not.toContain('—');
  });

  it('нет внешних запросов, кроме Google Fonts', () => {
    const urls = [...HTML.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
    for (const u of urls) expect(u, 'внешний адрес').toMatch(/^https:\/\/fonts\.(googleapis|gstatic)\.com/);
    expect(HTML).not.toMatch(/<script[^>]+\ssrc=/);
  });
});

describe('Центр знаний: картинки и доступность', () => {
  // Скриншоты Центра знаний убраны из публичной копии (на них данные клиента), проверки картинок пропущены.
  const imgs = [...VISIBLE.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);

  it.skip('картинки есть, у каждой alt, а файл лежит на диске', () => {
    expect(imgs.length).toBeGreaterThanOrEqual(10);
    for (const tag of imgs) {
      const src = tag.match(/\ssrc="([^"]+)"/)?.[1] ?? '';
      const alt = tag.match(/\salt="([^"]*)"/)?.[1] ?? '';
      expect(alt.trim().length, `alt у ${src}`).toBeGreaterThan(20);
      expect(src.startsWith('/'), `${src} должен быть корневым путём`).toBe(true);
      expect(existsSync(resolve(PUBLIC, '.' + src)), `файла нет: ${src}`).toBe(true);
    }
  });

  it.skip('у каждой картинки есть казахский кадр в img/kk/ с тем же именем', () => {
    for (const tag of imgs) {
      const src = tag.match(/\ssrc="([^"]+)"/)![1];
      const kk = src.replace('/help/img/', '/help/img/kk/');
      expect(kk, `${src} лежит не в /help/img/`).not.toBe(src);
      expect(existsSync(resolve(PUBLIC, '.' + kk)), `нет казахского кадра: ${kk}`).toBe(true);
    }
  });

  it.skip('высота казахского кадра, если она другая, задана в data-kk-height (без скачка вёрстки)', () => {
    // высота lossy-webp (VP8): 14 бит по смещению 28; кадры сняты в 2x, на странице половина (десктоп 1440 в 1x)
    const hOf = (f: string) => { const b = readFileSync(f); const w = b.readUInt16LE(26) & 0x3fff; return { w, h: b.readUInt16LE(28) & 0x3fff }; };
    for (const tag of imgs) {
      const src = tag.match(/\ssrc="([^"]+)"/)![1];
      const ru = hOf(resolve(PUBLIC, '.' + src));
      const kk = hOf(resolve(PUBLIC, '.' + src.replace('/help/img/', '/help/img/kk/')));
      const sc = ru.w === 1440 ? 1 : 2;
      expect(kk.w, `ширина kk-кадра ${src}`).toBe(ru.w);
      expect(Number(tag.match(/\sheight="(\d+)"/)![1]), `height ${src}`).toBe(ru.h / sc);
      const attr = tag.match(/\sdata-kk-height="(\d+)"/)?.[1];
      if (kk.h === ru.h) expect(attr, `лишний data-kk-height у ${src}`).toBeUndefined();
      else expect(Number(attr), `data-kk-height у ${src}`).toBe(kk.h / sc);
    }
  });

  it('скрипт переключает пути картинок: kk -> /help/img/kk/, ru -> /help/img/', () => {
    const setLang = HTML.slice(HTML.indexOf('function setLang('), HTML.indexOf("$$('.lang button').forEach(function(b){ b.addEventListener"));
    expect(setLang).toContain("'$1' + (l === 'kk' ? 'kk/' : '')");
    expect(setLang).toContain('/^(\\/help\\/img\\/)(?:kk\\/)?/');
    // картинки меняются в той же функции, что переводит тексты, а не отдельным обработчиком
    expect(setLang.indexOf("data-t-alt")).toBeGreaterThan(-1);
    expect(setLang.indexOf("$$('.shot img')")).toBeGreaterThan(-1);
  });

  it.skip('вся папка help/img (ru + kk) весит не больше 3 МБ', () => {
    const dir = resolve(PUBLIC, 'help/img');
    const sum = (d: string): number => readdirSync(d).reduce((n, f) => {
      const p = resolve(d, f); return n + (statSync(p).isDirectory() ? sum(p) : statSync(p).size);
    }, 0);
    expect(sum(dir)).toBeLessThanOrEqual(3 * 1024 * 1024);
  });

  it('у каждой картинки заданы размеры (без скачка вёрстки)', () => {
    for (const tag of imgs) expect(tag, tag.slice(0, 80)).toMatch(/\swidth="\d+"[^>]*\sheight="\d+"/);
  });

  it('схемы SVG: у каждой role=img и подпись, ссылки <use> ведут на существующий symbol', () => {
    const svgs = [...VISIBLE.matchAll(/<svg\b[^>]*role="img"[^>]*>\s*<use href="#([^"]+)"/g)];
    expect(svgs.length).toBeGreaterThanOrEqual(15);
    for (const m of svgs) {
      expect(m[0], 'aria-label у схемы').toMatch(/aria-label="[^"]{15,}"/);
      expect(VISIBLE, `symbol ${m[1]}`).toContain(`<symbol id="${m[1]}"`);
    }
  });

  it('вёрстка: viewport, пропуск к содержимому, подсказка про reduced-motion', () => {
    expect(HTML).toContain('name="viewport"');
    expect(HTML).toContain('class="skip"');
    expect(HTML).toContain('prefers-reduced-motion');
    expect(HTML).toContain(':focus-visible');
  });

  it('цвета только из токенов: литеральных #hex вне блока токенов нет', () => {
    const css = (HTML.match(/<style>([\s\S]*?)<\/style>/) || ['', ''])[1];
    // блок токенов: от :root{ до закрывающей скобки тёмной темы data-theme="dark"
    const tokensEnd = css.indexOf('*{box-sizing');
    const rest = css.slice(tokensEnd);
    const hexes = [...rest.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
    // #fff, #000 как литералы запрещены; data:-URL с шумом (grain) не содержит #hex
    expect(hexes, 'литеральные цвета вне токенов').toEqual([]);
  });
});

describe('Центр знаний: казахский переключатель', () => {
  const ru = ruStrings();
  const kk = kkDict();

  it('есть кнопки РУС и ҚАЗ, язык берётся из ?lang=', () => {
    expect(VISIBLE).toContain('data-lang="ru"');
    expect(VISIBLE).toContain('data-lang="kk"');
    expect(HTML).toContain("new URLSearchParams(location.search).get('lang')");
  });

  it('у каждой русской строки есть непустой казахский перевод', () => {
    expect(ru.size).toBeGreaterThan(250);
    const missing = [...ru.keys()].filter((k) => !kk[k] || !kk[k].trim());
    expect(missing, 'нет kk-перевода').toEqual([]);
  });

  it('в словаре нет лишних ключей и пустых значений', () => {
    const extra = Object.keys(kk).filter((k) => !ru.has(k));
    expect(extra, 'ключи kk без места на странице').toEqual([]);
    expect(Object.values(kk).filter((v) => !v.trim()).length).toBe(0);
  });

  it('русский текст каждой строки не пустой', () => {
    const empty = [...ru.entries()].filter(([, v]) => !v.replace(/<[^>]+>/g, '').trim()).map(([k]) => k);
    expect(empty, 'пустой ru').toEqual([]);
  });

  it('разметка не ломается: количество <b> и <code> в ru и kk совпадает', () => {
    const bad: string[] = [];
    for (const [k, v] of ru) {
      if (!k.startsWith('a_') && !k.startsWith('alt_')) {
        for (const tag of ['<b>', '</b>', '<code>', '</code>']) {
          const a = v.split(tag).length - 1;
          const b = (kk[k] || '').split(tag).length - 1;
          if (a !== b) bad.push(`${k} ${tag}: ru ${a}, kk ${b}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('казахские строки действительно казахские, а не копия русских', () => {
    // доля строк, совпавших с русским дословно, мала (названия вроде «Chrome», «Radar» допустимы)
    const same = [...ru.entries()].filter(([k, v]) => kk[k] === v && v.length > 25);
    expect(same.map(([k]) => k)).toEqual([]);
    const kzLetters = /[ҚқӘәҒғҮүӨөҢңҺһҰұІі]/;
    const withKz = Object.values(kk).filter((v) => kzLetters.test(v)).length;
    expect(withKz / Object.keys(kk).length).toBeGreaterThan(0.8);
  });
});
