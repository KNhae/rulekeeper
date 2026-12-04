'use strict';
// The driver hook: wraps a MongoDB Collection in a Proxy that records, for every
// query, which fields it filters on, writes and reads. Step 2 only logs; step 5
// adds the compliance checks at the points marked "check".
const { flattenInto, newAccumulator, normalizePath } = require('./paths');
const { extractFilter, extractUpdate, extractPipeline } = require('./extract');
const context = require('./context');
const log = require('./log');

// One query in progress. Collects field sets, then writes a log entry when it settles.
class Query {
  constructor(collection, method) {
    this.store = context.current();
    this.collection = collection.collectionName;
    this.method = method;
    this.reads = new Set();
    this.writes = new Set();
    this.filterFields = new Set();
    this.pipelineFields = null;
    this.operators = [];
    this.notes = [];
    this.done = false;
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
    log.write(entry);
  }
}

// Runs an async driver call and logs the query however it ends.
async function settle(query, run, onResult) {
  try {
    const result = await run();
    if (onResult) onResult(result);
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
        return () => settle(query, () => value.call(target), (docs) => docs.forEach((d) => query.read(d)));
      }
      if (prop === 'next' || prop === 'tryNext') {
        return async () => {
          try {
            const doc = await value.call(target);
            // check (step 5): before the document is handed to the app.
            if (doc) query.read(doc);
            else if (prop === 'next' || target.closed) query.finish();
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
        return (fn) => settle(query, () => value.call(target, (doc) => {
          query.read(doc);
          return fn(doc);
        }));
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

const HANDLERS = {
  insertOne(target, fn, args, q) {
    q.insert(args[0]);
    return settle(q, () => fn.apply(target, args));
  },
  insertMany(target, fn, args, q) {
    (Array.isArray(args[0]) ? args[0] : []).forEach((doc) => q.insert(doc));
    return settle(q, () => fn.apply(target, args));
  },
  find(target, fn, args, q) {
    q.filter(args[0]);
    return wrapCursor(fn.apply(target, args), q);
  },
  findOne(target, fn, args, q) {
    q.filter(args[0]);
    return settle(q, () => fn.apply(target, args), (doc) => q.read(doc));
  },
  updateOne(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return settle(q, () => fn.apply(target, args));
  },
  updateMany(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return settle(q, () => fn.apply(target, args));
  },
  replaceOne(target, fn, args, q) {
    q.filter(args[0]);
    q.insert(args[1]);
    return settle(q, () => fn.apply(target, args));
  },
  findOneAndUpdate(target, fn, args, q) {
    q.filter(args[0]);
    q.update(args[1]);
    return settle(q, () => fn.apply(target, args), (r) => q.read(returnedDocument(r, args[2])));
  },
  findOneAndReplace(target, fn, args, q) {
    q.filter(args[0]);
    q.insert(args[1]);
    return settle(q, () => fn.apply(target, args), (r) => q.read(returnedDocument(r, args[2])));
  },
  findOneAndDelete(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return settle(q, () => fn.apply(target, args), (r) => q.read(returnedDocument(r, args[1])));
  },
  deleteOne(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return settle(q, () => fn.apply(target, args));
  },
  deleteMany(target, fn, args, q) {
    q.filter(args[0]);
    q.wholeDocument();
    return settle(q, () => fn.apply(target, args));
  },
  countDocuments(target, fn, args, q) {
    q.filter(args[0]);
    return settle(q, () => fn.apply(target, args));
  },
  distinct(target, fn, args, q) {
    // distinct(key, filter): the values of key come back without their documents.
    if (typeof args[0] === 'string') q.reads.add(normalizePath(args[0]));
    q.filter(args[1]);
    return settle(q, () => fn.apply(target, args));
  },
  aggregate(target, fn, args, q) {
    const { filter, refs, lookups, outputs } = extractPipeline(args[0]);
    filter.paths.forEach((p) => q.filterFields.add(p));
    q.addOperators('filter', filter.operators);
    q.computes(refs);
    if (lookups.length) q.notes.push('$lookup reads other collections: ' + lookups.join(', '));
    if (outputs.length) q.notes.push('$out/$merge writes other collections: ' + outputs.join(', '));
    return wrapCursor(fn.apply(target, args), q);
  },
  bulkWrite(target, fn, args, q) {
    for (const op of Array.isArray(args[0]) ? args[0] : []) {
      const [kind] = Object.keys(op || {});
      const spec = op[kind] || {};
      if (kind === 'insertOne') q.insert(spec.document);
      else if (kind === 'updateOne' || kind === 'updateMany') { q.filter(spec.filter); q.update(spec.update); }
      else if (kind === 'replaceOne') { q.filter(spec.filter); q.insert(spec.replacement); }
      else if (kind === 'deleteOne' || kind === 'deleteMany') { q.filter(spec.filter); q.wholeDocument(); }
    }
    return settle(q, () => fn.apply(target, args));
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
