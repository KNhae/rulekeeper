import { DataCollectionNewRule, DataLocationRule, OperationEndpointRule, OperationPurposeRule, isValidPath } from "./Rules";
import type { Program, RuleKind } from "./Program";
import { suggest } from "../utils/suggest";

// ---------------------------------------------------------------------------
// RuleKeeper's verification output, with collection/path instead of table/column.
// Unmapped data is reported by validate(), so these just skip it.
// ---------------------------------------------------------------------------

function locate(data: String, dataLocation: DataLocationRule[]) {
    return dataLocation
        .filter(location => location.data == data)
        .map(location => ({ collection: location.collection, path: location.path }));
}

export function getDataProcessing(dataCollectionNew: DataCollectionNewRule[], dataLocation: DataLocationRule[]) {
    const data_processing: any[] = []
    dataCollectionNew.forEach((dataCollection) => {
        const collectedMappedData: any[] = []
        dataCollection.data.forEach((data) => collectedMappedData.push(...locate(data, dataLocation)));
        data_processing.push({ purpose: dataCollection.purpose, data: collectedMappedData})
    });
    return data_processing;
}

export function getPersonalDataOperations(operationPurposes: OperationPurposeRule[], dataCollectionNew: DataCollectionNewRule[], operationEndpoint: OperationEndpointRule[]) {
    const personalDataOperations: any[] = []
    operationPurposes.forEach((operationPurpose) => {
        // if purpose of operation processes personal data, find the endpoint and add to array
        const collectedData = dataCollectionNew.find(dataCollection => dataCollection.purpose == operationPurpose.purpose)
        if (collectedData && collectedData.data.length > 0) {
            const endpoint = operationEndpoint.find((op => op.operation == operationPurpose.operation))
            if (endpoint) personalDataOperations.push(endpoint.endpoint);
        }
    });
    return personalDataOperations;
}

export function getDataProcessedByOperation(operationPurposes: OperationPurposeRule[], dataCollectionNew: DataCollectionNewRule[], operationEndpoint: OperationEndpointRule[], dataLocation: DataLocationRule[]) {
    const personalDataOperations: any[] = []
    operationPurposes.forEach((operationPurpose) => {
        const collectedData = dataCollectionNew.find(dataCollection => dataCollection.purpose == operationPurpose.purpose)
        if (collectedData && collectedData.data.length > 0) {
            // Map the collected data (by the purpose of the operation)
            const collectedMappedData: { collection: String; path: String; }[] = []
            collectedData.data.forEach((data) => collectedMappedData.push(...locate(data, dataLocation)));
            // Map the endpoint
            const endpoint = operationEndpoint.find((op => op.operation == operationPurpose.operation))
            if (endpoint)  personalDataOperations.push({operation: endpoint.endpoint, data: collectedMappedData});
        }
    });
    return personalDataOperations;
}

// ---------------------------------------------------------------------------
// Validation: do the rules fit together?
// ---------------------------------------------------------------------------

// GDPR Art. 6(1). Only consent needs a per-person check at runtime.
export const LAWFUL_BASES = ["consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"];
const NAME = /^[A-Za-z_][\w-]*$/;
const ENDPOINT = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/\S*$/;

/**
 * Checks references between rules and records problems on the program:
 * errors for anything step 5 could not enforce, warnings for things that are
 * legal but probably a mistake.
 */
