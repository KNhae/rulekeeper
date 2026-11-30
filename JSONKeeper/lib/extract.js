'use strict';
// Pulls field paths out of the arguments of driver calls: filters, update
// documents, replacement documents and aggregation pipelines.
const {
  ROOT, isPlainObject, operatorKeys, normalizePath, join, flattenInto, newAccumulator,
} = require('./paths');

const LOGICAL = new Set(['$and', '$or', '$nor']);

// --- Filters ---

// Adds the fields a filter matches on to acc.paths, including those nested in
// $and/$or/$nor and $elemMatch. Every operator object goes to acc.operators with
// its path, so the caller can tell operators the code wrote from ones that came
// from the request (the injection signature).
function filterInto(filter, prefix, acc) {
  if (!isPlainObject(filter)) return;
  for (const key of Object.keys(filter)) {
    const value = filter[key];

    if (LOGICAL.has(key)) {
      acc.operators.push({ path: prefix ? normalizePath(prefix) : ROOT, ops: [key], value, structural: true });
      if (Array.isArray(value)) value.forEach((clause) => filterInto(clause, prefix, acc));
      continue;
    }
    if (key.startsWith('$')) {
      // Top-level operators that are not about one field: $expr, $where, $text, $comment, ...
      acc.operators.push({ path: prefix ? normalizePath(prefix) : ROOT, ops: [key], value });
      if (key === '$expr') fieldRefsInto(value, acc.paths);
      continue;
    }

    const path = join(prefix, key);
    const ops = operatorKeys(value);
    if (ops.length) {
      acc.paths.add(normalizePath(path));
      acc.operators.push({ path: normalizePath(path), ops, value });
      if (isPlainObject(value.$elemMatch)) {
        // $elemMatch on an array of documents matches on fields of the elements.
        const inner = value.$elemMatch;
        if (Object.keys(inner).some((k) => !k.startsWith('$'))) filterInto(inner, path + '.$', acc);
      }
      continue;
    }
    // Equality, including equality on a whole subdocument: record its leaf paths too.
    acc.paths.add(normalizePath(path));
    if (isPlainObject(value) || Array.isArray(value)) flattenInto(value, path, acc);
  }
}

function extractFilter(filter) {
  const acc = newAccumulator();
  filterInto(filter, '', acc);
  return acc;
}

// --- Updates ---

// Operators whose keys are the written fields and whose values are not data.
const KEY_ONLY = new Set(['$unset', '$inc', '$mul', '$min', '$max', '$currentDate', '$bit', '$pop']);
const ARRAY_ADD = new Set(['$push', '$addToSet']);
const ARRAY_REMOVE = new Set(['$pull', '$pullAll']);
const ARRAY_MODIFIERS = new Set(['$each', '$slice', '$sort', '$position']);

function isUpdateDocument(update) {
  return isPlainObject(update) && Object.keys(update).some((k) => k.startsWith('$'));
}

