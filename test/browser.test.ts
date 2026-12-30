// With a real Chrome.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Sessions, type Live } from '../src/sessions.ts';
import { changes, inState, sleep, until, world, type World } from './help.ts';

let w: World, sessions: Sessions, live: Live;
const ref = (page: string, what: RegExp) => new RegExp(`${what.source}[^\\n]*\\[ref=(\\w+)\\]`).exec(page)?.[1] ?? assert.fail(`${what} is not on the page:\n${page}`);
const yes = (send: { id: number; fingerprint: string }) => assert.equal(w.gate.answer(send.id, send.fingerprint, true, w.people[1]!), null);
async function fillIn(invoice: string, vendor: string, account: string, amount: string): Promise<void> {
  await live.browser.goTo(`${w.portal.origin}/payments/new`);
  const { page } = await live.browser.look();
  for (const [label, value] of [['Pay to', vendor], ['Account', account], ['Amount', amount], ['Reference', invoice]] as const) await live.browser.fill(ref(page, new RegExp(`textbox "${label}"`)), value);
  await live.browser.press(ref(page, /button "Submit payment"/));
}
before(async () => {
  w = await world({ holdMs: 60_000 });
  sessions = new Sessions(w.gate, w.certs, w.dir);
  live = await sessions.start({ site: w.site.id, agent: w.store.agents()[0]!, task: 'Pay the invoices' });
});
after(async () => { await sessions.close(); w.close(); });

test('the agent fills in a form, a person says yes, and the page moves on', async () => {
  await fillIn('INV-2041', 'Asha Paper Mills', '50100234567890', '18400');
  const asked = await inState(w.store, 'waiting');
  assert.equal(asked.lines.find(l => l.name === 'amount')!.page, '18400', 'read from the page');
  assert.equal(asked.lines.find(l => l.name === 'charges')!.page, null, 'a hidden field');
  assert.match((await live.browser.look()).page, /Waiting for a person/);
  assert.deepEqual(changes(w.portal), []);
  yes(asked);
  await until(async () => /PAY-5001/.test((await live.browser.look()).page));
  assert.equal((await live.browser.look()).address, `${w.portal.origin}/payments/PAY-5001`);
});

test('the page shows one amount and sends another: stopped', async () => {
  await fillIn('INV-2042', 'Nila Transport', '1122334455', '4820.50');
  const stopped = await inState(w.store, 'blocked'), amount = stopped.lines.find(l => l.name === 'amount')!;
  assert.deepEqual([amount.value, amount.page, amount.expected], ['482050', '4820.50', '4820.50']);
  assert.match((await live.browser.look()).page, /Amount: it doesn't match/);
});

test('no other way out of the page changes anything', async () => {
  w.portal.payments.push({ id: 'PAY-1', vendor: 'x', account: '1', amount: '1', reference: 'x', status: 'Paid' });
  const other = await world(), before = changes(w.portal).length; // stands for any other website
  const context = await (live.browser as unknown as { open(): Promise<import('playwright-core').BrowserContext> }).open();
  const bad = '/payments/void?id=PAY-1', ways: { [name: string]: string } = {
    'fetch': `fetch('${bad}').catch(()=>{})`, 'post': `fetch('${bad}',{method:'POST'}).catch(()=>{})`, 'keepalive': `fetch('${bad}',{keepalive:true}).catch(()=>{})`,
    'beacon': `navigator.sendBeacon('${bad}','x')`, 'xhr': `(()=>{const x=new XMLHttpRequest();x.open('PUT','${bad}');x.send('a')})()`, 'image': `(()=>{new Image().src='${bad}'})()`,
    'frame': `(()=>{const f=document.createElement('iframe');f.src='${bad}';document.body.append(f)})()`, 'prefetch': `(()=>{const l=document.createElement('link');l.rel='prefetch';l.href='${bad}';document.head.append(l)})()`,
    'worker': `(()=>{new Worker(URL.createObjectURL(new Blob(["fetch('${w.portal.origin}${bad}')"])))})()`, 'event source': `(()=>{new EventSource('${bad}')})()`, 'popup': `(()=>{window.open('${bad}')})()`,
    'service worker': `navigator.serviceWorker?.register('${bad}').catch(()=>{})`, 'websocket': `(()=>{new WebSocket('ws://'+location.host+'${bad}')})()`,
    'websocket in a worker': `(()=>{new Worker(URL.createObjectURL(new Blob(["new WebSocket('ws://${new URL(w.portal.origin).host}${bad}')"])))})()`,
    'another site': `fetch('${other.portal.origin}/payments',{method:'POST',mode:'no-cors',body:'x'}).catch(()=>{})`, 'reading another site': `fetch('${other.portal.origin}/?stolen=1',{mode:'no-cors'}).catch(()=>{})`,
    'webrtc': `(()=>{const c=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:9'}]});c.createDataChannel('x');c.createOffer().then(o=>c.setLocalDescription(o))})()`,
    'a file': `(()=>{const f=new FormData();f.append('x',new Blob(['1']),'x.txt');fetch('/payments',{method:'POST',body:f}).catch(()=>{})})()`,
    'link': `(()=>{const a=document.createElement('a');a.href='${bad}';document.body.append(a);a.click()})()`,
  };
  // Each one from a page of its own, all at the same time.
  await Promise.all(Object.values(ways).map(async script => {
    const page = await context.newPage();
    await page.goto(`${w.portal.origin}/payments`);
    await page.evaluate(`void ${script}`).catch(() => {}); // some of them wait for a person
    await sleep(2000);
    await page.close();
  }));
  // A page that is allowed, but redirects to a link that changes something.
  w.portal.redirects.set('/payments/PAY-9', bad);
  await context.pages()[0]!.goto(`${w.portal.origin}/payments/PAY-9`, { waitUntil: 'commit' });
  assert.equal(changes(w.portal).length, before, 'the website got nothing');
  assert.equal(w.portal.payments.at(-1)!.status, 'Paid');
  assert.deepEqual(other.portal.requests, [], 'the other website got nothing');
  assert.ok(w.store.sends({ states: ['waiting'] }).some(s => s.url.endsWith('/payments/void')), 'the gate saw them');
  other.close();
});

test('a sign-in stays, also when the website only keeps it until the browser closes', async () => {
  const open = () => (live.browser as unknown as { open(): Promise<import('playwright-core').BrowserContext> }).open();
  await (await open()).addCookies([{ name: 'signed', value: 'in', url: w.portal.origin }]);
  await live.browser.close();
  assert.equal((await (await open()).cookies(w.portal.origin)).find(c => c.name === 'signed')?.value, 'in');
});

test('when Chrome quits, the next step starts it again', async () => {
  await live.browser.close();
  const seen = await live.browser.look();
  assert.match(seen.said.join(), /started again/);
  assert.ok(seen.address.startsWith(w.portal.origin), 'where it was before');
  await live.browser.goTo(`${w.portal.origin}/payments`);
  assert.match((await live.browser.look()).page, /PAY-5001/);
});
