const { v4: uuidv4 } = require('uuid');

const CONSENT_COOKIE = 'consent';

function readConsent(req) {
  const raw = req.cookies && req.cookies[CONSENT_COOKIE];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString());
    if (parsed && typeof parsed.uuid === 'string' && Array.isArray(parsed.purpose)) return parsed;
  } catch (err) {
    // Malformed cookie: start a new one.
  }
  return null;
}

module.exports = {

  hasCookie(req) {
    return req.cookies && req.cookies.id;
  },

  sendCookie(req, res) {
    if (!(req.cookies && req.cookies.id)) {
      const cookie = uuidv4();
      res.cookie('id', cookie, { httpOnly: true });
    }
  },

  // consent flag (Ex 4): consent is kept only in this client cookie, in the shape
  // RuleKeeper Manager uses ({ uuid, purpose: [...] } as base64 JSON). Unlike
  // RuleKeeper, nothing on the server stores or checks it.
  recordConsent(req, res, purpose) {
    const consent = readConsent(req) || { uuid: uuidv4(), purpose: [] };
    if (consent.purpose.indexOf(purpose) === -1) consent.purpose.push(purpose);
    res.cookie(CONSENT_COOKIE, Buffer.from(JSON.stringify(consent)).toString('base64'));
    return consent;
  },

};
