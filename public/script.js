/**
 * Клиентская часть пульта оператора.
 * Обращается к командному модулю (commander) по HTTP.
 * Реализует: 
 * - отображение координат и отклонения (с цветовой индикацией)
 * - список PM2 процессов с автообновлением
 * - отправку команд
 * - управление фотосъёмкой (очередь, список фото)
 * - управление процессами (restart/reload/stop) и просмотр логов
 */

// ==================== КОНФИГУРАЦИЯ ====================
const API_BASE = 'http://localhost:3001';   // Адрес командного модуля
const THRESHOLD = 5.0;                     // Порог отклонения для предупреждения

// Глобальные переменные
let refreshInterval = null;                 // Интервал обновления статуса
let logsAutoRefreshInterval = null;         // Интервал автообновления логов
let currentLogPmId = null;                 // ID процесса, чьи логи отображаются
let previousRestartCounts = {};             // Счётчики рестартов для уведомлений
let previousProcessStatuses = {};           // Статусы процессов для уведомлений

// ==================== DOM ЭЛЕМЕНТЫ ====================
const connectionStatusSpan = document.getElementById('connectionStatus');
const coordsBox = document.getElementById('coordsBox');
const coordXSpan = document.getElementById('coordX');
const coordYSpan = document.getElementById('coordY');
const coordZSpan = document.getElementById('coordZ');
const deltaXSpan = document.getElementById('deltaX');
const deltaYSpan = document.getElementById('deltaY');
const deltaZSpan = document.getElementById('deltaZ');
const warningMsgDiv = document.getElementById('warningMsg');
const processesBody = document.getElementById('processesBody');
const commandSelect = document.getElementById('commandSelect');
const commandInput = document.getElementById('commandInput');
const sendCommandBtn = document.getElementById('sendCommandBtn');
const commandResponse = document.getElementById('commandResponse');
const takePhotoBtn = document.getElementById('takePhotoBtn');
const tasksCountSpan = document.getElementById('tasksCount');
const tasksListDiv = document.getElementById('tasksList');
const photosCountSpan = document.getElementById('photosCount');
const photosListDiv = document.getElementById('photosList');
const processSelect = document.getElementById('processSelect');
const restartProcessBtn = document.getElementById('restartProcessBtn');
const reloadProcessBtn = document.getElementById('reloadProcessBtn');
const stopProcessBtn = document.getElementById('stopProcessBtn');
const getLogsBtn = document.getElementById('getLogsBtn');
const actionResponse = document.getElementById('actionResponse');
const logsOut = document.getElementById('logsOut');
const logsErr = document.getElementById('logsErr');

// Модальное окно
const modal = document.getElementById('modal');
const modalImg = document.getElementById('modalImg');
const modalCaption = document.getElementById('modalCaption');
const closeModal = document.getElementsByClassName('close')[0];

