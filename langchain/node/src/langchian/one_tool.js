import dotenv from "dotenv";
import { z } from "zod";
import { HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { GigaChat } from "langchain-gigachat";
import { printMessages, printOneMessage } from "./message_formatter.js";
import { Agent } from "node:https";

const httpsAgent = new Agent({
  rejectUnauthorized: false,
});
dotenv.config();

const model = new GigaChat({
  credentials: process.env.GIGACHAT_CREDENTIALS,
  model: "GigaChat-2",
  scope: "GIGACHAT_API_PERS",
  httpsAgent,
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

const tools = [add];
const toolMap = Object.fromEntries(tools.map((currentTool) => [currentTool.name, currentTool]));
const llmWithTools = model.bindTools(tools);

async function main() {
  // const query = "Привет, как твои дела?";
  // const query = "Сколько будет 3 + 12?";
  const query = "Сколько будет 3 + 12 ? Также ответь, сколько будет 32 + 4?";

  const messages = [new HumanMessage(query)];

  const response = await llmWithTools.invoke(messages);
  messages.push(response);

  printMessages(messages);

  /* 
  toolCall:
  {
    "name": "add",
    "args": { "a": 3, "b": 12 },
    "id": "5640c8df-331e-4b88-8947-251cf74c5257" // Уникальный идентификатор вызова
  }
   */
  if (Array.isArray(response.tool_calls)) {
    for (const toolCall of response.tool_calls) {
      const selectedTool = toolMap[toolCall.name];
      if (!selectedTool) {
        continue;
      }

  /* 
  toolMessage:
  {
    "content": "15",
    "name": "add",
    "tool_call_id": "5640c8df-331e-4b88-8947-251cf74c5257" // Тот самый ID
  }
  */
      const toolMessage = await selectedTool.invoke(toolCall);
      printOneMessage(toolMessage);
      messages.push(toolMessage);
    }
  }

  const result = await llmWithTools.invoke(messages);
  messages.push(result);
  printMessages([result]);
}

main()
  .catch((error) => {
    console.error("Ошибка при выполнении one_tool.js:", error);
    process.exitCode = 1;
  });
