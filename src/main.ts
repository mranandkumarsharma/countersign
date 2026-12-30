// Puts the parts together.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Certificates } from './cert.ts';
import { Gate, type CrashPoint } from './gate.ts';
import { forward } from './proxy.ts';
import { startServer } from './server.ts';
import { Sessions } from './sessions.ts';
import { Store } from './store.ts';

export const HOME = join(homedir(), '.countersign');
/** From `src` when it runs as TypeScript, and from `dist/src` when it was built. */
const WEB = join(import.meta.dirname, ...import.meta.dirname.endsWith(join('dist', 'src')) ? ['..', '..'] : ['..'], 'web');

export type Running = { store: Store; gate: Gate; sessions: Sessions; address: string; setup: string | null; stop(): Promise<void> };
export async function start(options: { data?: string; port?: number; host?: string; url?: string; at?: (point: CrashPoint) => void } = {}): Promise<Running> {
  const data = options.data ?? HOME;
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const store = new Store(join(data, 'countersign.db'));
  const unsure = store.recover();
  const gate = new Gate(store, forward, options.at);
  const sessions = new Sessions(gate, new Certificates(data), data);
  const { address, setup, close } = await startServer({ gate, sessions, port: options.port ?? 7310, web: WEB, ...options.host ? { host: options.host } : {}, ...options.url ? { url: options.url } : {} });
  // What was being sent when the program stopped: look on the website, if a rule says where.
  if (unsure) void (async () => { for (const send of store.sends({ states: ['unknown'] })) if (store.site(send.site)?.rules.some(r => r.name === send.rule && r.look)) await sessions.lookUp(send); })().catch(() => {});
  return { store, gate, sessions, address, setup, stop: async () => { await sessions.close(); close(); store.close(); } };
}
