// Evaluation question 1: does the manifest map all of the app's data, by JSON path,
// across its collections, with GDPR statements attached?
//
// Collects, from the running app rather than from the manifest:
//   stored paths   every JSON path in every document of the app's collections, after
//                  seeding and running the normal app's requests (eval/detection.js)
//   queried paths  every path the hook saw the clean app read, write or filter on
//                  (eval/hook-logs/none.jsonl)
//   routes         every route Express serves
// and checks that each is accounted for in manifest/webus.manifest:
//   a path is mapped to a data item (personal, or declared non-personal)
//   a route that touches data is a declared operation with a purpose
// It also lists the statements attached to each personal data item: purposes, lawful
// bases, maximum data and owner.
//
// Writes eval/coverage.md and prints it. Exits 1 if anything is unaccounted for.
//
// Run: npm run coverage   (uses mongodb-memory-server; no MongoDB needed)
const fs = require('fs');
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Policy } = require('jsonkeeper/lib/policy');
const { flattenDocument } = require('jsonkeeper/lib/paths');

const createApp = require('../app');
const db = require('../db');
const { reset } = require('../seed');
const { normalFlow, start } = require('./detection');

const OUT = path.join(__dirname, 'coverage.md');
const policy = Policy.load(path.join(__dirname, '../manifest/webus.policy.json'));
const HOOK_LOG = path.join(__dirname, 'hook-logs/none.jsonl');
const MARIA = 'jsonkeeper=00000000-0000-4000-8000-00000000a1a1';

// JSONKeeper's own store, not the app's data: it is read and written outside the hook,
// so the manifest does not govern it. Listed in coverage.md, not counted.
const JSONKEEPER_STORES = ['consents'];

// --- What the app actually has ---

async function storedPaths() {
  const out = new Map(); // "collection path" -> { collection, path }
  const database = db.database();
  for (const { name } of await database.listCollections().toArray()) {
    if (JSONKEEPER_STORES.indexOf(name) !== -1) continue;
    for (const doc of await database.collection(name).find({}).toArray()) {
      flattenDocument(doc).paths.forEach((p) => out.set(`${name} ${p}`, { collection: name, path: p }));
    }
  }
  return out;
}

function queriedPaths() {
  const out = new Map();
  fs.readFileSync(HOOK_LOG, 'utf8').split('\n').filter(Boolean).forEach((line) => {
    const e = JSON.parse(line);
    e.reads.concat(e.writes, e.filterFields).forEach((p) => out.set(`${e.collection} ${p}`, { collection: e.collection, path: p }));
  });
  return out;
}

// "METHOD /path" for every route, from Express's router stack (Express 4).
function routesOf(app) {
  const routes = [];
  const mountOf = (layer) => layer.regexp.source
    .replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/');
  for (const layer of app._router.stack) {
    if (layer.route) {
      Object.keys(layer.route.methods).forEach((m) => routes.push(`${m.toUpperCase()} ${layer.route.path}`));
    } else if (layer.handle && layer.handle.stack) {
      const base = mountOf(layer);
      for (const inner of layer.handle.stack) {
        if (!inner.route) continue;
        const sub = inner.route.path === '/' && base ? '' : inner.route.path;
        Object.keys(inner.route.methods).forEach((m) => routes.push(`${m.toUpperCase()} ${base + sub || '/'}`));
      }
    }
  }
  return routes;
}

// Operations the clean app ran that touched personal data, from the hook log.
function personalOperations() {
  const ops = new Set();
  fs.readFileSync(HOOK_LOG, 'utf8').split('\n').filter(Boolean).forEach((line) => {
    const e = JSON.parse(line);
    if (policy.personalDataAt(e.collection, e.reads.concat(e.writes, e.filterFields)).length) ops.add(e.operation);
  });
  return ops;
}

// --- Report ---

function describePath(p) {
  const items = policy.dataAt(p.collection, p.path);
  if (!items.length) return { status: 'unaccounted', items };
  const personal = items.filter((i) => policy.isPersonal(i));
  return { status: personal.length ? 'personal' : 'non-personal', items };
}

