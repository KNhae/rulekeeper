# JSONKeeper

RuleKeeper's GDPR checks for apps that use the official `mongodb` driver instead of Mongoose. Without a schema to read, JSONKeeper works out which fields each query touches from the query itself and from the documents that come back.

Done so far:
- **Step 2:** the driver hook, which logs the fields each query touches.
- **Step 3:** the policy built from the manifest (`lib/policy.js`).
- **Step 4:** request context and consent.

The data checks (step 5) are next.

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
- **Not yet covered.** The gate checks the *requester's* consent. Checking the consent of the *owners* of the data a query touches, which may be other people, is step 5's lawfulness check. It will use `ConsentStore.purposesOfSubjects`.

`JSONKEEPER_LOG=stdout` prints every entry; any other value is a file path that entries are appended to as JSON lines. `jsonkeeper.events.on('query', fn)` gets them in code.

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

`npm test` runs the unit tests for path and query extraction. The end-to-end tests are in `Use Cases/webus-json/test/hook.test.js`.
