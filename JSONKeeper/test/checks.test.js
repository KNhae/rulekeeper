'use strict';
// Step 5: the compliance checks, without MongoDB or Express.
//
// Each test runs the exact queries a Webus controller sends (clean, then with a bug
// flag's change) inside a request context, against in-memory collections that
// answer find/insert/update the way MongoDB would for these filters, under the real
// Webus policy (Use Cases/webus-json/manifest/webus.policy.json). This checks the
// decisions; Use Cases/webus-json/test/checks.test.js runs the same cases end to end.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const jsonkeeper = require('..');
const context = require('../lib/context');
const { Policy } = require('../lib/policy');
const { create } = require('../lib/keeper');
const { valuesAt, ownersOf } = require('../lib/checks');

const policy = Policy.load(path.join(__dirname, '../../Use Cases/webus-json/manifest/webus.policy.json'));

// --- In-memory collections ---

const eq = (a, b) => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
  return a === b;
};
const get = (doc, key) => key.split('.').reduce((v, k) => (v === null || v === undefined ? undefined : v[k]), doc);
const isOps = (v) => v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)
  && Object.keys(v).some((k) => k.startsWith('$'));

function matches(doc, filter) {
  for (const key of Object.keys(filter || {})) {
    const cond = filter[key];
    if (key === '$and') { if (!cond.every((f) => matches(doc, f))) return false; continue; }
    if (key === '$or') { if (!cond.some((f) => matches(doc, f))) return false; continue; }
    const v = get(doc, key);
    if (isOps(cond)) {
      for (const op of Object.keys(cond)) {
        const arg = cond[op];
        if (op === '$ne' && eq(v, arg)) return false;
        if (op === '$in' && !arg.some((a) => eq(v, a))) return false;
        if (op === '$gte' && !(v >= arg)) return false;
      }
    } else if (Array.isArray(v) ? !v.some((x) => eq(x, cond)) : !eq(v, cond)) return false;
  }
  return true;
}

function project(doc, projection) {
  const copy = structuredClone(doc);
  if (!projection || !Object.keys(projection).length) return copy;
  const include = Object.keys(projection).filter((k) => projection[k] && k !== '_id');
  if (!include.length) {
    Object.keys(projection).forEach((k) => { if (!projection[k]) delete copy[k]; });
    return copy;
  }
  const out = {};
  if (projection._id !== 0 && copy._id !== undefined) out._id = copy._id;
  include.forEach((k) => { if (copy[k] !== undefined) out[k] = copy[k]; });
  return out;
}

class Cursor {
  constructor(docs) { this.docs = docs; this.closed = false; }
  project() { return this; }
  async next() {
    await Promise.resolve();
    if (!this.docs.length) { this.closed = true; return null; }
    return this.docs.shift();
  }
  async toArray() { const out = []; let d; while ((d = await this.next())) out.push(d); return out; }
  async close() { this.closed = true; }
  async *[Symbol.asyncIterator]() { let d; while ((d = await this.next())) yield d; }
}