// ==================== ПЕРЕКЛЮЧЕНИЕ ВКЛАДОК ====================
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tabId = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${tabId}`).classList.add('active');
    // Останавливаем автообновление логов при уходе с вкладки управления
    if (tabId !== 'control' && logsAutoRefreshInterval) {
      clearInterval(logsAutoRefreshInterval);
      logsAutoRefreshInterval = null;
    }
  });
});

// ==================== ОБЩИЕ УТИЛИТЫ ====================

/** Универсальная функция для вызова API командного модуля */
async function apiCall(method, path, body = null) {
  const url = `${API_BASE}${path}`;
  const options = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) options.body = JSON.stringify(body);
  try {
    const response = await fetch(url, options);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`HTTP ${response.status}: ${text}`);
    }
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return await response.json();
    } else {
      return await response.text();
    }
  } catch (err) {
    console.error('API call failed:', err);
    throw err;
  }
}

/** Показывает временное уведомление (зелёное – успех, красное – ошибка) */
function showNotification(message, isError = false) {
  const notif = document.createElement('div');
  notif.textContent = message;
  notif.style.position = 'fixed';
  notif.style.bottom = '20px';
  notif.style.right = '20px';
  notif.style.backgroundColor = isError ? '#e74c3c' : '#2ecc71';
  notif.style.color = 'white';
  notif.style.padding = '10px 20px';
  notif.style.borderRadius = '8px';
  notif.style.zIndex = '9999';
  notif.style.fontSize = '14px';
  notif.style.boxShadow = '0 2px 10px rgba(0,0,0,0.3)';
  document.body.appendChild(notif);
  setTimeout(() => notif.remove(), 4000);
}

// ==================== ОБНОВЛЕНИЕ СОСТОЯНИЯ (координаты, процессы) ====================

/** Обновляет координаты, отклонение, цветовую индикацию и список процессов */
async function updateStatus() {
  let processes = [];

  // 1) Проверка связи и получение координат
  try {
    const health = await apiCall('GET', '/api/healthcheck');
    connectionStatusSpan.innerHTML = '● Связь: установлена';
    connectionStatusSpan.style.color = '#2ecc71';

    const coordsData = await apiCall('GET', '/api/coords');
    const cur = coordsData.current;
    const delta = coordsData.delta;
    coordXSpan.textContent = cur.x.toFixed(2);
    coordYSpan.textContent = cur.y.toFixed(2);
    coordZSpan.textContent = cur.z.toFixed(2);
    deltaXSpan.textContent = delta.x.toFixed(2);
    deltaYSpan.textContent = delta.y.toFixed(2);
    deltaZSpan.textContent = delta.z.toFixed(2);

    // Цветовая индикация и предупреждение
    const isDeviation = Math.abs(delta.x) > THRESHOLD || Math.abs(delta.y) > THRESHOLD || Math.abs(delta.z) > THRESHOLD;
    if (isDeviation) {
      coordsBox.classList.remove('green');
      coordsBox.classList.add('red');
      warningMsgDiv.classList.remove('hidden');
    } else {
      coordsBox.classList.remove('red');
      coordsBox.classList.add('green');
      warningMsgDiv.classList.add('hidden');
    }
  } catch (err) {
    connectionStatusSpan.innerHTML = '● Связь: потеряна';
    connectionStatusSpan.style.color = '#e74c3c';
    console.error('Update status error:', err);
    showNotification('Потеря связи с командным модулем спутника', true);
  }

  // 2) Получение списка процессов PM2 через commander
  try {
    processes = await apiCall('GET', '/api/processes');
    processesBody.innerHTML = '';
    processes.forEach(p => {
      const row = processesBody.insertRow();
      let cell = row.insertCell(0);
      cell.style.textAlign = "left";
      // Для orientation добавляем номер экземпляра
      cell.textContent = p.name + (p.name === 'orientation' ? `-${p.pm_id}` : '');
      row.insertCell(1).textContent = p.status;
      const uptimeSec = p.uptime ? (Date.now() - p.uptime) / 1000 : 0;
      row.insertCell(2).textContent = (uptimeSec > 0 ? uptimeSec.toFixed(0) : '0') + "с";
      row.insertCell(3).textContent = p.restart_count;
      row.insertCell(4).textContent = (p.cpu ? p.cpu.toFixed(1) : '0') + "%";
      row.insertCell(5).textContent = (p.memory ? (p.memory / 1048576).toFixed(1) : '0');

      // Уведомление о перезапуске, если счётчик увеличился
      const key = `${p.name}_${p.pm_id}`;
      const prevRestart = previousRestartCounts[key] || 0;
      if (p.restart_count > prevRestart) {
        let displayName = p.name;
        if (p.name === 'orientation') displayName = `orientation-${p.pm_id}`;
        else if (p.name === 'commander') displayName = 'commander';
        else displayName = p.name;
        showNotification(`Модуль ${displayName} перезапущен (рестартов: ${p.restart_count})`);
      }
      previousRestartCounts[key] = p.restart_count;
    });
  } catch (err) {
    console.error('Failed to fetch processes:', err);
    showNotification('Не удалось получить список процессов: возможно, командный модуль недоступен', true);
  }

  // 3) Обновление выпадающего списка процессов для управления
  const currentSelection = processSelect.value;
  processSelect.innerHTML = '';
  processes.forEach(p => {
    const option = document.createElement('option');
    const displayName = p.name + (p.name === 'orientation' ? `-${p.pm_id}` : '');
    option.value = p.pm_id;
    option.textContent = `${displayName} (${p.status})`;
    processSelect.appendChild(option);
  });
  if (currentSelection && [...processSelect.options].some(opt => opt.value === currentSelection)) {
    processSelect.value = currentSelection;
  }
}

// ==================== ОБНОВЛЕНИЕ ДАННЫХ ФОТОСЪЁМКИ ====================

/** Получает очередь задач и список фото, отображает их */
async function updatePhotoData() {
  try {
    // Задачи
    const tasksResp = await apiCall('GET', '/api/tasks/list');
    const tasks = tasksResp.tasks || [];
    tasksCountSpan.textContent = tasks.length;
    if (tasks.length === 0) {
      tasksListDiv.innerHTML = 'Нет задач в очереди';
    } else {
      const ul = document.createElement('ul');
      tasks.forEach(task => {
        const li = document.createElement('li');
        li.textContent = `ID: ${task.id}  (создана: ${new Date(task.createdAt).toLocaleTimeString()})`;
        ul.appendChild(li);
      });
      tasksListDiv.innerHTML = '';
      tasksListDiv.appendChild(ul);
    }

    // Фото
    const photosResp = await apiCall('GET', '/api/photos/list');
    const photos = photosResp.photos || [];
    const maxPhotos = photosResp.maxPhotos || 5;
    photosCountSpan.textContent = `${photos.length} / ${maxPhotos}`;

    photosListDiv.innerHTML = '';
    if (photos.length === 0) {
      photosListDiv.innerHTML = '<div>Нет фото на борту</div>';
    } else {
      photos.forEach(photo => {
        const card = document.createElement('div');
        card.className = 'photo-card';
        const img = document.createElement('img');
        img.src = `${API_BASE}/api/photos/get/${photo.id}`;
        img.alt = `Фото ${photo.id}`;
        img.style.cursor = 'pointer';
        img.addEventListener('click', () => openModal(img.src, photo.filename));
        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'photo-actions';
        const downloadBtn = document.createElement('button');
        downloadBtn.textContent = 'Скачать';
        downloadBtn.onclick = (e) => {
          e.stopPropagation();
          downloadPhoto(photo.id, photo.filename);
        };
        const deleteBtn = document.createElement('button');
        deleteBtn.textContent = 'Удалить';
        deleteBtn.onclick = async (e) => {
          e.stopPropagation();
          await apiCall('DELETE', `/api/photos/${photo.id}`);
          updatePhotoData(); // Обновляем после удаления
        };
        actionsDiv.appendChild(downloadBtn);
        actionsDiv.appendChild(deleteBtn);
        card.appendChild(img);
        card.appendChild(actionsDiv);
        photosListDiv.appendChild(card);
      });
    }
  } catch (err) {
    console.error('Update photo data error:', err);
  }
}

// ==================== МОДАЛЬНОЕ ОКНО ДЛЯ ФОТО ====================
function openModal(imgSrc, caption) {
  modal.style.display = 'flex';
  modalImg.src = imgSrc;
  modalCaption.textContent = caption;
}
closeModal.onclick = () => modal.style.display = 'none';
window.onclick = (event) => { if (event.target === modal) modal.style.display = 'none'; };

function downloadPhoto(photoId, filename) {
  fetch(`${API_BASE}/api/photos/get/${photoId}`)
    .then(res => res.blob())
    .then(blob => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    })
    .catch(err => console.error('Download error:', err));
}

// ==================== ОТПРАВКА ПРОИЗВОЛЬНЫХ КОМАНД ====================
commandSelect.addEventListener('change', () => {
  commandInput.value = commandSelect.value;
});

sendCommandBtn.onclick = async () => {
  let cmd = commandInput.value.trim();
  if (!cmd) {
    commandResponse.textContent = 'Введите команду';
    return;
  }
  commandResponse.textContent = 'Отправка...';
  try {
    const parts = cmd.split(' ');
    const method = parts[0];
    let path = parts.slice(1).join(' ');
    if (!path.startsWith('/')) path = '/' + path;
    const resp = await apiCall(method, path);
    commandResponse.textContent = typeof resp === 'object' ? JSON.stringify(resp, null, 2) : resp;
  } catch (err) {
    commandResponse.textContent = `Ошибка: ${err.message}`;
  }
};

// ==================== ФОТОСЪЁМКА ====================
takePhotoBtn.onclick = async () => {
  try {
    const resp = await apiCall('PUT', '/api/tasks/photo');
    commandResponse.textContent = JSON.stringify(resp, null, 2);
    updatePhotoData();
  } catch (err) {
    commandResponse.textContent = `Ошибка: ${err.message}`;
  }
};

// ==================== УПРАВЛЕНИЕ ПРОЦЕССАМИ ====================
restartProcessBtn.onclick = async () => {
  const pmId = processSelect.value;
  if (!pmId) {
    actionResponse.textContent = 'Выберите процесс';
    return;
  }
  try {
    const resp = await apiCall('POST', `/api/restart/id/${pmId}`);
    actionResponse.textContent = JSON.stringify(resp);
    showNotification(`Перезапуск процесса ${pmId} выполнен`);
    setTimeout(updateStatus, 1000);
  } catch (err) {
    actionResponse.textContent = `Ошибка: ${err.message}`;
  }
};

reloadProcessBtn.onclick = async () => {
  const pmId = processSelect.value;
  if (!pmId) {
    actionResponse.textContent = 'Выберите процесс';
    return;
  }
  try {
    const resp = await apiCall('POST', `/api/reload/id/${pmId}`);
    actionResponse.textContent = JSON.stringify(resp);
    showNotification(`Zero-downtime reload для процесса ${pmId} выполнен`);
    setTimeout(updateStatus, 2000);
  } catch (err) {
    actionResponse.textContent = `Ошибка: ${err.message}`;
  }
};

stopProcessBtn.onclick = async () => {
  const pmId = processSelect.value;
  if (!pmId) {
    actionResponse.textContent = 'Выберите процесс';
    return;
  }
  try {
    const resp = await apiCall('POST', `/api/stop/id/${pmId}`);
    actionResponse.textContent = JSON.stringify(resp);
    showNotification(`Остановка процесса ${pmId} выполнена`);
    setTimeout(updateStatus, 1000);
  } catch (err) {
    actionResponse.textContent = `Ошибка: ${err.message}`;
  }
};

// ==================== ЛОГИ ПРОЦЕССОВ (с автообновлением) ====================
getLogsBtn.onclick = async () => {
  const pmId = processSelect.value;
  if (!pmId) {
    actionResponse.textContent = 'Выберите процесс';
    logsOut.textContent = '';
    logsErr.textContent = '';
    return;
  }
  currentLogPmId = pmId;
  actionResponse.textContent = `Загружаем логи для процесса ${pmId}...`;
  if (logsAutoRefreshInterval) clearInterval(logsAutoRefreshInterval);

  const fetchLogs = async () => {
    try {
      const resp = await apiCall('GET', `/api/logs/id/${currentLogPmId}`);
      if (resp.logs && resp.logs.length) {
        const outLines = [];
        const errLines = [];
        resp.logs.forEach(line => {
          if (line.startsWith('[OUT]')) outLines.push(line.substring(5).trim());
          else if (line.startsWith('[ERR]')) errLines.push(line.substring(5).trim());
          else outLines.push(line);
        });
        logsOut.textContent = outLines.join('\n') || '(нет логов OUT)';
        logsErr.textContent = errLines.join('\n') || '(нет логов ERR)';
        logsOut.scrollTop = logsOut.scrollHeight;
        logsErr.scrollTop = logsErr.scrollHeight;
        actionResponse.textContent = `Логи для процесса ${currentLogPmId} обновлены (${new Date().toLocaleTimeString()})`;
      } else {
        logsOut.textContent = '(логов нет или файлы не найдены)';
        logsErr.textContent = '';
        actionResponse.textContent = `Нет логов для процесса ${currentLogPmId}`;
      }
    } catch (err) {
      logsOut.textContent = `Ошибка: ${err.message}`;
      logsErr.textContent = '';
      actionResponse.textContent = `Ошибка загрузки логов: ${err.message}`;
    }
  };
  await fetchLogs();
  // Автообновление каждые 3 секунды, только если мы на вкладке управления
  logsAutoRefreshInterval = setInterval(() => {
    const activeTab = document.querySelector('.tab-content.active')?.id;
    if (activeTab === 'tab-control' && currentLogPmId === pmId) {
      fetchLogs();
    }
  }, 3000);
};

// При смене выбранного процесса останавливаем автообновление логов
processSelect.addEventListener('change', () => {
  if (logsAutoRefreshInterval) {
    clearInterval(logsAutoRefreshInterval);
    logsAutoRefreshInterval = null;
  }
  logsOut.textContent = '(выберите процесс и нажмите "Получить логи")';
  logsErr.textContent = '';
  currentLogPmId = null;
  actionResponse.textContent = 'Выбор процесса изменён, автообновление логов остановлено.';
});

// ==================== МОНИТОРИНГ СОСТОЯНИЯ COMMANDER ====================
let commanderWasDown = false;
let lastCommanderRestartCount = 0;

async function checkCommanderHealth() {
  try {
    const processes = await apiCall('GET', '/api/processes');
    const commanderProc = processes.find(p => p.name === 'commander');
    if (commanderProc) {
      if (commanderWasDown) {
        showNotification(`Commander восстановлен! Рестартов: ${commanderProc.restart_count}`);
        commanderWasDown = false;
      }
      if (commanderProc.restart_count > lastCommanderRestartCount) {
        showNotification(`Commander перезапущен (рестартов: ${commanderProc.restart_count})`);
      }
      lastCommanderRestartCount = commanderProc.restart_count;
    }
  } catch (err) {
    if (!commanderWasDown) {
      showNotification('Commander недоступен!', true);
      commanderWasDown = true;
    }
  }
}

// ==================== ИНИЦИАЛИЗАЦИЯ ====================
async function init() {
  await updateStatus();
  await updatePhotoData();
  refreshInterval = setInterval(() => {
    updateStatus();
    updatePhotoData();
    checkCommanderHealth();
  }, 2000);
}

init();