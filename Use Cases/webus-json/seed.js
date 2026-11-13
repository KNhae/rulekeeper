// Seed data for the three original collections (tickets, schedules, newsletter)
// and reset(), which drops and reseeds them. Tests call reset() before each run.
// Run directly (npm run seed) to reset the database named in DATABASE.
const db = require('./db');

const COLLECTIONS = ['tickets', 'schedules', 'newsletter'];

function utc(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute || 0));
}

// credit_card is a string: 16-digit numbers lose precision and leading zeros as JS numbers.
// Every ticket carries e_mail, the field that will identify a record's owner.
const PEOPLE = {
  joao: { name: 'Joao Silva', e_mail: 'joao.silva@example.com', credit_card: '4111111111111111' },
  ana: { name: 'Ana Costa', e_mail: 'ana.costa@example.com', credit_card: '0412345678901234' },
  rui: { name: 'Rui Santos', e_mail: 'rui.santos@example.com', credit_card: '5555555555554444' },
};

function buildSeed() {
  const schedules = [];
  const tickets = [];

  // Two trips in 2019, before the promo's intended 2020 cutoff.
  schedules.push({ destination: 'Lisbon', date: utc(2019, 6, 1, 8), travelers: [] });
  schedules.push({ destination: 'Lisbon', date: utc(2019, 7, 1, 8), travelers: [] });
  // Monthly Lisbon and Porto runs through 2025.
  for (let month = 1; month <= 12; month++) {
    schedules.push({ destination: 'Lisbon', date: utc(2025, month, 1, 8), travelers: [] });
    schedules.push({ destination: 'Porto', date: utc(2025, month, 1, 14), travelers: [] });
  }
  // Upcoming trips. Maria buys one in the smoke test.
  schedules.push({ destination: 'Faro', date: utc(2026, 12, 18, 9), travelers: [] });
  schedules.push({ destination: 'Coimbra', date: utc(2026, 12, 19, 14, 30), travelers: [] });

  function book(person, destination, date) {
    tickets.push({
      name: person.name,
      e_mail: person.e_mail,
      destination: destination,
      date: date,
      credit_card: person.credit_card,
    });
    const trip = schedules.find(function (s) {
      return s.destination === destination && s.date.getTime() === date.getTime();
    });
    if (!trip) throw new Error('Seed books a trip that does not exist: ' + destination + ' ' + date.toISOString());
    trip.travelers.push(person.name);
  }

  // Joao: 10 trips in 2025, a frequent traveler under either promo cutoff.
  for (let month = 1; month <= 10; month++) book(PEOPLE.joao, 'Lisbon', utc(2025, month, 1, 8));
  // Ana: 10 trips, but 2 are from 2019. Frequent only under the literal new Date(2020) cutoff.
  book(PEOPLE.ana, 'Lisbon', utc(2019, 6, 1, 8));
  book(PEOPLE.ana, 'Lisbon', utc(2019, 7, 1, 8));
  for (let month = 1; month <= 8; month++) book(PEOPLE.ana, 'Porto', utc(2025, month, 1, 14));
  // Rui: one upcoming trip.
  book(PEOPLE.rui, 'Faro', utc(2026, 12, 18, 9));

  const newsletter = [{ e_mail: PEOPLE.joao.e_mail }];

  return { tickets: tickets, schedules: schedules, newsletter: newsletter };
}

// Drops and reseeds the collections. Uses the raw database, not db.collection(),
// so seeding stays out of anything that wraps the app's collection objects.
async function reset() {
  const database = db.database();
  const seed = buildSeed();
  const counts = {};
  for (const name of COLLECTIONS) {
    await database.collection(name).drop().catch(function (err) {
      if (err.codeName !== 'NamespaceNotFound') throw err;
    });
    await database.collection(name).insertMany(seed[name]);
    counts[name] = seed[name].length;
  }
  return counts;
}

module.exports = { reset, buildSeed, PEOPLE };

if (require.main === module) {
  db.connect(process.env.DATABASE)
    .then(reset)
    .then(function (counts) {
      console.log('Seeded', counts);
    })
    .catch(function (err) {
      console.error(err);
      process.exitCode = 1;
    })
    .then(db.close);
}
