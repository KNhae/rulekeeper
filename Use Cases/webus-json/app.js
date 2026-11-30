const express = require('express');
const cookieParser = require('cookie-parser');
const jsonkeeper = require('jsonkeeper');
const { parseBugs } = require('./utils/bugs');

// Load routes
const indexRouter = require('./routes');
const ticketRouter = require('./routes/tickets');
const newsletterRouter = require('./routes/newsletter');

// Builds the app. The database is connected separately (db.connect), so tests can
// point it at mongodb-memory-server and build one app per bug setup.
// options.bugs: same format as WEBUS_BUGS (comma-separated string or array);
// defaults to the WEBUS_BUGS environment variable.
function createApp(options) {
  const opts = options || {};
  const app = express();

  app.locals.bugs = parseBugs(opts.bugs !== undefined ? opts.bugs : process.env.WEBUS_BUGS);

  app.use(cookieParser());
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  // After the body parsers: the context must start once the body has been read.
  app.use(jsonkeeper.middleware());

  app.use('/', indexRouter);
  app.use('/tickets', ticketRouter);
  app.use('/newsletter', newsletterRouter);

  return app;
}

module.exports = createApp;
