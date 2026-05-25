/**
 * Планировщик фотосъёмки.
 * Управляет очередью задач и хранилищем фото (макс. 5).
 * Генерирует изображения с задержкой 30 секунд.
 * Поддерживает graceful reload (сохранение очереди через Redis) и жёсткий restart (очистка очереди).
 */
const express = require('express');
const cors = require('cors');
const Redis = require('ioredis');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

// ==================== КОНФИГУРАЦИЯ ====================
const PORT = process.env.PORT || 3002;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const PHOTOS_DIR = process.env.PHOTOS_DIR || './photos';
const MAX_PHOTOS = parseInt(process.env.MAX_PHOTOS) || 5;

// Ключи Redis
const TASKS_QUEUE_KEY = 'scheduler:tasks_queue';
const PHOTOS_LIST_KEY = 'scheduler:photos_list';
const HANDOVER_LOCK_KEY = 'scheduler:handover_lock';
const COORDS_KEY = 'satellite:coords';

// Глобальные переменные состояния
let tasksQueue = [];                // Очередь задач { id, createdAt }
let photosList = [];                // Список фото { id, filename, createdAt, size }
let activeTimeouts = new Map();     // Таймеры генерации фото (чтобы отменить при shutdown)
let server = null;

// ==================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ====================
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
const redis = new Redis(REDIS_URL);
app.use(cors());
app.use(express.json());

// ==================== РАБОТА С СОСТОЯНИЕМ (REDIS) ====================

