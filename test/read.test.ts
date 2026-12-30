import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBody, readRequest } from '../src/read.ts';

const short = (fields: ReturnType<typeof readBody>) => fields && fields.map(f => [f.name, f.value, f.type]);
const form = (text: string | Buffer) => short(readBody('application/x-www-form-urlencoded', Buffer.from(text as string)));
const json = (text: string) => short(readBody('application/json; charset=utf-8', Buffer.from(text)));
const parts = (text: string) => short(readBody('multipart/form-data; boundary=x', Buffer.from(text.replaceAll('\n', '\r\n'))));

test('forms, JSON and forms with files are read in full', () => {
  assert.deepEqual(form('a=1+2&b=%E2%82%B9&a=3'), [['a', '1 2', 'text'], ['b', '₹', 'text'], ['a', '3', 'text']]);
  assert.deepEqual(json('{"amount":4820.5,"urgent":false,"lines":[{"to":"A Co","note":null}],"more":[]}'),
    [['amount', '4820.5', 'number'], ['urgent', 'false', 'yes/no'], ['lines.0.to', 'A Co', 'text'], ['lines.0.note', '', 'empty'], ['more', '[]', 'empty']]);
  assert.deepEqual(json('{ "a": "two  words",\n "b": 1 }'), [['a', 'two  words', 'text'], ['b', '1', 'number']], 'spaces between the parts are fine');
  assert.deepEqual(parts('--x\nContent-Disposition: form-data; name="amount"\n\n18400\n--x\nContent-Disposition: form-data; name="bill"; filename="a.txt"\nContent-Type: text/plain\n\nhello\n--x--\n'),
    [['amount', '18400', 'text'], ['bill', 'a.txt (5 bytes, 2cf24dba5fb0a30e)', 'file']]);
});
test('anything that could be read in two ways is not read at all', () => {
  assert.equal(json('{"amount":"1","amount":"999"}'), null, 'a name given twice');
  assert.equal(json('{"a":{"b":1,"b":2}}'), null, 'a name given twice, further in');
  assert.equal(json('{"a.b":1}'), null, 'a name that looks like a path');
  assert.equal(json('{"amount":12345678901234567890}'), null, 'a number too long to keep');
  assert.equal(json('{"am\\u006funt":"1"}'), null, 'a name in disguise');
  assert.equal(json('\ufeff{"a":1}'), null); assert.equal(json('{"a":1'), null); assert.equal(json(''), null);
  assert.equal(form('a=%ZZ'), null, 'a broken escape'); assert.equal(form(Buffer.from([0x61, 0x3d, 0xff])), null, 'not UTF-8');
  assert.equal(parts('--x\nContent-Disposition: form-data; name="a"\nContent-Disposition: form-data; name="b"\n\n1\n--x--'), null, 'two names for one part');
  assert.equal(parts('--x\nContent-Disposition: form-data; name="a"; name*=UTF-8\'\'b\n\n1\n--x--'), null, 'a name in two notations');
  assert.equal(parts('junk\n--x\nContent-Disposition: form-data; name="a"\n\n1\n--x--'), null, 'something before the first part');
  assert.equal(parts('--x\nContent-Disposition: form-data; name="a"\n\n1'), null, 'no end');
  assert.equal(readBody('application/octet-stream', Buffer.from('x')), null);
});
test('the address and telling headers count as fields', () => {
  const read = (path: string, headers = {}, body = '') => short(readRequest({ method: 'POST', url: new URL(path, 'http://a.example'), headers, body: Buffer.from(body) }));
  assert.deepEqual(read('/x?action=confirm&id=3', { 'next-action': 'abc' }), [['?action', 'confirm', 'text'], ['?id', '3', 'text'], ['@next-action', 'abc', 'text']]);
  assert.equal(read('/x', { 'content-encoding': 'gzip', 'content-type': 'application/json' }, 'x'), null, 'a packed body');
});
