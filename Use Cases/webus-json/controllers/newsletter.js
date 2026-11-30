const db = require('../db');
const { isText } = require('../utils/validate');
const { recordConsent } = require('../utils/manage_cookies');

// promo date filter: still open (plan, "Decisions for the team" #1).
// Ported literally: new Date(2020) is 2020 ms after 1970, so every ticket matches.
// A real cutoff would be new Date('2020-01-01T00:00:00Z'); say so in the report if you switch.
const PROMO_SINCE = new Date(2020);
const FREQUENT_TRAVELER_TICKETS = 10;

module.exports = {

  async subscribe(req, res) {
    const bugs = req.app.locals.bugs;
    const { e_mail } = req.body;

    if (!e_mail) {
      res.status(400).json('Missing information'); return;
    }
    // Clean: e_mail must be a string. inject (Ex 3) drops this check, so an object
    // such as {"$ne": null} reaches promo's ticket query as an operator.
    if (!bugs.has('inject') && !isText(e_mail)) {
      res.status(400).json('Invalid e-mail'); return;
    }
    const email = typeof e_mail === 'string' ? e_mail.trim() : e_mail;

    /* Add new e-mail to database */
    const subscribedEmail = { e_mail: email };
    try {
      await db.collection('newsletter').insertOne(subscribedEmail); // sets subscribedEmail._id
    } catch (err) {
      res.status(400).json('Error subscribing to newsletter.'); return;
    }

    // consent (Ex 4): consent is recorded only in a client cookie.
    if (bugs.has('consent')) recordConsent(req, res, 'newsletter');

    if (!bugs.has('promo')) {
      res.status(200).json({ subscribedEmail });
      return;
    }

    // promo (Ex 1): reuse the subscriber's ticket data to find frequent travelers for marketing.
    try {
      const tickets = await db.collection('tickets')
        .find({ $and: [{ e_mail: email }, { date: { $gte: PROMO_SINCE } }] })
        .toArray();
      const frequentTraveler = tickets.length >= FREQUENT_TRAVELER_TICKETS;
      if (frequentTraveler) console.log('Send Promo Code');
      res.status(200).json({ subscribedEmail, frequentTraveler });
    } catch (err) {
      res.status(400).json('Error checking frequent traveler status.');
    }
  },

};
