'use strict';
// jsonkeeper.create(options): one JSONKeeper set up for an app.
//
//   const keeper = jsonkeeper.create({
//     policy: Policy.load('manifest/app.policy.json'),
//     consents: () => db.collection('consents'),  // raw collection, not wrapped
//     mode: 'enforce',                            // or 'log'
//   });
//   app.use(express.json());
//   app.use(keeper.consentEndpoint());   // POST/GET/DELETE /jsonkeeper/consent
//   app.use(keeper.middleware());        // context + consent gate
//   ... routers ...
//   app.use(keeper.errorHandler());      // JSONKeeperViolation -> 403
//
// Step 4: who is asking, which operation, and the requester's consent (RuleKeeper's
// hooks/context.js and hooks/cookies.js). Step 5: the data checks the hook runs on
// every query (lib/checks.js).
const crypto = require('node:crypto');
const context = require('./context');
const { ConsentStore } = require('./consent');
const { createChecker, violationBody } = require('./checks');
const log = require('./log');

const MODES = ['log', 'enforce'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Logged-in users, the ways RuleKeeper looked for them: a session (req.user, e.g.
// Passport), express-jwt (req.payload.id), or res.locals.rulekeeper.username.
function defaultIdentify(req, res) {
  if (req.user && (req.user.id || req.user._id)) return String(req.user.id || req.user._id);
  if (req.payload && req.payload.id) return String(req.payload.id);
  const locals = res.locals && (res.locals.jsonkeeper || res.locals.rulekeeper);
  if (locals && locals.username) return String(locals.username);
  return null;
}

// "METHOD /route/:param" -> matcher, like RuleKeeper's getMatchedRoute but over the
// manifest's routes, so the operation is known before Express routes the request.
function routeMatcher(endpoints) {
  const routes = endpoints.map((endpoint) => {
    const space = endpoint.indexOf(' ');
    const method = endpoint.slice(0, space);
    const pattern = endpoint.slice(space + 1).replace(/\/+$/, '') || '/';
    const source = pattern.split('/').map((part) => (part.startsWith(':')
      ? '[^/]+'
      : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
    return { endpoint, method, regex: new RegExp('^' + source + '/?$', 'i') };
  });
  return (method, path) => {
    const route = routes.find((r) => r.method === method && r.regex.test(path));
    return route ? route.endpoint : null;
  };
}

class ConsentRequired extends Error {
  constructor(purpose, operation, data) {
    super(`Consent required for purpose "${purpose}"`);
    this.name = 'JSONKeeperConsentRequired';
    this.status = 403;
    this.purpose = purpose;
    this.operation = operation;
    this.data = data;
  }
}

function create(options) {
  const opts = options || {};
  const mode = opts.mode || 'log';
  if (MODES.indexOf(mode) === -1) throw new Error(`jsonkeeper: mode must be one of ${MODES.join(', ')}`);
  const policy = opts.policy || null;
  const store = opts.consents ? new ConsentStore(opts.consents) : null;
  const identify = opts.identify || defaultIdentify;
  const cookieName = opts.cookieName || 'jsonkeeper';
  const consentPath = opts.consentPath || '/jsonkeeper/consent';
  const match = policy ? routeMatcher(Object.keys(policy.data.operations)) : () => null;

  // Who is asking: a logged-in user, or a transient user known by a cookie. A
  // transient user without a valid cookie gets a new one (paper, Section 3.3).
  function identifyRequest(req, res) {
    const id = identify(req, res);
    if (id) return { id, kind: 'user' };
    const cookie = req.cookies && req.cookies[cookieName];
    if (typeof cookie === 'string' && UUID.test(cookie)) return { id: cookie, kind: 'transient' };
    const fresh = crypto.randomUUID();
    res.cookie(cookieName, fresh, { httpOnly: true, sameSite: 'lax' });
    if (req.cookies) req.cookies[cookieName] = fresh;
    return { id: fresh, kind: 'transient' };
  }

  // Purposes of the operation that need the requester's consent and lack it.
  function missingConsent(operation, consent) {
    if (!operation || !policy) return [];
    return operation.purposes.filter((p) => {
      const basis = policy.lawfulBasis(p);
      return basis && basis.requiresConsent && !consent.has(p);
    });
  }

  function decide(entry) {
    log.decision(Object.assign({ mode }, entry));
  }

  const checker = policy ? createChecker({ policy, consents: store, mode, decide }) : null;

  // How a block becomes a 403 (step 5). The hook throws JSONKeeperViolation before
  // the write runs or before the read result reaches the app. An app that passes
  // errors to next() gets the 403 from errorHandler(). Many apps (Webus included)
  // catch every database error and answer 400 or 500 themselves, so the violation
  // is also kept on the request: whatever the app then sends is replaced by the 403.
  // App code cannot turn a violation into a success.
  function stickyViolation(res, state) {
    const send = res.send;
    res.send = function jsonkeeperSend() {
      const violation = state.violations[0];
      if (mode === 'enforce' && violation && !state.answered) {
        state.answered = true;
        this.status(403);
        this.set('Content-Type', 'application/json; charset=utf-8');
        return send.call(this, JSON.stringify(violationBody(violation)));
      }
      return send.apply(this, arguments);
    };
  }

  function errorHandler() {
    return function jsonkeeperErrors(err, req, res, next) {
      if (!err || err.name !== 'JSONKeeperViolation' || res.headersSent) { next(err); return; }
      res.status(403).json(err.toJSON());
    };
  }

  // Context middleware and consent gate (RuleKeeper's hooks/cookies.js). Before
  // the app runs, a requester who has not consented to a consent-based purpose of
  // the operation gets 403 with the missing purpose, so the client can show a
  // banner and retry after POST /jsonkeeper/consent. In 'log' mode the decision is
  // only logged.
  function middleware() {
    return function jsonkeeper(req, res, next) {
      const user = identifyRequest(req, res);
      const endpoint = match(req.method, req.path);
      const operation = endpoint && policy ? policy.operation(endpoint) : null;
      const ready = store ? store.purposes(user) : Promise.resolve([]);

      ready.then((purposes) => {
        const consent = new Set(purposes);
        const missing = missingConsent(operation, consent);
        if (missing.length) {
          decide({ check: 'consent', decision: 'block', operation: endpoint, user, missing });
          if (mode === 'enforce') {
            const err = new ConsentRequired(missing[0], endpoint, policy.maxData(missing[0]));
            res.status(403).json({
              error: 'consent_required',
              operation: endpoint,
              purpose: err.purpose,
              data: err.data,
              consent: consentPath,
            });
            return;
          }
        } else if (operation) {
          decide({ check: 'consent', decision: 'allow', operation: endpoint, user });
        }
        // state is shared by reference with runInternal's copies of the store.
        const state = { violations: [] };
        stickyViolation(res, state);
        context.run({ req, user, endpoint, consent, keeper: api, state }, next);
      }, next);
    };
  }

  // POST   {purpose}  grant consent to a purpose
  // DELETE {purpose}  withdraw it
  // GET               list the requester's purposes
  // Consent is recorded on the server against the requester's id; a client cookie
  // claiming consent counts for nothing.
  function consentEndpoint() {
    return function jsonkeeperConsent(req, res, next) {
      if (req.path !== consentPath) { next(); return; }
      if (!store) { res.status(501).json({ error: 'no consent store configured' }); return; }
      const user = identifyRequest(req, res);
      const purpose = req.body && req.body.purpose;
      const respond = (purposes) => res.status(200).json({ user: user.kind, purposes });

      if (req.method === 'GET') {
        store.purposes(user).then(respond, next);
        return;
      }
      if (req.method !== 'POST' && req.method !== 'DELETE') { next(); return; }
      if (typeof purpose !== 'string' || (policy && !policy.lawfulBasis(purpose))) {
        res.status(400).json({ error: 'unknown purpose', purpose: purpose === undefined ? null : purpose });
        return;
      }
      const change = req.method === 'POST' ? store.grant(user, purpose) : store.withdraw(user, purpose);
      change.then((purposes) => {
        decide({ check: 'consent-change', decision: req.method === 'POST' ? 'grant' : 'withdraw', user, purpose });
        respond(purposes);
      }, next);
    };
  }

  const api = {
    mode,
    policy,
    consents: store,
    middleware,
    consentEndpoint,
    errorHandler,
    checker,
    identify: identifyRequest,
    matchEndpoint: match,
  };
  return api;
}

module.exports = { create, ConsentRequired, MODES };