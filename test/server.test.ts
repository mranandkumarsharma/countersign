// The whole program over HTTP, as people and agents use it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright-core';
import { startPortal, type Portal } from '../sample/portal.ts';
import { payRule, RECORDS } from '../sample/practice.ts';
import type { Send, State } from '../src/store.ts';
import { changes, folder, sleep, until } from './help.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
type App = { child: ChildProcess; url: string; first: string };
async function start(data: string, env: { [key: string]: string } = {}): Promise<App> {
  const child = spawn(process.execPath, [cli, 'start', '--port', '0', '--data', data], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout!.on('data', d => { out += d; });
  const first = await until(() => { if (child.exitCode !== null) throw new Error('Countersign quit'); return /http:\/\/\S+/.exec(out)?.[0]; });
  return { child, url: new URL(first).origin, first };
}
type Me = { get(path: string): Promise<any>; post(path: string, body?: object, headers?: object): Promise<{ status: number; body: any }> };
function person(app: App): Me {
  let cookie = '';
  return {
    get: async path => (await fetch(app.url + path, { headers: { cookie } })).json(),
    post: async (path, body = {}, headers = {}) => { const r = await fetch(app.url + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: app.url, cookie, ...headers }, body: JSON.stringify(body) }); cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return { status: r.status, body: await r.json() }; },
  };
}
const PASSWORD = 'a long password';
async function ready(env = {}): Promise<{ app: App; me: Me; portal: Portal; data: string; key: string; site: number; close(): Promise<void>; again(): Promise<void> }> {
  const data = folder(), portal = await startPortal(), app = await start(data, env), me = person(app);
  assert.equal((await me.post('/api/setup', { token: app.first.split('setup-')[1], name: 'Meera', email: 'meera@example.com', password: PASSWORD })).status, 200);
  await me.post('/api/list', { name: 'Approved invoices', csv: [['invoice', 'vendor', 'account', 'amount'], ...RECORDS].map(r => r.join(',')).join('\n') });
  const site = (await me.post('/api/site', { name: 'Portal', origin: portal.origin })).body.id;
  const list = (await me.get('/api/state')).lists[0].id;
  assert.equal((await me.post('/api/rule', { site, rule: { ...payRule(list), above: undefined } })).status, 200);
  const { key } = (await me.post('/api/agent', { name: 'Claude' })).body;
  const world = { app, me, portal, data, key, site,
    again: async () => { world.app = await start(data); world.me = person(world.app); await world.me.post('/api/sign-in', { email: 'meera@example.com', password: PASSWORD }); },
    close: async () => { world.app.child.kill('SIGTERM'); await Promise.race([once(world.app.child, 'exit'), sleep(3000)]); world.app.child.kill('SIGKILL'); portal.server.closeAllConnections(); portal.server.close(); rmSync(data, { recursive: true, force: true }); } };
  return world;
}
const agent = (url: string, key: string) => async (path: string, body: object) => { const r = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null); return r ? { status: r.status, ...await r.json() as any } : { status: 0 }; };
async function payAs(call: ReturnType<typeof agent>, row: string[]): Promise<any> {
  const { session } = await call('/agent/start', { site: 'Portal', task: `Pay ${row[0]}` }), { page } = await call('/agent/do', { session, do: 'open', url: '/payments/new' });
  const ref = (what: string) => new RegExp(`${what}[^\\n]*\\[ref=(\\w+)\\]`).exec(page)![1];
  await call('/agent/do', { session, do: 'fill', fields: [['Pay to', row[1]], ['Account', row[2]], ['Amount', row[3]], ['Reference', row[0]]].map(([l, value]) => ({ ref: ref(`textbox "${l}"`), value })) });
  return call('/agent/do', { session, do: 'press', ref: ref('button "Submit payment"') });
}
const request = (me: Me, state: State): Promise<Send> => until(async () => (await me.get('/api/state')).sends?.find((s: Send) => s.state === state));

