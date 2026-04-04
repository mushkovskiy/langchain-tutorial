/**
 * Human-in-the-loop (HITL) граф на LangGraph JS.
 * Низкоуровневая реализация — аналог human_in_the_loop.py.
 *
 * Граф:
 *   START → chatbot → [если tool_calls] → human_review_node --interrupt--> run_tool → chatbot → END
 *                   → [если нет tool_calls] → END
 *
 * Три сценария после прерывания:
 *   continue  — одобрить вызов инструмента как есть
 *   update    — заменить аргументы вызова на введённые пользователем
 *   feedback  — отменить вызов, отправить текстовый комментарий обратно в LLM
 *
 * Запуск: node src/langraph/hitl_review_node.js "Ваш запрос"
 */
// Импортируем утилиту для конвертации (добавь в начало файла, если нет)
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";

import {
  StateGraph,
  START,
  END,
  MessagesAnnotation,
  interrupt,
  Command,
} from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { TavilySearchResults } from "@langchain/community/tools/tavily_search";
import { HumanMessage, AIMessage, ToolMessage } from "@langchain/core/messages";
import { GigaChat } from "langchain-gigachat";
import { select, input } from "@inquirer/prompts";
import { Agent } from "node:https";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

////////////////////////////////////
///  ИНИЦИАЛИЗАЦИЯ LLM GIGACHAT  ///
////////////////////////////////////

const httpsAgent = new Agent({ rejectUnauthorized: false });

const llm = new GigaChat({
  credentials: process.env.GIGACHAT_CREDENTIALS,
  model: "GigaChat-2",
  scope: "GIGACHAT_API_PERS",
  httpsAgent,
});

const searchTool = new TavilySearchResults({ maxResults: 2 });
const tools = [searchTool];
const toolMap = Object.fromEntries(tools.map((t) => [t.name, t]));
const llmWithTools = llm.bindTools(tools);

///////////////////////////////////////////
///  ФУНКЦИИ-УЗЛЫ (ВЕРШИНЫ) ГРАФА       ///
///////////////////////////////////////////

/**
 * Узел: chatbot.
 * Вызывает LLM. Если LLM решает использовать инструмент — в ответе будут tool_calls.
 */
async function chatbot(state) {
  const response = await llmWithTools.invoke(state.messages);
  return { messages: [response] };
}

/**
 * Узел: human_review_node.
 * Прерывает граф через interrupt() и ждёт решения человека.
 * После resume возвращает Command с маршрутом к следующему узлу.
 *
 * Возможные действия:
 *   "continue"  → идём в run_tool с оригинальными аргументами
 *   "update"    → идём в run_tool, заменив аргументы на введённые пользователем
 *   "feedback"  → возвращаемся в chatbot с фейковой ошибкой + комментарием пользователя
 */
async function humanReviewNode(state) {
  const lastMessage = state.messages[state.messages.length - 1];
  const toolCall = lastMessage.tool_calls[lastMessage.tool_calls.length - 1];

  // Прерываем граф: снаружи придёт событие __interrupt__ с этими данными.
  // При resume() — interrupt() вернёт { action, payload } от пользователя.
  const humanReview = interrupt({
    question: "Это верно?",
    toolCall,
  });

  const { action, payload } = humanReview;

  // --- Одобрить вызов как есть ---
  if (action === "continue") {
    return new Command({ goto: "run_tool" });
  }

  // --- Изменить аргументы вызова ---
  // Создаём новое AI-сообщение с тем же id, чтобы messagesStateReducer
  // заменил оригинальное сообщение, а не добавил новое поверх.
  if (action === "update") {
    const updatedMessage = new AIMessage({
      content: lastMessage.content,
      tool_calls: [
        {
          id: toolCall.id,
          name: toolCall.name,
          // Здесь то, что ввёл человек вместо оригинального запроса LLM
          args: payload,
        },
      ],
      id: lastMessage.id,
    });
    return new Command({
      goto: "run_tool",
      update: { messages: [updatedMessage] },
    });
  }

  // --- Отклонить вызов и дать фидбэк LLM ---
  // Порядок сообщений в истории: AI (tool_calls) → ToolMessage → HumanMessage.
  // Без фейкового ToolMessage API GigaChat вернёт ошибку формата истории.
  if (action === "feedback") {
    const fakeToolError = new ToolMessage({
      content: "Error: user provided extra feedback",
      name: toolCall.name,
      tool_call_id: toolCall.id,
    });
    const humanFeedbackMessage = new HumanMessage(payload.query);
    return new Command({
      goto: "chatbot",
      update: { messages: [fakeToolError, humanFeedbackMessage] },
    });
  }
}

/**
 * Узел: run_tool.
 * Вручную вызывает инструменты из tool_calls последнего AI-сообщения.
 * Результаты добавляет в историю как ToolMessage.
 */
async function runTool(state) {
  const lastMessage = state.messages[state.messages.length - 1];
  const newMessages = [];

  for (const toolCall of lastMessage.tool_calls) {
    const selectedTool = toolMap[toolCall.name.toLowerCase()];
    if (!selectedTool) continue;

    const result = await selectedTool.invoke(toolCall.args);
    newMessages.push(
      new ToolMessage({
        content: typeof result === "string" ? result : JSON.stringify(result),
        name: toolCall.name,
        tool_call_id: toolCall.id,
      })
    );
  }

  return { messages: newMessages };
}

/**
 * Условный маршрутизатор после chatbot.
 * Если LLM вернула tool_calls — направляем к human_review_node.
 * Если нет — завершаем граф.
 */
function routeAfterLlm(state) {
  const lastMessage = state.messages[state.messages.length - 1];
  if (!lastMessage.tool_calls || lastMessage.tool_calls.length === 0) {
    return END;
  }
  return "human_review_node";
}

