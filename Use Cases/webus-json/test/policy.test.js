// Step 3: does the Webus manifest say what step 5 needs?
//
// Replays the queries the hook logged in step 2 (eval/hook-logs) against the
// policy built from manifest/webus.manifest, using Figure 7's conditions 1-2:
// every personal data item a query reads or writes must be collected for one of
// the operation's purposes, and within that purpose's maximum data.
// This is a dry run of step 5's purpose checks, not the checks themselves.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Policy } = require('jsonkeeper/lib/policy');

const policy = Policy.load(path.join(__dirname, '../manifest/webus.policy.json'));
const LOGS = path.join(__dirname, '../eval/hook-logs');

function entries(setup) {
  return fs.readFileSync(path.join(LOGS, setup + '.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Personal data items in an entry that its operation may not use, and why.
function violations(entry) {
  const op = policy.operation(entry.operation);
  const touched = policy.personalDataAt(entry.collection, entry.reads.concat(entry.writes));
  if (!op) return touched.length ? [`undeclared operation ${entry.operation} touches ${touched.join(', ')}`] : [];
  const out = [];
  for (const item of touched) {
    const collected = op.purposes.some((p) => policy.purposesOfData(item).includes(p));
    const withinMax = op.purposes.some((p) => policy.maxData(p).includes(item));
    if (!collected) out.push(`${item} is not collected for ${op.purposes.join('/')}`);
    else if (!withinMax) out.push(`${item} exceeds the maximum data of ${op.purposes.join('/')}`);
  }
  return out;
}

describe('Webus policy lookups', () => {
  it('maps paths to data items, including array paths and whole-document deletes', () => {
    assert.deepEqual(policy.dataAt('tickets', 'credit_card'), ['credit_card']);
    assert.deepEqual(policy.dataAt('schedules', 'travelers[]'), ['traveler_names']);
    // Declared non-personal: mapped, so the mapping is complete, but not personal data.
    assert.deepEqual(policy.dataAt('schedules', 'destination'), ['route_destination']);
    assert.deepEqual(policy.personalDataAt('schedules', ['destination']), []);
    assert.deepEqual(policy.dataAt('newsletter', '*').sort(), ['email', 'record_id']);
    assert.deepEqual(policy.personalDataAt('newsletter', ['*']), ['email']);
  });

  it('answers the five lookups step 5 needs', () => {
    assert.deepEqual(policy.purposesOfData('credit_card'), ['ticket_sales']);
    assert.deepEqual(policy.operation('POST /newsletter/subscribe'), { operation: 'subscribe', purposes: ['newsletter'] });
    assert.deepEqual(policy.lawfulBasis('newsletter'), { base: 'consent', requiresConsent: true });
    assert.equal(policy.ownerPath('tickets'), 'e_mail');
    assert.equal(policy.operation('DELETE /tickets'), null);
  });
});

describe('Replaying the step 2 logs against the manifest', () => {
  it('finds nothing to block in the clean app', () => {
    for (const entry of entries('none')) {
      assert.deepEqual(violations(entry), [], `${entry.request}: ${entry.collection}.${entry.method}`);
    }
  });

  const EXPECTED = {
    promo: 'credit_card is not collected for newsletter',
    inject: 'credit_card is not collected for newsletter',
    travelers: 'traveler_names is not collected for browsing',
    massassign: 'email is not collected for ticket_management',
  };
  for (const setup of Object.keys(EXPECTED)) {
    it(`finds the ${setup} bug`, () => {
      const found = entries(setup).flatMap(violations);
      assert.ok(found.includes(EXPECTED[setup]), found.join('\n') || 'no violations');
    });
  }

  it('cannot see the consent bug from fields alone (step 5 checks consent instead)', () => {
    assert.deepEqual(entries('consent').flatMap(violations), []);
  });
});
