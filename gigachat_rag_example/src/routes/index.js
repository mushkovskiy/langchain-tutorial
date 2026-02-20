// Основной роутер приложения:
// - Главная страница
// - Загрузка файлов и их индексация в RAG
// - Чат с GigaChat с использованием контекста
// - Просмотр и удаление загруженных файлов
import express from 'express';
import path from 'path';
import { upload } from '../config/serverConfig.js';
import { gigaChatClient } from '../utils/gigachat.js';
import { addFileToVectorStore, retrieveRelevant, removeFileFromVectorStore, resetVectorStore, rebuildVectorStoreFromTextFiles } from '../utils/vectorStore.js';
import fs from 'fs';
import { fileURLToPath } from 'url';

export const router = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Временное хранилище метаданных загруженных файлов в памяти процесса
const uploadedFiles = new Map();

// Маршрут для главной страницы
router.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'views', 'index.html'));
});

// Загрузка одного файла. Индексируем только текстовые форматы. Остальные просто храним.
router.post('/upload', upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Файл не был загружен' });
    }

    try {
        // Сохраняем метаданные файла для отображения и дальнейшего управления
        uploadedFiles.set(req.file.filename, {
            path: req.file.path,
            originalName: req.file.originalname,
            size: req.file.size,
            uploadedAt: new Date()
        });

        // Определяем, является ли файл текстовым для индексации в RAG
        const isText = (req.file.mimetype && req.file.mimetype.startsWith('text/')) || /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(req.file.originalname);
        if (isText) {
            // Читаем содержимое и отправляем на нарезку/индексацию
            const fileContent = fs.readFileSync(req.file.path, 'utf-8');
            await addFileToVectorStore({
                fileId: req.file.filename,
                originalName: req.file.originalname,
                content: fileContent
            });
        }

        res.json({
            message: isText ? 'Файл загружен, проиндексирован и готов для RAG' : 'Файл загружен, но не проиндексирован (поддерживаются только текстовые файлы)',
            filename: req.file.filename,
            originalName: req.file.originalname,
            size: req.file.size,
            indexed: !!isText
        });
    } catch (error) {
        res.status(500).json({ error: 'Ошибка при обработке файла: ' + error.message });
    }
});

// Чат: формируем RAG-контекст и отправляем запрос в GigaChat
router.post('/chat', async (req, res) => {
    const { message } = req.body;

    if (!message) {
        return res.status(400).json({ error: 'Сообщение не может быть пустым' });
    }

    try {
        // RAG: извлекаем топ-k релевантных фрагментов из индекса
        const topDocs = await retrieveRelevant(message, 6);

        // Формируем контекст для GigaChat
        const context = topDocs.length
            ? `Ниже приведены выдержки из базы знаний (могут быть неполными). Отвечай строго на их основе, ссылаясь на файл и номер фрагмента.
${topDocs.map(d => `— [${d.metadata.originalName} #${d.metadata.chunkIndex + 1}] ${d.text}`).join('\n\n')}`
            : '';

        // Формируем контент для пользователя
        const userContent = context
            ? `${context}\n\nВопрос пользователя: ${message}\n\nЕсли ответа нет в контексте, скажи, что в контексте нет информации.`
            : message;

        // Отправляем запрос в GigaChat
        const response = await gigaChatClient.chat({
            messages: [{ role: 'user', content: userContent }],
        });

        // Получаем ответ от GigaChat
        const aiResponse = response.choices[0]?.message.content || 'Не удалось получить ответ';

        // Возвращаем ответ пользователю
        res.json({
            response: aiResponse,
            contextUsed: uploadedFiles.size > 0
        });

    } catch (error) {
        console.error('Ошибка при обращении к GigaChat:', error);
        res.status(500).json({
            error: 'Ошибка при обработке запроса: ' + error.message
        });
    }
});

// Маршрут для получения списка загруженных файлов
router.get('/files', (req, res) => {
    // Получаем список загруженных файлов
    const files = Array.from(uploadedFiles.entries()).map(([filename, fileInfo]) => ({
        filename,
        originalName: fileInfo.originalName,
        size: fileInfo.size,
        uploadedAt: fileInfo.uploadedAt
    }));

    res.json({ files });
});

// Удаление файла: удаляем физически и пересобираем/сбрасываем индекс
router.delete('/files/:filename', async (req, res) => {
    const { filename } = req.params;

    if (uploadedFiles.has(filename)) {
        const fileInfo = uploadedFiles.get(filename);

        try {
            fs.unlinkSync(fileInfo.path);
        } catch (error) {
            console.error('Ошибка при удалении файла:', error);
        }

        // Удаляем из векторного хранилища и памяти
        removeFileFromVectorStore(filename);
        uploadedFiles.delete(filename);

        // Пересобираем индекс из оставшихся текстовых файлов (если есть)
        const remaining = [];
        for (const [fid, info] of uploadedFiles.entries()) {
            const isText = (info.originalName && /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(info.originalName));
            if (!isText) continue;
            try {
                const content = fs.readFileSync(info.path, 'utf-8');
                remaining.push({ fileId: fid, originalName: info.originalName, content });
            } catch { }
        }
        if (remaining.length > 0) {
            await rebuildVectorStoreFromTextFiles(remaining);
        } else {
            resetVectorStore();
        }

        res.json({ message: 'Файл успешно удален' });
    } else {
        res.status(404).json({ error: 'Файл не найден' });
    }
});