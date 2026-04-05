/**
 * Учебный пример: условный граф LangGraph
 * Демонстрирует условные переходы, классификацию запросов, обработку ошибок и fallback.
 * Запуск: node index.js [ "ваш запрос" ] — без аргумента выполняются тестовые запросы.
 */

import { StateGraph, START, END, Annotation, messagesStateReducer } from "@langchain/langgraph";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import dotenv from "dotenv";
import path from "path";
import { Agent } from "node:https";
import { fileURLToPath } from "url";
import { GigaChat } from "langchain-gigachat";
import { drawGraph } from "./render_graph.js";

const httpsAgent = new Agent({
  rejectUnauthorized: false,
});

// Определяем __dirname для ES-модулей и подгружаем .env из родительской папки
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

// --- Схема состояния графа (Annotation) ---
// Все узлы читают и возвращают обновления этого состояния
const ConditionalGraphState = Annotation.Root({
  userQuery: Annotation({ default: () => "", reducer: (_, next) => next }),
  response: Annotation({ default: () => "", reducer: (_, next) => next }),
  messages: Annotation({ default: () => [], reducer: messagesStateReducer }),
  queryType: Annotation({ default: () => "", reducer: (_, next) => next }),
  confidence: Annotation({ default: () => 0, reducer: (_, next) => next }),
  error: Annotation({ default: () => null, reducer: (_, next) => next }),
  retryCount: Annotation({ default: () => 0, reducer: (_, next) => next }),
  fallbackUsed: Annotation({ default: () => false, reducer: (_, next) => next }),
  nextStep: Annotation({ default: () => "", reducer: (_, next) => next }),
  metadata: Annotation({ default: () => ({}), reducer: (prev, next) => ({ ...prev, ...next }) }),
});

// --- Узел: валидация и классификация запроса ---
// Определяет queryType (simple | complex | error | normal) и confidence без вызова API
async function validateQuery(state) {
  console.log("🔍 Валидирую запрос:", state.userQuery);

  const query = state.userQuery.toLowerCase();

  // Короткие общие вопросы — простой тип
  if (query.length < 50 && (
    query.includes("что такое") ||
    query.includes("кто такой") ||
    query.includes("как называется")
  )) {
    console.log("✅ Простой запрос");
    return {
      ...state,
      queryType: "simple",
      confidence: 0.9
    };
  }

  // Длинные или аналитические запросы — сложный тип
  if (query.length > 100 || (
    query.includes("анализ") ||
    query.includes("сравни") ||
    query.includes("объясни подробно")
  )) {
    console.log("🔍 Сложный запрос");
    return {
      ...state,
      queryType: "complex",
      confidence: 0.7
    };
  }

  // Упоминание ошибок/проблем — тип error (можно направить в fallback)
  if (query.includes("ошибка") || query.includes("проблема") || query.includes("не работает")) {
    console.log("⚠️ Запрос с проблемой");
    return {
      ...state,
      queryType: "error",
      confidence: 0.5
    };
  }

  // Остальное — обычный запрос
  console.log("📝 Обычный запрос");
  return {
    ...state,
    queryType: "normal",
    confidence: 0.8
  };
}

// --- Узел: обработка простых запросов (GigaChat API) ---
// Низкая температура, мало токенов — быстрый краткий ответ
async function processSimpleQuery(state) {
  console.log("⚡ Обрабатываю простой запрос");

  // Модель GigaChat
  const model = new GigaChat({
    credentials: process.env.GIGACHAT_CREDENTIALS,
    httpsAgent,
    model: "GigaChat-2",
    temperature: 0.3,
    scope: "GIGACHAT_API_PERS",
  });

  const prompt = ChatPromptTemplate.fromMessages([
    ["system", "Дай краткий и точный ответ на русском языке. Максимум 2-3 предложения."],
    ["human", "{query}"]
  ]);

  try {
    const chain = prompt.pipe(model);
    const result = await chain.invoke({ query: state.userQuery });
    const resultText =
      typeof result.content === "string"
        ? result.content
        : Array.isArray(result.content)
          ? result.content
              .map((item) => (typeof item?.text === "string" ? item.text : ""))
              .filter(Boolean)
              .join("\n")
          : String(result.content ?? "");

    const userMessage = new HumanMessage(state.userQuery);
    const aiMessage = new AIMessage(resultText);

    return {
      ...state,
      response: resultText,
      messages: [...state.messages, userMessage, aiMessage],
      confidence: 0.9,
      metadata: {
        ...state.metadata,
        processedAt: new Date().toISOString(),
        node: "simple_processor"
      }
    };

  } catch (error) {
    console.error("❌ Ошибка в простом процессоре:", error.message);
    return {
      ...state,
      error: error.message,
      confidence: 0.1
    };
  }
}

