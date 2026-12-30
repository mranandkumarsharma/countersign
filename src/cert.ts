// Certificates, so that the gate can read what the agent's browser sends to an
// https website. The key is made on this computer and never leaves it. Only the
// agent's browser is told to trust it: nothing is installed in the system.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';

// X.509 is written in DER: each part is a tag, a length and its content.
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts), n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts), octets = (b: Buffer) => der(0x04, b), bits = (b: Buffer) => der(0x03, Buffer.from([0]), b);
const oid = (dotted: string): Buffer => {
  const [a, b, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes = rest.flatMap(n => { const out = [n & 127]; for (n >>= 7; n; n >>= 7) out.unshift(n & 127 | 128); return out; });
  return der(0x06, Buffer.from([a * 40 + b, ...bytes]));
};
const time = (at: number) => der(0x17, Buffer.from(new Date(at).toISOString().replace(/^20|[-:T]|\.\d+/g, '')));
const YES = der(0x01, Buffer.from([255]));
const extension = (id: string, value: Buffer, critical = false) => seq(oid(id), ...critical ? [YES] : [], octets(value));
const ECDSA = seq(oid('1.2.840.10045.4.3.2'));
const name = (who: string) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(who)))));
const DAY = 86_400_000;

const spki = (key: KeyObject) => createPublicKey(key).export({ type: 'spki', format: 'der' });
const keyId = (key: KeyObject) => createHash('sha1').update(spki(key)).digest();

function certificate(host: string | null, key: KeyObject, issuer: KeyObject, days: number): string {
  const alt = host && (isIP(host) === 4 ? der(0x87, Buffer.from(host.split('.').map(Number))) : der(0x82, Buffer.from(host)));
  const about = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(15)])), ECDSA, name('Countersign (this computer only)'),
    seq(time(Date.now() - DAY), time(Date.now() + days * DAY)), name(host ? 'Countersign website' : 'Countersign (this computer only)'), spki(key),
    der(0xa3, seq(
      extension('2.5.29.19', host ? seq() : seq(YES), true), // may it sign others?
      extension('2.5.29.15', host ? der(0x03, Buffer.from([7, 0x80])) : der(0x03, Buffer.from([2, 0x04])), true),
      extension('2.5.29.14', octets(keyId(key))), extension('2.5.29.35', seq(der(0x80, keyId(issuer)))),
      ...alt ? [extension('2.5.29.17', seq(alt)), extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1')))] : [],
    )),
  );
  const whole = seq(about, ECDSA, bits(sign('sha256', about, issuer)));
  return `-----BEGIN CERTIFICATE-----\n${whole.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
}

export class Certificates {
  readonly file: string;
  /** What Chrome is told to trust: the hash of the one key that all of these certificates use. */
  readonly pin: string;
  private ca: KeyObject;
  private key: KeyObject;
  private made = new Map<string, SecureContext>();

  constructor(folder: string) {
    this.file = join(folder, 'ca.pem');
    const secret = join(folder, 'ca-key.pem');
    if (!existsSync(secret)) writeFileSync(secret, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    this.ca = createPrivateKey(readFileSync(secret));
    if (!existsSync(this.file)) writeFileSync(this.file, certificate(null, this.ca, this.ca, 3650));
    this.key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey; // new for each start
    this.pin = createHash('sha256').update(spki(this.key)).digest('base64');
  }
  for(host: string): SecureContext {
    let context = this.made.get(host);
    if (!context) this.made.set(host, context = createSecureContext(this.pem(host)));
    return context;
  }
  pem(host: string): { cert: string; key: string } { return { cert: certificate(host, this.key, this.ca, 300), key: String(this.key.export({ type: 'pkcs8', format: 'pem' })) }; }
}
