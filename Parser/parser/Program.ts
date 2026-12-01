import {
    ConsentRule,
    DataCollectionRule, DataCollectionNewRule,
    DataItemRule,
    DataLocationRule,
    DataMinimizationRule, DataOwnershipRule,
    EntityRepresentationRule,
    EntityRoleRule,
    EntityRule,
    LawfulnessBaseRule,
    OperationEndpointRule,
    OperationPurposeRule,
    OperationRule,
    PersonalDataItemRule,
    PrincipalRule,
    PurposeRule,
    RbacRoleRule,
    RoleOperationsRule
} from './Rules';
import { buildPolicy, getDataProcessedByOperation, getDataProcessing, getPersonalDataOperations } from './Verifier';

export type RuleKind =
    "dataItems" | "personalDataItems" | "purposes" | "dataCollection" | "dataCollectionNew" |
    "dataMinimization" | "dataLocation" | "operations" | "operationPurpose" | "roles" | "principals" |
    "roleOperations" | "operationEndpoints" | "entities" | "entityRoles" | "entityRepresentation" |
    "lawfulnessBases" | "consents" | "personalDataTables";

export type Problem = { line?: number, message: string };

export class Program {
    dataItems: DataItemRule[] = [];
    personalDataItems: PersonalDataItemRule[] = [];
    purposes: PurposeRule[] = [];
    dataCollection: DataCollectionRule[] = [];
    dataCollectionNew: DataCollectionNewRule[] = [];
    dataMinimization: DataMinimizationRule[] = [];
    dataLocation: DataLocationRule[] = [];
    operations: OperationRule[] = [];
    operationPurpose: OperationPurposeRule[] = [];
    roles: RbacRoleRule[] = [];
    principals: PrincipalRule[] = [];
    roleOperations: RoleOperationsRule[] = [];
    operationEndpoints: OperationEndpointRule[] = [];
    entities: EntityRule[] = [];
    entityRoles: EntityRoleRule[] = [];
    entityRepresentation: EntityRepresentationRule[] = [];
    lawfulnessBases: LawfulnessBaseRule[] = [];
    consents: ConsentRule[] = [];
    personalDataTables: DataOwnershipRule[] = [];

    // Line of each rule, by kind and index, for error messages.
    lines: { [kind: string]: number[] } = {};
    errors: Problem[] = [];
    warnings: Problem[] = [];

    add(kind: RuleKind, value: any, line: number): void {
        (this[kind] as any[]).push(value);
        (this.lines[kind] = this.lines[kind] || []).push(line);
    }

    lineOf(kind: RuleKind, index: number): number | undefined {
        return this.lines[kind] ? this.lines[kind][index] : undefined;
    }

    error(message: string, line?: number): void {
        this.errors.push({ line, message });
    }

    warning(message: string, line?: number): void {
        this.warnings.push({ line, message });
    }

    get ok(): boolean {
        return this.errors.length === 0;
    }

    /**
     * The lookup tables JSONKeeper's runtime checks use (see Verifier.buildPolicy).
     */
    generatePolicyJson(): string {
        return JSON.stringify(buildPolicy(this), null, 2);
    }

    generateRuntimeJson(): string {
        return JSON.stringify({
            "data_items": this.dataItems,
            "personal_data_items": this.personalDataItems,
            "purposes": this.purposes,
            "data_purposes": this.dataCollection,
            "maximum-data": this.dataMinimization,
            "data-location": this.dataLocation,
            "operations": this.operations,
            "operation_purposes": this.operationPurpose,
            "roles": this.roles,
            "principals": this.principals,
            "role_operations": this.roleOperations,
            "operation_endpoints": this.operationEndpoints,
            "entities": this.entities,
            "entity_roles": this.entityRoles,
            "entity_representation": this.entityRepresentation,
            "lawfulness_bases": this.lawfulnessBases,
            "consents": this.consents,
            "personal_data_tables": this.personalDataTables
        }, null, 3);
    }

    generateVerificationJson(): string {
        const data_processing = getDataProcessing(this.dataCollectionNew, this.dataLocation)
        const operations = getPersonalDataOperations(this.operationPurpose, this.dataCollectionNew, this.operationEndpoints)
        const data_operations = getDataProcessedByOperation(this.operationPurpose, this.dataCollectionNew, this.operationEndpoints, this.dataLocation)
        return JSON.stringify({
            "data_processing": data_processing,
            "operations": operations,
            "data_operations": data_operations
        })
    }

}
