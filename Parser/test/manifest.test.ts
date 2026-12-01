import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseManifest, tokenize } from '../parser/Parser';
import { buildPolicy } from '../parser/Verifier';

const WEBUS = path.join(__dirname, '../../Use Cases/webus-json/manifest/webus.manifest');

// A small manifest with no problems. Broken cases change one thing in it.
const BASE = `
personal-data-item(email)
personal-data-item(card)
purpose(sales)
lawfulness-base(sales, contract)
collected-for-new(sales, [email, card])
map-data(email, orders, customer.email)
map-data(card, orders, payments[].card)
data-ownership(orders, customer.email)
operation(buy)
map-operation(buy, POST /orders/:id)
executed-for(buy, sales)
`;

const messages = (text: string) => parseManifest(text).errors.map((e) => `${e.line}: ${e.message}`);

describe('tokenize', () => {
    it('keeps array paths and endpoints together and list brackets apart', () => {
        const texts = tokenize('map-data(card, orders, payments[].card) collected-for-new(x, []) # note\nmap-operation(a, GET /orders/:id)')
            .map((t) => t.text);
        assert.deepStrictEqual(texts, [
            'map-data', '(', 'card', ',', 'orders', ',', 'payments[].card', ')',
            'collected-for-new', '(', 'x', ',', '[', ']', ')',
            'map-operation', '(', 'a', ',', 'GET /orders/:id', ')',
        ]);
    });

    it('records line numbers', () => {
        assert.deepStrictEqual(tokenize('purpose(a)\n\npurpose(b)').map((t) => t.line), [1, 1, 1, 1, 3, 3, 3, 3]);
    });
});

describe('good manifests', () => {
    it('parses the base manifest without problems', () => {
        const program = parseManifest(BASE);
        assert.deepStrictEqual(program.errors, []);
        assert.deepStrictEqual(program.warnings, []);
        assert.deepStrictEqual(program.dataLocation[1], { data: 'card', collection: 'orders', path: 'payments[].card' });
        assert.deepStrictEqual(program.personalDataTables[0], { collection: 'orders', path: 'customer.email' });
    });

    it('builds the lookups step 5 needs', () => {
        const policy = buildPolicy(parseManifest(BASE));
        assert.deepStrictEqual(policy.locations, { orders: { 'customer.email': 'email', 'payments[].card': 'card' } });
        assert.deepStrictEqual(policy.dataPurposes, { email: ['sales'], card: ['sales'] });
        assert.deepStrictEqual(policy.maxData, { sales: ['card', 'email'] });
        assert.deepStrictEqual(policy.operations, { 'POST /orders/:id': { operation: 'buy', purposes: ['sales'] } });
        assert.deepStrictEqual(policy.purposes, { sales: { base: 'contract', requiresConsent: false } });
        assert.deepStrictEqual(policy.owners, { orders: 'customer.email' });
    });

    it('parses the Webus manifest', () => {
        const program = parseManifest(fs.readFileSync(WEBUS, 'utf8'));
        assert.deepStrictEqual(program.errors, []);
        // marketing and passenger_list are declared on purpose, so the bugs have something to violate.
        assert.deepStrictEqual(program.warnings.map((w) => w.message), [
            "purpose 'marketing' is not the purpose of any operation",
            "purpose 'passenger_list' is not the purpose of any operation",
        ]);
        const policy = buildPolicy(program);
        assert.strictEqual(policy.locations.schedules['travelers[]'], 'traveler_names');
        assert.deepStrictEqual(policy.maxData.browsing, []);
    });

    it('matches the committed webus.policy.json (rebuild with npm run webus)', () => {
        const committed = JSON.parse(fs.readFileSync(WEBUS.replace(/\.manifest$/, '.policy.json'), 'utf8'));
        assert.deepStrictEqual(committed, buildPolicy(parseManifest(fs.readFileSync(WEBUS, 'utf8'))));
    });
});

