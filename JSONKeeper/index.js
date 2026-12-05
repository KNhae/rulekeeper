'use strict';
// JSONKeeper: RuleKeeper's GDPR checks for apps that use the official MongoDB
// driver instead of Mongoose.
// Step 2: the driver hook. Step 3: the policy. Step 4: request context and consent.
// Step 5: the compliance checks.
const { wrapCollection, HOOKED_METHODS } = require('./lib/hook');
const { create, ConsentRequired } = require('./lib/keeper');
const { ConsentStore } = require('./lib/consent');
const { JSONKeeperViolation } = require('./lib/checks');
const { Policy } = require('./lib/policy');
const context = require('./lib/context');
const { events } = require('./lib/log');
const paths = require('./lib/paths');
const extract = require('./lib/extract');

// What the hook knows about the current request: { user, operation, internal }.
function currentRequest() {
  const store = context.current();
  if (!store) return null;
  return { user: store.user || null, operation: context.operationOf(store), internal: !!store.internal };
}

module.exports = {
  create,
  wrapCollection,
  Policy,
  ConsentStore,
  ConsentRequired,
  JSONKeeperViolation,
  currentRequest,
  middleware: context.middleware,
  runInternal: context.runInternal,
  events,
  HOOKED_METHODS,
  // Exposed for tests and tooling.
  paths,
  extract,
};