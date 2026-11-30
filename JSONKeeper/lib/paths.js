'use strict';
// Field paths for schemaless documents.
//
// A path is dot-separated, and every array level is written as [] after the field
// that holds the array: items.0.card, items.$.card and items.$[].card all become
// items[].card. A field that holds an array of scalars is travelers[].

const ROOT = '(root)';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function operatorKeys(value) {
  return isPlainObject(value) ? Object.keys(value).filter((k) => k.startsWith('$')) : [];
}

// An object with $-keys, where a document or a plain value was expected.
function isOperatorObject(value) {
  return operatorKeys(value).length > 0;
}

// Array indices (0, 12) and positional operators ($, $[], $[elem]).
function isArraySegment(segment) {
  return /^\d+$/.test(segment) || segment === '$' || /^\$\[[^\]]*\]$/.test(segment);
}

function normalizePath(path) {
  if (!path) return ROOT;
  const out = [];
  for (const segment of String(path).split('.')) {
    if (isArraySegment(segment)) {
      if (out.length) out[out.length - 1] += '[]';
      else out.push('[]');
    } else {
      out.push(segment);
    }
  }
  return out.join('.');
}

function join(prefix, key) {
  return prefix ? prefix + '.' + key : key;
}

// Adds every leaf path of value (under prefix) to acc.paths. An object with $-keys
// is not descended into: its path is recorded and the object goes to acc.operators,
// because it is a query operator sitting where data was expected.
function flattenInto(value, prefix, acc) {
  if (Array.isArray(value)) {
    const arrayPath = (prefix || '') + '[]';
    if (value.length === 0) acc.paths.add(normalizePath(arrayPath));
    for (const element of value) flattenInto(element, arrayPath, acc);
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    const ops = keys.filter((k) => k.startsWith('$'));
    if (ops.length) {
      const path = normalizePath(prefix);
      acc.paths.add(path);
      if (acc.operators) acc.operators.push({ path, ops, value });
      return;
    }
    if (keys.length === 0) {
      if (prefix) acc.paths.add(normalizePath(prefix));
      return;
    }
    for (const key of keys) flattenInto(value[key], join(prefix, key), acc);
    return;
  }
  // Scalars, and BSON values such as ObjectId, Date, Decimal128 and Binary, are leaves.
  if (prefix) acc.paths.add(normalizePath(prefix));
}

function newAccumulator() {
  return { paths: new Set(), operators: [] };
}

function flattenDocument(doc) {
  const acc = newAccumulator();
  flattenInto(doc, '', acc);
  return acc;
}

module.exports = {
  ROOT,
  isPlainObject,
  operatorKeys,
  isOperatorObject,
  normalizePath,
  join,
  flattenInto,
  flattenDocument,
  newAccumulator,
};
