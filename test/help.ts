import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startPortal, type Portal } from '../sample/portal.ts';
import { Certificates } from '../src/cert.ts';
import { Gate, type CrashPoint, type Session } from '../src/gate.ts';
import { forward, Proxy } from '../src/proxy.ts';
import type { Rule, Site } from '../src/rules.ts';
import { Store, type Person, type Send, type State } from '../src/store.ts';

export const folder = (): string => mkdtempSync(join(tmpdir(), 'countersign-'));
export const PAY: Rule = {
  id: 'pay', name: 'Pay an invoice', match: { method: 'POST', path: '/payments' }, then: 'ask', others: 'stop', once: ['reference'],
  fields: { vendor: { label: 'Pay to', is: 'show', column: 'vendor' }, account: { label: 'Account', is: 'show', column: 'account', as: 'digits' }, amount: { label: 'Amount', is: 'show', column: 'amount', as: 'number' },
    reference: { label: 'Reference', is: 'show' }, charges: { label: 'Bank charges paid by', is: 'same', value: 'SENDER' }, form_token: { is: 'ignore' } },
};
export const GOOD = { vendor: 'Asha Paper Mills', account: '50100234567890', amount: '18400', reference: 'INV-2041', charges: 'SENDER' };
export type World = { store: Store; gate: Gate; proxy: Proxy; portal: Portal; site: Site; session: Session; people: Person[]; dir: string; certs: Certificates;
  ask(method: string, path: string, body?: string | Buffer, headers?: http.OutgoingHttpHeaders): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>;
  pay(also?: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>; close(): void };

export async function world(also: { rules?: Rule[]; at?: (p: CrashPoint) => void; now?: () => number; holdMs?: number; answerMs?: number } = {}): Promise<World> {
  const dir = folder(), portal = await startPortal(), store = new Store(join(dir, 'test.db'), also.now), certs = new Certificates(dir);
  for (const [name, role] of [['Meera', 'admin'], ['Ravi', 'approver'], ['Dev', 'approver']] as const) store.addPerson({ name, email: `${name}@example.com`, role, password: 'x' }, 'test');
  store.saveList('Invoices', ['invoice', 'vendor', 'account', 'amount'], [['INV-2041', 'Asha Paper Mills', '5010 0234 5678 90', '18,400.00'], ['INV-2042', 'Nila Transport', '1122334455', '4820.50']], 'test');
  const site = store.addSite('Portal', portal.origin, 'test');
  site.rules = also.rules ?? [{ ...PAY, list: { id: store.lists()[0]!.id, field: 'reference', column: 'invoice' } }];
  store.saveSite(site, 'test', 'rules');
  const gate = new Gate(store, asked => forward(asked, also.answerMs), also.at);
  const session: Session = { id: 's1', site: site.id, agent: store.addAgent('Test agent', 'k', 'test'), name: 'Test agent', task: 'test', person: false };
  const proxy = new Proxy(gate, certs, session, also.holdMs);
  await proxy.listen();
  const ask: World['ask'] = (method, path, body, headers = {}) => quiet(new Promise((resolve, reject) => {
    const url = path.startsWith('http') ? path : portal.origin + path;
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method, path: url, agent: false, headers: { host: new URL(url).host, ...body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}, ...headers } }, res => {
      let text = ''; res.setEncoding('utf8').on('data', d => { text += d; }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    }).on('error', reject);
    req.end(body);
  }));
  return { store, gate, proxy, portal, site: store.site(site.id)!, session, people: store.people(), dir, certs, ask,
    pay: (more = {}) => quiet((async () => {
      const token = /form_token value="([^"]+)/.exec((await ask('GET', '/payments/new')).text)![1]!;
      return ask('POST', '/payments', new URLSearchParams({ ...GOOD, form_token: token, ...more }).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
    })()),
    close: () => { proxy.close(); store.close(); portal.server.closeAllConnections(); portal.server.close(); rmSync(dir, { recursive: true, force: true }); } };
}
/** Some tests end while a request still waits, on purpose. */
const quiet = <T>(work: Promise<T>): Promise<T> => { work.catch(() => {}); return work; };
export async function until<T>(what: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(15)) { const got = await what(); if (got) return got; }
  throw new Error('Waited too long');
}
export const inState = (store: Store, state: State, ms?: number): Promise<Send> => until(() => store.sends({ states: [state] })[0], ms);
/** Requests that reached the website and could have changed something. */
export const changes = (portal: Portal): string[] => portal.requests.filter(r => !r.startsWith('GET ') || r.includes('void'));
export { execFileSync, sleep, tlsConnect };
