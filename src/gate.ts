// Decides about every request that could change something. It doesn't look at
// buttons or trust what an agent says it did. It looks at what is about to
// leave, and holds that until enough people have approved exactly this.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readRequest, type Asked, type Field } from './read.ts';
import { answerKind, check, fieldRule, guess, means, outcome, pathOf, peopleNeeded, ruleFor, settle, type Line, type OnPage, type Rule, type Site } from './rules.ts';
import type { NewSend, Person, Send, Store } from './store.ts';

/** The points where a crash would hurt. The tests kill the program at each of them. */
export type CrashPoint = 'approved' | 'marked' | 'sent' | 'recorded';
export type Reply = { status: number; headers: string[]; body: Buffer };
export type Session = {
  id: string; site: number; agent: number | null; name: string; task: string;
  /** While a person signs in for the agent, nothing is held. */
  person: boolean;
  /** What the agent's page shows, if Countersign started the browser. */
  page?: () => Promise<OnPage[]>;
};
/** The request got no further than this computer, so it surely wasn't sent. */
export class NotSent extends Error {}
export type Forward = (asked: Asked) => Promise<Reply>;
export type Ticket = { key: string; send: Send | null; settled: Promise<Settled> };
export type Settled = { reply: Reply } | { stopped: string };
type Held = { asked: Asked; ticket: Ticket; finish: (settled: Settled) => void };

const HOUR = 3_600_000;
const header = (headers: string[], name: string) => { const i = headers.findIndex((h, n) => n % 2 === 0 && h.toLowerCase() === name); return i < 0 ? undefined : headers[i + 1]; };

export class Gate {
  readonly store: Store;
  /** Says 'held', with the request, when a person is needed, and 'asked' for every request, also for a stopped one. */
  readonly events = new EventEmitter();
  private forward: Forward;
  private at: ((point: CrashPoint) => void) | undefined;
  /** What is waiting right now, with its bytes. This is never written to disk, because it holds cookies. */
  private held = new Map<number, Held>();

  constructor(store: Store, forward: Forward, at?: (point: CrashPoint) => void) { this.store = store; this.forward = forward; this.at = at; }

  /** Whether a yes sends it now. If not, the yes counts when the agent asks for the same again. */
  isHeld(id: number): boolean { return this.held.has(id); }

  private look(site: Site, session: Session, asked: Asked, page: OnPage[]): { rule: Rule | undefined; fields: Field[] | null; lines: Line[]; send: NewSend; blocked: string | null } {
    const { store } = this;
    const path = pathOf(site, asked.url), all = readRequest(asked), fields = all && settle(all, site.repeats);
    const rule = fields ? ruleFor(site, asked.method, path, fields) : undefined;
    const lines = check(rule, fields ?? [], page, rule?.list && store.lists().find(l => l.id === rule.list!.id));
    const print = (keep: (f: Field) => boolean) => store.fingerprint([asked.method, path, all ? all.filter(keep).map(f => [f.name, f.type, f.value]) : asked.body.toString('base64')]);
    const fingerprint = print(f => fieldRule(rule, f.name)?.is !== 'ignore');
    const once = rule?.once?.length ? JSON.stringify([rule.id, ...rule.once.map(name => fields!.filter(f => means(name, f.name)).map(f => f.value.trim().toLowerCase()).join(' '))]) : null;
    const send: NewSend = {
      site: site.id, agent: session.agent, task: session.task, fingerprint, similar: rule ? fingerprint : print(f => guess(f, fields ?? []) !== 'ignore'), once,
      rule: rule?.name ?? null, method: asked.method, url: asked.url.origin + asked.url.pathname, lines, warning: null, needs: peopleNeeded(rule, fields ?? []),
    };
    const problems = lines.filter(l => l.problem).map(l => `${l.label}: ${l.problem}`);
    const before = store.before(site.id, send.similar, once);
    let blocked = !fields ? 'It can\'t be read with certainty, so nobody could approve it' : rule?.then === 'stop' ? `The rule "${rule.name}" doesn't allow it` : problems.length ? problems.join('; ') : null;
    if (!blocked && before && before.state !== 'sending') {
      if (before.state === 'unknown') blocked = `The same thing may already have been sent, as number ${before.id}. A person has to say whether it was`;
      else if (once && before.once === once) blocked = `This was already sent, as number ${before.id}. It is sent only once`;
      else send.warning = `The same request already went out, as number ${before.id}. Sending it again may do it twice.`;
    }
    return { rule, fields, lines, send, blocked };
  }

  async change(session: Session, asked: Asked): Promise<Ticket> {
    const { store } = this;
    const site = store.site(session.site)!;
    this.expire();
    const page = await Promise.race([session.page?.().catch(() => []) ?? [], new Promise<OnPage[]>(r => setTimeout(r, 1500, []).unref())]);
    const { rule, send, blocked } = this.look(site, session, asked, page);
    const stop = (row: Send): Ticket => ({ key: '', send: row, settled: Promise.resolve({ stopped: `${row.problem}. Nothing was sent.` }) });

    if (rule?.then === 'read' && !blocked) return { key: '', send: null, settled: this.pass(asked) };
    if (blocked) { const row = store.block(send, blocked); this.events.emit('asked', row, session); return stop(row); }

    const row = store.ask(send);
    this.events.emit('asked', row, session);
    const open = this.held.get(row.id);
    if (open) return open.ticket; // the same request, pressed twice
    if (row.state === 'sending') return { key: '', send: row, settled: Promise.resolve({ stopped: 'The same request is being sent right now.' }) };
    let finish!: Held['finish'];
    const ticket: Ticket = { key: randomBytes(16).toString('hex'), send: row, settled: new Promise(resolve => { finish = resolve; }) };
    this.held.set(row.id, { asked, ticket, finish });
    if (row.state === 'approved') void this.go(row.id); // approved before a restart, for this same request
    else if (rule?.then === 'allow' && !send.warning && send.needs === 1 && store.move(row.id, 'waiting', 'approved', `the rule "${rule.name}"`)) void this.go(row.id);
    else this.events.emit('held', row, site, session);
    ticket.send = store.get(row.id)!;
    return ticket;
  }

