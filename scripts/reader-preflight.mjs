import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadReaderEnvironment, readProductionReaderConfig } from './reader-config.mjs';

try {
  readProductionReaderConfig(loadReaderEnvironment(fileURLToPath(new URL('../', import.meta.url))));
  console.log('Production reader and public AI Search configuration is valid. Deployment target and Clerk issuer will be checked again.');
} catch (error) {
  console.error(error instanceof assert.AssertionError ? error.message.split('\n')[0] : 'Could not read the local production reader configuration.');
  process.exitCode = 1;
}
