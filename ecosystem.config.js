/**
 * PM2 конфигурация для всех модулей спутника.
 * Задаёт параметры запуска, перезапусков, переменные окружения.
 */
module.exports = {
  apps: [
    {
      name: 'orientation',            // Модуль ориентации (2 кластера)
      script: './modules/orientation.js',
      instances: 2,                   // Два экземпляра для отказоустойчивости
      exec_mode: 'cluster',
      autorestart: true,              // Автоматический перезапуск при падении
      max_restarts: 5,               // Максимум перезапусков перед переходом в errored
      min_uptime: 500,               // Минимальное время работы для сброса счётчика
      kill_timeout: 5000,            // Время на graceful shutdown
      max_memory_restart: '200M',    // Перезапуск при превышении памяти
      env: {
        REDIS_URL: 'redis://localhost:6379',
        NODE_ENV: 'production'
      }
    },
    {
      name: 'commander',              // Командный модуль (HTTP API)
      script: './modules/commander.js',
      instances: 1,
      kill_timeout: 5000,
      max_restarts: 5,
      min_uptime: 1000,
      max_memory_restart: '200M',
      env: {
        PORT: 3001,
        REDIS_URL: 'redis://localhost:6379',
        SCHEDULER_URL: 'http://localhost:3002',
        NODE_ENV: 'production'
      }
    },
    {
      name: 'scheduler',              // Планировщик фотосъёмки
      script: './modules/scheduler.js',
      instances: 1,
      exec_mode: 'fork',
      shutdown_with_message: true,   // Позволяет принимать сообщение 'shutdown' для graceful reload
      kill_timeout: 10000,
      listen_timeout: 5000,
      max_memory_restart: '200M',
      env: {
        PORT: 3002,
        REDIS_URL: 'redis://localhost:6379',
        PHOTOS_DIR: './photos',
        MAX_PHOTOS: 5,
        NODE_ENV: 'production'
      }
    },
    {
      name: 'gateway',                // Наземный шлюз (раздача статики)
      script: './modules/gateway.js',
      instances: 1,
      kill_timeout: 2000,
      env: {
        PORT: 3000,
        STATIC_DIR: './public',
        NODE_ENV: 'production'
      }
    }
  ]
};