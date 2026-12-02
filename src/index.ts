import { printCommandHelp } from "./cli/args.ts";
import { exportHelp, handleExportCli } from "./cli/export.ts";
import { fetchHelp, handleFetchCli } from "./cli/fetch.ts";
import { handleImportCli, importHelp } from "./cli/import.ts";
import { handleStatsCli, statsHelp } from "./cli/stats.ts";

const commands = {
  fetch: { help: fetchHelp, run: handleFetchCli },
  export: { help: exportHelp, run: handleExportCli },
  import: { help: importHelp, run: handleImportCli },
  stats: { help: statsHelp, run: handleStatsCli },
};

function isCommand(arg: string): arg is keyof typeof commands {
  return Object.hasOwn(commands, arg);
}

function printUsage(): void {
  console.log(`Steam Reviews Downloader

Usage: bun run start <command> [options]
       bun run start <appid> [options]

Commands:
  fetch <appid>  Fetch or resume reviews
  export         Export stored reviews
  import <file>  Import a review dump
  stats          Show stored reviews and fetch progress

Run 'bun run start <command> --help' for command options.`);
}

async function main(): Promise<void> {
  const argv = Bun.argv.slice(2);
  const [firstArg, ...args] = argv;

  if (firstArg === undefined || firstArg === "-h" || firstArg === "--help") {
    printUsage();
    return;
  }

  try {
    if (firstArg === "help") {
      const [command, ...extra] = args;
      if (command !== undefined && !isCommand(command)) {
        throw new Error(`Unknown command '${command}'.`);
      }
      if (extra.length > 0) {
        throw new Error(`Unexpected argument '${extra[0]}' for 'help'.`);
      }
      if (command === undefined) {
        printUsage();
      } else {
        printCommandHelp(commands[command].help);
      }
      return;
    }

    if (isCommand(firstArg)) {
      await commands[firstArg].run(args);
      return;
    }

    if (!/^\d+$/.test(firstArg) && !firstArg.startsWith("-")) {
      throw new Error(`Unknown command '${firstArg}'. Run 'bun run start --help' for usage.`);
    }
    await handleFetchCli(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
