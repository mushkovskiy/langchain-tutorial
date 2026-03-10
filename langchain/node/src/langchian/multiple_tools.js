import dotenv from "dotenv";
import { Agent } from "node:https";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { TavilySearchResults } from "@langchain/community/tools/tavily_search";
import { PGVectorStore } from "@langchain/community/vectorstores/pgvector";
import { Document } from "langchain/document";
import { GigaChat, GigaChatEmbeddings } from "langchain-gigachat";
import { printMessages, printOneMessage } from "./message_formatter.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const httpsAgent = new Agent({
  rejectUnauthorized: false,
});

const model = new GigaChat({
  credentials: process.env.GIGACHAT_CREDENTIALS,
  httpsAgent,
  scope: "GIGACHAT_API_PERS",
  model: "GigaChat-2",
});

const embeddings = new GigaChatEmbeddings({
  credentials: process.env.GIGACHAT_CREDENTIALS,
  httpsAgent,
  scope: "GIGACHAT_API_PERS",
});
const COLLECTION_NAME = "assessment_embeddings";
const EMBEDDING_TABLE_NAME = "langchain_pg_embedding";
const COLLECTION_TABLE_NAME = "langchain_pg_collection";
const CONTEXT_FILE_PATH = path.join(__dirname, "..", "context", "chapter_1.tsv");
let ragStore = null;
let isContextLoadedToVectorDb = false;

const postgresConnectionOptions = {
  host: process.env.POSTGRES_HOST,
  port: Number(process.env.POSTGRES_PORT || 5432),
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
};

async function getRagVectorStore() {
  if (ragStore) {
    return ragStore;
  }

  ragStore = await PGVectorStore.initialize(embeddings, {
    postgresConnectionOptions,
    tableName: EMBEDDING_TABLE_NAME,
    collectionTableName: COLLECTION_TABLE_NAME,
    collectionName: COLLECTION_NAME,
  });

  await loadContextToVectorDb(ragStore);
  return ragStore;
}

async function loadContextToVectorDb(vectorStore) {
  if (isContextLoadedToVectorDb) {
    return;
  }

  const hasAnyDocuments = await hasDocumentsInCollection(vectorStore);
  if (hasAnyDocuments) {
    isContextLoadedToVectorDb = true;
    return;
  }

  const fileText = readFileSync(CONTEXT_FILE_PATH, "utf-8");
  const contextText = extractTextFromTsvLikeContent(fileText);
  if (!contextText) {
    return;
  }

  const chunks = chunkText(contextText, 1200, 200);
  if (chunks.length === 0) {
    return;
  }

  const docs = chunks.map((chunk, index) => new Document({
    pageContent: chunk,
    metadata: {
      source: "chapter_1.tsv",
      chunkIndex: index,
    },
  }));

  await vectorStore.addDocuments(docs);
  isContextLoadedToVectorDb = true;
}

async function hasDocumentsInCollection(vectorStore) {
  const query = `
    SELECT EXISTS (
      SELECT 1
      FROM ${EMBEDDING_TABLE_NAME} AS embedding
      INNER JOIN ${COLLECTION_TABLE_NAME} AS collection
        ON collection.uuid = embedding.collection_id
      WHERE collection.name = $1
      LIMIT 1
    ) AS has_documents;
  `;

  const result = await vectorStore.pool.query(query, [COLLECTION_NAME]);
  return Boolean(result.rows[0]?.has_documents);
}

function extractTextFromTsvLikeContent(content) {
  const lines = content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return "";
  }

  const hasTabSeparatedRows = lines.some((line) => line.includes("\t"));
  if (!hasTabSeparatedRows) {
    return lines.join("\n\n");
  }

  const normalized = [];
  for (const row of lines) {
    const columns = row
      .split("\t")
      .map((column) => column.trim())
      .filter(Boolean);

    if (columns.length === 0) {
      continue;
    }

    normalized.push(columns.join(" "));
  }

  return normalized.join("\n\n");
}

function chunkText(text, maxLen, overlap) {
  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split(/\n\n+/);
  const chunks = [];
  let buffer = "";

  for (const paragraph of paragraphs) {
    const piece = paragraph.trim();
    if (!piece) {
      continue;
    }

    if ((buffer + "\n\n" + piece).length <= maxLen) {
      buffer = buffer ? `${buffer}\n\n${piece}` : piece;
      continue;
    }

    if (buffer) {
      chunks.push(buffer);
    }

    if (piece.length > maxLen) {
      chunks.push(...splitByLength(piece, maxLen, overlap));
      buffer = "";
    } else {
      buffer = piece;
    }
  }

  if (buffer) {
    chunks.push(buffer);
  }

  const finalChunks = [];
  for (const chunk of chunks) {
    if (chunk.length <= maxLen) {
      finalChunks.push(chunk);
    } else {
      finalChunks.push(...splitByLength(chunk, maxLen, overlap));
    }
  }

  return finalChunks;
}

