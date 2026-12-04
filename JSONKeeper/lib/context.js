'use strict';
// Per-request context through AsyncLocalStorage, so the driver hook knows which
// request a query belongs to without the app passing anything along. This
// replaces RuleKeeper's request-context package.
//
// A store holds:
//   req        the Express request (operation name, request input)
//   user       { id, kind } -- kind 'user' (session/JWT) or 'transient' (cookie only)
//   endpoint   "METHOD /route" from the manifest, matched before Express routes
//   consent    purposes the requester consented to (Set), when a consent store is set up
//   keeper     the JSONKeeper instance (policy, consent store, mode), if any
//   internal   true inside runInternal()
const { AsyncLocalStorage } = require('node:async_hooks');
const { isPlainObject } = require('./paths');

const als = new AsyncLocalStorage();

// Runs next() inside a new context. Mount after the body parsers: body-parser
// finishes reading the request in a stream callback, which does not carry the
// context forward.
function run(store, next) {
  als.run(Object.assign({ internal: false }, store), next);
}

// Logging-only middleware (step 2): the request, no user or consent.
function middleware() {
  return function jsonkeeperContext(req, res, next) {
    run({ req }, next);
  };
}

function current() {
  return als.getStore() || null;
}

// Runs fn with the internal flag set, like RuleKeeper's markAsInternalQuery, so the
// hook's own lookups (owner queries in step 5) are not checked. Unlike a "mark the
// next query" flag, this cannot leak to a query from a concurrent request.
function runInternal(fn) {
  const store = als.getStore();
  return als.run(Object.assign({}, store, { internal: true }), fn);
}

// "METHOD /route" for the request, e.g. "POST /tickets/buy_ticket".
// Inside a handler Express has set req.route, which is the most precise; before
// that, the route matched from the manifest; otherwise the raw path.
function operationOf(store) {
  if (!store || !store.req) return null;
  const req = store.req;
  if (req.route && typeof req.route.path === 'string') {
    const path = (req.baseUrl || '') + (req.route.path === '/' && req.baseUrl ? '' : req.route.path);
    return req.method + ' ' + (path || '/');
  }
  if (store.endpoint) return store.endpoint;
  return req.method + ' ' + (((req.baseUrl || '') + (req.path || '')) || '/');
}

// --- Request input ---

// Stable JSON with sorted keys, so { $ne: null } from the body and from a filter
// compare equal however they were built.
function canonical(value) {
  return JSON.stringify(value, (key, v) => {
    if (isPlainObject(v)) {
      const sorted = {};
      Object.keys(v).sort().forEach((k) => { sorted[k] = v[k]; });
      return sorted;
    }
    return v;
  });
}

// Every object and array inside req.body, req.query and req.params, as canonical JSON.
function requestShapes(store) {
  if (store.shapes) return store.shapes;
  const shapes = new Set();
  const visit = (value) => {
    if (Array.isArray(value)) {
      shapes.add(canonical(value));
      value.forEach(visit);
    } else if (isPlainObject(value)) {
      shapes.add(canonical(value));
      Object.keys(value).forEach((k) => visit(value[k]));
    }
  };
  const req = store.req;
  [req.body, req.query, req.params].forEach(visit);
  store.shapes = shapes;
  return shapes;
}

// Where an operator object came from: 'request' if the same object appears in the
// request's input (the NoSQL injection signature), 'code' if not, 'unknown' when
// the query runs outside a request.
function sourceOf(value, store) {
  if (!store || !store.req) return 'unknown';
  return requestShapes(store).has(canonical(value)) ? 'request' : 'code';
}

module.exports = {
  run,
  middleware,
  current,
  runInternal,
  operationOf,
  sourceOf,
  canonical,
};
