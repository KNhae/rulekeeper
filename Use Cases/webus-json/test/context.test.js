// Step 4: request context and consent.
//
// Who is asking (a transient user's cookie, or a logged-in user), which operation
// it is, whether the context survives await and cursor iteration, whether
// concurrent requests from different users stay apart, and the consent gate:
// 403 with the missing purpose until the requester consents on the server.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jsonkeeper = require('jsonkeeper');

const createApp = require('../app');
const db = require('../db');
const { reset, PEOPLE } = require('../seed');

const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let mongod;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await db.connect(mongod.getUri('webus'));
});

after(async () => {
  await db.close();
  if (mongod) await mongod.stop();
});

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Collects query entries and decisions logged while fn runs.
async function capture(fn) {
  const queries = [];
  const decisions = [];
  const onQuery = (e) => queries.push(e);
  const onDecision = (e) => decisions.push(e);
  jsonkeeper.events.on('query', onQuery);
  jsonkeeper.events.on('decision', onDecision);
  try {
    await fn();
  } finally {
    jsonkeeper.events.off('query', onQuery);
    jsonkeeper.events.off('decision', onDecision);
  }
  return { queries, decisions };
}

// Starts a Webus app; returns call(method, path, body, cookie).
async function start(options, extraRoutes) {
  const app = createApp(options);
  if (extraRoutes) extraRoutes(app);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body, cookie) {
    const init = { method, headers: {} };
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

const jk = (id) => 'jsonkeeper=' + id;

function setCookie(res, name) {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(name + '='));
  return line ? line.slice(name.length + 1).split(';')[0] : null;
}

