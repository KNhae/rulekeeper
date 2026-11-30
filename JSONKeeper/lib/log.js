'use strict';
// Where query entries go. Listeners on `events` ('query') always get them; the
// JSONKEEPER_LOG environment variable also sends them to stdout ("stdout") or
// appends them as JSON lines to a file (any other value).
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const events = new EventEmitter();

function write(entry) {
  events.emit('query', entry);
  const target = process.env.JSONKEEPER_LOG;
  if (!target) return;
  const line = JSON.stringify(entry);
  if (target === 'stdout') console.log('[jsonkeeper] ' + line);
  else fs.appendFileSync(target, line + '\n');
}

module.exports = { events, write };
