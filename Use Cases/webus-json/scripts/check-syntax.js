// Checks that the app's source parses with Esprima 4.0.1, the static analyzer's
// parser (plan, Phase 0: a reach goal). That rules out ?., ??, object spread and
// rest destructuring. Tests and scripts are not analyzed, so they are skipped.
const fs = require('fs');
const path = require('path');
const esprima = require('esprima');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', 'test', 'scripts']);

function collect(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) collect(full, out);
    } else if (entry.name.endsWith('.js') || path.basename(dir) === 'bin') {
      out.push(full);
    }
  }
  return out;
}

const files = collect(ROOT, []);
let failures = 0;
for (const file of files) {
  try {
    esprima.parseScript(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    failures += 1;
    console.error(`${path.relative(ROOT, file)}:${err.lineNumber}: ${err.description}`);
  }
}

if (failures) {
  console.error(`${failures} of ${files.length} files do not parse with Esprima ${esprima.version}`);
  process.exitCode = 1;
} else {
  console.log(`All ${files.length} files parse with Esprima ${esprima.version}`);
}
