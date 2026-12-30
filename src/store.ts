// Everything Countersign knows, in one SQLite file. Each request that could
// change something is a row in `sends`, and moves through these states:
//
//   waiting -> approved -> sending -> done | rejected | unknown
//           -> denied                 unknown -> done | rejected (a person says which)
//   approved -> blocked: a rule or list was changed in between
//   waiting, approved -> expired: too old, so it has to be asked again
//   blocked: a check failed, so nobody is asked
//
// "sending" is written before the request leaves. If the program dies after
// that, nobody knows whether the website got it, so it becomes "unknown" and
// is never sent again by itself.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Line, List, Site } from './rules.ts';

export type State = 'waiting' | 'approved' | 'denied' | 'blocked' | 'sending' | 'done' | 'rejected' | 'unknown' | 'expired';
export type Send = {
  id: number; site: number; agent: number | null; task: string; fingerprint: string;
  /** The same as the fingerprint, but without what looks like a form token. It finds repeats of a request that nobody has taught yet. */
  similar: string; once: string | null; rule: string | null;
  state: State; method: string; url: string; lines: Line[]; problem: string | null; warning: string | null; note: string | null; answer: string | null;
  needs: number; created: number; changed: number;
};
export type NewSend = Pick<Send, 'site' | 'agent' | 'task' | 'fingerprint' | 'similar' | 'once' | 'rule' | 'method' | 'url' | 'lines' | 'warning' | 'needs'>;
export type Entry = { id: number; at: number; send: number | null; what: string; who: string; note: string | null; hash: string };
export type Role = 'admin' | 'approver' | 'viewer';
export type Person = { id: number; name: string; email: string; role: Role; off: number };
export type Agent = { id: number; name: string; off: number; created: number; seen: number | null };

const SCHEMA = [`
  CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, role TEXT NOT NULL, off INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE logins (token TEXT PRIMARY KEY, person INTEGER NOT NULL REFERENCES people (id), until INTEGER NOT NULL);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, off INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, seen INTEGER);
  CREATE TABLE sites (id INTEGER PRIMARY KEY, origin TEXT NOT NULL UNIQUE, about TEXT NOT NULL);
  CREATE TABLE lists (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, columns TEXT NOT NULL, rows TEXT NOT NULL);
  CREATE TABLE sends (
    id INTEGER PRIMARY KEY, site INTEGER NOT NULL REFERENCES sites (id), agent INTEGER REFERENCES agents (id), task TEXT NOT NULL,
    fingerprint TEXT NOT NULL, similar TEXT NOT NULL, once TEXT, rule TEXT, state TEXT NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL, lines TEXT NOT NULL,
    problem TEXT, warning TEXT, note TEXT, answer TEXT, needs INTEGER NOT NULL, created INTEGER NOT NULL, changed INTEGER NOT NULL);
  CREATE INDEX sends_state ON sends (state, id);
  CREATE INDEX sends_same ON sends (site, similar);
  -- One piece of work can never have two requests that were, or may have been, sent.
  CREATE UNIQUE INDEX one_send ON sends (site, once) WHERE once IS NOT NULL AND state IN ('sending', 'unknown', 'done');
  -- The same request is asked about once at a time.
  CREATE UNIQUE INDEX one_ask ON sends (site, fingerprint) WHERE state IN ('waiting', 'approved', 'sending');
  CREATE TABLE votes (send INTEGER NOT NULL REFERENCES sends (id), person INTEGER NOT NULL REFERENCES people (id), at INTEGER NOT NULL, PRIMARY KEY (send, person));
  -- What happened, in order. Each line holds the hash of the one before it.
  CREATE TABLE history (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, send INTEGER, what TEXT NOT NULL, who TEXT NOT NULL, note TEXT, hash TEXT NOT NULL);
  CREATE INDEX history_send ON history (send);
  CREATE TRIGGER history_stays BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'history is not changed'); END;
  CREATE TRIGGER history_kept BEFORE DELETE ON history BEGIN SELECT RAISE(ABORT, 'history is not deleted'); END;
`];

