// Almaty = UTC+5 без DST. Клиент и amoCRM живут в этой таймзоне, поэтому окна дашборда «за день/
// месяц» должны резаться по КАЛЕНДАРНОМУ ДНЮ Almaty, а не по UTC-полуночи. Иначе граница суток/
// месяца сдвинута на 5 часов: событие в 00:00–05:00 Almaty уезжает в предыдущий день/месяц UTC
// → «за вчера/за месяц цифры не те», а закрытый месяц частично утекает в следующий.
//
// Строку YYYY-MM-DD трактуем как календарный день Almaty и переводим в UTC-инстанты для запросов
// по timestamp-колонкам (createdAtAmo/closedAtAmo/qualifiedAt/firstMessageAt/saleRecordedAt).
// report-data.ts уже строит Almaty-строки (almatyTodayMidnight) — здесь они парсятся как Almaty,
// без двойного сдвига.
export function almatyDayRange(from: string, to: string): { fromD: Date; toD: Date } {
  return {
    fromD: new Date(`${from}T00:00:00.000+05:00`),
    toD: new Date(`${to}T23:59:59.999+05:00`),
  };
}

// Календарный день Almaty (UTC+5, без DST) для Unix-времени (сек): сдвигаем на +5ч и берём Y-M-D
// из UTC-представления. Для day-granular бакетинга воронок — чтобы день совпадал с countCrmLeads
// (almatyDayRange по createdAtAmo), а не уезжал на сутки для событий 00:00–05:00 Almaty.
export function almatyDayString(epochSec: number): string {
  return new Date((epochSec + 5 * 3600) * 1000).toISOString().slice(0, 10);
}

// Окно скана в Unix-секундах, выровненное по КАЛЕНДАРНОМУ дню Almaty (а не UTC-полуночи). Чтобы
// скан-окно amo (filter[created_at]) совпадало с окном чтения countCrmLeads и не терял 5ч-полосу
// на трейлинг-краю. from='YYYY-MM-DD' 00:00 Almaty … to 23:59:59 Almaty.
export function almatyWindowTs(from: string, to: string): { fromTs: number; toTs: number } {
  const { fromD, toD } = almatyDayRange(from, to);
  return { fromTs: Math.floor(fromD.getTime() / 1000), toTs: Math.floor(toD.getTime() / 1000) };
}
