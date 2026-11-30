const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { normalizePath, flattenDocument } = require('../lib/paths');
const { extractFilter, extractUpdate, extractPipeline } = require('../lib/extract');

const sorted = (set) => Array.from(set).sort();

// Stand-in for a BSON class such as ObjectId: not a plain object, so a leaf.
class FakeObjectId { constructor() { this.id = 'x'; } }

describe('normalizePath', () => {
  it('turns indices and positional operators into []', () => {
    assert.equal(normalizePath('items.0.card'), 'items[].card');
    assert.equal(normalizePath('items.$.card'), 'items[].card');
    assert.equal(normalizePath('items.$[].card'), 'items[].card');
    assert.equal(normalizePath('items.$[elem].card'), 'items[].card');
    assert.equal(normalizePath('travelers.3'), 'travelers[]');
    assert.equal(normalizePath('grid.0.1'), 'grid[][]');
    assert.equal(normalizePath('name'), 'name');
  });
});

describe('flattenDocument', () => {
  it('flattens nested documents and arrays to leaf paths', () => {
    const acc = flattenDocument({
      _id: new FakeObjectId(),
      name: 'Ana',
      date: new Date(),
      payment: { card: '4111', holder: { first: 'A' } },
      items: [{ card: '1' }, { card: '2', extra: true }],
      travelers: ['a', 'b'],
      empty: [],
      blank: {},
    });
    assert.deepEqual(sorted(acc.paths), [
      '_id', 'blank', 'date', 'empty[]', 'items[].card', 'items[].extra',
      'name', 'payment.card', 'payment.holder.first', 'travelers[]',
    ]);
    assert.equal(acc.operators.length, 0);
  });

  it('stops at operator objects and reports them', () => {
    const acc = flattenDocument({ e_mail: { $ne: null } });
    assert.deepEqual(sorted(acc.paths), ['e_mail']);
    assert.deepEqual(acc.operators.map((o) => [o.path, o.ops]), [['e_mail', ['$ne']]]);
  });
});

describe('extractFilter', () => {
  it('collects fields inside $and/$or/$nor', () => {
    const acc = extractFilter({
      $and: [{ e_mail: 'a@b' }, { date: { $gte: new Date(0) } }],
      $or: [{ name: 'x' }, { $nor: [{ 'items.0.card': '1' }] }],
    });
    assert.deepEqual(sorted(acc.paths), ['date', 'e_mail', 'items[].card', 'name']);
    const fieldOps = acc.operators.filter((o) => !o.structural);
    assert.deepEqual(fieldOps.map((o) => [o.path, o.ops]), [['date', ['$gte']]]);
  });

  it('flags operator objects on fields (the injection signature)', () => {
    const acc = extractFilter({ e_mail: { $ne: null } });
    assert.deepEqual(sorted(acc.paths), ['e_mail']);
    assert.deepEqual(acc.operators.map((o) => [o.path, o.ops]), [['e_mail', ['$ne']]]);
  });

  it('descends into $elemMatch on documents', () => {
    const acc = extractFilter({ items: { $elemMatch: { card: '1', qty: { $gt: 2 } } } });
    assert.deepEqual(sorted(acc.paths), ['items', 'items[].card', 'items[].qty']);
  });

  it('records equality on a subdocument with its leaf paths', () => {
    const acc = extractFilter({ payment: { card: '1' } });
    assert.deepEqual(sorted(acc.paths), ['payment', 'payment.card']);
  });

  it('reports $where and $expr at the root, with $expr field references', () => {
    const acc = extractFilter({ $where: 'this.a == 1', $expr: { $gt: ['$spent', '$budget'] } });
    assert.deepEqual(sorted(acc.paths), ['budget', 'spent']);
    assert.deepEqual(acc.operators.map((o) => [o.path, o.ops]), [['(root)', ['$where']], ['(root)', ['$expr']]]);
  });

  it('handles empty and missing filters', () => {
    assert.equal(extractFilter({}).paths.size, 0);
    assert.equal(extractFilter(undefined).paths.size, 0);
  });
});

describe('extractUpdate', () => {
  it('collects field names under each operator', () => {
    const acc = extractUpdate({
      $set: { name: 'x', payment: { card: '1' }, 'items.$.card': '2' },
      $unset: { old: '' },
      $inc: { count: 1 },
      $push: { travelers: 'Ana' },
      $addToSet: { tags: { $each: ['a', 'b'] } },
      $pull: { removed: 'x' },
      $rename: { from: 'to' },
    });
    assert.equal(acc.replacement, false);
    assert.deepEqual(sorted(acc.paths), [
      'count', 'from', 'items[].card', 'name', 'old', 'payment.card', 'removed[]', 'tags[]', 'to', 'travelers[]',
    ]);
  });

  it('flattens pushed documents under the array', () => {
    const acc = extractUpdate({ $push: { items: { card: '1', qty: 2 } } });
    assert.deepEqual(sorted(acc.paths), ['items[].card', 'items[].qty']);
  });

  it('treats a document without operators as a replacement', () => {
    const acc = extractUpdate({ name: 'x', e_mail: 'y' });
    assert.equal(acc.replacement, true);
    assert.deepEqual(sorted(acc.paths), ['e_mail', 'name']);
  });

  it('flags operator objects in $set values', () => {
    const acc = extractUpdate({ $set: { name: { $ne: null } } });
    assert.deepEqual(acc.operators.map((o) => [o.path, o.ops]), [['name', ['$ne']]]);
  });

  it('reads pipeline updates', () => {
    const acc = extractUpdate([{ $set: { total: { $add: ['$a', '$b'] } } }, { $unset: ['tmp'] }]);
    assert.equal(acc.pipeline, true);
    assert.deepEqual(sorted(acc.paths), ['tmp', 'total']);
    assert.deepEqual(sorted(acc.refs), ['a', 'b']);
  });
});

describe('extractPipeline', () => {
  it('separates $match fields from computed ones', () => {
    const out = extractPipeline([
      { $match: { e_mail: 'a@b' } },
      { $group: { _id: '$destination', spent: { $sum: '$price' } } },
      { $lookup: { from: 'users', localField: 'e_mail', foreignField: 'e_mail', as: 'u' } },
      { $out: 'report' },
    ]);
    assert.deepEqual(sorted(out.filter.paths), ['e_mail']);
    assert.deepEqual(sorted(out.refs), ['destination', 'e_mail', 'price']);
    assert.deepEqual(out.lookups, ['users']);
    assert.deepEqual(out.outputs, ['report']);
  });
});
