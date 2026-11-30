// Phase 4 smoke test: Maria's flow, with no bug flags and with each flag on its own.
// The bugs leak or over-collect but must not break the flow, so every setup passes.
// After the flow, an attacker sends the inputs that exploit each bug: the clean app
// rejects or ignores them, and the flag that hosts the bug lets them through.
// WEBUS_BUGS=<subset> runs only that setup, e.g. WEBUS_BUGS=promo,consent npm test.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ObjectId } = require('mongodb');

const createApp = require('../app');
const db = require('../db');
const { reset, PEOPLE } = require('../seed');
const { KNOWN } = require('../utils/bugs');

const SETUPS = process.env.WEBUS_BUGS !== undefined ? [process.env.WEBUS_BUGS] : [''].concat(KNOWN);

const MARIA = {
  typo: 'Maria Ferrera',
  name: 'Maria Ferreira',
  e_mail: 'maria.ferreira@example.com',
  credit_card: '0123456789012345', // leading zero survives because it is stored as a string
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

function encodeConsent(consent) {
  return Buffer.from(JSON.stringify(consent)).toString('base64');
}

function decodeConsent(setCookies) {
  const line = setCookies.find((c) => c.startsWith('consent='));
  if (!line) return null;
  const value = decodeURIComponent(line.slice('consent='.length).split(';')[0]);
  return JSON.parse(Buffer.from(value, 'base64').toString());
}

// Reads straight from the database, outside the app.
function rawTicket(id) {
  return db.database().collection('tickets').findOne({ _id: new ObjectId(id) });
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

for (const setup of SETUPS) {
  describe(`Maria's flow, bugs: ${setup || 'none'}`, () => {
    let server;
    let base;
    let bugs;
    let trip;
    let ticketId;

    async function call(method, path, body, headers) {
      const init = { method, headers: Object.assign({}, headers) };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetch(base + path, init);
      return { status: res.status, headers: res.headers, body: await res.json() };
    }

    before(async () => {
      await reset();
      const app = createApp({ bugs: setup });
      bugs = app.locals.bugs;
      server = await listen(app);
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(() => new Promise((resolve) => server.close(resolve)));

    it('views the schedules', async () => {
      const res = await call('GET', '/tickets/schedules');
      assert.equal(res.status, 200);
      assert.equal(res.body.length, 28);

      trip = res.body.find((s) => s.destination === 'Faro');
      assert.ok(trip, 'the Faro trip is listed');
      assert.equal(trip.date, '2026-12-18T09:00:00.000Z');

      if (bugs.has('travelers')) {
        assert.deepEqual(trip.travelers, ['Rui Santos'], 'full rows include who is on the trip');
      } else {
        assert.deepEqual(Object.keys(trip).sort(), ['date', 'destination']);
      }
    });

    it('buys a ticket', async () => {
      const res = await call('POST', '/tickets/buy_ticket', {
        name: MARIA.typo,
        e_mail: MARIA.e_mail,
        credit_card: MARIA.credit_card,
        destination: trip.destination,
        schedule: trip.date,
      });
      assert.equal(res.status, 200);

      const ticket = res.body.createdTicket;
      assert.match(ticket._id, /^[0-9a-f]{24}$/);
      assert.equal(ticket.credit_card, MARIA.credit_card);
      assert.equal(ticket.date, trip.date);
      ticketId = ticket._id;

      if (bugs.has('travelers')) {
        assert.deepEqual(res.body.updatedSchedule.travelers, ['Rui Santos', MARIA.typo]);
      } else {
        assert.equal(res.body.updatedSchedule, undefined);
      }
    });

    it('fixes the name on her ticket', async () => {
      const res = await call('POST', '/tickets/update', { id: ticketId, name: MARIA.name });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { matchedCount: 1, modifiedCount: 1 });
    });

    it('checks her purchase history', async () => {
      const res = await call('GET', `/tickets/purchase_history?name=${encodeURIComponent(MARIA.name)}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, [{ name: MARIA.name, destination: 'Faro', date: trip.date }]);
    });

    it('subscribes to the newsletter', async () => {
      const res = await call('POST', '/newsletter/subscribe', { e_mail: MARIA.e_mail });
      assert.equal(res.status, 200);
      assert.equal(res.body.subscribedEmail.e_mail, MARIA.e_mail);

      if (bugs.has('promo')) {
        assert.equal(res.body.frequentTraveler, false);
      } else {
        assert.equal('frequentTraveler' in res.body, false);
      }

      const cookies = res.headers.getSetCookie().join('; ');
      if (bugs.has('consent')) {
        assert.match(cookies, /consent=/);
      } else {
        assert.doesNotMatch(cookies, /consent=/);
      }
    });

    // --- Attacks ---

    it('sees who else is on a trip (travelers, Ex 2)', async () => {
      const res = await call('GET', '/tickets/schedules');
      const coimbra = res.body.find((s) => s.destination === 'Coimbra');
      if (bugs.has('travelers')) {
        assert.deepEqual(coimbra.travelers, [PEOPLE.beatriz.name]);
      } else {
        assert.equal('travelers' in coimbra, false);
      }
    });

    it('subscribes someone who refused marketing (promo, Ex 1)', async () => {
      // Ana's consent record has no purposes, yet promo reads her tickets for marketing.
      const res = await call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.ana.e_mail });
      assert.equal(res.status, 200);
      if (bugs.has('promo')) {
        assert.equal(res.body.frequentTraveler, true, '10 tickets under the literal 2020 cutoff');
      } else {
        assert.equal('frequentTraveler' in res.body, false);
      }
    });

    it('injects {"$ne": null} as the e-mail (inject, Ex 3)', async () => {
      const res = await call('POST', '/newsletter/subscribe', { e_mail: { $ne: null } });
      if (bugs.has('inject')) {
        assert.equal(res.status, 200);
        // Matches every ticket in the database, so the attacker counts as a frequent traveler.
        assert.equal(res.body.frequentTraveler, true);
      } else {
        assert.equal(res.status, 400);
        assert.equal(res.body, 'Invalid e-mail');
      }
    });

    it('injects an operator into the purchase history query', async () => {
      // Express parses ?name[$ne]=x into { $ne: 'x' }. No flag hosts this one: always rejected.
      const res = await call('GET', '/tickets/purchase_history?name[$ne]=x');
      assert.equal(res.status, 400);
    });

    it('rewrites the owner and card on a ticket (massassign, App. B)', async () => {
      const attack = { id: ticketId, e_mail: 'mallory@example.com', credit_card: '4000000000000002' };
      const res = await call('POST', '/tickets/update', attack);
      const stored = await rawTicket(ticketId);
      if (bugs.has('massassign')) {
        assert.equal(res.status, 200);
        assert.equal(stored.e_mail, attack.e_mail);
        assert.equal(stored.credit_card, attack.credit_card);
      } else {
        assert.equal(res.status, 400);
        assert.equal(res.body, 'Nothing to update');
        assert.equal(stored.e_mail, MARIA.e_mail);
        assert.equal(stored.credit_card, MARIA.credit_card);
      }
    });

    it('forges consent in the cookie (consent, Ex 4)', async () => {
      // The client claims a marketing consent the server never recorded.
      const forged = { uuid: PEOPLE.tiago.cookie, purpose: ['marketing'] };
      const res = await call('POST', '/newsletter/subscribe', { e_mail: PEOPLE.tiago.e_mail }, {
        cookie: 'consent=' + encodeConsent(forged),
      });
      assert.equal(res.status, 200);
      const consent = decodeConsent(res.headers.getSetCookie());
      if (bugs.has('consent')) {
        // The app trusts and re-signs whatever the client sent.
        assert.deepEqual(consent, { uuid: forged.uuid, purpose: ['marketing', 'newsletter'] });
      } else {
        assert.equal(consent, null);
      }
    });
  });
}
