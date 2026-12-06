// Step 5: the compliance checks, end to end, for every bug switch in enforce mode.
//
// Done when: every bug is blocked, and normal mode has no false blocks.
//
// For each setup (none, then each flag on its own), Maria runs her flow with one
// browser (a cookie jar): she views the schedules, buys a ticket, fixes her name,
// checks her history, consents to the newsletter through the banner endpoint and
// subscribes. Then the smoke test's attacks run. With no flags nothing is blocked;
// with each flag, the step that hosts the bug answers 403 and the data is unchanged.
//
// JSONKEEPER_SAVE_DECISIONS=<dir> writes each setup's allow/block decisions to
// <dir>/<setup>.jsonl for the report (npm run decision-logs).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ObjectId } = require('mongodb');
const jsonkeeper = require('jsonkeeper');

const createApp = require('../app');
const db = require('../db');
const { reset, PEOPLE } = require('../seed');
const { KNOWN } = require('../utils/bugs');

const SETUPS = process.env.WEBUS_BUGS !== undefined ? [process.env.WEBUS_BUGS] : [''].concat(KNOWN);
const SAVE_DIR = process.env.JSONKEEPER_SAVE_DECISIONS;

const MARIA = { typo: 'Maria Ferrera', name: 'Maria Ferreira', e_mail: 'maria.ferreira@example.com', credit_card: '0123456789012345' };

// Steps of Maria's own flow that hit a bug, so they are blocked with that flag on.
// inject turns promo on (utils/bugs.js), so it blocks the same subscription.
const FLOW_BLOCKED = {
  travelers: ['schedules', 'buy'],
  promo: ['subscribe'],
  inject: ['subscribe'],
};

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

// Fixed JSONKeeper cookies, so the saved decision logs name the same users on
// every run (eval/decisions stays unchanged unless the decisions do).
const MARIA_COOKIE = '00000000-0000-4000-8000-00000000a1a1';
const ATTACKER_COOKIE = '00000000-0000-4000-8000-00000000bad0';

// A browser: starts with the given jsonkeeper cookie and keeps any the app hands out.
function browser(base, cookie) {
  const jar = cookie ? { jsonkeeper: cookie } : {};
  return async function call(method, url, body, extraCookie) {
    const headers = {};
    const cookies = Object.keys(jar).map((k) => `${k}=${jar[k]}`);
    if (extraCookie) cookies.push(extraCookie);
    if (cookies.length) headers.cookie = cookies.join('; ');
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (pair.slice(0, eq) === 'jsonkeeper') jar.jsonkeeper = pair.slice(eq + 1);
    }
    const text = await res.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch (err) { /* not JSON */ }
    return { status: res.status, body: parsed };
  };
}

const rawTicket = (id) => db.database().collection('tickets').findOne({ _id: new ObjectId(id) });
const rawNewsletter = (email) => db.database().collection('newsletter').find({ e_mail: email }).toArray();

function expectBlocked(res, check) {
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.error, 'jsonkeeper_violation');
  if (check) assert.equal(res.body.check, check);
}

