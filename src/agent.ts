import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { CodingAgent, ToolResult } from "./coding-agent.js";
import { extractText } from "./helpers.js";

class AcpAgent implements acp.Agent {
  connection: acp.AgentSideConnection;
  sessions: Map<acp.SessionId, CodingAgent>;

  constructor(connection: acp.AgentSideConnection) {
    this.connection = connection;
    this.sessions = new Map();
  }

  async initialize(
    _params: acp.InitializeRequest,
  ): Promise<acp.InitializeResponse> {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
    };
  }

  async authenticate(
    _params: acp.AuthenticateRequest,
  ): Promise<acp.AuthenticateResponse | void> {}

  async newSession(
    params: acp.NewSessionRequest,
  ): Promise<acp.NewSessionResponse> {
    const id = crypto.randomUUID();
    const agent = new CodingAgent(params.cwd, this.connection, id);
    this.sessions.set(id, agent);

    return {
      sessionId: id,
    };
  }

  async prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    const agent = this.sessions.get(params.sessionId);
    if (!agent) {
      throw new Error(`Session not found: ${params.sessionId}`);
    }
    const text = extractText(params.prompt);
    const stopReason = await agent.prompt(text);
    return {
      stopReason,
    };
  }

  async cancel(params: acp.CancelNotification): Promise<void> {
    const agent = this.sessions.get(params.sessionId);
    if (!agent) {
      throw new Error(`Session not found: ${params.sessionId}`);
    }
    agent.cancel();
  }
}

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

new acp.AgentSideConnection((conn) => new AcpAgent(conn), stream);