let nextId = 1;
class Collection {
  constructor(name, docs) {
    this.collectionName = name;
    this.docs = (docs || []).map((d) => Object.assign({ _id: nextId++ }, d));
    this.calls = 0; // queries that reached the "server"
  }
  find(filter, options) {
    this.calls++;
    const projection = options && options.projection;
    return new Cursor(this.docs.filter((d) => matches(d, filter)).map((d) => project(d, projection)));
  }
  async findOne(filter, options) {
    this.calls++;
    const doc = this.docs.find((d) => matches(d, filter));
    return doc ? project(doc, options && options.projection) : null;
  }
  async insertOne(doc) {
    this.calls++;
    if (doc._id === undefined) doc._id = nextId++;
    this.docs.push(structuredClone(doc));
    return { insertedId: doc._id };
  }
  apply(doc, update) {
    if (update.$set) Object.assign(doc, structuredClone(update.$set));
    if (update.$push) Object.keys(update.$push).forEach((k) => { (doc[k] = doc[k] || []).push(update.$push[k]); });
    if (update.$addToSet) Object.keys(update.$addToSet).forEach((k) => {
      doc[k] = doc[k] || [];
      if (doc[k].indexOf(update.$addToSet[k]) === -1) doc[k].push(update.$addToSet[k]);
    });
    if (update.$pull) Object.keys(update.$pull).forEach((k) => { doc[k] = (doc[k] || []).filter((x) => x !== update.$pull[k]); });
  }
  async updateOne(filter, update, options) {
    this.calls++;
    let doc = this.docs.find((d) => matches(d, filter));
    if (!doc && options && options.upsert) {
      doc = Object.assign({ _id: nextId++ }, structuredClone(filter), update.$setOnInsert || {});
      this.docs.push(doc);
    }
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    this.apply(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }
  async findOneAndUpdate(filter, update) {
    this.calls++;
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return null;
    this.apply(doc, update);
    return structuredClone(doc);
  }
  async countDocuments(filter) {
    this.calls++;
    return this.docs.filter((d) => matches(d, filter)).length;
  }
}

// --- Webus-like data ---

const date = (y, m, d, h) => new Date(Date.UTC(y, m - 1, d, h || 0));
const PEOPLE = {
  joao: { name: 'Joao Silva', e_mail: 'joao.silva@example.com', credit_card: '4111111111111111' },
  ana: { name: 'Ana Costa', e_mail: 'ana.costa@example.com', credit_card: '0412345678901234' },
  rui: { name: 'Rui Santos', e_mail: 'rui.santos@example.com', credit_card: '5555555555554444' },
  beatriz: { name: 'Beatriz Lima', e_mail: 'beatriz.lima@example.com' },
  tiago: { e_mail: 'tiago.pereira@example.com', cookie: '7d1e2f6a-3b4c-4d5e-8f90-a1b2c3d4e5f6' },
};
const MARIA = { name: 'Maria Ferreira', e_mail: 'maria.ferreira@example.com', credit_card: '0123456789012345', cookie: '11111111-2222-4333-8444-555555555555' };
const FARO = { destination: 'Faro', date: date(2026, 12, 18, 9) };

let db;
let keeper;
let decisions;

function setup(mode) {
  db = {
    tickets: new Collection('tickets', [
      Object.assign({ destination: 'Lisbon', date: date(2025, 1, 1, 8) }, PEOPLE.joao),
      Object.assign({ destination: 'Porto', date: date(2025, 2, 1, 14) }, PEOPLE.ana),
      Object.assign({ destination: 'Faro', date: date(2026, 12, 18, 9) }, PEOPLE.rui),
    ]),
    schedules: new Collection('schedules', [
      { destination: 'Faro', date: FARO.date, travelers: [PEOPLE.rui.name] },
      { destination: 'Coimbra', date: date(2026, 12, 19, 14), travelers: [PEOPLE.beatriz.name] },
    ]),
    newsletter: new Collection('newsletter', []),
    consents: new Collection('consents', [
      { cookie: null, dataSubject: PEOPLE.joao.e_mail, purposes: ['newsletter', 'marketing'] },
      { cookie: null, dataSubject: PEOPLE.ana.e_mail, purposes: [] },
      { cookie: null, dataSubject: PEOPLE.beatriz.e_mail, purposes: ['newsletter'] },
      { cookie: PEOPLE.tiago.cookie, dataSubject: null, purposes: ['newsletter'] },
      // Maria consented through the banner before subscribing.
      { cookie: MARIA.cookie, dataSubject: null, purposes: ['newsletter'] },
    ]),
  };
  keeper = create({ policy, consents: () => db.consents, mode: mode || 'enforce' });
  decisions = [];
}

const app = (name) => jsonkeeper.wrapCollection(db[name]);

// Runs fn as the app would during one request, with the context keeper.middleware()
// would have set up. Resolves to { error, decisions } so tests can look at both.
function request(endpoint, user, fn) {
  const [method, path] = endpoint.split(' ');
  const req = { method, path, body: {}, query: {}, params: {} };
  const store = { req, user, endpoint, consent: new Set(), keeper, state: { violations: [] } };
  const seen = [];
  const listener = (d) => seen.push(d);
  jsonkeeper.events.on('decision', listener);
  return new Promise((resolve) => {
    context.run(store, () => {
      Promise.resolve().then(fn).then(
        (value) => resolve({ value, error: null, decisions: seen, state: store.state }),
        (error) => resolve({ error, decisions: seen, state: store.state })
      );
    });
  }).finally(() => {
    jsonkeeper.events.off('decision', listener);
    decisions.push(...seen);
  });
}

const transient = (cookie) => ({ id: cookie, kind: 'transient' });
const loggedIn = (email) => ({ id: email, kind: 'user' });
const blocks = (r) => r.decisions.filter((d) => d.decision === 'block');

function assertAllowed(r) {
  assert.equal(r.error, null, r.error && r.error.message);
  assert.deepEqual(blocks(r), []);
}

function assertBlocked(r, check, reason) {
  assert.ok(r.error, 'expected a violation');
  assert.equal(r.error.name, 'JSONKeeperViolation');
  assert.equal(r.error.status, 403);
  assert.equal(r.error.decision.check, check);
  if (reason) assert.match(r.error.decision.reason, reason);
  assert.equal(blocks(r).length, 1);
}

// --- The Webus controllers' queries ---

const seeSchedules = (travelersBug) => app('schedules')
  .find({}, travelersBug ? {} : { projection: { _id: 0, destination: 1, date: 1 } }).toArray();

const buyTicket = async (person, travelersBug) => {
  const ticket = { name: person.name, e_mail: person.e_mail, destination: FARO.destination, date: FARO.date, credit_card: person.credit_card };
  await app('tickets').insertOne(ticket);
  if (travelersBug) {
    await app('schedules').findOneAndUpdate(
      { destination: ticket.destination, date: ticket.date },
      { $push: { travelers: ticket.name } },
      { returnDocument: 'after' }
    );
  }
  return ticket;
};

const purchaseHistory = (name) => app('tickets')
  .find({ name }, { projection: { _id: 0, name: 1, destination: 1, date: 1 } }).toArray();

const updateTicket = (id, changes) => app('tickets').updateOne({ _id: id }, { $set: changes });

const subscribe = async (email, promoBug) => {
  await app('newsletter').insertOne({ e_mail: email });
  if (!promoBug) return { subscribed: true };
  const tickets = await app('tickets').find({ $and: [{ e_mail: email }, { date: { $gte: new Date(2020) } }] }).toArray();
  return { frequentTraveler: tickets.length >= 10 };
};

// --- Tests ---

describe('Rule helpers', () => {
  it('reads owner values at policy paths, including arrays', () => {
    assert.deepEqual(valuesAt({ e_mail: 'a' }, 'e_mail'), ['a']);
    assert.deepEqual(valuesAt({ travelers: ['x', 'y'] }, 'travelers[]'), ['x', 'y']);
    assert.deepEqual(valuesAt({ travelers: [] }, 'travelers[]'), []);
    assert.deepEqual(valuesAt({ a: [{ o: 1 }, { o: 2 }] }, 'a[].o'), [1, 2]);
    assert.deepEqual(valuesAt({}, 'e_mail'), [undefined]);
  });
  it('does not take an operator object for an owner', () => {
    assert.deepEqual(ownersOf({ e_mail: { $ne: null } }, 'e_mail'), { ids: [], unknown: true, missing: false });
    assert.deepEqual(ownersOf({ name: 'x' }, 'e_mail'), { ids: [], unknown: false, missing: true });
  });
});

describe('Normal mode: Maria\'s flow has no blocks', () => {
  beforeEach(() => setup('enforce'));

  it('sees the schedules, buys, fixes her name, checks her history, subscribes', async () => {
    const maria = transient(MARIA.cookie);
    assertAllowed(await request('GET /tickets/schedules', maria, () => seeSchedules(false)));
    const bought = await request('POST /tickets/buy_ticket', maria, () => buyTicket(MARIA, false));
    assertAllowed(bought);
    assertAllowed(await request('POST /tickets/update', maria, () => updateTicket(bought.value._id, { name: 'Maria F.' })));
    const history = await request('GET /tickets/purchase_history', maria, () => purchaseHistory('Maria F.'));
    assertAllowed(history);
    assert.equal(history.value.length, 1);
    assertAllowed(await request('POST /newsletter/subscribe', maria, () => subscribe(MARIA.e_mail, false)));
    assert.equal(db.newsletter.docs.length, 1);
  });

  it('links a transient user\'s consent to the e-mail they subscribe (RuleKeeper\'s anonymous_requests)', async () => {
    assertAllowed(await request('POST /newsletter/subscribe', transient(PEOPLE.tiago.cookie), () => subscribe(PEOPLE.tiago.e_mail, false)));
    const record = db.consents.docs.find((d) => d.cookie === PEOPLE.tiago.cookie);
    assert.equal(record.dataSubject, PEOPLE.tiago.e_mail);
  });

  it('lets a logged-in user who consented subscribe their own e-mail', async () => {
    assertAllowed(await request('POST /newsletter/subscribe', loggedIn(PEOPLE.joao.e_mail), () => subscribe(PEOPLE.joao.e_mail, false)));
  });

  it('logs one allow decision per query that touches personal data', async () => {
    const r = await request('POST /tickets/buy_ticket', transient(MARIA.cookie), () => buyTicket(MARIA, false));
    assert.deepEqual(r.decisions.map((d) => [d.decision, d.check, d.collection, d.items]), [
      ['allow', 'data', 'tickets', ['credit_card', 'email', 'name', 'trip_date', 'trip_destination']],
    ]);
    const browse = await request('GET /tickets/schedules', null, () => seeSchedules(false));
    assert.deepEqual(browse.decisions, []); // no personal data, nothing to decide
  });
});

describe('Every bug is blocked', () => {
  beforeEach(() => setup('enforce'));

  it('travelers (Ex 2): the schedules read, before the app sees a passenger list', async () => {
    const r = await request('GET /tickets/schedules', null, () => seeSchedules(true));
    assertBlocked(r, 'purpose', /traveler_names is not collected for browsing/);
    assert.equal(r.value, undefined);
  });

  it('travelers (Ex 2): the $push onto the passenger list, before it is written', async () => {
    const r = await request('POST /tickets/buy_ticket', transient(MARIA.cookie), () => buyTicket(MARIA, true));
    assertBlocked(r, 'purpose', /traveler_names is not collected for ticket_sales/);
    assert.deepEqual(db.schedules.docs[0].travelers, [PEOPLE.rui.name]); // unchanged
    assert.equal(db.tickets.docs.length, 4); // the ticket itself was a lawful insert
  });

  it('promo (Ex 1): the ticket query, before it is sent (it filters on trip dates)', async () => {
    const before = db.tickets.calls;
    const r = await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(MARIA.e_mail, true));
    assertBlocked(r, 'purpose', /trip_date is not collected for newsletter/);
    assert.equal(db.tickets.calls, before); // never reached the database
  });

  it('inject (Ex 3): the {"$ne": null} subscriber, before it is inserted', async () => {
    const r = await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe({ $ne: null }, true));
    assertBlocked(r, 'lawfulness', /does not identify anyone/);
    assert.equal(db.newsletter.docs.length, 0);
  });

