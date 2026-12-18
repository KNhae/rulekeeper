# Webus on the MongoDB driver (JSONKeeper's test app)

RuleKeeper's Webus example app (`../webus`), ported from Mongoose to the official `mongodb` driver, and protected by JSONKeeper (`../../JSONKeeper`). Routes, field names and the `routes/` + `controllers/` layout match the original. The paper's bugs are off by default and switched on with `WEBUS_BUGS`.

Every collection goes through JSONKeeper, which logs the fields each query touches and checks them against `manifest/webus.manifest`. `JSONKEEPER_MODE` picks what happens on a violation:
- `log` (the default): decisions are recorded and nothing is blocked, so the tests of the bug flags still see the unprotected app.
- `enforce` (or `createApp({ jsonkeeper: 'enforce' })`): violations get a 403. Subscribing to the newsletter also needs consent recorded on the server, given through `POST /jsonkeeper/consent`, and the home page shows a banner asking for it.

Requires Node 22.12 or later. See the [top-level README](../../README.md) for the full list of commands that reproduce our results.

## Run

The quickest way needs no MongoDB install: it starts a seeded in-memory database (fresh on every start) and the app at http://localhost:3000.

```sh
npm install
JSONKEEPER_MODE=log npm run demo
JSONKEEPER_MODE=enforce WEBUS_BUGS=inject npm run demo
```

With your own MongoDB:

```sh
cp .env.example .env     # point DATABASE at your MongoDB
npm run seed             # drops and reseeds tickets, schedules, newsletter, consents
npm start                # http://localhost:3000
WEBUS_BUGS=promo,inject npm start
```

## Test

- `npm test` runs Maria's flow against `mongodb-memory-server`: view schedules, buy a ticket, fix the name on it, check purchase history, subscribe. It runs once with no flags, then once per flag, calling `reset()` before each run. The first run downloads a `mongod` binary (about 140 MB) into `node_modules/.cache`.
- `WEBUS_BUGS=promo,consent npm test` runs only that setup.
- `test/hook.test.js` checks the hook's log for every request in every setup against the fields expected from reading the controllers. It also checks cursor iteration, `runInternal` and concurrent requests.
- `npm run hook-logs` saves each setup's entries to `eval/hook-logs/<setup>.jsonl`. These are the hook's answers for evaluation question 3; the hand-labeled answers are in `eval/labels.js`, which `test/hook.test.js` also asserts against.
- `npm run accuracy` scores those logs against `eval/labels.js` and writes `eval/accuracy.md` (Q3).
- `npm run decision-logs` saves each setup's allow/block decisions to `eval/decisions/<setup>.jsonl`. The test browsers use fixed cookies, so the files only change when the decisions do.
- `npm run coverage` writes `eval/coverage.md` (Q1). It collects every JSON path stored in Webus's collections, and every route, from the running app, then checks each against the manifest. It exits 1 if any path is unmapped or any route that touches personal data is undeclared.
- `eval/gdpr-mapping.md` (Q1, written by hand) maps each GDPR provision to the manifest statement that expresses it, says which are enforced, only declared, or not expressible, and lists the JSON features the manifest handles.
- `npm run detection` writes `eval/detection.md` (Q2). It runs each bug and attack with JSONKeeper in `log` mode, to confirm the harm happens, and in `enforce` mode, to confirm it is blocked. It also counts false blocks in the normal app. It exits 1 if any result differs from what the case expects.
- `npm run perf` prints how much time JSONKeeper adds per request: three requests timed with JSONKeeper removed, in `log` mode and in `enforce` mode, each on a fresh in-memory database. Times depend on the machine, so nothing is saved.
- `JSONKEEPER_LOG=stdout npm start` prints every query the hook sees.
- `test/policy.test.js` replays the saved hook logs against `manifest/webus.policy.json`: nothing in the clean app breaks the manifest's purposes, and every bug except `consent` does. `consent` changes no fields; JSONKeeper's consent check covers it.
- `test/context.test.js` runs in `enforce` mode. It covers:
  - transient-user cookies and logged-in users;
  - the 403 consent banner flow, including grant and withdraw;
  - the `consent` bug's forged cookie being ignored;
  - the context surviving `await` and cursor iteration;
  - two users' concurrent requests staying apart.