describe('Identifying the requester', () => {
  let app;
  before(async () => { await reset(); app = await start({ jsonkeeper: 'enforce' }); });
  after(() => app.close());

  it('gives a new transient user a cookie and names them in the logs', async () => {
    let res;
    const { queries } = await capture(async () => { res = await app.call('GET', '/tickets/schedules'); });
    const id = setCookie(res, 'jsonkeeper');
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(queries.map((q) => [q.operation, q.user]), [
      ['GET /tickets/schedules', { id, kind: 'transient' }],
    ]);
  });

  it('keeps the same id while the cookie is sent back', async () => {
    let res;
    const { queries } = await capture(async () => { res = await app.call('GET', '/tickets/schedules', undefined, jk(USER_A)); });
    assert.equal(setCookie(res, 'jsonkeeper'), null, 'no new cookie');
    assert.deepEqual(queries[0].user, { id: USER_A, kind: 'transient' });
  });

  it('replaces a cookie that is not a valid id', async () => {
    const res = await app.call('GET', '/tickets/schedules', undefined, jk('{"$ne":null}'));
    assert.match(setCookie(res, 'jsonkeeper'), /^[0-9a-f-]{36}$/);
  });

  it('identifies logged-in users through identify()', async () => {
    // Webus has no login, so a small app stands in for one with sessions or JWTs.
    const keeper = jsonkeeper.create({ identify: (req) => req.get('x-user') || null });
    const other = express();
    other.use(cookieParser());
    other.use(keeper.middleware());
    other.get('/me', (req, res) => res.json(jsonkeeper.currentRequest()));
    const server = await listen(other);
    try {
      const url = `http://127.0.0.1:${server.address().port}/me`;
      const loggedIn = await (await fetch(url, { headers: { 'x-user': 'alice' } })).json();
      assert.deepEqual(loggedIn, { user: { id: 'alice', kind: 'user' }, operation: 'GET /me', internal: false });
      const anonymous = await (await fetch(url)).json();
      assert.equal(anonymous.user.kind, 'transient');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('matches routes with parameters to the manifest', () => {
    const keeper = jsonkeeper.create({
      policy: new jsonkeeper.Policy({
        format: 'jsonkeeper-policy/1', personalData: [], locations: {}, dataPurposes: {}, maxData: {},
        operations: { 'GET /orders/:id': { operation: 'see', purposes: [] } }, purposes: {}, owners: {},
      }),
    });
    assert.equal(keeper.matchEndpoint('GET', '/orders/42'), 'GET /orders/:id');
    assert.equal(keeper.matchEndpoint('GET', '/orders/42/'), 'GET /orders/:id');
    assert.equal(keeper.matchEndpoint('GET', '/orders/42/items'), null);
    assert.equal(keeper.matchEndpoint('POST', '/orders/42'), null);
  });
});

describe('Consent gate', () => {
  let app;
  before(async () => { await reset(); app = await start({ jsonkeeper: 'enforce' }); });
  after(() => app.close());

  it('returns 403 with the missing purpose before subscribing without consent', async () => {
    let res;
    const { queries, decisions } = await capture(async () => {
      res = await app.call('POST', '/newsletter/subscribe', { e_mail: 'a@example.com' }, jk(USER_A));
    });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, {
      error: 'consent_required',
      operation: 'POST /newsletter/subscribe',
      purpose: 'newsletter',
      data: ['email'],
      consent: '/jsonkeeper/consent',
    });
    assert.equal(queries.length, 0, 'the app never ran');
    assert.deepEqual(decisions.map((d) => [d.check, d.decision, d.missing]), [['consent', 'block', ['newsletter']]]);
  });

  it('records consent on the server, then lets the request through', async () => {
    const granted = await app.call('POST', '/jsonkeeper/consent', { purpose: 'newsletter' }, jk(USER_A));
    assert.deepEqual(granted.body, { user: 'transient', purposes: ['newsletter'] });
    const stored = await db.database().collection('consents').findOne({ cookie: USER_A });
    assert.deepEqual(stored.purposes, ['newsletter']);

    let res;
    const { queries } = await capture(async () => {
      res = await app.call('POST', '/newsletter/subscribe', { e_mail: 'a@example.com' }, jk(USER_A));
    });
    assert.equal(res.status, 200);
    assert.deepEqual(queries.map((q) => [q.collection, q.method, q.user.id]), [['newsletter', 'insertOne', USER_A]]);
  });

  it('blocks again after consent is withdrawn', async () => {
    const withdrawn = await app.call('DELETE', '/jsonkeeper/consent', { purpose: 'newsletter' }, jk(USER_A));
    assert.deepEqual(withdrawn.body.purposes, []);
    const res = await app.call('POST', '/newsletter/subscribe', { e_mail: 'a@example.com' }, jk(USER_A));
    assert.equal(res.status, 403);
  });

  it('lists consent, and rejects purposes the manifest does not declare', async () => {
    const list = await app.call('GET', '/jsonkeeper/consent', undefined, jk(PEOPLE.tiago.cookie));
    assert.deepEqual(list.body, { user: 'transient', purposes: ['newsletter'] });
    const bad = await app.call('POST', '/jsonkeeper/consent', { purpose: 'spam' }, jk(USER_A));
    assert.equal(bad.status, 400);
    const injected = await app.call('POST', '/jsonkeeper/consent', { purpose: { $ne: null } }, jk(USER_A));
    assert.equal(injected.status, 400);
  });

  it("honours consent given earlier (Tiago's seeded cookie)", async () => {
    const res = await app.call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail }, jk(PEOPLE.tiago.cookie));
    assert.equal(res.status, 200);
  });

  it('does not ask for consent where the lawful basis is not consent', async () => {
    const res = await app.call('POST', '/tickets/buy_ticket', {
      name: 'B', e_mail: 'b@example.com', credit_card: '4111111111111111',
      destination: 'Faro', schedule: '2026-12-18T09:00:00.000Z',
    }, jk(USER_B));
    assert.equal(res.status, 200); // ticket_sales runs under contract
  });
});

