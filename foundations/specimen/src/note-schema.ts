import { z } from 'zod';

const MAX_NOTE_TEXT_LENGTH = 4_000;
const MAX_NOTE_REASON_LENGTH = 2_000;
const MAX_NOTE_ASSIGNEE_LENGTH = 200;
const MAX_NOTE_RESOLVE_IDS = 100;

const noteTimeoutMsSchema = z.number().int().min(1).max(60_000).optional();
const notePinSchema = z.strictObject({
	x: z.number().min(0).max(1),
	y: z.number().min(0).max(1),
});
const noteAccessibleSchema = z.strictObject({
	role: z.string().min(1).optional(),
	name: z.string().min(1).optional(),
	from: z.string().min(1).optional(),
});
const noteIdentitySchema = z.strictObject({
	strongest: z.enum(['role-name', 'component-position', 'ref']),
	roleName: z.strictObject({ role: z.string().min(1), name: z.string().min(1) }).optional(),
	componentPosition: z
		.strictObject({ tag: z.string().min(1), index: z.number().int().positive() })
		.optional(),
	ref: z.string().min(1),
});

export const noteOutcomeSchema = z.enum([
	'fixed',
	'declined',
	'duplicate',
	'obsolete',
	'withdrawn',
]);

export const noteStateSchema = z.enum(['open', 'resolved']);

export const noteListStateSchema = z.enum(['open', 'resolved', 'all']);

export const noteSubjectSchema = z.strictObject({
	specimen: z.string().min(1),
	checkpoint: z.string().min(1).optional(),
	context: z.record(z.string(), z.string()),
	accessible: noteAccessibleSchema,
	identity: noteIdentitySchema,
});

export const noteEvidenceSchema = z.strictObject({
	revision: z.string().min(1).optional().describe('The Git revision that settles it.'),
	capture: z.string().min(1).optional().describe('The saved capture that shows it.'),
});

export const noteResolutionSchema = z.strictObject({
	outcome: noteOutcomeSchema,
	reason: z.string().min(1).max(MAX_NOTE_REASON_LENGTH),
	evidence: noteEvidenceSchema.optional(),
});

export const noteHistoryEntrySchema = z.strictObject({
	change: z.enum(['moved', 'resolved', 'reopened']),
	reason: z.string().min(1).max(MAX_NOTE_REASON_LENGTH),
	outcome: noteOutcomeSchema.optional(),
	evidence: noteEvidenceSchema.optional(),
	at: z.string().min(1).optional(),
});

export const noteSchema = z.strictObject({
	id: z.string().regex(/^note-[0-9a-z]{12}$/),
	text: z.string().min(1).max(MAX_NOTE_TEXT_LENGTH),
	subject: noteSubjectSchema,
	pin: notePinSchema,
	state: noteStateSchema,
	orphaned: z.boolean(),
	assignee: z.string().min(1).max(MAX_NOTE_ASSIGNEE_LENGTH).optional(),
	resolution: noteResolutionSchema.optional(),
	history: z.array(noteHistoryEntrySchema),
});

export const noteAddRequestSchema = z
	.strictObject({
		point: z
			.string()
			.min(1)
			.optional()
			.describe('The point to pin it to, as pt-<12 characters> from specimen-point.'),
		pointer: z.string().optional().describe('Or a specimen: URI copied from the review page.'),
		text: z.string().max(MAX_NOTE_TEXT_LENGTH).describe('What the note says.'),
		assignee: z
			.string()
			.min(1)
			.max(MAX_NOTE_ASSIGNEE_LENGTH)
			.optional()
			.describe('Who should act on it.'),
		timeoutMs: noteTimeoutMsSchema.describe('Milliseconds the page may take to render.'),
	})
	.refine(
		(value) => (value.point !== undefined) !== (value.pointer !== undefined),
		'Provide either point or pointer, not both.'
	);

export const noteListRequestSchema = z.strictObject({
	specimen: z.string().min(1).optional().describe('Only notes on this entry, by id.'),
	state: noteListStateSchema.optional().describe('Which notes. Default open.'),
	assignee: z
		.string()
		.min(1)
		.max(MAX_NOTE_ASSIGNEE_LENGTH)
		.optional()
		.describe('Only notes assigned to this name.'),
	orphaned: z
		.boolean()
		.optional()
		.describe('Only notes whose element was lost (true) or is still found (false).'),
	limit: z.number().int().min(1).max(100).optional().describe('Notes per page. Default 20.'),
	after: z.string().min(1).optional().describe("Start after this cursor: a previous page's next."),
});

export const noteCheckRequestSchema = z.strictObject({
	specimen: z.string().min(1).optional().describe('Only notes on this entry, by id.'),
	timeoutMs: noteTimeoutMsSchema.describe('Milliseconds each page may take to render.'),
});

export const noteMoveRequestSchema = z
	.strictObject({
		id: z.string().min(1).describe('The note to move, as note-<12 characters>.'),
		point: z
			.string()
			.min(1)
			.optional()
			.describe('The point to pin it to, as pt-<12 characters> from specimen-point.'),
		pointer: z.string().optional().describe('Or a specimen: URI copied from the review page.'),
		reason: z
			.string()
			.max(MAX_NOTE_REASON_LENGTH)
			.optional()
			.describe('Why it moves. It is refused without one.'),
		timeoutMs: noteTimeoutMsSchema.describe('Milliseconds the page may take to render.'),
	})
	.refine(
		(value) => (value.point !== undefined) !== (value.pointer !== undefined),
		'Provide either point or pointer, not both.'
	);

export const noteResolveRequestSchema = z
	.strictObject({
		id: z.string().min(1).optional().describe('The note to resolve, as note-<12 characters>.'),
		ids: z
			.array(z.string().min(1))
			.min(1)
			.max(MAX_NOTE_RESOLVE_IDS)
			.optional()
			.describe('Or several notes, in one call.'),
		outcome: noteOutcomeSchema.describe('How it ended.'),
		reason: z
			.string()
			.max(MAX_NOTE_REASON_LENGTH)
			.optional()
			.describe('Why. It is refused without one.'),
		evidence: noteEvidenceSchema.optional().describe('What shows it.'),
	})
	.refine(
		(value) => (value.id !== undefined) !== (value.ids !== undefined),
		'Provide either id or ids, not both.'
	);

export const noteReopenRequestSchema = z.strictObject({
	id: z.string().min(1).describe('The note to reopen, as note-<12 characters>.'),
	reason: z
		.string()
		.max(MAX_NOTE_REASON_LENGTH)
		.optional()
		.describe('Why. It is refused without one.'),
});

export const noteResultSchema = z.strictObject({
	note: noteSchema,
});

export const noteListResultSchema = z.strictObject({
	notes: z.array(noteSchema),
	next: z.string().min(1).optional(),
});

export const noteCheckResultSchema = z.strictObject({
	checked: z.number().int().nonnegative(),
	orphaned: z.array(z.string().min(1)),
	weakened: z.array(z.string().min(1)),
	unchecked: z.array(
		z.strictObject({
			specimen: z.string().min(1),
			reason: z.enum(['render-failed', 'specimen-missing']),
			notes: z.array(z.string().min(1)),
		})
	),
	restored: z.array(z.string().min(1)),
});

export const noteResolveResultSchema = z.strictObject({
	resolved: z.array(noteSchema),
	skipped: z.array(
		z.strictObject({
			id: z.string().min(1),
			code: z.enum(['NOTE_ALREADY_RESOLVED', 'NOTE_NOT_FOUND']),
			reason: z.string().min(1),
		})
	),
});
