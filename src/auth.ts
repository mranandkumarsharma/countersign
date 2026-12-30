// Passwords and keys.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const stretch = promisify(scrypt) as (password: string, salt: Buffer, length: number, options: object) => Promise<Buffer>;
const COST = { N: 2 ** 16, r: 8, p: 1, maxmem: 2 ** 27 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('base64')}:${(await stretch(password.normalize('NFKC'), salt, 32, COST)).toString('base64')}`;
}
/** Takes as long for an address that doesn't exist, so that nobody can find out which ones do. */
export async function rightPassword(password: string, stored: string | undefined): Promise<boolean> {
  const [salt, hash] = (stored ?? `${'A'.repeat(22)}==:${'A'.repeat(43)}=`).split(':').map(s => Buffer.from(s, 'base64')) as [Buffer, Buffer];
  return timingSafeEqual(await stretch(password.normalize('NFKC'), salt, 32, COST), hash) && stored !== undefined;
}
export const newKey = (start: string): string => start + randomBytes(24).toString('base64url');
/** Keys are long and random, so one round is enough for them. */
export const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');
