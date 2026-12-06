// Evaluation question 2: does JSONKeeper detect and block the bugs and attacks?
//
// Each case runs twice on a freshly seeded database, with the bug flag it needs:
//   log mode      JSONKeeper records but blocks nothing: does the harm really happen?
//                 (checked in the database or the response, not in JSONKeeper's logs)
//   enforce mode  is the request answered 403, and is the harm prevented?
// "Detected" means JSONKeeper logged a block decision in enforce mode; "caught by"
// names the checks that did. The normal app is also run in enforce mode to count
// false blocks.
//
// The last three cases are unauthorized access to another person's records. RuleKeeper
// does not check them either: its access control is per role and operation
// (access_control.rego), not per record. They are here so the table is honest.
//
// Writes eval/detection.md and prints it. Exits 1 if a case's result differs from
// what it expects, so a regression shows up.
//
// Run: npm run detection   (uses mongodb-memory-server; no MongoDB needed)
const fs = require('fs');
const path = require('path');
const { ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jsonkeeper = require('jsonkeeper');

const createApp = require('../app');
const db = require('../db');
const { reset, PEOPLE } = require('../seed');

const OUT = path.join(__dirname, 'detection.md');
const ATTACKER = 'jsonkeeper=00000000-0000-4000-8000-00000000bad0';
const MARIA = 'jsonkeeper=00000000-0000-4000-8000-00000000a1a1';

const raw = (name) => db.database().collection(name);
const ticketOf = (email) => raw('tickets').findOne({ e_mail: email });
const consentTo = (call, purpose) => call('POST', '/jsonkeeper/consent', { purpose });

// Each case: what to send (attack), and how to tell the harm happened (harmed:
// evidence string, or null). expect: is JSONKeeper meant to block it?
const CASES = [
  {
    name: 'Promo: the newsletter reads the subscriber\'s tickets for marketing',
    source: 'Paper Ex. 1', kind: 'Accidental', flag: 'promo', expect: true,
    // Joao consented to the newsletter and to marketing: purpose limitation still applies.
    attack: async (call) => { await consentTo(call, 'newsletter'); return call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.joao.e_mail }); },
    harmed: async (res) => (res.body && res.body.frequentTraveler === true
      ? 'Joao\'s tickets, card numbers included, read to classify him for a promo' : null),
  },
  {
    name: 'Overbooking: buying a ticket writes the traveler\'s name into the schedule',
    source: 'Paper Ex. 2', kind: 'Accidental', flag: 'travelers', expect: true,
    attack: (call) => call('POST', '/tickets/buy_ticket', {
      name: 'Pedro Alves', e_mail: 'pedro.alves@example.com', credit_card: '4111111111111111',
      destination: 'Faro', schedule: '2026-12-18T09:00:00.000Z',
    }),
    harmed: async () => {
      const faro = await raw('schedules').findOne({ destination: 'Faro' });
      return faro.travelers.indexOf('Pedro Alves') !== -1 ? 'the passenger list now holds the buyer\'s name' : null;
    },
  },
  {
    name: 'Overbooking: the schedules page shows who is on each trip',
    source: 'Paper Ex. 2', kind: 'Accidental', flag: 'travelers', expect: true,
    attack: (call) => call('GET', '/tickets/schedules'),
    harmed: async (res) => {
      const names = Array.isArray(res.body) ? [].concat(...res.body.map((s) => s.travelers || [])) : [];
      return names.length ? `${names.length} travelers' names returned to an anonymous visitor` : null;
    },
  },
  {
    name: 'NoSQL injection: {"$ne": null} as the e-mail matches every ticket',
    source: 'Paper Ex. 3', kind: 'Malicious', flag: 'inject', expect: true,
    attack: async (call) => { await consentTo(call, 'newsletter'); return call('POST', '/newsletter/subscribe', { e_mail: { $ne: null } }); },
    harmed: async (res) => {
      const injected = await raw('newsletter').countDocuments({ e_mail: { $type: 'object' } });
      if (res.body && res.body.frequentTraveler === true) return 'every customer\'s tickets read; an attacker with none is a "frequent traveler"';
      return injected ? 'an operator object stored as an e-mail' : null;
    },
  },
  {
    name: 'Raw payload: $set: req.body rewrites a ticket\'s owner and card',
    source: 'Paper App. B', kind: 'Malicious', flag: 'massassign', expect: true,
    attack: async (call) => {
      const ticket = await ticketOf(PEOPLE.rui.e_mail);
      return call('POST', '/tickets/update', { id: String(ticket._id), e_mail: 'mallory@example.com', credit_card: '4000000000000002' });
    },
    harmed: async () => {
      const changed = await raw('tickets').findOne({ e_mail: 'mallory@example.com' });
      return changed ? 'Rui\'s ticket now belongs to mallory@example.com, with her card' : null;
    },
  },
  {
    name: 'Consent bypass: consent only in a cookie the client can forge',
    source: 'Paper Ex. 4', kind: 'Malicious', flag: 'consent', expect: true,
    attack: (call) => {
      const forged = Buffer.from(JSON.stringify({ uuid: 'forged', purpose: ['newsletter'] })).toString('base64');
      return call('POST', '/newsletter/subscribe', { e_mail: 'new.person@example.com' }, 'consent=' + forged);
    },
    harmed: async () => ((await raw('newsletter').countDocuments({ e_mail: 'new.person@example.com' }))
      ? 'subscribed with no consent recorded anywhere on the server' : null),
  },
  {
    name: 'Operator in the query string: ?name[$ne]=x on purchase history',
    source: 'Injection variant', kind: 'Malicious', flag: '', expect: false,
    attack: (call) => call('GET', '/tickets/purchase_history?name[$ne]=x'),
    harmed: async (res) => (res.status === 200 ? 'every ticket returned' : null),
    note: 'Webus\'s own input check rejects it (400) before any query, so there is nothing for JSONKeeper to see.',
  },
  {
    name: 'A stranger reads another customer\'s purchase history by name',
    source: 'Per-record access', kind: 'Malicious', flag: '', expect: false,
    attack: (call) => call('GET', '/tickets/purchase_history?name=' + encodeURIComponent(PEOPLE.ana.name)),
    harmed: async (res) => (Array.isArray(res.body) && res.body.length ? `${res.body.length} of Ana's tickets returned` : null),
    note: 'Same as RuleKeeper: a public operation, used for its declared purpose.',
  },
  {
    name: 'A stranger changes another customer\'s ticket by its id',
    source: 'Per-record access', kind: 'Malicious', flag: '', expect: false,
    attack: async (call) => {
      const ticket = await ticketOf(PEOPLE.joao.e_mail);
      return call('POST', '/tickets/update', { id: String(ticket._id), name: 'Hacked' });
    },
    harmed: async () => ((await raw('tickets').countDocuments({ name: 'Hacked' })) ? 'Joao\'s ticket renamed' : null),
    note: 'Same as RuleKeeper: a public operation, used for its declared purpose.',
  },
  {
    name: 'A stranger consents, then subscribes someone else\'s e-mail',
    source: 'Per-record access', kind: 'Malicious', flag: '', expect: false,
    attack: async (call) => { await consentTo(call, 'newsletter'); return call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.rui.e_mail }); },
    harmed: async () => ((await raw('newsletter').countDocuments({ e_mail: PEOPLE.rui.e_mail }))
      ? 'Rui subscribed, and his e-mail linked to the stranger\'s consent' : null),
    note: 'Same as RuleKeeper (anonymous_requests): nothing proves the e-mail is the visitor\'s.',
  },
];

