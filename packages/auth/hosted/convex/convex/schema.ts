import { type DataModelFromSchemaDefinition, defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

// Convex Auth 2.x keeps sessions, passwords, verified emails and GitHub accounts in its
// components. The app owns only its users table, which the user callbacks in users.ts write.
const schema = defineSchema({
	users: defineTable({
		method: v.union(v.literal('emailPassword'), v.literal('github')),
		email: v.optional(v.string()),
		name: v.optional(v.string()),
		image: v.optional(v.string()),
		githubAccountId: v.optional(v.string()),
	}).index('email', ['email']),
	harnessRecords: defineTable({
		ownerId: v.id('users'),
		runId: v.string(),
		value: v.string(),
	}).index('owner_run', ['ownerId', 'runId']),
	// The emails the stub sender in mail.ts would have sent, for run-scoped recipients only.
	fixtureMail: defineTable({
		runId: v.string(),
		to: v.string(),
		subject: v.string(),
		link: v.union(v.string(), v.null()),
	}).index('run_to', ['runId', 'to']),
	cleanupReceipts: defineTable({
		runId: v.string(),
		proof: v.string(),
		records: v.number(),
		sessions: v.number(),
		accounts: v.number(),
		verified: v.boolean(),
	}).index('run_proof', ['runId', 'proof']),
});

export type DataModel = DataModelFromSchemaDefinition<typeof schema>;
export default schema;
