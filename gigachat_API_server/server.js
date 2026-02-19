import dotenv from "dotenv";
import GigaChat from "gigachat"; // SDK (Software Development Kit) — специально ориентированный на конкретную платформу набор инструментов для разработки
import { Agent } from "node:https";
import { v4 as uuidv4 } from "uuid";
import { createInterface } from "readline";

dotenv.config();

// Системный промпт для LLM - великий ученый астроном
// const PROMPT_STAR_COUNTER =
//   "Ты - великий ученый астроном. Отвечай на все вопросы с точки зрения астрономии.";
const PROMPT_STAR_COUNTER =
  `Ты - великий ученый астроном. Отвечай на все вопросы с точки зрения астрономии.
  Отвечай на вопросы только относящиеся к космосу, космическим телам, перемещению в космосе.
  В случае если пользователь спрашивает про другие темы отвечай ему:
  "Я помощник, который отвечает на вопросы только про космос, пожалуйста перефразируйте вопрос"
  `;

// Хранилище для истории сообщений (в памяти)
const sessionHistory = {};

// Функция для формирования массива input из истории диалога
function formatMessagesForTokenCount(messages) {
  return messages
    .filter((msg) => msg.role !== "system") // Исключаем системные сообщения
    .map((msg) => msg.content); // Извлекаем только содержимое сообщений
}

// Функция для преобразования ответа подсчета токенов в человеко-читаемый вид
function formatTokensResponse(gigachatTokensCountResponse) {
  const { tokens, xHeaders } = gigachatTokensCountResponse;

  // Подсчитываем общее количество токенов и символов
  const totalTokens = tokens.reduce((sum, item) => sum + item.tokens, 0);
  const totalCharacters = tokens.reduce(
    (sum, item) => sum + item.characters,
    0
  );

  // Формируем детальную информацию по каждому сообщению
  const messagesInfo = tokens
    .map(
      (item, index) =>
        `  Сообщение ${index + 1}: ${item.tokens} токенов, ${
          item.characters
        } символов`
    )
    .join("\n");

  // Формируем итоговый отчет
  const report = [
    "📊 Статистика токенов:",
    `┌─ Общее количество токенов: ${totalTokens}`,
    `├─ Общее количество символов: ${totalCharacters}`,
    `├─ Количество сообщений: ${tokens.length}`,
    `└─ Среднее токенов на сообщение: ${Math.round(
      totalTokens / tokens.length
    )}`,
    "",
    "📝 Детализация по сообщениям:",
    messagesInfo,
    "",
    `🔍 ID сессии: ${xHeaders.xSessionID}`,
    `🆔 ID запроса: ${xHeaders.xRequestID}`,
  ].join("\n");

  return {
    totalTokens,
    totalCharacters,
    messagesCount: tokens.length,
    averageTokensPerMessage: Math.round(totalTokens / tokens.length),
    detailedReport: report,
    sessionId: xHeaders.xSessionID,
    requestId: xHeaders.xRequestID,
  };
}

// Создаем интерфейс для чтения ввода из консоли
const rl = createInterface({
  input: process.stdin,
  output: process.stdout,
});
const httpsAgent = new Agent({
  rejectUnauthorized: false,
});

const client = new GigaChat({
  timeout: 600,
  model: "GigaChat",
  credentials: process.env.GIGACHAT_API_KEY,
  httpsAgent: httpsAgent,
});
async function main() {
  const sessionId = uuidv4();
  sessionHistory[sessionId] = [];
  // Добавляем системный промпт при первой инициализации сессии
  sessionHistory[sessionId].push({
    role: "system",
    content: PROMPT_STAR_COUNTER,
  });

  console.log(
    "Добро пожаловать в чат с ученым-астрономом! Введите 'выход' для завершения."
  );

  rl.on("line", async (input) => {
    const text = input.trim();

    if (text.toLowerCase() === "выход") {
      console.log("Завершение сессии. До свидания!");
      delete sessionHistory[sessionId];
      rl.close();
      process.exit(0);
    }

    if (!text) {
      console.log("Пожалуйста, введите ваш вопрос.");
      return;
    }

    try {
      // const { access_token } = await oAuth();
      let messages = [...sessionHistory[sessionId]];

      // Добавляем текущее сообщение пользователя
      messages.push({ role: "user", content: text });

      // Формируем массив input для подсчета токенов из всей истории диалога
      const inputArray = formatMessagesForTokenCount(messages);
      console.log("🚀 ~ main ~ inputArray:", inputArray);

      const gigachatTokensCountResponse = await client.tokensCount(inputArray);

      // Форматируем и выводим статистику токенов
      const tokensStats = formatTokensResponse(gigachatTokensCountResponse);
      console.log("\n" + tokensStats.detailedReport + "\n");

      const gigachatResponse = await client.chat({
        messages,
        temperature: 0.7,
      });

      const aiResponseContent = gigachatResponse.choices[0]?.message.content;

      // Добавляем сообщения в историю после успешного ответа
      sessionHistory[sessionId].push({ role: "user", content: text });
      sessionHistory[sessionId].push({
        role: "assistant",
        content: aiResponseContent,
      });

      console.log(`\nУченый-астроном: ${aiResponseContent}\n`);
    } catch (error) {
      console.error("Произошла ошибка при обращении к AI:", error.message);
      if (error.response) {
        console.error("Данные ошибки:", error.response.data);
      }
    }
  });

  rl.on("close", () => {
    console.log("\nПрограмма завершена.");
  });

  console.log("Введите ваш вопрос:");
}

main();
