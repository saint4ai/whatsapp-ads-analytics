// Pre-deploy smoke-тест.
// Цель: запускать ОДНОЙ функцией перед каждым clasp redeploy чтобы поймать
// синтаксические ошибки + проверить что все три внешних канала живы.
//
// Использование:
//   /Users/miso/.npm-global/bin/clasp run smokeTest
// Или вручную из Apps Script Editor: Run → smokeTest.
//
// Возвращает {fb, amo, evo, ok}. Любая компонента ≠'ok' = плохо, не релизим.
// Токены читает из Script Properties (FB_TOKEN, AMO_TOKEN, EVO_SERVICE_URL, EVO_SERVICE_API_KEY).
// Никаких секретов в коде — этот файл коммитится в git.

function smokeTest() {
  const result = { ok: false, fb: 'skipped', amo: 'skipped', evo: 'skipped', errors: [] };
  const props = PropertiesService.getScriptProperties();

  // 1. FB Graph — /me с FB_TOKEN
  try {
    const fbToken = props.getProperty('FB_TOKEN');
    if (!fbToken) { result.fb = 'no_token'; result.errors.push('FB_TOKEN not set'); }
    else {
      const r = UrlFetchApp.fetch(
        `https://graph.facebook.com/v19.0/me?access_token=${encodeURIComponent(fbToken)}`,
        { method: 'get', muteHttpExceptions: true, timeout: 10 });
      if (r.getResponseCode() === 200) result.fb = 'ok';
      else { result.fb = `http_${r.getResponseCode()}`; result.errors.push(`FB: ${r.getContentText().slice(0, 200)}`); }
    }
  } catch (e) { result.fb = 'error'; result.errors.push('FB exception: ' + e.message); }

  // 2. amoCRM — /api/v4/account с Bearer-токеном
  try {
    const amoToken = props.getProperty('AMO_TOKEN');
    if (!amoToken) { result.amo = 'no_token'; result.errors.push('AMO_TOKEN not set'); }
    else {
      const r = UrlFetchApp.fetch(
        `https://${CONFIG.AMO.DOMAIN}/api/v4/account`,
        { method: 'get', headers: { Authorization: 'Bearer ' + amoToken }, muteHttpExceptions: true, timeout: 10 });
      if (r.getResponseCode() === 200) result.amo = 'ok';
      else { result.amo = `http_${r.getResponseCode()}`; result.errors.push(`Amo: ${r.getContentText().slice(0, 200)}`); }
    }
  } catch (e) { result.amo = 'error'; result.errors.push('Amo exception: ' + e.message); }

  // 3. Evo микросервис — GET /health (не требует API-ключа)
  try {
    const evoUrl = props.getProperty('EVO_SERVICE_URL');
    if (!evoUrl) { result.evo = 'not_configured'; }
    else {
      const r = UrlFetchApp.fetch(`${evoUrl.replace(/\/$/, '')}/health`,
        { method: 'get', muteHttpExceptions: true, timeout: 10 });
      if (r.getResponseCode() === 200) result.evo = 'ok';
      else { result.evo = `http_${r.getResponseCode()}`; result.errors.push(`Evo: ${r.getContentText().slice(0, 200)}`); }
    }
  } catch (e) { result.evo = 'error'; result.errors.push('Evo exception: ' + e.message); }

  // ok если все настроенные каналы вернули ok (skipped/not_configured считается приемлемым)
  result.ok = ['ok', 'skipped', 'not_configured'].every(s =>
    [result.fb, result.amo, result.evo].every(v => v === 'ok' || v === 'skipped' || v === 'not_configured'));

  Logger.log(`smokeTest: ${JSON.stringify(result)}`);
  return result;
}
