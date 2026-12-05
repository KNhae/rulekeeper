'use strict';
// Step 5: the runtime compliance checks, RuleKeeper's three Rego rules (paper,
// Figure 7) ported to plain JavaScript.
//
// Why not OPA: RuleKeeper compiles its Rego policies to WebAssembly and evaluates them
// with @open-policy-agent/opa-wasm, with the policy data synced from the Manager. Here
// the policy is already a JSON object built by our Parser, the rules are three set
// lookups, and the data the rules need (owners, consents) has to be fetched by the hook
// anyway. Plain JavaScript keeps one language, needs no build step for .rego files, and
// lets the tests call the rules directly. The cost is that the rules are no longer a
// separate, declarative artifact; lib/checks.js is the single place they live.
//
// For every query, with the operation's purposes P:
//   0. Declared (RuleKeeper's access check): an operation the manifest does not
//      declare may not touch personal data.
//   1. Purpose limitation: every personal data item is collected for some p in P.
//   2. Data minimization: that p's maximum data includes the item.
//   3. Lawfulness: if every purpose that justifies an item rests on consent, every
//      owner of the data has consented to one of them. Purposes on another lawful
//      basis (contract, legitimate interests, legal obligation) need no consent.
//
// Which paths count: everything the query reads, writes, filters on, or computes
// with (aggregate). Matching on a field is processing too (GDPR Art. 4(2): "use",
// "consultation"), and a filter on other people's e-mails leaks whether they exist
// even when nothing is returned, so filter-only fields are checked like reads.
//
// Rules 0-2 need only the policy and run synchronously, before a query is sent.
// Rule 3 needs the owners and their consent, so it is async and runs before a write
// is sent and before each read result is handed to the app.

class JSONKeeperViolation extends Error {
  constructor(decision) {
    super(decision.reason);
    this.name = 'JSONKeeperViolation';
    this.status = 403;
    this.decision = decision;
  }

  toJSON() {
    const d = this.decision;
    return violationBody(d);
  }
}

// What the client is told. No owner ids: they may be other people's data.
function violationBody(d) {
  return {
    error: 'jsonkeeper_violation',
    check: d.check,
    operation: d.operation,
    collection: d.collection,
    method: d.method,
    reason: d.reason,
  };
}

// --- Owners ---

// Values at a policy path in a document: "e_mail", "a.b", "travelers[]", "items[].owner".
// A missing value is reported as undefined; an empty array has no owners.
function valuesAt(doc, path) {
  const tokens = path.split('.');
  const out = [];
  (function walk(value, i) {
    if (i === tokens.length) { out.push(value); return; }
    if (!value || typeof value !== 'object') { out.push(undefined); return; }
    let token = tokens[i];
    const each = token.endsWith('[]');
    if (each) token = token.slice(0, -2);
    const next = value[token];
    if (!each) { walk(next, i + 1); return; }
    if (!Array.isArray(next)) { out.push(next === undefined ? undefined : next); return; }
    next.forEach((item) => walk(item, i + 1));
  }(doc, 0));
  return out;
}

// An owner id, or null if the value cannot identify a person (missing, an object
// such as an injected {"$ne": null}, an empty string).
function ownerId(value) {
  if (typeof value === 'string') return value ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (value && typeof value === 'object' && typeof value.toHexString === 'function') return value.toHexString();
  return null;
}

// { ids, unknown, missing } for one document: missing means the owner path is absent
// (e.g. projected away), unknown means a value is there but identifies nobody.
function ownersOf(doc, path) {
  const ids = [];
  let unknown = false;
  let missing = false;
  for (const value of valuesAt(doc, path)) {
    if (value === undefined) { missing = true; continue; }
    const id = ownerId(value);
    if (id) ids.push(id);
    else unknown = true;
  }
  return { ids, unknown, missing };
}

// The policy path as a MongoDB projection key: travelers[] -> travelers.
function projectionKey(path) {
  return path.replace(/\[\]/g, '');
}

// --- Rules ---

