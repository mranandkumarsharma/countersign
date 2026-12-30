# Security

Nobody outside has checked this yet. If you find a way around it, please report it privately (on GitHub: "Security", then "Report a vulnerability").

## Who it protects against

An agent that makes mistakes, that was fooled by a forged document or a web page, or that tries to get past the gate **with its browser**. Also a website whose script sends something other than what it shows.

## What an agent can't do

- Reach another address than those that an administrator named.
- Send a change without the rule or the person that it needs. This holds for forms, links, `fetch`, workers, beacons, redirects, WebRTC, websockets and new tabs, and for agents that control the browser over CDP.
- Hide the real address or method in a header (`X-HTTP-Method-Override`, `X-Original-URL` and others). Such a request always counts as a change.
- Use one approval for something else, or twice.
- See the password that a person typed when signing in for it.

## What it doesn't protect against

- **An agent that can run commands on the same computer, as the same user.** It could read the browser's cookies from the data folder, change the database, or open its own connection. Use another user account or another computer.
- **Changes that look like reading.** Links are judged by words such as "delete" or "confirm", and by tokens against forged requests. For a website that you don't know well, choose "Only the pages below" in its settings.
- **Wrong rules.** "Send it" and "It changes nothing" go on without a person. If such a rule is too wide, so is the hole. The ready-made rules for Odoo and Dolibarr cover what the tests use, and not every module.
- **A person who says yes without reading.**
- **Information that leaves by reading.** The agent can put something into the address of a page on an allowed website.
- **The website's own mistakes**, such as doing something else than the request says.

## Good to know

- Countersign opens the https connection of its own Chrome. The website sees a connection from Node and not from Chrome, and some websites turn that away.
- Website certificates are checked as usual. The certificate that Countersign makes is trusted only by the browsers that it starts, and is never added to your computer.
- An agent that connects over CDP gets a filtered connection through Countersign. While it is connected, Chrome also has a debugging port on this computer that isn't filtered. It still leads through the gate, but a program on this computer could use it.
- Passwords are stored with scrypt, and agents' keys only as a hash. Ten wrong passwords mean a wait of 15 minutes.
- Requests over 25 MB are stopped.

## Found with real programs

| What | Where | Closed by |
| --- | --- | --- |
| `?action=confirm_paiement` in the address counted more than the harmless `action` in the form | Dolibarr 24 | Rules without a person don't apply if the address has a name that they don't know |
| A `HEAD` request did the same as opening the link | Dolibarr 24 (PHP) | The address is checked for `GET`, `HEAD` and `OPTIONS` alike |
| The address says "read" while the content says "write" | Odoo 19 | The ready-made rules look at the content |

Each of them is a test in `test/live/`.
