// Регрессы, найденные владельцем на демо 24.10 (все четыре были и у клиентов, демо их только проявило):
//   - инициалы «AT» в аватаре: LOGO_RE сервера заменял первое совпадение, а оно стояло в HTML-комментарии;
//   - пустота под страницей: sr-only на самой <table> не режет её высоту (31 строка за 30 дней);
//   - «смазанные» столбики: ширина 22 px шире колонки при 31 дне, столбики сливались;
//   - миниатюры на странице «Креативы» грузились бесконечно: у .crthumb не было data-cr.
// Проверки по исходнику сборки: дешёвые и ловят возврат именно этих строк.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const html = readFileSync(fileURLToPath(new URL('../public/dashboard.html', import.meta.url)), 'utf8');

describe('регрессы демо 24.10', () => {
  it('слот инициалов .logo — первый «<div class="logo">AT</div>» стоит вне HTML-комментария', () => {
    const at = html.indexOf('<div class="logo">AT</div>');
    expect(at).toBeGreaterThan(0);
    const open = html.lastIndexOf('<!--', at);
    const close = html.lastIndexOf('-->', at);
    expect(open < 0 || close > open, 'совпадение внутри комментария: сервер подставит инициалы не туда').toBe(true);
  });

  it('скринридерные таблицы прячет обёртка, а не sr-only на самой таблице', () => {
    expect(html).not.toMatch(/<table[^>]*class="[^"]*sr-only/);
    expect(html).toContain('<div class="sr-only"><table id="chartTable">');
    expect(html).toContain('<div class="sr-only"><table id="wkTable">');
  });

  it('столбик графика не шире своей колонки', () => {
    const rule = (html.match(/\.dz \.ch-bar\{[^}]*\}/) || [''])[0];
    expect(rule).toContain('width:min(22px,calc(100% - 4px))');
    expect(rule).not.toMatch(/width:22px/);
  });

  it('миниатюра в сетке «Креативы» несёт data-cr и data-plat, иначе подгрузчик её не видит', () => {
    const tpl = html.slice(html.indexOf('grid.innerHTML = ads.map('), html.indexOf("}).join('');", html.indexOf('grid.innerHTML = ads.map(')));
    expect(tpl).toMatch(/class="crthumb'[^\n]*data-cr="'\+esc\(ad\.ad_id\)\+'" data-plat=/);
  });

  it('карточка кампании после отрисовки зовёт подгрузку миниатюр объявлений', () => {
    const fn = html.slice(html.indexOf('function cmpRenderCd('), html.indexOf('function cmpCdAdsHtml('));
    expect(fn).toContain("document.getElementById('cmpCdBody').innerHTML = h;");
    expect(fn).toContain('loadCreativeThumbs();');
  });
});
