import dotenv from "dotenv";
import { Agent } from "node:https";
import { z } from "zod";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { GigaChat } from "langchain-gigachat";
import { printMessages, printOneMessage } from "./message_formatter.js";

dotenv.config();

const httpsAgent = new Agent({
  rejectUnauthorized: false,
});

const model = new GigaChat({
  credentials: process.env.GIGACHAT_CREDENTIALS,
  httpsAgent,
  scope: "GIGACHAT_API_PERS",
  model: "GigaChat-2",
});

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

const tools = [add, multiply, getTodayDate];
const toolNames = tools.map((currentTool) => currentTool.name);
const toolDescriptions = tools.map(
  (currentTool) => `${currentTool.name}: ${currentTool.description}`
);
const toolMap = Object.fromEntries(tools.map((currentTool) => [currentTool.name, currentTool]));
const llmWithTools = model.bindTools(tools);

async function processWithTools(llm, messages, maxIterations = 5, currentIteration = 0) {
  if (currentIteration >= maxIterations) {
    return llm.invoke(messages);
  }

  const response = await llm.invoke(messages);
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

  return processWithTools(llm, messages, maxIterations, currentIteration + 1);
}

async function main() {
//   const query = "Сколько будет 3 * 12?";
  // const query = "Сколько будет 3 * 12? Какой сейчас год?";
  const query = "Сколько будет 3 * 12? Какой сейчас год? Сколько будет 11 + 49?";
  // const query = `
  // Сколько будет 3 * 12?
  // Также ответь сколько будет 11 + 49?
  // Какой сейчас год?
  // Используй предоставленные инструменты для получения ответа.
  // `;
  // const query = "Ответь на вопрос: сколько будет (11 + 49) * 6? Используй предоставленные tools";

  const systemPrompt = `
Ответь на данные вопросы настолько хорошо, насколько это возможно.
У тебя есть доступ к инструментам, которые помогут тебе ответить на вопрос.
${toolDescriptions.join("\n")}

Любое дествие, которое ты выполняешь, должно быть одним из ${toolNames.join(", ")}.
`;

  const initialMessages = [new SystemMessage(systemPrompt), new HumanMessage(query)];

  printMessages(initialMessages);
  await processWithTools(llmWithTools, initialMessages);
}

main().catch((error) => {
  console.error("Ошибка при выполнении multiple_local_tools.js:", error);
  process.exitCode = 1;
});