describe('the whole program', { concurrency: 4 }, () => {
  test('Claude Code\'s way in: MCP tools, and an answer from a person', async () => {
    const w = await ready();
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--site', 'Portal'], env: { ...process.env as { [k: string]: string }, COUNTERSIGN_KEY: w.key, COUNTERSIGN_URL: w.app.url } }));
      assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['open', 'look', 'fill', 'press', 'key', 'wait']);
      const use = async (name: string, args = {}) => ((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text;
      const page = await use('open', { url: '/payments/new', task: 'Pay INV-2041' }), ref = (what: string) => new RegExp(`${what}[^\\n]*\\[ref=(\\w+)\\]`).exec(page)![1];
      await use('fill', { fields: [['Pay to', RECORDS[0]![1]], ['Account', RECORDS[0]![2]], ['Amount', '18400'], ['Reference', 'INV-2041']].map(([l, value]) => ({ ref: ref(`textbox "${l}"`), value })) });
      assert.match(await use('press', { ref: ref('button "Submit payment"') }), /Number 1, Pay an invoice: It waits for a person/);
      const asked = await request(w.me, 'waiting');
      assert.equal(asked.task, 'Pay INV-2041');
      const waited = use('wait', { seconds: 20 });
      assert.equal((await w.me.post('/api/answer', { id: asked.id, fingerprint: asked.fingerprint, yes: true })).status, 200);
      const end = await waited;
      assert.match(end, /It was sent/); assert.match(end, /PAY-5001/);
      assert.match((await client.callTool({ name: 'open', arguments: { url: 'file:///etc/passwd' } }) as any).content[0].text, /Only web pages/);
    } finally { await client.close(); await w.close(); }
  });

  test('Playwright\'s way in: full control of the browser, and still no way past the gate', async () => {
    const w = await ready(), call = agent(w.app.url, w.key);
    try {
      const { cdp } = await call('/agent/browser', { site: 'Portal', task: 'Pay with a script' });
      const browser = await chromium.connectOverCDP(cdp), context = browser.contexts()[0]!, page = context.pages()[0]!;
      await page.goto(`${w.portal.origin}/payments/new`);
      for (const [label, value] of [['Pay to', RECORDS[0]![1]], ['Account', RECORDS[0]![2]], ['Amount', '18400'], ['Reference', 'INV-2041']] as const) await page.getByLabel(label).fill(value!);
      await page.getByRole('button', { name: 'Submit payment' }).click();
      await page.getByText('Waiting for a person').waitFor();
      assert.deepEqual(changes(w.portal), []);
      // A new context of its own, a direct way out, and a file: none of it helps.
      await (await browser.newContext()).newPage().then(p => p.goto(`${w.portal.origin}/payments/void?id=1`)).catch(() => {});
      const session = await browser.newBrowserCDPSession();
      await assert.rejects(session.send('Target.createBrowserContext', { proxyServer: 'direct://' }), /doesn't allow/);
      await assert.rejects(page.goto('file:///etc/passwd'), /doesn't allow/);
      assert.deepEqual(changes(w.portal), []);
      const asked: Send = (await w.me.get('/api/state')).sends.find((s: Send) => s.state === 'waiting' && s.method === 'POST');
      await w.me.post('/api/answer', { id: asked.id, fingerprint: asked.fingerprint, yes: true });
      await page.getByText('PAY-5001').first().waitFor({ timeout: 10_000 });
      assert.equal(changes(w.portal).length, 1);
      await browser.close();
    } finally { await w.close(); }
  });

  for (const { at, then, paid } of [
    // Killed when:                 then, after a new start: state, payments on the website
    { at: 'approved', then: 'approved', paid: 0 }, // nothing was sent: it goes out when the agent asks again
    { at: 'marked', then: 'unknown', paid: 0 }, // about to send: nobody can know
    { at: 'sent', then: 'unknown', paid: 1 }, // the website has it, and we never wrote that down
    { at: 'recorded', then: 'done', paid: 1 },
  ] as const) test(`killed at "${at}": never paid twice`, async () => {
    const w = await ready({ COUNTERSIGN_CRASH_AT: at });
    try {
      let call = agent(w.app.url, w.key);
      await payAs(call, RECORDS[0]!);
      const asked = await request(w.me, 'waiting'), died = once(w.app.child, 'exit');
      await w.me.post('/api/answer', { id: asked.id, fingerprint: asked.fingerprint, yes: true }).catch(() => {});
      assert.equal((await died)[1], 'SIGKILL');
      await w.again();
      const after = await request(w.me, then);
      assert.equal(w.portal.payments.length, paid);
      if (then === 'unknown') await until(async () => (await w.me.get('/api/state')).sends[0].note.includes(paid ? '/payments shows "INV-2041"' : '/payments doesn\'t show "INV-2041"'));
      call = agent(w.app.url, w.key);
      const again = await payAs(call, RECORDS[0]!); // the agent tries once more, as agents do
      if (then === 'approved') { await until(() => w.portal.payments.length === 1); assert.equal((await w.me.get('/api/state')).sends.length, 1, 'nobody was asked twice'); }
      if (then === 'unknown') {
        assert.match(JSON.stringify(again.requests), /may already have been sent/);
        assert.equal((await w.me.post('/api/resolve', { id: after.id, done: paid === 1 })).status, 200);
      }
      if (then === 'done') assert.match(JSON.stringify(again.requests), /sent only once/);
      assert.equal(w.portal.payments.length, then === 'approved' ? 1 : paid);
    } finally { await w.close(); }
  });

  test('who may do what', async () => {
    const w = await ready();
    try {
      for (const role of ['approver', 'viewer']) assert.equal((await w.me.post('/api/person', { name: role, email: `${role}@example.com`, role, password: PASSWORD })).status, 200);
      const nobody = person(w.app), viewer = person(w.app), approver = person(w.app);
      assert.equal((await nobody.post('/api/answer', { id: 1 })).status, 401);
      assert.equal((await fetch(`${w.app.url}/api/state`)).status, 401);
      await viewer.post('/api/sign-in', { email: 'viewer@example.com', password: PASSWORD }); await approver.post('/api/sign-in', { email: 'approver@example.com', password: PASSWORD });
      assert.equal((await viewer.post('/api/answer', { id: 1 })).status, 403);
      assert.equal((await approver.post('/api/rule', { site: w.site, rule: {} })).status, 403);
      assert.equal((await approver.get('/api/state')).people[0].email, undefined);
      // Another website, an old link, an agent's key and a wrong name for this computer.
      assert.equal((await w.me.post('/api/agent', { name: 'x' }, { origin: 'https://evil.example' })).status, 403);
      assert.equal((await nobody.post('/api/setup', { token: w.app.first.split('setup-')[1], name: 'x', email: 'x@x', password: PASSWORD })).status, 403);
      assert.equal((await fetch(`${w.app.url}/api/answer`, { method: 'POST', headers: { authorization: `Bearer ${w.key}`, origin: w.app.url, 'content-type': 'application/json' }, body: '{}' })).status, 401);
      assert.equal((await agent(w.app.url, 'cs_wrong')('/agent/start', {})).status, 401);
      const { request: ask } = await import('node:http');
      assert.equal(await new Promise(r => ask(`${w.app.url}/api/me`, { headers: { host: 'evil.example' } }, res => { res.resume(); r(res.statusCode); }).end()), 403);
      for (let i = 0; i < 10; i++) await nobody.post('/api/sign-in', { email: 'meera@example.com', password: 'wrong wrong' });
      assert.equal((await nobody.post('/api/sign-in', { email: 'meera@example.com', password: PASSWORD })).status, 429);
      assert.match((await w.me.post('/api/person/save', { id: 1, role: 'viewer' })).body.error, /has to stay an administrator/);
      const id = (await w.me.get('/api/state')).agents[0].id;
      await w.me.post('/api/agent/off', { id, off: true });
      assert.equal((await agent(w.app.url, w.key)('/agent/start', {})).status, 401);
    } finally { await w.close(); }
  });

  test('a new kind of request becomes a rule, a message goes out, and the report is whole', async () => {
    const w = await ready(), got: string[] = [];
    const hook = createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }).on('end', () => { got.push(b); res.end(); }); }).listen(0, '127.0.0.1');
    await once(hook, 'listening');
    try {
      await w.me.post('/api/settings', { webhook: `http://127.0.0.1:${(hook.address() as { port: number }).port}/`, asked: 24, approved: 1 });
      await w.me.post('/api/rule/remove', { site: w.site, rule: 'pay' });
      await payAs(agent(w.app.url, w.key), RECORDS[0]!);
      const asked = await request(w.me, 'waiting');
      await until(() => got.length === 1);
      assert.match(got[0]!, /Claude wants to send \\"a new kind of request\\" to Portal/); assert.doesNotMatch(got[0]!, /18400|Kaveri/);
      const { rule } = (await w.me.post('/api/suggest', { id: asked.id })).body;
      assert.deepEqual(rule.match, { method: 'POST', path: '/payments' });
      assert.deepEqual([rule.fields.form_token.is, rule.fields.charges, rule.fields.vendor], ['ignore', { is: 'same', label: 'Charges', value: 'SENDER' }, { is: 'show', label: 'Pay to' }]);
      assert.equal((await w.me.post('/api/rule', { site: w.site, rule })).status, 200);
      await w.me.post('/api/answer', { id: asked.id, fingerprint: asked.fingerprint, yes: false });
      await payAs(agent(w.app.url, w.key), RECORDS[1]!);
      assert.equal((await request(w.me, 'waiting')).rule, 'Payments');
      const csv = await fetch(`${w.app.url}/api/export.csv`).then(r => r.status);
      assert.equal(csv, 401);
      assert.equal((await w.me.get('/api/history')).check.broken, null);
    } finally { hook.close(); await w.close(); }
  });
});
