'use strict';
// The driver hook: wraps a MongoDB Collection in a Proxy that records, for every
// query, which fields it filters on, writes and reads (step 2), and runs the
// compliance checks (step 5, lib/checks.js) at three points:
//   before a query is sent    the fields it filters on, writes and computes with
//                             (synchronous, so find() throws before the cursor exists)
//   before a write is sent    + lawfulness, with the owners of the documents it changes
//   before a read is returned + lawfulness, with the owners of each returned document
// Checks only run for requests that went through keeper.middleware() and are not
// internal. A blocked query throws JSONKeeperViolation in 'enforce' mode.
const { flattenInto, newAccumulator, normalizePath } = require('./paths');
const { extractFilter, extractUpdate, extractPipeline } = require('./extract');
const context = require('./context');
const log = require('./log');
const { ownersOf, projectionKey } = require('./checks');

function union() {
  const out = new Set();
  for (const set of arguments) if (set) set.forEach((p) => out.add(p));
  return Array.from(out);
}

// Owners of the data a query involves. sources:
//   inserted  documents being inserted or replacing others (owner is in the document)
//   set       an update document: a new owner value written with $set counts too
//   filters   filters whose matching documents are read or changed: an internal find
//             on the raw collection, projecting only the owner path
//   returned  documents coming back; if one lacks the owner path (projected away),
//             it is looked up by _id
async function findOwners(target, ownerPath, sources, options) {
  const ids = [];
  let unknown = false;
  const key = projectionKey(ownerPath);
  const take = (doc, missingIsUnknown) => {
    const r = ownersOf(doc, ownerPath);
    r.ids.forEach((id) => ids.push(id));
    if (r.unknown || (r.missing && missingIsUnknown)) unknown = true;
    return r;
  };
  const internalFind = (filter) => context.runInternal(
    () => target.find(filter || {}, { projection: { [key]: 1 } }).toArray()
  );

  (sources.inserted || []).forEach((doc) => take(doc, true));
  for (const update of sources.updates || []) {
    const set = update && update.$set;
    if (set && Object.prototype.hasOwnProperty.call(set, key)) take({ [key]: set[key] }, true);
  }
  for (const filter of sources.filters || []) {
    (await internalFind(filter)).forEach((doc) => take(doc, true));
  }
  const lookup = [];
  for (const doc of sources.returned || []) {
    if (!doc || typeof doc !== 'object') continue;
    const r = take(doc, false);
    if (r.missing) {
      if (options && options.byId && doc._id !== undefined) lookup.push(doc._id);
      else unknown = true;
    }
  }
  if (lookup.length) (await internalFind({ _id: { $in: lookup } })).forEach((doc) => take(doc, true));
  return { ids: Array.from(new Set(ids)), unknown };
}

// One query in progress. Collects field sets, then writes a log entry when it settles.
class Query {
  constructor(collection, method) {
    this.store = context.current();
    this.target = collection;
    this.collection = collection.collectionName;
    this.method = method;
    this.reads = new Set();
    this.writes = new Set();
    this.filterFields = new Set();
    this.pipelineFields = null;
    this.operators = [];
    this.notes = [];
    this.done = false;
    this.blocked = null;
  }

  // The checker for this query, or null (no keeper, no policy, or an internal query).
  get checker() {
    const store = this.store;
    if (!store || store.internal || !store.keeper || !store.keeper.checker) return null;
    return store.keeper.checker;
  }

  question(phase, paths) {
    return {
      store: this.store,
      operation: context.operationOf(this.store),
      collection: this.collection,
      method: this.method,
      phase,
      paths,
    };
  }

  // Before sending: rules 0-2 over what the query itself names.
  precheck() {
    const checker = this.checker;
    if (!checker) return;
    const q = this.question('query', union(this.writes, this.filterFields, this.pipelineFields));
    const r = checker.checkPurposes(q);
    if (r.blocked) this.blocked = r.blocked;
  }

