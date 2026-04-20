import { getAccessToken, refreshAccessToken, MCP_URL } from "./oauth.js";
import type { ToolDef } from "./config.js";

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: JsonRpcError;
}

const PROTOCOL_VERSION = "2025-06-18";

export class McpClient {
  private sessionId?: string;
  private nextId = 1;
  private initialized = false;

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "krisp-cli", version: "0.1.0" },
    });
    await this.notify("notifications/initialized");
    this.initialized = true;
  }

  async listTools(): Promise<ToolDef[]> {
    await this.ensureInitialized();
    const result = (await this.rpc("tools/list")) as { tools: ToolDef[] };
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ensureInitialized();
    return this.rpc("tools/call", { name, arguments: args });
  }

  private async rpc(method: string, params?: unknown, retried = false): Promise<unknown> {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const token = await getAccessToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const res = await fetch(MCP_URL, { method: "POST", headers, body });

    if (res.status === 401 && !retried) {
      await refreshAccessToken();
      return this.rpc(method, params, true);
    }
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
    }

    const newSession = res.headers.get("mcp-session-id");
    if (newSession) this.sessionId = newSession;

    const contentType = res.headers.get("content-type") ?? "";
    const response = await readJsonRpc(res, contentType, id);
    if (response.error) {
      throw new Error(`MCP error (${response.error.code}): ${response.error.message}`);
    }
    return response.result;
  }

  private async notify(method: string, params?: unknown): Promise<void> {
    const body = JSON.stringify({ jsonrpc: "2.0", method, params });
    const token = await getAccessToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    await fetch(MCP_URL, { method: "POST", headers, body });
  }
}

async function readJsonRpc(
  res: Response,
  contentType: string,
  expectedId: number,
): Promise<JsonRpcResponse> {
  if (contentType.includes("text/event-stream")) {
    const text = await res.text();
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const payload = dataLines.join("\n");
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed.id === expectedId) return parsed;
      } catch {
        /* skip non-JSON data frames */
      }
    }
    throw new Error(`No MCP response found for request id ${expectedId}`);
  }
  return (await res.json()) as JsonRpcResponse;
}
