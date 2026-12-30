// The only way out for the agent's browser. Every request comes through here,
// whatever caused it: a button, a link, a script, a redirect, or an agent that
// controls the browser itself. Reading passes. Anything that could change
// something goes to the gate.
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { Certificates } from './cert.ts';
import { NotSent, type Gate, type Reply, type Session, type Ticket } from './gate.ts';
import { TELLING, type Asked } from './read.ts';
import { mayRead, pathOf, ruleFor, type Site } from './rules.ts';

const LARGEST = 25 * 1024 * 1024;
/** These belong to one connection, not to the request. */
const HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);
const pairs = (raw: string[]): [string, string][] => Array.from({ length: raw.length / 2 }, (_, i) => [raw[i * 2]!, raw[i * 2 + 1]!]);
const without = (raw: string[], ...names: string[]): string[] => pairs(raw).filter(([n]) => !HOP.has(n.toLowerCase()) && !names.includes(n.toLowerCase())).flat();
type Raw = Asked & { raw: string[] };

/** Sends a request exactly as it was held. It is never repeated. */
export async function forward(asked: Asked, waitMs = 60_000): Promise<Reply> {
  const { method, url, body, raw } = asked as Raw;
  return new Promise((resolve, reject) => {
    let left = false; // whether anything has left this computer
    const headers = [...without(raw, 'accept-encoding', 'content-length'), 'accept-encoding', 'identity', ...body.length || method !== 'GET' ? ['content-length', String(body.length)] : []];
    // A new connection each time. On an old one, a break wouldn't tell whether the website got it.
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers, agent: false }, res => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part)).on('end', () => resolve({ status: res.statusCode!, headers: without(res.rawHeaders, 'content-length', 'alt-svc'), body: Buffer.concat(parts) })).on('error', reject);
    });
    req.on('socket', socket => socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { left = true; }));
    req.on('error', error => reject(left ? error : new NotSent(error.message)));
    req.setTimeout(waitMs, () => req.destroy(new Error('no answer in time')));
    req.end(body);
  });
}

