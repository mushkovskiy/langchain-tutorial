// Сервер приложения: инициализация Express, загрузка .env, базовая конфигурация и маршруты
// Важно: индекс RAG хранится в памяти процесса. При перезапуске будет потерян.
import express from 'express';
import dotenv from 'dotenv';
import { serverConfig } from './config/serverConfig.js';
import { router } from './routes/index.js';

// Загружаем переменные окружения из .env файла
dotenv.config();

const app = express();
const PORT = process.env.PORT ?? 3000;

// Подключаем middleware и статику (см. config/serverConfig.js)
serverConfig(app);

// Основной роутер приложения (страница, загрузка, чат, файлы)
app.use('/', router);

app.listen(PORT, () => {
    // Базовая диагностическая информация при старте
    console.log(`Сервер запущен на порту: ${PORT}`);
    console.log(`Откройте http://localhost:${PORT} в браузере`);
    console.log(`GigaChat API: ${process.env.GIGACHAT_API_KEY ? 'Настроен' : 'Не настроен'}`);
});
