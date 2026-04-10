import Anthropic from "@anthropic-ai/sdk";

const TOOLS: Anthropic.Tool[] = [
  {
    name: "read_file",
    description: "Read the contents of a file.",
    input_schema: {
      type: "object" as const,
      properties: {
        path: { type: "string", description: "Absolute path to the file" },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description:
      "Edit an existing file by replacing an exact string match. Use read_file first to see the current contents.",
    input_schema: {
      type: "object" as const,
      properties: {
        path: { type: "string", description: "Absolute path to the file" },
        old_text: {
          type: "string",
          description: "The exact text to find in the file",
        },
        new_text: {
          type: "string",
          description: "The replacement text",
        },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
];

export interface ToolResult {
  isError: boolean;
  content: string;
}

export type StopReason = "end_turn" | "max_tokens" | "cancelled";

export class CodingAgent {
  private anthropic = new Anthropic();
  private messages: Anthropic.MessageParam[] = [];
  private abort: AbortController | null = null;

  constructor(private cwd: string) {}

  async prompt(userText: string): Promise<StopReason> {
    this.abort = new AbortController();
    this.messages.push({ role: "user", content: userText });

    try {
      return await this.agentLoop();
    } catch (err) {
      if (this.abort.signal.aborted) return "cancelled";
      throw err;
    } finally {
      this.abort = null;
    }
  }

  cancel(): void {
    this.abort?.abort();
  }

  private async agentLoop(): Promise<StopReason> {
    while (true) {
      const stream = this.anthropic.messages.stream(
        {
          model: "claude-opus-4-6",
          max_tokens: 8192,
          tools: TOOLS,
          system: `You are a helpful coding assistant. The user's working directory is: ${this.cwd}`,
          messages: this.messages,
        },
        { signal: this.abort!.signal },
      );

      const message = await stream.finalMessage();
      this.messages.push({ role: "assistant", content: message.content });

      if (message.stop_reason !== "tool_use") {
        return message.stop_reason === "max_tokens" ? "max_tokens" : "end_turn";
      }

      const toolResults: Anthropic.ToolResultBlockParam[] = [];

      for (const block of message.content) {
        if (block.type !== "tool_use") continue;
        toolResults.push(
          await this.handleToolCall(
            block.id,
            block.name,
            block.input as Record<string, unknown>,
          ),
        );
      }

      this.messages.push({ role: "user", content: toolResults });
    }
  }

  private async handleToolCall(
    toolCallId: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<Anthropic.ToolResultBlockParam> {
    let result: ToolResult;

    switch (name) {
      case "read_file":
        result = await this.handleReadFile(input);
        break;
      case "edit_file":
        result = await this.handleEditFile(input);
        break;
      default:
        result = { isError: true, content: `Unknown tool: ${name}` };
    }

    return {
      type: "tool_result",
      tool_use_id: toolCallId,
      content: result.content,
      is_error: result.isError,
    };
  }

  private async handleReadFile(
    input: Record<string, unknown>,
  ): Promise<ToolResult> {
    const path = input.path as string;
    try {
      const fs = await import("fs/promises");
      const content = await fs.readFile(path, "utf-8");
      return { isError: false, content };
    } catch (err: unknown) {
      return {
        isError: true,
        content: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async handleEditFile(
    input: Record<string, unknown>,
  ): Promise<ToolResult> {
    const path = input.path as string;
    const oldText = input.old_text as string;
    const newText = input.new_text as string;

    try {
      const fs = await import("fs/promises");
      const fileContent = await fs.readFile(path, "utf-8");

      if (!fileContent.includes(oldText)) {
        throw new Error("old_text not found in file");
      }
      const updated = fileContent.replace(oldText, newText);
      await fs.writeFile(path, updated);
      return {
        isError: false,
        content: "File updated successfully.",
      };
    } catch (err: unknown) {
      return {
        isError: true,
        content: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
