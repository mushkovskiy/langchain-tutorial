/**
 * Human-in-the-loop (HITL) граф на LangGraph JS с поддержкой Time Travel.
 * Низкоуровневая реализация HITL-паттерна на LangGraph JS.
 *
 * Граф:
 *   START → chatbot → [если tool_calls] → human_review_node --interrupt--> run_tool → chatbot → END
 *                   → [если нет tool_calls] → END
 *
 * Четыре сценария после прерывания:
 *   continue  — одобрить вызов инструмента как есть
 *   update    — заменить аргументы вызова на введённые пользователем
 *   feedback  — отменить вызов, отправить текстовый комментарий обратно в LLM
 *   rewind    — перемотать граф к выбранному чекпоинту и переиграть выполнение (time travel)
 *
 * Запуск:       node src/langraph/hitl_review_node.js "Ваш запрос"
 * Возобновление: node src/langraph/hitl_review_node.js hitl-<id>
 *            или: node src/langraph/hitl_review_node.js "Ваш запрос" hitl-<id>
 */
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
import { randomUUID } from "node:crypto";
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
///  УТИЛИТА: ЛОГИРОВАНИЕ СТЕЙТА        ///
///////////////////////////////////////////

/**
 * Выводит снимок стейта — количество сообщений и роль каждого.
 * Помогает отследить, как меняется история сообщений между узлами.
 */
function logState(nodeName, state) {
  const summary = state.messages.map((m, i) => {
    const role = m.constructor?.name ?? "Message";
    const toolCallInfo =
      m.tool_calls?.length
        ? ` [tool_calls: ${m.tool_calls.map((tc) => `${tc.name}(${JSON.stringify(tc.args)})`).join(", ")}]`
        : "";
    const content =
      typeof m.content === "string" && m.content
        ? ` "${m.content.slice(0, 60)}${m.content.length > 60 ? "…" : ""}"`
        : "";
    return `  [${i}] ${role}${toolCallInfo}${content}`;
  });

  console.log(`\n📊 Стейт на входе в [${nodeName}] — сообщений: ${state.messages.length}`);
  summary.forEach((line) => console.log(line));
}

///////////////////////////////////////////
///  ФУНКЦИИ-УЗЛЫ (ВЕРШИНЫ) ГРАФА       ///
///////////////////////////////////////////

/**
 * Узел: chatbot.
 * Вызывает LLM. Если LLM решает использовать инструмент — в ответе будут tool_calls.
 */
