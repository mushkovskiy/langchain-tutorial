import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";

export function printMessages(messages) {
  for (const message of messages) {
    printOneMessage(message);
  }
}

export function printOneMessage(message) {
  if (typeof message === "string") {
    console.log(`\n💻 System: ${message}`);
  } else if (message instanceof HumanMessage) {
    console.log(`\n🧑 Human: ${String(message.content)}`);
  } else if (message instanceof SystemMessage) {
    console.log(`\n💻 System: ${String(message.content)}`);
  } else if (message instanceof AIMessage) {
    console.log(`\n🤖 AI: ${String(message.content)}`);

    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      for (const toolCall of message.tool_calls) {
        console.log(
          `🔧 ToolCall ${toolCall.id}: ${toolCall.name}, arguments: ${JSON.stringify(toolCall.args)}`
        );
      }
    }
  } else if (message instanceof ToolMessage) {
    console.log(
      `🛠️  ToolMssg ${message.tool_call_id}: ${message.name}, result: ${String(message.content)}`
    );
  }

  console.log("-".repeat(50));
}