async function main() {
  const mongod = await MongoMemoryServer.create();
  await db.connect(mongod.getUri('webus'));
  let stored;
  let routes;
  try {
    await reset();
    const app = await start('', 'enforce', MARIA);
    try {
      await normalFlow(app.call);
    } finally {
      await app.close();
    }
    stored = await storedPaths();
    routes = routesOf(createApp());
  } finally {
    await db.close();
    await mongod.stop();
  }

  const queried = queriedPaths();
  const all = new Map(stored);
  queried.forEach((v, k) => all.set(k, v));
  const rows = Array.from(all.values())
    .sort((a, b) => (a.collection + ' ' + a.path).localeCompare(b.collection + ' ' + b.path))
    .map((p) => Object.assign({}, p, describePath(p), {
      stored: stored.has(`${p.collection} ${p.path}`),
      queried: queried.has(`${p.collection} ${p.path}`),
    }));
  const unaccounted = rows.filter((r) => r.status === 'unaccounted');
  const collections = Array.from(new Set(rows.map((r) => r.collection))).sort();

  const touching = personalOperations();
  const routeRows = routes.map((route) => {
    const op = policy.operation(route);
    const touches = touching.has(route);
    let status;
    if (op) status = 'declared';
    else status = touches ? 'undeclared, touches personal data' : 'no personal data';
    return { route, op, touches, status };
  });
  const badRoutes = routeRows.filter((r) => r.status.startsWith('undeclared'));

  const items = policy.data.personalData;
  const ownerOf = (item) => {
    const where = Object.keys(policy.data.locations).filter((c) => Object.values(policy.data.locations[c]).indexOf(item) !== -1);
    return where.map((c) => `${c}: \`${policy.ownerPath(c) || '—'}\``).join('; ');
  };
  const pathsOf = (item) => Object.keys(policy.data.locations)
    .flatMap((c) => Object.keys(policy.data.locations[c]).filter((p) => policy.data.locations[c][p] === item).map((p) => `\`${c}.${p}\``))
    .join(', ');
  const itemRows = items.map((item) => {
    const purposes = policy.purposesOfData(item);
    const bases = purposes.map((p) => `${p} (${(policy.lawfulBasis(p) || {}).base || '—'})`);
    const allowedBy = Object.keys(policy.data.maxData).filter((p) => policy.maxData(p).indexOf(item) !== -1);
    return { item, paths: pathsOf(item), purposes: bases.join(', ') || '—', allowedBy: allowedBy.join(', ') || '—', owner: ownerOf(item) };
  });
  const purposes = Object.keys(policy.data.maxData);
  const withBasis = purposes.filter((p) => policy.lawfulBasis(p));
  const owned = collections.filter((c) => policy.ownerPath(c));
  const withPersonal = collections.filter((c) => rows.some((r) => r.collection === c && r.status === 'personal'));
  const count = (s) => rows.filter((r) => r.status === s).length;

  const md = [
    '# Evaluation question 1: mapping the app\'s data with JSON paths',
    '',
    'Generated by `npm run coverage`. The paths and routes are collected from the running app, not from the manifest:',
    '',
    '- **Stored paths:** every JSON path in every document of Webus\'s collections, after seeding and running the normal app\'s requests.',
    '- **Queried paths:** every path the hook saw the clean app read, write or filter on (`eval/hook-logs/none.jsonl`).',
    '- **Routes:** every route Express serves.',
    '',
    'Each is then looked up in `manifest/webus.manifest`.',
    '',
    '## Summary',
    '',
    `- **JSON paths:** ${rows.length - unaccounted.length} of ${rows.length} mapped, across ${collections.length} collections (${collections.join(', ')}). ${count('personal')} personal, ${count('non-personal')} declared non-personal, ${unaccounted.length} unaccounted for.`,
    `- **Routes:** ${routeRows.filter((r) => r.op).length} declared operations; ${routeRows.filter((r) => r.status === 'no personal data').length} route(s) touch no personal data and need none; ${badRoutes.length} undeclared route(s) touch personal data.`,
    `- **Statements:** ${itemRows.filter((r) => r.purposes !== '—').length} of ${items.length} personal data items collected for a purpose; ${withBasis.length} of ${purposes.length} purposes have a lawful basis; ${owned.filter((c) => withPersonal.indexOf(c) !== -1).length} of ${withPersonal.length} collections with personal data have an owner path.`,
    `- **Not governed by the manifest:** ${JSONKEEPER_STORES.map((s) => '`' + s + '`').join(', ')}, JSONKeeper's own consent store, which it reads and writes outside the hook.`,
    '',
    '## JSON paths',
    '',
    '| Collection | Path | Data item | Personal? | Stored | Queried |',
    '| --- | --- | --- | --- | --- | --- |',
  ].concat(rows.map((r) => `| ${r.collection} | \`${r.path}\` | ${r.items.join(', ') || '**unaccounted**'} | ${r.status === 'personal' ? 'Yes' : (r.status === 'non-personal' ? 'No' : '—')} | ${r.stored ? 'Yes' : ''} | ${r.queried ? 'Yes' : ''} |`)).concat([
    '',
    '## Routes',
    '',
    '| Route | Operation | Purposes | Status |',
    '| --- | --- | --- | --- |',
  ]).concat(routeRows.map((r) => `| \`${r.route}\` | ${r.op ? r.op.operation : '—'} | ${r.op ? r.op.purposes.join(', ') : '—'} | ${r.status} |`)).concat([
    '',
    '## Statements attached to each personal data item',
    '',
    '| Data item | JSON paths | Collected for (lawful basis) | Within the maximum data of | Owner path |',
    '| --- | --- | --- | --- | --- |',
  ]).concat(itemRows.map((r) => `| ${r.item} | ${r.paths} | ${r.purposes} | ${r.allowedBy} | ${r.owner} |`)).concat([
    '',
    '## Reading these results',
    '',
    '- "Stored" paths come from the documents themselves, so a field the manifest forgot would show up as unaccounted even if no code queried it.',
    '- Only paths that exist in the data are seen. A field the app could write but never did in these runs (the raw-payload bug can write any field) is not listed; the manifest maps the app\'s intended data, and the runtime checks treat anything unmapped as non-personal.',
    '- Webus\'s documents are almost flat: `schedules.travelers[]` is the only array, and there are no nested subdocuments. Nested and array-of-document paths (`customer.email`, `payments[].card`) are covered by the Parser\'s tests and by `jsonkeeper/lib/paths.js`, not by this app.',
    '- The `_id` fields and the schedules\' `destination` and `date` are declared non-personal in the manifest: a random record id and a timetable do not identify anyone on their own.',
    '',
  ]).join('\n');

  fs.writeFileSync(OUT, md);
  console.log(md);
  if (unaccounted.length || badRoutes.length) {
    unaccounted.forEach((r) => console.error(`Unaccounted path: ${r.collection}.${r.path}`));
    badRoutes.forEach((r) => console.error(`Undeclared route touching personal data: ${r.route}`));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