  // Full check (rules 0-3). phase 'write': before a write is sent; 'read': before a
  // returned document reaches the app; 'filter': filter-only queries (count, distinct).
  async check(phase, sources) {
    const checker = this.checker;
    if (!checker || this.blocked) return;
    const paths = phase === 'read'
      ? union(this.reads, this.filterFields, this.pipelineFields)
      : union(this.writes, this.filterFields, this.pipelineFields, phase === 'filter' ? this.reads : null);
    const q = this.question(phase, paths);
    q.inserting = Boolean(sources.inserted && sources.inserted.length) && !sources.filters;
    q.owners = (ownerPath) => findOwners(this.target, ownerPath, sources, { byId: this.method !== 'aggregate' });
    const r = await checker.check(q);
    if (r.blocked) this.blocked = r.blocked;
  }

  addOperators(where, operators) {
    for (const op of operators) {
      this.operators.push({
        where,
        path: op.path,
        ops: op.ops,
        source: context.sourceOf(op.value, this.store),
      });
    }
  }

  filter(filter) {
    const acc = extractFilter(filter);
    acc.paths.forEach((p) => this.filterFields.add(p));
    this.addOperators('filter', acc.operators);
  }

  insert(doc) {
    const acc = newAccumulator();
    flattenInto(doc, '', acc);
    acc.paths.forEach((p) => this.writes.add(p));
    this.addOperators('write', acc.operators);
  }

  update(update) {
    const acc = extractUpdate(update);
    acc.paths.forEach((p) => this.writes.add(p));
    this.addOperators('write', acc.operators);
    if (acc.pipeline) this.computes(acc.refs);
  }

  computes(refs) {
    if (!this.pipelineFields) this.pipelineFields = new Set();
    refs.forEach((p) => this.pipelineFields.add(p));
  }

  wholeDocument() {
    this.writes.add('*');
  }

  // Documents coming back to the app. Projections are applied by the server, so
  // the fields here are already the projected ones.
  read(doc) {
    if (!doc || typeof doc !== 'object') return;
    const acc = newAccumulator();
    flattenInto(doc, '', acc);
    acc.paths.forEach((p) => this.reads.add(p));
  }

  finish(error) {
    if (this.done) return;
    this.done = true;
    const sorted = (set) => Array.from(set).sort();
    const entry = {
      operation: context.operationOf(this.store),
      user: this.store && this.store.user ? this.store.user : null,
      collection: this.collection,
      method: this.method,
      reads: sorted(this.reads),
      writes: sorted(this.writes),
      filterFields: sorted(this.filterFields),
    };
    if (this.pipelineFields) entry.pipelineFields = sorted(this.pipelineFields);
    if (this.operators.length) entry.operators = this.operators;
    const injection = this.operators.filter((o) => o.source === 'request').map((o) => o.path);
    if (injection.length) entry.injection = Array.from(new Set(injection)).sort();
    if (this.store && this.store.internal) entry.internal = true;
    if (this.notes.length) entry.notes = this.notes;
    if (error) entry.error = error.message;
    if (this.blocked) entry.blocked = this.blocked.check;
    log.write(entry);
    // One allow decision per query that touched personal data and passed every check.
    const checker = this.checker;
    if (checker && !this.blocked && !error) {
      const all = union(this.reads, this.writes, this.filterFields, this.pipelineFields);
      const items = this.store.keeper.policy.personalDataAt(this.collection, all);
      if (items.length) {
        log.decision({
          check: 'data', decision: 'allow', mode: checker.mode, operation: entry.operation,
          user: entry.user, collection: this.collection, method: this.method, items,
        });
      }
    }
  }
}

// Runs an async driver call and logs the query however it ends.
async function settle(query, run, onResult) {
  try {
    const result = await run();
    if (onResult) await onResult(result);
    query.finish();
    return result;
  } catch (err) {
    query.finish(err);
    throw err;
  }
}

// --- Cursors ---

