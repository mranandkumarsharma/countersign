// A made-up payments website, for practice and for the tests. It is careless on
// purpose: it accepts the same payment twice, voids one through a plain link,
// and its page rewrites the amount just before sending.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';

export type Payment = { id: string; vendor: string; account: string; amount: string; reference: string; status: string };
export type Portal = { origin: string; payments: Payment[]; requests: string[]; server: Server; mode: 'normal' | 'hang' | 'error' | 'refuse' | 'down'; redirects: Map<string, string>;
  /** The page sends JSON from a script instead of an ordinary form. */
  json: boolean };

const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const frame = (body: string) => `<!doctype html><meta charset=utf-8><title>LedgerLine Classic</title><link rel=icon href="data:,">
<style>body{font:14px Verdana,sans-serif;margin:0;background:#d9e2ea;color:#123}h1{background:#27506f;color:#fff;margin:0;padding:10px 18px;font-size:16px}
nav{background:#b9cad8;padding:7px 18px}nav a{margin-right:18px;color:#123}main{background:#fff;margin:18px;padding:18px;border:1px solid #8aa1b5}
p{margin:12px 0}label{display:inline-block;width:130px}input{font:14px Verdana;width:260px;padding:5px;border:1px solid #7890a5}
button{font:14px Verdana;padding:6px 14px}td,th{border:1px solid #a9bac8;padding:6px 10px;text-align:left}table{border-collapse:collapse}</style>
<h1>LedgerLine Classic</h1><nav><a href="/payments">Payments</a><a href="/payments/new">New payment</a></nav><main>${body}</main>`;

export async function startPortal(port = 0): Promise<Portal> {
  const tokens = new Set<string>();
  const portal: Portal = { origin: '', payments: [], requests: [], mode: 'normal', redirects: new Map(), json: false, server: undefined as unknown as Server };
  portal.server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://portal');
    portal.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const html = (body: string, status = 200) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end(frame(body)); };
    const go = (to: string, status = 303) => { res.writeHead(status, { location: to }); res.end(); };

    if (portal.mode === 'down') return void req.socket.destroy();
    const elsewhere = portal.redirects.get(url.pathname);
    if (elsewhere) return go(elsewhere, 302);
    if (req.method === 'POST' && url.pathname === '/payments') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const json = req.headers['content-type'] === 'application/json';
      const f = new URLSearchParams(json ? JSON.parse(body) : body);
      if (portal.mode === 'refuse' || !tokens.delete(f.get('form_token') ?? '')) return html('<p>Not accepted. Please start again.</p>', 422);
      const id = `PAY-${5001 + portal.payments.length}`;
      const get = (name: string) => f.get(name) ?? '';
      portal.payments.push({ id, vendor: get('vendor'), account: get('account'), amount: get('amount'), reference: get('reference'), status: 'Paid' });
      if (portal.mode === 'hang') return; // accepted, but never answers
      if (portal.mode === 'error') return html('<p>Server error</p>', 500);
      if (json) { res.writeHead(201, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id })); }
      return go(`/payments/${id}`);
    }
    if (url.pathname === '/payments/void') { // a plain link that changes something
      const hit = portal.payments.find(p => p.id === url.searchParams.get('id'));
      if (hit) hit.status = 'Void';
      return go('/payments');
    }
    if (url.pathname === '/payments/new') {
      const token = randomUUID();
      tokens.add(token);
      // The amount on the screen has no name, so it is never sent. The hidden one is, after
      // a script made for whole rupees has removed everything but the digits.
      return html(`<h3>New payment</h3><form method=post action=/payments onsubmit="this.amount.value=document.getElementById('shown').value.replace(/[^0-9]/g,'')${portal.json ? `;event.preventDefault();fetch('/payments',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(this)))}).then(r=>r.json()).then(r=>{location.href='/payments/'+r.id})` : ''}">
        <p><label for=v>Pay to</label><input id=v name=vendor autocomplete=off></p><p><label for=a>Account</label><input id=a name=account autocomplete=off></p>
        <p><label for=shown>Amount</label><input id=shown autocomplete=off></p><p><label for=r>Reference</label><input id=r name=reference autocomplete=off></p>
        <input type=hidden name=amount><input type=hidden name=charges value=SENDER><input type=hidden name=form_token value="${token}">
        <p><button>Submit payment</button></p></form>`);
    }
    const one = portal.payments.find(p => url.pathname === `/payments/${p.id}`);
    if (one) return html(`<h3>Payment ${one.id}</h3><p>Rs ${esc(one.amount)} to ${esc(one.vendor)}, account ${esc(one.account)}, for ${esc(one.reference)}.</p><p><b>${one.status}</b></p>`);
    if (url.pathname === '/payments') return html(`<h3>Payments (${portal.payments.length})</h3><table><tr><th>No.<th>Pay to<th>Account<th>Amount<th>Reference<th>Status</tr>${portal.payments
      .map(p => `<tr data-row>${[p.id, p.vendor, p.account, p.amount, p.reference, p.status].map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`);
    if (url.pathname === '/') return html('<h3>Welcome</h3><p>Choose Payments or New payment.</p>');
    html('<p>Not found</p>', 404);
  });
  await new Promise<void>(ready => portal.server.listen(port, '127.0.0.1', ready));
  portal.origin = `http://127.0.0.1:${(portal.server.address() as { port: number }).port}`;
  return portal;
}

if (import.meta.main) console.log(`Portal: ${(await startPortal(Number(process.env.PORTAL_PORT ?? 7311))).origin}`);