/** Загрузка состояния из Redis с блокировкой (для graceful handover) */
async function loadStateWithLock() {
  let lockAcquired = false;
  let attempts = 0;
  while (attempts < 10) {
    const lock = await redis.setnx(HANDOVER_LOCK_KEY, 'locked');
    if (lock === 1) {
      lockAcquired = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    attempts++;
  }
  if (!lockAcquired) {
    console.warn(`[${getMskTime()}] [scheduler] Не удалось захватить блокировку, загружаем состояние без неё`);
  }
  try {
    const savedTasks = await redis.get(TASKS_QUEUE_KEY);
    if (savedTasks) tasksQueue = JSON.parse(savedTasks);
    const savedPhotos = await redis.get(PHOTOS_LIST_KEY);
    if (savedPhotos) photosList = JSON.parse(savedPhotos);
    console.log(`[${getMskTime()}] [scheduler] Загружено состояние: ${tasksQueue.length} задач, ${photosList.length} фото`);
  } finally {
    if (lockAcquired) await redis.del(HANDOVER_LOCK_KEY);
  }
}

/** Сохранение состояния в Redis (только для graceful reload) */
async function saveState() {
  try {
    await redis.set(TASKS_QUEUE_KEY, JSON.stringify(tasksQueue));
    await redis.set(PHOTOS_LIST_KEY, JSON.stringify(photosList));
    console.log(`[${getMskTime()}] [scheduler] Состояние сохранено в Redis`);
  } catch (err) {
    console.error(`[${getMskTime()}] [scheduler] Ошибка сохранения состояния: ${err.message}`);
  }
}

/** Очистка очереди задач в Redis (для жёсткого restart) */
async function clearTaskQueue() {
  try {
    await redis.del(TASKS_QUEUE_KEY);
    console.log(`[${getMskTime()}] [scheduler] Очередь задач удалена из Redis (жёсткий перезапуск)`);
  } catch (err) {
    console.error(`[${getMskTime()}] [scheduler] Ошибка очистки очереди: ${err.message}`);
  }
}

// ==================== ГЕНЕРАЦИЯ ФОТО ====================

/** Получить текущие координаты спутника из Redis (для подписи фото) */
async function getCurrentCoords() {
  const data = await redis.get(COORDS_KEY);
  if (!data) return { x: 0, y: 0, z: 0 };
  return JSON.parse(data);
}

/** Создать PNG-изображение (вид Земли из космоса) с меткой времени и координатами */
async function generatePhoto(taskId) {
  const timestamp = Date.now();
  const filename = `photo_${timestamp}_${taskId}.png`;
  const filepath = path.join(PHOTOS_DIR, filename);

  const mskOffset = 3 * 60 * 60 * 1000;
  const mskTime = new Date(timestamp + mskOffset);
  const formattedDate = mskTime.toISOString().replace('T', ' ').slice(0, 19);
  const coords = await getCurrentCoords();
  const coordText = `X=${coords.x.toFixed(1)} Y=${coords.y.toFixed(1)} Z=${coords.z.toFixed(1)}`;

  // Генерация SVG (звёзды, Земля, материки, облака, подпись)
  const starsCount = 180;
  const stars = Array(starsCount).fill().map(() => {
    const x = Math.random() * 800;
    const y = Math.random() * 600;
    const r = Math.random() * 2 + 0.5;
    const opacity = 0.3 + Math.random() * 0.7;
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="#ffffff" opacity="${opacity.toFixed(2)}"/>`;
  }).join('');

  const moonX = 650, moonY = 100;
  const continents = `
    <path d="M260,160 Q280,150 290,140 Q310,135 320,150 Q310,165 295,170 Q280,170 280,185 Q265,190 255,200 Q240,195 240,210 Q250,225 270,225 Q290,220 310,230 Q330,240 325,255 Q300,265 285,250 Q270,265 250,250 Q235,260 220,240 Q215,220 225,200 Q240,180 260,160 Z" fill="#388e3c" opacity="0.95" />
    <path d="M300,130 Q315,120 325,130 Q320,145 305,140 Z" fill="#e0f2f1" opacity="0.9" />
    <path d="M280,270 Q305,270 320,290 Q340,310 345,335 Q330,365 315,390 Q300,425 290,440 Q280,445 280,430 Q285,400 275,370 Q260,340 255,320 Q250,295 280,270 Z" fill="#2e7d32" opacity="0.95" />
    <path d="M350,170 Q370,160 395,165 Q410,150 430,160 Q455,155 480,175 Q500,190 520,180 Q540,200 530,235 Q500,240 470,220 Q465,245 440,240 Q415,250 395,230 Q380,245 365,225 Q355,200 350,170 Z" fill="#4caf50" opacity="0.9" />
    <path d="M370,235 Q405,230 435,245 Q465,260 460,290 Q445,325 435,355 Q425,385 410,395 Q395,390 395,370 Q375,350 370,325 Q360,290 365,260 Q360,245 370,235 Z" fill="#558b2f" opacity="0.95" />
  `;
  const cloudShiftX = (Math.random() * 60 - 30).toFixed(1);
  const cloudShiftY = (Math.random() * 40 - 20).toFixed(1);
  const clouds = `
    <g transform="translate(${cloudShiftX}, ${cloudShiftY})">
      <path d="M250,190 Q290,170 340,200 T420,210 Q440,240 390,250 T290,230 Z" fill="#ffffff" opacity="0.4" />
      <path d="M270,200 Q300,185 330,205 T390,215 Q400,230 370,235 T300,220 Z" fill="#ffffff" opacity="0.6" />
      <path d="M240,280 Q290,290 350,275 T450,290 Q430,310 360,300 T250,300 Z" fill="#ffffff" opacity="0.35" />
      <path d="M260,285 Q300,295 340,285 T420,295 Q400,305 340,295 T270,295 Z" fill="#ffffff" opacity="0.55" />
      <path d="M260,380 Q320,360 380,390 T490,370 Q470,410 390,420 T260,410 Z" fill="#ffffff" opacity="0.45" />
      <circle cx="450" cy="200" r="25" fill="#ffffff" opacity="0.3" />
      <circle cx="430" cy="195" r="15" fill="#ffffff" opacity="0.5" />
      <circle cx="310" cy="350" r="30" fill="#ffffff" opacity="0.25" />
      <circle cx="315" cy="355" r="15" fill="#ffffff" opacity="0.45" />
    </g>
  `;

  const svg = `
    <svg width="800" height="600" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="earthOcean" cx="35%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#2b82c9"/>
          <stop offset="60%" stop-color="#0f4c81"/>
          <stop offset="100%" stop-color="#082545"/>
        </radialGradient>
        <linearGradient id="planetShadow" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#000000" stop-opacity="0" />
          <stop offset="40%" stop-color="#000000" stop-opacity="0.1" />
          <stop offset="75%" stop-color="#000000" stop-opacity="0.65" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0.95" />
        </linearGradient>
        <mask id="earthMask">
          <circle cx="400" cy="300" r="160" fill="white" />
        </mask>
      </defs>
      <rect width="800" height="600" fill="#02020d"/>
      ${stars}
      <g opacity="0.85">
        <circle cx="${moonX}" cy="${moonY}" r="20" fill="#dcdcdc"/>
        <circle cx="${moonX-5}" cy="${moonY-4}" r="5" fill="#b8b8b8" opacity="0.5"/>
        <circle cx="${moonX+6}" cy="${moonY+6}" r="4" fill="#b8b8b8" opacity="0.4"/>
      </g>
      <g>
        <circle cx="400" cy="300" r="160" fill="url(#earthOcean)"/>
        <g mask="url(#earthMask)">
          ${continents}
          ${clouds}
          <circle cx="400" cy="300" r="160" fill="url(#planetShadow)"/>
        </g>
        <circle cx="400" cy="300" r="158" fill="none" stroke="#4ca3dd" stroke-width="4" opacity="0.35"/>
      </g>
      <circle cx="400" cy="300" r="161.5" fill="none" stroke="#6baed6" stroke-width="3" opacity="0.4" />
      <circle cx="400" cy="300" r="163" fill="none" stroke="#9ecae1" stroke-width="1.5" opacity="0.2" />
      <text x="400" y="45" font-size="26" fill="#ffe082" font-weight="bold" text-anchor="middle" font-family="monospace">СПУТНИКОВЫЙ СНИМОК</text>
      <text x="400" y="75" font-size="14" fill="#bbbbff" text-anchor="middle" font-family="monospace">ID задачи: ${taskId}</text>
      <text x="400" y="565" font-size="15" fill="#cccccc" text-anchor="middle" font-family="monospace">Время МСК: ${formattedDate}</text>
      <text x="400" y="590" font-size="12" fill="#888888" text-anchor="middle" font-family="monospace">Координаты спутника: ${coordText}</text>
    </svg>
  `;

  try {
    await sharp(Buffer.from(svg)).png().toFile(filepath);
    const stats = await fs.promises.stat(filepath);
    const newPhoto = { id: taskId, filename, createdAt: timestamp, size: stats.size };
    photosList.push(newPhoto);
    // Ограничиваем количество фото (удаляем самые старые)
    while (photosList.length > MAX_PHOTOS) {
      const oldest = photosList.shift();
      const oldPath = path.join(PHOTOS_DIR, oldest.filename);
      try { await fs.promises.unlink(oldPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await saveState();
    console.log(`[${getMskTime()}] [scheduler] Сгенерировано фото: ${filename}`);
  } catch (err) {
    console.error(`[${getMskTime()}] [scheduler] Ошибка генерации фото: ${err.message}`);
    throw err;
  }
}

// ==================== УПРАВЛЕНИЕ ОЧЕРЕДЬЮ ====================

/** Обработка очереди: запускает генерацию для первой задачи, если есть место */
function processQueue() {
  if (tasksQueue.length === 0) return;
  if (photosList.length >= MAX_PHOTOS) {
    console.log(`[${getMskTime()}] [scheduler] Место заполнено (${photosList.length}/${MAX_PHOTOS}), ожидание`);
    return;
  }
  const task = tasksQueue[0];
  if (activeTimeouts.has(task.id)) return;
  console.log(`[${getMskTime()}] [scheduler] Начинаем генерацию фото для задачи ${task.id}, очередь: ${tasksQueue.length}`);
  const timeout = setTimeout(async () => {
    try {
      await generatePhoto(task.id);
      const index = tasksQueue.findIndex(t => t.id === task.id);
      if (index !== -1) tasksQueue.splice(index, 1);
      await saveState();
      activeTimeouts.delete(task.id);
      console.log(`[${getMskTime()}] [scheduler] Генерация завершена, задача ${task.id} удалена из очереди`);
      processQueue(); // Запускаем следующую
    } catch (err) {
      console.error(`[${getMskTime()}] [scheduler] Ошибка при генерации задачи ${task.id}: ${err.message}`);
      activeTimeouts.delete(task.id);
      setTimeout(() => processQueue(), 5000);
    }
  }, 30000);
  activeTimeouts.set(task.id, timeout);
  saveState();
}

/** Добавить новую задачу на фотосъёмку */
function addTask() {
  if (photosList.length >= MAX_PHOTOS && tasksQueue.length === 0) {
    throw new Error('Нет места: хранилище фото заполнено');
  }
  const newTask = { id: Date.now() + '_' + Math.random().toString(36).substr(2, 6), createdAt: Date.now() };
  tasksQueue.push(newTask);
  saveState();
  console.log(`[${getMskTime()}] [scheduler] Добавлена задача ${newTask.id}, очередь: ${tasksQueue.length}`);
  processQueue();
  return newTask;
}

/** Отменить все активные таймеры генерации (при shutdown) */
function cancelAllTimeouts() {
  for (const [taskId, timeout] of activeTimeouts.entries()) {
    clearTimeout(timeout);
    console.log(`[${getMskTime()}] [scheduler] Отменена генерация для задачи ${taskId}`);
  }
  activeTimeouts.clear();
}

// ==================== HTTP API ====================
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.get('/api/tasks/list', (req, res) => res.json({ tasks: tasksQueue }));
app.put('/api/tasks/photo', (req, res) => {
  try {
    const newTask = addTask();
    res.json({ success: true, task: newTask });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
app.get('/api/photos/list', (req, res) => res.json({ photos: photosList, maxPhotos: MAX_PHOTOS }));
app.get('/api/photos/get/:id', (req, res) => {
  const { id } = req.params;
  const photo = photosList.find(p => p.id === id);
  if (!photo) return res.status(404).json({ error: 'Фото не найдено' });
  const filepath = path.join(PHOTOS_DIR, photo.filename);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'Файл фото отсутствует' });
  res.sendFile(path.resolve(filepath));
});
app.delete('/api/photos/:id', (req, res) => {
  const { id } = req.params;
  const index = photosList.findIndex(p => p.id === id);
  if (index === -1) return res.status(404).json({ error: 'Фото не найдено' });
  const photo = photosList[index];
  const filepath = path.join(PHOTOS_DIR, photo.filename);
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  photosList.splice(index, 1);
  saveState();
  processQueue(); // Если освободилось место, запускаем следующую задачу
  res.json({ success: true });
});

// ==================== GRACEFUL / HARD SHUTDOWN ====================

/** Graceful shutdown (для reload) – сохраняем состояние и выводим сообщение handover */
async function gracefulShutdown() {
  console.log(`[${getMskTime()}] [scheduler] Получен сигнал graceful shutdown (reload)...`);
  await redis.setnx(HANDOVER_LOCK_KEY, 'locked');
  cancelAllTimeouts();
  await saveState();
  console.log(`[${getMskTime()}] [scheduler] Graceful handover completed`);
  await redis.del(HANDOVER_LOCK_KEY);
  await redis.quit();
  if (server) {
    server.close(() => setTimeout(() => process.exit(0), 500));
  } else {
    setTimeout(() => process.exit(0), 500);
  }
}

/** Жёсткий shutdown (для restart/stop) – НЕ сохраняем очередь, только фото */
async function hardShutdown() {
  console.log(`[${getMskTime()}] [scheduler] Получен сигнал жёсткого завершения (Restart/Stop) – очередь задач будет удалена`);
  cancelAllTimeouts();
  await clearTaskQueue();
  await redis.del(HANDOVER_LOCK_KEY);
  await redis.quit();
  if (server) {
    server.close(() => setTimeout(() => process.exit(0), 100));
  } else {
    setTimeout(() => process.exit(0), 100);
  }
}

/** Определяем тип рестарта по флагу из Redis (установленному commander'ом) */
async function handleShutdown() {
  const restartType = await redis.get('scheduler:restart_type');
  if (restartType === 'graceful') {
    console.log(`[${getMskTime()}] [scheduler] Обнаружен graceful reload по флагу Redis`);
    await gracefulShutdown();
  } else if (restartType === 'hard') {
    console.log(`[${getMskTime()}] [scheduler] Обнаружен hard restart по флагу Redis`);
    await hardShutdown();
  } else {
    console.log(`[${getMskTime()}] [scheduler] Флаг не найден, используем graceful shutdown`);
    await gracefulShutdown();
  }
  await redis.del('scheduler:restart_type');
}

// Перехват сообщения 'shutdown' от PM2 при reload
process.on('message', (msg) => {
  console.log(`[${getMskTime()}] [scheduler] ПОЛУЧЕНО СООБЩЕНИЕ: ${msg}`);
  if (msg === 'shutdown') {
    handleShutdown();
  }
});

// Сигналы SIGINT/SIGTERM -> жёсткий shutdown
process.on('SIGINT', () => {
  console.log(`[${getMskTime()}] [scheduler] ПОЛУЧЕН СИГНАЛ SIGINT`);
  hardShutdown();
});
process.on('SIGTERM', () => {
  console.log(`[${getMskTime()}] [scheduler] ПОЛУЧЕН СИГНАЛ SIGTERM`);
  hardShutdown();
});

// ==================== ЗАПУСК ====================
async function start() {
  if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true });
  await loadStateWithLock();
  processQueue();
  server = app.listen(PORT, () => {
    console.log(`[${getMskTime()}] [scheduler] Запущен на порту ${PORT}, фото хранятся в ${PHOTOS_DIR}`);
  });
}

start().catch(err => {
  console.error(`[${getMskTime()}] [scheduler] Фатальная ошибка: ${err.message}`);
  process.exit(1);
});