# User guide

## Start it

```sh
npm install
npm start
```

The first time, it prints an address for making the first account. That person is an administrator. Afterwards, open <http://127.0.0.1:7310>.

Its data is in `~/.countersign`. Use `--data` for another folder and `--port` for another port: `npm start -- --port 8000`. To have the command `countersign` everywhere, run `npm run build && npm link`.

## Add a website

Open "Websites" and press "Add a website". Only the first part of the address counts, such as `https://erp.example.com`. If it runs on Odoo or Dolibarr, choose that. It brings rules for the requests that only read, so that people aren't asked about them.

**Sign in for the agent.** Press "Sign in for an agent". A Chrome window opens on the computer where Countersign runs. Sign in as usual and close it. The agent gets the sign-in and not the password. Give agents a user of their own on the website, with as few rights as possible.

**If pages look broken**, the website loads parts from another address. Countersign refuses all addresses that you haven't named. The website's card lists what was refused, and an administrator can allow it.

**What may be read.** Usually every page may be opened, except for links that look like a change, such as `/orders/3/delete` or `?action=confirm`. In the settings you can choose "Only the pages below" instead, and name them. A `*` stands for one part, so `/invoices/*` means every invoice.

## Bring your records

Open "Lists" and add a CSV file, such as the approved invoices with their account and amount. The first row holds the names of the columns. Replace the list when your records change. Requests that are waiting are checked again at once.

## Connect an agent

Open "Agents", press "Connect an agent", and copy the key. It is shown only once.

- **Claude Code and other MCP agents:** run the command on the page.
- **Playwright or Puppeteer:** the second command prints an address. Connect to it instead of starting a browser:

```js
const browser = await chromium.connectOverCDP(address);          // Playwright
const browser = await puppeteer.connect({ browserWSEndpoint: address });  // Puppeteer
```

Give each agent that works at the same time a key of its own.

## Make a rule from the first request

![A payment that waits for a person: every value matches the list](images/waiting.png)

Until there is a rule, every request that could change something is held and shown as it is. Press "Make a rule from it". Countersign suggests a rule, and you decide what each field means:

| Choice | Meaning |
| --- | --- |
| Show it | People see the value. It can also be compared with a column of a list, or have a highest amount. |
| Always the same | Any other value is stopped. |
| Ignore it | For values that change by themselves, such as a form token. |
| Hide it: a secret | Never shown and never stored. |

Then you choose what happens:

| Choice | Meaning |
| --- | --- |
| Ask a person | The usual choice. The checks come first, and what fails them is stopped without asking. |
| Send it | No person is asked if every check passes. |
| It changes nothing | For a search or a filter that is sent like a form. |
| Never | Always stopped. |

Three more settings matter for payments:

- **Only once:** tick it for the invoice number, and each invoice can be sent once, ever.
- **Two people above an amount.** They have to be two different people.
- **Where to look:** the page that shows whether it worked, such as `/payments`. Countersign shows it to you when something is "unknown".

`amount_*` in a rule means every field whose name starts with `amount_`. Some programs put the number of the record into the name.

If the website sends the same name twice, with different values, Countersign stops the request until you say in the website's settings which one counts. Websites made with PHP use the last one.

## What the states mean

| State | Meaning |
| --- | --- |
| Needs you | Held. Nothing was sent. |
| Sent | The website said that it worked. |
| Refused | The website said no. |
| Not sent | A person said no. |
| Stopped | A check failed. Nothing was sent. |
| **Unknown** | It was sent, or may have been, and there is no clear answer. |

**Unknown needs a person.** Look on the website and say whether it was done. Countersign never sends it again by itself, because that could pay twice. If the website's answer always looks like this when it worked, press "It was done, and … always means that", and next time it is recognised.

A question lasts 24 hours, and an approval that couldn't be used at once lasts one hour. An administrator can change both on the page "People".

## People

| Role | Can |
| --- | --- |
| Viewer | Look |
| Approver | Look and decide |
| Administrator | Also change websites, rules, lists, agents and people |

"People" also has a webhook for Slack and anything that takes the same format. The message says that somebody is needed and holds a link. It has no values in it.

## The record

"Record" finds any request and saves all of them as CSV. Under each request you see who did what, and when. The line at the top says whether the history is whole. On the command line, `countersign verify` does the same and prints the last hash. Write that down somewhere else from time to time: somebody who can change the whole database could also build a new chain.

## On a server

Countersign only listens on its own computer. For a team, put it behind a web server that does https:

```sh
countersign start --host 0.0.0.0 --url https://countersign.example.com
```

It refuses to listen to other computers without an `https://` address. The window for signing in opens on the computer where Countersign runs, so that computer needs a screen for that step.

**Backup:** stop it and copy the data folder. It holds sign-ins and keys, so keep the copy as safe as a password. **Remove it:** delete the folder and the data folder.
