// Правило «Сайт» (siteMatch): окно −14 дней / +1 час, UTM не-Meta → источник, «сайт» без UTM → 'site',
// самая ранняя заявка побеждает, переписки с рекламой не размечаются.

import { describe, it, expect } from 'vitest';
import { isSiteSourceName, siteMatch, type SiteLead } from './site-attribution.ts';

const T0 = new Date('2026-10-23T12:00:00Z');
const after = (h: number) => new Date(T0.getTime() + h * 3600_000);
const lead = (createdAt: Date, utmSource: string | null = null, utmCampaign: string | null = null, sourceId: string | null = null): SiteLead =>
  ({ createdAt, utmSource, utmCampaign, sourceId });
const conv = (firstMessageAt: Date | null = T0, sourceAdId: string | null = null, ctwaClid: string | null = null) =>
  ({ firstMessageAt, sourceAdId, ctwaClid });

describe('siteMatch', () => {
  it('заявка в окне с не-Meta UTM → метка с кампанией', () => {
    expect(siteMatch(conv(), [lead(after(-2), 'Google', 'Поиск Казань')]))
      .toEqual({ siteSource: 'google', siteCampaign: 'Поиск Казань' });
  });

  it('окно: −14 дней и +1 час подходят, раньше и позже — нет', () => {
    expect(siteMatch(conv(), [lead(after(-14 * 24), null, null, 'site')])).toEqual({ siteSource: 'site', siteCampaign: null });
    expect(siteMatch(conv(), [lead(after(1), null, null, 'site')])).toEqual({ siteSource: 'site', siteCampaign: null });
    expect(siteMatch(conv(), [lead(after(-14 * 24 - 0.01), null, null, 'site')])).toBeNull();
    expect(siteMatch(conv(), [lead(after(1.01), null, null, 'site')])).toBeNull();
    expect(siteMatch(conv(), [lead(null as unknown as Date, 'google')])).toBeNull();
  });

  it('UTM без регистра и пробелов: « Google » → google; регистр сохраняем в нижнем', () => {
    expect(siteMatch(conv(), [lead(after(-1), ' Yandex ')])).toEqual({ siteSource: 'yandex', siteCampaign: null });
  });

  it('UTM Meta/WhatsApp заявкой с сайта не считаются', () => {
    for (const src of ['facebook', 'FB', 'instagram', 'ig', 'meta', 'whatsapp', 'WA']) {
      expect(siteMatch(conv(), [lead(after(-1), src)]), src).toBeNull();
    }
  });

  it('без UTM метка ставится только у заявки «сайт» (amo source, Bitrix SOURCE_ID)', () => {
    expect(siteMatch(conv(), [lead(after(-1), null, null, 'site')])).toEqual({ siteSource: 'site', siteCampaign: null });
    expect(siteMatch(conv(), [lead(after(-1), null, null, 'WEB')])).toEqual({ siteSource: 'site', siteCampaign: null });
    expect(siteMatch(conv(), [lead(after(-1), null, null, 'CALL')])).toBeNull();
    expect(siteMatch(conv(), [lead(after(-1), null, null, null)])).toBeNull();
  });

  it('из подходящих заявок берётся самая ранняя, кампания — её (регистр имени сохранён)', () => {
    const m = siteMatch(conv(), [
      lead(after(-1), 'yandex', 'поздний'),
      lead(after(-48), 'google', 'Поиск Казань'),
      lead(after(-20 * 24), 'mail', 'за окном'),
    ]);
    expect(m).toEqual({ siteSource: 'google', siteCampaign: 'Поиск Казань' });
  });

  it('подходящая есть только у Meta-UTM, ранняя за окном: метки нет', () => {
    expect(siteMatch(conv(), [lead(after(-20 * 24), 'google'), lead(after(-1), 'facebook')])).toBeNull();
  });

  it('переписка с рекламой или кликом не размечается, даже если заявка в окне', () => {
    expect(siteMatch(conv(T0, 'ad1'), [lead(after(-1), 'google')])).toBeNull();
    expect(siteMatch(conv(T0, null, 'clid'), [lead(after(-1), 'google')])).toBeNull();
  });

  it('нет первого сообщения — размечать не от чего', () => {
    expect(siteMatch(conv(null), [lead(after(-1), 'google')])).toBeNull();
  });

  it('пустая utm_campaign заявки → null, не пустая строка', () => {
    expect(siteMatch(conv(), [lead(after(-1), 'google', '  ')])).toEqual({ siteSource: 'google', siteCampaign: null });
  });

  it('название источника CRM решает за код: формы и звонки с сайта — да, мессенджеры, соцсети, почта — нет', () => {
    for (const n of ['Форма на сайте (аудит)', 'Форма обратной связи с сайта', 'Звонок с сайт', 'Лендинг курса', 'Web-form']) expect(isSiteSourceName(n)).toBe(true);
    for (const n of ['Электронная почта', 'Whatsapp Основной номер PEC', 'Wapi 77088524501', 'Instagram Таргет Переписка', 'Tgapi 77011449999', 'Звонок', '', null]) expect(isSiteSourceName(n)).toBe(false);
    const named = { ...lead(after(-2), null, null, 'WEB'), sourceName: 'Электронная почта' };
    expect(siteMatch(conv(), [named])).toBeNull();
    const form = { ...lead(after(-2), null, null, '8'), sourceName: 'Форма с сайта (главная)' };
    expect(siteMatch(conv(), [form])).toEqual({ siteSource: 'site', siteCampaign: 'Форма с сайта (главная)' });
  });
});
