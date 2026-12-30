import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCsv, writeCsv } from '../src/csv.ts';
import { doubles, mayRead, outcome, ruleFor, ruleProblem, toNumber, type Rule, type Site } from '../src/rules.ts';
import { PAY } from './help.ts';

const site: Site = { id: 1, name: 'x', origin: 'https://a.example', also: [], reading: 'open', pages: [], rules: [] };
const may = (path: string, more: Partial<Site> = {}) => mayRead({ ...site, ...more }, new URL(path, site.origin));

test('what may be read, and what looks like a change', () => {
  for (const path of ['/', '/payments/12', '/invoices?page=2&sort=date', '/static/delete-icon.svg', '/app/confirm.js?v=3', '/paymentsvoided', '/validation']) assert.equal(may(path), true, path);
  for (const path of ['/payments/void?id=1', '/x.php?action=confirm_delete&confirm=yes', '/users/3/delete', '/logout', '/pixel.png?action=delete', '/a%2Fdelete', '/order/3/CANCEL']) assert.equal(may(path), false, path);
  assert.equal(may('/payments/12', { reading: 'listed', pages: ['/payments'] }), false);
  assert.equal(may('/payments/12', { reading: 'listed', pages: ['/payments/*'] }), true);
  assert.equal(may('/payments/12?do=void', { pages: ['/payments/*'] }), false, 'a listed page doesn\'t open what comes after the ?');
  assert.equal(may('/payments/void', { pages: ['/payments/*'] }), false, 'a * doesn\'t stand for a word that changes something');
  assert.equal(may('/x?do=void&id=3', { pages: ['/x?do=void&id=*'] }), true);
  assert.equal(may('/cancel-policy', { pages: ['/cancel-policy'] }), true, 'a person said so');
});
test('a link with a token against forged requests changes something', () => {
  for (const path of ['/post.php?id=3&_wpnonce=ab12', '/x?csrf_token=1', '/card.php?id=1&action=classin&token=ab', '/void.php/a.css?id=3']) assert.equal(may(path), false, path);
  assert.equal(may('/api/list?token=ab&page=2'), true);
  const pages = ['/card.php?id=*&action=valid&token=*'];
  assert.equal(may('/card.php?id=1&action=valid&token=ab12', { pages }), true);
  assert.equal(may('/card.php?id=1&action=valid&token=ab12&action=setpaid', { pages }), false, 'nothing can be added to it');
});
test('names that a website may take for one and the same', () => {
  const found = (...fields: [string, string][]) => [...doubles(fields.map(([name, value]) => ({ name, value, type: 'text' })))].sort();
  for (const other of ['?action', ' action', 'Action', 'action\0x', 'action[]', '?action[0]']) assert.deepEqual(found(['action', 'prepare'], [other, 'pay']), [other, 'action'].sort(), other);
  assert.deepEqual(found(['amount_4', '1'], ['amount.4', '2']), ['amount.4', 'amount_4']);
  assert.deepEqual([found(['?id', '1'], ['id', '1']), found(['lines[0][amount]', '1'], ['lines[1][amount]', '2'], ['tags[]', 'a'], ['tags[]', 'b'])], [[], []]);
  const read: Rule = { ...PAY, id: 'r', then: 'read', fields: {}, others: 'show', match: { method: 'POST', path: '/x', when: { action: 'prepare' } } }, fits = (...more: [string, string][]) => ruleFor({ ...site, rules: [read] }, 'POST', '/x', [['action', 'prepare'], ...more].map(([name, value]) => ({ name: name!, value: value!, type: 'text' }))) !== undefined;
  assert.deepEqual([fits(), fits(['note', 'x']), fits(['?action', 'pay']), fits([' action', 'pay']), fits(['?anything', '1'])], [true, true, false, false, false]);
});
test('numbers are only compared when they are clear', () => {
  assert.deepEqual(['18400', '18,400', '1,32,000.50', '₹ 4,820.50', 'Rs. 12', '-3'].map(toNumber), [18400, 18400, 132000.5, 4820.5, 12, -3]);
  assert.deepEqual(['', '1,5', '1.234.567', '12abc', '1e9', '٣', '1 000', '0x10', '99999999999999999'].map(toNumber), Array(9).fill(null));
});
test('only a clear answer counts', () => {
  const state = (status: number, more = {}, rule?: Rule) => outcome({ status, ...more }, 'https://a.example', rule).state, json = (v: unknown) => ({ type: 'application/json', body: Buffer.from(JSON.stringify(v)) });
  assert.deepEqual([state(201), state(303, { location: '/payments/7' }), state(422), state(500), state(200, { type: 'text/html' })], ['done', 'done', 'rejected', 'unknown', 'unknown']);
  assert.deepEqual([state(200, json({ result: 1 })), state(200, json({ error: { message: 'no' } })), state(200, json({ success: false }))], ['done', 'rejected', 'rejected']);
  assert.equal(state(302, { location: '/login?next=/payments' }), 'rejected');
  const taught = { ...PAY, worked: ['303 /payments/PAY-*'] };
  assert.deepEqual([state(303, { location: '/payments/PAY-5001' }, taught), state(303, { location: '/payments/new' }, taught)], ['done', 'unknown']);
});
test('the most exact rule counts, and then the strictest', () => {
  const rule = (id: string, path: string, then: Rule['then'], when?: Rule['match']['when']): Rule => ({ ...PAY, id, then, match: { method: 'POST', path, ...when ? { when } : {} } });
  const pick = (rules: Rule[], value = 'read') => ruleFor({ ...site, rules }, 'POST', '/rpc/a', [{ name: 'method', value, type: 'text' }])?.id;
  assert.equal(pick([rule('any', '/rpc/*', 'ask'), rule('read', '/rpc/*', 'read', { method: ['read', 'search'] })]), 'read');
  assert.equal(pick([rule('any', '/rpc/*', 'ask'), rule('read', '/rpc/*', 'read', { method: ['read', 'search'] })], 'unlink'), 'any');
  assert.equal(pick([rule('lets', '/rpc/*', 'allow'), rule('stops', '/rpc/*', 'stop')]), 'stops');
});
test('a rule that makes no sense is refused', () => {
  assert.equal(ruleProblem(PAY, []), 'Pay to' in PAY ? '' : '"vendor" is compared with a list, but the rule has none.');
  const list = { id: 1, name: 'L', columns: ['invoice', 'vendor', 'account', 'amount'], rows: [] }, good = { ...PAY, list: { id: 1, field: 'reference', column: 'invoice' } };
  assert.equal(ruleProblem(good, [list]), null);
  assert.match(ruleProblem({ ...good, once: ['form_token'] }, [list])!, /has to be shown/);
  assert.match(ruleProblem({ ...good, fields: { ...good.fields, password: { is: 'show' } } }, [list])!, /looks like a secret/);
  assert.match(ruleProblem({ ...good, above: { field: 'amount', amount: NaN, people: 2 } }, [list])!, /not a number/);
  assert.match(ruleProblem({} as Rule, [])!, /not a rule/);
});
test('lists come in and reports go out', () => {
  assert.deepEqual(readCsv('\ufeffinvoice;amount\r\n"A;1";"1 ""x"""\r\n\r\nB;2'), { columns: ['invoice', 'amount'], rows: [['A;1', '1 "x"'], ['B', '2']] });
  assert.throws(() => readCsv('a,b\n1'), /Row 2 has 1 cells/); assert.throws(() => readCsv('a,a\n1,2'), /name of its own/); assert.throws(() => readCsv('a,b\n"1,2'), /never closed/);
  assert.equal(writeCsv([['=HYPERLINK("x")', -3, 'a,b']]), '"\'=HYPERLINK(""x"")",-3,"a,b"\r\n');
});
