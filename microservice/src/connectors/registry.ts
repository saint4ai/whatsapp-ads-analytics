// Реестр CRM-адаптеров: по tenant.crmType возвращает нужную реализацию CrmAdapter.
// Добавление новой CRM = новый адаптер + одна ветка здесь.

import { prisma } from '../lib/prisma.ts';
import type { CrmAdapter } from './types.ts';
import { createAmoAdapter } from './amo-adapter.ts';
import { createBitrixAdapter } from './bitrix-adapter.ts';
import { createAltegioAdapter } from './altegio-adapter.ts';

export async function getCrmAdapter(tenantId: string): Promise<CrmAdapter> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { crmType: true } });
  const crmType = t?.crmType || 'amocrm';
  switch (crmType) {
    case 'bitrix24': return createBitrixAdapter(tenantId);
    case 'amocrm':   return createAmoAdapter(tenantId);
    case 'altegio':  return createAltegioAdapter(tenantId);
    default: throw new Error(`crmType '${crmType}' не поддерживается`);
  }
}
