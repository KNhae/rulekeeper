const express = require('express');
const path = require('path');

const router = express.Router();

/* GET home page. */
router.get('/', (req, res) => {
  res.status(200).sendFile(path.join(__dirname, '..', 'views', 'index.html'));
});

module.exports = router;
