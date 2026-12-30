// One session is one agent at work on one website: a browser, and its way out.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import { AgentBrowser } from './browser.ts';
import type { Certificates } from './cert.ts';
import type { Gate, Session } from './gate.ts';
import { Proxy } from './proxy.ts';
import { means, type Rule } from './rules.ts';
import type { Agent, Send } from './store.ts';

export type Live = Session & { proxy: Proxy; browser: AgentBrowser; started: number; shared: boolean; /** What a program has to know to control this browser. */ key: string };
export type Start = { site: number; agent: Agent | null; task: string; person?: boolean; visible?: boolean; shared?: boolean };

export class Sessions {
  private live = new Map<string, Live>();
  private gate: Gate;
  private certificates: Certificates;
  private folder: string;
  private holdMs: number | undefined;
  /** What the page looked like when each request was made. Only in memory, because a page can show anything. */
  readonly pictures = new Map<number, Buffer>();
  constructor(gate: Gate, certificates: Certificates, folder: string, holdMs?: number) {
    this.gate = gate; this.certificates = certificates; this.folder = folder; this.holdMs = holdMs;
    gate.events.on('asked', (send: Send, session: Session) => {
      const form = this.live.get(session.id)?.browser.form;
      if (!form || this.pictures.has(send.id)) return;
      this.pictures.set(send.id, form);
      if (this.pictures.size > 100) this.pictures.delete(this.pictures.keys().next().value!);
    });
  }

  list(): Live[] { return [...this.live.values()]; }
  get(id: string): Live | undefined { return this.live.get(id); }
  /** Each agent has one browser for each website. A new session takes over from the old one. */
  async start({ site, agent, task, person = false, visible = false, shared = false }: Start): Promise<Live> {
    for (const old of this.list()) if (old.site === site && old.agent === (agent?.id ?? null)) await this.stop(old.id);
    const session: Session = { id: randomBytes(9).toString('base64url'), site, agent: agent?.id ?? null, name: agent?.name ?? 'Countersign', task, person };
    const proxy = new Proxy(this.gate, this.certificates, session, this.holdMs);
    const port = await proxy.listen();
    const browser = new AgentBrowser({ profile: join(this.folder, 'browsers', `site-${site}-agent-${agent?.id ?? 0}`), port, pin: this.certificates.pin, visible, shared });
    session.page = () => browser.fields();
    const live: Live = Object.assign(session, { proxy, browser, started: Date.now(), shared, key: randomBytes(24).toString('base64url') });
    this.live.set(live.id, live);
    this.gate.store.changes.emit('change');
    return live;
  }
  async stop(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    await live.browser.close();
    live.proxy.close();
    this.gate.store.changes.emit('change');
  }
  async close(): Promise<void> { await Promise.all(this.list().map(l => this.stop(l.id))); }

  /** After a break: opens the page that lists finished work, and looks for this piece of it. A person decides what it means. */
  async lookUp(send: Send): Promise<string> {
    const { store } = this.gate, site = store.site(send.site), rule = site?.rules.find(r => r.name === send.rule);
    if (!site || !rule?.look || !rule.once?.length) return 'There is no rule that says where to look.';
    const working = this.list().find(l => l.site === send.site && l.agent === send.agent);
    const live = working ?? await this.start({ site: send.site, agent: store.agents().find(a => a.id === send.agent) ?? null, task: `Looking for number ${send.id}` });
    try {
      const text = await live.browser.textOf(site.origin + rule.look), wanted = this.wanted(send, rule);
      const there = wanted.every(w => text.toLowerCase().includes(w.toLowerCase()));
      const note = `${rule.look} ${there ? 'shows' : 'doesn\'t show'} ${wanted.map(w => `"${w}"`).join(' and ')}.`;
      store.tell(send.id, note);
      return note;
    } catch (error) { const note = `${rule.look} could not be opened: ${(error as Error).message.split('\n')[0]}`; store.tell(send.id, note); return note; }
    finally { if (!working) await this.stop(live.id); }
  }
  private wanted(send: Send, rule: Rule): string[] { return rule.once!.map(name => send.lines.find(l => means(name, l.name))?.value ?? '').filter(Boolean); }
}

/** Passes messages between a program and the agent's browser. The few that would open another way out are refused. */
export async function connect(client: WebSocket, live: Live): Promise<void> {
  const early: string[] = [];
  let chrome: WebSocket | undefined;
  client.on('message', (data: RawData, binary: boolean) => {
    if (binary) return client.close(1003);
    const text = String(data);
    let message: { id?: number; sessionId?: string; method?: string; params?: { [key: string]: unknown } };
    try { message = JSON.parse(text); } catch { return client.close(1007); }
    const { method, params = {} } = message, url = params.url;
    const refused = method === 'Target.sendMessageToTarget' || method === 'Target.createBrowserContext' && (params.proxyServer !== undefined || params.proxyBypassList !== undefined)
      || (method === 'Page.navigate' || method === 'Target.createTarget') && typeof url === 'string' && url !== '' && !/^(https?:|about:blank|data:|blob:)/i.test(url.trim());
    if (refused) return client.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, error: { code: -32000, message: 'Countersign doesn\'t allow this.' } }));
    if (chrome?.readyState === WebSocket.OPEN) chrome.send(JSON.stringify(message)); else early.push(JSON.stringify(message));
  });
  client.on('close', () => chrome?.close()).on('error', () => client.close());
  try {
    chrome = new WebSocket(await live.browser.address(), { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    chrome.on('open', () => { for (const m of early.splice(0)) chrome!.send(m); });
    chrome.on('message', (data, binary) => client.send(data, { binary }));
    chrome.on('close', () => client.close()).on('error', () => client.close());
  } catch { client.close(1011); }
}
