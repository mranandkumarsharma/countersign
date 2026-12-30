// The page. The program sends the whole state whenever something changes, and
// this draws it again. Forms live in dialogs, so that a change doesn't disturb
// what somebody is typing.
const $ = s => document.querySelector(s), app = $('#app');
/** h('p.red', { onclick }, 'text', child…) */
function h(what, props = {}, ...children) {
  const [tag, ...classes] = what.split('.'), e = document.createElement(tag || 'div');
  if (classes.length) e.className = classes.join(' ');
  for (const [k, v] of Object.entries(props)) if (v !== undefined && v !== null && v !== false) k in e && k !== 'list' && k !== 'form' ? e[k] = v : e.setAttribute(k, v === true ? '' : v);
  e.append(...children.flat(9).filter(c => c !== null && c !== undefined && c !== false));
  return e;
}
const button = (text, onclick, look = '', more = {}) => h(`button.btn${look}`, { type: 'button', onclick, ...more }, text);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clock = at => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const day = at => { const d = new Date(at), today = new Date(state.now); return d.toDateString() === today.toDateString() ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };

let state = null, live = null, histories = {}, stamped = null, record = null, filter = { state: '', site: '', text: '' };
const can = role => ({ viewer: 0, approver: 1, admin: 2 })[state.me.role] >= ({ viewer: 0, approver: 1, admin: 2 })[role];
const site = id => state.sites.find(s => s.id === id);

function toast(text, bad = false) { const t = $('#toast'); t.textContent = text; t.className = bad ? 'bad' : ''; clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.textContent = ''; }, bad ? 8000 : 3500); }
async function post(path, body = {}) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const answer = r ? await r.json().catch(() => ({})) : { error: 'Countersign isn\'t running.' };
  if (!r?.ok) throw new Error(answer.error ?? 'It didn\'t work.');
  return answer;
}
/** Does something, and says what went wrong. */
const run = (work, done) => async () => { try { await work(); if (done) toast(done); } catch (e) { toast(e.message, true); } };
const copy = (text, what = 'Copied.') => button('Copy', run(() => navigator.clipboard.writeText(text), what), '.small');

