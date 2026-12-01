#!/usr/bin/env node
import { registerCommands } from './cli/commands.js';
import { program } from './cli/program.js';

// Reject old credential flags before Commander can echo their secret values in diagnostics.
if (process.argv.slice(2).some((arg) => /^--cookie(?:-file)?(?:=|$)/.test(arg))) {
  console.error('不再支持手动 Cookie 参数，请运行 `wenku8 login` 使用账号登录。');
  process.exit(1);
}

registerCommands();
program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
