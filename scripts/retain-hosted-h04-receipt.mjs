import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareH04Receipt } from './hosted-h04-receipt.mjs';

prepareH04Receipt(process.env, fileURLToPath(new URL('../', import.meta.url)),
  () => appendFileSync(process.env.GITHUB_OUTPUT, 'ready=true\n'));
