// Thin data layer over the official MongoDB driver (no Mongoose).
// Connect once, then hand out collections with db.collection('tickets').
// Controllers call collection() on every request, so this is the one place
// JSONKeeper's proxy will wrap the collection objects.
const { MongoClient } = require('mongodb');

const DEFAULT_URI = 'mongodb://127.0.0.1:27017/webus';

let client = null;
let database = null;

async function connect(uri) {
  if (database) return database;
  client = new MongoClient(uri || DEFAULT_URI);
  await client.connect();
  database = client.db(); // database named in the URI path ("webus" by default)
  return database;
}

function getDatabase() {
  if (!database) throw new Error('db.connect() must be called before using the database');
  return database;
}

function collection(name) {
  return getDatabase().collection(name);
}

async function close() {
  if (!client) return;
  await client.close();
  client = null;
  database = null;
}

module.exports = {
  DEFAULT_URI,
  connect,
  collection,
  database: getDatabase,
  close,
};
