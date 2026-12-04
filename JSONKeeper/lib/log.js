'use strict';
// Where entries go. Listeners on `events` get them: 'query' for each query the
// hook sees, 'decision' for each allow/block decision. The JSONKEEPER_LOG
// environment variable also sends both to stdout ("stdout") or appends them as JSON
// lines to a file (any other value); decisions carry "type": "decision".
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const events = new EventEmitter();

function sink(entry) {
  const target = process.env.JSONKEEPER_LOG;
  if (!target) return;
  const line = JSON.stringify(entry);
  if (target === 'stdout') console.log('[jsonkeeper] ' + line);
  else fs.appendFileSync(target, line + '\n');
}

function write(entry) {
  events.emit('query', entry);
  sink(entry);
}

function decision(entry) {
  events.emit('decision', entry);
  sink(Object.assign({ type: 'decision' }, entry));
}

module.exports = { events, write, decision };