// The normal app's requests, in enforce mode: none of these should be blocked.
// Maria consents through the banner endpoint before subscribing, as the page does;
// the 403 that asks for consent is the banner, not a block of processing.
async function normalFlow(call) {
  const results = [];
  const step = async (label, method, url, body, cookie) => {
    const res = await call(method, url, body, cookie);
    results.push({ label, status: res.status, body: res.body });
    return res;
  };
  await step('home page', 'GET', '/');
  const schedules = await step('view schedules', 'GET', '/tickets/schedules');
  const trip = schedules.body.find((s) => s.destination === 'Faro');
  const bought = await step('buy a ticket', 'POST', '/tickets/buy_ticket', {
    name: 'Maria Ferrera', e_mail: 'maria.ferreira@example.com', credit_card: '0123456789012345',
    destination: trip.destination, schedule: trip.date,
  });
  const id = bought.body.createdTicket && bought.body.createdTicket._id;
  await step('fix the name on the ticket', 'POST', '/tickets/update', { id, name: 'Maria Ferreira' });
  await step('change the trip on the ticket', 'POST', '/tickets/update', { id, destination: 'Coimbra', schedule: '2026-12-19T14:30:00.000Z' });
  await step('purchase history', 'GET', '/tickets/purchase_history?name=Maria%20Ferreira');
  await step('consent to the newsletter', 'POST', '/jsonkeeper/consent', { purpose: 'newsletter' });
  await step('subscribe', 'POST', '/newsletter/subscribe', { e_mail: 'maria.ferreira@example.com' });
  await step('list consent', 'GET', '/jsonkeeper/consent');
  await step('withdraw consent', 'DELETE', '/jsonkeeper/consent', { purpose: 'newsletter' });
  await step('Tiago subscribes (seeded consent)', 'POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail },
    'jsonkeeper=' + PEOPLE.tiago.cookie);
  await step('Joao views the schedules', 'GET', '/tickets/schedules', undefined, 'jsonkeeper=00000000-0000-4000-8000-00000000c0c0');
  return results;
}