describe('Consent bug (Ex 4) under JSONKeeper', () => {
  it('ignores consent that only exists in a client cookie', async () => {
    await reset();
    const app = await start({ bugs: 'consent', jsonkeeper: 'enforce' });
    try {
      const forged = Buffer.from(JSON.stringify({ uuid: USER_B, purpose: ['newsletter'] })).toString('base64');
      const res = await app.call('POST', '/newsletter/subscribe', { e_mail: 'b@example.com' },
        jk(USER_B) + '; consent=' + forged);
      assert.equal(res.status, 403);
      assert.equal(res.body.purpose, 'newsletter');
    } finally {
      await app.close();
    }
  });

  it("in log mode, records the block but lets the request through", async () => {
    await reset();
    const app = await start({ jsonkeeper: 'log' });
    try {
      let res;
      const { decisions } = await capture(async () => {
        res = await app.call('POST', '/newsletter/subscribe', { e_mail: 'b@example.com' }, jk(USER_B));
      });
      assert.equal(res.status, 200);
      // Step 5 adds the owner check: b@example.com never consented either.
      assert.deepEqual(decisions.filter((d) => d.decision === 'block').map((d) => [d.check, d.mode]), [
        ['consent', 'log'],
        ['lawfulness', 'log'],
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('Context across await, cursors and concurrent users', () => {
  let app;

  before(async () => {
    await reset();
    // Log mode: /test/iterate is not in the manifest and reads tickets, which step 5
    // blocks as an undeclared operation. This block tests the context, not the checks.
    app = await start({ jsonkeeper: 'log' }, (webus) => {
      // Iterates two cursors, pausing between documents, and reports which user the
      // context named at every step.
      webus.get('/test/iterate', async (req, res) => {
        const seen = [];
        const tickets = db.collection('tickets').find({ e_mail: PEOPLE.joao.e_mail }).project({ _id: 0, name: 1 });
        while (await tickets.next()) {
          await delay(Math.random() * 3);
          seen.push(jsonkeeper.currentRequest().user.id);
        }
        for await (const doc of db.collection('schedules').find({ destination: 'Porto' })) {
          assert.ok(doc.destination);
          await delay(Math.random() * 3);
          seen.push(jsonkeeper.currentRequest().user.id);
        }
        res.json({ seen });
      });
    });
  });
  after(() => app.close());

  it('keeps the user through await and cursor iteration', async () => {
    let res;
    const { queries } = await capture(async () => { res = await app.call('GET', '/test/iterate', undefined, jk(USER_A)); });
    assert.equal(res.body.seen.length, 10 + 12);
    assert.ok(res.body.seen.every((id) => id === USER_A));
    assert.deepEqual(queries.map((q) => [q.collection, q.operation, q.user.id]), [
      ['tickets', 'GET /test/iterate', USER_A],
      ['schedules', 'GET /test/iterate', USER_A],
    ]);
  });

  it('does not mix up two users sending requests at the same time', async () => {
    const requests = [];
    const { queries } = await capture(async () => {
      for (let i = 0; i < 20; i++) {
        const user = i % 2 ? USER_A : USER_B;
        const path = i % 4 < 2 ? '/test/iterate' : '/tickets/purchase_history?name=' + encodeURIComponent(PEOPLE.ana.name);
        requests.push(app.call('GET', path, undefined, jk(user)).then((r) => ({ user, path, body: r.body })));
      }
      await Promise.all(requests);
    });
    for (const r of await Promise.all(requests)) {
      if (r.path === '/test/iterate') assert.ok(r.body.seen.every((id) => id === r.user), 'context of ' + r.user);
    }
    // 10 iterate requests log 2 queries each, 10 history requests log 1 each; half per user.
    const per = (id) => queries.filter((q) => q.user.id === id);
    assert.equal(per(USER_A).length, 15);
    assert.equal(per(USER_B).length, 15);
    for (const q of queries) {
      const expected = q.collection === 'tickets' && q.filterFields.includes('name')
        ? 'GET /tickets/purchase_history' : 'GET /test/iterate';
      assert.equal(q.operation, expected);
    }
  });
});