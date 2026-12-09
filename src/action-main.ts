import { runAction } from "./action.js";

process.exitCode = await runAction({ env: process.env });
