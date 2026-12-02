import { cac } from "cac";
import { normalizeCacArgs, restoreCacValues } from "./cli/cac-compat.ts";
import { registerExportCommand } from "./cli/export.ts";
import { registerFetchCommand } from "./cli/fetch.ts";
import { registerImportCommand } from "./cli/import.ts";
import { registerStatsCommand } from "./cli/stats.ts";

async function main(): Promise<void> {
  const cli = cac("bun run start")
    .usage("<command> [options]\n  $ bun run start <appid> [options]")
    .option("-h, --help", "Show this help");

  registerFetchCommand(cli);
  registerExportCommand(cli);
  registerImportCommand(cli);
  registerStatsCommand(cli);
  cli.command("help [command]", "Show help for a command").action((name?: string) => {
    if (name === undefined) {
      cli.globalCommand.outputHelp();
      return;
    }
    const command = cli.commands.find((candidate) => candidate.isMatched(name));
    if (!command) throw new Error(`Unknown command '${name}'.`);
    command.outputHelp();
  });

  const firstArg = Bun.argv[2];
  if (firstArg === undefined || firstArg === "--help" || firstArg === "-h") {
    cli.outputHelp();
    return;
  }

  // Legacy fetch syntax accepts an App ID or options directly after `start`.
  const shorthand = /^\d+$/.test(firstArg) || firstArg.startsWith("-");
  const commandName = shorthand ? "fetch" : firstArg;
  const commandArgs = Bun.argv.slice(shorthand ? 2 : 3);

  try {
    cli.parse(
      [...Bun.argv.slice(0, 2), commandName, ...normalizeCacArgs(cli, commandArgs)],
      { run: false },
    );
    if (cli.matchedCommand === undefined) {
      throw new Error(`Unknown command '${commandName}'. Run 'bun run start --help' for usage.`);
    }

    restoreCacValues(cli);
    // Help still checks options, but it can be shown without required positional arguments.
    if (cli.options.help) {
      cli.matchedCommand.checkUnknownOptions();
      cli.matchedCommand.checkOptionValue();
      cli.outputHelp();
      return;
    }
    await cli.runMatchedCommand();
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.name === "CACError" && message.startsWith("Unused args: ")) {
      const hint = commandName === "export" || commandName === "stats"
        ? " Use --appid <number> to select an app."
        : "";
      message = `Unexpected argument for '${commandName}': ${message.slice("Unused args: ".length)}.${hint}`;
    }
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