// find() and aggregate() return cursors synchronously and fetch on demand, so the
// documents are seen where they leave the cursor. The query is logged once, when
// the cursor is drained, closed, or fails.
function wrapCursor(cursor, query) {
  const proxy = new Proxy(cursor, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);

      if (prop === 'toArray') {
        return () => settle(query, () => value.call(target), async (docs) => {
          docs.forEach((d) => query.read(d));
          await query.check('read', { returned: docs });
        });
      }
      if (prop === 'next' || prop === 'tryNext') {
        return async () => {
          try {
            const doc = await value.call(target);
            if (doc) {
              query.read(doc);
              await query.check('read', { returned: [doc] }); // before the app sees it
            } else if (prop === 'next' || target.closed) query.finish();
            return doc;
          } catch (err) {
            query.finish(err);
            throw err;
          }
        };
      }
      if (prop === Symbol.asyncIterator) {
        return async function* iterate() {
          try {
            for await (const doc of target) {
              query.read(doc);
              await query.check('read', { returned: [doc] });
              yield doc;
            }
            query.finish();
          } catch (err) {
            query.finish(err);
            throw err;
          } finally {
            query.finish(); // the loop exited early (break or return)
          }
        };
      }
      if (prop === 'forEach') {
        // Iterated here rather than through the driver's forEach, whose callback is
        // synchronous, so each document can be checked before fn sees it.
        return (fn) => settle(query, async () => {
          for await (const doc of target) {
            query.read(doc);
            await query.check('read', { returned: [doc] });
            if (fn(doc) === false) break;
          }
        });
      }
      if (prop === 'close') {
        return (...args) => {
          query.finish();
          return value.apply(target, args);
        };
      }
      if (prop === 'stream') {
        return (...args) => {
          query.notes.push('stream() is not inspected: reads are incomplete');
          return value.apply(target, args);
        };
      }
      if (typeof value === 'function') {
        // Builder methods (project, sort, limit, map, ...) return the cursor itself:
        // hand back the proxy so later calls are still seen.
        return (...args) => {
          const result = value.apply(target, args);
          return result === target ? proxy : result;
        };
      }
      return value;
    },
  });
  return proxy;
}

// --- Collection methods ---

// findOneAnd* return the document, or { value, ... } with includeResultMetadata.
function returnedDocument(result, options) {
  if (options && options.includeResultMetadata) return result && result.value;
  return result;
}

// A write: precheck, then the full check with the owners from sources, then the call.
function write(q, target, fn, args, sources, onResult) {
  return settle(q, async () => {
    q.precheck();
    await q.check('write', sources);
    return fn.apply(target, args);
  }, onResult);
}

// A query whose result is checked as a read (findOne and the findOneAnd* returns).
function readResult(q, doc) {
  q.read(doc);
  return doc && typeof doc === 'object' ? q.check('read', { returned: [doc] }) : undefined;
}

// find() and aggregate() hand back a cursor synchronously, so their precheck throws
// synchronously; the query is logged with the error first.
function precheckSync(q) {
  try {
    q.precheck();
  } catch (err) {
    q.finish(err);
    throw err;
  }
}