- `npm run check:syntax` checks that the app parses with Esprima 4.0.1, the static analyzer's parser. So: no `?.`, `??`, object spread or rest destructuring.

## Endpoints (clean app)

| Endpoint | Input | Reads | Writes |
| --- | --- | --- | --- |
| `GET /tickets/schedules` | — | schedules.destination, date | — |
| `POST /tickets/buy_ticket` | name, e_mail, credit_card, destination, schedule | — | tickets.* |
| `GET /tickets/purchase_history?name=` | name | tickets.name, destination, date | — |
| `POST /tickets/update` | id + any of name, destination, schedule | — | tickets.name, destination, date |
| `POST /newsletter/subscribe` | e_mail | — | newsletter.e_mail |

`POST /tickets/update` is not in the paper's Webus. It was added to host the Appendix B case. Request values must be strings, so `{"$ne": null}` or `?name[$ne]=x` gets a 400.

## Manifest

`manifest/webus.manifest` declares Webus's personal data, where it lives, its purposes and lawful bases, and the purpose of each endpoint. `manifest/webus.policy.json` is built from it by the Parser (`cd ../../Parser && npm run webus`); rebuild it after any edit, or the Parser's tests fail. `GET /` serves a static page and touches no data, so it is not declared. Fields that are not personal (`_id`, the schedules' `destination` and `date`) are declared too, as non-personal data items, so every stored path is accounted for.

## Bug flags

`WEBUS_BUGS` takes any subset of these, comma-separated. An unknown name stops the app at startup.

| Flag | Paper | What changes |
| --- | --- | --- |
| `promo` | Ex 1 | `subscribe` also reads the subscriber's tickets (e_mail, date) and returns `frequentTraveler` (10+ tickets) |
| `travelers` | Ex 2 | `buy_ticket` pushes the buyer's name onto `schedules.travelers`; `GET /tickets/schedules` returns full rows |
| `inject` | Ex 3 | `subscribe` passes `e_mail` into promo's query unchecked, so `{"$ne": null}` matches every ticket. Turns `promo` on |
| `massassign` | App. B | `POST /tickets/update` does `$set` with every field in the body except `id` |
| `consent` | Ex 4 | `subscribe` records consent only in a `consent` cookie (base64 JSON `{uuid, purpose}`, as RuleKeeper Manager uses); nothing server-side |

## Notes

- `db.js` is the only place that hands out collections, and controllers fetch them per request. JSONKeeper's proxy wraps them there, and `app.js` mounts its context middleware after the body parsers. `seed.js` uses the raw database, so seeding stays out of the proxy.
- The promo cutoff is ported literally as `new Date(2020)` (2020 ms after 1970, so every ticket matches). To switch to a real 2020 cutoff, change `PROMO_SINCE` in `controllers/newsletter.js`.
- Seed data: Joao has 10 tickets from 2025. Ana has 10, two of them from 2019, so she is a frequent traveler only under the literal cutoff. Rui has one upcoming trip. Beatriz has 3 trips in 2025 and an upcoming one to Coimbra. Tiago has no tickets: he is a transient user known only by his cookie. Every ticket has an `e_mail`, and `credit_card` is stored as a string.
- Consents: `consents` uses RuleKeeper Manager's shape `{ cookie, dataSubject, purposes }`, with `dataSubject` set to the owner's `e_mail`. Each user made a different choice: Joao `newsletter` + `marketing`, Ana nothing, Rui no record, Beatriz `newsletter` only, Tiago `newsletter` by cookie. The app itself never reads this collection: JSONKeeper does, for the consent gate and the lawfulness check. The purpose names match the manifest.
- `npm test` also runs one attack per bug after the normal flow. In the clean app these are rejected or have no effect; with the matching flag they get through. One example: `{"e_mail": {"$ne": null}}` on subscribe gets a 400 normally and matches every ticket under `inject`.

