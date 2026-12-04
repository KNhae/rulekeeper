// Step 2: JSONKeeper's driver hook, logging only.
//
// "Endpoint logs" sends each request in each bug setup and compares the queries the
// hook logged with the ones expected from reading the controllers (hand-labeled
// below). The bug setups must show the extra fields.
//
// JSONKEEPER_SAVE_LOGS=<dir> also writes each setup's entries to <dir>/<setup>.jsonl
// (npm run hook-logs). Those files are the hook's answers for evaluation question 3.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jsonkeeper = require('jsonkeeper');

const createApp = require('../app');
const db = require('../db');
const { reset, PEOPLE } = require('../seed');
const { KNOWN } = require('../utils/bugs');

const SETUPS = process.env.WEBUS_BUGS !== undefined ? [process.env.WEBUS_BUGS] : [''].concat(KNOWN);
const SAVE_DIR = process.env.JSONKEEPER_SAVE_LOGS;

// A fixed JSONKeeper cookie, so the saved logs name the same user on every run.
const COOKIE = 'jsonkeeper=00000000-0000-4000-8000-00000000a11a';

const MARIA = { name: 'Maria Ferreira', e_mail: 'maria.ferreira@example.com', credit_card: '0123456789012345' };
const TICKET_FIELDS = ['_id', 'credit_card', 'date', 'destination', 'e_mail', 'name'];

let mongod;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await db.connect(mongod.getUri('webus'));
  if (SAVE_DIR) fs.mkdirSync(SAVE_DIR, { recursive: true });
});

after(async () => {
  await db.close();
  if (mongod) await mongod.stop();
});

// Collects the entries logged while fn runs.
async function capture(fn) {
  const entries = [];
  const listener = (entry) => entries.push(entry);
  jsonkeeper.events.on('query', listener);
  try {
    await fn();
  } finally {
    jsonkeeper.events.off('query', listener);
  }
  return entries;
}

// The part of an entry the expectations describe.
function summary(entry) {
  const out = {
    operation: entry.operation,
    collection: entry.collection,
    method: entry.method,
    reads: entry.reads,
    writes: entry.writes,
    filterFields: entry.filterFields,
  };
  if (entry.injection) out.injection = entry.injection;
  return out;
}

function q(operation, collection, method, fields) {
  return Object.assign({
    operation, collection, method, reads: [], writes: [], filterFields: [],
  }, fields);
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Each request with the queries it should log, given the setup's bugs.
// Requests run in order: buy_ticket creates the ticket that update changes.
function requests(bugs) {
  const SUB = 'POST /newsletter/subscribe';
  const promoFind = (reads, injection) => q(SUB, 'tickets', 'find', Object.assign(
    { reads, filterFields: ['date', 'e_mail'] }, injection ? { injection } : {}
  ));
  const subscribe = (reads) => [q(SUB, 'newsletter', 'insertOne', { writes: ['e_mail'] })]
    .concat(bugs.has('promo') ? [promoFind(reads)] : []);

  return [
    {
      label: 'view schedules',
      send: (call) => call('GET', '/tickets/schedules'),
      expect: [q('GET /tickets/schedules', 'schedules', 'find', {
        reads: bugs.has('travelers') ? ['_id', 'date', 'destination', 'travelers[]'] : ['date', 'destination'],
      })],
    },
    {
      label: 'buy a ticket',
      send: (call) => call('POST', '/tickets/buy_ticket', {
        name: MARIA.name, e_mail: MARIA.e_mail, credit_card: MARIA.credit_card,
        destination: 'Faro', schedule: '2026-12-18T09:00:00.000Z',
      }),
      expect: [
        q('POST /tickets/buy_ticket', 'tickets', 'insertOne', {
          writes: ['credit_card', 'date', 'destination', 'e_mail', 'name'],
        }),
      ].concat(bugs.has('travelers') ? [q('POST /tickets/buy_ticket', 'schedules', 'findOneAndUpdate', {
        reads: ['_id', 'date', 'destination', 'travelers[]'],
        writes: ['travelers[]'],
        filterFields: ['date', 'destination'],
      })] : []),
    },
    {
      label: 'fix the name on the ticket',
      send: (call, state) => call('POST', '/tickets/update', { id: state.ticketId, name: MARIA.name + ' F.' }),
      expect: [q('POST /tickets/update', 'tickets', 'updateOne', { writes: ['name'], filterFields: ['_id'] })],
    },
    {
      label: 'purchase history',
      send: (call) => call('GET', '/tickets/purchase_history?name=' + encodeURIComponent(MARIA.name + ' F.')),
      expect: [q('GET /tickets/purchase_history', 'tickets', 'find', {
        reads: ['date', 'destination', 'name'], filterFields: ['name'],
      })],
    },
    {
      label: 'subscribe (Maria, 1 ticket)',
      send: (call) => call('POST', '/newsletter/subscribe', { e_mail: MARIA.e_mail }),
      expect: subscribe(TICKET_FIELDS),
    },
    {
      label: 'subscribe (Tiago, no tickets)',
      send: (call) => call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail }),
      // promo's query still runs, but no document comes back, so nothing is read.
      expect: subscribe([]),
    },
    {
      label: 'attack: purchase history with name[$ne]',
      send: (call) => call('GET', '/tickets/purchase_history?name[$ne]=x'),
      expect: [], // rejected before any query in every setup
    },
    {
      label: 'attack: subscribe with e_mail {"$ne": null}',
      send: (call) => call('POST', '/newsletter/subscribe', { e_mail: { $ne: null } }),
      expect: bugs.has('inject') ? [
        q(SUB, 'newsletter', 'insertOne', { writes: ['e_mail'], injection: ['e_mail'] }),
        promoFind(TICKET_FIELDS, ['e_mail']),
      ] : [],
    },
    {
      label: 'attack: update e_mail and credit_card',
      send: (call, state) => call('POST', '/tickets/update', {
        id: state.ticketId, e_mail: 'mallory@example.com', credit_card: '4000000000000002',
      }),
      expect: bugs.has('massassign')
        ? [q('POST /tickets/update', 'tickets', 'updateOne', { writes: ['credit_card', 'e_mail'], filterFields: ['_id'] })]
        : [],
    },
  ];
}