// --- Узел: обработка сложных запросов (GigaChat API) ---
// Высокая температура, больше токенов — развёрнутый анализ
async function processComplexQuery(state) {
  console.log("🧠 Обрабатываю сложный запрос");

  // Модель GigaChat
  const model = new GigaChat({
    credentials: process.env.GIGACHAT_CREDENTIALS,
    httpsAgent,
    model: "GigaChat-2",
    temperature: 0.7,
    scope: "GIGACHAT_API_PERS",
  });

  const prompt = ChatPromptTemplate.fromMessages([
    ["system", "Проведи детальный анализ и дай развернутый ответ на русском языке. Используй актуальную информацию."],
    ["human", "{query}"]
  ]);

  try {
    const chain = prompt.pipe(model);
    const result = await chain.invoke({ query: state.userQuery });
    const resultText =
      typeof result.content === "string"
        ? result.content
        : Array.isArray(result.content)
          ? result.content
              .map((item) => (typeof item?.text === "string" ? item.text : ""))
              .filter(Boolean)
              .join("\n")
          : String(result.content ?? "");

    const userMessage = new HumanMessage(state.userQuery);
    const aiMessage = new AIMessage(resultText);

    return {
      ...state,
      response: resultText,
      messages: [...state.messages, userMessage, aiMessage],
      confidence: 0.8,
      metadata: {
        ...state.metadata,
        processedAt: new Date().toISOString(),
        node: "complex_processor"
      }
    };

  } catch (error) {
    console.error("❌ Ошибка в сложном процессоре:", error.message);
    return {
      ...state,
      error: error.message,
      confidence: 0.2
    };
  }
}

// --- Узел: fallback при ошибках ---
// Возвращает дружелюбное сообщение без вызова API
async function fallbackProcessor(state) {
  console.log("🛟 Использую fallback обработку");

  const fallbackResponse = `Извините, у меня возникли проблемы с обработкой вашего запроса: "${state.userQuery}". 
  
Попробуйте переформулировать вопрос или обратиться к технической поддержке.`;

  const userMessage = new HumanMessage(state.userQuery);
  const aiMessage = new AIMessage(fallbackResponse);

  return {
    ...state,
    response: fallbackResponse,
    messages: [...state.messages, userMessage, aiMessage],
    fallbackUsed: true,
    confidence: 0.3,
    metadata: {
      ...state.metadata,
      processedAt: new Date().toISOString(),
      node: "fallback_processor",
      fallbackReason: state.error || "unknown"
    }
  };
}

// --- Узел принятия решений (маршрутизатор) ---
// Возвращает nextStep: "simple" | "complex" | "fallback" | "end" для условных рёбер
function decideNextStep(state) {
  console.log("🤔 Принимаю решение о следующем шаге");

  if (state.error) {
    console.log("⚠️ Обнаружена ошибка, переходим к fallback");
    return {
      ...state,
      nextStep: "fallback"
    };
  }

  // Ответ уже есть — завершаем граф
  if (state.response && state.response.length > 10) {
    console.log("✅ Запрос обработан, завершаем");
    return {
      ...state,
      nextStep: "end"
    };
  }

  if (state.queryType === "simple") {
    console.log("⚡ Переходим к простой обработке");
    return {
      ...state,
      nextStep: "simple"
    };
  }

  if (state.queryType === "complex") {
    console.log("🧠 Переходим к сложной обработке");
    return {
      ...state,
      nextStep: "complex"
    };
  }

  // normal и прочие — обрабатываем как простой запрос
  console.log("📝 Переходим к обычной обработке");
  return {
    ...state,
    nextStep: "simple"
  };
}