const HANDLERS = {
  insertOne(target, fn, args, q) {
    q.insert(args[0]);
    return write(q, target, fn, args, { inserted: [args[0]] });
  },
  insertMany(target, fn, args, q) {
    const docs = Array.isArray(args[0]) ? args[0] : [];
    docs.forEach((doc) => q.insert(doc));
    return write(q, target, fn, args, { inserted: docs });
  },
  find(target, fn, args, q) {
    q.filter(args[0]);
    precheckSync(q);
    return wrapCursor(fn.apply(target, args), q);
  },
  findOne(target, fn, args, q) {
    q.filter(args[0]);
    return settle(q, () => {
      q.precheck();
      return fn.apply(target, args);
    }, (doc) => readResult(q, doc));
  },
  updateOne(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return write(q, target, fn, args, { filters: [args[0]], updates: [args[1]] });
  },
  updateMany(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return write(q, target, fn, args, { filters: [args[0]], updates: [args[1]] });
  },
  replaceOne(target, fn, args, q) {
    q.filter(args[0]);
    q.insert(args[1]);
    return write(q, target, fn, args, { filters: [args[0]], inserted: [args[1]] });
  },
  findOneAndUpdate(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return write(q, target, fn, args, { filters: [args[0]], updates: [args[1]] },
      (r) => readResult(q, returnedDocument(r, args[2])));
  },
  findOneAndReplace(target, fn, args, q) {
    q.filter(args[0]);
    q.insert(args[1]);
    return write(q, target, fn, args, { filters: [args[0]], inserted: [args[1]] },
      (r) => readResult(q, returnedDocument(r, args[2])));
  },
  findOneAndDelete(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return write(q, target, fn, args, { filters: [args[0]] },
      (r) => readResult(q, returnedDocument(r, args[1])));
  },
  deleteOne(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return write(q, target, fn, args, { filters: [args[0]] });
  },
  deleteMany(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return write(q, target, fn, args, { filters: [args[0]] });
  },
  countDocuments(target, fn, args, q) {
    // Nothing comes back but a number, but the count is computed from the matched
    // documents' fields, so it is checked like a read of them (lib/checks.js).
    q.filter(args[0]);
    return settle(q, async () => {
      q.precheck();
      await q.check('filter', { filters: [args[0]] });
      return fn.apply(target, args);
    });
  },
  distinct(target, fn, args, q) {
    // distinct(key, filter): the values of key come back without their documents.
    if (typeof args[0] === 'string') q.reads.add(normalizePath(args[0]));
    q.filter(args[1]);
    return settle(q, async () => {
      q.precheck();
      await q.check('filter', { filters: [args[1]] });
      return fn.apply(target, args);
    });
  },
  aggregate(target, fn, args, q) {
    const { filter, refs, lookups, outputs } = extractPipeline(args[0]);
    filter.paths.forEach((p) => q.filterFields.add(p));
    q.addOperators('filter', filter.operators);
    q.computes(refs);
    if (lookups.length) q.notes.push('$lookup reads other collections: ' + lookups.join(', '));
    if (outputs.length) q.notes.push('$out/$merge writes other collections: ' + outputs.join(', '));
    precheckSync(q);
    return wrapCursor(fn.apply(target, args), q);
  },
  bulkWrite(target, fn, args, q) {
    const sources = { inserted: [], filters: [], updates: [] };
    for (const op of Array.isArray(args[0]) ? args[0] : []) {
      const [kind] = Object.keys(op || {});
      const spec = op[kind] || {};
      if (kind === 'insertOne') { q.insert(spec.document); sources.inserted.push(spec.document); }
      else if (kind === 'updateOne' || kind === 'updateMany') {
        q.filter(spec.filter); q.update(spec.update);
        sources.filters.push(spec.filter); sources.updates.push(spec.update);
      } else if (kind === 'replaceOne') {
        q.filter(spec.filter); q.insert(spec.replacement);
        sources.filters.push(spec.filter); sources.inserted.push(spec.replacement);
      } else if (kind === 'deleteOne' || kind === 'deleteMany') {
        q.filter(spec.filter); q.wholeDocument(); sources.filters.push(spec.filter);
      }
    }
    if (!sources.filters.length) delete sources.filters;
    return write(q, target, fn, args, sources);
  },
};

const HOOKED_METHODS = Object.keys(HANDLERS);

// Returns a Proxy that behaves like the collection and logs every hooked call.
// Other properties pass through, bound to the real collection.
function wrapCollection(collection) {
  return new Proxy(collection, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const handler = typeof prop === 'string' && Object.prototype.hasOwnProperty.call(HANDLERS, prop)
        ? HANDLERS[prop] : null;
      if (!handler) return value.bind(target);
      return (...args) => handler(target, value, args, new Query(target, prop));
    },
  });
}

module.exports = { wrapCollection, wrapCursor, HOOKED_METHODS };