// The fine lines that are printed on cheques.
function lace() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '-100 -100 200 200'); svg.setAttribute('aria-hidden', 'true');
  for (let k = 0; k < 14; k++) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${Array.from({ length: 361 }, (_, n) => { const a = n * Math.PI / 180, r = 68 + 26 * Math.sin(12 * a + k * Math.PI / 7); return `${(r * Math.cos(a)).toFixed(1)} ${(r * Math.sin(a)).toFixed(1)}`; }).join('L')}Z`);
    svg.append(path);
  }
  return svg;
}

/* ---------- Requests ---------- */
const nameOf = s => s.rule ?? `${s.method} ${new URL(s.url).pathname}`;
/** Title, sentence, stamp, colour, and the few words in the queue. */
function verdict(s) {
  const more = s.needs - s.votes.length;
  return {
    waiting: [s.rule ? `${s.rule}?` : 'A new kind of request', s.votes.length ? `${s.votes.join(' and ')} said yes. ${plural(more, 'more person has', 'more people have')} to.` : s.needs > 1 ? `Nothing was sent yet. ${s.needs} people have to say yes.` : 'Nothing was sent yet.', 'Held', 'amber', s.votes.length ? `${s.votes.length} of ${s.needs}` : 'Needs you'],
    approved: ['Approved', s.held ? 'It is being sent.' : 'It goes out when the agent asks for the same thing again.', 'Approved', 'blue', 'Approved'],
    sending: ['Sending', 'The website hasn\'t answered yet.', 'Sending', 'amber', 'Sending'],
    done: [nameOf(s), s.note ?? 'It was sent once, exactly as it was approved.', 'Sent', 'blue', 'Sent'],
    denied: [nameOf(s), 'Somebody said no. Nothing was sent.', 'Not sent', '', 'Not sent'],
    blocked: [nameOf(s), `${s.problem ?? s.note ?? 'A check failed'}`.replace(/\.?$/, '.') + (/Nothing was sent/.test(s.note ?? '') ? '' : ' Nothing was sent, and nobody was asked.'), 'Stopped', 'red', 'Stopped'],
    rejected: [nameOf(s), s.note ?? 'The website refused it.', 'Refused', 'red', 'Refused'],
    expired: [nameOf(s), s.note ?? 'It was too old.', 'Too old', '', 'Too old'],
    unknown: ['Did it go through?', 'It may have been done. It won\'t be sent again until somebody says.', 'Not sure', 'amber', 'Not sure'],
  }[s.state];
}
const needsYou = s => s.state === 'waiting' || s.state === 'unknown';
const main = s => s.lines.find(l => /amount|total|price|sum/i.test(l.label) && l.kind === 'shown') ?? null;

function item(s, chosen) {
  const [, , , colour, words] = verdict(s), amount = main(s);
  return h('button.item', { type: 'button', 'aria-current': String(s.id === chosen), 'data-key': `item-${s.id}`, onclick: () => { location.hash = `request-${s.id}`; } },
    h('b', {}, nameOf(s)), h('span.mono', {}, amount?.value ?? ''), h('small', {}, `${s.task || s.by}, ${day(s.created)}`), h(`span.tag.${colour || 'none'}`, {}, words));
}
function field(l, s) {
  const right = l.kind === 'secret' ? 'hidden' : l.problem ? '✕ stopped' : l.expected !== null && l.expected !== '' ? '✓ matches' : '';
  const more = [];
  if (l.problem) more.push(`${l.problem.charAt(0).toUpperCase()}${l.problem.slice(1)}.`);
  if (l.problem && l.expected) more.push(`It should be ${l.expected}.`);
  if (l.page !== null && l.page !== l.value && l.kind === 'shown') more.push(`The page showed ${l.page}.`);
  else if (l.page === null && l.kind === 'shown' && l.value && s.sawPage) more.push('The page didn\'t show this one.');
  if (l.unused?.length) more.push(`It was also sent as ${l.unused.map(v => `"${v}"`).join(' and ')}, which this website doesn't use.`);
  return h(`div.field${l.problem ? '.bad' : ''}`, {}, h('span', {}, l.label), h('b', {}, l.type === 'empty' ? (l.problem === 'missing' ? 'missing' : 'empty') : l.value), h('i', {}, right), more.length ? h('small', {}, more.join(' ')) : null);
}
function slip(s) {
  s.sawPage = s.lines.some(l => l.page !== null);
  const [title, text, stamp, colour] = verdict(s), mark = `${s.id} ${stamp}`, w = site(s.site), shown = s.lines.filter(l => l.kind !== 'ignored');
  const stampElement = h(`span.stamp${colour ? `.${colour}` : ''}${stamped && stamped !== mark && stamped.startsWith(`${s.id} `) ? '.new' : ''}`, {}, stamp);
  stamped = mark;
  const say = yes => run(() => post('/api/answer', { id: s.id, fingerprint: s.fingerprint, yes }));
  const already = s.votes.includes(state.me.name), gone = s.state === 'waiting' && !s.held && !s.rule;
  const parts = [lace(), h('div.top', {}, h('div', {}, h('small', {}, `Number ${s.id}, from ${s.by}${w ? ` to ${w.name}` : ''}`), h('h2', {}, title), h('p', {}, text)), stampElement)];
  if (s.warning && s.state === 'waiting') parts.push(h('div.notice.bad', {}, h('b', {}, s.warning)));
  if (s.state === 'waiting' && !s.rule) parts.push(h('div.notice', {}, 'No rule checks this yet, so look at every line. ', can('admin') ? h('div', {}, button('Make a rule from it', () => void teach(s), '.small')) : null));
  if (s.state === 'waiting' && s.rule && !s.held) parts.push(h('div.notice', {}, 'The agent\'s page is gone. A yes counts for an hour, and it goes out when the agent asks for the same thing again.'));
  if (gone) parts.push(h('div.notice', {}, 'The agent\'s page is gone, so this can\'t be sent any more. The agent has to ask again.'));
  // A request with many lines shows the ones that matter, and the rest on demand.
  const first = shown.length > 14 ? shown.filter(l => l.problem || l.expected || l.page !== null || l.kind === 'secret').slice(0, 24) : shown, rest = shown.filter(l => !first.includes(l));
  parts.push(h('div.fields', {}, first.map(l => field(l, s))));
  if (rest.length) parts.push(h('details', { open: s.state === 'waiting' && !s.rule && rest.length < 30 }, h('summary', {}, plural(rest.length, 'more line', 'more lines')), h('div.fields', {}, rest.map(l => field(l, s)))));
  if (s.state === 'waiting' && can('approver')) parts.push(h('div.answer', {},
    gone ? null : button(already ? 'You said yes' : s.warning ? 'Send it a second time' : s.needs - s.votes.length > 1 ? 'Yes, send it' : 'Send it', say(true), '.go.big', { disabled: already, 'data-key': 'yes' }), button(gone ? 'Clear it' : 'Don\'t send', say(false), '.big', { 'data-key': 'no' })));
  if (s.state === 'unknown' && can('approver')) {
    const rule = w?.rules.find(r => r.name === s.rule), resolve = (done, always) => run(() => post('/api/resolve', { id: s.id, done, always }));
    parts.push(h('div.notice', {}, h('p', {}, s.note ?? ''), h('p', {}, 'Look on the website before you answer.')), h('div.answer', {}, button('It was done', resolve(true), '.go'), button('It wasn\'t done', resolve(false)),
      rule?.look ? button(`Look at ${rule.look}`, run(async () => { toast('Looking…'); toast((await post('/api/look', { id: s.id })).note); })) : null,
      rule && s.answer && can('admin') ? h('button.link', { type: 'button', onclick: resolve(true, true) }, `It was done, and "${s.answer}" always means that`) : null));
  }
  parts.push(h('details', {}, h('summary', {}, 'Details'), h('dl', {}, h('dt', {}, 'Task'), h('dd', {}, s.task), h('dt', {}, 'Request'), h('dd.mono', {}, `${s.method} ${s.url}`), h('dt', {}, 'Rule'), h('dd', {}, s.rule ?? 'none'),
    s.answer ? [h('dt', {}, 'Answer'), h('dd.mono', {}, s.answer)] : [], h('dt', {}, 'Not compared'), h('dd', {}, s.lines.filter(l => l.kind === 'ignored').map(l => l.name).join(', ') || 'nothing'), h('dt', {}, 'Fingerprint'), h('dd.mono', { title: 'A yes counts for the request with this fingerprint, and for no other.' }, s.fingerprint))));
  return h('section.slip', { 'aria-live': 'polite' }, parts);
}
const story = { waiting: 'The request was held', yes: 'Said yes', approved: 'Approved it', denied: 'Said no', blocked: 'Stopped it', sending: 'Wrote it down, then sent it', done: 'Answered', rejected: 'Refused it', unknown: 'Nobody knows whether it was done', expired: 'It got too old', looked: 'Looked on the website' };
function side(s) {
  const l = state.sessions.find(x => x.site === s.site && x.agent === s.agent), key = `${s.id}-${s.changed}-${s.state}-${s.votes.length}-${s.note}`;
  if (histories.key !== key) { histories = { key, lines: histories.id === s.id ? histories.lines : [], id: s.id }; void fetch(`/api/request/${s.id}`).then(r => r.json()).then(r => { if (histories.key === key) { histories.lines = r.history ?? []; draw(); } }); }
  const now = l && !l.person && !s.picture ? l : null;
  return h('aside', {}, s.picture ? h('section', {}, h('h3', {}, 'The page when it was submitted'), h('div.screen', {}, h('p', {}, `${s.by}: ${s.task}`), h('img', { src: `/api/request/${s.id}/picture`, alt: 'The page as the agent saw it when it pressed the button' }))) : null,
    now ? h('section', {}, h('h3', {}, 'The agent\'s screen, now'), screen(now)) : null,
    h('section', {}, h('h3', {}, 'What happened'), h('ol.steps', {}, histories.lines.map(e => h('li', {}, h('time', {}, clock(e.at)), h('span', {}, h('b', {}, e.who), ` ${(story[e.what] ?? e.what).replace(/^./, c => c.toLowerCase())}`.replace('the request was held', 'pressed the button, and the request was held').replace('nobody knows', 'doesn\'t know').replace('it got', 'says it got'), e.note && !['approved'].includes(e.what) ? h('small', {}, h('br'), e.note) : null))))));
}
const pictures = new Map();
function screen(l) {
  const img = h('img', { alt: `What ${l.name} sees`, hidden: !pictures.get(l.id), 'data-session': l.id }), blank = h('div.blank', { hidden: !!pictures.get(l.id) });
  if (pictures.get(l.id)) img.src = pictures.get(l.id);
  return h('div.screen', {}, h('p', {}, `${l.name}: ${l.task}`), img, blank);
}
// Pictures are only taken while somebody looks at them.
setInterval(async () => {
  if (document.hidden) return;
  for (const img of document.querySelectorAll('img[data-session]')) {
    const id = img.dataset.session, r = await fetch(`/api/picture/${id}`).catch(() => null);
    if (!r?.ok) continue;
    const old = pictures.get(id);
    pictures.set(id, URL.createObjectURL(await r.blob()));
    for (const i of document.querySelectorAll(`img[data-session="${id}"]`)) { i.src = pictures.get(id); i.hidden = false; i.nextElementSibling.hidden = true; }
    if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
  }
}, 1200);

