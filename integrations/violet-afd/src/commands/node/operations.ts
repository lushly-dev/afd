import type { OperationRecord } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { type ResolvedBoundScope, isVisibleSource } from '../node-scope.js';
import { operationTarget } from '../token/definitions.js';

/**
 * A node's own operation as violet-node-graph (`includeOperations`) and violet-node-get
 * (`includeOperations`) list it: the stored record with its value parsed, and
 * whether a later operation on the node replaced it.
 */
export const GraphOperationSchema = z.object({
	sequence: z.number(),
	type: z.enum(['add', 'override', 'subtract', 'reset', 'copy']),
	tokenId: z.string(),
	value: z.any().optional(),
	fromNode: z.string().optional(),
	asTokenId: z.string().optional(),
	toAncestor: z.string().optional(),
	/** True when `fromNode` is outside the caller's bound scope and withheld */
	outsideScope: z.boolean().optional(),
	reason: z.string().optional(),
	author: z.string().optional(),
	createdAt: z.string(),
	/** Sequence of the later operation on this node that replaced this one for the same token */
	supersededBy: z.number().optional(),
	/** Copies only: true because later changes at `fromNode` show up here (read live) */
	tracksSource: z.boolean().optional(),
});

/** A stored JSON field, parsed; the raw text when it is not JSON */
export function parseValue(raw: string | null): unknown {
	if (raw === null) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

export type GraphOperation = z.infer<typeof GraphOperationSchema>;

/**
 * The fields of an operation that name a copy's source, as a bound caller may see them: a copy
 * from a node outside the caller's branch and ancestors keeps only the token it lands as, and
 * is marked `outsideScope`. Shared by violet-node-get, violet-node-graph and violet-export-record.
 */
export function scopedSourceFields(
	op: OperationRecord,
	bound: ResolvedBoundScope | null,
): Pick<GraphOperation, 'tokenId' | 'fromNode' | 'asTokenId' | 'outsideScope'> {
	const hiddenSource = Boolean(op.fromNode && !isVisibleSource(bound, op.fromNode));
	return {
		tokenId: hiddenSource && op.asTokenId ? op.asTokenId : op.tokenId,
		fromNode: hiddenSource ? undefined : (op.fromNode ?? undefined),
		asTokenId: hiddenSource ? undefined : (op.asTokenId ?? undefined),
		outsideScope: hiddenSource ? true : undefined,
	};
}

function toGraphOperation(op: OperationRecord, bound: ResolvedBoundScope | null): GraphOperation {
	return {
		sequence: op.sequence,
		type: op.type,
		...scopedSourceFields(op, bound),
		value: parseValue(op.value),
		toAncestor: op.toAncestor ?? undefined,
		reason: op.reason ?? undefined,
		author: op.author ?? undefined,
		createdAt: op.createdAt,
		tracksSource: op.type === 'copy' ? true : undefined,
	};
}

/**
 * A node's operations in sequence order, each marked with the later operation
 * that replaced it for the same token, so only the last change per token reads
 * as effective.
 */
export function toGraphOperations(
	ops: OperationRecord[],
	bound: ResolvedBoundScope | null = null,
): GraphOperation[] {
	const result = ops.map((op) => toGraphOperation(op, bound));
	const latest = new Map<string, GraphOperation>();
	for (let i = ops.length - 1; i >= 0; i--) {
		const target = operationTarget(ops[i]);
		const later = latest.get(target);
		if (later) result[i].supersededBy = later.sequence;
		latest.set(target, result[i]);
	}
	return result;
}
