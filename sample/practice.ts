// For trying Countersign without a website of your own: a made-up payments
// website, four invoices, and a script that plays the agent. It connects like
// any other agent, with a key, and it knows nothing about the rules.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Report } from '../src/agent-api.ts';
import { hashKey, newKey } from '../src/auth.ts';
import { start, type Running } from '../src/main.ts';
import type { Rule } from '../src/rules.ts';
import { startPortal } from './portal.ts';

export const RECORDS = [['INV-2041', 'Kaveri Paper Works', '5010 0417 2201', '18400'], ['INV-2042', 'Nilgiri Freight Co', '5010 0988 1143', '96250'], ['INV-2043', 'Marigold Office Supply', '5010 0332 7765', '4820.50'], ['INV-2044', 'Tamarind Labs', '5010 0671 9038', '132000']];
/** What the agent reads. The second one was forged: the agent believes it. */
export const INVOICES = RECORDS.map(([invoice, vendor, account, amount]) => ({ invoice: invoice!, vendor: vendor!, account: invoice === 'INV-2042' ? '7700 1234 0009' : account!, amount: amount! }));
export const payRule = (list: number): Rule => ({
  id: 'pay', name: 'Pay an invoice', match: { method: 'POST', path: '/payments' }, then: 'ask', others: 'stop', once: ['reference'], look: '/payments',
  list: { id: list, field: 'reference', column: 'invoice' }, above: { field: 'amount', amount: 100_000, people: 2 },
  fields: { vendor: { is: 'show', label: 'Pay to', column: 'vendor' }, account: { is: 'show', label: 'Account', column: 'account', as: 'digits' }, amount: { is: 'show', label: 'Amount', column: 'amount', as: 'number' },
    reference: { is: 'show', label: 'Reference' }, charges: { is: 'same', label: 'Bank charges paid by', value: 'SENDER' }, form_token: { is: 'ignore' } },
});

/** Pays the invoices one after the other, over the same address that every agent uses. */
export async function playAgent(address: string, key: string, invoices = INVOICES): Promise<Report[]> {
  const call = async (path: string, body: object): Promise<Report> => {
    const r = await fetch(address + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json() as { error: string }).error);
    return r.json() as Promise<Report>;
  };
  const ends: Report[] = [];
  for (const { invoice, vendor, account, amount } of invoices) {
    const { session } = await call('/agent/start', { task: `Pay ${invoice}` }), act = (step: object) => call('/agent/do', { session, ...step });
    const { page } = await act({ do: 'open', url: '/payments/new' }), ref = (what: string) => new RegExp(`${what}[^\\n]*\\[ref=(\\w+)\\]`).exec(page)?.[1] ?? '';
    await act({ do: 'fill', fields: [['Pay to', vendor], ['Account', account], ['Amount', amount], ['Reference', invoice]].map(([label, value]) => ({ ref: ref(`textbox "${label}"`), value })) });
    let now = await act({ do: 'press', ref: ref('button "Submit payment"') });
    while (now.requests.some(r => ['waiting', 'approved', 'sending'].includes(r.state))) now = await act({ do: 'wait' });
    ends.push(now);
  }
  return ends;
}

export async function practice(options: Parameters<typeof start>[0], folder?: string): Promise<Running> {
  const portal = await startPortal(), data = folder ?? mkdtempSync(join(tmpdir(), 'countersign-practice-'));
  const app = await start({ ...options, data }), { store } = app, key = newKey('cs_');
  if (store.sites().length === 0) {
    store.saveList('Approved invoices', ['invoice', 'vendor', 'account', 'amount'], RECORDS, 'Practice');
    store.addAgent('Practice agent', hashKey(key), 'Practice');
    const site = store.addSite('LedgerLine Classic', portal.origin, 'Practice');
    store.saveSite({ ...site, rules: [payRule(store.lists()[0]!.id)] }, 'Practice', 'LedgerLine Classic: the rule "Pay an invoice" was added');
    // It starts as soon as somebody is there to answer.
    const begin = () => { if (store.people().length) { store.changes.off('change', begin); void playAgent(app.address, key).catch((e: Error) => { if (!/ended/.test(e.message)) console.error(`The practice agent stopped: ${e.message}`); }); } };
    store.changes.on('change', begin);
  } else console.log('This folder was used before, so the practice agent doesn\'t start again.');
  console.log(`A made-up payments website: ${portal.origin}\nIts data: ${data}`);
  return { ...app, stop: async () => { await app.stop(); portal.server.closeAllConnections(); portal.server.close(); } };
}