  private async pass(asked: Asked): Promise<Settled> {
    try { return { reply: await this.forward(asked) }; } catch (error) { return { stopped: `The website can't be reached: ${(error as Error).message}` }; }
  }

  /** A person's answer. The fingerprint says which request they were looking at. Returns what is wrong, or null. */
  answer(id: number, fingerprint: string, yes: boolean, person: Person): string | null {
    const { store } = this;
    this.expire();
    const row = store.get(id);
    if (!row || row.fingerprint !== fingerprint) return 'That is not the request you were shown.';
    if (row.state !== 'waiting') return 'It was already answered.';
    if (!yes) {
      if (!store.move(id, 'waiting', 'denied', person.name)) return 'It was already answered.';
      this.done(id, { stopped: 'A person said no. Nothing was sent.' });
      return null;
    }
    if (!row.rule && !this.held.has(id)) return 'The agent\'s page is gone, so there is nothing to send. It has to ask again.';
    const said = store.vote(id, person);
    if (said === 'late') return 'It was already answered.';
    if (said === 'again') return 'You already said yes. Somebody else has to as well.';
    if (said === 'approved' && this.held.has(id)) void this.go(id);
    return null;
  }

  /** After a rule or a list was changed: checks everything that waits again. */
  refresh(): void {
    const { store } = this;
    for (const [id, held] of [...this.held]) {
      const row = store.get(id)!, site = store.site(row.site)!;
      if (row.state !== 'waiting') continue;
      const page = row.lines.filter(l => l.page !== null).map(l => ({ name: l.name, label: '', value: l.page!, visible: true }));
      const { rule, send, blocked } = this.look(site, { id: '', site: site.id, agent: row.agent, name: '', task: row.task, person: false }, held.asked, page);
      try { store.adopt(id, send); } catch (error) { if (/UNIQUE/.test(String(error))) continue; throw error; } // two requests that only now turn out to be the same
      if (blocked) { if (store.move(id, 'waiting', 'blocked', 'Countersign', { note: `${blocked}. Nothing was sent.` })) this.done(id, { stopped: `${blocked}. Nothing was sent.` }); }
      else if ((rule?.then === 'read' || rule?.then === 'allow' && !send.warning && send.needs === 1) && store.move(id, 'waiting', 'approved', `the rule "${rule.name}"`)) void this.go(id);
    }
  }

  /** Sends an approved request, once. */
  private async go(id: number): Promise<void> {
    const { store } = this, held = this.held.get(id)!, row = store.get(id)!, site = store.site(row.site)!;
    this.at?.('approved');
    // The rules or the list may have been changed since the question was asked.
    const now = this.look(site, { id: '', site: site.id, agent: row.agent, name: '', task: row.task, person: false }, held.asked, []);
    // What is held are the bytes that were shown, so only the checks can have a new answer.
    const other = now.blocked ?? (now.send.needs > row.needs && store.votes(id).length < now.send.needs ? 'The rule asks for more people now' : null);
    if (other) { store.move(id, 'approved', 'blocked', 'Countersign', { note: `${other}. Nothing was sent.` }); return this.done(id, { stopped: `${other}. Nothing was sent.` }); }
    if (!store.move(id, 'approved', 'sending', 'Countersign')) return this.done(id, { stopped: 'This was already sent, or it was withdrawn. Nothing was sent now.' });

    // From here on, a crash leaves "sending" behind, which is read as "unknown".
    this.at?.('marked');
    let reply: Reply;
    try { reply = await this.forward(held.asked); } catch (error) {
      const sure = error instanceof NotSent;
      const note = sure ? `The website can't be reached: ${(error as Error).message}. Nothing was sent.` : 'The connection broke before the website answered, so nobody knows whether it was done.';
      store.move(id, 'sending', sure ? 'rejected' : 'unknown', 'Countersign', { note });
      return this.done(id, { stopped: note });
    }
    this.at?.('sent');
    const answer = { status: reply.status, location: header(reply.headers, 'location'), type: header(reply.headers, 'content-type'), body: reply.body };
    const { state, note } = outcome(answer, site.origin, now.rule);
    store.move(id, 'sending', state, 'the website', { note, answer: answerKind(answer, site.origin) });
    this.at?.('recorded');
    this.done(id, { reply });
  }

  private done(id: number, settled: Settled): void {
    const held = this.held.get(id);
    this.held.delete(id);
    if (held) { held.ticket.send = this.store.get(id)!; held.finish(settled); }
  }

  /** A person looked at the website, and says whether it was done. */
  resolve(id: number, done: boolean, person: Person): string | null {
    const note = done ? 'It was done. A person looked at the website.' : 'It was not done. A person looked at the website, so it may be asked again.';
    return this.store.move(id, 'unknown', done ? 'done' : 'rejected', person.name, { note }) ? null : 'It was already answered.';
  }

  expire(): void {
    const hours = (name: string, usual: number) => Number(this.store.setting(name) ?? usual) * HOUR;
    this.store.expire(hours('ask hours', 24), hours('approval hours', 1));
    for (const id of this.held.keys()) if (this.store.get(id)?.state === 'expired') this.done(id, { stopped: 'Nobody answered in time. Nothing was sent.' });
  }
}
