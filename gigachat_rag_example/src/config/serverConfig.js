// Конфигурация сервера: Multer (загрузка файлов), парсинг тела запроса и раздача статики
import express from 'express';
import path from 'path';
import multer from 'multer';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Настройка хранилища Multer: сохраняем в папку uploads/ и добавляем уникальный суффикс
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'uploads/');
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

export const upload = multer({
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB лимит на размер файла
    }
});

export function serverConfig(app) {
    // Парсинг JSON и urlencoded-данных из запросов
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));

    // Раздача статических файлов (CSS/JS/изображения) из папки public
    app.use(express.static(path.join(__dirname, '..', 'public')));
}