function requests(chosen) {
  const mine = state.sends.filter(needsYou).sort((a, b) => a.id - b.id), going = state.sends.filter(s => ['approved', 'sending'].includes(s.state)), rest = state.sends.filter(s => !mine.includes(s) && !going.includes(s)).slice(0, 40);
  if (!state.sends.length) return firstSteps();
  const s = state.sends.find(x => x.id === chosen) ?? mine[0] ?? state.sends[0];
  const part = (title, list) => list.length ? [h('h3', {}, title), list.map(x => item(x, s.id))] : [];
  return h('div.work', {}, h('div.queue', {}, part(mine.length ? `Waiting for a person (${mine.length})` : '', mine), part('On the way', going), part(mine.length || going.length ? 'Earlier' : 'Nothing is waiting. Earlier:', rest)), slip(s), side(s));
}
function firstSteps() {
  const todo = !state.sites.length ? ['Add the website that your agent works on', 'websites', 'Add a website'] : !state.agents.length ? ['Now connect your agent', 'agents', 'Connect an agent'] : null;
  return h('div.card.empty', {}, h('h2', {}, todo ? todo[0] : 'Nothing is waiting'), h('p', {}, todo ? 'The agent gets a browser of its own. It can read everything on the website, but whatever would change something stops here first, and you decide.' : 'When an agent presses a button that would change something, the request stops here before it leaves this computer.'),
    todo ? h('a.btn.go', { href: `#${todo[1]}` }, todo[2]) : state.sessions.length ? h('p', {}, `${plural(state.sessions.length, 'agent is', 'agents are')} at work.`) : h('a.btn', { href: '#agents' }, 'See the agents'));
}

/* ---------- Dialogs ---------- */
function dialog(title, content, { narrow = true, save = 'Save', submit } = {}) {
  const problem = h('p.problem', { role: 'alert' }), d = h(`dialog${narrow ? '.narrow' : ''}`, { 'aria-label': title });
  const f = h('form', { onsubmit: async e => { e.preventDefault(); problem.textContent = ''; const b = f.querySelector('.go'); b.disabled = true; try { if (await submit(Object.fromEntries(new FormData(f)), f) !== false) d.close(); } catch (error) { problem.textContent = error.message; } b.disabled = false; } },
    h('h2', {}, title), content, problem, h('div.bar', {}, submit ? h('button.btn.go', {}, save) : null, button(submit ? 'Cancel' : 'Close', () => d.close())));
  d.append(f); d.addEventListener('close', () => d.remove()); document.body.append(d); d.showModal();
  return d;
}
const input = (label, name, value = '', more = {}, hint = '') => h('label', {}, label, hint ? h('small', {}, hint) : null, h('input', { name, value, ...more }));
const sure = (question, text, yes, work) => dialog(question, h('p', {}, text), { save: yes, submit: work });