export function validate(program: Program): void {
    const s = (v: String) => String(v);
    const line = (kind: RuleKind, i: number) => program.lineOf(kind, i);

    const personal = new Set(program.personalDataItems.map(s));
    const dataItems = new Set(program.dataItems.map(s).concat(Array.from(personal)));
    const purposes = new Set(program.purposes.map(s));
    const operations = new Set(program.operations.map(s));
    const roles = new Set(program.roles.map(s));
    const entities = new Set(program.entities.map(s));

    // Reports name if it is not in known, with a "did you mean" hint.
    const known = (what: string, name: String, set: Set<string>, at?: number) => {
        if (set.has(s(name))) return true;
        const hint = suggest(s(name), set);
        program.error(`unknown ${what} '${name}'` + (hint ? `. Did you mean '${hint}'?` : ` (declare it with ${what}(${name}))`), at);
        return false;
    };
    const validName = (what: string, name: String, at?: number) => {
        if (!NAME.test(s(name))) program.error(`'${name}' is not a valid ${what} name (letters, digits, _ and -)`, at);
    };

    // Declarations
    program.dataItems.forEach((d, i) => validName("data item", d, line("dataItems", i)));
    program.personalDataItems.forEach((d, i) => validName("data item", d, line("personalDataItems", i)));
    program.purposes.forEach((p, i) => validName("purpose", p, line("purposes", i)));
    program.operations.forEach((o, i) => validName("operation", o, line("operations", i)));

    // What each purpose collects
    const collectedFor = new Map<string, Set<string>>(); // data item -> purposes
    const collect = (data: String, purpose: String) => {
        if (!collectedFor.has(s(data))) collectedFor.set(s(data), new Set());
        collectedFor.get(s(data))!.add(s(purpose));
    };
    program.dataCollection.forEach((rule, i) => {
        const at = line("dataCollection", i);
        if (!known("data-item", rule.data, dataItems, at)) return;
        rule.purposes.forEach((p) => { if (known("purpose", p, purposes, at)) collect(rule.data, p); });
    });
    program.dataCollectionNew.forEach((rule, i) => {
        const at = line("dataCollectionNew", i);
        if (!known("purpose", rule.purpose, purposes, at)) return;
        rule.data.forEach((d) => { if (known("data-item", d, dataItems, at)) collect(d, rule.purpose); });
    });
    program.dataMinimization.forEach((rule, i) => {
        const at = line("dataMinimization", i);
        if (!known("purpose", rule.purpose, purposes, at)) return;
        rule.data.forEach((d) => {
            if (!known("data-item", d, dataItems, at)) return;
            const forPurposes = collectedFor.get(s(d));
            if (!forPurposes || !forPurposes.has(s(rule.purpose))) {
                program.error(`max-personal-data allows '${d}' for '${rule.purpose}', but '${d}' is not collected for '${rule.purpose}'`, at);
            }
        });
    });

    // Where data lives
    const locationOwner = new Map<string, string>(); // "collection path" -> data item
    const mappedItems = new Set<string>();
    const collectionsWithPersonalData = new Map<string, number | undefined>();
    program.dataLocation.forEach((rule, i) => {
        const at = line("dataLocation", i);
        validName("collection", rule.collection, at);
        if (!isValidPath(rule.path)) {
            program.error(`'${rule.path}' is not a valid path. Use dots and [] for arrays, e.g. payment.card or items[].card`, at);
            return;
        }
        if (!known("data-item", rule.data, dataItems, at)) return;
        const key = `${rule.collection} ${rule.path}`;
        const previous = locationOwner.get(key);
        if (previous && previous !== s(rule.data)) {
            program.error(`${rule.collection}.${rule.path} is mapped to both '${previous}' and '${rule.data}'`, at);
        } else if (previous) {
            program.warning(`${rule.collection}.${rule.path} is mapped to '${rule.data}' twice`, at);
        }
        locationOwner.set(key, s(rule.data));
        mappedItems.add(s(rule.data));
        if (personal.has(s(rule.data)) && !collectionsWithPersonalData.has(s(rule.collection))) {
            collectionsWithPersonalData.set(s(rule.collection), at);
        }
    });
    program.personalDataItems.forEach((d, i) => {
        const at = line("personalDataItems", i);
        if (!mappedItems.has(s(d))) program.error(`personal data item '${d}' has no map-data rule, so JSONKeeper cannot see it`, at);
        if (!collectedFor.has(s(d))) program.warning(`personal data item '${d}' is not collected for any purpose, so every use of it will be blocked`, at);
    });

    // Who owns each document
    const owners = new Map<string, string>();
    program.personalDataTables.forEach((rule, i) => {
        const at = line("personalDataTables", i);
        validName("collection", rule.collection, at);
        if (!isValidPath(rule.path)) program.error(`'${rule.path}' is not a valid owner path`, at);
        if (owners.has(s(rule.collection))) program.error(`collection '${rule.collection}' has more than one data-ownership rule`, at);
        owners.set(s(rule.collection), s(rule.path));
        if (!collectionsWithPersonalData.has(s(rule.collection))) {
            program.warning(`collection '${rule.collection}' has an owner but no personal data mapped in it`, at);
        }
    });
    collectionsWithPersonalData.forEach((at, collection) => {
        if (!owners.has(collection)) {
            program.error(`collection '${collection}' holds personal data but has no data-ownership rule, so its owners cannot be checked for consent`, at);
        }
    });

    // Operations
    const endpoints = new Map<string, string>(); // endpoint -> operation
    const mappedOperations = new Set<string>();
    program.operationEndpoints.forEach((rule, i) => {
        const at = line("operationEndpoints", i);
        if (!known("operation", rule.operation, operations, at)) return;
        if (!ENDPOINT.test(s(rule.endpoint))) {
            program.error(`'${rule.endpoint}' is not an endpoint. Write it as METHOD /route, e.g. POST /tickets/buy_ticket`, at);
            return;
        }
        const previous = endpoints.get(s(rule.endpoint));
        if (previous && previous !== s(rule.operation)) {
            program.error(`endpoint '${rule.endpoint}' is mapped to both '${previous}' and '${rule.operation}'`, at);
        }
        endpoints.set(s(rule.endpoint), s(rule.operation));
        mappedOperations.add(s(rule.operation));
    });
    const operationsWithPurpose = new Set<string>();
    const executedPurposes = new Set<string>();
    program.operationPurpose.forEach((rule, i) => {
        const at = line("operationPurpose", i);
        const okOperation = known("operation", rule.operation, operations, at);
        const okPurpose = known("purpose", rule.purpose, purposes, at);
        if (okOperation && okPurpose) {
            operationsWithPurpose.add(s(rule.operation));
            executedPurposes.add(s(rule.purpose));
        }
    });
    program.operations.forEach((o, i) => {
        const at = line("operations", i);
        if (!mappedOperations.has(s(o))) program.error(`operation '${o}' is not mapped to an endpoint (map-operation)`, at);
        if (!operationsWithPurpose.has(s(o))) program.error(`operation '${o}' has no purpose (executed-for)`, at);
    });

    // Purposes and their lawful basis
    const bases = new Map<string, string>();
    program.lawfulnessBases.forEach((rule, i) => {
        const at = line("lawfulnessBases", i);
        if (!known("purpose", rule.purpose, purposes, at)) return;
        if (LAWFUL_BASES.indexOf(s(rule.base)) === -1) {
            const hint = suggest(s(rule.base), LAWFUL_BASES);
            program.error(`'${rule.base}' is not a lawful basis` + (hint ? `. Did you mean '${hint}'?` : `. Use one of: ${LAWFUL_BASES.join(", ")}`), at);
            return;
        }
        const previous = bases.get(s(rule.purpose));
        if (previous && previous !== s(rule.base)) program.error(`purpose '${rule.purpose}' has two lawful bases: '${previous}' and '${rule.base}'`, at);
        bases.set(s(rule.purpose), s(rule.base));
    });
    program.purposes.forEach((p, i) => {
        const at = line("purposes", i);
        if (!bases.has(s(p))) program.error(`purpose '${p}' has no lawful basis (lawfulness-base)`, at);
        if (!executedPurposes.has(s(p))) program.warning(`purpose '${p}' is not the purpose of any operation`, at);
    });

    // Roles, principals and entities (RuleKeeper's access control; not used by JSONKeeper yet)
    program.principals.forEach((rule, i) => known("rbac-role", rule.role, roles, line("principals", i)));
    program.roleOperations.forEach((rule, i) => {
        const at = line("roleOperations", i);
        if (known("rbac-role", rule.role, roles, at)) rule.operations.forEach((o) => known("operation", o, operations, at));
    });
    program.entityRoles.forEach((rule, i) => known("entity", rule.entity, entities, line("entityRoles", i)));
    program.entityRepresentation.forEach((rule, i) => known("entity", rule.entity, entities, line("entityRepresentation", i)));
    program.consents.forEach((rule, i) => {
        const at = line("consents", i);
        rule.purposes.forEach((p) => known("purpose", p, purposes, at));
    });
}

