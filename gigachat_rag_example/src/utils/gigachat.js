// Клиент GigaChat и HTTPS-настройки
// ВНИМАНИЕ: rejectUnauthorized=false предназначен для специфических окружений.
// Для продакшена используйте проверку сертификатов по умолчанию.
import GigaChat from 'gigachat';
import { Agent } from 'node:https';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'url';

// Получаем путь к текущему файлу и директории
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Загружаем переменные окружения из корня проекта
dotenv.config({ path: path.join(__dirname, '../../.env') });

// HTTPS-агент. Включенная опция rejectUnauthorized=false отключает проверку TLS-сертификата
export const httpsAgent = new Agent({
    rejectUnauthorized: false,
});

// Клиент GigaChat. Таймаут — 600с, модель — 'GigaChat'
export const gigaChatClient = new GigaChat({
    timeout: 600,
    model: 'GigaChat-2',
    credentials: process.env.GIGACHAT_API_KEY,
    httpsAgent,
});
