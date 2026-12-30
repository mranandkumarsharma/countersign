// What a website may be asked to do. People write these rules, by showing
// Countersign a request once. An agent can't read or change them.
import type { Field } from './read.ts';

export type FieldRule = {
  label?: string;
  /** show: a person sees it. same: it must always be `value`. ignore: it changes every time, such as a form token.
   *  secret: it is never shown or stored. */
  is: 'show' | 'same' | 'ignore' | 'secret';
  value?: string;
  /** The column of the rule's list that this must match. */
  column?: string;
  /** How to compare it: "4,820.50" and "4820.5" are the same number. */
  as?: 'text' | 'number' | 'digits';
  /** The largest number that is allowed. */
  max?: number;
};
export type Rule = {
  id: string; name: string;
  /** `*` stands for one part of the path. For another address than the website's own, it starts with that. `when` tells apart requests that go to the same address. */
  match: { method: string; path: string; when?: { [field: string]: string } };
  /** ask: a person approves each one. allow: sent if every check passes. read: it changes nothing. stop: never. */
  then: 'ask' | 'allow' | 'read' | 'stop';
  /** In a name, `*` stands for anything: `lines.*.note`. */
  fields: { [name: string]: FieldRule };
  /** A field that the rule doesn't know. */
  others: 'stop' | 'show';
  /** These fields together name one piece of work, such as an invoice number. It is sent once, ever. */
  once?: string[];
  /** The list to compare with, and the field that says which row. */
  list?: { id: number; field: string; column: string };
  /** How many people have to approve, and how many above an amount. */
  people?: number;
  above?: { field: string; amount: number; people: number };
  /** A page that shows finished work, such as `/payments`. After a break, Countersign looks for the `once` fields there. */
  look?: string;
  /** Answers that mean "it worked", besides the usual ones. */
  worked?: string[];
};
export type Site = {
  id: number; name: string; origin: string;
  /** Other addresses that the pages need, such as one for pictures. */
  also: string[];
  /** open: every page may be read. listed: only the pages in `pages`; anything else is asked about. */
  reading: 'open' | 'listed';
  pages: string[];
  rules: Rule[];
};
export type List = { id: number; name: string; columns: string[]; rows: string[][] };
/** One field as a person sees it. */
export type Line = {
  name: string; label: string; value: string; type: Field['type'];
  /** What the agent's page shows for it, or null if the page doesn't show it. */
  page: string | null;
  /** What the list or the rule says it should be. */
  expected: string | null;
  kind: 'shown' | 'ignored' | 'secret';
  problem: string | null;
};
export type OnPage = { name: string; label: string; value: string; visible: boolean };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const like = (pattern: string, value: string): boolean => new RegExp(`^${pattern.split('*').map(escape).join('[^/]*')}$`).test(value);

/** The address as rules write it: only the path, if it's on the website itself. */
export const pathOf = (site: Site, url: URL): string => (url.origin === site.origin ? '' : url.origin) + url.pathname;
export function ruleFor(site: Site, method: string, path: string, fields: Field[]): Rule | undefined {
  const fits = site.rules.filter(r => r.match.method === method && like(r.match.path, path)
    && Object.entries(r.match.when ?? {}).every(([name, value]) => { const all = fields.filter(f => f.name === name); return all.length === 1 && all[0]!.value === value; }));
  // The most exact rule counts, and between equals the strictest.
  const strict = { stop: 0, ask: 1, allow: 2, read: 3 };
  const exact = (r: Rule) => Object.keys(r.match.when ?? {}).length * 100 - r.match.path.split('*').length;
  return fits.sort((a, b) => exact(b) - exact(a) || strict[a.then] - strict[b.then])[0];
}

