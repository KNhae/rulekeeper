'use strict';
// The policy the Parser builds from a manifest (Parser: npm run webus), and the
// lookups step 5's checks need:
//   path -> data item, data item -> purposes, operation -> purposes,
//   purpose -> lawful basis, collection -> owner path.
const fs = require('node:fs');

const FORMAT = 'jsonkeeper-policy/1';

// a is b, or an ancestor of b in path terms (payment covers payment.card, items[] covers items[].card).
function covers(a, b) {
  return a === b || b.startsWith(a + '.') || b.startsWith(a + '[');
}

class Policy {
  constructor(data) {
    if (!data || data.format !== FORMAT) {
      throw new Error(`Not a JSONKeeper policy (expected format "${FORMAT}"). Build it with the Parser.`);
    }
    this.data = data;
    this.personal = new Set(data.personalData);
  }

  static load(file) {
    return new Policy(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  // Data items at a path in a collection. A path matches a mapping at the same
  // path, below it, or above it (reading all of payment touches payment.card).
  // '*' (a delete) touches everything mapped in the collection.
  dataAt(collection, path) {
    const mapped = this.data.locations[collection] || {};
    const items = new Set();
    for (const mappedPath of Object.keys(mapped)) {
      if (path === '*' || covers(mappedPath, path) || covers(path, mappedPath)) items.add(mapped[mappedPath]);
    }
    return Array.from(items);
  }

  // Personal data items among the given paths of a collection.
  personalDataAt(collection, paths) {
    const items = new Set();
    for (const path of paths) {
      for (const item of this.dataAt(collection, path)) if (this.personal.has(item)) items.add(item);
    }
    return Array.from(items).sort();
  }

  isPersonal(item) {
    return this.personal.has(item);
  }

  purposesOfData(item) {
    return this.data.dataPurposes[item] || [];
  }

  maxData(purpose) {
    return this.data.maxData[purpose] || [];
  }

  // { operation, purposes } for "METHOD /route", or null if the endpoint is not declared.
  operation(endpoint) {
    return this.data.operations[endpoint] || null;
  }

  lawfulBasis(purpose) {
    return this.data.purposes[purpose] || null;
  }

  ownerPath(collection) {
    return this.data.owners[collection] || null;
  }
}

module.exports = { Policy, FORMAT };
