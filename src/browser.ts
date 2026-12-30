// The agent's own Chrome. Its only way to the network is the proxy, so whoever
// controls it, the gate sees every request. It keeps its sign-ins, and it has
// nothing to do with the Chrome that a person uses.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { OnPage } from './rules.ts';

export type BrowserOptions = { profile: string; port: number; pin: string; visible?: boolean; /** Let other programs control it. */ shared?: boolean };
export type Seen = { address: string; title: string; page: string; said: string[] };

/** Everything on the page that a person could read: the inputs with their labels, and the lines of text. */
function readPage(): OnPage[] {
  const visible = (e: Element) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && (r => r.width > 1 && r.height > 1)(e.getBoundingClientRect());
  const inputs = [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')].slice(0, 500).map(i => ({
    name: i.name, label: (i.labels?.[0]?.innerText || i.getAttribute('aria-label') || i.getAttribute('placeholder') || '').trim().replace(/\s*[*:]$/, '').slice(0, 80),
    value: i.type === 'password' ? '' : i instanceof HTMLSelectElement ? i.selectedOptions[0]?.text.trim() ?? '' : i instanceof HTMLInputElement && (i.type === 'checkbox' || i.type === 'radio') ? (i.checked ? 'yes' : 'no') : i.value, visible: i.type !== 'hidden' && visible(i),
  }));
  const text = (document.body?.innerText ?? '').split(/[\n\t]+/).map(t => t.trim()).filter(t => t && t.length < 120).slice(0, 1500).map(value => ({ name: '', label: '', value, visible: true }));
  return [...inputs, ...text];
}

/** Chrome doesn't answer questions about a page that is being left, so the page itself says what it shows when something is pressed. */
function tellWhenPressed(read: () => OnPage[]): void {
  const tell = () => { (globalThis as unknown as { __countersign?: (text: string) => void }).__countersign?.(JSON.stringify(read())); };
  for (const event of ['click', 'submit', 'change']) addEventListener(event, tell, true);
  addEventListener('keydown', e => { if (e.key === 'Enter') tell(); }, true);
}

export class AgentBrowser {
  private options: BrowserOptions;
  private pressed = { at: 0, fields: [] as OnPage[] };
  private context: Promise<BrowserContext> | undefined;
  private said: string[] = [];
  private last = '';
  constructor(options: BrowserOptions) { this.options = options; }