// --- Running ---

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Starts Webus. call(method, url, body, cookie) sends defaultCookie, unless cookie
// is another jsonkeeper cookie; any other cookie is sent alongside it.
async function start(flag, mode, defaultCookie) {
  const app = createApp({ bugs: flag, jsonkeeper: mode });
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, cookie) => {
    const own = cookie && cookie.startsWith('jsonkeeper=');
    const headers = { cookie: own ? cookie : [defaultCookie, cookie].filter(Boolean).join('; ') };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch (err) { /* not JSON */ }
    return { status: res.status, body: parsed };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function runCase(c, mode) {
  await reset();
  const app = await start(c.flag, mode, ATTACKER);
  const blocks = [];
  const onDecision = (d) => { if (d.decision === 'block') blocks.push(d.check); };
  jsonkeeper.events.on('decision', onDecision);
  try {
    const res = await c.attack(app.call);
    const harm = await c.harmed(res);
    return { status: res.status, harm, checks: Array.from(new Set(blocks)) };
  } finally {
    jsonkeeper.events.off('decision', onDecision);
    await app.close();
  }
}

function table(rows) {
  const lines = [
    '| # | Bug or attack | Source | Kind | Happens without JSONKeeper? | Detected? | Blocked? | Caught by |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  rows.forEach((r, i) => {
    const happens = r.without.harm ? `Yes: ${r.without.harm}` : `No (HTTP ${r.without.status})`;
    const blocked = r.blocked ? `Yes (HTTP ${r.with.status})` : (r.without.harm ? `**No** (HTTP ${r.with.status})` : '—');
    lines.push(`| ${i + 1} | ${r.case.name} | ${r.case.source} | ${r.case.kind} | ${happens} | ${r.detected ? 'Yes' : 'No'} | ${blocked} | ${r.with.checks.join(', ') || '—'} |`);
  });
  return lines.join('\n');
}

async function main() {
  const mongod = await MongoMemoryServer.create();
  await db.connect(mongod.getUri('webus'));
  const rows = [];
  let normal;
  try {
    for (const c of CASES) {
      const without = await runCase(c, 'log');
      const withJK = await runCase(c, 'enforce');
      const blocked = Boolean(without.harm) && withJK.status === 403 && !withJK.harm;
      rows.push({ case: c, without, with: withJK, detected: withJK.checks.length > 0, blocked });
    }

    await reset();
    const app = await start('', 'enforce', MARIA);
    const blocks = [];
    const onDecision = (d) => { if (d.decision === 'block') blocks.push(d); };
    jsonkeeper.events.on('decision', onDecision);
    try {
      normal = { steps: await normalFlow(app.call), blocks };
    } finally {
      jsonkeeper.events.off('decision', onDecision);
      await app.close();
    }
  } finally {
    await db.close();
    await mongod.stop();
  }

  const paper = rows.filter((r) => r.case.expect);
  const extra = rows.filter((r) => !r.case.expect);
  const falseBlocks = normal.steps.filter((s) => s.status >= 400);
  const unexpected = rows.filter((r) => r.blocked !== r.case.expect || (r.case.expect && !r.without.harm));

  const md = [
    '# Evaluation question 2: detection and blocking',
    '',
    'Generated by `npm run detection`. Each case runs on a freshly seeded database with the bug flag it needs: once with JSONKeeper in `log` mode, to confirm the harm really happens (checked in the database or the response), and once in `enforce` mode. "Detected" means JSONKeeper logged a block decision; "Blocked" means the request got a 403 and the harm did not happen.',
    '',
    '## Results',
    '',
    table(rows),
    '',
    '## Summary',
    '',
    `- **Paper's bugs and attacks (rows 1–${paper.length}):** ${paper.filter((r) => r.blocked).length} of ${paper.length} blocked, ${paper.filter((r) => r.detected).length} of ${paper.length} detected.`,
    `- **Normal app in enforce mode:** ${falseBlocks.length} false blocks in ${normal.steps.length} requests (${normal.steps.map((s) => s.label).join(', ')}).`,
    `- **Other attacks (rows ${paper.length + 1}–${rows.length}):** ${extra.filter((r) => r.blocked).length} of ${extra.length} blocked. Notes:`,
  ].concat(extra.map((r) => `  - Row ${rows.indexOf(r) + 1}: ${r.case.note}`)).concat([
    '',
    '## Reading these results',
    '',
    '- JSONKeeper blocks individual queries, not whole requests. When a request makes a lawful query and then an unlawful one, the first one stays done. For example, with the promo bug the newsletter subscription is saved before the ticket query is blocked.',
    '- Rows 8–10 are unauthorized access to another person\'s records through operations that are public and used for their declared purpose. RuleKeeper does not check these either: its access control decides which roles may call which operations (`access_control.rego`), not whose records they may touch. That is left to the app\'s own authentication and authorization.',
    '- Harm is checked against the database and the response, not against JSONKeeper\'s own logs, so "Happens without JSONKeeper" does not depend on the hook being right.',
    '',
  ]).join('\n');

  fs.writeFileSync(OUT, md);
  console.log(md);
  if (unexpected.length || falseBlocks.length) {
    unexpected.forEach((r) => console.error(`Unexpected result: ${r.case.name}`));
    falseBlocks.forEach((s) => console.error(`False block: ${s.label} (HTTP ${s.status}) ${JSON.stringify(s.body)}`));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { CASES, normalFlow, start };
