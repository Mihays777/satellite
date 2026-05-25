/**
 * Командный модуль спутника.
 * Предоставляет HTTP API для управления и получения данных.
 * Имитирует дрейф координат и движение эталонной траектории.
 * Управляет PM2 процессами (restart, reload, stop, логи).
 */
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const Redis = require('ioredis');
const pm2 = require('pm2');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// ==================== КОНФИГУРАЦИЯ ====================
const PORT = process.env.PORT || 3001;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const SCHEDULER_URL = process.env.SCHEDULER_URL || 'http://localhost:3002';

// ==================== ИНИЦИАЛИЗАЦИЯ ====================
const app = express();
const redis = new Redis(REDIS_URL);
app.use(cors());
app.use(express.json());

// Ключи Redis
const COORDS_KEY = 'satellite:coords';          // Текущие координаты спутника
const REF_KEY = 'satellite:ref_coords';         // Эталонные координаты
const SCHEDULER_RESTART_TYPE_KEY = 'scheduler:restart_type'; // Тип рестарта для планировщика

// ==================== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ====================

/** Возвращает текущее время по МСК в формате ISO-like для логов */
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

/** Устанавливает тип перезапуска для планировщика (hard или graceful) на 30 секунд */
async function setSchedulerRestartType(type) {
  await redis.setex(SCHEDULER_RESTART_TYPE_KEY, 30, type);
}

// ==================== РАБОТА С КООРДИНАТАМИ ====================
async function getCoords() {
  const data = await redis.get(COORDS_KEY);
  return data ? JSON.parse(data) : { x: 0, y: 0, z: 0 };
}

async function setCoords(coords) {
  await redis.set(COORDS_KEY, JSON.stringify(coords));
}

// Имитация дрейфа: каждые 500 мс случайно меняем координаты
let driftInterval = null;
function startDrift() {
  if (driftInterval) clearInterval(driftInterval);
  driftInterval = setInterval(async () => {
    try {
      const coords = await getCoords();
      coords.x += (Math.random() - 0.5) * 0.3;
      coords.y += (Math.random() - 0.5) * 0.3;
      coords.z += (Math.random() - 0.5) * 0.3;
      await setCoords(coords);
    } catch (err) {
      console.error(`[${getMskTime()}] [commander] Ошибка дрейфа: ${err.message}`);
    }
  }, 500);
}

// Имитация эталонной траектории (движение по эллипсу)
let refTrajectoryInterval = null;
let orbitAngle = 0;
function startReferenceTrajectory() {
  if (refTrajectoryInterval) clearInterval(refTrajectoryInterval);
  refTrajectoryInterval = setInterval(async () => {
    try {
      orbitAngle += 0.05;
      const radius = 15;
      const refX = Math.cos(orbitAngle) * radius;
      const refY = Math.sin(orbitAngle) * radius;
      const refZ = Math.sin(orbitAngle * 0.7) * 8;
      await redis.set(REF_KEY, JSON.stringify({ x: refX, y: refY, z: refZ }));
    } catch (err) {
      console.error(`[${getMskTime()}] [commander] Ошибка обновления эталона: ${err.message}`);
    }
  }, 2000);
}

// ==================== РАБОТА С PM2 ====================
/** Получить список всех процессов PM2 */
function pm2List() {
  return new Promise((resolve, reject) => {
    pm2.list((err, list) => {
      if (err) reject(err);
      else resolve(list);
    });
  });
}

/** Получить информацию о процессе по pm_id */
function pm2GetProcessById(pmId) {
  return new Promise((resolve, reject) => {
    pm2.describe(pmId, (err, list) => {
      if (err) reject(err);
      else if (!list || list.length === 0) reject(new Error(`Process ${pmId} not found`));
      else resolve(list[0]);
    });
  });
}

/** Перезапустить процесс по pm_id (жёсткий restart) */
function pm2RestartById(pmId) {
  return new Promise((resolve, reject) => {
    pm2.restart(pmId, (err, proc) => {
      if (err) reject(err);
      else resolve(proc);
    });
  });
}

