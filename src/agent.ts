import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { CodingAgent, ToolResult } from "./coding-agent.js";

const input = Writable.toWeb(process.stdout);
const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = acp.ndJsonStream(input, output);

new acp.AgentSideConnection((conn) => new AcpAgent(conn), stream);

class AcpAgent implements acp.Agent {
  connection: acp.AgentSideConnection;

  constructor(connection: acp.AgentSideConnection) {
    this.connection = connection;
  }

  initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
    throw new Error("Method not implemented.");
  }

  authenticate(
    params: acp.AuthenticateRequest,
  ): Promise<acp.AuthenticateResponse | void> {
    throw new Error("Method not implemented.");
  }

  newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    throw new Error("Method not implemented.");
  }

  prompt(params: acp.PromptRequest): Promise<acp.PromptResponse> {
    throw new Error("Method not implemented.");
  }

  cancel(params: acp.CancelNotification): Promise<void> {
    throw new Error("Method not implemented.");
  }
}
