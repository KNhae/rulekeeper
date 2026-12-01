/**
 * Responsible for argument parsing and validation.
 * @module Argument Parsing
 * @category Utilities
 */

import * as fs from 'fs';
import { Command, OptionValues } from 'commander';
import { PathNotFound, PathTypeInvalid, UnableToParseArguments } from "./exceptions";
import { exit } from "./errors";

/**
 * input: the manifest. output: where the policy goes (default: next to the input,
 * with .policy.json). check: only validate. rulekeeper: also write RuleKeeper's outputs there.
 */
export type arguments = { input: string, output: string, check: boolean, rulekeeper?: string };

/**
 * Validates if the file exists. If not, throws error.
 * @param path - path of the manifest.
 * @exception PathNotFound, PathTypeInvalid
 */
function validateInput(path: string): string {
    if (!fs.existsSync(path)) throw new PathNotFound(`${path} does not exist.`);
    if (!fs.lstatSync(path).isFile()) throw new PathTypeInvalid(`${path} is not a file.`);
    return path;
}

export function validateArgs(): arguments {
    const program: Command = new Command();
    program.version('0.1.0')
    try {
        program
            .requiredOption('-i --input <path>', 'Manifest to parse.', validateInput)
            .option('-o --output <path>', 'Where to write the JSONKeeper policy.')
            .option('--check', 'Only report problems; write nothing.')
            .option('--rulekeeper <dir>', "Also write RuleKeeper's runtime and verifier JSON to this directory.");
        program.parse();
        const options: OptionValues = program.opts();
        const output = options.output || options.input.replace(/(\.manifest)?$/, '.policy.json');
        return { input: options.input, output, check: !!options.check, rulekeeper: options.rulekeeper };
    } catch (error) {
        if (error instanceof PathNotFound || error instanceof PathTypeInvalid) exit(error)
        else throw error;
    }
    throw new UnableToParseArguments(`Error parsing arguments.`)
}