/** Выполнить zero-downtime reload процесса */
function pm2ReloadById(pmId) {
  return new Promise((resolve, reject) => {
    pm2.reload(pmId, (err, proc) => {
      if (err) reject(err);
      else resolve(proc);
    });
  });
}

/** Остановить процесс */
function pm2StopById(pmId) {
  return new Promise((resolve, reject) => {
    pm2.stop(pmId, (err, proc) => {
      if (err) reject(err);
      else resolve(proc);
    });
  });
}

/** Получить последние строки логов процесса (из файлов PM2) */
async function getProcessLogs(pmId, lines = 30) {
  const proc = await pm2GetProcessById(pmId);
  const outPath = proc.pm2_env.pm_out_log_path;
  const errPath = proc.pm2_env.pm_err_log_path;

  async function readLastLines(filePath, n) {
    if (!fs.existsSync(filePath)) return [];
    return new Promise((res) => {
      const lines = [];
      const rl = readline.createInterface({
        input: fs.createReadStream(filePath),
        crlfDelay: Infinity
      });
      rl.on('line', (line) => {
        lines.push(line);
        if (lines.length > n) lines.shift();
      });
      rl.on('close', () => res(lines));
      rl.on('error', () => res([]));
    });
  }

  const [outLines, errLines] = await Promise.all([
    readLastLines(outPath, lines),
    readLastLines(errPath, lines)
  ]);
  const all = [
    ...outLines.map(l => `[OUT] ${l}`),
    ...errLines.map(l => `[ERR] ${l}`)
  ];
  return all;
}

// ==================== HTTP API ====================

/** Проверка доступности командного модуля */
app.get('/api/healthcheck', (req, res) => {
  console.log(`[${getMskTime()}] [commander] GET /api/healthcheck`);
  res.json({ status: 'ok', timestamp: Date.now() });
});