// --- Сборка графа: узлы и рёбра ---
// START → validate → decide → (process_simple | process_complex | fallback | end)
// process_simple / process_complex ведут обратно в decide для проверки готовности
const workflow = new StateGraph(ConditionalGraphState)
  .addNode("validate", validateQuery)
  .addNode("process_simple", processSimpleQuery)
  .addNode("process_complex", processComplexQuery)
  .addNode("fallback", fallbackProcessor)
  .addNode("decide", decideNextStep)

  .addEdge(START, "validate")
  .addEdge("validate", "decide")

  .addConditionalEdges(
    "decide",
    (state) => state.nextStep,
    {
      simple: "process_simple",
      complex: "process_complex",
      fallback: "fallback",
      end: END
    }
  )

  .addEdge("process_simple", "decide")
  .addEdge("process_complex", "decide")
  .addEdge("fallback", END);

// Компиляция графа в исполняемое приложение
const app = workflow.compile();

/**
 * Выводит Mermaid-представление графа и ссылку для mermaid.live.
 */
async function drawConditionalGraph() {
  return drawGraph({
    app,
    title: "Условный граф агента",
  });
}

// --- Запуск графа с одним запросом ---
async function runConditionalGraph(query) {
  console.log("🚀 Запускаю условный граф LangGraph...");

  const initialState = {
    userQuery: query,
    response: "",
    messages: [],
    queryType: "",
    confidence: 0,
    error: null,
    retryCount: 0,
    fallbackUsed: false,
    metadata: {
      startedAt: new Date().toISOString()
    }
  };

  try {
    const result = await app.invoke(initialState);

    console.log("✅ Условный граф выполнен успешно!");
    return result;

  } catch (error) {
    console.error("❌ Ошибка при выполнении условного графа:", error);
    throw error;
  }
}

// --- Точка входа: тестовые запросы или один запрос из аргумента CLI ---
async function main() {
  try {
    if (process.argv.includes("--draw-graph")) {
      await drawConditionalGraph();
      return;
    }

    if (!process.env.GIGACHAT_CREDENTIALS) {
      throw new Error("❌ GIGACHAT_CREDENTIALS не найден в переменных окружения");
    }

    console.log("🎓 Условный граф LangGraph");
    console.log("=".repeat(50));

    // Если передан аргумент — один запрос из CLI, иначе набор тестовых
    const queryFromCli = process.argv[2];
    const testQueries = queryFromCli
      ? [queryFromCli]
      : [
        // "Что такое машинное обучение?",
        "Проведи детальный анализ влияния искусственного интеллекта на современную экономику и сравни с предыдущими технологическими революциями",
        // "У меня ошибка в коде, не работает",
        // "Расскажи о последних новостях в IT"
      ];

    for (const query of testQueries) {
      console.log(`\n📝 Запрос: ${query}`);
      console.log("⏳ Обрабатываю...");

      const result = await runConditionalGraph(query);

      console.log("✅ Результат:");
      console.log("-".repeat(40));
      console.log(result.response);
      console.log("-".repeat(40));
      console.log(`📊 Тип запроса: ${result.queryType}`);
      console.log(`🎯 Уверенность: ${(result.confidence * 100).toFixed(1)}%`);
      console.log(`🛟 Fallback использован: ${result.fallbackUsed ? 'Да' : 'Нет'}`);
      if (result.error) {
        console.log(`❌ Ошибка: ${result.error}`);
      }
      console.log(`💬 Сообщений: ${result.messages.length}`);
    }

  } catch (error) {
    console.error("❌ Критическая ошибка:", error.message);
  }
}

// Запуск при прямом вызове файла (node index.js [ "запрос" ])
// На Windows путь может быть с обратными слэшами — нормализуем для сравнения
const isMainModule = path.resolve(process.argv[1] || "") === path.resolve(__filename);
if (isMainModule) {
  main();
}

export {
  runConditionalGraph,
  drawConditionalGraph,
  app,
  ConditionalGraphState,
};

