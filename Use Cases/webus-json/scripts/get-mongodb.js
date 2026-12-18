// Downloads the MongoDB binary that mongodb-memory-server runs, once, before the tests.
//
// mongodb-memory-server normally downloads it in its postinstall script, but newer npm
// versions skip install scripts unless they are approved. The download then happens on
// first use, and `npm test` runs its test files in parallel: they all try to download at
// once, and some wait forever on the others' lock. Downloading here first avoids that.
// Once cached (~/.cache/mongodb-binaries), this finishes immediately.
const { MongoBinary } = require('mongodb-memory-server');

MongoBinary.getPath().then(
  (binary) => console.log('MongoDB binary: ' + binary),
  (err) => { console.error(err); process.exit(1); }
);