/** Получение текущих и эталонных координат + отклонение */
app.get('/api/coords', async (req, res) => {
  try {
    const coords = await getCoords();
    const ref = await redis.get(REF_KEY);
    const refCoords = ref ? JSON.parse(ref) : { x: 0, y: 0, z: 0 };
    const delta = {
      x: coords.x - refCoords.x,
      y: coords.y - refCoords.y,
      z: coords.z - refCoords.z
    };
    console.log(`[${getMskTime()}] [commander] GET /api/coords -> отклонение ${delta.x.toFixed(2)},${delta.y.toFixed(2)},${delta.z.toFixed(2)}`);
    res.json({ current: coords, reference: refCoords, delta });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Принудительная установка эталонных координат (для тестов) */
app.post('/api/reference', async (req, res) => {
  try {
    const { x, y, z } = req.body;
    if (x === undefined || y === undefined || z === undefined) {
      return res.status(400).json({ error: 'Need x,y,z' });
    }
    await redis.set(REF_KEY, JSON.stringify({ x, y, z }));
    console.log(`[${getMskTime()}] [commander] POST /api/reference -> (${x},${y},${z})`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Прокси к планировщику: список фото */
app.get('/api/photos/list', async (req, res) => {
  try {
    const response = await axios.get(`${SCHEDULER_URL}/api/photos/list`);
    res.json(response.data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

/** Прокси к планировщику: скачать фото */
app.get('/api/photos/get/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const response = await axios.get(`${SCHEDULER_URL}/api/photos/get/${id}`, { responseType: 'stream' });
    res.setHeader('Content-Type', response.headers['content-type']);
    response.data.pipe(res);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

/** Прокси к планировщику: удалить фото */
app.delete('/api/photos/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const response = await axios.delete(`${SCHEDULER_URL}/api/photos/${id}`);
    res.json(response.data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

/** Прокси к планировщику: список задач */
app.get('/api/tasks/list', async (req, res) => {
  try {
    const response = await axios.get(`${SCHEDULER_URL}/api/tasks/list`);
    res.json(response.data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

/** Прокси к планировщику: добавить задачу на съёмку */
app.put('/api/tasks/photo', async (req, res) => {
  try {
    const response = await axios.put(`${SCHEDULER_URL}/api/tasks/photo`);
    res.json(response.data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

/** Получить список всех PM2 процессов с метриками */
app.get('/api/processes', async (req, res) => {
  try {
    const list = await pm2List();
    const processes = list.map(p => ({
      name: p.name,
      pm_id: p.pm_id,
      status: p.pm2_env.status,
      uptime: p.pm2_env.pm_uptime,
      restart_count: p.pm2_env.restart_time,
      cpu: p.monit.cpu,
      memory: p.monit.memory
    }));
    res.json(processes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Жёсткий перезапуск процесса по pm_id */
app.post('/api/restart/id/:id', async (req, res) => {
  try {
    const pmId = parseInt(req.params.id);
    const proc = await pm2GetProcessById(pmId);
    if (proc.name === 'scheduler') {
      await setSchedulerRestartType('hard');
    }
    await pm2RestartById(pmId);
    console.log(`[${getMskTime()}] [commander] Restart process ${pmId} (${proc.name})`);
    res.json({ success: true, message: `Restarted process ${pmId}` });
  } catch (err) {
    console.error(`[${getMskTime()}] [commander] Ошибка restart: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

/** Zero-downtime reload процесса по pm_id */
app.post('/api/reload/id/:id', async (req, res) => {
  try {
    const pmId = parseInt(req.params.id);
    const proc = await pm2GetProcessById(pmId);
    if (proc.name === 'scheduler') {
      await setSchedulerRestartType('graceful');
    }
    await pm2ReloadById(pmId);
    console.log(`[${getMskTime()}] [commander] Reload process ${pmId}`);
    res.json({ success: true, message: `Reloaded process ${pmId}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Остановка процесса */
app.post('/api/stop/id/:id', async (req, res) => {
  try {
    const pmId = parseInt(req.params.id);
    await pm2StopById(pmId);
    console.log(`[${getMskTime()}] [commander] Stop process ${pmId}`);
    res.json({ success: true, message: `Stopped process ${pmId}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Получение последних строк логов процесса */
app.get('/api/logs/id/:id', async (req, res) => {
  try {
    const pmId = parseInt(req.params.id);
    const lines = parseInt(req.query.lines) || 30;
    const logs = await getProcessLogs(pmId, lines);
    res.json({ logs });
  } catch (err) {
    console.error(`[${getMskTime()}] [commander] Ошибка получения логов для pm_id ${pmId}:`, err);
    res.status(500).json({ error: err.message });
  }
});

/** Тестовый эндпоинт: принудительное завершение командного модуля */
app.post('/api/crash-commander', (req, res) => {
  console.error(`[${getMskTime()}] [commander] Принудительное завершение по запросу /api/crash-commander`);
  res.json({ success: true, message: 'Commander will crash now' });
  setTimeout(() => process.exit(1), 100);
});

/** Тестовый эндпоинт: установить флаг краха для модуля orientation */
app.post('/api/crash-orientation', async (req, res) => {
  try {
    await redis.set('orientation:crash', 'true');
    console.log(`[${getMskTime()}] [commander] Установлен ключ краша orientation`);
    res.json({ success: true, message: 'Orientation crash key set' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== GRACEFUL SHUTDOWN ====================
function gracefulShutdown() {
  console.log(`[${getMskTime()}] [commander] Получен сигнал завершения, закрываю сервер...`);
  if (driftInterval) clearInterval(driftInterval);
  if (refTrajectoryInterval) clearInterval(refTrajectoryInterval);
  redis.quit();
  server.close(() => {
    console.log(`[${getMskTime()}] [commander] HTTP сервер закрыт`);
    process.exit(0);
  });
}

// ==================== ЗАПУСК ====================
const server = app.listen(PORT, () => {
  console.log(`[${getMskTime()}] [commander] Запущен на порту ${PORT}`);
  startDrift();
  startReferenceTrajectory();
});

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);