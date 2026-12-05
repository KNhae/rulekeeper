// Evaluation question 3: when the app passes raw JSON to the driver, does the hook
// infer the right database accesses?
//
// Scores the saved hook logs (eval/hook-logs/<setup>.jsonl, written by
// npm run hook-logs) against the hand labels in eval/labels.js, two ways:
//   observed   what each query accessed in that run (the hook test's expectations)
//   potential  what each query could access whatever the data
// at three levels:
//   queries        the whole entry (operation, collection, method, every field set)
//   access pairs   (query, read|write|filter, field)
//   endpoint pairs distinct (operation, collection, access, personal data item):
//                  what the compliance checks reason about
// and the injection flags. Writes eval/accuracy.md and prints it.
//
// Run: npm run accuracy   (no MongoDB needed; regenerate the logs first if the hook changed)
const fs = require('fs');
const path = require('path');
const { Policy } = require('jsonkeeper/lib/policy');
const { labels } = require('../../../JSONKeeper/Use Cases/webus-json/eval/labels');
const { KNOWN, parseBugs } = require('../../../JSONKeeper/Use Cases/webus-json/utils/bugs');

const LOGS = path.join(__dirname, 'hook-logs');
const OUT = path.join(__dirname, 'accuracy.md');
const policy = Policy.load(path.join(__dirname, '../manifest/webus.policy.json'));
const SETUPS = ['none'].concat(KNOWN);
const KINDS = { reads: 'read', writes: 'write', filterFields: 'filter' };