export class Store {
  readonly file: string;
  /** Says 'change' after every write, so nobody has to keep asking the database. */
  readonly changes = new EventEmitter().setMaxListeners(0);
  readonly now: () => number;
  private db: DatabaseSync;
  private depth = 0;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;');
    const version = Number(this.one('PRAGMA user_version')!.user_version);
    if (version > SCHEMA.length) throw new Error('This data was written by a newer Countersign.');
    for (let v = version; v < SCHEMA.length; v++) this.together(() => this.db.exec(`${SCHEMA[v]}; PRAGMA user_version = ${v + 1}`));
    if (!this.setting('secret')) this.set('secret', randomBytes(32).toString('hex'));
  }
  close(): void { this.db.close(); }

  private one(sql: string, ...values: SQLInputValue[]): Record<string, unknown> | undefined { return this.db.prepare(sql).get(...values); }
  private all(sql: string, ...values: SQLInputValue[]): Record<string, unknown>[] { return this.db.prepare(sql).all(...values); }
  private run(sql: string, ...values: SQLInputValue[]): number { return Number(this.db.prepare(sql).run(...values).changes); }
  /** Everything inside is saved together, or not at all. */
  together<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    let result: T;
    try { result = work(); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; } finally { this.depth--; }
    this.changes.emit('change');
    return result;
  }

  // Settings
  setting(name: string): string | undefined { return this.one('SELECT value FROM settings WHERE name = ?', name)?.value as string | undefined; }
  set(name: string, value: string): void { this.together(() => this.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', name, value)); }
  /** With a key that only this file has, nobody can find out a short value, such as a code, by trying them all. */
  fingerprint(what: unknown): string { return createHmac('sha256', this.setting('secret')!).update(JSON.stringify(what)).digest('hex'); }

  // History
  record(what: string, who: string, note: string | null = null, send: number | null = null): void {
    this.together(() => {
      const last = (this.one('SELECT hash FROM history ORDER BY id DESC LIMIT 1')?.hash as string | undefined) ?? '';
      const at = this.now();
      this.run('INSERT INTO history (at, send, what, who, note, hash) VALUES (?, ?, ?, ?, ?, ?)', at, send, what, who, note, link(last, at, send, what, who, note));
    });
  }
  history(send?: number, limit = 500): Entry[] {
    return (send === undefined ? this.all('SELECT * FROM (SELECT * FROM history ORDER BY id DESC LIMIT ?) ORDER BY id DESC', limit) : this.all('SELECT * FROM history WHERE send = ? ORDER BY id', send)) as unknown as Entry[];
  }
  /** The first line that was changed afterwards, or null. `last` is the hash to compare with an older report. */
  verify(): { lines: number; broken: number | null; last: string } {
    let last = '', lines = 0;
    for (const e of this.all('SELECT * FROM history ORDER BY id') as unknown as Entry[]) {
      if (e.id !== ++lines || link(last, e.at, e.send, e.what, e.who, e.note) !== e.hash) return { lines, broken: e.id, last };
      last = e.hash;
    }
    return { lines, broken: null, last };
  }

  // Requests
  /** Records a request to be approved, or finds the one that is already open. */
  ask(send: NewSend): Send {
    const open = this.one(`SELECT * FROM sends WHERE site = ? AND fingerprint = ? AND state IN ('waiting', 'approved', 'sending')`, send.site, send.fingerprint);
    return open ? read(open) : this.insert(send, 'waiting', null);
  }
  block(send: NewSend, problem: string): Send {
    // An agent that tries the same thing again and again makes one row, not a hundred.
    const last = this.one('SELECT * FROM sends WHERE site = ? AND fingerprint = ? ORDER BY id DESC LIMIT 1', send.site, send.fingerprint);
    if (last && last.state === 'blocked' && last.problem === problem) { this.record('blocked', this.agentName(send.agent), 'The agent tried it again.', Number(last.id)); return read(last); }
    return this.insert(send, 'blocked', problem);
  }
  private insert(send: NewSend, state: State, problem: string | null): Send {
    return this.together(() => {
      const at = this.now();
      const row = read(this.one(`INSERT INTO sends (site, agent, task, fingerprint, similar, once, rule, state, method, url, lines, problem, warning, needs, created, changed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, send.site, send.agent, send.task, send.fingerprint, send.similar, send.once, send.rule, state, send.method, send.url,
        JSON.stringify(send.lines), problem, send.warning, send.needs, at, at)!);
      this.record(state, state === 'blocked' ? 'Countersign' : this.agentName(send.agent), problem, row.id);
      return row;
    });
  }
  /** A rule or list was changed while this waited, so it is described anew. The request itself stays the same. */
  adopt(id: number, now: NewSend): void {
    this.together(() => {
      const old = this.get(id);
      if (old?.state !== 'waiting' || old.fingerprint === now.fingerprint && old.rule === now.rule && old.needs === now.needs && JSON.stringify(old.lines) === JSON.stringify(now.lines)) return;
      this.run('UPDATE sends SET fingerprint = ?, similar = ?, once = ?, rule = ?, lines = ?, warning = ?, needs = ? WHERE id = ?', now.fingerprint, now.similar, now.once, now.rule, JSON.stringify(now.lines), now.warning, now.needs, id);
      this.record('checked again', 'Countersign', now.rule ? `With the rule "${now.rule}"` : 'Without a rule', id);
    });
  }
  /** Moves a request on, only if it is still in the state the caller thinks. */
  move(id: number, from: State, to: State, who: string, also: { note?: string; answer?: string } = {}): boolean {
    try {
      return this.together(() => {
        const done = this.run('UPDATE sends SET state = ?, note = coalesce(?, note), answer = coalesce(?, answer), changed = ? WHERE id = ? AND state = ?', to, also.note ?? null, also.answer ?? null, this.now(), id, from) === 1;
        if (done) this.record(to, who, also.note ?? null, id);
        return done;
      });
    } catch (error) {
      if (String(error).includes('UNIQUE')) return false; // one_send: this piece of work already went out
      throw error;
    }
  }
  /** Adds something that was found out about a request, without moving it. */
  tell(id: number, note: string): void { this.together(() => { this.run('UPDATE sends SET note = ? WHERE id = ?', note, id); this.record('looked', 'Countersign', note, id); }); }
  /** One person's yes. True once enough people have said it. */
  vote(id: number, person: Person): 'approved' | 'more' | 'again' | 'late' {
    return this.together(() => {
      const send = this.get(id);
      if (send?.state !== 'waiting') return 'late';
      if (this.run('INSERT INTO votes VALUES (?, ?, ?) ON CONFLICT DO NOTHING', id, person.id, this.now()) === 0) return 'again';
      if (this.votes(id).length < send.needs) { this.record('yes', person.name, `${this.votes(id).length} of ${send.needs}`, id); return 'more'; }
      return this.move(id, 'waiting', 'approved', person.name) ? 'approved' : 'late';
    });
  }
  votes(id: number): string[] { return this.all('SELECT p.name FROM votes v JOIN people p ON p.id = v.person WHERE v.send = ? ORDER BY v.at', id).map(r => String(r.name)); }
  /** Questions and approvals that are too old no longer count. */
  expire(askedMs: number, approvedMs: number): void {
    for (const [state, before, note] of [['waiting', this.now() - askedMs, 'Nobody answered in time.'], ['approved', this.now() - approvedMs, 'The approval was not used in time.']] as const)
      for (const row of this.all('SELECT id FROM sends WHERE state = ? AND changed < ?', state, before)) this.move(Number(row.id), state, 'expired', 'Countersign', { note });
  }
  /** After a restart: whatever was being sent has an unknown outcome. */
  recover(): number {
    const rows = this.all(`SELECT id FROM sends WHERE state = 'sending'`);
    for (const row of rows) this.move(Number(row.id), 'sending', 'unknown', 'Countersign', { note: 'Countersign stopped while this was being sent, so nobody knows whether the website got it.' });
    return rows.length;
  }
  get(id: number): Send | undefined { const row = this.one('SELECT * FROM sends WHERE id = ?', id); return row && read(row); }
  /** An earlier request that did, or may have done, the same thing. */
  before(site: number, similar: string, once: string | null): Send | undefined {
    const row = this.one(`SELECT * FROM sends WHERE site = ? AND state IN ('sending', 'unknown', 'done') AND (similar = ? OR (once IS NOT NULL AND once = ?)) ORDER BY id DESC LIMIT 1`, site, similar, once);
    return row && read(row);
  }
  sends(filter: { states?: State[]; site?: number; task?: string; from?: number; to?: number; limit?: number } = {}): Send[] {
    const where = ['1 = 1'], values: SQLInputValue[] = [];
    if (filter.states) { where.push(`state IN (${filter.states.map(() => '?')})`); values.push(...filter.states); }
    if (filter.site) { where.push('site = ?'); values.push(filter.site); }
    if (filter.task) { where.push('task = ?'); values.push(filter.task); }
    if (filter.from) { where.push('created >= ?'); values.push(filter.from); }
    if (filter.to) { where.push('created < ?'); values.push(filter.to); }
    return this.all(`SELECT * FROM sends WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...values, filter.limit ?? 200).map(read);
  }

  // Websites and lists
  sites(): Site[] { return this.all('SELECT * FROM sites ORDER BY id').map(r => ({ ...JSON.parse(String(r.about)), id: Number(r.id), origin: String(r.origin) })); }
  site(id: number): Site | undefined { return this.sites().find(s => s.id === id); }
  addSite(name: string, origin: string, who: string): Site {
    return this.together(() => {
      const about = { name, also: [], reading: 'open', pages: [], rules: [] };
      const id = Number(this.one('INSERT INTO sites (origin, about) VALUES (?, ?) RETURNING id', origin, JSON.stringify(about))!.id);
      this.record('website added', who, `${name}, ${origin}`);
      return this.site(id)!;
    });
  }
  saveSite({ id, origin: _, ...about }: Site, who: string, note: string): void {
    this.together(() => { this.run('UPDATE sites SET about = ? WHERE id = ?', JSON.stringify(about), id); this.record('website changed', who, note); });
  }
  lists(): List[] { return this.all('SELECT * FROM lists ORDER BY name').map(r => ({ id: Number(r.id), name: String(r.name), columns: JSON.parse(String(r.columns)), rows: JSON.parse(String(r.rows)) })); }
  saveList(name: string, columns: string[], rows: string[][], who: string): void {
    this.together(() => {
      this.run('INSERT INTO lists (name, columns, rows) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET columns = excluded.columns, rows = excluded.rows', name, JSON.stringify(columns), JSON.stringify(rows));
      this.record('list saved', who, `${name}, ${rows.length} rows, ${createHash('sha256').update(JSON.stringify([columns, rows])).digest('hex').slice(0, 16)}`);
    });
  }
  dropList(id: number, who: string): void { this.together(() => { const l = this.lists().find(x => x.id === id); if (l && this.run('DELETE FROM lists WHERE id = ?', id)) this.record('list removed', who, l.name); }); }

  // People and agents. Only hashes of passwords, sign-ins and keys are stored.
  people(): Person[] { return this.all('SELECT id, name, email, role, off FROM people ORDER BY id') as unknown as Person[]; }
  password(email: string): { id: number; password: string } | undefined { return this.one('SELECT id, password FROM people WHERE email = ? AND off = 0', email) as { id: number; password: string } | undefined; }
  addPerson(p: { name: string; email: string; role: Role; password: string }, who: string): void {
    this.together(() => { this.run('INSERT INTO people (name, email, role, password) VALUES (?, ?, ?, ?)', p.name, p.email, p.role, p.password); this.record('person added', who, `${p.name}, ${p.role}`); });
  }
  changePerson(id: number, change: { role?: Role; off?: boolean; password?: string }, who: string): string | null {
    return this.together(() => {
      const p = this.people().find(x => x.id === id);
      if (!p) return 'That person doesn\'t exist.';
      const role = change.role ?? p.role, off = Number(change.off ?? p.off);
      if ((role !== 'admin' || off) && !this.people().some(x => x.id !== id && x.role === 'admin' && !x.off)) return 'Somebody has to stay an administrator.';
      this.run('UPDATE people SET role = ?, off = ?, password = coalesce(?, password) WHERE id = ?', role, off, change.password ?? null, id);
      if (off || change.password) this.run('DELETE FROM logins WHERE person = ?', id);
      this.record('person changed', who, `${p.name}: ${off ? 'switched off' : role}${change.password ? ', new password' : ''}`);
      return null;
    });
  }
  signIn(token: string, person: number, until: number): void { this.together(() => { this.run('DELETE FROM logins WHERE until < ?', this.now()); this.run('INSERT INTO logins VALUES (?, ?, ?)', token, person, until); }); }
  signOut(token: string): void { this.together(() => this.run('DELETE FROM logins WHERE token = ?', token)); }
  signedIn(token: string): Person | undefined { return this.one('SELECT p.id, p.name, p.email, p.role, p.off FROM logins l JOIN people p ON p.id = l.person WHERE l.token = ? AND l.until > ? AND p.off = 0', token, this.now()) as Person | undefined; }

  agents(): Agent[] { return this.all('SELECT id, name, off, created, seen FROM agents ORDER BY id') as unknown as Agent[]; }
  addAgent(name: string, key: string, who: string): number {
    return this.together(() => { const id = Number(this.one('INSERT INTO agents (name, key, created) VALUES (?, ?, ?) RETURNING id', name, key, this.now())!.id); this.record('agent added', who, name); return id; });
  }
  stopAgent(id: number, off: boolean, who: string): void { this.together(() => { this.run('UPDATE agents SET off = ? WHERE id = ?', Number(off), id); this.record(off ? 'agent switched off' : 'agent switched on', who, this.agentName(id)); }); }
  agentByKey(key: string): Agent | undefined { return this.one('SELECT id, name, off, created, seen FROM agents WHERE key = ? AND off = 0', key) as Agent | undefined; }
  seen(id: number): void { this.run('UPDATE agents SET seen = ? WHERE id = ?', this.now(), id); }
  agentName(id: number | null): string { return (this.one('SELECT name FROM agents WHERE id = ?', id)?.name as string | undefined) ?? 'Agent'; }
}

const link = (last: string, ...parts: (string | number | null)[]): string => createHash('sha256').update(JSON.stringify([last, ...parts])).digest('hex');
const read = (row: Record<string, unknown>): Send => ({ ...row, lines: JSON.parse(String(row.lines)) }) as unknown as Send;
