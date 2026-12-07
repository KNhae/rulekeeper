// Demo server: starts an in-memory MongoDB, seeds it, then starts Webus on it.
// No MongoDB install needed. Data is fresh on every start and gone on exit.
// Usage: JSONKEEPER_MODE=log|enforce WEBUS_BUGS=inject npm run demo
const { MongoMemoryServer } = require('mongodb-memory-server');

(async function main() {
  const mongod = await MongoMemoryServer.create();
  process.env.DATABASE = mongod.getUri('webus');

  const db = require('../db');
  const { reset } = require('../seed');
  await db.connect(process.env.DATABASE);
  console.log('Seeded', await reset());

  require('../bin/www'); // connects to the same DATABASE and starts listening

  const stop = async function () { await mongod.stop(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
