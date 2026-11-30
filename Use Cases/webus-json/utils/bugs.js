// Bug flags for the paper's examples (plan, Phase 3).
// WEBUS_BUGS=promo,travelers,inject,massassign,consent (any subset). Unset or empty = the clean app.
const KNOWN = ['promo', 'travelers', 'inject', 'massassign', 'consent'];

function parseBugs(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  const bugs = new Set();
  list.forEach(function (raw) {
    const name = String(raw).trim().toLowerCase();
    if (!name) return;
    if (KNOWN.indexOf(name) === -1) {
      throw new Error('Unknown bug flag "' + name + '". Known flags: ' + KNOWN.join(', '));
    }
    bugs.add(name);
  });
  // inject lives inside promo's ticket query, so it turns promo on too.
  if (bugs.has('inject')) bugs.add('promo');
  return bugs;
}

module.exports = { KNOWN, parseBugs };
