import assert from 'node:assert/strict';
import { startPortal } from '../sample/portal.ts';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import type { Rule } from '../src/rules.ts';
import { changes, execFileSync, GOOD, inState, PAY, sleep, tlsConnect, until, world, type World } from './help.ts';

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const yes = (w: World, send: { id: number; fingerprint: string }, who = 1) => w.gate.answer(send.id, send.fingerprint, true, w.people[who]!);
async function using(also: Parameters<typeof world>[0], work: (w: World) => Promise<void>): Promise<void> { const w = await world(also); try { await work(w); } finally { w.close(); } }

test('a request waits for a person, and is then sent once, as it was', () => using({}, async w => {
  const paid = w.pay();
  const asked = await inState(w.store, 'waiting');
  assert.deepEqual(changes(w.portal), []);
  assert.equal(asked.rule, 'Pay an invoice');
  assert.deepEqual(asked.lines.map(l => [l.label, l.value, l.expected, l.kind]).slice(0, 4), [['Pay to', 'Asha Paper Mills', 'Asha Paper Mills', 'shown'], ['Account', '50100234567890', '5010 0234 5678 90', 'shown'], ['Amount', '18400', '18,400.00', 'shown'], ['Reference', 'INV-2041', null, 'shown']]);
  assert.match(w.gate.answer(asked.id, 'another', true, w.people[1]!)!, /not the request you were shown/);
  assert.equal(yes(w, asked), null);
  assert.equal((await paid).status, 303);
  assert.deepEqual(w.portal.payments.map(p => [p.account, p.amount]), [['50100234567890', '18400']]);
  assert.equal(w.store.get(asked.id)!.state, 'done');
  assert.deepEqual(w.store.history(asked.id).map(h => [h.what, h.who]), [['waiting', 'Test agent'], ['approved', 'Ravi'], ['sending', 'Countersign'], ['done', 'the website']]);
}));

test('no means no, and the page is told', () => using({}, async w => {
  const paid = w.pay(), asked = await inState(w.store, 'waiting');
  w.gate.answer(asked.id, asked.fingerprint, false, w.people[1]!);
  const answer = await paid;
  assert.equal(answer.status, 403); assert.match(answer.text, /A person said no/);
  assert.deepEqual(changes(w.portal), []);
}));

