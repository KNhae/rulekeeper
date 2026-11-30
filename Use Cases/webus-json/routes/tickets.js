const express = require('express');
const router = express.Router();
const ticketController = require('../controllers').tickets;

router.get('/schedules', ticketController.seeSchedules);

router.post('/buy_ticket', ticketController.buyTicket);

router.get('/purchase_history', ticketController.seePurchaseHistory);

// Not in the paper's Webus: hosts the Appendix B mass-assignment case.
router.post('/update', ticketController.updateTicket);

module.exports = router;