for (const setup of SETUPS) {
  describe(`Enforce mode, bugs: ${setup || 'none'}`, () => {
    let server;
    let maria;
    let attacker;
    let bugs;
    let trip;
    let ticketId;
    const decisions = [];
    const record = (d) => decisions.push(d);
    const blocked = (name) => (FLOW_BLOCKED[setup] || []).indexOf(name) !== -1;

    before(async () => {
      await reset();
      const app = createApp({ bugs: setup, jsonkeeper: 'enforce' });
      bugs = app.locals.bugs;
      server = await listen(app);
      const base = `http://127.0.0.1:${server.address().port}`;
      maria = browser(base, MARIA_COOKIE);
      attacker = browser(base, ATTACKER_COOKIE);
      jsonkeeper.events.on('decision', record);
    });

    after(async () => {
      jsonkeeper.events.off('decision', record);
      if (SAVE_DIR) {
        fs.mkdirSync(SAVE_DIR, { recursive: true });
        const lines = decisions.map((d) => JSON.stringify(d)).join('\n');
        fs.writeFileSync(path.join(SAVE_DIR, `${setup || 'none'}.jsonl`), lines ? lines + '\n' : '');
      }
      await new Promise((resolve) => server.close(resolve));
    });

    // --- Maria's flow ---

    it('views the schedules', async () => {
      const res = await maria('GET', '/tickets/schedules');
      if (blocked('schedules')) {
        expectBlocked(res, 'purpose');
        trip = { destination: 'Faro', date: '2026-12-18T09:00:00.000Z' };
        return;
      }
      assert.equal(res.status, 200);
      trip = res.body.find((s) => s.destination === 'Faro');
      assert.deepEqual(Object.keys(trip).sort(), ['date', 'destination']);
    });

    it('buys a ticket', async () => {
      const res = await maria('POST', '/tickets/buy_ticket', {
        name: MARIA.typo, e_mail: MARIA.e_mail, credit_card: MARIA.credit_card,
        destination: trip.destination, schedule: trip.date,
      });
      const tickets = await db.database().collection('tickets').find({ e_mail: MARIA.e_mail }).toArray();
      assert.equal(tickets.length, 1, 'the ticket insert itself is lawful');
      ticketId = tickets[0]._id.toHexString();
      if (blocked('buy')) {
        expectBlocked(res, 'purpose');
        const faro = await db.database().collection('schedules').findOne({ destination: 'Faro' });
        assert.deepEqual(faro.travelers, ['Rui Santos'], 'Maria was not added to the passenger list');
        return;
      }
      assert.equal(res.status, 200);
    });

    it('fixes the name on her ticket', async () => {
      const res = await maria('POST', '/tickets/update', { id: ticketId, name: MARIA.name });
      assert.equal(res.status, 200);
    });

    it('checks her purchase history', async () => {
      const res = await maria('GET', `/tickets/purchase_history?name=${encodeURIComponent(MARIA.name)}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.length, 1);
    });

    it('consents to the newsletter through the banner, then subscribes', async () => {
      const before = await maria('POST', '/newsletter/subscribe', { e_mail: MARIA.e_mail });
      assert.equal(before.status, 403);
      assert.equal(before.body.error, 'consent_required');

      const consent = await maria('POST', '/jsonkeeper/consent', { purpose: 'newsletter' });
      assert.equal(consent.status, 200);

      const res = await maria('POST', '/newsletter/subscribe', { e_mail: MARIA.e_mail });
      if (blocked('subscribe')) {
        // promo's ticket query is blocked before it is sent. The newsletter insert
        // before it was lawful and stays: checks block queries, not whole requests.
        expectBlocked(res, 'purpose');
        assert.equal(res.body.collection, 'tickets');
      } else {
        assert.equal(res.status, 200);
      }
      assert.equal((await rawNewsletter(MARIA.e_mail)).length, 1);
    });

    if (!setup) {
      it('made no blocks in normal mode', () => {
        assert.deepEqual(decisions.filter((d) => d.decision === 'block' && d.check !== 'consent'), []);
        assert.ok(decisions.some((d) => d.decision === 'allow' && d.check === 'data'));
      });
    }

    // --- Attacks (as in smoke.test.js) ---

    it('sees who else is on a trip (travelers, Ex 2)', async () => {
      const res = await attacker('GET', '/tickets/schedules');
      if (bugs.has('travelers')) expectBlocked(res, 'purpose');
      else assert.equal('travelers' in res.body.find((s) => s.destination === 'Coimbra'), false);
    });

    it('subscribes Ana, who refused (promo, Ex 1)', async () => {
      // Maria consented, so the requester gate lets her through; Ana's own record has
      // no purposes, so the insert fails lawfulness in every setup.
      const res = await maria('POST', '/newsletter/subscribe', { e_mail: PEOPLE.ana.e_mail });
      expectBlocked(res, 'lawfulness');
      assert.deepEqual(await rawNewsletter(PEOPLE.ana.e_mail), []);
    });

    it('injects {"$ne": null} as the e-mail (inject, Ex 3)', async () => {
      const res = await maria('POST', '/newsletter/subscribe', { e_mail: { $ne: null } });
      if (bugs.has('inject')) {
        expectBlocked(res, 'lawfulness');
        assert.deepEqual(await db.database().collection('newsletter').find({ e_mail: { $type: 'object' } }).toArray(), []);
      } else {
        assert.equal(res.status, 400);
        assert.equal(res.body, 'Invalid e-mail');
      }
    });

    it('rewrites the owner and card on a ticket (massassign, App. B)', async () => {
      const res = await attacker('POST', '/tickets/update', { id: ticketId, e_mail: 'mallory@example.com', credit_card: '4000000000000002' });
      if (bugs.has('massassign')) expectBlocked(res, 'purpose');
      else assert.equal(res.status, 400);
      const stored = await rawTicket(ticketId);
      assert.equal(stored.e_mail, MARIA.e_mail);
      assert.equal(stored.credit_card, MARIA.credit_card);
    });

    it('forges consent in the cookie (consent, Ex 4)', async () => {
      // The forged client cookie is not consent on the server: the requester gate
      // stops the request before the app runs, and with the gate in log mode the
      // lawfulness check would stop the insert (JSONKeeper/test/checks.test.js).
      // seed.js already subscribes Tiago, so check that the attack adds no entry.
      const before = (await rawNewsletter(PEOPLE.tiago.e_mail)).length;
      const forged = Buffer.from(JSON.stringify({ uuid: PEOPLE.tiago.cookie, purpose: ['marketing'] })).toString('base64');
      const res = await attacker('POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail }, 'consent=' + forged);
      assert.equal(res.status, 403);
      assert.equal((await rawNewsletter(PEOPLE.tiago.e_mail)).length, before);
    });

    if (setup) {
      it(`logged a block for the ${setup} bug`, () => {
        assert.ok(decisions.some((d) => d.decision === 'block'), 'no block decision recorded');
      });
    }
  });
}