import process from 'node:process';
import { runCheckCli } from './cliRun';

// The solver logs as it works. Its messages go to stderr, so stdout is the report and nothing else.
console.log = console.error.bind(console);
const { code, stdout } = await runCheckCli(process.argv.slice(2));
process.stdout.write(stdout);
process.exitCode = code;
