# Parser (JSONKeeper fork)

RuleKeeper's manifest parser, changed for MongoDB documents. It reads a manifest and writes the **policy**: the lookup tables JSONKeeper's runtime checks use.

```sh
npm install
npm run webus                                      # Webus manifest -> webus.policy.json
npx ts-node index.ts -i <file.manifest> [-o <policy.json>] [--check]
npm test
```

Problems are printed as `file:line: error: ...`, every one in a single run, and the exit code is 1 when there are errors. No policy is written then.

## Changes from RuleKeeper

- `map-data(<data item>, <collection>, <path>)` and `data-ownership(<collection>, <owner path>)` take a collection and a document path instead of a table and column.
- **Paths** use dots, and `[]` after a field holding an array: `payment.card`, `items[].card`, `travelers[]`. This is the same form as JSONKeeper's logs. The tokenizer keeps `items[]` as one token; a list like `[a, b]` or `[]` is still a list.
- **Fields that may be missing:** a mapping applies wherever the field is present, and a document without it is fine. Fields that are not mapped are not personal data. A mapping also covers what is below it, so `payment` covers `payment.card`.
- **Comments** start with `#`.
- **Errors** carry line numbers. Typos in rule names, data items, purposes and lawful bases get a "did you mean". After a broken rule, parsing continues at the next one.
- **Cross-rule checks** (`Verifier.validate`):
  - *Errors:* unknown names; personal data with no `map-data`; a path mapped to two data items; a collection with personal data and no `data-ownership`; operations with no endpoint or no purpose; endpoints that are not `METHOD /route`; purposes with no lawful basis; maximum data that the purpose does not collect.
  - *Warnings:* purposes no operation uses; personal data collected for no purpose.
- **Lawful basis** must be one of GDPR Art. 6's six bases. Only `consent` sets `requiresConsent`. RuleKeeper's Rego also asks for consent under `contract`; JSONKeeper does not.

## Policy format

`Verifier.buildPolicy` produces:

| Key | Lookup |
| --- | --- |
| `locations` | collection → path → data item |
| `personalData` | which data items are personal |
| `dataPurposes` | data item → purposes it was collected for |
| `maxData` | purpose → the most data it may use (defaults to what it collects when there is no `max-personal-data`) |
| `operations` | `METHOD /route` → operation and its purposes |
| `purposes` | purpose → lawful basis and whether it requires consent |
| `owners` | collection → path of the owner's identifier |

JSONKeeper reads it with `jsonkeeper/lib/policy.js`. RuleKeeper's runtime and verifier JSON are still available with `--rulekeeper <dir>`. They keep RuleKeeper's key names, including `maximum-data`, which RuleKeeper's own Rego reads as `maximum_data`.
