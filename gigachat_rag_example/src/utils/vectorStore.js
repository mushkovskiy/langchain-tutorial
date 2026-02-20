// Векторное хранилище и RAG-утилиты
// - Адаптер эмбеддингов GigaChat под интерфейс LangChain
// - Памятный MemoryVectorStore (в ОЗУ)
// - Операции: добавление файла, поиск релевантных фрагментов, пересборка индекса
// Ограничения: удаление по ID не поддерживается (пересборка/сброс), индекс теряется при перезапуске процесса.
import { gigaChatClient } from './gigachat.js';
import { MemoryVectorStore } from 'langchain/vectorstores/memory';
import { Document } from 'langchain/document';

// Адаптер эмбеддингов GigaChat под интерфейс LangChain
// {
//     "object": "list",
//     "data": [
//       {
//         "object": "embedding",
//         "index": 0,
//         "embedding": [0.0123, -0.98, 0.33, ...]  
//       },
//       {
//         "object": "embedding",
//         "index": 1,
//         "embedding": [0.45, -0.11, 1.02, ...]
//       }
//     ],
//     "model": "GigaChat-Embedding",
//     "usage": {
//       "prompt_tokens": 25,
//       "total_tokens": 25
//     }
//   }

// await embeddings.embedDocuments(["Привет", "Как дела?"]);
// [
//     [0.0123, -0.98, 0.33, ...],   // эмбеддинг для "Привет"
//     [0.45, -0.11, 1.02, ...]      // эмбеддинг для "Как дела?"
// ]
  
  
class GigaChatEmbeddingsAdapter {
    async embedDocuments(texts) {
        const response = await gigaChatClient.embeddings(texts);
        return response.data.map(item => item.embedding);
    }
    async embedQuery(text) {
        const response = await gigaChatClient.embeddings([text]);
        return response.data[0].embedding;
    }
}

const embeddings = new GigaChatEmbeddingsAdapter();

// Текущее векторное хранилище в памяти процесса
let store = null; // MemoryVectorStore в ОЗУ

// Соответствие fileId -> список сформированных docId (для служебных задач)
const fileIdToDocIds = new Map();

// Функция для сброса векторного хранилища
export function resetVectorStore() {
    store = null;
    fileIdToDocIds.clear();
}

// Функция для добавления файла в векторное хранилище
export async function addFileToVectorStore(params) {
    const { fileId, originalName, content } = params;
    if (!content || typeof content !== 'string') return [];

    // Нарезаем текст на фрагменты с overlap, добавляем метаданные
    const chunks = chunkText(content, 1200, 200);
    const docs = chunks.map((c, i) => new Document({
        pageContent: c,
        metadata: { fileId, originalName, chunkIndex: i }
    }));

    // Если векторное хранилище не инициализировано, инициализируем его
    // {
    //     documents: [doc0, doc1, doc2, ...],
    //     vectors: [
    //       [0.01, -0.3, 0.5, ...],  // эмбеддинг для doc0.pageContent
    //       [0.12,  0.8, -0.1, ...], // эмбеддинг для doc1.pageContent
    //       ...
    //     ],
    //   }
    
    if (!store) {
        store = await MemoryVectorStore.fromDocuments(docs, embeddings);
        const ids = docs.map((_, i) => `${fileId}:${i}`);
        fileIdToDocIds.set(fileId, ids);
        return ids;
    }

    // MemoryVectorStore не хранит ID — эмулируем индексацию дозаписью
    await store.addDocuments(docs);
    const startIndex = (fileIdToDocIds.get(fileId)?.length || 0);
    const ids = docs.map((_, i) => `${fileId}:${startIndex + i}`);
    fileIdToDocIds.set(fileId, ids);
    return ids;
}

// Функция для поиска релевантных фрагментов
export async function retrieveRelevant(query, k = 6) {
    if (!store) return [];
    // Создаем retriever для поиска релевантных фрагментов
    const retriever = store.asRetriever(k);
    // Получаем релевантные фрагменты
    const docs = await retriever.getRelevantDocuments(query);
    // Возвращаем унифицированный формат
    return docs.map(d => ({
        text: d.pageContent,
        metadata: d.metadata || {}
    }));
}

// Функция для удаления файла из векторного хранилища
export function removeFileFromVectorStore(fileId) {
    // MemoryVectorStore не поддерживает удаление по ID
    // Выполним полную пересборку/сброс, исключив документы файла
    if (!store) return;
    if (!fileIdToDocIds.has(fileId)) return;
    fileIdToDocIds.delete(fileId);
    // Перечитывать исходные тексты негде — выполняем сброс индекса.
    store = null;
}

// Функция для пересборки векторного хранилища из текстовых файлов
export async function rebuildVectorStoreFromTextFiles(files) {
    // files: Array<{ fileId: string, originalName: string, content: string }>
    const docs = [];
    for (const f of files) {
        const chunks = chunkText(f.content, 1200, 200);
        for (let i = 0; i < chunks.length; i++) {
            docs.push(new Document({
                pageContent: chunks[i],
                metadata: { fileId: f.fileId, originalName: f.originalName, chunkIndex: i }
            }));
        }
    }
    if (docs.length === 0) {
        resetVectorStore();
        return;
    }
    store = await MemoryVectorStore.fromDocuments(docs, embeddings);
}

// Функция для нарезания текста на фрагменты с overlap
function chunkText(text, maxLen, overlap) {
    // Нормализуем переносы строк и режем по абзацам, затем по длине с overlap
    const normalized = text.replace(/\r\n/g, '\n');
    const paragraphs = normalized.split(/\n\n+/);
    const chunks = [];
    let buffer = '';

    for (const p of paragraphs) {
        const piece = p.trim();
        if (!piece) continue;
        if ((buffer + '\n\n' + piece).length <= maxLen) {
            buffer = buffer ? buffer + '\n\n' + piece : piece;
            continue;
        }
        if (buffer) chunks.push(buffer);
        // Если абзац очень большой — нарезаем дополнительно
        if (piece.length > maxLen) {
            const parts = splitByLength(piece, maxLen, overlap);
            chunks.push(...parts);
            buffer = '';
        } else {
            buffer = piece;
        }
    }
    if (buffer) chunks.push(buffer);

    // Доводим чанки до нужной длины с overlap при необходимости
    const finalChunks = [];
    for (const c of chunks) {
        if (c.length <= maxLen) {
            finalChunks.push(c);
        } else {
            finalChunks.push(...splitByLength(c, maxLen, overlap));
        }
    }
    return finalChunks;
}

// Функция для нарезания текста на отрезки с заданным overlap
function splitByLength(text, maxLen, overlap) {
    // Последовательное нарезание строки на отрезки с заданным overlap
    const res = [];
    let start = 0;
    while (start < text.length) {
        const end = Math.min(text.length, start + maxLen);
        res.push(text.slice(start, end));
        if (end === text.length) break;
        start = end - overlap;
        if (start < 0) start = 0;
    }
    return res;
}


