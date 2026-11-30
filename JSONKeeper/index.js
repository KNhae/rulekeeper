'use strict';
// JSONKeeper: RuleKeeper's GDPR checks for apps that use the official MongoDB
// driver instead of Mongoose. Step 2: the driver hook, logging only.
const { wrapCollection, HOOKED_METHODS } = require('./lib/hook');
const context = require('./lib/context');
const { events } = require('./lib/log');
const paths = require('./lib/paths');
const extract = require('./lib/extract');

module.exports = {
  wrapCollection,
  middleware: context.middleware,
  runInternal: context.runInternal,
  events,
  HOOKED_METHODS,
  // Exposed for tests and tooling.
  paths,
  extract,
};