describe('broken manifests', () => {
    it('reports a misspelled rule with a suggestion and keeps parsing', () => {
        const program = parseManifest('personal-data-iten(email)\n' + BASE);
        assert.deepStrictEqual(program.errors.map((e) => `${e.line}: ${e.message}`), [
            "1: unknown rule 'personal-data-iten'. Did you mean 'personal-data-item'?",
        ]);
        assert.strictEqual(program.operations.length, 1, 'rules after the typo are still parsed');
    });

    it('reports a malformed rule with its expected form', () => {
        assert.deepStrictEqual(messages(BASE + 'map-data(email, orders)\n'), [
            '13: malformed map-data rule. Expected: map-data(<data item>, <collection>, <path>)',
        ]);
    });

    it('reports characters the language does not use', () => {
        assert.deepStrictEqual(messages(BASE + 'map-data(email, orders, $where)\n'), ["13: unexpected character '$'"]);
    });

    it('reports unknown data items, with a suggestion', () => {
        assert.deepStrictEqual(messages(BASE + 'map-data(emial, users, email)\n'), [
            "13: unknown data-item 'emial'. Did you mean 'email'?",
        ]);
    });

    it('reports unknown purposes', () => {
        assert.deepStrictEqual(messages(BASE + 'executed-for(buy, shipping)\n'), [
            "13: unknown purpose 'shipping' (declare it with purpose(shipping))",
        ]);
    });

    it('reports operations with no endpoint or no purpose', () => {
        assert.deepStrictEqual(messages(BASE + 'operation(refund)\n'), [
            "13: operation 'refund' is not mapped to an endpoint (map-operation)",
            "13: operation 'refund' has no purpose (executed-for)",
        ]);
    });

    it('reports endpoints that are not METHOD /route', () => {
        assert.deepStrictEqual(messages(BASE.replace('POST /orders/:id', 'orders')), [
            "11: 'orders' is not an endpoint. Write it as METHOD /route, e.g. POST /tickets/buy_ticket",
            "10: operation 'buy' is not mapped to an endpoint (map-operation)",
        ]);
    });

    it('reports invalid paths', () => {
        assert.deepStrictEqual(messages(BASE.replace('orders, customer.email)\nmap-data', 'orders, customer..email)\nmap-data')), [
            "7: 'customer..email' is not a valid path. Use dots and [] for arrays, e.g. payment.card or items[].card",
            "2: personal data item 'email' has no map-data rule, so JSONKeeper cannot see it",
        ]);
    });

    it('reports a path mapped to two data items', () => {
        assert.deepStrictEqual(messages(BASE + 'map-data(card, orders, customer.email)\n'), [
            "13: orders.customer.email is mapped to both 'email' and 'card'",
        ]);
    });

    it('reports personal data that is never mapped', () => {
        assert.deepStrictEqual(messages('personal-data-item(phone)\n' + BASE), [
            "1: personal data item 'phone' has no map-data rule, so JSONKeeper cannot see it",
        ]);
    });

    it('reports a collection with personal data and no owner', () => {
        assert.deepStrictEqual(messages(BASE.replace('data-ownership(orders, customer.email)', '')), [
            "7: collection 'orders' holds personal data but has no data-ownership rule, so its owners cannot be checked for consent",
        ]);
    });

    it('reports a misspelled lawful basis and a purpose without one', () => {
        assert.deepStrictEqual(messages(BASE.replace('lawfulness-base(sales, contract)', 'lawfulness-base(sales, contrcat)')), [
            "5: 'contrcat' is not a lawful basis. Did you mean 'contract'?",
            "4: purpose 'sales' has no lawful basis (lawfulness-base)",
        ]);
    });

    it('reports maximum data that the purpose does not collect', () => {
        assert.deepStrictEqual(messages(BASE + 'personal-data-item(phone)\nmap-data(phone, orders, phone)\nmax-personal-data(sales, [phone])\n'), [
            "15: max-personal-data allows 'phone' for 'sales', but 'phone' is not collected for 'sales'",
        ]);
    });

    it('warns about personal data collected for no purpose', () => {
        const program = parseManifest(BASE + 'personal-data-item(phone)\nmap-data(phone, orders, phone)\n');
        assert.deepStrictEqual(program.errors, []);
        assert.deepStrictEqual(program.warnings.map((w) => `${w.line}: ${w.message}`), [
            "13: personal data item 'phone' is not collected for any purpose, so every use of it will be blocked",
        ]);
    });
});