test('what doesn\'t match is stopped, and nobody is asked', () => using({}, async w => {
  for (const [change, why] of [[{ account: '999' }, /Account: it doesn't match/], [{ amount: '1840000' }, /Amount: it doesn't match/], [{ reference: 'INV-9' }, /Reference: not on the list/], [{ charges: 'OTHER' }, /should always be the same/], [{ extra: '1' }, /doesn't know/]] as const) {
    const answer = await w.pay(change);
    assert.equal(answer.status, 403); assert.match(answer.text, why);
  }
  const { vendor: _, ...missing } = GOOD;
  assert.match((await w.ask('POST', '/payments', new URLSearchParams(missing).toString(), FORM)).text, /Pay to: missing/);
  assert.match((await w.ask('POST', '/payments', new URLSearchParams([...Object.entries(GOOD), ['amount', '1']]).toString(), FORM)).text, /Amount: sent twice, with different values/);
  assert.match((await w.ask('POST', '/payments', '{"amount":"18400","amount":"9"}', { 'content-type': 'application/json' })).text, /read with certainty/);
  assert.deepEqual(changes(w.portal), []);
  assert.equal(w.store.sends({ states: ['waiting', 'approved', 'done'] }).length, 0);
}));

test('a name that is sent twice: the value that the website uses is the one that is checked', () => using({}, async w => {
  const twice = (first: string, last: string) => w.ask('POST', '/payments', `amount=${first}&${new URLSearchParams({ ...GOOD, amount: last })}`, FORM);
  assert.match((await twice('1', '18400')).text, /sent twice/);
  w.store.saveSite({ ...w.site, repeats: 'last' }, 'test', 'PHP');
  assert.match((await twice('18400', '999999')).text, /Amount: it doesn't match/);
  void twice('1', '18400');
  const line = (await inState(w.store, 'waiting')).lines.find(l => l.name === 'amount')!;
  assert.deepEqual([line.value, line.unused], ['18400', ['1']]);
}));

test('one invoice is sent once, however often it is asked', () => using({}, async w => {
  const both = [w.pay(), w.pay()], asked = await inState(w.store, 'waiting');
  await sleep(100);
  yes(w, asked);
  assert.deepEqual((await Promise.all(both)).map(r => r.status), [303, 303], 'pressed twice: both hear the same answer');
  assert.match((await w.pay()).text, /already sent, as number 1. It is sent only once/);
  assert.equal(w.portal.payments.length, 1);
}));

test('when nobody knows whether it was done, it waits for a person', () => using({ answerMs: 300 }, async w => {
  w.portal.mode = 'hang';
  const first = w.pay(); yes(w, await inState(w.store, 'waiting'));
  assert.match((await first).text, /nobody knows/);
  const unsure = await inState(w.store, 'unknown');
  w.portal.mode = 'normal';
  assert.match((await w.pay()).text, /may already have been sent, as number 1/);
  assert.equal(w.portal.payments.length, 1);
  assert.equal(w.gate.resolve(unsure.id, true, w.people[1]!), null);
  assert.match((await w.pay()).text, /sent only once/);
}));

test('a website that can\'t be reached is not a riddle: nothing was sent', () => using({}, async w => {
  const paid = w.pay(), asked = await inState(w.store, 'waiting');
  w.portal.server.closeAllConnections(); w.portal.server.close();
  yes(w, asked);
  assert.match((await paid).text, /can't be reached/);
  assert.equal(w.store.get(asked.id)!.state, 'rejected');
}));

test('large amounts need two different people', () => using({ rules: [{ ...PAY, once: undefined, fields: { ...PAY.fields, vendor: { is: 'show' }, account: { is: 'show' }, amount: { is: 'show' } }, above: { field: 'amount', amount: 10_000, people: 2 } }] }, async w => {
  const paid = w.pay(), asked = await inState(w.store, 'waiting');
  assert.equal(asked.needs, 2);
  assert.equal(yes(w, asked, 1), null);
  assert.match(yes(w, asked, 1)!, /Somebody else has to/);
  await sleep(50); assert.equal(w.portal.payments.length, 0);
  assert.equal(yes(w, asked, 2), null);
  assert.equal((await paid).status, 303);
  const small = w.pay({ amount: '500' }); // below the amount: one is enough
  const next = await inState(w.store, 'waiting'); assert.equal(next.needs, 1); yes(w, next); await small;
  w.gate.answer((void w.pay({ amount: '1,00,0' }), await inState(w.store, 'waiting')).id, '', false, w.people[1]!);
  assert.equal((await inState(w.store, 'waiting')).needs, 2, 'an amount that can\'t be read counts as large');
}));

test('a request nobody has taught yet is asked about, and a repeat is pointed out', () => using({ rules: [] }, async w => {
  const paid = w.pay({ note_password: 'hunter2' }), asked = await inState(w.store, 'waiting');
  assert.equal(asked.rule, null);
  assert.equal(asked.lines.find(l => l.name === 'form_token')!.kind, 'ignored');
  assert.equal(asked.lines.find(l => l.name === 'note_password')!.value, '••••••');
  assert.ok(!JSON.stringify(w.store.sends()).includes('hunter2'));
  yes(w, asked); await paid;
  void w.pay({ note_password: 'hunter2' }); // another form token, but the same payment
  const again = await inState(w.store, 'waiting');
  assert.match(again.warning!, /already went out, as number 1/);
}));

test('a rule can let small things through, but never a repeat', () => {
  const small: Rule = { ...PAY, then: 'allow', once: undefined, fields: { ...PAY.fields, vendor: { is: 'show' }, account: { is: 'show' }, amount: { is: 'show', max: 20_000 } } };
  return using({ rules: [small] }, async w => {
    assert.equal((await w.pay()).status, 303);
    assert.equal(w.store.history(1)[1]!.who, 'the rule "Pay an invoice"');
    assert.match((await w.pay({ amount: '20001' })).text, /more than 20000/);
    void w.pay(); assert.match((await inState(w.store, 'waiting')).warning!, /may do it twice/);
  });
});

test('a list that changes after the question stops the answer', () => using({}, async w => {
  const paid = w.pay(), asked = await inState(w.store, 'waiting');
  w.store.saveList('Invoices', ['invoice', 'vendor', 'account', 'amount'], [['INV-2041', 'Asha Paper Mills', '777', '18400']], 'test');
  yes(w, asked);
  assert.match((await paid).text, /doesn't match the list/);
  assert.deepEqual(changes(w.portal), []);
}));

test('links that change something, other websites and live connections don\'t get through', () => using({}, async w => {
  assert.equal((await w.ask('GET', '/payments')).status, 200);
  void w.ask('GET', '/payments/void?id=PAY-1');
  assert.equal((await inState(w.store, 'waiting')).method, 'GET');
  assert.match((await w.ask('GET', 'http://other.example/x', undefined, { 'sec-fetch-mode': 'navigate' })).text, /may not use http:\/\/other.example/);
  assert.equal(w.proxy.refused.get('http://other.example'), 1);
  assert.match((await w.ask('GET', '/payments', undefined, { host: 'other.example' })).text, /two different websites/);
  void w.ask('GET', '/payments', undefined, { 'x-http-method-override': 'DELETE' });
  await until(() => w.store.sends({ states: ['waiting'] }).some(s => s.lines.some(l => l.value === 'DELETE')));
  assert.deepEqual(changes(w.portal), []);
}));

test('a page that waits says so, and moves on to the real answer', () => using({}, async w => {
  const page = await w.ask('POST', '/payments', new URLSearchParams({ ...GOOD, form_token: /form_token value="([^"]+)/.exec((await w.ask('GET', '/payments/new')).text)![1]! }).toString(), { ...FORM, 'sec-fetch-mode': 'navigate' });
  assert.match(page.text, /Waiting for a person/);
  const key = /__countersign=([0-9a-f]{32})/.exec(page.text)![1]!;
  const news = w.ask('GET', `/payments?__countersign=${key}&ask`);
  yes(w, await inState(w.store, 'waiting'));
  assert.equal(JSON.parse((await news).text).state, 'sent');
  const end = await w.ask('GET', `/payments?__countersign=${key}`);
  assert.deepEqual([end.status, end.headers.location], [303, '/payments/PAY-5001']);
  assert.ok(!w.portal.requests.some(r => r.includes('__countersign')));
}));

test('a rule that is made while a request waits is used at once', () => using({ rules: [] }, async w => {
  const paid = w.pay(), wrong = w.pay({ reference: 'INV-9', form_token: 'x' });
  await until(() => w.store.sends({ states: ['waiting'] }).length === 2);
  const list = w.store.lists()[0]!;
  w.store.saveSite({ ...w.site, rules: [{ ...PAY, list: { id: list.id, field: 'reference', column: 'invoice' } }] }, 'test', 'rule');
  w.gate.refresh();
  assert.match((await wrong).text, /not on the list/);
  const [asked] = w.store.sends({ states: ['waiting'] });
  assert.equal(asked!.rule, 'Pay an invoice'); assert.equal(asked!.lines[1]!.expected, '5010 0234 5678 90');
  yes(w, asked!);
  assert.equal((await paid).status, 303);
  assert.match((await w.pay()).text, /sent only once/);
}));

test('many held requests don\'t use up the browser\'s connections', () => using({ rules: [] }, async w => {
  const post = (n: number) => w.ask('POST', '/payments', `n=${n}`, { ...FORM, 'sec-fetch-dest': 'empty' });
  const first = [post(1), post(2), post(3)];
  await until(() => w.store.sends({ states: ['waiting'] }).length === 3);
  const fourth = await post(4);
  assert.match(fourth.text, /not answered yet/);
  const late = w.store.sends({ states: ['waiting'] })[0]!;
  yes(w, late); // it was let go, but a yes still sends it
  await until(() => changes(w.portal).length === 1);
  void first;
}));

test('approvals and questions get too old', async () => {
  let now = Date.now();
  await using({ now: () => now }, async w => {
    const paid = w.pay(), asked = await inState(w.store, 'waiting');
    now += 25 * 3_600_000;
    assert.match(yes(w, asked)!, /already answered/);
    assert.match((await paid).text, /Nobody answered in time/);
  });
});

test('the history shows when somebody changed it', () => using({}, async w => {
  const paid = w.pay(); yes(w, await inState(w.store, 'waiting')); await paid;
  assert.equal(w.store.verify().broken, null);
  const db = (w.store as unknown as { db: { exec(sql: string): void } }).db;
  assert.throws(() => db.exec(`UPDATE history SET who = 'nobody' WHERE id = 5`), /not changed/);
  db.exec(`DROP TRIGGER history_stays; UPDATE history SET who = 'nobody' WHERE id = 5`);
  assert.equal(w.store.verify().broken, 5);
}));

test('a changing link is held with every method, on every address, and with every header that names another address', () => using({}, async w => {
  const other = await startPortal();
  try {
    w.store.saveSite({ ...w.site, also: [other.origin] }, 'test', 'also');
    for (const method of ['GET', 'HEAD', 'OPTIONS']) for (const from of [w.portal, other]) void w.ask(method, `${from.origin}/payments/void?id=PAY-1`).catch(() => {});
    for (const header of ['x-original-url', 'x-rewrite-url', 'x-http-method']) void w.ask('GET', '/payments', undefined, { [header]: '/payments/void?id=PAY-1' }).catch(() => {});
    await until(() => w.store.sends({ states: ['waiting'] }).length === 9);
    assert.deepEqual([changes(w.portal), changes(other)], [[], []]);
    // Reading works everywhere, and a page may ask whether it can send something to another address.
    assert.equal((await w.ask('HEAD', '/payments')).status, 200);
    assert.equal((await w.ask('GET', `${other.origin}/payments`)).status, 200);
    const may = await w.ask('OPTIONS', `${other.origin}/payments/void`, undefined, { origin: w.portal.origin, 'access-control-request-method': 'DELETE', 'access-control-request-headers': 'x-a' });
    assert.deepEqual([may.status, may.headers['access-control-allow-origin'], may.headers['access-control-allow-headers']], [204, w.portal.origin, 'x-a']);
    assert.deepEqual(changes(other).filter(r => r.includes('void')), []);
  } finally { other.server.closeAllConnections(); other.server.close(); }
}));

test('https is opened, checked and sent on, with a certificate that openssl accepts', () => using({}, async w => {
  // A website with a certificate that Node trusts for this test only.
  const got: string[] = [];
  const server = createServer(w.certs.pem('127.0.0.1'), async (req, res) => { let b = ''; for await (const c of req) b += c; got.push(`${req.method} ${req.url} ${b}`); res.end('hello'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const usual = getCACertificates('default');
  setDefaultCACertificates([...usual, readFileSync(w.certs.file, 'utf8')]);
  try {
    w.site.also = [`https://127.0.0.1:${port}`]; w.store.saveSite(w.site, 'test', 'also');
    const tunnel = await new Promise<Socket>((r, no) => http.request({ host: '127.0.0.1', port: w.proxy.port, method: 'CONNECT', path: `127.0.0.1:${port}` }).on('connect', (_, s) => r(s as Socket)).on('error', no).end());
    const safe = tlsConnect({ socket: tunnel, host: '127.0.0.1', ca: readFileSync(w.certs.file) });
    await new Promise<void>((r, no) => safe.once('secureConnect', r).once('error', no));
    let text = ''; safe.on('data', d => { text += d; });
    safe.write(`GET /a HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    await until(() => text.includes('hello'));
    safe.write(`POST /b HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 3\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\na=1`);
    const asked = await inState(w.store, 'waiting');
    assert.equal(asked.url, `https://127.0.0.1:${port}/b`);
    assert.deepEqual(got, ['GET /a ']);
    yes(w, asked);
    await until(() => got.length === 2);
    assert.equal(got[1], 'POST /b a=1');
    safe.destroy();
  } finally { setDefaultCACertificates(usual); server.closeAllConnections(); server.close(); }
  assert.match(execFileSync('openssl', ['x509', '-in', w.certs.file, '-noout', '-text'], { encoding: 'utf8' }), /CA:TRUE/);
}));
