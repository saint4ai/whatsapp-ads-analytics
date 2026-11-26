// Разовый импорт истории рекламных WhatsApp-лидов (services/wa-history-import.ts) и пересчёт
// Altegio по ним. По умолчанию только считает; --apply пишет в НАШУ БД (наружу ничего не шлёт).
//   docker exec -w /app orbita-microservice node --import tsx/esm src/scripts/import-wa-history.ts luma
//   docker exec -w /app orbita-microservice node --import tsx/esm src/scripts/import-wa-history.ts luma --apply

import { prisma } from '../lib/prisma.ts';
import { importWaHistory } from '../services/wa-history-import.ts';
import { recalcAltegioTenant } from '../connectors/altegio-apply.ts';

const [slug, flag] = process.argv.slice(2);
const apply = flag === '--apply';
const t = slug ? await prisma.tenant.findUnique({ where: { slug } }) : null;
if (!t) { console.error('usage: import-wa-history.ts <tenant-slug> [--apply]'); process.exit(1); }

const instances = await prisma.instance.findMany({ where: { tenantId: t.id }, select: { instanceName: true } });
const out: Record<string, unknown> = { tenant: slug, apply };
for (const { instanceName } of instances) {
  try {
    out[instanceName] = await importWaHistory({ tenantId: t.id, instanceName, apply });
  } catch (e) {
    out[instanceName] = { error: (e as Error).message };
  }
}
// Квал/продажа ложатся на переписки только после того, как переписки заведены, — поэтому после импорта.
if (apply && t.crmType === 'altegio') out.altegioRecalc90d = await recalcAltegioTenant(t.id, 90);

console.log(JSON.stringify(out, null, 1));
await prisma.$disconnect();
process.exit(0);