async function chatbot(state) {
  logState("chatbot", state);

  const response = await llmWithTools.invoke(state.messages);

  if (response.tool_calls?.length) {
    console.log(`\n🤖 LLM запросила вызов инструментов:`);
    response.tool_calls.forEach((tc) => {
      console.log(`   • ${tc.name} | args: ${JSON.stringify(tc.args)} | id: ${tc.id}`);
    });
  } else {
    console.log(`\n🤖 LLM вернула текстовый ответ (без tool_calls)`);
  }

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
  logState("human_review_node", state);

  const lastMessage = state.messages[state.messages.length - 1];
  const toolCall = lastMessage.tool_calls[lastMessage.tool_calls.length - 1];

  console.log(`\n🔎 toolCall на рассмотрение человека:`);
  console.log(`   • Инструмент : ${toolCall.name}`);
  console.log(`   • Аргументы  : ${JSON.stringify(toolCall.args)}`);
  console.log(`   • ID вызова  : ${toolCall.id}`);

  // Прерываем граф: снаружи придёт событие __interrupt__ с этими данными.
  // При resume() — interrupt() вернёт { action, payload } от пользователя.
  const humanReview = interrupt({
    question: "Это верно?",
    toolCall,
  });

  const { action, payload } = humanReview;
  console.log(`\n👤 Решение человека: action="${action}", payload=${JSON.stringify(payload)}`);

  // --- Одобрить вызов как есть ---
  if (action === "continue") {
    console.log(`   ➜ аргументы не изменились: ${JSON.stringify(toolCall.args)}`);
    return new Command({ goto: "run_tool" });
  }

  // --- Изменить аргументы вызова ---
  // Создаём новое AI-сообщение с тем же id, чтобы messagesStateReducer
  // заменил оригинальное сообщение, а не добавил новое поверх.
  if (action === "update") {
    console.log(`   ➜ аргументы до   : ${JSON.stringify(toolCall.args)}`);
    console.log(`   ➜ аргументы после: ${JSON.stringify(payload)}`);
    const updatedMessage = new AIMessage({
      content: lastMessage.content,
      tool_calls: [
        {
          id: toolCall.id,
          name: toolCall.name,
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
    console.log(`   ➜ вызов отклонён, фидбэк для LLM: "${Object.values(payload)[0]}"`);
    const fakeToolError = new ToolMessage({
      content: `Tool call cancelled by user. User feedback: ${Object.values(payload)[0]}`,
      name: toolCall.name,
      tool_call_id: toolCall.id,
    });
    const humanFeedbackMessage = new HumanMessage(Object.values(payload)[0]);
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
  logState("run_tool", state);

  const lastMessage = state.messages[state.messages.length - 1];
  const newMessages = [];

  for (const toolCall of lastMessage.tool_calls) {
    const selectedTool = toolMap[toolCall.name.toLowerCase()];
    if (!selectedTool) continue;

    console.log(`\n⚙️  Вызов инструмента: ${toolCall.name}(${JSON.stringify(toolCall.args)})`);
    const result = await selectedTool.invoke(toolCall.args);
    const content = typeof result === "string" ? result : JSON.stringify(result);
    console.log(`   ✅ Результат: ${content.slice(0, 120)}${content.length > 120 ? "…" : ""}`);

    newMessages.push(
      new ToolMessage({
        content,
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
 * Показывает интерактивное меню для выбора действия человека.
 * Возвращает { action, payload }.
 */
async function getHumanInput() {
  const action = await select({
    message: "Выберите действие:",
    choices: [
      { name: "continue — продолжить выполнение", value: "continue" },
      { name: "update   — изменить аргументы вызова", value: "update" },
      { name: "feedback — оставить комментарий для ИИ", value: "feedback" },
      { name: "rewind   — перемотать к предыдущему чекпоинту (time travel)", value: "rewind" },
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
///  ВЫБОР ЧЕКПОИНТА (TIME TRAVEL)     ///
///////////////////////////////////////////

/**
 * Получает историю чекпоинтов и предлагает пользователю выбрать,
 * к какому из них вернуться (rewind / replay).
 *
 * Чекпоинты отображаются в обратном хронологическом порядке (новые первые).
 * Возвращает конфиг выбранного чекпоинта или null, если история пуста.
 */
async function selectCheckpoint(graph, config) {
  const states = [];
  for await (const state of graph.getStateHistory(config)) {
    states.push(state);
  }

  console.log(`\n📚 getStateHistory вернул ${states.length} чекпоинтов:`);
  states.forEach((s, i) => {
    console.log(`\n  ── Чекпоинт [${i}] ──`);
    console.log(`     checkpoint_id : ${s.config?.configurable?.checkpoint_id ?? "—"}`);
    console.log(`     next          : [${s.next?.join(", ") ?? "—"}]`);
    console.log(`     сообщений     : ${s.values?.messages?.length ?? 0}`);
    console.log(`     metadata.step : ${s.metadata?.step ?? "—"}`);
    console.log(`     metadata.source: ${s.metadata?.source ?? "—"}`);
    console.log(`     tasks         : ${JSON.stringify(s.tasks?.map((t) => ({ name: t.name, interrupts: t.interrupts?.length })))}`);
    console.log(`     parentConfig  : ${s.parentConfig?.configurable?.checkpoint_id ?? "нет"}`);
  });

  if (states.length === 0) {
    console.log("⚠️  История чекпоинтов пуста — нечего перематывать.");
    return null;
  }

  const choices = states.map((state, i) => {
    const next = state.next?.length ? state.next.join(", ") : "завершён";
    const msgCount = state.values?.messages?.length ?? 0;
    const checkpointId =
      state.config?.configurable?.checkpoint_id?.slice(0, 8) ?? "—";
    return {
      name: `[${i}] next: [${next}] | сообщений: ${msgCount} | checkpoint: ${checkpointId}…`,
      value: i,
    };
  });

  const selectedIndex = await select({
    message: "⏪ Выберите чекпоинт для перемотки:",
    choices,
  });

  const selected = states[selectedIndex];
  console.log(
    `\n🔄 Перемотка к чекпоинту: ${selected.config?.configurable?.checkpoint_id}`
  );
  console.log(`   next: [${selected.next?.join(", ") ?? "—"}]`);

  return selected;
}

///////////////////////////////////////////
///  ОСНОВНОЙ ЦИКЛ ВЫПОЛНЕНИЯ ГРАФА    ///
///////////////////////////////////////////

/**
 * Запускает граф и обрабатывает прерывания в цикле while.
 * После каждого прерывания спрашивает человека и возобновляет граф.
 *
 * При выборе "rewind" граф перематывается к выбранному чекпоинту
 * и переигрывается оттуда (time travel / replay).
 */
async function runGraph(graph, initialInput, config) {
  // threadConfig хранит только thread_id — без checkpoint_id.
  // Он никогда не меняется и используется:
  //   1. В selectCheckpoint — чтобы getStateHistory видел всю историю потока.
  //   2. При resume (continue/update/feedback) — чтобы LangGraph брал последний
  //      прерванный чекпоинт, а не тот, с которого делали rewind.
  const threadConfig = config;

  let currentInput = initialInput;
  let currentConfig = config;

  while (true) {
    let wasInterrupted = false;
    let resumeCommand = null;
    let rewindConfig = null;

    const stream = await graph.stream(currentInput, {
      ...currentConfig,
      streamMode: "updates",
    });

    for await (const event of stream) {
      for (const [eventName, value] of Object.entries(event)) {
        if (eventName === "__interrupt__") {
          wasInterrupted = true;
          const interruptData = Array.isArray(value)
            ? value[0]?.value
            : value?.value;

          if (interruptData) {
            console.log(`\n⏸️  ПАУЗА — граф ждёт решения человека`);
            console.log(`❓ ${interruptData.question}`);
            console.log(`🛠️  Инструмент: ${interruptData.toolCall.name}`);
            console.log(`📝 Аргументы: ${JSON.stringify(interruptData.toolCall.args)}`);

            const { action, payload } = await getHumanInput();

            if (action === "rewind") {
              // Всегда передаём threadConfig — иначе после rewind getStateHistory
              // видит только один чекпоинт (тот, к которому откатились).
              const selectedState = await selectCheckpoint(graph, threadConfig);
              if (selectedState) {
                rewindConfig = selectedState.config;
              }
            } else {
              const originalArgKey = Object.keys(interruptData.toolCall.args)[0];
              resumeCommand = new Command({
                resume: { action, payload: { [originalArgKey]: payload } },
              });
            }
          }
          break;
        }
      }

      if (wasInterrupted) break;
    }

    if (!wasInterrupted) break;

    if (rewindConfig) {
      // Time travel: для этого одного стрима используем checkpoint_id.
      currentInput = null;
      currentConfig = rewindConfig;
    } else {
      // Resume (continue/update/feedback): сбрасываем на threadConfig,
      // чтобы LangGraph нашёл актуальный прерванный чекпоинт, а не старый rewind.
      currentInput = resumeCommand;
      currentConfig = threadConfig;
    }
  }
}

///////////////////////////////////////////
///  ВЫВОД ИТОГОВОГО ОТВЕТА            ///
///////////////////////////////////////////

/**
 * Выводит финальный текстовый ответ LLM после завершения графа.
 * Берём последнее AIMessage без tool_calls — это и есть итог.
 */
async function printMessage(graph, config) {
  const finalState = await graph.getState(config);
  const messages = finalState.values?.messages ?? [];
  const lastAi = [...messages]
    .reverse()
    .find((m) => m.constructor?.name === "AIMessage" && !m.tool_calls?.length);

  console.log("\n==========================================");
  if (lastAi) {
    console.log("🤖 Итоговый ответ:\n");
    console.log(lastAi.content);
  } else {
    console.log("⚠️  Итоговый ответ не найден.");
  }
  console.log("==========================================\n");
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

  // CLI: node script.js "запрос"
  //      node script.js "запрос" hitl-abc12345
  //      node script.js hitl-abc12345
  const args = process.argv.slice(2);
  const threadArg = args.find((a) => a.startsWith("hitl-"));
  const queryArg = args.find((a) => !a.startsWith("hitl-"));

  const threadId = threadArg ?? `hitl-${randomUUID().slice(0, 8)}`;
  const config = { configurable: { thread_id: threadId } };

  const userInput =
    queryArg ?? "Найди информацию о последних событиях в мире ИИ";

  // Получаем текущее состояние графа из базы данных
  const currentState = await graph.getState(config);

  let initialInput;

  const isInterrupted =
    currentState.tasks &&
    currentState.tasks.some((t) => t.interrupts && t.interrupts.length > 0);

  if (isInterrupted) {
    console.log(`\n⚠️  Граф (thread: ${threadId}) был прерван в прошлый раз. Возобновляем...`);
    initialInput = null;
  } else {
    console.log(`\n🧵 Thread ID: ${threadId}`);
    console.log(`🧑 Human: ${userInput}`);
    initialInput = { messages: [new HumanMessage(userInput)] };
  }

  await runGraph(graph, initialInput, config);
  await printMessage(graph, config);
}

main().catch((err) => {
  console.error("❌ Ошибка:", err);
  process.exit(1);
});
