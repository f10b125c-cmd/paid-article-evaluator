import { readFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { saveReadingProgress } from '../src/operations/reading-progress.mjs';
const path = resolve(process.argv[2] ?? ''), rel = relative(resolve('.codex-runtime/incoming'), path);
if (!rel || rel.startsWith('..') || rel.startsWith('/')) throw new Error('INPUT_MUST_BE_IN_INCOMING_DIRECTORY');
const text = await readFile(path, 'utf8');
if (text.length > 50_000) throw new Error('INPUT_TOO_LARGE');
console.log(JSON.stringify(await saveReadingProgress(JSON.parse(text))));
