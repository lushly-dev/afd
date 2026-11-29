/** @fileoverview `@lushly-dev/loam-console`: `loam-console`, and the form and result it renders (7.7, 9.7). */

export {
	type AppDetailReading,
	asFailure,
	type FailureReading,
	type GrantReading,
	type MountedViewReading,
	type PendingConfirmationReading,
	readAppDetail,
	readMountedViews,
	readPendingConfirmations,
	type ScopeReading,
	type SpecialistReading,
} from './capabilities.js';
export { type ConsoleCommand, readCommands } from './commands.js';
export {
	type ConsoleContext,
	type ConsoleTab,
	consoleDefinition,
	defineConsole,
	LoamConsole,
} from './console.js';
export {
	type FormBranch,
	type FormControl,
	type FormField,
	type FormModel,
	type FormObjectValue,
	type FormOption,
	type FormPrimitiveValue,
	type FormReading,
	type FormRules,
	type FormUnionValue,
	type FormValue,
	type FormValues,
	initialValues,
	type RenderFormOptions,
} from './form.js';
export {
	bestEffortInput,
	readJsonInput,
	valueFromData,
	valuesFromInput,
} from './form-input.js';
export { defaultValueFor, MAX_FORM_DEPTH, readForm, renderForm } from './form-rich.js';
export {
	type ActivityEvent,
	createHistoryEntry,
	formatDuration,
	formatTimestamp,
	type HistoryEntry,
	MAX_HISTORY_ENTRIES,
	readActivityEvents,
	summarizeInput,
} from './history.js';
export { resultHtml, resultLabels } from './result.js';