  it('massassign (App. B): rewriting the owner and card, before the update', async () => {
    const id = db.tickets.docs[2]._id;
    const r = await request('POST /tickets/update', transient(MARIA.cookie),
      () => updateTicket(id, { e_mail: 'mallory@example.com', credit_card: '4000000000000002' }));
    assertBlocked(r, 'purpose', /credit_card is not collected for ticket_management/);
    assert.match(r.error.decision.reason, /email is not collected for ticket_management/);
    assert.equal(db.tickets.docs[2].e_mail, PEOPLE.rui.e_mail);
  });

  it('consent (Ex 4): a subscription backed only by a client cookie, before it is inserted', async () => {
    // The requester's only "consent" is the forged client cookie, so the server has no
    // record for them or for Tiago's e-mail as a data subject.
    const stranger = transient('99999999-9999-4999-8999-999999999999');
    const r = await request('POST /newsletter/subscribe', stranger, () => subscribe(PEOPLE.tiago.e_mail, false));
    assertBlocked(r, 'lawfulness', /1 of 1 data owner\(s\) have not consented to newsletter/);
    assert.equal(db.newsletter.docs.length, 0);
  });
});

describe('Lawfulness looks at the data owners, not the requester', () => {
  beforeEach(() => setup('enforce'));

  it('blocks subscribing Ana, who refused, even by a requester who consented', async () => {
    // Maria first links her own record to her e-mail.
    assertAllowed(await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(MARIA.e_mail, false)));
    const r = await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(PEOPLE.ana.e_mail, false));
    assertBlocked(r, 'lawfulness');
  });

  it('blocks subscribing Rui (never asked) once the requester\'s consent is linked to someone else', async () => {
    await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(MARIA.e_mail, false));
    const r = await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(PEOPLE.rui.e_mail, false));
    assertBlocked(r, 'lawfulness');
  });

  it('needs no consent for contract purposes, whoever owns the data', async () => {
    assertAllowed(await request('GET /tickets/purchase_history', null, () => purchaseHistory(PEOPLE.ana.name)));
  });
});

