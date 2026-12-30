// A person, clicking through the pages.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startPortal, type Portal } from '../sample/portal.ts';
import { INVOICES, playAgent, RECORDS } from '../sample/practice.ts';
import { start, type Running } from '../src/main.ts';
import { folder, until } from './help.ts';

const data = folder(), problems: string[] = [];
let app: Running, portal: Portal, browser: Browser, page: Page, key = '';
const press = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
before(async () => {
  portal = await startPortal(); app = await start({ data, port: 0 }); browser = await chromium.launch({ channel: 'chrome' }); page = await browser.newPage();
  page.setDefaultTimeout(8000); page.on('pageerror', e => problems.push(e.message));
});
after(async () => { await browser.close(); await app.stop(); portal.server.closeAllConnections(); portal.server.close(); rmSync(data, { recursive: true, force: true }); });

test('from the first link to a connected agent', async () => {
  await page.goto(app.setup!);
  await page.getByLabel('Your name').fill('Meera'); await page.getByLabel('Email address').fill('meera@example.com'); await page.getByLabel('Password').fill('a long password'); await press('Make the account');
  await page.getByRole('link', { name: 'Add a website' }).click(); await press('Add a website');
  await page.getByLabel('Address').fill(portal.origin); await page.getByRole('dialog').locator('input[name=name]').fill('LedgerLine'); await press('Add it');
  await page.getByRole('heading', { name: 'LedgerLine' }).waitFor();
  await page.getByRole('link', { name: 'Lists' }).click(); await press('Add a list');
  await page.getByRole('dialog').locator('input[name=name]').fill('Approved invoices'); await page.getByRole('dialog').locator('textarea').fill([['invoice', 'vendor', 'account', 'amount'], ...RECORDS].map(r => r.join(',')).join('\n')); await press('Add it');
  await page.getByRole('heading', { name: 'Approved invoices' }).waitFor();
  await page.getByRole('link', { name: 'Agents' }).click(); await press('Connect an agent'); await page.getByRole('dialog').locator('input[name=name]').fill('Claude Code'); await press('Make a key');
  key = await until(async () => /cs_[\w-]{20,}/.exec(await page.getByRole('dialog', { name: 'Claude Code can connect' }).innerText())?.[0]);
  assert.match(await page.getByRole('dialog').innerText(), /claude mcp add countersign/);
  await press('Close');
});

test('a rule is made from the first request, and checks the next one', async () => {
  const agent = playAgent(app.address, key, [INVOICES[0]!, INVOICES[2]!]);
  await page.getByRole('link', { name: 'Requests' }).click();
  await page.getByText('A new kind of request').waitFor();
  await press('Make a rule from it');
  const box = page.getByRole('dialog');
  await box.locator('input[name=name]').fill('Pay an invoice'); await box.locator('select[name=list]').selectOption({ label: 'Approved invoices' });
  await box.locator('select[name=listfield]').selectOption('reference'); await box.locator('select[name=listcolumn]').selectOption('invoice');
  for (const [field, as] of [['vendor', ''], ['account', 'digits'], ['amount', 'number']] as const) { await box.getByLabel(`Compare ${field} with`).selectOption(field); await box.getByLabel(`How to compare ${field}`).selectOption(as); }
  await box.getByLabel('Once for each reference').check(); await box.locator('input[name=look]').fill('/payments');
  await press('Add the rule');
  await page.getByRole('heading', { name: 'Pay an invoice?' }).waitFor();
  assert.equal(await page.getByText('✓ matches').count(), 4, 'the waiting request was checked with the new rule');
  assert.equal(portal.payments.length, 0);
  await press('Send it');
  await until(() => portal.payments.length === 1);
  await agent; // the second invoice: the page shows 4820.50, and 482050 is sent
  await page.locator('.item', { hasText: '482050' }).click();
  await page.getByText('The page showed 4820.50.').waitFor();
  assert.equal(portal.payments.length, 1);
  assert.deepEqual(app.store.sites()[0]!.rules[0]!.once, ['reference']);
});

test('the record finds it, a colleague is added, and signing out works', async () => {
  await page.getByRole('link', { name: 'Record' }).click(); await page.getByLabel('Search').pressSequentially('marigold');
  await until(async () => await page.locator('tbody tr').count() === 1);
  await page.getByText('The history is whole').waitFor();
  await page.getByRole('link', { name: 'People' }).click(); await press('Add a person');
  const box = page.getByRole('dialog'); await box.locator('[name=name]').fill('Ravi'); await box.locator('[name=email]').fill('ravi@example.com'); await box.locator('[name=password]').fill('short but ok'); await press('Add');
  await page.getByText('Ravi', { exact: true }).first().waitFor();
  await press('Sign out'); await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  await page.getByLabel('Email address').fill('ravi@example.com'); await page.getByLabel('Password').fill('short but ok'); await press('Sign in');
  await page.getByRole('button', { name: 'Sign out' }).waitFor(); await page.getByRole('link', { name: 'Websites' }).click();
  assert.equal(await page.getByRole('button', { name: 'Add a website' }).count(), 0, 'an approver can\'t change the rules');
  assert.deepEqual(problems, []);
});