/** Links that often change something although they look like pages. */
const CHANGING = /(^|[^a-z])(delete|remove|destroy|void|cancel|approve|confirm|validate|reopen|disable|enable|activate|deactivate|unsubscribe|revoke|purge|execute|sign-?out|log-?out)($|[^a-z])/i;
export function fieldRule(rule: Rule | undefined, name: string): FieldRule | undefined {
  if (!rule) return undefined;
  if (Object.hasOwn(rule.fields, name)) return rule.fields[name];
  const fits = Object.keys(rule.fields).filter(p => p.includes('*') && new RegExp(`^${p.split('*').map(escape).join('.*')}$`, 's').test(name));
  return rule.fields[fits.sort((a, b) => b.length - a.length)[0] ?? ''];
}
export function mayRead(site: Site, url: URL): boolean {
  if (site.pages.some(p => like(p, url.pathname + url.search) || like(p, url.pathname) && !CHANGING.test(decodeSafely(url.search)))) return true;
  return site.reading === 'open' && !CHANGING.test(decodeSafely(url.pathname + url.search));
}
const decodeSafely = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** "₹4,820.50" is 4820.5. Null if it isn't clearly one number, such as "1,5" or "1.234.567". */
export function toNumber(value: string): number | null {
  const plain = value.trim().replace(/^(?:₹|\$|€|£|Rs\.?|INR|USD|EUR|GBP)\s*/i, '');
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3})(?:\.\d+)?$/.test(plain)) return null;
  const n = Number(plain.replaceAll(',', ''));
  return Number.isSafeInteger(Math.trunc(n * 100)) ? n : null;
}
export const digits = (value: string): string => value.replace(/\D/g, '');
export function same(a: string, b: string, as: FieldRule['as'] = 'text'): boolean {
  if (as === 'number') { const x = toNumber(a), y = toNumber(b); return x !== null && x === y; }
  if (as === 'digits') return digits(a) !== '' && digits(a) === digits(b) && !/[a-z]/i.test(a);
  return a === b;
}

const SECRET = /pass(word|wd|code|phrase)?$|pwd|secret|api_?key|\botp\b|one.?time|\bcvv\b|\bcvc\b|card.?number|\bpin\b/i;
const TOKEN = /csrf|xsrf|authenticity|nonce|viewstate|eventvalidation|requestverification|(^|[_.?-])token$|form_?(build_)?id$|captcha|(^|[_.])(ts|timestamp)$/i;
export const isSecret = (name: string): boolean => SECRET.test(name);
/** A guess for a request that nobody has taught yet. A person sees it and can change it. */
export function guess(field: Field): FieldRule['is'] {
  if (isSecret(field.name)) return 'secret';
  if (TOKEN.test(field.name) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(field.value) || /^(?=.*\d)(?=.*[a-f])[0-9a-f]{32,}$/i.test(field.value)) return 'ignore';
  return 'show';
}

