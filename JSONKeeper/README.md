# JSONKeeper

RuleKeeper's GDPR checks for apps that use the official `mongodb` driver instead of Mongoose. Without a schema to read, JSONKeeper works out which fields each query touches from the query itself and from the documents that come back.

It has four parts, built in this order (the "step" numbers below and in code comments refer to them; step 1 was porting Webus to the driver):
- **Step 2:** the driver hook, which logs the fields each query touches (`lib/hook.js`, `lib/extract.js`, `lib/paths.js`).
- **Step 3:** the policy built from the manifest (`lib/policy.js`).
- **Step 4:** request context and consent (`lib/context.js`, `lib/consent.js`, `lib/keeper.js`).
- **Step 5:** the compliance checks on every query (`lib/checks.js`).

See the [top-level README](../README.md) for why it exists and how to reproduce our results.

## Use

```js
const jsonkeeper = require('jsonkeeper');

// Where the app hands out collections:
const tickets = jsonkeeper.wrapCollection(db.collection('tickets'));

// Once for the app:
const keeper = jsonkeeper.create({
  policy: jsonkeeper.Policy.load('manifest/app.policy.json'),
  consents: () => db.collection('consents'),   // raw collection, not wrapped
  mode: 'enforce',                             // or 'log': record decisions, block nothing
  // identify: (req, res) => req.user && req.user.id,   // optional: logged-in users
});

// In Express, after cookie-parser and the body parsers:
app.use(keeper.consentEndpoint());   // GET / POST / DELETE /jsonkeeper/consent  { purpose }
app.use(keeper.middleware());        // context + consent gate
// ... routers ...
app.use(keeper.errorHandler());      // JSONKeeperViolation -> 403
```

## Request context and consent (step 4)

- **Context.** `AsyncLocalStorage`, replacing RuleKeeper's `request-context`. Each request runs inside `als.run(ctx, next)`, and the hook reads the store, so the context carries through `await` and cursor iteration. `jsonkeeper.currentRequest()` returns `{ user, operation, internal }`.
- **Operation.** The manifest's routes are matched against the request before Express routes it, like RuleKeeper's `getMatchedRoute` (`GET /orders/:id` matches `/orders/42`). Inside a handler, Express's own `req.route` is used.
- **User.**
  - Logged-in users come from `identify(req, res)`. By default that is `req.user.id`, express-jwt's `req.payload.id` or `res.locals.rulekeeper.username`, the places RuleKeeper looked.
  - Anyone else is a transient user (paper, Section 3.3), known by a random-UUID `jsonkeeper` cookie that is issued on first contact.
  - Every query entry carries `user: { id, kind }`.
