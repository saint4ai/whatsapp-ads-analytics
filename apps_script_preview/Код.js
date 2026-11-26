// ORBITA Ads Analytics — ПРЕВЬЮ-версия дашборда.
// Отдельный проект, не связан с боевым Orbita. Данные — демонстрационный образец,
// зашит прямо в Index.html (FB/Amo/Evolution не дёргаются). Цель — показать клиенту,
// как выглядит и работает сквозная аналитика по WhatsApp-воронке.
function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('ORBITA Ads Analytics — превью')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
