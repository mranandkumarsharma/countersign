#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { CrashPoint } from './gate.ts';
import { HOME, start } from './main.ts';
import { serveMcp } from './mcp.ts';
import { Store } from './store.ts';

const HELP = `Countersign: a person approves the exact request before an agent's browser sends it.

  countersign start                 start it, and open the address that it prints
      --port 7310                   another port
      --data ~/.countersign         another folder for its data
      --host 0.0.0.0 --url https://countersign.example.com
                                    let other computers reach it, behind your own https
  countersign practice              try it with a made-up payments website
  countersign mcp --site NAME       tools for an agent such as Claude Code (over stdio)
  countersign browser --site NAME   a browser for Playwright, Puppeteer or browser-use
      --task "Pay the invoices"     what the person who approves will see
  countersign verify                check that nobody changed the history

  mcp and browser read COUNTERSIGN_KEY (from the page "Agents"), and
  COUNTERSIGN_URL if it isn't http://127.0.0.1:7310.`;

const { values: o, positionals: [command] } = parseArgs({ allowPositionals: true, options: { port: { type: 'string' }, data: { type: 'string' }, host: { type: 'string' }, url: { type: 'string' }, site: { type: 'string' }, task: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
const data = o.data ? resolve(o.data) : HOME, address = process.env.COUNTERSIGN_URL ?? 'http://127.0.0.1:7310';
const fail = (text: string): never => { console.error(text); process.exit(1); };
const key = (): string => process.env.COUNTERSIGN_KEY ?? fail('Set COUNTERSIGN_KEY to the key of an agent. You get one on the page "Agents".');

if (o.help || !command) console.log(HELP);
else if (command === 'start' || command === 'practice') {
  const crash = process.env.COUNTERSIGN_CRASH_AT as CrashPoint | undefined; // for the tests: a real kill, as in a power cut
  const options = { port: Number(o.port ?? 7310), ...o.host ? { host: o.host } : {}, ...o.url ? { url: o.url } : {}, ...crash ? { at: (p: CrashPoint) => { if (p === crash) process.kill(process.pid, 'SIGKILL'); } } : {} };
  if (o.host && !['127.0.0.1', 'localhost'].includes(o.host) && !o.url?.startsWith('https://')) fail('Other computers may only reach it over https. Put it behind a proxy that does https, and say its address with --url.');
  const run = command === 'practice' ? (await import('../sample/practice.ts')).practice(options, o.data && resolve(o.data)) : start({ ...options, data });
  const app = await run.catch((error: Error) => fail(/EADDRINUSE/.test(String(error)) ? `Port ${options.port} is in use. Is Countersign already running? Choose another one with --port.` : String(error)));
  console.log(app.setup ? `Open this once, to make the first account:\n${app.setup}` : `Ready: ${app.address}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void app.stop().finally(() => process.exit(0)));
} else if (command === 'mcp') await serveMcp(address, key(), o.site);
else if (command === 'browser') {
  const r = await fetch(new URL('/agent/browser', address), { method: 'POST', headers: { authorization: `Bearer ${key()}`, 'content-type': 'application/json' }, body: JSON.stringify({ site: o.site, task: o.task }) }).catch(() => fail(`Countersign isn't running at ${address}.`));
  const answer = await r.json() as { cdp?: string; error?: string };
  if (!answer.cdp) fail(answer.error ?? 'It didn\'t work.');
  console.log(answer.cdp);
} else if (command === 'verify') {
  if (!existsSync(join(data, 'countersign.db'))) fail(`There is no Countersign data in ${data}.`);
  const store = new Store(join(data, 'countersign.db')), { lines, broken, last } = store.verify();
  store.close();
  if (broken) fail(`The history was changed at line ${broken}.`);
  console.log(`The history is whole: ${lines} lines, last hash ${last}`);
} else fail(`There is no command "${command}".\n\n${HELP}`);