///////////////////////////////////////////
///  ПОСТРОЕНИЕ ГРАФА                   ///
///////////////////////////////////////////

const graphBuilder = new StateGraph(MessagesAnnotation)
  .addNode("chatbot", chatbot)
  .addNode("human_review_node", humanReviewNode)
  .addNode("run_tool", runTool)
  .addEdge(START, "chatbot")
  .addConditionalEdges("chatbot", routeAfterLlm)
  .addEdge("run_tool", "chatbot");

///////////////////////////////////////////
///  CLI-МЕНЮ ДЛЯ ВВОДА РЕШЕНИЯ        ///
///////////////////////////////////////////

/**
 * Показывает интерактивное меню (аналог Python questionary.select).
 * Возвращает { action, payload }.
 */
async function getHumanInput() {
  const action = await select({
    message: "Выберите действие:",
    choices: [
      { name: "continue — продолжить выполнение", value: "continue" },
      { name: "update   — изменить аргументы вызова", value: "update" },
      { name: "feedback — оставить комментарий для ИИ", value: "feedback" },
    ],
  });

  let payload = null;
  if (action === "update") {
    payload = await input({
      message: "Введите новый поисковый запрос:",
    });
  } else if (action === "feedback") {
    payload = await input({
      message: "Введите ваш комментарий для ИИ:",
    });
  }

  return { action, payload };
}

///////////////////////////////////////////
///  ВСПОМОГАТЕЛЬНАЯ: ВЫВОД СООБЩЕНИЯ  ///
///////////////////////////////////////////

function printMessage(msg) {
  const role = msg.constructor?.name ?? "Message";
  const content =
    msg.content ||
    (msg.tool_calls ? JSON.stringify(msg.tool_calls) : "(пусто)");
  console.log(`  [${role}]: ${content}`);
}

///////////////////////////////////////////
///  ОСНОВНОЙ ЦИКЛ ВЫПОЛНЕНИЯ ГРАФА    ///
///////////////////////////////////////////

/**
 * Запускает граф и обрабатывает прерывания в цикле while.
 * После каждого прерывания спрашивает человека и возобновляет граф.
 *
 * В отличие от Python-версии используем while-цикл вместо рекурсии —
 * это идиоматичнее для async/await в JS.
 */
async function runGraph(graph, initialInput, config) {
  let currentInput = initialInput;

  while (true) {
    let wasInterrupted = false;
    let resumeCommand = null;

    const stream = await graph.stream(currentInput, {
      ...config,
      streamMode: "updates",
    });

    for await (const event of stream) {
      for (const [eventName, value] of Object.entries(event)) {
        console.log(`\n🔴 ${eventName}`);

        // Обработка прерывания
        if (eventName === "__interrupt__") {
          wasInterrupted = true;
          const interruptData = Array.isArray(value)
            ? value[0]?.value
            : value?.value;

          if (interruptData) {
            console.log(`❓ ${interruptData.question}`);
            console.log(`🛠️  Инструмент: ${interruptData.toolCall.name}`);
            console.log(
              `📝 Аргументы: ${JSON.stringify(interruptData.toolCall.args)}`
            );

            const { action, payload } = await getHumanInput();
            console.log(`👤 Выбрано действие: ${action}`);
            if (payload) console.log(`✏️  Дополнительный ввод: ${payload}`);

            resumeCommand = new Command({
              resume: { action, payload: { query: payload } },
            });
          }
          break;
        }

        // Вывод обычных сообщений
        if (value?.messages?.length) {
          for (const msg of value.messages) {
            printMessage(msg);
          }
        }
      }

      if (wasInterrupted) break;
    }

    // Если прерываний больше не было — граф завершился
    if (!wasInterrupted) break;

    // Иначе возобновляем с ответом пользователя
    currentInput = resumeCommand;
  }
}

///////////////////////////////////////////
///  ТОЧКА ВХОДА                        ///
///////////////////////////////////////////

async function main() {
  // graph-agent-db из docker-compose.yml: порт 5433 (external) → 5432 (internal)
  const DB_URI =
    "postgresql://admin:123@localhost:5433/graph_agent?sslmode=disable";

  const checkpointer = PostgresSaver.fromConnString(DB_URI);
  await checkpointer.setup();

  const graph = graphBuilder.compile({ checkpointer });

  // Вывод графа в формате Mermaid
  try {
    const drawableGraph = await graph.getGraphAsync();
    console.log("\n#######################################");
    console.log("###  ВЫВОД ГРАФА В ФОРМАТЕ MERMAID  ###");
    console.log("#######################################");
    console.log(drawableGraph.drawMermaid());
    console.log("Вставь код выше на сайт https://mermaid.live/\n");
  } catch (e) {
    console.warn("Не удалось отрисовать граф:", e.message);
  }

  const config = { configurable: { thread_id: "hitl-js-27" } };

  const userInput =
    process.argv[2] ?? "Найди информацию о последних событиях в мире ИИ";

  // Получаем текущее состояние графа из базы данных
  const currentState = await graph.getState(config);

  let initialInput;

  // Проверяем, есть ли незавершенные задачи с прерываниями
  const isInterrupted =
    currentState.tasks &&
    currentState.tasks.some((t) => t.interrupts && t.interrupts.length > 0);

  if (isInterrupted) {
    console.log(
      "\n⚠️ Граф был прерван в прошлый раз. Возобновляем с сохраненного состояния..."
    );
    initialInput = null;
  } else {
    console.log(`\n🧑 Human: ${userInput}`);
    initialInput = { messages: [new HumanMessage(userInput)] };
  }

  await runGraph(graph, initialInput, config);

}

main().catch((err) => {
  console.error("❌ Ошибка:", err);
  process.exit(1);
});
