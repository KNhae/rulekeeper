# JSONKeeper

RuleKeeper's GDPR checks for apps that use the official `mongodb` driver instead of Mongoose. Without a schema to read, JSONKeeper works out which fields each query touches from the query itself and from the documents that come back.

This is step 2: the driver hook. It logs and does not block anything yet.

## Use

```js
const jsonkeeper = require('jsonkeeper');

// Where the app hands out collections:
const tickets = jsonkeeper.wrapCollection(db.collection('tickets'));

// In Express, after the body parsers:
app.use(jsonkeeper.middleware());
```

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
- **Request context.** `AsyncLocalStorage`, started by `middleware()`. It must come after the body parsers, because body-parser finishes in a stream callback that drops the context.
- **Injection source** compares operator objects with the request input by canonical JSON (sorted keys), so a copied object still matches.

## Tests

`npm test` runs the unit tests for path and query extraction. The end-to-end tests are in `Use Cases/webus-json/test/hook.test.js`.
