#!/usr/bin/env bun
import { loadConfig } from "./config.js";
import { serveCommand, probeCommand, listCommand, watchCommand, bestCommand } from "./cli/commands.js";

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "serve";
  const config = loadConfig(args.slice(1));

  switch (command) {
    case "serve":
      // Bun reads this once at startup, before JS can change process.env.
      // Keep operator overrides and allow room for probes beside forwards.
      const exec = "execve" in process && process.execve;
      if (typeof exec === "function" && process.platform !== "win32" && !process.env.BUN_CONFIG_MAX_HTTP_REQUESTS) {
        exec(process.execPath, process.argv, {
          ...process.env, BUN_CONFIG_MAX_HTTP_REQUESTS: String(config.limits.globalConcurrency + 384),
        });
      }
      await serveCommand(config);
      break;
    case "probe":
      await probeCommand(config);
      break;
    case "list":
      await listCommand(config);
      break;
    case "watch":
      await watchCommand(config);
      break;
    case "best":
      await bestCommand(config);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.error("Usage: omnipoint <serve|probe|list|watch|best> [options]");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
