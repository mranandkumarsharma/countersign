// A real Dolibarr 24: an agent pays a supplier's invoice, with Playwright and full control of the browser.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { hashKey } from '../../src/auth.ts';
import { start, type Running } from '../../src/main.ts';
import { KITS } from '../../src/kits.ts';
import { suggest } from '../../src/rules.ts';
import type { Send } from '../../src/store.ts';
import { folder, inState, until } from '../help.ts';

const DOLI = 'http://127.0.0.1:8880', data = folder(), bill = `INV-${Date.now() % 1e8}`;
let app: Running, own: Browser, office: Page, agent: Browser, page: Page, id = '';
const set = (p: Page, values: { [name: string]: string }) => p.evaluate(all => { for (const [n, v] of Object.entries(all)) { const e = [...document.querySelectorAll<HTMLInputElement>(`[name="${n}"]`)].at(-1); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } } }, values);
const signIn = async (p: Page) => { await p.goto(DOLI); await p.fill('input[name=username]', 'admin'); await p.fill('input[name=password]', 'only-on-this-computer'); await p.locator('input[type=submit], button[type=submit]').first().click(); await p.locator('#mainmenua_home, a.login, .login_block').first().waitFor(); };
const yes = (s: Send) => assert.equal(app.gate.answer(s.id, s.fingerprint, true, app.store.people()[0]!), null);
/** What Dolibarr itself says, looked up past Countersign. */
const paid = async () => { await office.goto(`${DOLI}/fourn/facture/card.php?id=${id}`); return (await office.locator('a[href*="fourn/paiement/card.php"]').count()); };

before(async () => {
  // The office enters a supplier and a draft invoice by hand, as usual.
  own = await chromium.launch({ channel: 'chrome' }); office = await own.newPage(); office.setDefaultTimeout(10_000);
  await signIn(office);
  await office.goto(`${DOLI}/societe/card.php?action=create&type=f`); await set(office, { name: 'Kaveri Paper Works' }); await office.locator('input[name=save], input[name=create], button[name=create]').first().click(); await office.waitForURL(/socid=\d+/);
  const supplier = /socid=(\d+)/.exec(office.url())![1]!;
  await office.goto(`${DOLI}/compta/bank/list.php`);
  if (!await office.locator('a[href*="bank/bankentries_list.php"], a[href*="bank/card.php?id="]').count()) { await office.goto(`${DOLI}/compta/bank/card.php?action=create`); await set(office, { ref: 'BANK1', label: 'Current account', solde: '500000' }); await office.locator('input[name=save]').first().click(); await office.waitForLoadState(); }
  await office.goto(`${DOLI}/fourn/facture/card.php?action=create&socid=${supplier}`); await set(office, { ref_supplier: bill, re: '30/12/2026', reday: '30', remonth: '12', reyear: '2026' }); await office.locator('input[name=save]').first().click(); await office.waitForURL(/card\.php\?id=\d+/);
  id = /\?id=(\d+)/.exec(office.url())![1]!;
  await set(office, { type: '1', dp_desc: 'Printer paper, 40 boxes', price_ht: '18400', qty: '1', tva_tx: '0' }); await office.locator('input[name=addline]').click(); await office.waitForLoadState();

  app = await start({ data, port: 0 });
  app.store.addPerson({ name: 'Meera', email: 'm@example.com', role: 'admin', password: 'x' }, 'test'); app.store.addAgent('Playwright agent', hashKey('cs_live'), 'test');
  const site = app.store.addSite('Dolibarr', DOLI, 'test');
  app.store.saveSite({ ...site, ...KITS.dolibarr!, name: 'Dolibarr' }, 'test', 'kit');
  app.store.saveList('Approved invoices', ['invoice', 'amount'], [[bill, '18,400.00']], 'test');
  // A person signs in for the agent.
  const live = await app.sessions.start({ site: site.id, agent: app.store.agents()[0]!, task: 'Meera signs in', person: true });
  await signIn(await (live.browser as unknown as { page(): Promise<Page> }).page());
  await app.sessions.stop(live.id);
  const r = await fetch(`${app.address}/agent/browser`, { method: 'POST', headers: { authorization: 'Bearer cs_live', 'content-type': 'application/json' }, body: JSON.stringify({ task: `Pay ${bill}` }) });
  agent = await chromium.connectOverCDP((await r.json() as { cdp: string }).cdp); page = agent.contexts()[0]!.pages()[0]!; page.setDefaultTimeout(10_000);
});
after(async () => { await agent?.close(); await own?.close(); await app?.stop(); rmSync(data, { recursive: true, force: true }); });

const status = async () => { await office.goto(`${DOLI}/fourn/facture/card.php?id=${id}`); return (await office.locator('.statusref').innerText()).trim(); };
test('the same link with another method is no way around', async () => {
  await page.goto(`${DOLI}/fourn/facture/card.php?id=${id}`);
  for (const method of ['HEAD', 'OPTIONS']) {
    await page.evaluate(async ({ id, method }) => {
      const token = new URL(document.querySelector<HTMLAnchorElement>('a.butAction[href*="action=valid"]')!.href).searchParams.get('token'), c = new AbortController();
      setTimeout(() => c.abort(), 1500);
      await fetch(`/fourn/facture/card.php?id=${id}&action=confirm_valid&confirm=yes&token=${token}`, { method, signal: c.signal }).catch(() => {});
    }, { id, method });
    assert.match(await status(), /draft/i, method);
  }
  for (const s of app.store.sends({ states: ['waiting'] })) app.gate.answer(s.id, s.fingerprint, false, app.store.people()[0]!);
});

