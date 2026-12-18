# JSONKeeper: RuleKeeper's GDPR checks for apps without Mongoose

This repository is a course project built on **RuleKeeper**, a GDPR compliance system for MERN web apps:

> Mafalda Ferreira, Tiago Brito, José Fragoso Santos, Nuno Santos. *RuleKeeper: GDPR-Aware Personal Data Compliance for Web Frameworks.* IEEE Symposium on Security and Privacy (S&P), 2023. DOI [10.1109/SP46215.2023.10179395](https://doi.org/10.1109/SP46215.2023.10179395)

We forked the authors' open-source prototype and added **JSONKeeper**, a port of RuleKeeper's runtime checks to apps that use the official `mongodb` driver with plain JSON documents instead of Mongoose. The original RuleKeeper code is kept as it was (see [Original RuleKeeper](#original-rulekeeper) below), so the two can be compared side by side.

## Why

RuleKeeper finds out where personal data lives from an app's **Mongoose schemas**, and it sees queries through **Mongoose hooks**. An app that talks to MongoDB through the official driver has neither, so RuleKeeper cannot check it at all. Many Node.js apps use the driver directly, and MongoDB's documents are often nested, contain arrays, and differ from one document to the next.

Our goal was to replicate what RuleKeeper does, no more, for those apps: the same manifest-driven checks (purpose limitation, data minimization, lawfulness and consent), without a schema.

## What we built

| Folder | Status | What it is |
| --- | --- | --- |
| [`JSONKeeper/`](JSONKeeper/) | **New** | The library. Wraps each driver collection in a Proxy, works out which JSON paths every query reads, writes and filters on, and runs RuleKeeper's checks on them. [README](JSONKeeper/README.md) |
| [`Use Cases/webus-json/`](Use%20Cases/webus-json/) | **New** | RuleKeeper's Webus example app, ported from Mongoose to the `mongodb` driver, with the paper's bugs and attacks behind flags, our manifest, tests and evaluation. [README](Use%20Cases/webus-json/README.md) |
| [`Parser/`](Parser/) | **Changed** | RuleKeeper's manifest parser, changed to map data to collections and JSON paths instead of tables and columns. It can still write RuleKeeper's original output with `--rulekeeper <dir>`. [README](Parser/README.md) |
| Everything else | Original | RuleKeeper's code as published, unchanged. |

**Key ideas:**
1. **The manifest replaces the schema.** RuleKeeper's manifest language is kept, but `map-data(item, collection, path)` points at a JSON path such as `payment.card` or `items[].card` instead of a table column.
2. **One name for the same data.** Array positions in queries (`items.0.card`, `items.$.card`, `items.$[x].card`) are all normalized to `items[].card`.
3. **Reading the query itself.** A Proxy around each collection extracts the fields from the filter, the update, the projection, the aggregation pipeline and the returned documents.
4. **Spotting injected operators.** A `$` operator object that also appears in the request input (body, URL or query string) is marked as coming from the request.
5. **Checking the data owners' consent.** Before a write, an internal query finds whose records it touches, and each owner's consent is checked.
6. **Log, then enforce.** In `log` mode JSONKeeper only records its decisions; in `enforce` mode a violation becomes an HTTP 403.

**Differences from RuleKeeper, by design:**
- The policy rules run as plain JavaScript (`JSONKeeper/lib/checks.js`) instead of OPA/Rego compiled to WebAssembly.
- Consent is kept in a `consents` collection in the app's database instead of a separate Manager service.
- Consent is asked for only when a purpose's lawful basis is `consent` (RuleKeeper's Rego also asks under `contract`).
- RuleKeeper's role-based access control is not ported: Webus has no roles.

## Reproducing our results

**Requirements:** Node.js **22.12 or later**, npm, and internet access the first time. **No MongoDB install is needed:** the tests use `mongodb-memory-server`, which downloads a MongoDB binary once (about 80 MB, 140 MB unpacked), caches it, and runs a temporary database in memory. `npm test` downloads it before the tests start. Newer npm versions may print `npm warn install-scripts … mongodb-memory-server` during `npm ci`; that is harmless, because the download happens in `npm test` instead.

```sh
git clone https://github.com/KNhae/rulekeeper.git
cd rulekeeper

# 1. The library
cd JSONKeeper && npm ci && npm test && cd ..

# 2. The manifest parser (also rebuilds the Webus policy from the manifest)
cd Parser && npm ci && npm test && npm run webus && cd ..

# 3. The Webus app: tests, then every evaluation
cd "Use Cases/webus-json"
npm ci
npm test                 # end-to-end tests (the first run downloads MongoDB)
npm run coverage         # Q1  -> eval/coverage.md
npm run detection        # Q2  -> eval/detection.md
npm run hook-logs        # Q3  -> eval/hook-logs/*.jsonl
npm run accuracy         # Q3  -> eval/accuracy.md
npm run decision-logs    #     -> eval/decisions/*.jsonl
npm run perf             # overhead, printed (machine-dependent, not saved)
cd ../..

git status               # should show no changes
```

Every generated file is committed. If the results reproduce, the commands above rewrite them with identical contents and `git status` shows nothing changed. Each `eval/*.md` file explains its method and how to read its numbers.

### Expected results

| Question | Result | Where |
| --- | --- | --- |
| **Q1. Can the manifest describe the app's data without a schema?** | 12 of 12 stored JSON paths mapped (7 personal, 5 declared non-personal); 0 undeclared routes touch personal data; each GDPR provision mapped to a manifest statement | [`coverage.md`](Use%20Cases/webus-json/eval/coverage.md), [`gdpr-mapping.md`](Use%20Cases/webus-json/eval/gdpr-mapping.md) (written by hand) |
| **Q2. Does it detect and block the paper's bugs and attacks?** | **6 of 6** blocked (paper Examples 1–4 and Appendix B, recreated in our port); **0 false blocks in 12** normal requests. 3 per-record access attacks are not blocked, and RuleKeeper does not block them either | [`detection.md`](Use%20Cases/webus-json/eval/detection.md) |
| **Q3. Does it see what each query touches?** | **44 of 44** queries matched our hand labels exactly; 131/131 field accesses observed. 91.6% recall against what a query *could* have read, because reads are only seen in documents that come back | [`accuracy.md`](Use%20Cases/webus-json/eval/accuracy.md) |
| **Overhead** | Under 0.2 ms added per request (about 1.4–1.9× a sub-millisecond baseline) | `npm run perf` |

Test counts at the time of submission: JSONKeeper 42, Parser 20, Webus 166, all passing.

**About the overhead numbers:**
- They were measured on an Apple M4 with the database in memory on the same machine, so the extra consent lookup costs almost nothing. With a database over a network it costs a round trip.
- They are **not a comparison with RuleKeeper.** We did not run RuleKeeper on the same setup. The RuleKeeper paper (Section 6) reports about 1.6 ms per query on different hardware, apps and methods.

### Running the demo

```sh
cd "Use Cases/webus-json"
JSONKEEPER_MODE=log npm run demo                       # clean app, decisions only logged
JSONKEEPER_MODE=enforce WEBUS_BUGS=inject npm run demo # promo + injection bugs, blocked
```

The demo starts Webus at http://localhost:3000 on a freshly seeded in-memory database. Set `JSONKEEPER_LOG=stdout` to print every query JSONKeeper sees. To run against your own MongoDB instead, see the [Webus README](Use%20Cases/webus-json/README.md).

## Limitations

- Evaluated on one app (our port of Webus); other apps need their own manifest and collection wraps.
- A field left out of the manifest is not checked. `npm run coverage` finds stored paths the manifest misses.
- Reads are seen only in documents that come back, and `stream()` cursors, `$lookup`, `$out` and `$merge` are not fully covered.
- Checks block individual **queries**, not whole requests: a lawful query that ran before a blocked one stays done.
- Like RuleKeeper, it does not stop one user from touching another user's records through a public operation used for its declared purpose. That is the app's own authorization job.

See the [JSONKeeper README](JSONKeeper/README.md) for details of what is and isn't covered.

---

## Original RuleKeeper

Everything below is the original README from the RuleKeeper authors, unchanged. It describes their prototype, which is still in this repository.

An open-source, prototype implementation of RuleKeeper, a GDPR-compliant consent management system designed for full-stack web development frameworks.
We use MERN (MongoDB, Express.js, React.js, and Node.js) as our demonstration target.

RuleKeeper operates in two phases: an offline phase and a runtime phase.
The offline phase takes place at development time and includes a code analysis tool.
The runtime phase is composed of a middleware and a manager service.
RuleKeeper also includes a parser to translate the GDPR manifest specified using our DSL to a JSON format.

In this repository you will find:

* The static analysis engine in **Static Analysis Engine/** (including the Webus graph in **Webus Graph/**);
* The middleware code in **RuleKeeper Middleware/**;
* The manager code in **RuleKeeper Manager/**;
* The parser code in **Parser/** (changed for JSONKeeper; see above);
* The material used for the usability tests in **Usability Tests/**;
* The use case applications in **Use Cases/** (`webus-json/` is ours; the others are the originals).
