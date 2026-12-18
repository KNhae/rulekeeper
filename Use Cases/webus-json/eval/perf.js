// Overhead: how much time JSONKeeper adds to a Webus request.
//
// Times three requests from the clean app (no bug flags) in three setups:
//   off      JSONKeeper removed: raw collections, no middleware
//   log      JSONKeeper records decisions, blocks nothing
//   enforce  JSONKeeper blocks violations
// Each setup runs in its own process on a freshly seeded in-memory MongoDB. Each request
// is sent N times in a row after 100 warm-up runs, and the whole thing is repeated ROUNDS
// times. Prints the median per request (median across rounds of each round's median).
//
// Times depend on the machine, so nothing is written to a file. The database runs in
// memory on the same machine, so the extra consent lookup costs almost nothing here; with
// a database over a network it costs a round trip.
//
// Run: npm run perf        (or: node eval/perf.js [N] [ROUNDS], default 500 3)
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const MODES = ['off', 'log', 'enforce'];
const MARIA = 'jsonkeeper=00000000-0000-4000-8000-00000000a1a1';

// --- Child: time one setup and print JSON ------------------------------------------
async function child(mode, n) {
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const db = require('../db');
  const { reset, PEOPLE } = require('../seed');

  const mongod = await MongoMemoryServer.create();
  await db.connect(mongod.getUri('webus'));
  await reset();

  let app;
  if (mode === 'off') {
    db.collection = (name) => db.database().collection(name); // no proxy
    app = express();
    app.locals.bugs = new Set();
    app.use(cookieParser());
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use('/', require('../routes'));
    app.use('/tickets', require('../routes/tickets'));
    app.use('/newsletter', require('../routes/newsletter'));
  } else {
    app = require('../app')({ bugs: '', jsonkeeper: mode });
  }
  const server = http.createServer(app).listen(0);
  const base = 'http://127.0.0.1:' + server.address().port;

  const requests = {
    'GET /tickets/schedules': () => fetch(base + '/tickets/schedules', { headers: { cookie: MARIA } }),
    'GET /tickets/purchase_history': () => fetch(base + '/tickets/purchase_history?name=Maria%20Ferreira',
      { headers: { cookie: MARIA } }),
    // Tiago has newsletter consent (seeded), so enforce mode lets it through.
    'POST /newsletter/subscribe': () => fetch(base + '/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'jsonkeeper=' + PEOPLE.tiago.cookie },
      body: JSON.stringify({ e_mail: PEOPLE.tiago.e_mail }),
    }),
  };

  const result = {};
  for (const label of Object.keys(requests)) {
    const send = requests[label];
    for (let i = 0; i < 100; i++) await (await send()).arrayBuffer(); // warm-up
    const times = [];
    for (let i = 0; i < n; i++) {
      const start = process.hrtime.bigint();
      const res = await send();
      await res.arrayBuffer();
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
      if (res.status !== 200) throw new Error(label + ' answered ' + res.status + ' in ' + mode + ' mode');
    }
    times.sort((a, b) => a - b);
    result[label] = times[Math.floor(n / 2)];
  }
  server.close();
  await db.close();
  await mongod.stop();
  process.stdout.write(JSON.stringify(result));
}

// --- Parent: run each setup ROUNDS times and print a table --------------------------
function parent(n, rounds) {
  const runs = {};
  MODES.forEach((mode) => { runs[mode] = []; });
  for (let r = 0; r < rounds; r++) {
    for (const mode of MODES) {
      const out = execFileSync(process.execPath, [__filename, '--child', mode, String(n)],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      runs[mode].push(JSON.parse(out.slice(out.lastIndexOf('{'))));
    }
  }
  const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const ms = (x) => x.toFixed(3) + ' ms';
  const labels = Object.keys(runs.off[0]);
  const lines = [
    `Median time per request (${n} requests x ${rounds} rounds per setup)`,
    '',
    '| Request | No JSONKeeper | Log mode | Enforce mode | Added (enforce) |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];
  for (const label of labels) {
    const m = {};
    MODES.forEach((mode) => { m[mode] = median(runs[mode].map((run) => run[label])); });
    const added = m.enforce - m.off;
    lines.push(`| ${label} | ${ms(m.off)} | ${ms(m.log)} | ${ms(m.enforce)} | +${ms(added)} (${(m.enforce / m.off).toFixed(2)}x) |`);
  }
  console.log(lines.join('\n'));
}

const args = process.argv.slice(2);
if (args[0] === '--child') {
  child(args[1], Number(args[2])).then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
} else {
  parent(Number(args[0] || 500), Number(args[1] || 3));
}
