const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const jsonkeeper = require('jsonkeeper');
const db = require('./db');
const { parseBugs } = require('./utils/bugs');

const POLICY = path.join(__dirname, 'manifest', 'webus.policy.json');

// Load routes
const indexRouter = require('./routes');
const ticketRouter = require('./routes/tickets');
const newsletterRouter = require('./routes/newsletter');

// Builds the app. The database is connected separately (db.connect), so tests can
// point it at mongodb-memory-server and build one app per bug setup.
// options.bugs: same format as WEBUS_BUGS (comma-separated string or array);
// defaults to the WEBUS_BUGS environment variable.
// options.jsonkeeper: 'log' (record only, the default) or 'enforce' (block);
// defaults to the JSONKEEPER_MODE environment variable.
function createApp(options) {
  const opts = options || {};
  const app = express();

  app.locals.bugs = parseBugs(opts.bugs !== undefined ? opts.bugs : process.env.WEBUS_BUGS);

  const keeper = jsonkeeper.create({
    policy: jsonkeeper.Policy.load(POLICY),
    consents: () => db.database().collection('consents'), // raw: the store's queries are not the app's
    mode: opts.jsonkeeper || process.env.JSONKEEPER_MODE || 'log',
  });
  app.locals.jsonkeeper = keeper;

  app.use(cookieParser());
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  // After the body parsers: the context must start once the body has been read.
  app.use(keeper.consentEndpoint());
  app.use(keeper.middleware());

  app.use('/', indexRouter);
  app.use('/tickets', ticketRouter);
  app.use('/newsletter', newsletterRouter);
  // Step 5: a JSONKeeperViolation passed to next() becomes a 403. Webus's controllers
  // catch their own errors, so for them the 403 comes from the violation being kept on
  // the request (JSONKeeper/lib/keeper.js); this handler covers anything that propagates.
  app.use(keeper.errorHandler());

  return app;
}

module.exports = createApp;