/* ---------- Rules ---------- */
async function teach(s) { try { rule(site(s.site), (await post('/api/suggest', { id: s.id })).rule, s); } catch (e) { toast(e.message, true); } }
function rule(w, r, from = null) {
  const known = w.rules.some(x => x.id === r.id), r0 = structuredClone(r), listOf = () => state.lists.find(l => String(l.id) === f.querySelector('[name=list]').value);
  const then = [['ask', 'Ask a person', 'Every time, after the checks'], ['allow', 'Send it', 'If every check passes, without asking'], ['read', 'It changes nothing', 'A search, for example. Always let it through'], ['stop', 'Never', 'Stop it, and don\'t ask']];
  const value = name => from?.lines.find(l => l.name === name || l.name.replace(/_\d+$/, '_*') === name)?.value ?? '';
  const options = (list, chosen) => list.map(([v, t]) => h('option', { value: v, selected: v === (chosen ?? '') }, t));
  const rows = Object.entries(r0.fields).map(([name, x]) => {
    const tr = h('tr', { 'data-name': name });
    const kind = h('select', { 'aria-label': `What to do with ${name}`, onchange: () => sync() }, options([['show', 'Show it'], ['same', 'Always the same'], ['ignore', 'Ignore it'], ['secret', 'Hide it: a secret']], x.is));
    const same = h('input', { value: x.value ?? value(name), 'aria-label': `${name} is always` }), column = h('select', { 'aria-label': `Compare ${name} with`, 'data-column': x.column ?? '' });
    const as = h('select', { 'aria-label': `How to compare ${name}` }, options([['', 'as text'], ['number', 'as a number'], ['digits', 'digits only']], x.as)), max = h('input', { type: 'number', step: 'any', value: x.max ?? '', placeholder: 'any', 'aria-label': `The most for ${name}` }), once = h('input', { type: 'checkbox', checked: !!r0.once?.includes(name), 'aria-label': `Once for each ${name}` });
    const sync = () => { const k = kind.value; same.hidden = k !== 'same'; column.hidden = as.hidden = k !== 'show'; max.disabled = once.disabled = k === 'ignore' || k === 'secret'; };
    tr.append(h('td', {}, h('code', {}, name), value(name) ? h('small', {}, h('br'), value(name).slice(0, 60)) : null), h('td', {}, h('input', { value: x.label ?? '', placeholder: name, 'aria-label': `Name for ${name}` })), h('td', {}, kind), h('td', {}, same, column), h('td', {}, as), h('td', {}, max), h('td', {}, once));
    Object.assign(tr, { read: () => ({ name, once: once.checked && !once.disabled, rule: { is: kind.value, ...tr.children[1].firstChild.value.trim() ? { label: tr.children[1].firstChild.value.trim() } : {}, ...kind.value === 'same' ? { value: same.value } : {}, ...kind.value === 'show' && column.value ? { column: column.value } : {}, ...kind.value === 'show' && as.value ? { as: as.value } : {}, ...max.value !== '' && !max.disabled ? { max: Number(max.value) } : {} } }), columns: list => column.replaceChildren(...options([['', 'Not compared'], ...(list?.columns ?? []).map(c => [c, `Matches ${c}`])], column.dataset.column)) });
    sync();
    return tr;
  });
  const names = Object.keys(r0.fields).map(n => [n, r0.fields[n].label ?? n]);
  const when = Object.entries(r0.match.when ?? {});
  const content = [
    h('div.two', {}, input('What does this do?', 'name', r0.name, { required: true, maxLength: 80 }, 'People see this name when they are asked'), h('label', {}, 'Which address?', h('small', {}, `${r0.match.method}. A * stands for one part that differs`), h('input', { name: 'path', value: r0.match.path, required: true }))),
    when.length ? h('div', {}, h('p', {}, 'Only when'), when.map(([n, v]) => h('label.tick', {}, h('input', { type: 'checkbox', name: `when ${n}`, checked: true }), h('span', {}, h('code', {}, n), Array.isArray(v) ? ' is one of ' : ' is ', h('code', {}, [v].flat().join(', ')))))) : null,
    h('fieldset', {}, h('legend', {}, 'When an agent asks for this'), h('div.choice', {}, then.map(([v, t, small]) => h('label', {}, h('input', { type: 'radio', name: 'then', value: v, checked: r0.then === v }), t, h('small', {}, small))))),
    h('fieldset', {}, h('legend', {}, 'What is checked first'), h('div.two', {}, h('label', {}, 'Compare with a list', h('small', {}, state.lists.length ? 'Your own records, from the page "Lists"' : 'You have no list yet. Add one on the page "Lists"'), h('select', { name: 'list', onchange: () => lists() }, options([['', 'No list'], ...state.lists.map(l => [String(l.id), l.name])], String(r0.list?.id ?? '')))),
      h('label.uselist', {}, 'The field that says which row', h('select', { name: 'listfield' }, options(names, r0.list?.field))), h('label.uselist', {}, 'It is in the column', h('select', { name: 'listcolumn' })))),
    h('div.scroll', {}, h('table.rulefields', {}, h('thead', {}, h('tr', {}, ['Field', 'Name for people', 'What to do', 'Value or column', 'Compare', 'At most', 'Only once'].map(t => h('th', {}, t)))), h('tbody', {}, rows))),
    h('small', {}, '"Ignore it" is for what changes every time, such as a form token. "Only once": the same invoice number, for example, is never sent a second time, whatever else changes.'),
    h('label.tick', {}, h('input', { type: 'checkbox', name: 'others', checked: r0.others === 'show' }), 'Allow fields that this rule doesn\'t know, and show them'),
    h('fieldset', {}, h('legend', {}, 'Who has to say yes'), h('div.two', {}, input('People', 'people', r0.people ?? 1, { type: 'number', min: 1, max: 5 }), h('label', {}, 'More people when', h('select', { name: 'abovefield' }, options([['', 'never'], ...names.map(([n, l]) => [n, `${l} is above`])], r0.above?.field))), input('this amount', 'aboveamount', r0.above?.amount ?? '', { type: 'number', step: 'any' }), input('Then this many people', 'abovepeople', r0.above?.people ?? 2, { type: 'number', min: 1, max: 5 }))),
    h('fieldset', {}, h('legend', {}, 'If the connection breaks'), input('A page that lists finished work', 'look', r0.look ?? '', { placeholder: '/payments' }, 'Countersign looks there for the "only once" fields, and tells you what it found')),
  ];
  const d = dialog(known ? `Change "${r0.name}"` : 'A new rule', content, { narrow: false, save: known ? 'Save the rule' : 'Add the rule', submit: async v => {
    const read = rows.map(tr => tr.read()), once = read.filter(x => x.once).map(x => x.name), { above: _, list: __, look: ___, people: ____, once: _____, ...keep } = r0;
    const next = { ...keep, name: v.name.trim(), then: v.then, others: v.others ? 'show' : 'stop', match: { method: r0.match.method, path: v.path.trim(), ...when.some(([n]) => v[`when ${n}`]) ? { when: Object.fromEntries(when.filter(([n]) => v[`when ${n}`])) } : {} },
      fields: Object.fromEntries(read.map(x => [x.name, x.rule])), ...once.length ? { once } : {}, ...v.list ? { list: { id: Number(v.list), field: v.listfield, column: v.listcolumn } } : {}, ...Number(v.people) > 1 ? { people: Number(v.people) } : {},
      ...v.abovefield ? { above: { field: v.abovefield, amount: Number(v.aboveamount || NaN), people: Number(v.abovepeople) } } : {}, ...v.look.trim() ? { look: v.look.trim() } : {} };
    await post('/api/rule', { site: w.id, rule: next });
    toast(from ? 'The rule is saved. It checks the next request like this one.' : 'The rule is saved.');
  } });
  const f = d.querySelector('form');
  const lists = () => { const l = listOf(), c = f.querySelector('[name=listcolumn]'); for (const e of f.querySelectorAll('.uselist')) e.hidden = !l; c.replaceChildren(...options((l?.columns ?? []).map(x => [x, x]), r0.list?.column)); rows.forEach(tr => tr.columns(l)); };
  lists();
}