- **Consent store.** A `consents` collection in the app's own database, with RuleKeeper Manager's document shape `{ cookie, dataSubject, purposes }`. RuleKeeper keeps consent in a separate Manager service and syncs it over Socket.IO; keeping it in the app is a simplification that is enough for one app.
- **Consent gate** (RuleKeeper's `hooks/cookies.js`). If the operation's purpose has `consent` as its lawful basis and the requester has not consented to it, the request gets a 403 before the app runs:

  ```json
  {"error":"consent_required","operation":"POST /newsletter/subscribe","purpose":"newsletter","data":["email"],"consent":"/jsonkeeper/consent"}
  ```

  The client shows a banner, `POST`s `{ purpose }` to the consent endpoint, and retries. Consent is only what the server recorded; a client cookie claiming consent is ignored.
- **Decisions.** Every allow/block, grant and withdrawal is emitted as a `decision` event. With `JSONKEEPER_LOG` set it is also written to the log with `"type":"decision"`. In `log` mode, blocks are recorded but not enforced.
- **Requester vs. owners.** The gate checks the *requester's* consent. Step 5's lawfulness check covers the *owners* of the data a query touches, who may be other people.

`JSONKEEPER_LOG=stdout` prints every entry; any other value is a file path that entries are appended to as JSON lines. `jsonkeeper.events.on('query', fn)` gets them in code.

## Compliance checks (step 5)

Every query a request sends through a wrapped collection is checked against the policy. Queries inside `runInternal`, and queries outside a request, are not checked.

**The rules.** RuleKeeper's three Rego rules (paper, Figure 7), ported to plain JavaScript in `lib/checks.js`. P is the set of the operation's purposes.

| Check | Rule | Example |
| --- | --- | --- |
| `undeclared` | An operation missing from the manifest may not touch personal data. | `GET /admin/export` reading `tickets` |
| `purpose` | Each personal data item touched is collected for some p in P (Figure 7, condition 1). | `traveler_names` for `browsing` |
| `minimization` | That p's maximum data includes the item (condition 2). | |
| `lawfulness` | If every purpose that justifies an item rests on consent, every owner of the data consented to one of them (condition 3). Contract, legitimate interests and legal obligation need no consent. | Ana's e-mail for `newsletter` |

A path that maps to no personal data item (`_id`, `schedules.destination`) is always allowed.

**Why plain JavaScript and not OPA.** RuleKeeper compiles Rego to WebAssembly and evaluates it with `@open-policy-agent/opa-wasm`, with the policy data synced from the Manager. Our policy is already a JSON object from our Parser, the rules are three set lookups, and the hook has to fetch owners and consent itself anyway. JavaScript keeps one language, needs no `.rego` build step, and lets the tests call the rules directly. The cost is that the rules are no longer a separate declarative file. They all live in `lib/checks.js`.

**What counts as processing.** Every path a query reads, writes, filters on, or computes with (`aggregate`). A filter-only field counts too. Matching on a field is "use" under GDPR Art. 4(2), and a filter on other people's e-mails reveals whether they exist even when nothing comes back. So `countDocuments({ e_mail })` is checked like a read, and promo's ticket query is blocked because it filters on `date` (`trip_date`) for the `newsletter` purpose.

**When checks run.**

| Point | Checks | Owners from |
| --- | --- | --- |
| Before any query is sent | `undeclared`, `purpose`, `minimization` on what the query names (filter, written fields, pipeline). Synchronous, so `find()` throws before a cursor exists. | n/a |
| Before a write is sent | All four | Inserts: the document. Updates and deletes: an internal `find` with the same filter, projecting only the owner path. Plus any new owner value written with `$set`. |
| Before each read result reaches the app (`toArray`, `next`, `for await`, `forEach`, `findOne`, `findOneAnd*`) | All four | The returned documents. If the owner path was projected away, the documents are looked up by `_id` (not for `aggregate`, whose `_id` may be a group key). |

An owner value that identifies nobody, such as a missing field or an injected `{"$ne": null}`, fails lawfulness when consent is needed. Ex 3's insert is blocked this way.

**Transient users' consent.** This is a port of RuleKeeper's `anonymous_requests` hook. When a transient user inserts a document whose owner has no consent record, their cookie's record is linked to that owner (`dataSubject`), if it isn't linked yet. Without this, a visitor who consents and then subscribes would be blocked, because the consent is filed under a cookie and the newsletter entry under an e-mail. Nothing proves the e-mail is the visitor's own, since Webus has no login. RuleKeeper has the same gap, and a real app would confirm the address (double opt-in).

**How blocking works.**
- In `enforce` mode, a block throws `JSONKeeperViolation` (status 403) before the write runs or before the read result is returned.
- If the app passes the error to `next()`, `keeper.errorHandler()` turns it into a 403.
- Many apps catch database errors and answer 400 or 500 themselves, and Webus does. So the violation is also kept on the request, and whatever the app sends afterwards is replaced by the 403. App code can't turn a violation into a success.

  ```json
  {"error":"jsonkeeper_violation","check":"purpose","operation":"GET /tickets/schedules","collection":"schedules","method":"find","reason":"traveler_names is not collected for browsing"}
  ```

- Checks block **queries, not requests**. Queries that already ran stay done. For example, promo's newsletter insert is lawful and stays, while the ticket query after it is blocked. Making a request atomic would need transactions.
- In `log` mode, blocks are recorded and nothing is stopped.

**Decisions.** Every block is a `decision` event (`check`, `reason`, `operation`, `user`, `collection`, `method`, `phase`, `items`). Each query that touches personal data and passes gets one `allow` decision with its items. Blocks for lawfulness log how many owners lacked consent, not who they are. The query's log entry also gets `"blocked": "<check>"`.

**Not covered.**
- RuleKeeper's role-based checks (`access_control.js`, `data_transfer.js`, `data_ownership.js`): Webus has no roles.
- `stream()` cursors.
- Collections that `$lookup` reads or that `$out`/`$merge` writes (noted in the entry).
- Upserts' owners, when they come only from the filter.
- Injection is flagged but doesn't block on its own. The data checks catch what an injected filter or value leads to.

## What is logged

One entry per query:

```json
{"operation":"POST /newsletter/subscribe","collection":"tickets","method":"find",
 "reads":["_id","credit_card","date","destination","e_mail","name"],"writes":[],"filterFields":["date","e_mail"],
 "operators":[{"where":"filter","path":"e_mail","ops":["$ne"],"source":"request"}, ...],"injection":["e_mail"]}
```

| Field | Meaning |
| --- | --- |
| `operation` | `METHOD /route` from the Express route handling the request (`/tickets/:id` stays a pattern). `null` outside a request. |
| `user` | `{ id, kind }`: the requester (`user` or `transient`). `null` outside a request or without `create()`. |
| `writes` | Inserted and replacement documents flattened to paths; for updates, the fields under each operator (`$set`, `$push`, `$inc`, ...). `*` for deletes and pipeline stages that rewrite the whole document. |
| `filterFields` | Fields the filter matches on, including inside `$and`/`$or`/`$nor`, `$elemMatch` and `$expr`. |
| `reads` | The union of paths across the documents returned. The server has already applied any projection, so these are the projected fields. |
| `pipelineFields` | `aggregate` and pipeline updates only: fields used in computations that may not appear in the output, such as a `$group` sum. |
| `operators` | Every operator object found in a filter or written document, with `source`: `request` if the same object is in `req.body`, `req.query` or `req.params`, `code` if the app wrote it, `unknown` outside a request. |
| `injection` | Paths whose operator came from the request: the NoSQL injection signature. |
| `internal` | `true` for queries run inside `jsonkeeper.runInternal(fn)` (RuleKeeper's `markAsInternalQuery`). |
| `blocked` | Step 5: the check that blocked the query (`undeclared`, `purpose`, `minimization`, `lawfulness`). |

Hooked methods: `insertOne`, `insertMany`, `find`, `findOne`, `updateOne`, `updateMany`, `findOneAndUpdate`, `findOneAndReplace`, `findOneAndDelete`, `replaceOne`, `deleteOne`, `deleteMany`, `countDocuments`, `distinct`, `aggregate`, `bulkWrite`. Everything else passes through.

## Paths

- Dots for nesting, `[]` for each array level: `items.0.card`, `items.$.card` and `items.$[elem].card` are all `items[].card`. An array of scalars is `travelers[]`.
- Only leaf paths are recorded. An empty array or object is recorded by its own path.
- BSON values (`ObjectId`, `Date`, ...) are leaves.
- An object with `$` keys where data was expected is not descended into. Its path is recorded and it goes to `operators`.

## Design notes

- **Cursors.** `find` and `aggregate` return cursors that fetch on demand. `toArray`, `next`, `tryNext`, `forEach` and `for await` are wrapped, and the entry is logged once the cursor is drained, closed or exited early. Builder methods (`project`, `sort`, ...) return the proxy, so chained calls are still seen. `stream()` is not inspected and the entry says so.
- **Reads depend on the data.** Only fields of documents that actually come back are seen. A query that matches nothing reads nothing, even if it would have returned `credit_card` for another user.
- **Request context.** `AsyncLocalStorage`, started by the middleware. It must come after the body parsers, because body-parser finishes in a stream callback that drops the context.
- **Injection source** compares operator objects with the request input by canonical JSON (sorted keys), so a copied object still matches.

## Tests

`npm test` runs the unit tests for path and query extraction, and `test/checks.test.js`. That file replays each Webus controller's queries, clean and with each bug flag, against in-memory collections under the real Webus policy. It needs no MongoDB. The end-to-end tests are in `Use Cases/webus-json/test/hook.test.js`.