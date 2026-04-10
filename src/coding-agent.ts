import { AgentSideConnection, SessionId } from "@agentclientprotocol/sdk";
import { SessionNotification } from "@agentclientprotocol/sdk/dist/schema/index.js";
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
  {
    name: "bash",
    description:
      "Run a shell command and return its output. Use this for installing dependencies, running tests, linting, etc.",
    input_schema: {
      type: "object" as const,
      properties: {
        command: { type: "string", description: "The command to run" },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments to pass to the command",
        },
      },
      required: ["command"],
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

  constructor(
    private cwd: string,
    private connection: AgentSideConnection,
    private sessionId: SessionId,
  ) {}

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

      stream.on("text", (text) => {
        this.connection.sessionUpdate({
          sessionId: this.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
      });

      stream.on("text", (text) => {
        this.connection.sessionUpdate({
          sessionId: this.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
      });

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
        result = await this.handleReadFile(toolCallId, input);
        break;
      case "edit_file":
        result = await this.handleEditFile(toolCallId, input);
        break;
      case "bash":
        result = await this.handleBash(toolCallId, input);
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
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<ToolResult> {
    const path = input.path as string;

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Read ${path}`,
        kind: "read",
        status: "in_progress",
        locations: [{ path }],
      },
    });

    let isError = false;
    let content;
    try {
      const result = await this.connection.readTextFile({
        sessionId: this.sessionId,
        path,
      });
      content = result.content;
    } catch (err: unknown) {
      isError = true;
      content = err instanceof Error ? err.message : String(err);
    }

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: isError ? "failed" : "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "```\n" + content + "\n```" },
          },
        ],
      },
    });

    return { isError: isError, content };
  }

  private async handleEditFile(
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<ToolResult> {
    const path = input.path as string;
    const oldText = input.old_text as string;
    const newText = input.new_text as string;

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Edit ${path}`,
        kind: "edit",
        status: "in_progress",
        locations: [{ path }],
      },
    });

    let content;
    let isError = false;
    let toolCallContent: any[] = [];
    try {
      const result = await this.connection.readTextFile({
        sessionId: this.sessionId,
        path,
      });
      const fileOldText = result.content;

      if (!fileOldText.includes(oldText)) {
        throw new Error("old_text not found in file");
      }
      const fileNewText = fileOldText.replace(oldText, newText);
      await this.connection.writeTextFile({
        sessionId: this.sessionId,
        path,
        content: fileNewText,
      });
      toolCallContent = [
        {
          type: "diff",
          path,
          oldText: fileOldText,
          newText: fileNewText,
        },
      ];
      content = "File updated successfully.";
    } catch (err: unknown) {
      isError = true;
      content = err instanceof Error ? err.message : String(err);
    }

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: isError ? "failed" : "completed",
        content: toolCallContent,
      },
    });

    return { isError: isError, content };
  }

  private async handleBash(
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<ToolResult> {
    const command = input.command as string;
    const args = (input.args as string[] | undefined) ?? [];

    const terminal = await this.connection.createTerminal({
      sessionId: this.sessionId,
      command,
      args,
      cwd: this.cwd,
    });

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Run \`${command}${args.length ? " " + args.join(" ") : ""}\``,
        kind: "execute",
        status: "in_progress",
        content: [
          {
            type: "terminal",
            terminalId: terminal.id,
          },
        ],
      },
    });

    let isError = false;
    let content: string;

    try {
      const exit = await terminal.waitForExit();
      const { output } = await terminal.currentOutput();
      content = output;

      if (exit.exitCode !== null && exit.exitCode !== 0) {
        isError = true;
        content = `Command exited with code ${exit.exitCode}\n${output}`;
      } else if (exit.signal) {
        isError = true;
        content = `Command terminated by signal ${exit.signal}\n${output}`;
      }
    } catch (err: unknown) {
      isError = true;
      content = err instanceof Error ? err.message : String(err);
    } finally {
      await terminal.release();
    }

    await this.connection.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: isError ? "failed" : "completed",
      },
    });

    return { isError, content };
  }
}