describe('Undeclared operations and filter-only fields', () => {
  beforeEach(() => setup('enforce'));

  it('blocks an undeclared operation that touches personal data', async () => {
    const r = await request('GET /admin/export', null, () => app('tickets').find({}).toArray());
    assertBlocked(r, 'undeclared', /undeclared operation GET \/admin\/export touches/);
  });

  it('allows an undeclared operation that touches no personal data', async () => {
    assertAllowed(await request('GET /admin/trips', null, () => app('schedules').find({}, { projection: { destination: 1 } }).toArray()));
  });

  it('counts matching on personal data as processing, even when nothing is returned', async () => {
    const r = await request('GET /tickets/schedules', null, () => app('tickets').countDocuments({ e_mail: PEOPLE.ana.e_mail }));
    assertBlocked(r, 'purpose', /email is not collected for browsing/);
  });

  it('blocks a filter-only match on another purpose\'s data before the query runs', async () => {
    const before = db.tickets.calls;
    const r = await request('GET /tickets/purchase_history', null, () => app('tickets').find({ e_mail: PEOPLE.ana.e_mail }).toArray());
    assertBlocked(r, 'purpose', /email is not collected for ticket_management/);
    assert.equal(db.tickets.calls, before);
  });

  it('checks each document handed out by next() and for await', async () => {
    const r = await request('GET /tickets/schedules', null, async () => {
      const cursor = app('schedules').find({});
      return cursor.next();
    });
    assertBlocked(r, 'purpose');
    const r2 = await request('GET /tickets/schedules', null, async () => {
      for await (const doc of app('schedules').find({})) return doc; // eslint-disable-line no-unreachable-loop
      return null;
    });
    assertBlocked(r2, 'purpose');
  });

  it('does not check JSONKeeper\'s own internal queries', async () => {
    const r = await request('GET /tickets/schedules', null, () => jsonkeeper.runInternal(() => app('tickets').find({}).toArray()));
    assertAllowed(r);
    assert.equal(r.value.length, 3);
  });
});

