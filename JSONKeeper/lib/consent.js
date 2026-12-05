'use strict';
// Consent kept on the server, in a collection of the app's own database.
//
// RuleKeeper keeps consent in a separate Manager service and pushes it to the
// middleware over Socket.IO. JSONKeeper keeps it next to the app's data instead:
// simpler, and enough for one app. The documents have the Manager's shape
// (models/consents.js): { cookie, dataSubject, purposes }.
//   cookie       identifies a transient user (no account), by the JSONKeeper cookie
//   dataSubject  identifies a known person: a user id, or the owner value in their
//                documents (Webus: the e-mail in tickets.e_mail)

class ConsentStore {
  // collection: a driver Collection, or a function returning one (so the app can
  // build JSONKeeper before it connects). Pass the raw collection, not one wrapped
  // by the hook: the store's own queries are not the app's processing.
  constructor(collection) {
    this.getCollection = typeof collection === 'function' ? collection : () => collection;
  }

  static key(who) {
    if (who && who.kind === 'user') return { dataSubject: who.id };
    if (who && who.kind === 'transient') return { cookie: who.id };
    if (who && who.dataSubject !== undefined) return { dataSubject: who.dataSubject };
    throw new Error('ConsentStore: expected { kind, id } or { dataSubject }');
  }

  // Purposes this user or data subject consented to.
  async purposes(who) {
    const doc = await this.getCollection().findOne(ConsentStore.key(who), { projection: { _id: 0, purposes: 1 } });
    return doc && Array.isArray(doc.purposes) ? doc.purposes.slice() : [];
  }

  // Consent of several data subjects at once: Map of subject -> purposes.
  async purposesOfSubjects(subjects) {
    const list = Array.from(new Set(subjects));
    const result = new Map(list.map((s) => [s, []]));
    if (!list.length) return result;
    const docs = await this.getCollection()
      .find({ dataSubject: { $in: list } }, { projection: { _id: 0, dataSubject: 1, purposes: 1 } })
      .toArray();
    docs.forEach((d) => result.set(d.dataSubject, Array.isArray(d.purposes) ? d.purposes.slice() : []));
    return result;
  }

  // Step 5: like purposesOfSubjects, but only subjects that have a record, so the
  // lawfulness check can tell "refused everything" from "never asked".
  async recordsOf(subjects) {
    const list = Array.from(new Set(subjects));
    const result = new Map();
    if (!list.length) return result;
    const docs = await this.getCollection()
      .find({ dataSubject: { $in: list } }, { projection: { _id: 0, dataSubject: 1, purposes: 1 } })
      .toArray();
    docs.forEach((d) => {
      const purposes = Array.isArray(d.purposes) ? d.purposes : [];
      result.set(d.dataSubject, (result.get(d.dataSubject) || []).concat(purposes));
    });
    return result;
  }

  // The whole record of a user, or null.
  async recordOf(who) {
    return this.getCollection().findOne(ConsentStore.key(who), { projection: { _id: 0 } });
  }

  // Step 5, RuleKeeper's newLocalAnonymousEntity: a transient user's record gets the
  // data subject they just saved data for. Only a record not linked yet.
  async link(cookie, dataSubject) {
    await this.getCollection().updateOne({ cookie, dataSubject: null }, { $set: { dataSubject } });
  }

  async grant(who, purpose) {
    const key = ConsentStore.key(who);
    await this.getCollection().updateOne(
      key,
      // The key field is set by the upsert itself; fill in the other one.
      { $addToSet: { purposes: purpose }, $setOnInsert: key.cookie ? { dataSubject: null } : { cookie: null } },
      { upsert: true }
    );
    return this.purposes(who);
  }

  async withdraw(who, purpose) {
    await this.getCollection().updateOne(ConsentStore.key(who), { $pull: { purposes: purpose } });
    return this.purposes(who);
  }
}

module.exports = { ConsentStore };