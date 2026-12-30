// The page where people approve, and the address where agents connect. The
// agent's browser can't open it: its proxy only lets it use its own website.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { AgentApi, Refused, type Doing } from './agent-api.ts';
import { hashKey, hashPassword, newKey, rightPassword } from './auth.ts';
import { readCsv, writeCsv } from './csv.ts';
import type { Gate } from './gate.ts';
import { KITS } from './kits.ts';
import { ruleProblem, suggest, type Rule, type Site } from './rules.ts';
import { connect, type Sessions } from './sessions.ts';
import type { Agent, Person, Role } from './store.ts';

type Body = { [key: string]: unknown };
/** How to start this same program again, also when it runs from a folder and `countersign` isn't a command. */
const COMMAND = /[\\/]cli\.[jt]s$/.test(process.argv[1] ?? '') ? `node "${process.argv[1]}"` : 'countersign';
export type ServerOptions = { gate: Gate; sessions: Sessions; port: number; host?: string; /** The address people use, if it isn't this computer's own. */ url?: string; web: string };
const DAY = 86_400_000, MAX = 20 * 1024 * 1024;
const text = (v: unknown, most = 200): string => String(v ?? '').trim().slice(0, most);
class Wrong extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

export async function startServer({ gate, sessions, port, host = '127.0.0.1', url, web }: ServerOptions): Promise<{ server: Server; address: string; setup: string | null; close(): void }> {
  const { store } = gate, agents = new AgentApi(store, sessions);
  const files: { [path: string]: [string, Buffer] } = Object.fromEntries([['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/style.css', 'style.css', 'text/css']].map(([path, file, type]) => [path, [`${type}; charset=utf-8`, readFileSync(join(web, file!))]]));
  // Whoever starts the program gets this link, and makes the first account with it.
  const setup = store.people().length === 0 ? randomBytes(18).toString('base64url') : null;
  const tries = new Map<string, { n: number; until: number }>();
  let address = '';

  const who = (req: IncomingMessage): Person | undefined => { const token = /(?:^|;\s*)countersign=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1]; return token ? store.signedIn(hashKey(token)) : undefined; };
  const need = (person: Person | undefined, role: Role): Person => {
    const rank = { viewer: 0, approver: 1, admin: 2 };
    if (!person) throw new Wrong(401, 'Sign in first.');
    if (rank[person.role] < rank[role]) throw new Wrong(403, role === 'admin' ? 'Only an administrator can do that.' : 'You can look, but not approve.');
    return person;
  };
  const letIn = (res: ServerResponse, id: number) => {
    const token = newKey('');
    store.signIn(hashKey(token), id, Date.now() + 14 * DAY);
    res.setHeader('set-cookie', `countersign=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${14 * 86_400}${address.startsWith('https') ? '; Secure' : ''}`);
  };
  const ok = (problem: string | null) => { if (problem) throw new Wrong(409, problem); };
  const site = (id: unknown): Site => store.site(Number(id)) ?? (() => { throw new Wrong(404, 'That website doesn\'t exist.'); })();
  const originOf = (value: unknown): string => {
    const given = text(value), full = /^https?:\/\//i.test(given) ? given : `https://${given}`;
    if (!given || !URL.canParse(full)) throw new Wrong(400, 'That is not a web address.');
    return new URL(full).origin;
  };
  const strong = (password: unknown): string => { const p = String(password ?? ''); if (p.length < 10) throw new Wrong(400, 'The password needs at least 10 characters.'); return p; };

  const state = (person: Person) => {
    const all = store.sends({ limit: 300 }), open = store.sends({ states: ['waiting', 'approved', 'sending', 'unknown'], limit: 500 });
    const names = new Map(store.agents().map(a => [a.id, a.name]));
    return {
      me: person, now: Date.now(), command: COMMAND, kits: Object.entries(KITS).map(([id, k]) => [id, k.title]), sends: [...open, ...all.filter(s => !open.some(o => o.id === s.id))].map(s => ({ ...s, by: names.get(s.agent ?? 0) ?? 'Agent', held: gate.isHeld(s.id), picture: sessions.pictures.has(s.id), votes: s.needs > 1 || s.state === 'waiting' ? store.votes(s.id) : [] })),
      sites: store.sites(), lists: store.lists().map(l => ({ id: l.id, name: l.name, columns: l.columns, count: l.rows.length, first: l.rows.slice(0, 5) })), agents: store.agents(),
      sessions: sessions.list().map(l => ({ id: l.id, site: l.site, agent: l.agent, name: l.name, task: l.task, started: l.started, person: l.person, shared: l.shared, running: l.browser.running, refused: [...l.proxy.refused].slice(0, 20) })),
      people: person.role === 'admin' ? store.people() : store.people().map(({ id, name, role, off }) => ({ id, name, role, off })),
      settings: person.role === 'admin' ? { webhook: store.setting('webhook') ?? '', asked: Number(store.setting('ask hours') ?? 24), approved: Number(store.setting('approval hours') ?? 1) } : null,
    };
  };

  const saveRule = (s: Site, rule: Rule, me: Person) => {
    ok(ruleProblem(rule, store.lists()));
    if (s.rules.some(r => r.name === rule.name && r.id !== rule.id)) throw new Wrong(409, 'Another rule already has that name.');
    const known = s.rules.some(r => r.id === rule.id);
    store.saveSite({ ...s, rules: known ? s.rules.map(r => r.id === rule.id ? rule : r) : [...s.rules, rule] }, me.name, `${s.name}: the rule "${rule.name}" was ${known ? 'changed' : 'added'}. ${JSON.stringify(rule)}`);
  };

  const act: { [path: string]: (me: Person | undefined, b: Body, res: ServerResponse) => unknown } = {
    '/api/setup': async (_, b, res) => {
      if (!setup || b.token !== setup || store.people().length) throw new Wrong(403, 'This link was already used. Sign in instead.');
      const name = text(b.name), email = text(b.email), password = strong(b.password);
      if (!name || !email.includes('@')) throw new Wrong(400, 'Fill in your name and email address.');
      store.addPerson({ name, email, role: 'admin', password: await hashPassword(password) }, name);
      letIn(res, store.people()[0]!.id);
    },
    '/api/sign-in': async (_, b, res) => {
      const email = text(b.email).toLowerCase(), t = tries.get(email);
      if (t && t.n >= 10 && t.until > Date.now()) throw new Wrong(429, 'Too many tries. Wait 15 minutes.');
      const known = store.password(email);
      if (!await rightPassword(String(b.password ?? ''), known?.password)) {
        if (tries.size > 10_000) tries.clear();
        tries.set(email, { n: t && t.until > Date.now() ? t.n + 1 : 1, until: Date.now() + 15 * 60_000 });
        throw new Wrong(401, 'The email address or the password is wrong.');
      }
      tries.delete(email);
      letIn(res, known!.id);
    },
    '/api/answer': (me, b) => ok(gate.answer(Number(b.id), String(b.fingerprint), b.yes === true, need(me, 'approver'))),
    '/api/resolve': (me, b) => {
      const p = need(me, 'approver'), send = store.get(Number(b.id));
      ok(gate.resolve(Number(b.id), b.done === true, p));
      // "It worked, and an answer like this always means that."
      const s = send && store.site(send.site), rule = s?.rules.find(r => r.name === send!.rule);
      if (b.done === true && b.always === true && send?.answer && rule && p.role === 'admin') saveRule(s!, { ...rule, worked: [...new Set([...rule.worked ?? [], send.answer])] }, p);
    },
    '/api/look': async (me, b) => { need(me, 'approver'); const send = store.get(Number(b.id)); if (!send) throw new Wrong(404, 'That request doesn\'t exist.'); return { note: await sessions.lookUp(send) }; },
    '/api/suggest': (me, b) => { need(me, 'admin'); const send = store.get(Number(b.id)); if (!send) throw new Wrong(404, 'That request doesn\'t exist.'); return { rule: suggest(site(send.site), send, randomBytes(6).toString('hex')) }; },
    '/api/rule': (me, b) => saveRule(site(b.site), b.rule as Rule, need(me, 'admin')),
    '/api/rule/remove': (me, b) => { const p = need(me, 'admin'), s = site(b.site), gone = s.rules.find(r => r.id === b.rule); if (gone) store.saveSite({ ...s, rules: s.rules.filter(r => r !== gone) }, p.name, `${s.name}: the rule "${gone.name}" was removed`); },
    '/api/site': (me, b) => {
      const p = need(me, 'admin'), origin = originOf(b.origin);
      if (store.sites().some(s => s.origin === origin)) throw new Wrong(409, 'That website is already here.');
      const made = store.addSite(text(b.name, 60) || new URL(origin).hostname, origin, p.name), kit = Object.hasOwn(KITS, String(b.kit)) ? KITS[String(b.kit)] : undefined;
      if (kit) store.saveSite({ ...made, rules: kit.rules, ...kit.repeats ? { repeats: kit.repeats } : {}, pages: kit.pages ?? [] }, p.name, `${made.name}: the ready-made rules for ${kit.title} were added`);
      return { id: made.id };
    },
    '/api/site/save': (me, b) => {
      const p = need(me, 'admin'), s = site(b.id), also = (b.also as string[]).map(originOf), pages = (b.pages as string[]).map(x => text(x)).filter(x => x.startsWith('/'));
      const next: Site = { ...s, name: text(b.name, 60) || s.name, also: [...new Set(also)].filter(o => o !== s.origin), pages: [...new Set(pages)], reading: b.reading === 'listed' ? 'listed' : 'open' };
      if (b.repeats !== undefined) { delete next.repeats; if (b.repeats === 'first' || b.repeats === 'last') next.repeats = b.repeats; }
      store.saveSite(next, p.name, `${next.name}: reading ${next.reading}, pages ${next.pages.join(' ') || 'none'}, also ${next.also.join(' ') || 'none'}, repeated names ${next.repeats ?? 'not certain'}`);
    },
    '/api/list': (me, b) => { const p = need(me, 'admin'), name = text(b.name, 60); if (!name) throw new Wrong(400, 'The list needs a name.'); let l; try { l = readCsv(String(b.csv ?? '')); } catch (e) { throw new Wrong(400, (e as Error).message); } store.saveList(name, l.columns, l.rows, p.name); },
    '/api/list/remove': (me, b) => {
      const p = need(me, 'admin'), used = store.sites().flatMap(s => s.rules).find(r => r.list?.id === Number(b.id));
      if (used) throw new Wrong(409, `The rule "${used.name}" uses this list.`);
      store.dropList(Number(b.id), p.name);
    },
    '/api/agent': (me, b) => { const p = need(me, 'admin'), name = text(b.name, 60), key = newKey('cs_'); if (!name) throw new Wrong(400, 'The agent needs a name.'); store.addAgent(name, hashKey(key), p.name); return { key }; },
    '/api/agent/off': (me, b) => { const p = need(me, 'admin'); store.stopAgent(Number(b.id), b.off === true, p.name); if (b.off === true) for (const l of sessions.list()) if (l.agent === Number(b.id)) void sessions.stop(l.id); },
    '/api/session/stop': async (me, b) => { need(me, 'approver'); await sessions.stop(text(b.id)); },
    '/api/session/sign-in': async (me, b) => {
      const p = need(me, 'admin'), s = site(b.site), agent = store.agents().find(a => a.id === Number(b.agent)) ?? null;
      const live = await sessions.start({ site: s.id, agent, task: `${p.name} signs in for the agent`, person: true, visible: b.hidden !== true });
      store.record('browser opened', p.name, `${s.name}, to sign in for ${agent?.name ?? 'the agent'}. Nothing is held while it is open.`);
      await live.browser.goTo(s.origin);
      return { id: live.id };
    },
    '/api/person': async (me, b) => {
      const p = need(me, 'admin'), name = text(b.name), email = text(b.email), role = text(b.role) as Role, password = strong(b.password);
      if (!name || !email.includes('@') || !['admin', 'approver', 'viewer'].includes(role)) throw new Wrong(400, 'Fill in a name, an email address and a role.');
      if (store.people().some(x => x.email.toLowerCase() === email.toLowerCase())) throw new Wrong(409, 'Somebody already has that email address.');
      store.addPerson({ name, email, role, password: await hashPassword(password) }, p.name);
    },
    '/api/person/save': async (me, b) => {
      const p = need(me, 'admin');
      if (b.role !== undefined && !['admin', 'approver', 'viewer'].includes(String(b.role))) throw new Wrong(400, 'That role doesn\'t exist.');
      ok(store.changePerson(Number(b.id), { ...b.role !== undefined ? { role: b.role as Role } : {}, ...b.off !== undefined ? { off: b.off === true } : {}, ...b.password ? { password: await hashPassword(strong(b.password)) } : {} }, p.name));
    },
    '/api/password': async (me, b) => {
      const p = need(me, 'viewer');
      if (!await rightPassword(String(b.old ?? ''), store.password(p.email)?.password)) throw new Wrong(401, 'The old password is wrong.');
      ok(store.changePerson(p.id, { password: await hashPassword(strong(b.password)) }, p.name));
    },
    '/api/settings': (me, b) => {
      const p = need(me, 'admin'), hook = text(b.webhook, 500), asked = Number(b.asked), approved = Number(b.approved);
      if (hook && !(URL.canParse(hook) && /^https?:/.test(hook))) throw new Wrong(400, 'The address for messages is not a web address.');
      if (!(asked >= 1 && asked <= 720 && approved >= 0.1 && approved <= 720)) throw new Wrong(400, 'The times have to be between an hour and 30 days.');
      store.set('webhook', hook); store.set('ask hours', String(asked)); store.set('approval hours', String(approved));
      store.record('settings changed', p.name, `Questions last ${asked} hours, approvals ${approved}. Messages: ${hook ? new URL(hook).host : 'off'}`);
    },
  };

  // A person is told as soon as something waits. The message has no values in it, only where to look.
  gate.events.on('held', (send, s: Site, session) => {
    const hook = store.setting('webhook');
    if (hook) void fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${session.name} wants to send "${send.rule ?? 'a new kind of request'}" to ${s.name}. Number ${send.id} waits for ${send.needs > 1 ? `${send.needs} people` : 'a person'}: ${address}/#request-${send.id}` }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
  });

  // Pages that are open hear about every change at once. Changes that come together are sent once.
  const pages = new Map<ServerResponse, IncomingMessage>();
  let due = false;
  const tell = () => { if (due || pages.size === 0) return; due = true; setTimeout(() => { due = false; for (const [res, req] of pages) { const me = who(req); if (me) res.write(`data: ${JSON.stringify(state(me))}\n\n`); else res.end(); } }, 30); };
  store.changes.on('change', tell);

  const agentOf = (req: IncomingMessage): Agent => {
    const key = /^Bearer (cs_[\w-]+)$/.exec(req.headers.authorization ?? '')?.[1], agent = key && store.agentByKey(hashKey(key));
    if (!agent) throw new Wrong(401, 'That key isn\'t valid.');
    store.seen(agent.id);
    return agent;
  };

  const mine = new Set<string>();
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, value: unknown, type = 'application/json') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)); };
    try {
      // Another website can point its own name at this computer. Then the name is wrong.
      if (!mine.has(req.headers.host ?? '')) throw new Wrong(403, 'Wrong address.');
      const path = new URL(req.url ?? '/', address).pathname, query = new URL(req.url ?? '/', address).searchParams;
      if (req.method === 'GET') {
        if (files[path]) {
          res.setHeader('content-security-policy', 'default-src \'self\'; img-src \'self\' blob: data:; frame-ancestors \'none\'; base-uri \'none\'; form-action \'self\'');
          res.setHeader('referrer-policy', 'no-referrer');
          return reply(200, files[path][1], files[path][0]);
        }
        const cdp = /^\/cdp\/([\w-]+)\/json(?:\/version)?\/?$/.exec(path)?.[1], live = cdp && sessions.list().find(l => l.key === cdp && l.shared);
        if (live) return reply(200, { Browser: 'Chrome (through Countersign)', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `${address.replace('http', 'ws')}/cdp/${live.key}` });
        if (path === '/api/me') return reply(200, { me: who(req) ?? null, setup: store.people().length === 0 });
        const me = need(who(req), 'viewer');
        if (path === '/api/state') return reply(200, state(me));
        if (path === '/api/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          res.write(`retry: 1000\ndata: ${JSON.stringify(state(me))}\n\n`);
          pages.set(res, req);
          return void res.on('close', () => pages.delete(res));
        }
        const one = /^\/api\/request\/(\d+)$/.exec(path)?.[1];
        if (one) return reply(200, { history: store.history(Number(one)) });
        const form = /^\/api\/request\/(\d+)\/picture$/.exec(path)?.[1], shot = form && sessions.pictures.get(Number(form));
        if (shot) return reply(200, shot, 'image/jpeg');
        if (path === '/api/history') return reply(200, { history: store.history(undefined, 300), check: store.verify() });
        const picture = /^\/api\/picture\/([\w-]+)$/.exec(path)?.[1];
        if (picture) { const p = await sessions.get(picture)?.browser.picture(); return p ? reply(200, p, 'image/jpeg') : reply(404, { error: 'No picture.' }); }
        if (path === '/api/export.csv') {
          const from = Date.parse(query.get('from') ?? '') || 0, to = (Date.parse(query.get('to') ?? '') || Date.now()) + DAY, names = new Map(store.sites().map(s => [s.id, s.name]));
          const rows = store.sends({ from, to, limit: 100_000 }).reverse().map(s => { const h = store.history(s.id); return [s.id, new Date(s.created).toISOString(), names.get(s.site) ?? '', store.agentName(s.agent), s.task, s.rule ?? '', s.method, s.url, s.state, h.filter(e => e.what === 'approved' || e.what === 'yes').map(e => e.who).join(' and '), s.lines.filter(l => l.kind === 'shown').map(l => `${l.label}: ${l.value}`).join('; '), s.problem ?? s.note ?? '', s.fingerprint]; });
          const { last, broken, lines } = store.verify();
          res.setHeader('content-disposition', 'attachment; filename="countersign.csv"');
          return reply(200, writeCsv([['number', 'asked at', 'website', 'agent', 'task', 'rule', 'method', 'address', 'state', 'approved by', 'fields', 'note', 'fingerprint'], ...rows, [], [broken ? `The history was changed at line ${broken}` : `The history is whole: ${lines} lines, last hash ${last}`]]), 'text/csv; charset=utf-8');
        }
      }
      if (req.method === 'POST') {
        if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new Wrong(415, 'Send JSON.');
        if (path === '/agent/start' || path === '/agent/do' || path === '/agent/browser') {
          const agent = agentOf(req), b = await json(req);
          if (path === '/agent/do') return reply(200, await agents.act(agent, text(b.session), b as unknown as Doing));
          const live = await agents.start(agent, b.site === undefined ? undefined : text(b.site), text(b.task, 300), path === '/agent/browser');
          return reply(200, path === '/agent/browser' ? { session: live.id, cdp: `${address.replace('http', 'ws')}/cdp/${live.key}`, proxy: `http://127.0.0.1:${live.proxy.port}` } : { session: live.id });
        }
        // Another website that is open in the same browser can't press these buttons.
        if (!URL.canParse(req.headers.origin ?? '') || !mine.has(new URL(req.headers.origin!).host)) throw new Wrong(403, 'Not from this page.');
        if (path === '/api/sign-out') { const token = /countersign=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1]; if (token) store.signOut(hashKey(token)); res.setHeader('set-cookie', 'countersign=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return reply(200, {}); }
        if (Object.hasOwn(act, path)) {
          const answer = await act[path]!(who(req), await json(req), res) ?? {};
          if (/^\/api\/(rule|site|list)/.test(path)) gate.refresh();
          return reply(200, answer);
        }
      }
      throw new Wrong(404, 'There is nothing here.');
    } catch (error) {
      const status = error instanceof Wrong ? error.status : error instanceof Refused ? 409 : error instanceof SyntaxError ? 400 : 500;
      if (status === 500) console.error(error);
      if (!res.headersSent) reply(status, { error: status === 500 ? 'Something went wrong. The window where Countersign runs says more.' : (error as Error).message }); else res.end();
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const key = /^\/cdp\/([\w-]+)$/.exec(req.url ?? '')?.[1], live = sessions.list().find(l => l.key === key && l.shared);
    // A page in a browser always says where it comes from. A program doesn't.
    if (!live || req.headers.origin || !mine.has(req.headers.host ?? '')) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    sockets.handleUpgrade(req, socket, head, client => void connect(client, live));
  });
  await new Promise<void>((ready, no) => server.once('error', no).listen(port, host, ready));
  const at = (server.address() as AddressInfo).port;
  address = (url ?? `http://127.0.0.1:${at}`).replace(/\/$/, '');
  for (const name of [`127.0.0.1:${at}`, `localhost:${at}`, new URL(address).host]) mine.add(name);
  const clock = setInterval(() => gate.expire(), 60_000).unref();
  return { server, address, setup: setup && `${address}/#setup-${setup}`, close: () => { clearInterval(clock); store.changes.off('change', tell); for (const c of sockets.clients) c.terminate(); server.closeAllConnections(); server.close(); } };
}

async function json(req: IncomingMessage): Promise<Body> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of req as AsyncIterable<Buffer>) { if ((length += part.length) > MAX) throw new Wrong(413, 'That is too much.'); parts.push(part); }
  const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Wrong(400, 'Send an object.');
  return value as Body;
}
