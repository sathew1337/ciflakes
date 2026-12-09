import { run } from "./main.js";

process.exitCode = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  isTTY: process.stderr.isTTY,
  stdoutIsTTY: process.stdout.isTTY,
  columns: process.stdout.columns,
});
