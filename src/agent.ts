#!/usr/bin/env node

import * as acp from "@agentclientprotocol/sdk";
import Anthropic from "@anthropic-ai/sdk";
import { Readable, Writable } from "node:stream";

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

interface Session {
  cwd: string;
  messages: Anthropic.MessageParam[];
  abort: AbortController | null;
}

class DemoAgent implements acp.Agent {
  private connection: acp.AgentSideConnection;
  private sessions = new Map<string, Session>();
  private anthropic = new Anthropic();

  constructor(connection: acp.AgentSideConnection) {
    this.connection = connection;
  }

  async initialize(
    _params: acp.InitializeRequest,
  ): Promise<acp.InitializeResponse> {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {},
      agentInfo: {
        name: "acp-demo",
        title: "ACP Demo Agent",
        version: "0.1.0",
      },
    };
  }

  async authenticate(
    _params: acp.AuthenticateRequest,
  ): Promise<acp.AuthenticateResponse> {
    return {};
  }

  async newSession(
    params: acp.NewSessionRequest,
  ): Promise<acp.NewSessionResponse> {
    const sessionId = crypto.randomUUID();
    this.sessions.set(sessionId, {
      cwd: params.cwd,
      messages: [],
      abort: null,
    });
    return { sessionId };
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error("Session not found");

    session.abort = new AbortController();

    const userText = params.prompt
      .filter((b): b is acp.TextContent & { type: "text" } => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    session.messages.push({ role: "user", content: userText });

    try {
      return await this.agentLoop(params.sessionId, session);
    } catch (err) {
      if (session.abort.signal.aborted) return { stopReason: "cancelled" };
      throw err;
    } finally {
      session.abort = null;
    }
  }

  private async agentLoop(
    sessionId: string,
    session: Session,
  ): Promise<acp.PromptResponse> {
    while (true) {
      const stream = this.anthropic.messages.stream(
        {
          model: "claude-sonnet-4-20250514",
          max_tokens: 8192,
          tools: TOOLS,
          system: `You are a helpful coding assistant. The user's working directory is: ${session.cwd}`,
          messages: session.messages,
        },
        { signal: session.abort!.signal },
      );

      stream.on("text", (text) => {
        this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
      });

      const message = await stream.finalMessage();
      session.messages.push({ role: "assistant", content: message.content });

      if (message.stop_reason !== "tool_use") {
        const stopReason =
          message.stop_reason === "max_tokens" ? "max_tokens" : "end_turn";
        return { stopReason };
      }

      const toolResults: Anthropic.ToolResultBlockParam[] = [];

      for (const block of message.content) {
        if (block.type !== "tool_use") continue;
        toolResults.push(
          await this.handleToolCall(
            sessionId,
            session,
            block.id,
            block.name,
            block.input as Record<string, unknown>,
          ),
        );
      }

      session.messages.push({ role: "user", content: toolResults });
    }
  }

  private async handleToolCall(
    sessionId: string,
    session: Session,
    toolCallId: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<Anthropic.ToolResultBlockParam> {
    if (name === "read_file") {
      return this.handleReadFile(sessionId, toolCallId, input);
    }
    if (name === "edit_file") {
      return this.handleEditFile(sessionId, toolCallId, input);
    }
    if (name === "bash") {
      return this.handleRunCommand(sessionId, session, toolCallId, input);
    }
    return {
      type: "tool_result",
      tool_use_id: toolCallId,
      content: `Unknown tool: ${name}`,
      is_error: true,
    };
  }

  private async handleReadFile(
    sessionId: string,
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<Anthropic.ToolResultBlockParam> {
    const path = input.path as string;

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Read ${path}`,
        kind: "read",
        status: "in_progress",
        locations: [{ path }],
      },
    });

    let content = "";
    let is_error = false;

    try {
      const result = await this.connection.readTextFile({ sessionId, path });
      content = result.content;
    } catch (err: unknown) {
      content = err instanceof Error ? err.message : String(err);
      is_error = true;
    }

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: is_error ? "failed" : "completed",
      },
    });

    return { type: "tool_result", tool_use_id: toolCallId, content, is_error };
  }

  private async handleEditFile(
    sessionId: string,
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<Anthropic.ToolResultBlockParam> {
    const path = input.path as string;
    const oldText = input.old_text as string;
    const newText = input.new_text as string;

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `Edit ${path}`,
        kind: "edit",
        status: "in_progress",
        locations: [{ path }],
      },
    });

    let content = "";
    let is_error = false;

    try {
      const result = await this.connection.readTextFile({ sessionId, path });
      if (!result.content.includes(oldText)) {
        throw new Error("old_text not found in file");
      }
      const updated = result.content.replace(oldText, newText);
      await this.connection.writeTextFile({
        sessionId,
        path,
        content: updated,
      });
      content = "File updated successfully.";
    } catch (err: unknown) {
      content = err instanceof Error ? err.message : String(err);
      is_error = true;
    }

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: is_error ? "failed" : "completed",
      },
    });

    return { type: "tool_result", tool_use_id: toolCallId, content, is_error };
  }

  private async handleRunCommand(
    sessionId: string,
    session: Session,
    toolCallId: string,
    input: Record<string, unknown>,
  ): Promise<Anthropic.ToolResultBlockParam> {
    const command = input.command as string;
    const args = (input.args as string[]) ?? [];

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `$ ${command} ${args.join(" ")}`.trim(),
        kind: "execute",
        status: "in_progress",
      },
    });

    const terminal = await this.connection.createTerminal({
      sessionId,
      command,
      args,
      cwd: session.cwd,
    });

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        content: [{ type: "terminal", terminalId: terminal.id }],
      },
    });

    const exit = await terminal.waitForExit();
    const { output } = await terminal.currentOutput();
    await terminal.release();

    const succeeded = exit.exitCode === 0;

    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: succeeded ? "completed" : "failed",
      },
    });

    return {
      type: "tool_result",
      tool_use_id: toolCallId,
      content:
        output || (succeeded ? "(no output)" : `Exit code: ${exit.exitCode}`),
      is_error: !succeeded,
    };
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    this.sessions.get(params.sessionId)?.abort?.abort();
  }
}

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

new acp.AgentSideConnection((conn) => new DemoAgent(conn), stream);
