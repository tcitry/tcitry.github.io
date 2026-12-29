// Private subprocess of target.py. Never pipe records to the terminal.
import { json } from 'node:stream/consumers';
import { localRecovery } from './local.mjs';

try {
  if (process.stdin.isTTY || process.stdout.isTTY || !process.env.HOME || process.env.HOME !== process.env.TMPDIR) {
    throw Error('INVALID_ENVIRONMENT');
  }
  const [input, verifyOnly] = await json(process.stdin);
  const report = await localRecovery(process.env.HOME, input, verifyOnly);
  console.log('VERIFIED ' + JSON.stringify(report));
} catch {
  process.exitCode = 1;
}
