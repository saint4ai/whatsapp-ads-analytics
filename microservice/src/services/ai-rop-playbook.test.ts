// Плейбук ИИ-РОПа: последняя миграция плейбука (042) кладёт в tenants.rop_playbook ровно текст rop-playbooks/luma.md,
// плейбук сжатый (~2 500 токенов), без телефонов, и сервис подхватывает файл, если в БД пусто.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { playbookFile } from './ai-rop.ts';

const md = readFileSync(new URL('./rop-playbooks/luma.md', import.meta.url), 'utf8');
const sql = readFileSync(new URL('../../prisma/migrations/042_rop_playbook_luma_after_visit.sql', import.meta.url), 'utf8');
const sql041 = readFileSync(new URL('../../prisma/migrations/041_rop_playbook_luma.sql', import.meta.url), 'utf8');

describe('плейбук Luma', () => {
  it('последняя миграция плейбука (042) содержит текст .md целиком, заменяет только прежний текст 041 и не включает раздел', () => {
    const old = sql041.match(/\$pb\$([\s\S]*)\$pb\$/)?.[1];
    expect(old).toBeTruthy();
    expect(sql).toContain('$old$' + old + '$old$');
    const m = sql.match(/\$pb\$([\s\S]*)\$pb\$/);
    expect(m?.[1]).toBe(md);
    expect(sql).toContain("WHERE slug = 'luma'");
    expect(sql).not.toMatch(/rop_enabled\s*=\s*true/i);
  });
  it('сжатый и без телефонов; ключевые факты на месте', () => {
    expect(md.length).toBeLessThan(7000); // ≈2 500 токенов
    expect(md).not.toMatch(/\+7|8 ?7\d{2}/);
    for (const k of ['18:00', 'фиксированная на любую длину', 'предоплат', 'VIP', 'КОГДА ДИАЛОГ ЗАКРЫТ', 'ПОСЛЕ ВИЗИТА', 'отзыв в 2ГИС']) expect(md).toContain(k);
  });
  it('файл находится по slug, чужие slug и пути — нет', () => {
    expect(playbookFile('luma')).toBe(md);
    expect(playbookFile('../secret')).toBeNull();
    expect(playbookFile('no-such-tenant')).toBeNull();
  });
});