function splitByLength(text, maxLen, overlap) {
  const parts = [];
  let start = 0;

  while (start < text.length) {
    const end = Math.min(text.length, start + maxLen);
    parts.push(text.slice(start, end));

    if (end === text.length) {
      break;
    }

    start = Math.max(0, end - overlap);
  }

  return parts;
}

const search = new TavilySearchResults({ maxResults: 2, apiKey: process.env.TAVILY_API_KEY });

const add = tool(
  async ({ a, b }) => a + b,
  {
    name: "add",
    description: "Складывает два числа и возвращает сумму",
    schema: z.object({
      a: z.number().describe("Первое число"),
      b: z.number().describe("Второе число"),
    }),
  }
);

const multiply = tool(
  async ({ a, b }) => a * b,
  {
    name: "multiply",
    description: "Умножает два числа и возвращает произведение",
    schema: z.object({
      a: z.number().describe("Первое число"),
      b: z.number().describe("Второе число"),
    }),
  }
);

const getTodayDate = tool(
  async () => new Date().toISOString().slice(0, 10),
  {
    name: "get_today_date",
    description: "Инструмент для получения сегодняшней даты",
    schema: z.object({}),
  }
);

const getRandomNumber = tool(
  async () => Math.floor(Math.random() * 101),
  {
    name: "get_random_number",
    description: "Инструмент для получения случайного числа",
    schema: z.object({}),
  }
);

const queryRagVectorDb = tool(
  async ({ query }) => {
    const vectorStore = await getRagVectorStore();
    const retriever = vectorStore.asRetriever(6);
    const docs = await retriever.getRelevantDocuments(query);

    if (docs.length === 0) {
      return "В RAG-хранилище не найден релевантный контекст по запросу.";
    }

    const context = docs
      .map((doc, index) => `Фрагмент ${index + 1}:\n${doc.pageContent}`)
      .join("\n\n");

    const ragResponse = await model.invoke([
      new SystemMessage(
        [
          "Ты отвечаешь на вопрос на основе корпоративных документов.",
          "Используй только предоставленный контекст.",
          "Если данных недостаточно, явно скажи об этом.",
          "",
          `Контекст:\n${context}`,
        ].join("\n")
      ),
      new HumanMessage(query),
    ]);

    return String(ragResponse.content ?? "");
  },
  {
    name: "query_rag_vector_db",
    description: [
      "Инструмент для получения ответа на вопрос из RAG.",
      "Используй, когда нужно получить корпоративную информацию.",
      "Принимает строку с вопросом и возвращает ответ по релевантному контексту.",
    ].join(" "),
    schema: z.object({
      query: z.string().describe("Вопрос для поиска релевантного контекста в RAG"),
    }),
  }
);

const tools = [search, add, multiply, getTodayDate, getRandomNumber, queryRagVectorDb];
const toolNames = tools.map((currentTool) => currentTool.name);
const toolDescriptions = tools.map((currentTool) => `${currentTool.name}: ${currentTool.description}`);
const toolMap = Object.fromEntries(
  tools.map((currentTool) => [String(currentTool.name).toLowerCase(), currentTool])
);
const llmWithTools = model.bindTools(tools);

async function processWithTools(messages, maxIterations = 5, currentIteration = 0) {
  if (currentIteration >= maxIterations) {
    return llmWithTools.invoke(messages);
  }

  const response = await llmWithTools.invoke(messages);
  printOneMessage(response);

  if (!Array.isArray(response.tool_calls) || response.tool_calls.length === 0) {
    return response;
  }

  messages.push(response);

  for (const toolCall of response.tool_calls) {
    const selectedTool = toolMap[String(toolCall.name).toLowerCase()];
    if (!selectedTool) {
      continue;
    }

    const toolMessage = await selectedTool.invoke(toolCall);
    printOneMessage(toolMessage);
    messages.push(toolMessage);
  }

  return processWithTools(messages, maxIterations, currentIteration + 1);
}

async function main() {
  try {
    // const query = "Как звали тех кто сидел на скамейке на Патриарших прудах?";
    // const query = "Сколько будет 3 * 12? Какой сейчас год?";
    // const query = "В течение какого времени предоставляется доступ к учебным материалам?";
    // const query = "Сколько будет 3 * 12? Какой сейчас год? Сколько будет 11 + 49?";
    // const query = "Найди, какой сейчас год, умножь его на 3 и найди в интернете интересные факты о числе.";
    const query = "Ответь на вопрос: сколько будет (11 + 49) * 6? Используй предоставленные tools.";

    const systemPrompt = `
Ответь на данные вопросы настолько хорошо, насколько это возможно.
У тебя есть доступ к инструментам, которые помогут тебе ответить на вопрос.
${toolDescriptions.join("\n")}

Любое дествие, которое ты выполняешь, должно быть одним из ${toolNames.join(", ")}.
`;

    const initialMessages = [new SystemMessage(systemPrompt), new HumanMessage(query)];
    printMessages(initialMessages);
    await processWithTools(initialMessages);
  } finally {
    if (ragStore) {
      await ragStore.end();
      ragStore = null;
    }
  }
}

main().catch((error) => {
  console.error("Ошибка при выполнении multiple_tools.js:", error);
  process.exitCode = 1;
});
