import { runIterateCli } from './cliRun';

// Solver diagnostics belong in stderr; stdout remains a machine-readable result for the agent loop.
console.log = console.error.bind(console);
const { code, stdout } = await runIterateCli(process.argv.slice(2));
process.stdout.write(stdout);
process.exitCode = code;
