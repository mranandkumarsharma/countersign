// A real Odoo 19: `docker compose -f test/live/compose.yaml up -d`, then `npm run live`.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { Report } from '../../src/agent-api.ts';
import { hashKey } from '../../src/auth.ts';
import { KITS } from '../../src/kits.ts';
import { start, type Running } from '../../src/main.ts';
import { suggest } from '../../src/rules.ts';
import type { Send } from '../../src/store.ts';
import { folder, inState, sleep, until } from '../help.ts';

const ODOO = 'http://127.0.0.1:8879', data = folder(), name = `Kaveri Paper Works ${Date.now()}`;
let app: Running, session = '', cookie = '';
const act = async (step: object): Promise<Report> => { const r = await fetch(`${app.address}/agent/do`, { method: 'POST', headers: { authorization: 'Bearer cs_live', 'content-type': 'application/json' }, body: JSON.stringify({ session, ...step }) }); const v = await r.json() as Report; assert.equal(r.status, 200, JSON.stringify(v)); return v; };
const ref = (page: string, what: RegExp) => new RegExp(`${what.source}[^\\n]*\\[ref=(\\w+)\\]`).exec(page)?.[1];
const seen = (what: RegExp) => until(async () => { const r = await act({ do: 'look' }); return what.test(r.page) && r; }, 25_000).catch(async () => assert.fail(`${what} never came:\n${(await act({ do: 'look' })).page.slice(0, 3000)}`));
/** Asks Odoo itself, past Countersign, what is really there. */
const odoo = async (path: string, params: object) => { const r = await fetch(ODOO + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ jsonrpc: '2.0', params }) }); cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') || cookie; return (await r.json() as { result: any }).result; };
const partners = (domain: unknown[]) => odoo('/web/dataset/call_kw', { model: 'res.partner', method: 'search_read', args: [domain, ['name', 'active']], kwargs: { context: { active_test: false } } });
const yes = (s: Send) => assert.equal(app.gate.answer(s.id, s.fingerprint, true, app.store.people()[0]!), null);

before(async () => {
  app = await start({ data, port: 0 });
  app.store.addPerson({ name: 'Meera', email: 'm@example.com', role: 'admin', password: 'x' }, 'test');
  app.store.addAgent('Live agent', hashKey('cs_live'), 'test');
  const site = app.store.addSite('Odoo', ODOO, 'test');
  app.store.saveSite({ ...site, rules: KITS.odoo!.rules }, 'test', 'kit');
  await odoo('/web/session/authenticate', { db: 'shop', login: 'admin', password: 'admin' });
  // A person signs in for the agent. The agent never sees the password.
  const live = await app.sessions.start({ site: site.id, agent: app.store.agents()[0]!, task: 'Meera signs in', person: true });
  await live.browser.goTo(`${ODOO}/web/login`);
  const { page } = await live.browser.look();
  await live.browser.fill(ref(page, /textbox "Email"/)!, 'admin'); await live.browser.fill(ref(page, /textbox "Password"/)!, 'admin');
  await live.browser.press(ref(page, /button "Log in"/)!);
  await until(async () => /\/odoo/.test((await live.browser.look()).address), 20_000);
  await app.sessions.stop(live.id);
  session = (await (await fetch(`${app.address}/agent/start`, { method: 'POST', headers: { authorization: 'Bearer cs_live', 'content-type': 'application/json' }, body: JSON.stringify({ task: `Add the supplier ${name}` }) })).json() as { session: string }).session;
});
after(async () => { await app.stop(); rmSync(data, { recursive: true, force: true }); });

test('the agent is signed in, and reads without asking anybody', async () => {
  await act({ do: 'open', url: '/odoo/purchase' });
  await seen(/button "New"/);
  const asked = app.store.sends();
  assert.deepEqual(asked.map(s => [s.url, s.state, s.problem]), [], 'nobody was asked');
});

test('a new supplier waits for a person, and is then really there', async () => {
  await act({ do: 'open', url: '/odoo/res.partner/new' });
  const form = await seen(/textbox "e\.g\. [^"]*"/);
  await act({ do: 'fill', fields: [{ ref: ref(form.page, /textbox "e\.g\. [^"]*"/), value: name }] });
  const save = await seen(/button "Save manually"/);
  await act({ do: 'press', ref: ref(save.page, /button "Save manually"/) });
  const asked = await inState(app.store, 'waiting', 10_000);
  assert.deepEqual(await partners([['name', '=', name]]), [], 'Odoo has nothing yet');
  assert.ok(asked.lines.some(l => l.name === 'params.method' && l.value === 'web_save'));
  assert.ok(asked.lines.some(l => l.value === name));
  // Taught from what the person has just seen, so that the next one is checked.
  const site = app.store.sites()[0]!, rule = suggest(site, asked, 'supplier');
  app.store.saveSite({ ...site, rules: [...site.rules, { ...rule, name: 'Add a contact' }] }, 'test', 'rule');
  yes(asked);
  await until(async () => (await partners([['name', '=', name]])).length === 1, 10_000);
  assert.equal(app.store.get(asked.id)!.state, 'done');
  assert.deepEqual([rule.match.path, rule.match.when], ['/web/dataset/call_kw/res.partner/web_save', { 'params.model': 'res.partner', 'params.method': 'web_save' }]);
});

test('a request with a harmless address and something else inside is not let through', async () => {
  const [partner] = await partners([['name', '=', name]]), before = app.store.sends().length;
  const context = await (app.sessions.get(session)!.browser as unknown as { open(): Promise<import('playwright-core').BrowserContext> }).open();
  await context.pages().at(-1)!.evaluate(`void fetch('/web/dataset/call_kw/res.partner/web_search_read', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 9, jsonrpc: '2.0', method: 'call', params: { model: 'res.partner', method: 'write', args: [[${partner.id}], { active: false }], kwargs: {} } }) })`);
  await until(() => app.store.sends().length > before);
  await sleep(300);
  assert.equal((await partners([['id', '=', partner.id]]))[0].active, true, 'Odoo would have done it');
  // The proof that the danger is real: the same request, sent past Countersign.
  await odoo('/web/dataset/call_kw/res.partner/web_search_read', { model: 'res.partner', method: 'write', args: [[partner.id], { active: false }], kwargs: {} });
  assert.equal((await partners([['id', '=', partner.id]]))[0].active, false);
});