// ---------------------------------------------------------------------------
// The lookup tables for JSONKeeper's runtime checks (step 5)
// ---------------------------------------------------------------------------

export type Policy = {
    format: string,
    // data items that are personal data
    personalData: string[],
    // collection -> path -> data item
    locations: { [collection: string]: { [path: string]: string } },
    // data item -> purposes it was collected for
    dataPurposes: { [data: string]: string[] },
    // purpose -> the most data it may use (defaults to what it collects)
    maxData: { [purpose: string]: string[] },
    // "METHOD /route" -> operation and its purposes
    operations: { [endpoint: string]: { operation: string, purposes: string[] } },
    // purpose -> lawful basis
    purposes: { [purpose: string]: { base: string, requiresConsent: boolean } },
    // collection -> path of the owner's identifier
    owners: { [collection: string]: string },
};

const sortedUnique = (values: string[]) => Array.from(new Set(values)).sort();

/**
 * Builds the lookup tables. Call only on a program without errors.
 */
export function buildPolicy(program: Program): Policy {
    const s = (v: String) => String(v);

    const locations: Policy["locations"] = {};
    program.dataLocation.forEach((rule) => {
        (locations[s(rule.collection)] = locations[s(rule.collection)] || {})[s(rule.path)] = s(rule.data);
    });

    const dataPurposes: { [data: string]: string[] } = {};
    const addPurpose = (data: String, purpose: String) => {
        (dataPurposes[s(data)] = dataPurposes[s(data)] || []).push(s(purpose));
    };
    program.dataCollection.forEach((rule) => rule.purposes.forEach((p) => addPurpose(rule.data, p)));
    program.dataCollectionNew.forEach((rule) => rule.data.forEach((d) => addPurpose(d, rule.purpose)));
    Object.keys(dataPurposes).forEach((d) => { dataPurposes[d] = sortedUnique(dataPurposes[d]); });

    const maxData: Policy["maxData"] = {};
    program.purposes.forEach((p) => {
        const explicit = program.dataMinimization.filter((rule) => rule.purpose == p);
        maxData[s(p)] = explicit.length
            ? sortedUnique(([] as string[]).concat(...explicit.map((rule) => rule.data.map(s))))
            : Object.keys(dataPurposes).filter((d) => dataPurposes[d].indexOf(s(p)) !== -1).sort();
    });

    const operations: Policy["operations"] = {};
    program.operationEndpoints.forEach((rule) => {
        const purposes = program.operationPurpose.filter((op) => op.operation == rule.operation).map((op) => s(op.purpose));
        operations[s(rule.endpoint)] = { operation: s(rule.operation), purposes: sortedUnique(purposes) };
    });

    const purposes: Policy["purposes"] = {};
    program.lawfulnessBases.forEach((rule) => {
        purposes[s(rule.purpose)] = { base: s(rule.base), requiresConsent: s(rule.base) === "consent" };
    });

    const owners: Policy["owners"] = {};
    program.personalDataTables.forEach((rule) => { owners[s(rule.collection)] = s(rule.path); });

    return {
        format: "jsonkeeper-policy/1",
        personalData: sortedUnique(program.personalDataItems.map(s)),
        locations,
        dataPurposes,
        maxData,
        operations,
        purposes,
        owners,
    };
}