const words = (name: string) => name.replace(/^[?@]/, '').split('.').at(-1)!.replace(/[\[\]_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim() || name;
const nice = (name: string) => { const w = words(name); return w.charAt(0).toUpperCase() + w.slice(1); };

/** Compares every field with the rule, the list and the page. `problems` stop the request before anybody is asked. */
export function check(rule: Rule | undefined, fields: Field[], page: OnPage[], list?: List): Line[] {
  const row = rule?.list && list ? findRow(rule.list, list, fields) : undefined;
  const lines = fields.map((field): Line => {
    const own = fieldRule(rule, field.name);
    const is = own?.is ?? (isSecret(field.name) ? 'secret' : rule ? 'show' : guess(field) === 'ignore' ? 'ignore' : 'show');
    const input = page.find(p => p.name === field.name && p.visible) ?? page.find(p => p.visible && p.label !== '' && p.label === own?.label);
    const line: Line = { name: field.name, label: own?.label ?? input?.label ?? page.find(p => p.name === field.name && p.label)?.label ?? nice(field.name), value: field.value, type: field.type,
      page: input?.value ?? page.find(p => p.visible && p.value !== '' && p.value === field.value)?.value ?? null, expected: null, kind: is === 'secret' ? 'secret' : is === 'ignore' ? 'ignored' : 'shown', problem: null };
    // The page shows another writing of this value, such as 4820.50 while 482050 is sent.
    if (line.page === null && digits(field.value).length > 2) line.page = page.find(p => p.visible && digits(p.value) === digits(field.value))?.value ?? null;
    const problem = (text: string) => { line.problem ??= text; };
    if (is === 'secret') { line.value = '••••••'; line.page = null; return line; }
    if (!rule) return line;
    if (fields.filter(f => f.name === field.name).length > 1 && own) problem('sent twice');
    if (!own) { if (rule.others === 'stop') problem('a field that the rule doesn\'t know'); return line; }
    if (is === 'ignore') return line;
    if (is === 'same') { line.expected = own.value ?? ''; if (!same(field.value, line.expected, own.as)) problem('it should always be the same'); }
    if (own.max !== undefined) { const n = toNumber(field.value); if (n === null) problem('it is not a clear number'); else if (n > own.max) { line.expected ??= `at most ${own.max}`; problem(`more than ${own.max}`); } }
    if (field.name === rule.list?.field && typeof row !== 'object') problem(!list ? 'the list is gone' : row === 'many' ? `more than once on the list "${list.name}"` : `not on the list "${list.name}"`);
    if (own.column && typeof row === 'object') {
      line.expected = row[list!.columns.indexOf(own.column)] ?? null;
      if (line.expected === null || !same(field.value, line.expected, own.as)) problem(`it doesn't match the list "${list!.name}"`);
    }
    return line;
  });
  for (const [name, own] of Object.entries(rule?.fields ?? {}))
    if (own.is !== 'ignore' && !name.includes('*') && !fields.some(f => f.name === name) && (own.column || own.is === 'same' || rule!.once?.includes(name) || rule!.above?.field === name || own.max !== undefined))
      lines.push({ name, label: own.label ?? nice(name), value: '', type: 'empty', page: null, expected: own.value ?? null, kind: 'shown', problem: 'missing' });
  return lines;
}
function findRow(how: NonNullable<Rule['list']>, list: List, fields: Field[]): string[] | 'none' | 'many' {
  const at = list.columns.indexOf(how.column), key = fields.find(f => f.name === how.field)?.value.trim();
  const rows = at < 0 || !key ? [] : list.rows.filter(r => r[at]?.trim() === key);
  return rows.length === 0 ? 'none' : rows.length > 1 ? 'many' : rows[0]!;
}

/** How many people have to say yes. If the amount can't be read, the larger number counts. */
export function peopleNeeded(rule: Rule | undefined, fields: Field[]): number {
  const usual = Math.max(1, rule?.people ?? 1);
  if (!rule?.above) return usual;
  const n = toNumber(fields.find(f => f.name === rule.above!.field)?.value ?? '');
  return n === null || Math.abs(n) > rule.above.amount ? Math.max(usual, rule.above.people) : usual;
}

export type Answer = { status: number; location?: string; type?: string; body?: Buffer };
export type Outcome = { state: 'done' | 'rejected' | 'unknown'; note: string };
/** Which answer it was, without what differs each time, so that a person can say "this means it worked". */
export function answerKind({ status, location }: Answer, origin: string): string {
  if (!location) return String(status);
  const to = URL.canParse(location, origin) ? new URL(location, origin) : null;
  return `${status} ${to ? (to.origin === origin ? '' : to.origin) + to.pathname.replace(/\d+/g, '*') : location}`;
}
/** Only a clear yes or a clear no counts. Everything else is for a person to decide. */
export function outcome(answer: Answer, origin: string, rule?: Rule): Outcome {
  const { status, location, type = '', body } = answer, kind = answerKind(answer, origin);
  const said = `The website answered ${status}${location ? `, and went on to ${URL.canParse(location, origin) ? new URL(location, origin).pathname : location}` : ''}.`;
  if (rule?.worked?.includes(kind)) return { state: 'done', note: said };
  if (status >= 500 || status === 408 || status === 425) return { state: 'unknown', note: `${said} That doesn't say whether it was done.` };
  if (status >= 400) return { state: 'rejected', note: said };
  if (status === 201 || status === 202 || status === 204) return { state: 'done', note: said };
  if (status >= 300) return /log-?in|sign-?in/i.test(location ?? '') ? { state: 'rejected', note: `${said} The agent isn't signed in.` } : rule?.worked?.length ? { state: 'unknown', note: `${said} It usually answers something else.` } : { state: 'done', note: said };
  if (/json/.test(type) && body) {
    try {
      const value = JSON.parse(body.toString('utf8')) as { [key: string]: unknown } | null;
      const errors = value && typeof value === 'object' ? value.error ?? value.errors : undefined;
      if (errors && !(Array.isArray(errors) && errors.length === 0)) return { state: 'rejected', note: `The website answered with an error: ${brief(errors)}` };
      if (value && typeof value === 'object' && (value.success === false || value.ok === false)) return { state: 'rejected', note: 'The website answered that it didn\'t work.' };
      return { state: 'done', note: said };
    } catch { /* not JSON after all */ }
  }
  return { state: 'unknown', note: `${said} A page alone doesn't say whether it was done.` };
}
function brief(errors: unknown): string {
  const e = Array.isArray(errors) ? errors[0] : errors;
  const text = typeof e === 'string' ? e : (e as { data?: { message?: string } })?.data?.message ?? (e as { message?: string })?.message ?? JSON.stringify(e);
  return String(text).slice(0, 300);
}

const TELLS_APART = /^[?@]?(?:.*\.)?(action|method|model|op|operation|operationName|cmd|command|do|task|next-action|x-http-method-override)$/i;
/** A first rule from a request that a person has just seen. They can change all of it. */
export function suggest(site: Site, send: { method: string; url: string; lines: Line[] }, id: string): Rule {
  const plain = send.lines.filter(l => l.kind === 'shown');
  const when = Object.fromEntries(plain.filter(l => TELLS_APART.test(l.name) && l.value.length < 60).map(l => [l.name, l.value]));
  const url = new URL(send.url), last = url.pathname.split('/').filter(p => p && !/\d/.test(p)).at(-1) ?? 'request';
  const hidden = (l: Line) => l.page === null && l.type !== 'file';
  return {
    id, name: nice(String(Object.values(when)[0] ?? last)), then: 'ask', others: 'stop',
    match: { method: send.method, path: pathOf(site, url).replace(/\/\d+(?=\/|$)/g, '/*'), ...Object.keys(when).length ? { when } : {} },
    fields: Object.fromEntries(send.lines.map((l): [string, FieldRule] => [l.name,
      l.kind === 'secret' ? { is: 'secret', label: l.label } : l.kind === 'ignored' ? { is: 'ignore' }
        : l.name in when || hidden(l) && l.value.length < 40 && !/\d{3}/.test(l.value) ? { is: 'same', label: l.label, value: l.value } : { is: 'show', label: l.label }])),
  };
}

/** Says what is wrong with a rule that a person or a file gives us, or null. */
export function ruleProblem(rule: Rule, lists: List[]): string | null {
  if (typeof rule !== 'object' || !rule || typeof rule.id !== 'string' || typeof rule.fields !== 'object' || !rule.fields || !rule.match) return 'That is not a rule.';
  if (!rule.name?.trim()) return 'The rule needs a name.';
  if (!/^[A-Z]{3,10}$/.test(rule.match?.method ?? '') || !/^(\/|https?:\/\/[^/]+\/)/.test(rule.match.path ?? '')) return 'The rule needs a method and a path.';
  if (!['ask', 'allow', 'read', 'stop'].includes(rule.then) || !['stop', 'show'].includes(rule.others)) return 'That is not something a rule can do.';
  for (const [name, f] of Object.entries(rule.fields)) {
    if (!['show', 'same', 'ignore', 'secret'].includes(f.is)) return `"${name}" has an unknown setting.`;
    if (isSecret(name) && f.is !== 'secret' && f.is !== 'ignore') return `"${name}" looks like a secret, so it can't be shown.`;
    if (f.max !== undefined && !Number.isFinite(f.max)) return `The largest amount for "${name}" is not a number.`;
    if (f.column && !rule.list) return `"${name}" is compared with a list, but the rule has none.`;
  }
  const checked = [...rule.once ?? [], ...rule.above ? [rule.above.field] : [], ...rule.list ? [rule.list.field] : []];
  for (const name of checked) if (!rule.fields[name] || ['ignore', 'secret'].includes(rule.fields[name].is)) return `"${name}" is used by a check, so it has to be shown.`;
  if (rule.list) {
    const list = lists.find(l => l.id === rule.list!.id);
    if (!list) return 'That list doesn\'t exist.';
    for (const c of [rule.list.column, ...Object.values(rule.fields).flatMap(f => f.column ?? [])]) if (!list.columns.includes(c)) return `The list "${list.name}" has no column "${c}".`;
  }
  if ([rule.people, rule.above?.people].some(n => n !== undefined && !(Number.isInteger(n) && n >= 1 && n <= 5))) return 'Between 1 and 5 people can be asked.';
  if (rule.look && !/^\/(?!\/)/.test(rule.look)) return 'The page to look at has to start with "/".';
  if (rule.above && !Number.isFinite(rule.above.amount)) return 'The amount is not a number.';
  return null;
}