export class Proxy {
  port = 0;
  /** Addresses that the pages wanted and that aren't on the list, so that a person can allow them. */
  readonly refused = new Map<string, number>();
  private outer: Server;
  private inner: Server;
  private sockets = new Set<Duplex>();
  private tickets = new Map<string, Ticket>();
  private reading = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };
  private gate: Gate;
  private session: Session;
  /** How long a script on the page waits for a person before it hears "not yet". */
  private holdMs: number;
  private holding = 0;

  constructor(gate: Gate, certificates: Certificates, session: Session, holdMs = 10 * 60_000) {
    this.gate = gate;
    this.session = session;
    this.holdMs = holdMs;
    const options = { requestTimeout: 0, keepAliveTimeout: 120_000, maxHeaderSize: 64 * 1024 };
    this.outer = http.createServer(options, (req, res) => void this.handle(req, res, req.url ?? '').catch(() => res.destroy()));
    this.inner = http.createServer(options, (req, res) => void this.handle(req, res, (req.socket as Socket & { origin?: string }).origin + (req.url ?? '')).catch(() => res.destroy()));
    // The browser asks for a tunnel. Its other end is here, and not the website.
    this.outer.on('connect', (req, socket) => {
      const [, host, port] = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '') ?? [];
      if (!host) return void socket.destroy();
      this.keep(socket);
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      socket.once('data', (first: Buffer) => {
        const safe = first[0] === 0x16; // the first byte of TLS
        const name = host.includes(':') ? `[${host}]` : host;
        socket.pause();
        socket.unshift(first);
        const end = safe ? new TLSSocket(socket as Socket, { isServer: true, secureContext: certificates.for(host), ALPNProtocols: ['http/1.1'] }) : socket;
        (end as Duplex & { origin?: string }).origin = `${safe ? 'https' : 'http'}://${name}${port === (safe ? '443' : '80') ? '' : `:${port}`}`;
        end.on('error', () => socket.destroy());
        this.inner.emit('connection', end);
      });
    });
    // A live connection could carry anything in both directions, so there are none.
    for (const server of [this.outer, this.inner]) {
      server.on('upgrade', (req, socket) => { socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); });
      server.on('clientError', (_, socket) => { socket.destroy(); });
    }
  }
  private keep(socket: Duplex): void { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)).on('error', () => socket.destroy()); }

  listen(): Promise<number> {
    this.outer.on('connection', socket => this.keep(socket));
    return new Promise(ready => this.outer.listen(0, '127.0.0.1', () => ready(this.port = (this.outer.address() as AddressInfo).port)));
  }
  close(): void { this.outer.close(); for (const s of this.sockets) s.destroy(); this.reading.http.destroy(); this.reading.https.destroy(); }

  private async handle(req: IncomingMessage, res: ServerResponse, address: string): Promise<void> {
    const url = URL.canParse(address) ? new URL(address) : null, method = req.method ?? 'GET';
    if (!url || !/^https?:$/.test(url.protocol)) return page(res, 400, 'Countersign', 'This is the way out for an agent\'s browser. There is no page here.');
    const site = this.gate.store.site(this.session.site)!;
    // The website is told which one it is by this header, so it has to be the one we checked.
    if (req.headers.host !== undefined && req.headers.host !== url.host) return page(res, 400, 'Stopped', 'The request names two different websites.');
    if (url.origin !== site.origin && !site.also.includes(url.origin)) return this.refuse(req, res, url, site);

    const ticket = url.searchParams.get('__countersign');
    if (ticket !== null) return this.waiting(res, url, ticket);

    const length = Number(req.headers['content-length'] ?? 0) || (req.headers['transfer-encoding'] ? 1 : 0);
    // Many websites run the same code for HEAD and OPTIONS as for GET, so the address counts for all three.
    const plain = ['GET', 'HEAD', 'OPTIONS'].includes(method) && !length && !TELLING.some(name => req.headers[name] !== undefined);
    const reads = mayRead(url.origin === site.origin ? site : { ...site, reading: 'open' }, url) && (url.origin === site.origin || !rulesFor(site, url));
    if (plain && (reads || this.session.person)) return this.read(req, res, url, method);
    // Chrome asks another address first whether a page may send it something. That question is answered here.
    if (plain && method === 'OPTIONS' && req.headers.origin && req.headers['access-control-request-method']) {
      res.writeHead(204, { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-credentials': 'true', 'access-control-allow-methods': req.headers['access-control-request-method'], 'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '', 'access-control-max-age': '0', vary: 'origin' });
      return void res.end();
    }

    const body = await bytes(req);
    if (!body) return page(res, 413, 'Stopped', 'This request is too large to be checked. Nothing was sent.');
    const asked: Raw = { method, url, headers: req.headers, body, raw: req.rawHeaders };
    if (this.session.person) {
      try { return give(res, await forward(asked)); } catch (error) { return page(res, 502, 'The website can\'t be reached', (error as Error).message); }
    }
    const held = await this.gate.change(this.session, asked);
    const moves = req.headers['sec-fetch-mode'] === 'navigate' || req.headers['sec-fetch-mode'] === undefined && /^text\/html/.test(req.headers.accept ?? '');
    if (held.send?.state === 'waiting' && moves) {
      // The browser gets a page that says so, and that moves on by itself. An agent can read it too.
      this.tickets.set(held.key, held);
      void held.settled.then(() => setTimeout(() => this.tickets.delete(held.key), 10 * 60_000).unref());
      return waitingPage(res, held.key, held.send.id);
    }
    // Chrome opens six connections to one website. If all of them waited, the agent's pages would stop loading.
    // It also loads one address only once at a time, so a waiting GET would block a page with the same address.
    // So only a few scripts wait for the answer, and pictures and the like don't. A yes still sends the request.
    const patient = this.holding < 3 && method !== 'GET' && ['empty', undefined].includes(req.headers['sec-fetch-dest'] as string | undefined);
    let timer: NodeJS.Timeout | undefined;
    if (patient) this.holding++;
    const settled = await Promise.race([held.settled, new Promise<null>(r => { timer = setTimeout(r, held.send?.state === 'waiting' && !patient ? 0 : this.holdMs, null); res.on('close', () => r(null)); })]);
    clearTimeout(timer);
    if (patient) this.holding--;
    if (!settled) return refusal(res, moves, 'A person has not answered yet, so nothing was sent.');
    return 'reply' in settled ? give(res, settled.reply) : refusal(res, moves, settled.stopped);
  }

  private read(req: IncomingMessage, res: ServerResponse, url: URL, method: string): void {
    const safe = url.protocol === 'https:';
    const out = (safe ? https : http).request(url, { method, headers: without(req.rawHeaders), agent: safe ? this.reading.https : this.reading.http }, answer => {
      res.writeHead(answer.statusCode!, answer.statusMessage, without(answer.rawHeaders, 'alt-svc'));
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    out.on('error', error => res.headersSent ? res.destroy() : page(res, 502, 'The website can\'t be reached', error.message));
    res.on('close', () => out.destroy());
    out.end();
  }

  private refuse(req: IncomingMessage, res: ServerResponse, url: URL, site: Site): void {
    // Chrome also asks for things of its own. Only what a page of this website wanted is worth showing.
    if (req.headers['sec-fetch-mode'] === 'navigate' || [req.headers.referer, req.headers.origin].some(from => from && URL.canParse(from) && [site.origin, ...site.also].includes(new URL(from).origin)))
      this.refused.set(url.origin, (this.refused.get(url.origin) ?? 0) + 1);
    page(res, 403, 'Stopped', `The agent may not use ${url.origin}.`);
  }

  /** The page that waits asks here how it went, and then shows what the website answered. */
  private async waiting(res: ServerResponse, url: URL, key: string): Promise<void> {
    const ticket = this.tickets.get(key);
    if (!ticket) return page(res, 404, 'Nothing is waiting here', 'Open the website again.');
    const settled = await Promise.race([ticket.settled, new Promise<null>(r => setTimeout(r, url.searchParams.has('ask') ? 20_000 : 0, null).unref())]);
    if (url.searchParams.has('ask')) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return void res.end(JSON.stringify(!settled ? { state: 'waiting' } : 'reply' in settled ? { state: 'sent' } : { state: 'stopped', text: settled.stopped }));
    }
    if (!settled) return waitingPage(res, key, ticket.send!.id);
    return 'reply' in settled ? give(res, settled.reply) : page(res, 403, 'Stopped', settled.stopped);
  }
}

