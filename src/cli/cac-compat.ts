import type { CAC } from "cac";

interface Flag {
  longName: string;
  isBoolean: boolean;
}

// A process argument cannot contain NUL, so it can mark a value without changing its text.
const literalPrefix = "\0";

function optionSpellings(rawName: string): string[] {
  return rawName.split(/[ ,]+/).filter((part) => part.startsWith("-"));
}

function decodeLiteral(value: string): string {
  return value.startsWith(literalPrefix) ? value.slice(1) : value;
}

export function normalizeCacArgs(cli: CAC, args: string[]): string[] {
  const flags = new Map<string, Flag>();
  for (const command of [cli.globalCommand, ...cli.commands]) {
    for (const option of command.options) {
      const spellings = optionSpellings(option.rawName);
      const longName = spellings.find((part) => part.startsWith("--"));
      if (longName === undefined) continue;
      for (const spelling of spellings) {
        flags.set(spelling, { longName, isBoolean: option.isBoolean === true });
      }
    }
  }

  const normalized: string[] = [];
  // Keep literal values as strings and send aliases through one spelling so CAC retains duplicates.
  for (const [index, arg] of args.entries()) {
    if (arg === "--") {
      normalized.push(...args.slice(index));
      break;
    }
    if (arg.startsWith("--")) {
      const [name = arg, value] = arg.split(/=(.*)/s, 2);
      const flag = flags.get(name);
      if (flag === undefined) throw new Error(`Unknown option '${name}'.`);
      if (value !== undefined && flag.isBoolean) {
        throw new Error(`Option '${name}' does not take an argument.`);
      }
      normalized.push(value === undefined ? arg : `${name}=${literalPrefix}${value}`);
    } else if (arg.startsWith("-") && arg !== "-") {
      for (let offset = 1; offset < arg.length; offset++) {
        const name = `-${arg[offset]}`;
        const flag = flags.get(name);
        if (flag === undefined) throw new Error(`Unknown option '${name}'.`);
        const attachedValue = flag.isBoolean ? "" : arg.slice(offset + 1);
        normalized.push(attachedValue ? `${flag.longName}=${literalPrefix}${attachedValue}` : flag.longName);
        if (!flag.isBoolean) break;
      }
    } else {
      normalized.push(literalPrefix + arg);
    }
  }
  return normalized;
}

export function restoreCacValues(cli: CAC): void {
  cli.args = [...cli.args.map(decodeLiteral), ...cli.options["--"]];
  if (cli.matchedCommand === undefined) return;

  for (const option of [...cli.globalCommand.options, ...cli.matchedCommand.options]) {
    const flag = optionSpellings(option.rawName).find((part) => part.startsWith("--"));
    const value: unknown = cli.options[option.name];
    if (Array.isArray(value)) throw new Error(`Pass ${flag} only once.`);
    if (typeof value !== "string") continue;

    const literal = decodeLiteral(value);
    if (literal.trim() === "") throw new Error(`${flag} requires a non-empty value.`);
    cli.options[option.name] = literal;
  }
}
