// What an agent can do. It can use the website, and ask how its requests are
// doing. It can't approve anything, or read or change a rule.
import type { Live, Sessions } from './sessions.ts';
import type { Agent, Send, Store } from './store.ts';

export type Doing = { do: 'open'; url: string } | { do: 'fill'; fields: { ref: string; value: string }[] } | { do: 'press'; ref: string } | { do: 'key'; key: string } | { do: 'look' } | { do: 'wait'; seconds?: number };
export type Report = { session: string; address: string; title: string; page: string; said: string[]; requests: { number: number; name: string; state: Send['state']; text: string }[]; error?: string };
export class Refused extends Error {}

export class AgentApi {
  private store: Store;
  private sessions: Sessions;
  private busy = new Map<string, Promise<unknown>>();
  constructor(store: Store, sessions: Sessions) { this.store = store; this.sessions = sessions; }

  private site(wanted: string | undefined) {
    const sites = this.store.sites();
    const site = wanted ? sites.find(s => s.name.toLowerCase() === wanted.toLowerCase() || s.origin === wanted || String(s.id) === wanted) : sites.length === 1 ? sites[0] : undefined;
    if (!site) throw new Refused(sites.length ? `Say which website: ${sites.map(s => `"${s.name}"`).join(', ')}.` : 'No website was added yet. A person does that on Countersign\'s page.');
    return site;
  }
  async start(agent: Agent, wanted: string | undefined, task: string, shared = false): Promise<Live> {
    return this.sessions.start({ site: this.site(wanted).id, agent, task: (task.trim() || 'No task was given').slice(0, 300), shared });
  }
  session(agent: Agent, id: string): Live {
    const live = this.sessions.get(id);
    if (!live || live.agent !== agent.id || live.person) throw new Refused('That session has ended. Start a new one.');
    return live;
  }
  /** One step at a time for each session. */
  act(agent: Agent, id: string, step: Doing): Promise<Report> {
    const live = this.session(agent, id);
    const next = (this.busy.get(id) ?? Promise.resolve()).then(() => this.actNow(live, step));
    this.busy.set(id, next.catch(() => {}));
    return next;
  }
  private async actNow(live: Live, step: Doing): Promise<Report> {
    const { browser } = live, site = this.store.site(live.site)!;
    let error: string | undefined;
    try {
      if (step.do === 'open') {
        const url = new URL(step.url, site.origin);
        if (!/^https?:$/.test(url.protocol)) throw new Error('Only web pages can be opened.');
        await browser.goTo(url.href);
      } else if (step.do === 'fill') for (const { ref, value } of step.fields) await browser.fill(ref, String(value));
      else if (step.do === 'press') await browser.press(step.ref);
      else if (step.do === 'key') await browser.key(step.key);
      else if (step.do === 'wait') await this.wait(live, Math.min(Math.max(step.seconds ?? 30, 1), 55));
    } catch (e) { error = (e as Error).message.split('\n')[0]!.replace(/^locator\.\w+: /, ''); }
    return { session: live.id, ...await browser.look(), requests: this.requests(live), ...error ? { error } : {} };
  }
  /** Until a person has answered everything that waits, or the time is up. */
  private wait(live: Live, seconds: number): Promise<void> {
    return new Promise(done => {
      const open = () => this.store.sends({ states: ['waiting', 'approved', 'sending'], site: live.site }).some(s => s.agent === live.agent && s.task === live.task);
      const stop = () => { clearTimeout(timer); this.store.changes.off('change', look); setTimeout(done, 300); };
      const look = () => { if (!open()) stop(); };
      const timer = setTimeout(stop, seconds * 1000);
      this.store.changes.on('change', look);
      look();
    });
  }
  requests(live: Live): Report['requests'] {
    return this.store.sends({ site: live.site, task: live.task, from: live.started, limit: 10 }).filter(s => s.agent === live.agent).map(s => ({ number: s.id, name: s.rule ?? `${s.method} ${new URL(s.url).pathname}`, state: s.state, text: {
      waiting: 'It waits for a person. Nothing was sent yet. Don\'t submit it again: wait.', approved: 'A person said yes. It is about to be sent.', sending: 'It is being sent.', done: `It was sent. ${s.note ?? ''}`.trim(),
      denied: 'A person said no. Nothing was sent. Don\'t try it again unless you are told to.', blocked: `It was stopped: ${s.problem ?? s.note}. Nothing was sent.`, rejected: `It didn't work. ${s.note ?? ''}`.trim(),
      unknown: 'It may have been done. A person has to check that. Don\'t submit it again.', expired: 'Nobody answered in time. Nothing was sent.',
    }[s.state] }));
  }
}
