// Isolated browser of a scenario job (process runner: allowlisted env, private HOME). The first line on stdin is
// {spec, credentials}; then JSON lines {id, method, params} -> {id, result | error}. Credentials are never written anywhere.
import readline from 'node:readline';
import {redactText} from '../../shared/redact.ts';
import {Pages} from './pages.ts';

const lines = readline.createInterface({input: process.stdin})[Symbol.asyncIterator]();
const {spec, credentials} = JSON.parse((await lines.next()).value ?? '{}');
const pages = new Pages(spec, credentials);
for (let next = await lines.next(); !next.done; next = await lines.next()) {
  const {id, method, params} = JSON.parse(next.value);
  let answer: {id: number; result?: unknown; error?: string};
  try {
    answer = {id, result: method === 'clear' ? (await pages.clear(), true) : method === 'weak' ? await pages.weak(params.attempt, params.shot) : method === 'form' ? await pages.form(params.attempt, params.shot) : await pages.step(params.step, params.shot)};
  } catch (e) {
    answer = {id, error: redactText(String((e as Error).message)).slice(0, 400)};
  }
  process.stdout.write(JSON.stringify(answer) + '\n');
}
await pages.close();
process.exit(0);