function createChecker(options) {
  const policy = options.policy;
  const consents = options.consents || null;
  const mode = options.mode || 'log';
  const decide = options.decide || (() => {});

  // Rules 0-2. Returns { items, violations, needConsent: Map item -> consent purposes }.
  function evaluatePurposes(operation, collection, paths) {
    const items = policy.personalDataAt(collection, paths);
    const result = { items, violations: [], needConsent: new Map() };
    if (!items.length) return result;
    const op = operation ? policy.operation(operation) : null;
    if (!op) {
      result.violations.push({ check: 'undeclared', reason: `undeclared operation ${operation || '(no request)'} touches ${items.join(', ')}` });
      return result;
    }
    for (const item of items) {
      const collectedFor = op.purposes.filter((p) => policy.purposesOfData(item).indexOf(p) !== -1);
      if (!collectedFor.length) {
        result.violations.push({ check: 'purpose', reason: `${item} is not collected for ${op.purposes.join('/')}` });
        continue;
      }
      const within = collectedFor.filter((p) => policy.maxData(p).indexOf(item) !== -1);
      if (!within.length) {
        result.violations.push({ check: 'minimization', reason: `${item} exceeds the maximum data of ${collectedFor.join('/')}` });
        continue;
      }
      // Lawful on its own if any justifying purpose rests on something other than consent.
      const needsConsent = within.every((p) => {
        const basis = policy.lawfulBasis(p);
        return basis && basis.requiresConsent;
      });
      if (needsConsent) result.needConsent.set(item, within);
    }
    return result;
  }

  // Records a block. In enforce mode it also throws; the request is marked so that
  // whatever the app answers becomes a 403 (see keeper.js).
  function block(q, check, reason, extra) {
    const store = q.store || {};
    const decision = Object.assign({
      check,
      decision: 'block',
      operation: q.operation,
      user: store.user || null,
      collection: q.collection,
      method: q.method,
      phase: q.phase,
      reason,
    }, extra || {});
    decide(decision);
    if (store.state) store.state.violations.push(decision);
    if (mode === 'enforce') throw new JSONKeeperViolation(decision);
    return decision;
  }

  // q: { store, operation, collection, method, phase, paths }
  // Rules 0-2 only. Returns the evaluation, so check() can go on to rule 3.
  function checkPurposes(q) {
    const r = evaluatePurposes(q.operation, q.collection, q.paths);
    if (r.violations.length) {
      r.blocked = block(q, r.violations[0].check, r.violations.map((v) => v.reason).join('; '), { items: r.items });
    }
    return r;
  }

  // q as above, plus:
  //   owners(ownerPath) -> Promise<{ ids, unknown }>  the owners of the data involved
  //   inserting                                       true for inserts (owner linking)
  async function check(q) {
    const r = checkPurposes(q);
    if (r.blocked || !r.needConsent.size) return r;

    const purposes = Array.from(new Set([].concat(...r.needConsent.values()))).sort();
    const items = Array.from(r.needConsent.keys()).sort();
    const ownerPath = policy.ownerPath(q.collection);
    if (!ownerPath || !consents) {
      r.blocked = block(q, 'lawfulness', `${q.collection} has no owner path or consent store, so consent to ${purposes.join('/')} cannot be checked`, { items });
      return r;
    }
    const found = await q.owners(ownerPath);
    if (found.unknown) {
      r.blocked = block(q, 'lawfulness', `a document's owner (${ownerPath}) does not identify anyone, so consent to ${purposes.join('/')} cannot be checked`, { items });
      return r;
    }
    const ids = Array.from(new Set(found.ids));
    if (!ids.length) return r; // matched nobody's data

    const records = await consents.recordsOf(ids);

    // RuleKeeper's anonymous_requests hook: a transient user saving a document links
    // their cookie's consent to the document's owner, if the owner has no record of
    // their own. Without this, a visitor who consented and then subscribed would be
    // blocked, because their consent is filed under a cookie and the newsletter
    // document under an e-mail. Nothing proves the e-mail is theirs (Webus has no
    // login); RuleKeeper has the same gap.
    let link = null;
    const user = q.store && q.store.user;
    if (q.inserting && user && user.kind === 'transient' && ids.length === 1 && !records.has(ids[0])) {
      const own = await consents.recordOf(user);
      if (own && (own.dataSubject === null || own.dataSubject === undefined)) {
        records.set(ids[0], Array.isArray(own.purposes) ? own.purposes : []);
        link = { cookie: user.id, dataSubject: ids[0] };
      }
    }

    let withoutConsent = 0;
    for (const id of ids) {
      const given = records.get(id) || [];
      for (const candidates of r.needConsent.values()) {
        if (!candidates.some((p) => given.indexOf(p) !== -1)) { withoutConsent++; break; }
      }
    }
    if (withoutConsent) {
      r.blocked = block(q, 'lawfulness', `${withoutConsent} of ${ids.length} data owner(s) have not consented to ${purposes.join('/')}`, {
        items, owners: ids.length, withoutConsent,
      });
      return r;
    }
    if (link) await consents.link(link.cookie, link.dataSubject);
    r.owners = ids.length;
    return r;
  }

  return { mode, evaluatePurposes, checkPurposes, check };
}

module.exports = {
  JSONKeeperViolation,
  violationBody,
  createChecker,
  valuesAt,
  ownersOf,
  ownerId,
  projectionKey,
};