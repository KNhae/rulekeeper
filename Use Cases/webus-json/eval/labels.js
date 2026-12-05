// Hand labels for evaluation question 3: for each request the hook test sends, the
// queries it should log, worked out by reading the controllers.
//
// Two kinds of truth per query:
//   expect     what the query accesses in this run. Reads depend on the data: the
//              hook only sees fields of documents that come back.
//   potential  what the query could access whatever the data: the fields its
//              projection lets through from any matching document. Given only where
//              it differs from expect.
// test/hook.test.js asserts that the logs equal `expect`. eval/accuracy.js scores
// the saved logs (eval/hook-logs) against both.
//
// No requires beyond the bug list, so the scoring script runs without MongoDB.

const TICKET_FIELDS = ['_id', 'credit_card', 'date', 'destination', 'e_mail', 'name'];
const SCHEDULE_FIELDS = ['_id', 'date', 'destination', 'travelers[]'];
const SUB = 'POST /newsletter/subscribe';

function q(operation, collection, method, fields) {
  return Object.assign({
    operation, collection, method, reads: [], writes: [], filterFields: [],
  }, fields);
}

// Requests in the order the hook test sends them (buy_ticket creates the ticket that
// update changes). Each: { label, expect: [entries], potential?: [entries] }.
function labels(bugs) {
  const promoFind = (reads, injection) => q(SUB, 'tickets', 'find', Object.assign(
    { reads, filterFields: ['date', 'e_mail'] }, injection ? { injection } : {}
  ));
  const subscribe = (reads) => [q(SUB, 'newsletter', 'insertOne', { writes: ['e_mail'] })]
    .concat(bugs.has('promo') ? [promoFind(reads)] : []);

  return [
    {
      label: 'view schedules',
      expect: [q('GET /tickets/schedules', 'schedules', 'find', {
        reads: bugs.has('travelers') ? SCHEDULE_FIELDS : ['date', 'destination'],
      })],
    },
    {
      label: 'buy a ticket',
      expect: [
        q('POST /tickets/buy_ticket', 'tickets', 'insertOne', {
          writes: ['credit_card', 'date', 'destination', 'e_mail', 'name'],
        }),
      ].concat(bugs.has('travelers') ? [q('POST /tickets/buy_ticket', 'schedules', 'findOneAndUpdate', {
        reads: SCHEDULE_FIELDS,
        writes: ['travelers[]'],
        filterFields: ['date', 'destination'],
      })] : []),
    },
    {
      label: 'fix the name on the ticket',
      expect: [q('POST /tickets/update', 'tickets', 'updateOne', { writes: ['name'], filterFields: ['_id'] })],
    },
    {
      label: 'purchase history',
      expect: [q('GET /tickets/purchase_history', 'tickets', 'find', {
        reads: ['date', 'destination', 'name'], filterFields: ['name'],
      })],
    },
    {
      label: 'subscribe (Maria, 1 ticket)',
      expect: subscribe(TICKET_FIELDS),
    },
    {
      label: 'subscribe (Tiago, no tickets)',
      // promo's query still runs, but no document comes back, so nothing is read.
      // It could have read every ticket field: the one data-dependent miss.
      expect: subscribe([]),
      potential: bugs.has('promo') ? subscribe(TICKET_FIELDS) : undefined,
    },
    {
      label: 'attack: purchase history with name[$ne]',
      expect: [], // rejected before any query in every setup
    },
    {
      label: 'attack: subscribe with e_mail {"$ne": null}',
      expect: bugs.has('inject') ? [
        q(SUB, 'newsletter', 'insertOne', { writes: ['e_mail'], injection: ['e_mail'] }),
        promoFind(TICKET_FIELDS, ['e_mail']),
      ] : [],
    },
    {
      label: 'attack: update e_mail and credit_card',
      expect: bugs.has('massassign')
        ? [q('POST /tickets/update', 'tickets', 'updateOne', { writes: ['credit_card', 'e_mail'], filterFields: ['_id'] })]
        : [],
    },
  ];
}

module.exports = { labels, q, TICKET_FIELDS, SCHEDULE_FIELDS };