describe('Log mode', () => {
  beforeEach(() => setup('log'));

  it('records the block but lets the query run', async () => {
    const r = await request('POST /newsletter/subscribe', transient(MARIA.cookie), () => subscribe(MARIA.e_mail, true));
    assert.equal(r.error, null);
    assert.equal(r.value.frequentTraveler, false);
    assert.deepEqual(blocks(r).map((d) => [d.check, d.mode]), [['purpose', 'log']]);
    assert.equal(r.state.violations.length, 1);
  });
});

describe('Turning a violation into a 403', () => {
  function fakeRes() {
    return {
      statusCode: 200, headers: {}, body: undefined, locals: {}, headersSent: false,
      cookie() { return this; },
      status(code) { this.statusCode = code; return this; },
      set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
      send(body) { this.body = body; this.headersSent = true; return this; },
      json(body) { this.set('Content-Type', 'application/json'); return this.send(JSON.stringify(body)); },
    };
  }

  it('replaces whatever the app answers after catching the violation (Webus\'s catch blocks)', async () => {
    setup('enforce');
    const res = fakeRes();
    const req = { method: 'GET', path: '/tickets/schedules', cookies: {}, body: {}, query: {}, params: {} };
    await new Promise((resolve) => {
      keeper.middleware()(req, res, async () => {
        try {
          await seeSchedules(true);
          res.status(200).json('leaked');
        } catch (err) {
          res.status(400).json('Error fetching schedules.'); // what the controller does
        }
        resolve();
      });
    });
    assert.equal(res.statusCode, 403);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'jsonkeeper_violation');
    assert.equal(body.check, 'purpose');
    assert.equal(body.operation, 'GET /tickets/schedules');
  });

  it('errorHandler() answers 403 for a violation passed to next()', async () => {
    setup('enforce');
    const r = await request('GET /tickets/schedules', null, () => seeSchedules(true));
    const res = fakeRes();
    let passed = null;
    keeper.errorHandler()(r.error, {}, res, (e) => { passed = e; });
    assert.equal(passed, null);
    assert.equal(res.statusCode, 403);
    const other = new Error('boom');
    keeper.errorHandler()(other, {}, fakeRes(), (e) => { passed = e; });
    assert.equal(passed, other);
  });
});

describe('Data minimization', () => {
  // Webus's manifest sets no max-personal-data, so each purpose's maximum equals what
  // it collects and minimization can never block on its own there. Narrow one
  // purpose's maximum to show the check fires independently of purpose.
  const narrowed = new Policy(structuredClone(policy.data));
  narrowed.data.maxData.ticket_management = ['trip_date', 'trip_destination']; // no name
  const { createChecker } = require('../lib/checks');
  const checker = createChecker({ policy: narrowed, mode: 'enforce' });

  it('blocks an item collected for the purpose but outside its maximum data', () => {
    const r = checker.evaluatePurposes('GET /tickets/purchase_history', 'tickets', ['name']);
    assert.deepEqual(r.violations.map((v) => v.check), ['minimization']);
    assert.match(r.violations[0].reason, /name exceeds the maximum data of ticket_management/);
  });

  it('allows items within the maximum data', () => {
    const r = checker.evaluatePurposes('GET /tickets/purchase_history', 'tickets', ['date', 'destination']);
    assert.deepEqual(r.violations, []);
  });

  it('never fires under the real Webus policy, where maximum = collected', () => {
    const real = createChecker({ policy, mode: 'enforce' });
    const r = real.evaluatePurposes('GET /tickets/purchase_history', 'tickets', ['name']);
    assert.deepEqual(r.violations, []);
  });
});