#!/usr/bin/env node
import { Command } from "commander";
import { login } from "./oauth.js";
import { clearConfig, readConfig, updateConfig, CONFIG_PATH } from "./config.js";
import { McpClient } from "./mcp.js";
import { registerToolCommand, printToolResult } from "./tools.js";

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("krisp")
    .description(
      "Access your Krisp data via the Krisp MCP server (https://mcp.krisp.ai/mcp).\n" +
        "Run `krisp auth` first to sign in. Each MCP tool is exposed as its own subcommand.",
    )
    .version("0.1.0");

  program
    .command("auth")
    .alias("login")
    .summary("Sign in to Krisp via the browser")
    .description(
      `Sign in to Krisp via the browser (OAuth 2.1 + PKCE). Credentials are stored in ${CONFIG_PATH}.`,
    )
    .action(async () => {
      await login();
      console.error("Signed in. Fetching tool catalog...");
      const client = new McpClient();
      const tools = await client.listTools();
      await updateConfig({ tools });
      console.error(`Loaded ${tools.length} tool${tools.length === 1 ? "" : "s"}.`);
      console.error("Run `krisp tools` to list them or `krisp --help` to see subcommands.");
    });

  program
    .command("logout")
    .summary("Delete saved credentials")
    .description(`Delete saved credentials (${CONFIG_PATH}).`)
    .action(async () => {
      await clearConfig();
      console.error("Signed out.");
    });

  program
    .command("tools")
    .summary("List tools exposed by Krisp MCP")
    .description("List all tools exposed by the Krisp MCP server.")
    .option("-r, --refresh", "Re-fetch the tool catalog from the server")
    .option("--json", "Output raw JSON")
    .action(async (opts: { refresh?: boolean; json?: boolean }) => {
      const cfg = await readConfig();
      let tools = cfg.tools ?? [];
      if (opts.refresh || tools.length === 0) {
        const client = new McpClient();
        tools = await client.listTools();
        await updateConfig({ tools });
      }
      if (opts.json) {
        process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
        return;
      }
      if (tools.length === 0) {
        console.error("No tools available.");
        return;
      }
      for (const tool of tools) {
        process.stdout.write(`\n\x1b[1m${tool.name}\x1b[0m\n`);
        if (tool.description) {
          for (const line of tool.description.split("\n")) {
            process.stdout.write(`  ${line}\n`);
          }
        }
      }
      process.stdout.write("\n");
    });

  program
    .command("call")
    .summary("Call any MCP tool by name")
    .description(
      "Call any MCP tool by name. Pass arguments either via --args '<json>' or as key=value pairs.",
    )
    .argument("<tool>", "Tool name (e.g. list_meetings)")
    .argument("[pairs...]", "key=value arguments (values parsed as JSON when possible)")
    .option("--args <json>", "JSON object of arguments")
    .option("--json", "Output raw JSON result")
    .action(
      async (
        tool: string,
        pairs: string[] | undefined,
        opts: { args?: string; json?: boolean },
      ) => {
        const args: Record<string, unknown> = {};
        if (opts.args) {
          const parsed = JSON.parse(opts.args);
          if (parsed && typeof parsed === "object") Object.assign(args, parsed);
        }
        for (const pair of pairs ?? []) {
          const eq = pair.indexOf("=");
          if (eq < 0) throw new Error(`Invalid argument (expected key=value): ${pair}`);
          const key = pair.slice(0, eq);
          const raw = pair.slice(eq + 1);
          try {
            args[key] = JSON.parse(raw);
          } catch {
            args[key] = raw;
          }
        }
        const client = new McpClient();
        const result = await client.callTool(tool, args);
        printToolResult(result, Boolean(opts.json));
      },
    );

  // Register a subcommand per cached MCP tool so each tool gets its own typed CLI action.
  const cfg = await readConfig();
  for (const tool of cfg.tools ?? []) {
    try {
      registerToolCommand(program, tool);
    } catch (err) {
      console.error(`Warning: could not register subcommand for ${tool.name}: ${(err as Error).message}`);
    }
  }

  program.showHelpAfterError();
  await program.parseAsync(process.argv);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\x1b[31merror:\x1b[0m ${msg}`);
  process.exit(1);
});