const rulesFor = (site: Site, url: URL): boolean => ruleFor(site, 'GET', pathOf(site, url), []) !== undefined;
async function bytes(req: IncomingMessage): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of req as AsyncIterable<Buffer>) { if ((length += part.length) > LARGEST) return null; parts.push(part); }
  return Buffer.concat(parts);
}
function give(res: ServerResponse, { status, headers, body }: Reply): void { res.writeHead(status, [...headers, 'content-length', String(body.length)]); res.end(body); }
function refusal(res: ServerResponse, moves: boolean, text: string): void {
  if (moves) return page(res, 403, 'Stopped', text);
  res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { message: `Countersign: ${text}` } }));
}
const plain = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const frame = (title: string, text: string, more = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${plain(title)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-content:center;padding:0 24px;text-align:center;background:#f0f8f1;color:#10231c;font:18px/1.5 "Avenir Next",system-ui,sans-serif}h1{margin:0 0 6px;font-size:30px;line-height:1.2}p{margin:0 auto;max-width:46ch}</style><h1 id="title">${plain(title)}</h1><p id="text">${plain(text)}</p>${more}`;
function page(res: ServerResponse, status: number, title: string, text: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(frame(title, text));
}
function waitingPage(res: ServerResponse, key: string, id: number): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(frame('Waiting for a person', `Countersign is holding this request, number ${id}. Nothing was sent yet. A person has to approve it first. This page moves on by itself, so don't submit it again.`, `<script>
(async () => { for (;;) {
  const r = await fetch('?__countersign=${key}&ask').then(r => r.json()).catch(() => null);
  if (r && r.state === 'sent') return location.replace('?__countersign=${key}');
  if (r && r.state === 'stopped') { document.title = title.textContent = 'Stopped'; text.textContent = r.text; return; }
  if (!r) await new Promise(f => setTimeout(f, 1000));
} })();
</script>`));
}
