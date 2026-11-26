// Ссылки из переписки в сделку CRM (вкладка «Переписки» в админке): «Открыть в amoCRM» и «Открыть в Bitrix24».
// Нет данных (пустой адрес или номер сделки) → ссылки нет. Адрес приводим к https://<хост>, лишнее не пускаем:
// ссылка уходит в href, поэтому хост проверяется по шаблону имени хоста.

export type CrmLink = { id: 'amocrm' | 'bitrix24'; label: string; url: string };

/** «portal.bitrix24.kz», «https://portal.bitrix24.kz/» → «portal.bitrix24.kz»; не похоже на хост → null. */
function cleanHost(raw: string | null | undefined): string | null {
  const host = String(raw ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host) ? host : null;
}

const cleanId = (v: string | null | undefined): string | null => {
  const id = String(v ?? '').trim();
  return /^[\w-]{1,64}$/.test(id) ? id : null;
};

export function crmLinks(
  tenant: { amoSubdomain?: string | null; bitrixDomain?: string | null },
  conv: { amoLeadId?: string | null; bitrixContactId?: string | null },
): CrmLink[] {
  const out: CrmLink[] = [];
  const amoHost = cleanHost(tenant.amoSubdomain);
  const amoId = cleanId(conv.amoLeadId);
  if (amoHost && amoId) out.push({ id: 'amocrm', label: 'Открыть в amoCRM', url: `https://${amoHost}/leads/detail/${amoId}` });
  const bxHost = cleanHost(tenant.bitrixDomain);
  const bxId = cleanId(conv.bitrixContactId);
  if (bxHost && bxId) out.push({ id: 'bitrix24', label: 'Открыть в Bitrix24', url: `https://${bxHost}/crm/contact/details/${bxId}/` });
  return out;
}
