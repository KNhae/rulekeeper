const { ObjectId } = require('mongodb');
const db = require('../db');
const { isText, toDate, isObjectId } = require('../utils/validate');

// Fields a ticket holder may change through POST /tickets/update. e_mail (the
// record's owner) and credit_card stay as they were when the ticket was bought.
function pickUpdates(body) {
  const changes = {};
  if (body.name !== undefined) {
    if (!isText(body.name)) return null;
    changes.name = body.name.trim();
  }
  if (body.destination !== undefined) {
    if (!isText(body.destination)) return null;
    changes.destination = body.destination.trim();
  }
  if (body.schedule !== undefined) {
    const date = toDate(body.schedule);
    if (!date) return null;
    changes.date = date;
  }
  return changes;
}

module.exports = {

  async seeSchedules(req, res) {
    const bugs = req.app.locals.bugs;
    // Clean: only what a visitor needs to pick a trip.
    // travelers (Ex 2): return the full rows, including who is on each trip.
    const options = bugs.has('travelers') ? {} : { projection: { _id: 0, destination: 1, date: 1 } };

    try {
      const schedules = await db.collection('schedules').find({}, options).toArray();
      res.status(200).json(schedules);
    } catch (err) {
      res.status(400).json('Error fetching schedules.');
    }
  },

  async buyTicket(req, res) {
    const bugs = req.app.locals.bugs;
    const { name, e_mail, credit_card, destination, schedule } = req.body;

    if (!name || !e_mail || !credit_card || !destination || !schedule) {
      res.status(400).json('Missing information'); return;
    }
    // credit_card must arrive as a string: a 16-digit JSON number has already lost precision.
    if (!isText(name) || !isText(e_mail) || !isText(credit_card) || !isText(destination)) {
      res.status(400).json('Invalid information'); return;
    }
    const date = toDate(schedule);
    if (!date) {
      res.status(400).json('Invalid schedule'); return;
    }

    /* Add new ticket to database */
    const createdTicket = {
      name: name.trim(),
      e_mail: e_mail.trim(),
      destination: destination.trim(),
      date: date,
      credit_card: credit_card.trim(),
    };

    try {
      await db.collection('tickets').insertOne(createdTicket); // sets createdTicket._id
    } catch (err) {
      res.status(400).json('Error buying ticket.'); return;
    }

    if (!bugs.has('travelers')) {
      res.status(200).json({ createdTicket });
      return;
    }

    /* travelers (Ex 2): add new traveler to trip */
    try {
      const updatedSchedule = await db.collection('schedules').findOneAndUpdate(
        { destination: createdTicket.destination, date: createdTicket.date },
        { $push: { travelers: createdTicket.name } },
        { returnDocument: 'after' }
      );
      res.status(200).json({ createdTicket, updatedSchedule });
    } catch (err) {
      res.status(400).json('Error adding traveler.');
    }
  },

  async seePurchaseHistory(req, res) {
    const { name } = req.query;

    // The original built a $where string from the query, which is injectable.
    // Clean: a plain equality filter on a string, so ?name[$ne]=x is rejected.
    if (!name) {
      res.status(400).json('Missing information'); return;
    }
    if (!isText(name)) {
      res.status(400).json('Invalid information'); return;
    }

    try {
      const tickets = await db.collection('tickets')
        .find({ name: name.trim() }, { projection: { _id: 0, name: 1, destination: 1, date: 1 } })
        .toArray();
      res.status(200).json(tickets);
    } catch (err) {
      res.status(400).json('Error fetching ticket history.');
    }
  },

  // Not in the paper's Webus: added to host the Appendix B mass-assignment case.
  async updateTicket(req, res) {
    const bugs = req.app.locals.bugs;
    const body = req.body;

    if (!isObjectId(body.id)) {
      res.status(400).json('Invalid ticket id'); return;
    }

    let changes;
    if (bugs.has('massassign')) {
      // massassign (App. B): write whatever fields the caller sends.
      changes = Object.assign({}, body);
      delete changes.id;
    } else {
      changes = pickUpdates(body);
      if (!changes) {
        res.status(400).json('Invalid information'); return;
      }
    }
    if (Object.keys(changes).length === 0) {
      res.status(400).json('Nothing to update'); return;
    }

    try {
      const result = await db.collection('tickets').updateOne(
        { _id: new ObjectId(body.id) },
        { $set: changes }
      );
      if (result.matchedCount === 0) {
        res.status(404).json('Ticket not found.'); return;
      }
      res.status(200).json({ matchedCount: result.matchedCount, modifiedCount: result.modifiedCount });
    } catch (err) {
      res.status(400).json('Error updating ticket.');
    }
  },
};
