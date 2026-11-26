// Единое чтение UTM из сделки CRM. Раньше каждая воронка читала ТОЛЬКО поля с
// field_code /^UTM_/ — а UTM часто лежит под кастомным полем (field_code=null,
// есть только field_name) или транзитом в URL-поле (form_page/referer). Теряли лиды.
//
// Приоритет (первое непустое побеждает): field_code UTM_* → field_name utm_* → URL-транзит.
// Backward-compatible: стандартный field_code UTM_* по-прежнему главный.

const UTM_SUFFIX = /(source|campaign|term|content|medium)/i;

/**
 * Нормализация имён кампаний/групп/объявлений для матчинга UTM↔FB.
 * Симметрично для обеих сторон: NFC + убрать NBSP/zero-width + схлопнуть пробелы + lower.
 * Раньше был только trim+lower → «Ad  1»≠«Ad 1», NBSP/эмодзи-юникод расходились (риск В1/С7).
 */
export function normName(s: any): string {
  return String(s ?? '')
    .normalize('NFC')
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ') // NBSP + zero-width + BOM
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Достаёт utm_* из строки-URL/querystring (form_page и т.п.). */
function parseUrlUtms(val: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!val || !/utm_/i.test(val)) return out;
  const qs = val.includes('?') ? val.split('?').slice(1).join('?') : val;
  for (const kv of qs.split(/[&;\s]+/)) {
    const m = kv.match(/^utm_(source|campaign|term|content|medium)=(.*)$/i);
    if (m && m[2]) {
      try { out['UTM_' + m[1].toUpperCase()] = decodeURIComponent(m[2]); }
      catch { out['UTM_' + m[1].toUpperCase()] = m[2]; }
    }
  }
  return out;
}

/**
 * Карта UTM сделки: { UTM_SOURCE, UTM_CAMPAIGN, UTM_TERM, UTM_CONTENT, UTM_MEDIUM }.
 * Ключи — как field_code, чтобы дропаться в существующий `cf.UTM_*`-код без изменений.
 */
export function extractUtmMap(lead: any): Record<string, string> {
  const cf: Record<string, string> = {};
  const set = (key: string, val: string) => { if (val && !cf[key]) cf[key] = val; }; // first non-empty wins
  const fields = lead?.custom_fields_values ?? [];

  // 1) field_code UTM_* (primary — прежнее поведение)
  for (const f of fields) {
    const code = String(f.field_code || '');
    if (/^UTM_/i.test(code)) set(code.toUpperCase(), (f.values ?? []).map((v: any) => v.value).filter(Boolean).join(','));
  }
  // 2) field_name utm_* (кастомное поле без стандартного кода)
  for (const f of fields) {
    const name = String(f.field_name || '');
    const m = name.toLowerCase().match(/^utm[_ ]?(source|campaign|term|content|medium)\b/);
    if (m) set('UTM_' + m[1].toUpperCase(), (f.values ?? []).map((v: any) => v.value).filter(Boolean).join(','));
  }
  // 3) URL-транзит: utm_* внутри любого значения (form_page/referer/URL)
  for (const f of fields) {
    for (const v of (f.values ?? [])) {
      const val = String(v?.value ?? '');
      if (/utm_/i.test(val) && UTM_SUFFIX) { const u = parseUrlUtms(val); for (const k in u) set(k, u[k]); }
    }
  }
  return cf;
}