  /** Chrome can quit by itself. Then the next step starts it again. */
  private open(): Promise<BrowserContext> {
    return this.context ??= this.launch().then(context => context.once('close', () => { this.context = undefined; }), error => { this.context = undefined; throw error; });
  }
  private async launch(): Promise<BrowserContext> {
    const { profile, port, pin, visible, shared } = this.options;
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    // A killed program leaves its Chrome behind. Close that one, and no other.
    spawnSync('pkill', ['-KILL', '-f', '--', `--user-data-dir=${profile}`]);
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chrome', headless: !visible, viewport: visible ? null : { width: 1280, height: 900 }, serviceWorkers: 'block',
      args: [`--proxy-server=http://127.0.0.1:${port}`, '--proxy-bypass-list=<-loopback>', `--ignore-certificate-errors-spki-list=${pin}`,
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', ...shared ? ['--remote-debugging-port=0'] : []],
    });
    // Many websites keep a sign-in in a cookie that Chrome forgets when it closes. The agent should stay signed in.
    try { await context.addCookies(JSON.parse(readFileSync(this.jar, 'utf8'))); } catch { /* none yet */ }
    const clock = setInterval(() => void this.remember(context), 2000).unref();
    context.once('close', () => clearInterval(clock));
    // The question that counts is the one the gate asks, so a "Are you sure?" on the page is answered.
    const listen = (page: Page) => void page.on('dialog', d => { this.said.push(`The page asked: "${d.message()}"`); void d.accept().catch(() => {}); });
    await context.exposeBinding('__countersign', (_, text: string) => { try { this.pressed = { at: Date.now(), fields: JSON.parse(text) }; } catch { /* a page that plays with it */ } });
    await context.addInitScript(`(${tellWhenPressed})(${readPage})`);
    context.pages().forEach(listen);
    context.on('page', listen);
    return context;
  }
  private get jar(): string { return join(this.options.profile, 'countersign-cookies.json'); }
  private kept = '';
  private async remember(context: BrowserContext): Promise<void> {
    const text = JSON.stringify((await context.cookies().catch(() => [])).filter(c => c.expires === -1));
    if (text !== this.kept && (text !== '[]' || this.kept)) { this.kept = text; writeFileSync(this.jar, text, { mode: 0o600 }); }
  }
  private async page(): Promise<Page> {
    const again = !this.context && this.last !== '', context = await this.open(), page = context.pages().at(-1) ?? await context.newPage();
    if (again) {
      this.said.push('The browser had to be started again. What was typed before is gone.');
      await page.goto(this.last, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    }
    return page;
  }
  /** Where other programs can connect. */
  async address(): Promise<string> {
    await this.open();
    for (let i = 0; ; i++) {
      try { const [port, path] = readFileSync(join(this.options.profile, 'DevToolsActivePort'), 'utf8').split('\n'); if (port && path) return `ws://127.0.0.1:${port}${path}`; } catch { /* not yet */ }
      if (i > 100) throw new Error('Chrome did not open a port.');
      await sleep(50);
    }
  }

  async goTo(url: string): Promise<void> {
    this.last = '';
    const page = await this.page();
    this.last = url;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((error: Error) => { if (!/ERR_ABORTED|interrupted by another/.test(error.message)) throw error; });
  }
  async fill(ref: string, value: string): Promise<void> {
    const field = (await this.page()).locator(`aria-ref=${ref}`);
    const kind = await field.evaluate(e => e instanceof HTMLSelectElement ? 'select' : e instanceof HTMLInputElement && ['checkbox', 'radio'].includes(e.type) ? 'check' : 'text', undefined, { timeout: 5000 });
    if (kind === 'select') await field.selectOption({ label: value }, { timeout: 5000 });
    else if (kind === 'check') await field.setChecked(/^(yes|true|on|1)$/i.test(value), { timeout: 5000 });
    else await field.fill(value, { timeout: 5000 });
  }
  /** The page just before something was pressed: what the agent had filled in. */
  form: Buffer | null = null;
  async press(ref: string): Promise<void> { this.form = await this.picture(); await (await this.page()).locator(`aria-ref=${ref}`).click({ timeout: 8000, noWaitAfter: true }); }
  async key(name: string): Promise<void> { if (name === 'Enter') this.form = await this.picture(); await (await this.page()).keyboard.press(name); }

  /** The page as text, with a name for each thing that can be used. */
  async look(): Promise<Seen> {
    const page = await this.page();
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
    // Until the page has stopped changing for a moment, but not for long.
    let text = '';
    for (let i = 0; i < 12; i++) {
      const now = await page.ariaSnapshot({ mode: 'ai', timeout: 5000 }).catch(() => '');
      if (now && now === text) break;
      text = now;
      await sleep(150);
    }
    const address = page.url().replace(/[?&]__countersign=[0-9a-f]*/, '');
    if (/^https?:/.test(address)) this.last = address;
    return { address, title: await page.title().catch(() => ''), page: text.length > 30_000 ? `${text.slice(0, 30_000)}\n(The page goes on.)` : text, said: this.said.splice(0) };
  }
  async fields(): Promise<OnPage[]> {
    if (!this.context) return [];
    if (Date.now() - this.pressed.at < 3000) return this.pressed.fields;
    const all = await Promise.all((await this.context).pages().flatMap(p => p.frames()).map(f => f.evaluate(readPage).catch(() => [])));
    return all.flat();
  }
  /** Opens a page beside the agent's own, and gives its text. */
  async textOf(url: string): Promise<string> {
    const page = await (await this.open()).newPage();
    try { await page.goto(url, { waitUntil: 'load', timeout: 20_000 }); await sleep(500); return `${await page.evaluate(() => document.body.innerText)}`; } finally { await page.close().catch(() => {}); }
  }
  async picture(): Promise<Buffer | null> {
    if (!this.context) return null;
    return (await this.page()).screenshot({ type: 'jpeg', quality: 70, timeout: 3000 }).catch(() => null);
  }
  get running(): boolean { return this.context !== undefined; }
  async close(): Promise<void> {
    const context = await this.context?.catch(() => undefined);
    if (context) { await this.remember(context); await context.close().catch(() => {}); }
  }
}
