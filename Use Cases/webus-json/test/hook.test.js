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

const createApp = require('../../../JSONKeeper/Use Cases/webus-json/app');
const db = require('../../../JSONKeeper/Use Cases/webus-json/db');
const { reset, PEOPLE } = require('../../../JSONKeeper/Use Cases/webus-json/seed');
const { KNOWN } = require('../../../JSONKeeper/Use Cases/webus-json/utils/bugs');
const { labels, q, TICKET_FIELDS } = require('../../../JSONKeeper/Use Cases/webus-json/eval/labels');

const SETUPS = process.env.WEBUS_BUGS !== undefined ? [process.env.WEBUS_BUGS] : [''].concat(KNOWN);
const SAVE_DIR = process.env.JSONKEEPER_SAVE_LOGS;

// A fixed JSONKeeper cookie, so the saved logs name the same user on every run.
const COOKIE = 'jsonkeeper=00000000-0000-4000-8000-00000000a11a';

const MARIA = { name: 'Maria Ferreira', e_mail: 'maria.ferreira@example.com', credit_card: '0123456789012345' };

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

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// How each labeled request is sent. The queries each should log are the hand labels
// in eval/labels.js, shared with the accuracy script (evaluation question 3).
const SEND = {
  'view schedules': (call) => call('GET', '/tickets/schedules'),
  'buy a ticket': (call) => call('POST', '/tickets/buy_ticket', {
    name: MARIA.name, e_mail: MARIA.e_mail, credit_card: MARIA.credit_card,
    destination: 'Faro', schedule: '2026-12-18T09:00:00.000Z',
  }),
  'fix the name on the ticket': (call, state) => call('POST', '/tickets/update', { id: state.ticketId, name: MARIA.name + ' F.' }),
  'purchase history': (call) => call('GET', '/tickets/purchase_history?name=' + encodeURIComponent(MARIA.name + ' F.')),
  'subscribe (Maria, 1 ticket)': (call) => call('POST', '/newsletter/subscribe', { e_mail: MARIA.e_mail }),
  'subscribe (Tiago, no tickets)': (call) => call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail }),
  'attack: purchase history with name[$ne]': (call) => call('GET', '/tickets/purchase_history?name[$ne]=x'),
  'attack: subscribe with e_mail {"$ne": null}': (call) => call('POST', '/newsletter/subscribe', { e_mail: { $ne: null } }),
  'attack: update e_mail and credit_card': (call, state) => call('POST', '/tickets/update', {
    id: state.ticketId, e_mail: 'mallory@example.com', credit_card: '4000000000000002',
  }),
};

// Each request with the queries it should log, given the setup's bugs.
function requests(bugs) {
  return labels(bugs).map((l) => ({ label: l.label, send: SEND[l.label], expect: l.expect }));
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
