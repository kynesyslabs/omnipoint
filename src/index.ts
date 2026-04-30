#!/usr/bin/env bun
import { loadConfig } from "./config.js";
import { serveCommand, probeCommand, listCommand, watchCommand, bestCommand } from "./cli/commands.js";

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "serve";
  const config = loadConfig(args.slice(1));

  switch (command) {
    case "serve":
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
