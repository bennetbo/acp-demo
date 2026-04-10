import {
  AgentSideConnection,
  ContentBlock,
  SessionId,
  TextContent,
} from "@agentclientprotocol/sdk";

export function extractText(prompt: ContentBlock[]): string {
  return prompt
    .filter((b): b is TextContent & { type: "text" } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}
