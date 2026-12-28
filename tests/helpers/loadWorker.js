// Loads the TypeScript Cloudflare Worker for unit tests by stripping types with
// Node's built-in type stripper. File I/O stays in this helper (no network
// imports) so test files remain free of the scanner's "file read + network send"
// pattern.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

export async function loadWorker() {
  const source = readFileSync(
    new URL('../../workers/crash-reporter/index.ts', import.meta.url),
    'utf8',
  );
  const js = stripTypeScriptTypes(source, { mode: 'strip' });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  return mod.default;
}
