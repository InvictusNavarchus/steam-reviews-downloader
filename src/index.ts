import { cac } from "cac";
import { registerExportCommand } from "./cli/export.ts";
import { registerFetchCommand } from "./cli/fetch.ts";
import { registerImportCommand } from "./cli/import.ts";
import { registerMigrateCommand } from "./cli/migrate.ts";
import { registerStatsCommand } from "./cli/stats.ts";

async function main(): Promise<void> {
  const cli = cac("bun run start")
    .option("--db <file>", "SQLite database path", {
      default: "reviews.sqlite",
    })
    .option("-a, --appid <number>", "Steam App ID")
    .help();

  registerFetchCommand(cli);
  registerExportCommand(cli);
  registerImportCommand(cli);
  registerMigrateCommand(cli);
  registerStatsCommand(cli);
  if (Bun.argv.length === 2) {
    cli.outputHelp();
    return;
  }

  const { args, options } = cli.parse(Bun.argv, { run: false });
  if (options.help) return;
  if (!cli.matchedCommand) {
    throw new Error(
      args[0] ? `Unknown command '${args[0]}'.` : "A command is required.",
    );
  }
  if (options["--"].length > 0)
    throw new Error("Unexpected arguments after --.");

  const nonScalarOption = Object.entries(options).find(
    ([name, value]) => name !== "--" && typeof value === "object",
  );
  if (nonScalarOption) {
    const [name] = nonScalarOption;
    throw new Error(
      `Expected a single value for ${name.length === 1 ? "-" : "--"}${name}.`,
    );
  }
  await cli.runMatchedCommand();
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