/* ---------- The other pages ---------- */
const head = (title, text, ...more) => h('div.head', {}, h('div', {}, h('h2', {}, title), h('p', {}, text)), ...more);
const doing = { ask: 'asks a person', allow: 'sends it if the checks pass', read: 'only reads', stop: 'never' };
const ruleRow = (w, r) => h('li', {}, h('div', {}, h('b', {}, r.name), h('div', {}, h('small', {}, [`${r.match.method} ${r.match.path}: ${doing[r.then]}`, r.once ? `once for each ${r.once.map(n => (r.fields[n]?.label ?? n).toLowerCase()).join(' and ')}` : '', r.list ? `compared with "${state.lists.find(l => l.id === r.list.id)?.name}"` : '', r.above ? `${r.above.people} people above ${r.above.amount.toLocaleString()}` : r.people > 1 ? `${r.people} people` : ''].filter(Boolean).join(', ')))),
          can('admin') ? h('div.bar', {}, button('Change', () => rule(w, r), '.small'), button('Remove', () => sure(`Remove "${r.name}"?`, 'Requests like this are then asked about as a new kind, without any checks.', 'Remove it', () => post('/api/rule/remove', { site: w.id, rule: r.id })), '.small')) : null);
function websites() {
  const add = () => dialog('Add a website', [input('Address', 'origin', '', { required: true, placeholder: 'https://erp.example.com' }, 'Only what comes before the first "/" counts'), input('Name', 'name', '', { maxLength: 60 }, 'You can leave this out'), h('label', {}, 'It runs on', h('small', {}, 'Brings rules that say which requests only read'), h('select', { name: 'kit' }, [['', 'Something else'], ...state.kits].map(([v, t]) => h('option', { value: v }, t))))], { save: 'Add it', submit: v => post('/api/site', v) });
  const change = w => dialog(w.name, [input('Name', 'name', w.name, { required: true }),
    h('fieldset', {}, h('legend', {}, 'What may an agent read?'), h('div.choice', {}, [['open', 'Every page', 'Except links that look as if they change something, such as /delete'], ['listed', 'Only the pages below', 'It has to ask for any other one']].map(([v, t, s]) => h('label', {}, h('input', { type: 'radio', name: 'reading', value: v, checked: w.reading === v }), t, h('small', {}, s))))),
    h('label', {}, 'Pages that it may always read', h('small', {}, 'One on each line, such as /payments/*. A * stands for one part'), h('textarea', { name: 'pages', value: w.pages.join('\n') })), h('label', {}, 'Other addresses that the pages need', h('small', {}, 'One on each line, such as https://cdn.example.com'), h('textarea', { name: 'also', value: w.also.join('\n') })),
    h('label', {}, 'When a name is sent twice with different values, this website uses', h('small', {}, 'Websites made with PHP use the last one. If you don\'t know, leave it: such a request is then stopped, or shown with both'), h('select', { name: 'repeats' }, [['', 'I don\'t know'], ['last', 'the last one'], ['first', 'the first one']].map(([v, t]) => h('option', { value: v, selected: v === (w.repeats ?? '') }, t))))],
  { submit: v => post('/api/site/save', { id: w.id, ...v, pages: v.pages.split('\n').filter(x => x.trim()), also: v.also.split('\n').filter(x => x.trim()) }) });
  const allow = (w, origin) => run(() => post('/api/site/save', { ...w, also: [...w.also, origin] }), `${origin} may be used now. Open the page again.`);
  return [head('Websites', 'What agents may do on each website. A rule comes from a request that you have seen: open one on the page "Requests" and choose "Make a rule from it".', can('admin') ? button('Add a website', add, '.go') : null),
    state.sites.map(w => {
      const refused = new Map(state.sessions.filter(l => l.site === w.id).flatMap(l => l.refused).filter(([o]) => !w.also.includes(o)));
      return h('section.card', {}, h('div.bar', {}, h('div', {}, h('h3', {}, w.name), h('small', {}, w.origin)), can('admin') ? h('div.bar.end', {}, button('Sign in for an agent', () => signIn(w), '.small'), button('Settings', () => change(w), '.small')) : null),
        h('ul.things', {}, w.rules.filter(r => r.then !== 'read').map(r => ruleRow(w, r)), w.rules.some(r => r.then !== 'read') ? null : h('li', {}, h('p', {}, 'No rules for changes yet, so every request that would change something is asked about.'))),
        w.rules.some(r => r.then === 'read') ? h('details', {}, h('summary', {}, `${plural(w.rules.filter(r => r.then === 'read').length, 'rule')} for what only reads`), h('ul.things', {}, w.rules.filter(r => r.then === 'read').map(r => ruleRow(w, r)))) : null,
        refused.size ? h('div.notice', {}, h('p', {}, 'Its pages also wanted these addresses. If something on a page is missing, allow the one it needs.'), h('ul.things', {}, [...refused].map(([o, n]) => h('li', {}, h('span', {}, h('code', {}, o), h('small', {}, ` ${plural(n, 'time')}`)), can('admin') ? button('Allow', allow(w, o), '.small') : null)))) : null);
    }), state.sites.length ? null : h('div.card.empty', {}, h('h2', {}, 'No website yet'), h('p', {}, 'Add the one that your agent should work on.'))];
}
function signIn(w) {
  if (!state.agents.length) return toast('Add an agent first.', true);
  dialog(`Sign in to ${w.name} for an agent`, [h('p', {}, 'A Chrome window opens on the computer where Countersign runs. Sign in there yourself, so that the agent never sees the password. It keeps the sign-in.'), h('p', {}, 'Nothing is held while you use that window. Close it when you are done.'),
    h('label', {}, 'Agent', h('select', { name: 'agent' }, state.agents.filter(a => !a.off).map(a => h('option', { value: a.id }, a.name))))], { save: 'Open the window', submit: v => post('/api/session/sign-in', { site: w.id, agent: Number(v.agent) }) });
}
function lists() {
  const add = (l = null) => dialog(l ? `Replace "${l.name}"` : 'Add a list', [input('Name', 'name', l?.name ?? '', { required: true, readOnly: !!l, placeholder: 'Approved invoices' }), h('label', {}, 'From a CSV file', h('input', { type: 'file', accept: '.csv,.txt,.tsv', onchange: async e => { const t = e.target.closest('form').querySelector('textarea'); t.value = await e.target.files[0]?.text() ?? ''; } })),
    h('label', {}, 'or paste it here', h('small', {}, 'The first line holds the names of the columns'), h('textarea', { name: 'csv', required: true, placeholder: 'invoice,vendor,account,amount\nINV-2041,Kaveri Paper Works,5010 0417 2201,18400' }))], { save: l ? 'Replace it' : 'Add it', submit: v => post('/api/list', v) });
  return [head('Lists', 'What your company already knows, such as approved invoices or the bank accounts of suppliers. A rule compares a request with it before anybody is asked.', can('admin') ? button('Add a list', () => add(), '.go') : null),
    state.lists.map(l => h('section.card', {}, h('div.bar', {}, h('div', {}, h('h3', {}, l.name), h('small', {}, plural(l.count, 'row'))), can('admin') ? h('div.bar.end', {}, button('Replace', () => add(l), '.small'), button('Remove', () => sure(`Remove "${l.name}"?`, 'You can add it again from the file.', 'Remove it', () => post('/api/list/remove', { id: l.id })), '.small')) : null),
      h('div.scroll', {}, h('table', {}, h('thead', {}, h('tr', {}, l.columns.map(c => h('th', {}, c)))), h('tbody', {}, l.first.map(r => h('tr', {}, r.map(c => h('td', {}, c))))))), l.count > l.first.length ? h('small', {}, `and ${l.count - l.first.length} more`) : null)), state.lists.length ? null : h('div.card.empty', {}, h('h2', {}, 'No lists yet'), h('p', {}, 'You can use Countersign without one. Then a person is the only check.'))];
}
function agents() {
  const at = location.origin, how = key => {
    const names = state.sites.map(w => w.name), s = names[0] ?? 'NAME', env = `COUNTERSIGN_KEY=${key}${at === 'http://127.0.0.1:7310' ? '' : ` COUNTERSIGN_URL=${at}`}`;
    const add = `claude mcp add countersign${env.split(' ').map(x => ` -e ${x}`).join('')} -- ${state.command} mcp --site "${s}"`, cdp = `${env} ${state.command} browser --site "${s}" --task "Pay the invoices"`;
    return [h('fieldset', {}, h('legend', {}, 'Claude Code'), h('p', {}, 'Run this once. Any other agent that speaks MCP starts the same command.'), h('pre', {}, add), copy(add)), h('fieldset', {}, h('legend', {}, 'Playwright, Puppeteer or browser-use'), h('p', {}, 'This prints an address. Connect to it instead of starting a browser: connectOverCDP(address), or Browser(cdp_url=address).'), h('pre', {}, cdp), copy(cdp))];
  };
  const add = () => dialog('Connect an agent', [input('Name', 'name', '', { required: true, placeholder: 'Claude Code', maxLength: 60 }, 'People see it when they are asked. Give each agent that works at the same time its own')], { save: 'Make a key', submit: async v => { const { key } = await post('/api/agent', v); dialog(`${v.name} can connect`, [h('div.notice', {}, h('b', {}, 'This key is shown only now.'), h('pre', {}, key), copy(key)), how(key)], { narrow: false }); } });
  return [head('Agents', 'Each agent has a key and a browser of its own. It can read and fill in anything, but it can\'t approve, and it can\'t see the rules.', can('admin') ? button('Connect an agent', add, '.go') : null),
    state.sessions.length ? h('section.card', {}, h('h3', {}, 'At work now'), h('ul.things', {}, state.sessions.map(l => h('li', {}, h('div', {}, h('b', {}, l.name), h('div', {}, h('small', {}, `${l.task}, on ${site(l.site)?.name}, since ${clock(l.started)}${l.person ? '. A person is using it, so nothing is held' : ''}`))), h('div.bar', {}, button('Watch', () => watch(l), '.small'), can('approver') ? button('Stop', run(() => post('/api/session/stop', { id: l.id })), '.small') : null))))) : null,
    h('section.card', {}, h('h3', {}, 'Keys'), state.agents.length ? h('ul.things', {}, state.agents.map(a => h('li', {}, h('div', {}, h('b', {}, a.name), h('div', {}, h('small', {}, a.off ? 'Switched off' : a.seen ? `Last seen ${day(a.seen)}` : 'Never connected'))), can('admin') ? button(a.off ? 'Switch on' : 'Switch off', run(() => post('/api/agent/off', { id: a.id, off: !a.off })), '.small') : null))) : h('p', {}, 'No agent has a key yet.')),
    state.agents.length ? h('details.card', {}, h('summary', {}, 'How to connect'), how('YOUR_KEY')) : null];
}
function watch(l) { dialog(l.name, screen(l), { narrow: false }); }
function recordPage() {
  if (!record) { record = {}; void fetch('/api/history').then(r => r.json()).then(r => { record = r; draw(); }); }
  const rows = state.sends.filter(s => (!filter.state || s.state === filter.state) && (!filter.site || String(s.site) === filter.site) && (!filter.text || JSON.stringify([s.task, s.rule, s.url, s.lines.map(l => l.value)]).toLowerCase().includes(filter.text.toLowerCase())));
  const pick = (name, label, options) => h('label', {}, label, h('select', { 'data-key': `filter-${name}`, onchange: e => { filter[name] = e.target.value; draw(); } }, options.map(([v, t]) => h('option', { value: v, selected: filter[name] === v }, t)))), check = record.check;
  return [head('Record', 'Every request that would have changed something, and what became of it.', h('a.btn', { href: '/api/export.csv', download: 'countersign.csv' }, 'Download as CSV')),
    h('section.card', {}, h('div.two', {}, pick('state', 'What became of it', [['', 'Anything'], ['done', 'Sent'], ['blocked', 'Stopped'], ['denied', 'Somebody said no'], ['rejected', 'Refused by the website'], ['unknown', 'Not sure'], ['waiting', 'Waiting'], ['expired', 'Too old']]), pick('site', 'Website', [['', 'All'], ...state.sites.map(w => [String(w.id), w.name])]), h('label', {}, 'Search', h('input', { type: 'search', value: filter.text, 'data-key': 'filter-text', oninput: e => { filter.text = e.target.value; draw(); } }))),
      h('div.scroll', {}, h('table', {}, h('thead', {}, h('tr', {}, ['', 'When', 'What', 'Task', 'Agent', 'Became'].map(t => h('th', {}, t)))), h('tbody', {}, rows.slice(0, 300).map(s => { const [, , , colour, words] = verdict(s), go = () => { location.hash = `request-${s.id}`; }; return h('tr', { tabIndex: 0, onclick: go, onkeydown: e => { if (e.key === 'Enter') go(); } }, h('td', {}, s.id), h('td', {}, day(s.created)), h('td', {}, nameOf(s)), h('td', {}, s.task), h('td', {}, s.by), h('td', {}, h(`span.tag.${colour || 'none'}`, {}, words))); })))), rows.length ? null : h('p', {}, 'Nothing fits.')),
    check ? h('section.card', {}, h('h3', {}, check.broken ? `The history was changed at line ${check.broken}` : 'The history is whole'), h('p', {}, check.broken ? 'Somebody edited the file. Compare it with an older report or backup.' : `${plural(check.lines, 'line')}, and each one holds the hash of the one before. The last hash is `, check.broken ? null : h('code', {}, check.last.slice(0, 24)), check.broken ? null : '. It is in every report too, so you can compare them later.'),
      h('details', {}, h('summary', {}, 'The latest lines'), h('ol.steps', {}, record.history.slice(0, 80).map(e => h('li', {}, h('time', {}, clock(e.at)), h('span', {}, h('b', {}, e.who), `: ${e.what}${e.send ? `, number ${e.send}` : ''}`, e.note ? h('small', {}, h('br'), e.note.slice(0, 220)) : null)))))) : null];
}
function people() {
  const roles = [['admin', 'Administrator: also changes rules, lists, agents and people'], ['approver', 'Approver: says yes or no'], ['viewer', 'Viewer: only looks']], role = r => ({ admin: 'Administrator', approver: 'Approver', viewer: 'Viewer' })[r];
  const pick = chosen => h('label', {}, 'Role', h('select', { name: 'role' }, roles.map(([v, t]) => h('option', { value: v, selected: v === chosen }, t))));
  const add = () => dialog('Add a person', [input('Name', 'name', '', { required: true }), input('Email address', 'email', '', { type: 'email', required: true }), pick('approver'), input('First password', 'password', '', { type: 'password', required: true, minLength: 10, autocomplete: 'new-password' }, 'At least 10 characters. They can change it')], { save: 'Add', submit: v => post('/api/person', v) });
  const change = p => dialog(p.name, [pick(p.role), input('New password', 'password', '', { type: 'password', minLength: 10, autocomplete: 'new-password' }, 'Leave it empty to keep the old one'), h('label.tick', {}, h('input', { type: 'checkbox', name: 'off', checked: !!p.off }), 'Switched off: can\'t sign in')], { submit: v => post('/api/person/save', { id: p.id, role: v.role, off: !!v.off, password: v.password || undefined }) });
  const own = () => dialog('Change your password', [input('Old password', 'old', '', { type: 'password', required: true, autocomplete: 'current-password' }), input('New password', 'password', '', { type: 'password', required: true, minLength: 10, autocomplete: 'new-password' }, 'At least 10 characters. You have to sign in again')], { submit: async v => { await post('/api/password', v); location.reload(); } });
  const s = state.settings, set = () => dialog('Times and messages', [h('div.two', {}, input('A question lasts, in hours', 'asked', s.asked, { type: 'number', min: 1, max: 720, step: 'any', required: true }), input('An approval lasts, in hours', 'approved', s.approved, { type: 'number', min: .1, max: 720, step: 'any', required: true }, 'If it can\'t be sent at once')), input('Send a message here when somebody is needed', 'webhook', s.webhook, { type: 'url', placeholder: 'https://hooks.slack.com/…' }, 'For Slack and anything that takes the same format. The message has no values in it, only a link')], { submit: v => post('/api/settings', { ...v, asked: Number(v.asked), approved: Number(v.approved) }) });
  return [head('People', 'Who may say yes, and who may change the rules.', h('div.bar', {}, button('Change your password', own), can('admin') ? button('Add a person', add, '.go') : null)),
    h('section.card', {}, h('ul.things', {}, state.people.map(p => h('li', {}, h('div', {}, h('b', {}, p.name), p.id === state.me.id ? ' (you)' : '', h('div', {}, h('small', {}, `${role(p.role)}${p.email ? `, ${p.email}` : ''}${p.off ? ', switched off' : ''}`))), can('admin') ? button('Change', () => change(p), '.small') : null)))),
    s ? h('section.card', {}, h('div.bar', {}, h('div', {}, h('h3', {}, 'Times and messages'), h('small', {}, `A question lasts ${plural(s.asked, 'hour')}, an approval ${plural(s.approved, 'hour')}. ${s.webhook ? `Messages go to ${new URL(s.webhook).host}.` : 'No messages are sent.'}`)), h('div.end', {}, button('Change', set, '.small')))) : null,
    'Notification' in window && Notification.permission === 'default' ? h('section.card', {}, h('div.bar', {}, h('div', {}, h('h3', {}, 'Tell me on this computer'), h('small', {}, 'While this page is open in a tab')), h('div.end', {}, button('Turn on', () => void Notification.requestPermission().then(draw), '.small')))) : null];
}

