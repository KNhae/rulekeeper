# Evaluation question 1: which GDPR provisions the manifest can express

Can a manifest written in JSON key paths, with no Mongoose schema to lean on, express real-world GDPR policies? This table takes each provision that bears on an app's data and gives:
- the manifest statement that expresses it;
- the Webus example (from `manifest/webus.manifest`);
- what JSONKeeper does with it at runtime.

`eval/coverage.md` shows that the Webus manifest maps every JSON path and route of the app. This file shows what those statements mean in GDPR terms, and what they cannot say.

**Status**
- **Enforced:** expressed in the manifest and checked on every query.
- **Declared:** expressed in the manifest and validated by the Parser, but taken on trust at runtime.
- **Not expressible:** the manifest has no statement for it.

## Provisions

| GDPR | Requires | Manifest statement | Webus example | At runtime | Status |
| --- | --- | --- | --- | --- | --- |
| Art. 4(1) personal data | Know which data relates to an identifiable person | `personal-data-item(item)` + `map-data(item, collection, path)` | `map-data(credit_card, tickets, credit_card)`, `map-data(traveler_names, schedules, travelers[])` | Every path a query touches is mapped to its data item (`policy.dataAt`) | Enforced |
| Art. 4(1), Recital 26 | Data that identifies no one is outside the GDPR | `data-item(item)` + `map-data` for non-personal fields | `map-data(record_id, tickets, _id)`, `map-data(route_destination, schedules, destination)` | Ignored by the checks; listed so the mapping is complete | Enforced |
| Art. 4(1) data subject | Know whose data it is | `data-ownership(collection, owner path)` | `data-ownership(tickets, e_mail)`, `data-ownership(schedules, travelers[])` | Owners found in written, matched and returned documents; consent looked up per owner | Enforced |
| Art. 4(2) processing | Collection, storage, consultation, use, erasure... are all processing | Implicit: every operation on a mapped path | — | Reads, writes, filters, counts, `distinct`, aggregation and deletes are all checked. Matching on a field counts as using it | Enforced |
| Art. 5(1)(b) purpose limitation | Data collected for specified purposes, not used for others | `purpose(p)`, `collected-for-new(p, [items])`, `operation(o)`, `map-operation(o, METHOD /route)`, `executed-for(o, p)` | `collected-for-new(ticket_sales, [..., credit_card, ...])`, `executed-for(subscribe, newsletter)` | Check 1: every personal item must be collected for the operation's purpose. Blocks the promo, overbooking and raw-payload bugs | Enforced |
| Art. 5(1)(c) data minimisation | Only the data a purpose needs | `max-personal-data(p, [items])` (defaults to what `p` collects) | No explicit rule: `ticket_management` collects less than `ticket_sales` (no card, no e-mail) | Check 2: every personal item must be within the purpose's maximum data | Enforced |
| Art. 6(1)(a) consent | Processing based on consent needs the person's consent | `lawfulness-base(p, consent)` | `lawfulness-base(newsletter, consent)` | Check 3: every owner of the data must have consented. The consent gate asks the requester before the app runs | Enforced |
| Art. 6(1)(b)–(f) other bases | A contract, legal obligation, vital interest, public task or legitimate interest | `lawfulness-base(p, contract \| legal-obligation \| vital-interests \| public-task \| legitimate-interests)` | `lawfulness-base(ticket_sales, contract)`, `lawfulness-base(browsing, legitimate-interests)` | Accepted as declared. Nothing checks that a contract exists or that a legitimate-interests balancing test was done | Declared |
| Art. 7(1) demonstrating consent | The controller can show the person consented | Consent records `{cookie, dataSubject, purposes}`, kept by JSONKeeper | Seeded: Joao `newsletter` + `marketing`, Ana nothing | Records who consented to what, but not when, to which wording, or how: not enough to demonstrate consent on its own | Declared |
| Art. 7(3) withdrawing consent | As easy to withdraw as to give | — (consent endpoint) | `DELETE /jsonkeeper/consent {purpose}` | The next request that needs that consent is blocked | Enforced |
| Art. 4(11), Recital 32 valid consent | A clear affirmative act, not assumed | — (consent gate and banner) | "I agree" on the home page's banner | Consent exists only on the server; a cookie claiming consent is ignored (paper Ex. 4) | Enforced |
| Art. 5(1)(a) transparency, Art. 13 | Tell the person what is processed and why | Purposes and their data items | The banner names the purpose and its data (`newsletter`: `email`) | Partly: the controller, retention and recipients are not in the manifest | Declared |
| Art. 5(1)(f) confidentiality | No unauthorised processing | `rbac-role`, `principal`, `role-operations` (RuleKeeper's access control) | Not used: Webus has no logins | JSONKeeper parses these rules but does not enforce them. Per-record access (whose tickets) is not expressible in RuleKeeper's language either | Declared |
| Art. 4(7)–(8), Art. 28 controller and processor | Who is responsible for the processing | `entity`, `gdpr-roles`, `principal-represents` | Not used | Parsed, not enforced | Declared |
| Art. 30 records of processing | Purposes, categories of data and data subjects, recipients, transfers, retention, security | The manifest as a whole | — | Covers purposes and categories of personal data. Recipients, transfers, retention and security measures are not in the manifest | Declared |
| Art. 5(1)(d) accuracy | Keep data accurate and up to date | — | — | — | Not expressible |
| Art. 5(1)(e) storage limitation | Keep data no longer than needed | — | — | No retention periods | Not expressible |
| Art. 8 children's consent | Parental consent under the age threshold | — | — | — | Not expressible |
| Art. 9 special categories | Health, biometric and similar data need explicit consent or another Art. 9(2) condition | — | — | Data items have no category. A purpose with `consent` as its basis comes close, but cannot require *explicit* consent or the other Art. 9(2) conditions | Not expressible |
| Art. 15–22 data subjects' rights | Access, rectification, erasure, portability, objection | — | — | Not handled. The manifest already says where each person's data is (`map-data` + `data-ownership`), which is what a tool for these rights would need | Not expressible |
| Art. 44–49 international transfers | Transfers outside the EU need safeguards | — | — | — | Not expressible |

## Summary

| Status | Provisions |
| --- | --- |
| Enforced | 9: personal data (Art. 4(1)) and non-personal data (Recital 26), data subjects, processing (Art. 4(2)), purpose limitation (Art. 5(1)(b)), minimisation (Art. 5(1)(c)), consent as a basis (Art. 6(1)(a)), withdrawal (Art. 7(3)), valid consent (Art. 4(11)) |
| Declared | 6: other lawful bases (Art. 6(1)(b)–(f)), demonstrating consent (Art. 7(1)), transparency (Art. 5(1)(a), 13), role-based access control (Art. 5(1)(f)), controller and processor roles (Art. 4(7)–(8), 28), records of processing (Art. 30) |
| Not expressible | 6: accuracy, storage limitation, children's consent, special categories, data subjects' rights, international transfers |

The manifest expresses and enforces the provisions RuleKeeper's paper targets: purpose limitation, data minimisation and lawfulness of processing (Figure 7), plus consent. The rest of the GDPR is outside it: retention, special categories and data subjects' rights. RuleKeeper's language has the same limits. The only gap that is ours alone is role-based access control: RuleKeeper enforces it, and JSONKeeper only parses it.

## What JSON paths add over Mongoose schemas

RuleKeeper located personal data by table and column, using Mongoose's schema. With the plain driver there is no schema, so the manifest locates data by JSON path instead. This is what that has to handle, and how:

| JSON feature | How the manifest and JSONKeeper handle it | Shown in |
| --- | --- | --- |
| Nested fields | Dot paths: `customer.email`, `payment.card` | Parser tests (`Parser/test/manifest.test.ts`) |
| Arrays of values | `[]` after the field: `travelers[]` | Webus `schedules.travelers[]` |
| Arrays of documents | `items[].card`; `items.0.card`, `items.$.card` and `items.$[e].card` in queries all normalize to it | Parser and JSONKeeper unit tests |
| One data item in several stores | Several `map-data` rules for one item | Webus `email` in `tickets.e_mail` and `newsletter.e_mail` |
| Owner held in an array | `data-ownership(schedules, travelers[])`: every element is an owner | Webus `schedules` |
| Fields missing from some documents | A mapping applies wherever its path exists; a document without it is fine | Schemaless by design |
| A subdocument read or written whole | A path covers what is below and above it: reading `payment` touches `payment.card` | `jsonkeeper/lib/policy.js` |
| Whole-document deletes | `*` touches every item mapped in the collection | `jsonkeeper/lib/policy.js` |
| Query operators where data was expected | Reported as injection; an owner value like `{"$ne": null}` identifies no one, so the query is blocked | Webus `inject` (paper Ex. 3) |

Webus's own documents are almost flat. Nested paths and arrays of documents are shown by the tests, not by this app.
