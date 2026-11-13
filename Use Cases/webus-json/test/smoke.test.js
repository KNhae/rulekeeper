// Phase 4 smoke test: Maria's flow, with no bug flags and with each flag on its own.
// The bugs leak or over-collect but must not break the flow, so every setup passes.
// WEBUS_BUGS=<subset> runs only that setup, e.g. WEBUS_BUGS=promo,consent npm test.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');

const createApp = require('../app');
const db = require('../db');
const { reset } = require('../seed');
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

    async function call(method, path, body) {
      const init = { method, headers: {} };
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
  });
}
