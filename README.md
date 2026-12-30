# Countersign

[![test](https://github.com/mranandkumarsharma/countersign/actions/workflows/test.yml/badge.svg)](https://github.com/mranandkumarsharma/countersign/actions/workflows/test.yml)

An AI agent fills in a payment form. The page shows **4,820.50**. The request that the page is about to send says **482050**.

![Countersign stopped a payment: the page showed 4820.50, and 482050 was about to be sent](docs/images/stopped.png)

Countersign sits between an agent's browser and the website. The agent can read and fill in whatever it likes. When it presses the button, the request is **held before it leaves your computer**. Countersign compares it with your own records, a person sees the exact values that would be sent, and only a "yes" lets those same bytes go, once.

It works with the websites you already have. They don't need an API, and nothing is installed on them.

## Try it in a minute

You need Node 24 or later, and Google Chrome.

```sh
git clone https://github.com/mranandkumarsharma/countersign && cd countersign
npm install
npm run practice
```

Open the address that it prints. A made-up agent then pays four invoices on a made-up payments website:

| Invoice | What goes wrong | What you see |
| --- | --- | --- |
| INV-2041 | Nothing | Every value matches. You decide. |
| INV-2042 | The agent read a forged invoice with another bank account | Stopped. Nobody is even asked. |
| INV-2043 | The website's own script turns 4820.50 into 482050 | Stopped, with both values |
| INV-2044 | Nothing, but it is above 100,000 | Two people have to say yes. Add one on the page "People". |

## Use it on a real website

```sh
npm start
```

1. **Add the website**, and sign in there once yourself. The agent uses that sign-in and never sees the password.
2. **Connect an agent.** The page "Agents" gives you the command. Agents that speak MCP, such as Claude Code, get six tools (`open`, `look`, `fill`, `press`, `key`, `wait`). Playwright and Puppeteer connect to a browser over CDP and keep their own way of working. Other tools that can do that, such as browser-use, should work too, but haven't been tried.
3. **Let it work.** The first time that it wants to change something, you see the request as it is. Press "Make a rule from it", and the next one is checked for you.

![A rule: which fields are shown, compared with a list, or sent only once](docs/images/rule.png)

A rule can compare fields with a list from a CSV file, set a highest amount, ask for two people above an amount, and send each invoice only once, ever. The [user guide](docs/USER-GUIDE.md) explains each part.

## What it promises

- **What you approve is what is sent.** The request is kept byte for byte. The approval belongs to that request and to no other.
- **Nothing is sent twice by itself.** If the connection breaks in the middle, or the computer loses power, the request becomes "unknown" and a person looks. Countersign never tries again on its own.
- **The agent can't go around it in the browser.** The browser's only way out is Countersign. Scripts, redirects, workers, WebRTC, websockets and an agent with full control of the browser all end at the same place.
- **If it can't be read with certainty, it is stopped.**
- **The record can't be changed quietly.** Each line contains the hash of the line before. `countersign verify` checks it.

## What it doesn't do

- **It guards the browser, not the computer.** An agent that can run commands on the same computer as you can use other programs, or change Countersign's files. Give such an agent another user account, or run Countersign on another computer.
- **Reading is judged by the address.** A link such as `/invoices/12?action=approve` is held because of its words. A website that changes something through a link that looks harmless isn't noticed, unless you allow only the pages that you name.
- **Some websites won't work**: those that need websockets, and those that turn away automated browsers.
- It uses Google Chrome only. The tests pass on macOS and Linux. Nobody has tried it on Windows.

[docs/SECURITY.md](docs/SECURITY.md) has the whole list.

## How it was tested

`npm test` runs 46 tests with a real Chrome, among them four real kills of the program at the worst moments. `npm run live` drives two real business programs that run in Docker on your computer:

- **Odoo 19**: an agent adds a supplier. Its many reading requests pass, and the one that saves is held.
- **Dolibarr 24**: an agent makes a supplier's invoice final and pays it, once.

The real programs found two holes that the made-up website hadn't. In Dolibarr, `?action=…` in the address counted more than the same field in the form, so a harmless-looking request paid an invoice. And a `HEAD` request to a "confirm" link did the same as opening it. Both are closed, and both attacks are now tests.

The MCP tools were tested with the official MCP library, and not yet with a real AI model. Countersign hasn't been used by a company yet, and nobody outside has checked its security.

## More

[User guide](docs/USER-GUIDE.md) · [How it works](docs/DESIGN.md) · [Security](docs/SECURITY.md)

About 1,900 lines of TypeScript, with two dependencies (`playwright-core` and `ws`). Built by directing coding agents (Claude Code). MIT licence.
