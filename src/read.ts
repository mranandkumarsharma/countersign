// Reads what a request is about to send, as a flat list of fields. Null means
// that it can't be read with certainty. A person couldn't check it either, so
// it is stopped.
import { createHash } from 'node:crypto';

/** `value` is what is really sent. `type` keeps "1", 1 and null apart. */
export type Field = { name: string; value: string; type: 'text' | 'number' | 'yes/no' | 'empty' | 'file' };
export type Asked = { method: string; url: URL; headers: { [name: string]: string | string[] | undefined }; body: Buffer };

/** Headers that some websites use to say what a request does. They are shown and checked like fields. */
export const TELLING = ['x-http-method-override', 'x-http-method', 'x-method-override', 'x-original-url', 'x-rewrite-url', 'x-original-method', 'next-action', 'soapaction', 'x-action'];
const text = (name: string, value: string): Field => ({ name, value, type: 'text' });

export function readRequest({ url, headers, body }: Asked): Field[] | null {
  const query = readForm(url.search.slice(1));
  if (!query) return null;
  const fields = query.map(f => ({ ...f, name: `?${f.name}` }));
  for (const name of TELLING) if (headers[name] !== undefined) fields.push(text(`@${name}`, String(headers[name])));
  if (body.length === 0) return fields;
  // A packed body would have to be unpacked, and two programs may unpack it differently.
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return null;
  const rest = readBody(String(headers['content-type'] ?? ''), body);
  return rest && [...fields, ...rest];
}

export function readBody(contentType: string, body: Buffer): Field[] | null {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (type === 'multipart/form-data') return readParts(contentType, body);
  const words = decode(body);
  if (words === null) return null;
  if (type === 'application/x-www-form-urlencoded') return readForm(words);
  if (type === 'application/json' || /^application\/[\w.-]+\+json$/.test(type)) return readJson(words);
  // Many scripts send JSON and forget to say so.
  if (type === 'text/plain' || type === '') return words.startsWith('{') || words.startsWith('[') ? readJson(words) : [text('(text)', words)];
  return null;
}

function decode(body: Buffer): string | null {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body); } catch { return null; }
}

function readForm(words: string): Field[] | null {
  // Broken escapes are read in different ways by different websites.
  try { decodeURIComponent(words.replaceAll('+', ' ')); } catch { return null; }
  return [...new URLSearchParams(words)].map(([name, value]) => text(name, value));
}

/**
 * Objects and lists become paths, such as `lines.0.amount`. Written out again,
 * the JSON must be the same text. That catches a name given twice, where we
 * could show one value and the website use the other, and numbers too long to
 * keep exactly.
 */
function readJson(words: string): Field[] | null {
  let value: unknown;
  try { value = JSON.parse(words); } catch { return null; }
  // Spaces between the parts don't change the meaning, so both common ways of writing are fine.
  if (JSON.stringify(value) !== words && JSON.stringify(value) !== withoutSpaces(words)) return null;
  const fields: Field[] = [];
  const walk = (name: string, v: unknown): boolean => {
    if (fields.length > 5000) return false;
    if (v === null) return fields.push({ name, value: '', type: 'empty' }) > 0;
    if (typeof v === 'object') {
      const inside = Object.entries(v);
      if (inside.length === 0) return fields.push({ name, value: Array.isArray(v) ? '[]' : '{}', type: 'empty' }) > 0;
      // A dot inside a name could look like a path that isn't there.
      return inside.every(([key, item]) => !key.includes('.') && walk(name ? `${name}.${key}` : key, item));
    }
    return fields.push({ name, value: String(v), type: typeof v === 'string' ? 'text' : typeof v === 'number' ? 'number' : 'yes/no' }) > 0;
  };
  return walk('', value) ? fields.map(f => ({ ...f, name: f.name || '(value)' })) : null;
}
/** Removes the spaces that are outside of texts. */
const withoutSpaces = (words: string): string => words.replace(/("(?:[^"\\]|\\.)*")|[ \t\r\n]+/g, (_, quoted?: string) => quoted ?? '');

/** A form with files. A file is shown by its name, size and hash. */
function readParts(contentType: string, body: Buffer): Field[] | null {
  const mark = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))\s*$/i.exec(contentType);
  if (!mark) return null;
  const line = Buffer.from(`--${mark[1] ?? mark[2]}`), next = Buffer.from(`\r\n--${mark[1] ?? mark[2]}`);
  if (!body.subarray(0, line.length).equals(line)) return null;
  const fields: Field[] = [];
  for (let at = line.length; ;) {
    const rest = body.subarray(at);
    if (rest.equals(Buffer.from('--')) || rest.equals(Buffer.from('--\r\n'))) return fields;
    if (rest[0] !== 13 || rest[1] !== 10) return null;
    const headEnd = body.indexOf('\r\n\r\n', at), end = body.indexOf(next, headEnd + 2);
    if (headEnd < 0 || end < 0) return null;
    const head = decode(body.subarray(at + 2, headEnd))?.split('\r\n');
    const about = head?.filter(h => /^content-disposition:/i.test(h));
    // Anything unusual here could be read in two ways: names in other notations, or given twice.
    const named = about?.length === 1 ? /^content-disposition: form-data; name="([^"\r\n]*)"(?:; filename="([^"\r\n]*)")?$/i.exec(about[0]!) : null;
    if (!head || !named || head.some(h => !/^content-(disposition|type):/i.test(h))) return null;
    const content = body.subarray(headEnd + 4, end);
    const name = unescapeName(named[1]!);
    if (named[2] !== undefined) {
      if (named[2] || content.length) fields.push({ name, type: 'file', value: `${unescapeName(named[2])} (${content.length} bytes, ${createHash('sha256').update(content).digest('hex').slice(0, 16)})` });
      else fields.push({ name, type: 'empty', value: '' });
    } else {
      const value = decode(content);
      if (value === null) return null;
      fields.push(text(name, value));
    }
    at = end + next.length;
  }
}
const unescapeName = (name: string): string => name.replaceAll('%22', '"').replaceAll('%0D', '\r').replaceAll('%0A', '\n');
