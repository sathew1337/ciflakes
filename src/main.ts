import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const HELP = `ciflakes ${pkg.version}

Find GitHub Actions jobs that fail and then pass on the same commit.

Usage
  ciflakes [owner/repo] [options]

Options
  -h, --help       Show this help
  -v, --version    Show the version
`;

export function run(argv: string[], io: Io): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun "ciflakes --help" for usage.\n`);
    return 2;
  }

  if (parsed.values.version) {
    io.stdout(`${pkg.version}\n`);
    return 0;
  }

  if (parsed.values.help || parsed.positionals.length === 0) {
    io.stdout(HELP);
    return 0;
  }

  io.stderr("Analysis is not implemented yet. This is a placeholder release.\n");
  return 1;
}
