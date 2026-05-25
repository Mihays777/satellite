/**
 * Наземный шлюз – раздаёт статику веб-приложения.
 * Не требует прокси, фронтенд обращается напрямую к commander (CORS разрешён).
 */
const express = require('express');
const path = require('path');

// Конфигурация
const PORT = process.env.PORT || 3000;
const STATIC_DIR = process.env.STATIC_DIR || path.join(__dirname, '../public');

// Вспомогательная функция: текущее время по МСК (для логов)
function getMskTime() {
  const now = new Date();
  const mskOffset = 3 * 60 * 60 * 1000;
  const mskDate = new Date(now.getTime() + mskOffset);
  const year = mskDate.getUTCFullYear();
  const month = String(mskDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(mskDate.getUTCDate()).padStart(2, '0');
  const hours = String(mskDate.getUTCHours()).padStart(2, '0');
  const minutes = String(mskDate.getUTCMinutes()).padStart(2, '0');
  const seconds = String(mskDate.getUTCSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} MSK`;
}

const app = express();

// Раздача статических файлов (HTML, CSS, JS)
app.use(express.static(STATIC_DIR));

// Для всех остальных маршрутов отдаём index.html (SPA)
app.get('*', (req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'index.html'));
});

// Запуск сервера
const server = app.listen(PORT, () => {
  console.log(`[${getMskTime()}] [gateway] Веб-интерфейс доступен по адресу http://localhost:${PORT}`);
  console.log(`[${getMskTime()}] [gateway] Статика из ${STATIC_DIR}`);
});

// Graceful shutdown при получении SIGINT/SIGTERM
function shutdown() {
  console.log(`[${getMskTime()}] [gateway] Завершение работы...`);
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);