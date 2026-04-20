import type { Command } from "commander";
import type { ToolDef } from "./config.js";
import { McpClient } from "./mcp.js";

interface JsonSchemaProp {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchemaProp;
}

interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchemaProp>;
  required?: string[];
}

const BUILTIN_COMMANDS = new Set([
  "auth",
  "login",
  "logout",
  "tools",
  "call",
  "whoami",
  "help",
]);

export function sanitizeCommandName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
}

function flagFromKey(key: string): string {
  return `--${key.replace(/_/g, "-").replace(/[^a-zA-Z0-9-]/g, "-")}`;
}

function camelCase(key: string): string {
  return key.replace(/[-_]([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
}

function coerce(value: unknown, prop: JsonSchemaProp | undefined): unknown {
  const type = Array.isArray(prop?.type) ? prop?.type[0] : prop?.type;
  if (value === undefined || value === null) return value;
  if (type === "integer" || type === "number") {
    const n = Number(value);
    if (Number.isNaN(n)) throw new Error(`Expected number, got: ${String(value)}`);
    return n;
  }
  if (type === "boolean") return Boolean(value);
  if (type === "array" || type === "object") {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      throw new Error(`Expected JSON for ${type}, got: ${value}`);
    }
  }
  return value;
}

function shortSummary(text: string, max = 70): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length <= max) return firstLine;
  return firstLine.slice(0, max - 1).trimEnd() + "…";
}

export function registerToolCommand(program: Command, tool: ToolDef): Command | null {
  const cmdName = sanitizeCommandName(tool.name);
  if (!cmdName || BUILTIN_COMMANDS.has(cmdName)) return null;

  const cmd = program.command(cmdName);
  if (tool.description) {
    cmd.summary(shortSummary(tool.description));
    cmd.description(tool.description);
  }

  const schema = (tool.inputSchema ?? {}) as JsonSchema;
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);

  const optionKeys: { camel: string; original: string }[] = [];

  for (const [key, prop] of Object.entries(properties)) {
    const flag = flagFromKey(key);
    const camel = camelCase(key);
    optionKeys.push({ camel, original: key });

    const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
    const descParts: string[] = [];
    if (prop.description) descParts.push(prop.description);
    if (prop.enum) descParts.push(`(one of: ${prop.enum.join(", ")})`);
    if (type && type !== "string") descParts.push(`[${type}]`);
    const desc = descParts.join(" ") || key;

    if (type === "boolean") {
      cmd.option(flag, desc);
      continue;
    }
    const isJson = type === "object" || type === "array";
    const label = isJson ? `${flag} <json>` : `${flag} <value>`;
    if (required.has(key)) cmd.requiredOption(label, desc);
    else cmd.option(label, desc);
  }

  cmd.option("--json", "Output raw JSON result");
  cmd.action(async (opts: Record<string, unknown>) => {
    const args: Record<string, unknown> = {};
    for (const { camel, original } of optionKeys) {
      if (opts[camel] === undefined) continue;
      args[original] = coerce(opts[camel], properties[original]);
    }
    const client = new McpClient();
    const result = await client.callTool(tool.name, args);
    printToolResult(result, Boolean(opts.json));
  });

  return cmd;
}

export function printToolResult(result: unknown, asJson = false): void {
  if (asJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  if (
    result &&
    typeof result === "object" &&
    "content" in result &&
    Array.isArray((result as { content: unknown[] }).content)
  ) {
    const r = result as { content: Array<Record<string, unknown>>; isError?: boolean };
    for (const item of r.content) {
      if (item.type === "text" && typeof item.text === "string") {
        process.stdout.write(item.text + "\n");
      } else {
        process.stdout.write(JSON.stringify(item, null, 2) + "\n");
      }
    }
    if (r.isError) process.exitCode = 1;
    return;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
