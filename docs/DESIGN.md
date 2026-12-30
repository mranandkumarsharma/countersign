# How it works

```
 agent ──MCP or CDP──▶ Countersign ──▶ Chrome ──▶ proxy ──▶ gate ──▶ website
                                                             ▲
                                                 rules, lists, people
```

## Why the check is at the network

A check on the page can be gone around on the page. Scripts, workers, redirects and an agent with full control of the browser have many ways to send something. All of them need the network. So each agent gets a Chrome whose only way out is a small proxy inside Countersign. It opens https with a certificate that only this Chrome trusts.

That also answers what the page can't: which values are really sent. The page may show 4,820.50 while its script sends 482050.

## From button to website

1. **Read** (`read.ts`). Address, form, JSON and files become a flat list of names and values. If two readings are possible, the answer is "can't be read", and the request is stopped.
2. **Choose the rule** (`rules.ts`). The most exact rule counts, and between equals the strictest. A rule that works without a person only applies when nothing is unclear: no unknown name in the address, and no name written in two ways that a website might take for one.
3. **Check** against the rule and the list. What fails is stopped, and nobody is asked. People who are asked too often stop reading.
4. **Hold** (`gate.ts`). The bytes stay in memory. The database gets the readable values and a fingerprint (HMAC-SHA256 with a local key). An approval is for one fingerprint.
5. **Ask.** Just before sending, the rules are checked again, since they may have changed.
6. **Send once.** "Sending" is written to the database *before* the first byte leaves. Each request uses a new connection, because on an old one a break doesn't tell whether the website got it.
7. **Read the answer.** A clear yes is "sent", a clear no is "refused", and everything else is "unknown".

```
waiting ──▶ approved ──▶ sending ──▶ sent | refused | unknown ──▶ (a person says which)
   │            └─▶ stopped, if a rule or list changed
   └─▶ not sent (a person said no) | expired
```

After a crash, whatever was "sending" becomes "unknown". The program can't know, and guessing could pay twice. The tests kill the program for real at four points of this path.

"Only once" is a unique index in the database, so two requests at the same moment can't both pass.

## While the person thinks

A page that is waiting shows "Waiting for a person" and moves on by itself. For requests from scripts, at most three stay open. Chrome opens only six connections to a website, and if all of them waited, the agent's pages would stop loading. The others hear "not yet", and a yes still sends them.

## Teaching instead of programming

A rule is data, not code: a method, an address, conditions, and what to do with each field. The first real request is the example that it is made from.

## The record

Each line of the history contains the hash of the line before, and the database refuses to change or delete lines. Passwords and other secret fields are replaced before anything is stored.

## Files

| File | What it does |
| --- | --- |
| `src/proxy.ts`, `src/cert.ts` | The browser's only way out |
| `src/read.ts` | Turns a request into names and values |
| `src/rules.ts`, `src/kits.ts` | Rules, checks, and ready-made rules for Odoo and Dolibarr |
| `src/gate.ts`, `src/store.ts` | Holding, approving, sending once, the record |
| `src/browser.ts`, `src/sessions.ts` | Chrome, and agents that connect over CDP |
| `src/server.ts`, `src/auth.ts`, `web/` | The pages for people |
| `src/mcp.ts`, `src/agent-api.ts`, `src/cli.ts` | How agents connect, and the commands |
