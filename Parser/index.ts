#!/usr/bin/env node
// Parses a manifest, reports every problem with its line, and writes the
// JSONKeeper policy (the lookup tables the runtime checks use).
//
//   npx ts-node index.ts -i <manifest> [-o <policy.json>] [--check] [--rulekeeper <dir>]
import * as fs from 'fs';
import * as path from 'path';
import { validateArgs } from "./utils/arguments";
import { parseManifest } from "./parser/Parser";

const args = validateArgs();
const program = parseManifest(fs.readFileSync(args.input, 'utf8'));
const where = (line?: number) => line ? `${args.input}:${line}` : args.input;

const byLine = (a: { line?: number }, b: { line?: number }) => (a.line || 0) - (b.line || 0);
program.warnings.slice().sort(byLine).forEach((w) => console.warn(`${where(w.line)}: warning: ${w.message}`));
program.errors.slice().sort(byLine).forEach((e) => console.error(`${where(e.line)}: error: ${e.message}`));

if (!program.ok) {
    console.error(`${program.errors.length} error(s): no policy written.`);
    process.exit(1);
}
if (!args.check) {
    fs.writeFileSync(args.output, program.generatePolicyJson() + '\n', 'utf8');
    console.log(`Policy written to ${args.output}`);
    if (args.rulekeeper) {
        // RuleKeeper's original outputs, kept for comparison.
        const base = path.join(args.rulekeeper, path.basename(args.input));
        fs.writeFileSync(base + '.json', program.generateRuntimeJson(), 'utf8');
        fs.writeFileSync(base + '-verifier.json', program.generateVerificationJson(), 'utf8');
    }
} else {
    console.log(`${args.input}: OK (${program.warnings.length} warning(s))`);
}