/* ---------- The frame ---------- */
const PAGES = [['requests', 'Requests', requests], ['websites', 'Websites', websites], ['lists', 'Lists', lists], ['agents', 'Agents', agents], ['record', 'Record', recordPage], ['people', 'People', people]];
function draw() {
  if (!state) return;
  const hash = location.hash.slice(1), chosen = Number(/^request-(\d+)$/.exec(hash)?.[1]) || null, [id, , make] = PAGES.find(p => p[0] === hash) ?? PAGES[0], waiting = state.sends.filter(needsYou).length;
  const active = document.activeElement, focus = active?.dataset?.key, at = active?.selectionStart, open = [...document.querySelectorAll('main details[open] > summary')].map(e => e.textContent), scroll = $('main')?.scrollTop;
  document.title = waiting ? `(${waiting}) Countersign` : 'Countersign';
  app.replaceChildren(h('header', {}, h('div', {}, h('a.brand', { href: '#requests' }, 'Countersign'), h('nav', { 'aria-label': 'Pages' }, PAGES.map(([p, title]) => h('a', { href: `#${p}`, 'aria-current': p === id ? 'page' : null }, title, p === 'requests' && waiting ? h('b', {}, waiting) : null))),
    h('div.who', {}, state.me.name, button('Sign out', run(async () => { await post('/api/sign-out'); location.hash = ''; location.reload(); }))))), h('main', {}, make(chosen)));
  for (const s of document.querySelectorAll('main details > summary')) if (open.includes(s.textContent)) s.parentElement.open = true;
  if (focus) { const e = document.querySelector(`[data-key="${focus}"]`); e?.focus(); if (at != null && e?.setSelectionRange && e.type === 'search') e.setSelectionRange(at, at); }
  if (scroll) $('main').scrollTop = scroll;
}
function door(setup) {
  const token = /^setup-([\w-]+)$/.exec(location.hash.slice(1))?.[1], problem = h('p.problem', { role: 'alert' });
  const first = setup && token, fields = first ? [input('Your name', 'name', '', { required: true, autocomplete: 'name' }), input('Email address', 'email', '', { type: 'email', required: true, autocomplete: 'username' }), input('Password', 'password', '', { type: 'password', required: true, minLength: 10, autocomplete: 'new-password' }, 'At least 10 characters')]
    : [input('Email address', 'email', '', { type: 'email', required: true, autocomplete: 'username' }), input('Password', 'password', '', { type: 'password', required: true, autocomplete: 'current-password' })];
  const f = h('form', { onsubmit: async e => { e.preventDefault(); try { await post(first ? '/api/setup' : '/api/sign-in', { ...Object.fromEntries(new FormData(f)), token }); if (first) history.replaceState(null, '', '/'); await begin(); } catch (error) { problem.textContent = error.message; } } }, fields, problem, h('button.btn.go.big', {}, first ? 'Make the account' : 'Sign in'));
  app.replaceChildren(h('header', {}, h('div', {}, h('span.brand', {}, 'Countersign'))), h('div.door', {}, h('section.slip', {}, lace(), h('h2', {}, first ? 'Make the first account' : 'Sign in'), h('p', {}, setup && !first ? 'Open the link that Countersign printed when it started. It makes the first account.' : first ? 'You will be the administrator. You can add others later.' : 'Agents fill in the forms. You approve what is really sent.'), setup && !first ? null : f)));
}
let told = null;
async function begin() {
  const { me, setup } = await fetch('/api/me').then(r => r.json());
  if (!me) return door(setup);
  live?.close();
  live = new EventSource('/api/events');
  live.onmessage = e => {
    state = JSON.parse(e.data); record = null; toast.lost = false;
    const waiting = state.sends.filter(needsYou).map(s => s.id), fresh = told && waiting.find(id => !told.includes(id));
    if (fresh && document.hidden && 'Notification' in window && Notification.permission === 'granted') { const s = state.sends.find(x => x.id === fresh), n = new Notification(verdict(s)[0], { body: `${s.by}: ${s.task}` }); n.onclick = () => { window.focus(); location.hash = `request-${s.id}`; n.close(); }; }
    told = waiting;
    draw();
  };
  live.onerror = () => { if (!toast.lost) toast('Countersign isn\'t running. This page tries again by itself.', true); toast.lost = true; if (live.readyState === EventSource.CLOSED) setTimeout(() => void begin().catch(() => {}), 1500); };
}
addEventListener('hashchange', () => { record = null; if (state) { draw(); scrollTo(0, 0); } });
void begin();