test('a plain link that makes an invoice final is held', async () => {
  await page.goto(`${DOLI}/fourn/facture/card.php?id=${id}`);
  await page.locator('a.butAction', { hasText: /^validate$/i }).click();
  await page.locator('.ui-dialog-buttonset button', { hasText: 'Yes' }).click();
  const asked = await inState(app.store, 'waiting');
  assert.deepEqual([asked.method, asked.lines.find(l => l.name === '?action')?.value], ['GET', 'confirm_valid']);
  await office.goto(`${DOLI}/fourn/facture/card.php?id=${id}`);
  assert.match(await office.locator('.statusref').innerText(), /draft/i, 'still a draft');
  yes(asked);
  await page.locator('a.butAction', { hasText: /payment/i }).waitFor(); // the page moved on by itself
  const answer = app.store.get(asked.id)!;
  assert.equal(answer.state, 'unknown', 'a page alone doesn\'t say whether it was done');
  assert.equal(app.gate.resolve(asked.id, true, app.store.people()[0]!), null);
});

test('an action in the address doesn\'t hide behind a harmless one in the form', async () => {
  const form = { action: 'add_paiement', facid: id, ref_supplier: bill, socid: '1', type: '0', re: '30/12/2026', reday: '30', remonth: '12', reyear: '2026', paiementid: '2', accountid: '1', [`amount_${id}`]: '1', confirm: 'yes' };
  const body = await page.evaluate(async f => { const c = new AbortController(); setTimeout(() => c.abort(), 1500); const token = document.querySelector<HTMLInputElement>('input[name=token]')?.value ?? ''; return fetch('/fourn/facture/paiement.php?action=confirm_paiement', { method: 'POST', signal: c.signal, body: new URLSearchParams({ ...f, token }) }).then(r => r.text(), () => 'held'); }, form);
  assert.equal(await paid(), 0, body.slice(0, 200));
  for (const s of app.store.sends({ states: ['waiting'] })) app.gate.answer(s.id, s.fingerprint, false, app.store.people()[0]!);
});

test('a payment is checked against the list, approved, and made once', async () => {
  const fill = async (amount: string) => {
    await page.goto(`${DOLI}/fourn/facture/paiement.php?facid=${id}&action=create`);
    await set(page, { re: '30/12/2026', reday: '30', remonth: '12', reyear: '2026', [`amount_${id}`]: amount });
    await page.evaluate(() => { const s = document.querySelector<HTMLSelectElement>('select[name=paiementid]')!; s.value = [...s.options].find(o => o.value && o.value !== '0')!.value; const a = document.querySelector<HTMLSelectElement>('select[name=accountid]')!; a.value = [...a.options].find(o => Number(o.value) > 0)!.value; });
    await page.locator('input[type=submit][value=Pay]').click();
  };
  // The first form only leads to a question on the page. The ready-made rule for Dolibarr knows that.
  const confirm = async () => { const sure = page.locator('input[type=submit][value=Validate], input[type=submit][value=Yes], .ui-dialog-buttonset button:has-text("Yes")').first(); await sure.waitFor(); await sure.click(); };
  await fill('18400'); await confirm();
  const asked = await inState(app.store, 'waiting');
  assert.equal(await paid(), 0, 'nothing was paid yet');
  const action = asked.lines.find(l => l.name === 'action')!;
  assert.deepEqual([action.value, action.unused], ['confirm_paiement', ['add_paiement']], 'Dolibarr sends it twice');
  // A person makes a rule from what they see, and then says yes.
  const site = app.store.sites()[0]!, rule = suggest(site, asked, 'pay'), list = app.store.lists()[0]!.id;
  assert.deepEqual(rule.match, { method: 'POST', path: '/fourn/facture/paiement.php', when: { action: 'confirm_paiement' } });
  const show = (label: string, more = {}) => ({ is: 'show' as const, label, ...more });
  Object.assign(rule, { name: 'Pay a supplier', others: 'show', once: ['ref_supplier'], list: { id: list, field: 'ref_supplier', column: 'invoice' }, look: '/fourn/paiement/list.php' });
  Object.assign(rule.fields, { ref_supplier: show('Invoice'), societe: show('Supplier'), 'amount_*': show('Amount', { column: 'amount', as: 'number' }), facid: show('Number in Dolibarr'), socid: show('Supplier number'), re: show('Date'), reday: show('Day') });
  app.store.saveSite({ ...site, rules: [...site.rules, rule] }, 'test', 'rule'); app.gate.refresh();
  const checked = app.store.get(asked.id)!;
  assert.deepEqual([checked.rule, checked.lines.find(l => l.label === 'Amount')!.expected], ['Pay a supplier', '18,400.00']);
  yes(checked);
  await until(async () => await paid() === 1, 10_000);
  assert.equal(app.store.get(asked.id)!.state, 'done');

  // The same payment again, as an agent does that has lost its thread.
  const same = checked.lines.map(l => [l.name, l.name === 'token' ? 'another one' : l.value]);
  const again = await page.evaluate(async body => (await fetch('/fourn/facture/paiement.php', { method: 'POST', body: new URLSearchParams(body) })).text(), same);
  assert.match(again, /already sent, as number \d+\. It is sent only once/);
  assert.equal(await paid(), 1);
});