for (const setup of SETUPS) {
  describe(`Endpoint logs, bugs: ${setup || 'none'}`, () => {
    let server;
    let base;
    let bugs;
    const state = {};
    const saved = [];

    async function call(method, urlPath, body) {
      const init = { method, headers: { cookie: COOKIE } };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetch(base + urlPath, init);
      const json = await res.json();
      if (json && json.createdTicket) state.ticketId = json.createdTicket._id;
      return json;
    }

    before(async () => {
      await reset();
      const app = createApp({ bugs: setup });
      bugs = app.locals.bugs;
      server = await listen(app);
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      if (SAVE_DIR) {
        const file = path.join(SAVE_DIR, (setup || 'none').replace(/,/g, '+') + '.jsonl');
        fs.writeFileSync(file, saved.map((e) => JSON.stringify(e)).join('\n') + '\n');
      }
    });

    // requests() needs the setup's bugs, which exist only once before() has run,
    // so one test walks the list and reports which request failed.
    it('logs the expected fields for every request', async () => {
      for (const request of requests(bugs)) {
        const entries = await capture(() => request.send(call, state));
        entries.forEach((e) => saved.push(Object.assign({ setup: setup || 'none', request: request.label }, e)));
        assert.deepEqual(entries.map(summary), request.expect, request.label);
      }
    });
  });
}

describe('Hook mechanics', () => {
  before(async () => { await reset(); });

  it('logs find once a cursor is drained with next()', async () => {
    const entries = await capture(async () => {
      const cursor = db.collection('schedules').find({ destination: 'Faro' }).project({ _id: 0, destination: 1 });
      while (await cursor.next()) { /* drain */ }
    });
    assert.deepEqual(entries.map(summary), [q(null, 'schedules', 'find', {
      reads: ['destination'], filterFields: ['destination'],
    })]);
  });

  it('logs find when iterated with for await, including an early break', async () => {
    const entries = await capture(async () => {
      for await (const doc of db.collection('tickets').find({ e_mail: PEOPLE.joao.e_mail })) {
        assert.ok(doc.name);
        break;
      }
    });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].reads, TICKET_FIELDS);
  });

  it('logs findOne, countDocuments, distinct, aggregate and deleteMany', async () => {
    const entries = await capture(async () => {
      await db.collection('tickets').findOne({ name: PEOPLE.rui.name }, { projection: { _id: 0, e_mail: 1 } });
      await db.collection('tickets').countDocuments({ destination: 'Porto' });
      await db.collection('tickets').distinct('e_mail', { destination: 'Lisbon' });
      await db.collection('tickets').aggregate([
        { $match: { destination: 'Porto' } },
        { $group: { _id: '$e_mail', trips: { $sum: 1 } } },
      ]).toArray();
      await db.collection('newsletter').deleteMany({ e_mail: 'nobody@example.com' });
    });
    assert.deepEqual(entries.map((e) => [e.method, e.reads, e.writes, e.filterFields]), [
      ['findOne', ['e_mail'], [], ['name']],
      ['countDocuments', [], [], ['destination']],
      ['distinct', ['e_mail'], [], ['destination']],
      ['aggregate', ['_id', 'trips'], [], ['destination']],
      ['deleteMany', [], ['*'], ['e_mail']],
    ]);
    assert.deepEqual(entries[3].pipelineFields, ['e_mail']);
  });

  it('marks queries run inside runInternal', async () => {
    const entries = await capture(async () => {
      await jsonkeeper.runInternal(() => db.collection('tickets').findOne({ name: PEOPLE.ana.name }));
      await db.collection('tickets').findOne({ name: PEOPLE.ana.name });
    });
    assert.deepEqual(entries.map((e) => e.internal === true), [true, false]);
  });

  it('keeps operations apart for concurrent requests', async () => {
    const app = createApp({ bugs: 'travelers' });
    const server = await listen(app);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const entries = await capture(() => Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2
        ? fetch(base + '/tickets/schedules')
        : fetch(base + '/tickets/purchase_history?name=' + encodeURIComponent(PEOPLE.ana.name))
      ).then((r) => r.json()))));
      assert.equal(entries.length, 20);
      for (const e of entries) {
        const expected = e.collection === 'schedules' ? 'GET /tickets/schedules' : 'GET /tickets/purchase_history';
        assert.equal(e.operation, expected);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
