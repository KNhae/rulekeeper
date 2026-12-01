import { Program, RuleKind } from "./Program";
import {
    parseConsent,
    parseDataCollection, parseDataCollectionNew,
    parseDataItems,
    parseDataLocation,
    parseDataMinimization, parseDataOwnership,
    parseEntity,
    parseEntityRepresentation,
    parseEntityRole, parseLawfulnessBase,
    parseOperation,
    parseOperationEndpoint,
    parseOperationPurpose,
    parsePersonalDataItems,
    parsePrincipal,
    parsePurpose,
    parseRbacRole,
    parseRoleOperations,
    RULE_SYNTAX
} from "./Rules";
import { validate } from "./Verifier";
import { suggest } from "../utils/suggest";

type RuleParser = (tokens: Array<String>) => { value: any, remainingTokens: Array<String> };

/**
 * Each rule keyword, the function that parses it and the Program list it goes into.
 */
const RULES: { [keyword: string]: { parse: RuleParser, kind: RuleKind } } = {
    "data-item": { parse: parseDataItems, kind: "dataItems" },
    "personal-data-item": { parse: parsePersonalDataItems, kind: "personalDataItems" },
    "purpose": { parse: parsePurpose, kind: "purposes" },
    "collected-for": { parse: parseDataCollection, kind: "dataCollection" },
    "collected-for-new": { parse: parseDataCollectionNew, kind: "dataCollectionNew" },
    "max-personal-data": { parse: parseDataMinimization, kind: "dataMinimization" },
    "map-data": { parse: parseDataLocation, kind: "dataLocation" },
    "operation": { parse: parseOperation, kind: "operations" },
    "executed-for": { parse: parseOperationPurpose, kind: "operationPurpose" },
    "rbac-role": { parse: parseRbacRole, kind: "roles" },
    "principal": { parse: parsePrincipal, kind: "principals" },
    "role-operations": { parse: parseRoleOperations, kind: "roleOperations" },
    "map-operation": { parse: parseOperationEndpoint, kind: "operationEndpoints" },
    "entity": { parse: parseEntity, kind: "entities" },
    "gdpr-roles": { parse: parseEntityRole, kind: "entityRoles" },
    "principal-represents": { parse: parseEntityRepresentation, kind: "entityRepresentation" },
    "lawfulness-base": { parse: parseLawfulnessBase, kind: "lawfulnessBases" },
    "purpose-consent": { parse: parseConsent, kind: "consents" },
    "data-ownership": { parse: parseDataOwnership, kind: "personalDataTables" },
};

export type Token = { text: string, line: number };

// Punctuation, or a run of word characters, spaces, - . / : and [] right after a
// word character. So "POST /tickets/:id" and "items[].card" are single tokens, while
// the [ and ] of a list such as [credit_card, e_mail] or [] stay separate.
const TOKEN = /,|\)|\(|\[|\]|(?:\w\s*|-|\.|\/|:|(?<=\w)\[\])+/g;
const ALLOWED = /^[\w\s,()[\]\-./:]*$/;

/**
 * Divides the input into tokens with their line numbers. # starts a comment.
 * Characters the language does not use are reported instead of being dropped.
 */
export function tokenize(str: string, program?: Program): Token[] {
    const tokens: Token[] = [];
    str.split(/\r?\n/).forEach((rawLine, index) => {
        const line = index + 1;
        const code = rawLine.replace(/#.*$/, "");
        if (!ALLOWED.test(code)) {
            const bad = code.split("").find((ch) => !ALLOWED.test(ch));
            if (program) program.error(`unexpected character '${bad}'`, line);
        }
        const matches = code.match(TOKEN) || [];
        matches.forEach((match) => {
            const text = match.trim();
            if (text) tokens.push({ text, line });
        });
    });
    return tokens;
}

/**
 * Parses a manifest into a Program, then checks that its rules fit together.
 * Problems are collected in program.errors and program.warnings instead of thrown,
 * so one run reports every mistake.
 */
export function parseManifest(str: string): Program {
    const program = new Program();
    const tokens = tokenize(str, program);
    const texts: String[] = tokens.map((t) => t.text);

    // Skips to the next token that starts a rule, after a broken one.
    const nextRule = (from: number): number => {
        let pos = from;
        while (pos < texts.length && !(RULES[String(texts[pos])] && texts[pos + 1] == "(")) pos++;
        return pos;
    };

    let pos = 0;
    while (pos < tokens.length) {
        const keyword = String(texts[pos]);
        const line = tokens[pos].line;
        const rule = RULES[keyword];

        if (!rule) {
            const hint = suggest(keyword, Object.keys(RULES));
            program.error(`unknown rule '${keyword}'` + (hint ? `. Did you mean '${hint}'?` : ""), line);
            pos = nextRule(pos + 1);
            continue;
        }
        try {
            const result = rule.parse(texts.slice(pos));
            program.add(rule.kind, result.value, line);
            pos = texts.length - result.remainingTokens.length;
        } catch (err: any) {
            if (!err || err.name !== "AssertionError") throw err;
            program.error(`malformed ${keyword} rule. Expected: ${RULE_SYNTAX[keyword]}`, line);
            pos = nextRule(pos + 1);
        }
    }

    validate(program);
    return program;
}

/**
 * Parses the input into a Program, filling the corresponding dsl rules
 * @param str input
 */
function parseProgram(str: string): Program {
    return parseManifest(str);
}

export default parseProgram;