// Returns { paths, operators, replacement, pipeline }.
// - An operator update ({ $set: ..., $push: ... }) records the fields under each operator.
// - A replacement document (replaceOne, findOneAndReplace) is flattened like an insert.
// - A pipeline update ([{ $set: ... }]) records the fields its stages write.
function extractUpdate(update) {
  const acc = newAccumulator();
  acc.replacement = false;
  acc.pipeline = false;

  if (Array.isArray(update)) {
    acc.pipeline = true;
    acc.refs = new Set();
    for (const stage of update) pipelineUpdateStageInto(stage, acc);
    return acc;
  }
  if (!isUpdateDocument(update)) {
    acc.replacement = true;
    flattenInto(update, '', acc);
    return acc;
  }

  for (const op of Object.keys(update)) {
    const spec = update[op];
    if (!isPlainObject(spec)) continue;
    for (const field of Object.keys(spec)) {
      const value = spec[field];
      if (op === '$set' || op === '$setOnInsert') {
        flattenInto(value, field, acc);
      } else if (KEY_ONLY.has(op)) {
        acc.paths.add(normalizePath(field));
      } else if (op === '$rename') {
        acc.paths.add(normalizePath(field));
        if (typeof value === 'string') acc.paths.add(normalizePath(value));
      } else if (ARRAY_ADD.has(op)) {
        const keys = isPlainObject(value) ? Object.keys(value) : [];
        if (keys.length && keys.every((k) => ARRAY_MODIFIERS.has(k))) {
          const each = Array.isArray(value.$each) ? value.$each : [];
          if (each.length === 0) acc.paths.add(normalizePath(field + '.$[]'));
          each.forEach((element) => flattenInto(element, field + '.$[]', acc));
        } else {
          flattenInto(value, field + '.$[]', acc);
        }
      } else if (ARRAY_REMOVE.has(op)) {
        acc.paths.add(normalizePath(field + '.$[]'));
      } else {
        // Unknown operator: still count its keys as written.
        acc.paths.add(normalizePath(field));
      }
    }
  }
  return acc;
}

function pipelineUpdateStageInto(stage, acc) {
  if (!isPlainObject(stage)) return;
  for (const op of Object.keys(stage)) {
    const spec = stage[op];
    if ((op === '$set' || op === '$addFields') && isPlainObject(spec)) {
      for (const field of Object.keys(spec)) {
        acc.paths.add(normalizePath(field));
        fieldRefsInto(spec[field], acc.refs);
      }
    } else if (op === '$unset') {
      [].concat(spec).forEach((field) => acc.paths.add(normalizePath(field)));
    } else {
      // $project, $replaceRoot, $replaceWith can rewrite the whole document.
      acc.paths.add('*');
      fieldRefsInto(spec, acc.refs);
    }
  }
}

// --- Aggregation ---

// Field references ("$field.sub") inside aggregation expressions. "$$var" is a variable.
function fieldRefsInto(expr, out) {
  if (typeof expr === 'string') {
    if (expr.startsWith('$') && !expr.startsWith('$$')) out.add(normalizePath(expr.slice(1)));
    return;
  }
  if (Array.isArray(expr)) {
    expr.forEach((e) => fieldRefsInto(e, out));
    return;
  }
  if (isPlainObject(expr)) Object.keys(expr).forEach((k) => fieldRefsInto(expr[k], out));
}

// Returns { filter, refs, lookups, outputs } for a pipeline.
// filter: fields and operators from $match stages. refs: every other field the
// pipeline computes with, which may not show up in the output (a $group sum, say).
function extractPipeline(pipeline) {
  const filter = newAccumulator();
  const refs = new Set();
  const lookups = [];
  const outputs = [];
  for (const stage of Array.isArray(pipeline) ? pipeline : []) {
    if (!isPlainObject(stage)) continue;
    for (const op of Object.keys(stage)) {
      const spec = stage[op];
      if (op === '$match') {
        filterInto(spec, '', filter);
      } else if (op === '$lookup' && isPlainObject(spec)) {
        lookups.push(spec.from);
        if (spec.localField) refs.add(normalizePath(spec.localField));
        if (spec.pipeline) fieldRefsInto(spec.pipeline, refs);
      } else if (op === '$out' || op === '$merge') {
        outputs.push(typeof spec === 'string' ? spec : (spec && (spec.into || spec.coll)));
      } else if (op === '$project' && isPlainObject(spec)) {
        // { field: 1 } names a field; { field: '$other' } references one.
        Object.keys(spec).forEach((k) => {
          if (spec[k] === 1 || spec[k] === true) refs.add(normalizePath(k));
          else fieldRefsInto(spec[k], refs);
        });
      } else {
        fieldRefsInto(spec, refs);
      }
    }
  }
  return { filter, refs, lookups, outputs };
}

module.exports = {
  extractFilter,
  extractUpdate,
  extractPipeline,
  fieldRefsInto,
  isUpdateDocument,
};
