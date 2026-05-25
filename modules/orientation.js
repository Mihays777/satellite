/**
 * Модуль управления ориентацией спутника.
 * Запускается в 2 экземплярах (кластер PM2) для отказоустойчивости.
 * Каждые 500 мс корректирует координаты, возвращая их к эталонным значениям.
 * Использует атомарные операции Redis (WATCH/MULTI) для предотвращения race condition.
 */
const Redis = require('ioredis');

// ==================== КОНФИГУРАЦИЯ ====================
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const COORDS_KEY = 'satellite:coords';
const REF_KEY = 'satellite:ref_coords';
const CRASH_KEY = 'orientation:crash';      // Ключ для принудительного краша (тестирование)

const CORRECTION_STEP = 0.1;                // Шаг коррекции (скорость возврата)
const THRESHOLD = 5.0;                      // Порог отклонения для индикации
const INTERVAL_MS = 500;                    // Период коррекции

const instanceId = process.env.NODE_APP_INSTANCE || 0; // 0 или 1 для двух экземпляров

// ==================== ИНИЦИАЛИЗАЦИЯ ====================
const redis = new Redis(REDIS_URL);
let intervalId = null;

/** Возвращает текущее время по МСК для логов */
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

/** Убедиться, что эталонные координаты существуют в Redis */
async function initRefCoords() {
  const refExists = await redis.exists(REF_KEY);
  if (!refExists) {
    await redis.set(REF_KEY, JSON.stringify({ x: 0, y: 0, z: 0 }));
    console.log(`[${getMskTime()}] [orientation-${instanceId}] Эталонные координаты установлены в (0,0,0)`);
  }
}

/** Основная функция коррекции ориентации с атомарным обновлением */
async function correctOrientation() {
  try {
    // Проверка тестового ключа краша
    const shouldCrash = await redis.get(CRASH_KEY);
    if (shouldCrash === 'true') {
      console.error(`[${getMskTime()}] [orientation-${instanceId}] Принудительный краш по запросу`);
      await redis.del(CRASH_KEY);
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100);
      return;
    }

    let success = false;
    let retries = 3;  // Максимум попыток атомарной записи

    while (!success && retries-- > 0) {
      await redis.watch(COORDS_KEY);                      // Начинаем транзакцию с наблюдением
      const coordsData = await redis.get(COORDS_KEY);
      const coords = coordsData ? JSON.parse(coordsData) : { x: 0, y: 0, z: 0 };
      const refData = await redis.get(REF_KEY);
      const ref = refData ? JSON.parse(refData) : { x: 0, y: 0, z: 0 };

      // Вычисляем отклонение и новое положение
      const dx = ref.x - coords.x;
      const dy = ref.y - coords.y;
      const dz = ref.z - coords.z;
      const deviation = Math.sqrt(dx * dx + dy * dy + dz * dz);

      if (deviation > THRESHOLD) {
        console.log(`[${getMskTime()}] [orientation-${instanceId}] Отклонение ${deviation.toFixed(2)} > ${THRESHOLD}, коррекция`);
      }

      const newCoords = {
        x: coords.x + dx * CORRECTION_STEP,
        y: coords.y + dy * CORRECTION_STEP,
        z: coords.z + dz * CORRECTION_STEP
      };

      const multi = redis.multi();
      multi.set(COORDS_KEY, JSON.stringify(newCoords));
      const result = await multi.exec();

      if (result !== null) {
        success = true;
        if (deviation > THRESHOLD) {
          const newDeviation = Math.sqrt(
            Math.pow(ref.x - newCoords.x, 2) +
            Math.pow(ref.y - newCoords.y, 2) +
            Math.pow(ref.z - newCoords.z, 2)
          );
          console.log(`[${getMskTime()}] [orientation-${instanceId}] Коррекция применена, новое отклонение ${newDeviation.toFixed(2)}`);
        }
      } else {
        console.log(`[${getMskTime()}] [orientation-${instanceId}] Конфликт при записи, повторяем...`);
      }
    }

    if (!success) {
      throw new Error('Не удалось выполнить атомарную коррекцию после нескольких попыток');
    }
  } catch (err) {
    console.error(`[${getMskTime()}] [orientation-${instanceId}] Ошибка коррекции: ${err.message}`);
    throw err;  // Позволяем PM2 перезапустить процесс
  }
}

/** Graceful shutdown: очищаем интервал и закрываем соединение Redis */
async function shutdown() {
  console.log(`[${getMskTime()}] [orientation-${instanceId}] Получен сигнал завершения, останавливаю коррекцию...`);
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
  await redis.quit();
  process.exit(0);
}

/** Запуск модуля */
async function start() {
  await initRefCoords();
  console.log(`[${getMskTime()}] [orientation-${instanceId}] Экземпляр запущен`);
  intervalId = setInterval(correctOrientation, INTERVAL_MS);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch(err => {
  console.error(`[${getMskTime()}] [orientation-${instanceId}] Фатальная ошибка: ${err.message}`);
  process.exit(1);
});