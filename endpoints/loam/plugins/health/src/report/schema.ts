/**
 * @fileoverview Pure TypeScript JSON Schema 2020-12 evaluator over the bundled `report-1.3.json`
 * contract. Evaluates the imported schema directly with zero external runtime dependencies and
 * zero `eval`/`new Function` so the app stays CSP-safe and self-contained.
 */
import reportSchema from '../../schemas/report-1.3.json' with { type: 'json' };

interface JsonSchemaNode {
	$id?: string;
	$defs?: Record<string, JsonSchemaNode>;
	$ref?: string;
	type?: string | readonly string[];
	const?: unknown;
	enum?: readonly unknown[];
	required?: readonly string[];
	properties?: Record<string, JsonSchemaNode>;
	additionalProperties?: boolean | JsonSchemaNode;
	propertyNames?: JsonSchemaNode;
	items?: JsonSchemaNode;
	minLength?: number;
	pattern?: string;
	minimum?: number;
	maximum?: number;
}

export interface SchemaError {
	instancePath: string;
	message: string;
}

/** Upper bound on collected schema errors so malformed large payloads cannot allocate unboundedly. */
export const MAX_SCHEMA_ERRORS = 16;

const ROOT_SCHEMA = reportSchema as unknown as JsonSchemaNode;
const DEFS: Record<string, JsonSchemaNode> = ROOT_SCHEMA.$defs ?? {};
const REGEX_CACHE = new Map<string, RegExp>();

export const REPORT_SCHEMA_ID = String(ROOT_SCHEMA.$id ?? 'urn:lushly-health:report:1.3');
export const SUPPORTED_SCHEMA_VERSION = String(
	ROOT_SCHEMA.properties?.schema_version?.const ?? '1.3'
);

function getRegex(pattern: string): RegExp {
	let cached = REGEX_CACHE.get(pattern);
	if (!cached) {
		cached = new RegExp(pattern);
		REGEX_CACHE.set(pattern, cached);
	}
	return cached;
}

function escapePointer(segment: string): string {
	return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function location(pointer: string): string {
	if (!pointer) return 'The report';
	return pointer
		.split('/')
		.slice(1)
		.map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
		.reduce(
			(path, part) => (/^\d+$/.test(part) ? `${path}[${part}]` : path ? `${path}.${part}` : part),
			''
		);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		return a.every((item, index) => deepEqual(item, b[index]));
	}
	if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
		const aKeys = Object.keys(a as Record<string, unknown>);
		const bKeys = Object.keys(b as Record<string, unknown>);
		if (aKeys.length !== bKeys.length) return false;
		return aKeys.every(
			(key) =>
				Object.hasOwn(b, key) &&
				deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
		);
	}
	return false;
}

function matchesSingleType(value: unknown, typeName: string): boolean {
	switch (typeName) {
		case 'object':
			return typeof value === 'object' && value !== null && !Array.isArray(value);
		case 'array':
			return Array.isArray(value);
		case 'string':
			return typeof value === 'string';
		case 'number':
			return typeof value === 'number' && Number.isFinite(value);
		case 'integer':
			return typeof value === 'number' && Number.isInteger(value);
		case 'boolean':
			return typeof value === 'boolean';
		case 'null':
			return value === null;
		default:
			return false;
	}
}

function resolveRef(ref: string): JsonSchemaNode {
	const prefix = '#/$defs/';
	if (!ref.startsWith(prefix)) {
		throw new Error(`Unsupported $ref in report schema: ${ref}`);
	}
	const def = DEFS[ref.slice(prefix.length)];
	if (!def) {
		throw new Error(`Missing $defs entry in report schema: ${ref}`);
	}
	return def;
}

function checkNode(
	value: unknown,
	schema: JsonSchemaNode,
	pointer: string,
	errors: SchemaError[]
): void {
	if (errors.length >= MAX_SCHEMA_ERRORS) return;

	if (schema.$ref !== undefined) {
		checkNode(value, resolveRef(schema.$ref), pointer, errors);
		if (errors.length >= MAX_SCHEMA_ERRORS) return;
	}

	const where = location(pointer);

	if (schema.type !== undefined) {
		const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!allowed.some((item) => matchesSingleType(value, item))) {
			errors.push({
				instancePath: pointer,
				message: `${where} must be ${allowed.join(' or ')}.`,
			});
			return;
		}
	}

	if (schema.const !== undefined && !deepEqual(value, schema.const)) {
		errors.push({
			instancePath: pointer,
			message: `${where} must equal ${JSON.stringify(schema.const)}.`,
		});
		return;
	}

	if (schema.enum !== undefined && !schema.enum.some((entry) => deepEqual(value, entry))) {
		errors.push({
			instancePath: pointer,
			message: `${where} must be one of: ${schema.enum.map(String).join(', ')}.`,
		});
		return;
	}

	if (typeof value === 'string') {
		if (schema.minLength !== undefined && value.length < schema.minLength) {
			errors.push({
				instancePath: pointer,
				message: `${where} must have length >= ${schema.minLength}.`,
			});
		}
		if (schema.pattern !== undefined && !getRegex(schema.pattern).test(value)) {
			errors.push({
				instancePath: pointer,
				message: `${where} must match pattern ${schema.pattern}.`,
			});
		}
	}

	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			errors.push({
				instancePath: pointer,
				message: `${where} must be a finite number.`,
			});
		}
		if (schema.minimum !== undefined && value < schema.minimum) {
			errors.push({
				instancePath: pointer,
				message: `${where} must be >= ${schema.minimum}.`,
			});
		}
		if (schema.maximum !== undefined && value > schema.maximum) {
			errors.push({
				instancePath: pointer,
				message: `${where} must be <= ${schema.maximum}.`,
			});
		}
	}

	if (Array.isArray(value) && schema.items !== undefined) {
		for (let index = 0; index < value.length; index++) {
			if (errors.length >= MAX_SCHEMA_ERRORS) return;
			checkNode(value[index], schema.items, `${pointer}/${index}`, errors);
		}
	}

	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		if (schema.required !== undefined) {
			for (const key of schema.required) {
				if (errors.length >= MAX_SCHEMA_ERRORS) return;
				if (!Object.hasOwn(record, key)) {
					errors.push({
						instancePath: pointer,
						message: `${where} is missing ${key}.`,
					});
				}
			}
		}

		const props = schema.properties ?? {};
		for (const key of Object.keys(record)) {
			if (errors.length >= MAX_SCHEMA_ERRORS) return;
			const childPointer = `${pointer}/${escapePointer(key)}`;
			if (schema.propertyNames !== undefined) {
				checkNode(key, schema.propertyNames, childPointer, errors);
				if (errors.length >= MAX_SCHEMA_ERRORS) return;
			}
			if (Object.hasOwn(props, key)) {
				checkNode(record[key], props[key] as JsonSchemaNode, childPointer, errors);
			} else if (schema.additionalProperties === false) {
				errors.push({
					instancePath: pointer,
					message: `${where} has an unexpected field ${key}.`,
				});
			} else if (
				typeof schema.additionalProperties === 'object' &&
				schema.additionalProperties !== null
			) {
				checkNode(record[key], schema.additionalProperties, childPointer, errors);
			}
		}
	}
}

/** Validates an unknown value against the bundled `report-1.3.json` schema. */
export function validateReportSchema(data: unknown): { ok: boolean; errors: SchemaError[] } {
	const errors: SchemaError[] = [];
	checkNode(data, ROOT_SCHEMA, '', errors);
	return { ok: errors.length === 0, errors };
}