function readLog(setup) {
  return fs.readFileSync(path.join(LOGS, setup + '.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
function sameEntry(log, label) {
  return log.operation === label.operation && log.collection === label.collection && log.method === label.method
    && same(log.reads, label.reads) && same(log.writes, label.writes) && same(log.filterFields, label.filterFields)
    && same(log.injection, label.injection);
}

// (query, kind, field) keys for one entry.
function accessPairs(prefix, entry) {
  const out = [];
  for (const key of Object.keys(KINDS)) (entry[key] || []).forEach((f) => out.push(`${prefix}|${KINDS[key]}|${f}`));
  return out;
}

// (operation, collection, kind, personal data item) keys for one entry.
function endpointPairs(entry) {
  const out = [];
  for (const key of Object.keys(KINDS)) {
    for (const item of policy.personalDataAt(entry.collection, entry[key] || [])) {
      out.push(`${entry.operation}|${entry.collection}|${KINDS[key]}|${item}`);
    }
  }
  return out;
}

function score(found, truth) {
  const f = new Set(found);
  const t = new Set(truth);
  const tp = Array.from(f).filter((k) => t.has(k)).length;
  return {
    tp, fp: f.size - tp, fn: t.size - tp, truth: t.size, found: f.size,
    precision: f.size ? tp / f.size : 1,
    recall: t.size ? tp / t.size : 1,
    missed: Array.from(t).filter((k) => !f.has(k)),
    extra: Array.from(f).filter((k) => !t.has(k)),
  };
}

const totals = {
  queries: { labeled: 0, logged: 0, exact: 0, operation: 0, mismatches: [] },
  access: { found: [], observed: [], potential: [] },
  endpoint: { found: new Set(), observed: new Set(), potential: new Set() },
  injection: { found: [], truth: [] },
  perSetup: [],
};

for (const setup of SETUPS) {
  const file = path.join(LOGS, setup + '.jsonl');
  if (!fs.existsSync(file)) { console.warn('missing ' + file + ' (run npm run hook-logs)'); continue; }
  const logs = readLog(setup);
  const bugs = parseBugs(setup === 'none' ? '' : setup);
  const row = { setup, labeled: 0, logged: logs.length, exact: 0 };

  for (const request of labels(bugs)) {
    const logged = logs.filter((e) => e.request === request.label);
    const expect = request.expect;
    const potential = request.potential || expect;
    row.labeled += expect.length;
    totals.queries.labeled += expect.length;
    totals.queries.logged += logged.length;

    const n = Math.max(logged.length, expect.length);
    for (let i = 0; i < n; i++) {
      const id = `${setup}|${request.label}|${i}`;
      const log = logged[i];
      const exp = expect[i];
      const pot = potential[i];
      if (log && exp && sameEntry(log, exp)) { row.exact++; totals.queries.exact++; }
      else totals.queries.mismatches.push(`${setup} / ${request.label} / query ${i + 1}`);
      if (log && exp && log.operation === exp.operation) totals.queries.operation++;

      if (log) {
        totals.access.found.push(...accessPairs(id, log));
        endpointPairs(log).forEach((k) => totals.endpoint.found.add(k));
        (log.injection || []).forEach((p) => totals.injection.found.push(`${id}|${p}`));
      }
      if (exp) {
        totals.access.observed.push(...accessPairs(id, exp));
        endpointPairs(exp).forEach((k) => totals.endpoint.observed.add(k));
        (exp.injection || []).forEach((p) => totals.injection.truth.push(`${id}|${p}`));
      }
      if (pot) {
        totals.access.potential.push(...accessPairs(id, pot));
        endpointPairs(pot).forEach((k) => totals.endpoint.potential.add(k));
      }
    }
  }
  totals.perSetup.push(row);
}

const pct = (x) => (100 * x).toFixed(1) + '%';
const fmt = (s) => `${s.tp}/${s.truth} found, ${s.fp} extra; precision ${pct(s.precision)}, recall ${pct(s.recall)}`;
const accessObserved = score(totals.access.found, totals.access.observed);
const accessPotential = score(totals.access.found, totals.access.potential);
const endpointObserved = score(totals.endpoint.found, totals.endpoint.observed);
const endpointPotential = score(totals.endpoint.found, totals.endpoint.potential);
const injection = score(totals.injection.found, totals.injection.truth);
const Q = totals.queries;

const lines = [];
lines.push('# Evaluation question 3: inferred database accesses');
lines.push('');
lines.push(`Generated by \`npm run accuracy\` from \`eval/hook-logs\` (${SETUPS.length} setups: no bugs and each bug flag) and the hand labels in \`eval/labels.js\`.`);
lines.push('');
lines.push('## Queries');
lines.push('');
lines.push('| Setup | Labeled | Logged | Exact match |');
lines.push('| --- | ---: | ---: | ---: |');
for (const r of totals.perSetup) lines.push(`| ${r.setup} | ${r.labeled} | ${r.logged} | ${r.exact} |`);
lines.push(`| **Total** | **${Q.labeled}** | **${Q.logged}** | **${Q.exact} (${pct(Q.labeled ? Q.exact / Q.labeled : 1)})** |`);
lines.push('');
lines.push(`Operation attributed correctly: ${Q.operation}/${Q.labeled} (${pct(Q.labeled ? Q.operation / Q.labeled : 1)}).`);
if (Q.mismatches.length) lines.push('', 'Mismatches: ' + Q.mismatches.join('; '));
lines.push('');
lines.push('## Accesses');
lines.push('');
lines.push('| Level | Against what was accessed (observed) | Against what could be accessed (potential) |');
lines.push('| --- | --- | --- |');
lines.push(`| Access pairs (query, read/write/filter, field) | ${fmt(accessObserved)} | ${fmt(accessPotential)} |`);
lines.push(`| Endpoint pairs (operation, collection, access, personal data item) | ${fmt(endpointObserved)} | ${fmt(endpointPotential)} |`);
lines.push(`| Injection flags (query, path) | ${fmt(injection)} | same |`);
lines.push('');
if (accessPotential.missed.length) {
  lines.push('Missed against potential (accesses that depend on the data):');
  lines.push('');
  const byQuery = {};
  accessPotential.missed.forEach((k) => {
    const parts = k.split('|');
    const query = parts.slice(0, 3).join(' / ');
    (byQuery[query] = byQuery[query] || []).push(parts[3] + ' ' + parts[4]);
  });
  Object.keys(byQuery).forEach((query) => lines.push(`- ${query}: ${byQuery[query].join(', ')}`));
  lines.push('');
}
if (endpointPotential.missed.length) {
  lines.push('Endpoint pairs missed against potential: ' + endpointPotential.missed.map((k) => '`' + k + '`').join(', ') + '.');
  lines.push('');
}
lines.push('## Reading these numbers');
lines.push('');
lines.push('- The observed scores are what `test/hook.test.js` asserts, so a passing hook test means 100%. They are only as independent as the labels: a label derived from the hook\'s own output would agree with it by construction. For the report, say how the labels in `eval/labels.js` were made.');
lines.push('- The potential scores show the hook\'s real limit. It sees reads only in documents that come back, so a query that matches nothing reads nothing, even if it could return personal data for other inputs. The compliance checks share this limit for reads, but not for filters. Promo\'s query is blocked by its filter on `date` before it runs, whatever it would have returned.');
lines.push('- Writes and filters come from the query itself, so they do not depend on the data.');
lines.push('- Endpoint pairs are counted once per run, across requests, so a miss in one request is hidden when another request of the same operation sees the same data. Tiago\'s promo query reads nothing, but Maria\'s, under the same operation, reads every ticket field. Per query, the potential recall above is the stricter number.');
lines.push('');

const md = lines.join('\n');
fs.writeFileSync(OUT, md);
console.log(md);
