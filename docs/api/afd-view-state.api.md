# @lushly-dev/afd-view-state API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface BindViewStateOptions {
	property?: string;
	properties?: readonly string[];
	event?: string | readonly string[];
	onChange?: (state: Record<string, unknown>) => void;
}
export interface BindableElement {
	addEventListener(type: string, listener: (event: BindableEvent) => void): void;
	removeEventListener(type: string, listener: (event: BindableEvent) => void): void;
	dispatchEvent(event: BindableEvent): boolean;
}
export interface BindableEvent {
	readonly type: string;
	readonly bubbles?: boolean;
	readonly composed?: boolean;
	readonly detail?: unknown;
}
export interface PersistedViewState {
	id: string;
	category: string;
	value: Record<string, unknown>;
	updatedAt: string;
}
export interface ViewStateEntry {
	id: string;
	state: Record<string, unknown>;
}
export interface ViewStateFlushResult {
	failed: string[];
}
export interface ViewStateHandler<T extends Record<string, unknown> = Record<string, unknown>> {
	get: () => T;
	set: (partial: Partial<T>) => void;
	replace?: (state: T) => void;
}
export class ViewStateRegistry {
	constructor(options?: ViewStateRegistryOptions);
	register(id: string, handler: ViewStateHandler): void;
	unregister(id: string): void;
	notify(id: string): void;
	has(id: string): boolean;
	get(id: string): Record<string, unknown> | null;
	supportsReplace(id: string): boolean;
	set(id: string, partial: Partial<Record<string, unknown>>): Record<string, unknown>;
	replace(id: string, state: Record<string, unknown>): Record<string, unknown>;
	list(): ViewStateEntry[];
	hydrate(): Promise<void>;
	hydrateOne(id: string): Promise<void>;
	flush(): Promise<ViewStateFlushResult>;
	destroy(): Promise<void>;
}
export interface ViewStateRegistryOptions {
	adapter?: { readonly orderedWrites?: boolean; get<T>(table: string, id: string): Promise<T | null>; list<T>(table: string, params?: { limit?: number; offset?: number; sort?: string; order?: 'asc' | 'desc'; [key: string]: string | number | boolean | undefined; }): Promise<{ data: T[]; total: number; }>; create<T>(table: string, data: Partial<T>): Promise<T>; update<T>(table: string, id: string, patch: Partial<T>): Promise<T>; remove(table: string, id: string): Promise<void>; batch(operations: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown; }[]): Promise<{ results: { status: number; data?: unknown; error?: string; }[]; summary: { total: number; success: number; failed: number; }; }>; health(): Promise<{ status: string; version: number; tables: number; uptime: number; }>; };
	table?: string;
	category?: string;
	debounceMs?: number;
}
export function bindViewState(registry: ViewStateRegistry, id: string, element: BindableElement, options: BindViewStateOptions): () => void;
```

## `./commands`

```ts
export type ViewStateCommands = [viewStateGet: ViewStateGetCommand, viewStateSet: ViewStateSetCommand, viewStateList: ViewStateListCommand];
export interface ViewStateCommandsOptions {
	expose?: ExposeOptions;
}
export type ViewStateGetCommand = ZodCommandDefinition<GetInput, ViewStateEntry>;
export type ViewStateListCommand = ZodCommandDefinition<ListInput, ViewStateListResult>;
export interface ViewStateListResult {
	states: ViewStateEntry[];
	total: number;
}
export type ViewStateSetCommand = ZodCommandDefinition<SetInput, ViewStateSetResult>;
export interface ViewStateSetResult {
	id: string;
	state: Record<string, unknown>;
	previous: Record<string, unknown>;
}
export function createViewStateCommands(registry: ViewStateRegistry, options?: ViewStateCommandsOptions): ViewStateCommands;
```

## `./controls`

```ts
export interface BindControlOptions {
	id?: string;
	group?: string;
	label?: string;
	description?: string;
	readOnly?: boolean;
	required?: boolean;
	secret?: boolean;
	contract?: ControlContract;
}
export interface BindControlsOptions {
	screen?: string;
	command?: string;
	group?: string | ((element: BindableElement) => string | undefined);
	contracts?: Readonly<Record<string, ControlContract>>;
	stateContracts?: StateContractsDocument | readonly StateContractsDocument[];
	onSkip?: (skipped: SkippedControl) => void;
}
export interface BindableContainer {
	querySelectorAll(selectors: string): ArrayLike<BindableElement>;
}
export interface BindableElement {
	addEventListener(type: string, listener: (event: BindableEvent) => void): void;
	removeEventListener(type: string, listener: (event: BindableEvent) => void): void;
	dispatchEvent(event: BindableEvent): boolean;
}
export interface BindableEvent {
	readonly type: string;
	readonly bubbles?: boolean;
	readonly composed?: boolean;
	readonly detail?: unknown;
}
export interface Control extends Omit<ControlState, 'value' | 'choices' | 'error'> {
	id: string;
	rev?: string;
	value?: ControlValue;
	choices?: ControlChoice[];
	choiceCount?: number;
	error?: string;
}
export type ControlActor = Actor;
export type ControlChangeListener = (notice: ControlChangeNotice) => void;
export interface ControlChangeNotice {
	id: string;
	value: ControlValue;
	previous: ControlValue;
	rev: string;
	actor?: Actor;
	source: ControlChangeSource;
}
export type ControlChangeSource = 'set' | 'restore' | 'control';
export interface ControlChoice {
	value: string;
	label: string;
}
export type ControlChoicesSource = { property: string; valueKey?: string; labelKey?: string; } | { selector: string; valueProperty?: string; valueAttribute?: string; labelProperty?: string; labelAttribute?: string; };
export interface ControlContract {
	kind: ControlKind;
	property: string;
	event: string;
	also?: readonly string[];
	label?: ControlLabelSource;
	choices?: ControlChoicesSource;
	descriptionProperty?: string;
	errorProperty?: string;
	disabledProperty?: string;
	readOnlyProperty?: string;
	requiredProperty?: string;
	minProperty?: string;
	maxProperty?: string;
	maxLengthProperty?: string;
	multipleProperty?: string;
	format?: ControlFormat;
	secret?: boolean;
}
export type ControlContractsInput = Readonly<Record<string, ControlContract>> | StateContractsDocument | readonly (Readonly<Record<string, ControlContract>> | StateContractsDocument)[];
export type ControlFormat = 'email' | 'date' | 'time' | 'color';
export interface ControlHandler {
	read(): ControlState;
	write(value: ControlValue): void;
}
export type ControlKind = 'number' | 'boolean' | 'choices' | 'text' | 'choice';
export type ControlLabelSource = 'slot' | { property: string; } | { attribute: string; };
export class ControlRegistry {
	constructor(options?: ControlRegistryOptions);
	setScreen(screen: ControlScreen): void;
	register(id: string, handler: ControlHandler): () => void;
	unregister(id: string): void;
	has(id: string): boolean;
	onChange(listener: ControlChangeListener): () => void;
	notify(id: string, actor?: ControlActor): void;
}
export interface ControlRegistryOptions {
	token?: () => string;
}
export interface ControlScreen {
	name?: string;
	command?: string;
}
export interface ControlState {
	kind: ControlKind;
	label: string;
	value: ControlValue;
	group?: string;
	description?: string;
	format?: ControlFormat;
	required?: boolean;
	disabled?: boolean;
	readOnly?: boolean;
	hidden?: boolean;
	secret?: boolean;
	min?: number;
	max?: number;
	maxLength?: number;
	choices?: ControlChoice[];
	error?: string;
}
export type ControlValue = string | number | boolean | string[];
export interface SkippedControl {
	element: BindableElement;
	id?: string;
	reason: 'no-id' | 'no-label' | 'duplicate-id';
}
export interface StateContractControlEntry extends Omit<ControlContract, 'secret'> {
	readonly binds: 'control';
	readonly personMethods?: readonly string[];
}
export type StateContractEntry = StateContractControlEntry | StateContractViewEntry;
export interface StateContractEntryLike {
	readonly binds: string;
	readonly property: string;
	readonly event: string;
	readonly also?: readonly string[];
	readonly lifecycle?: boolean;
	readonly reasons?: readonly string[];
	readonly personMethods?: readonly string[];
	readonly kind?: string;
	readonly label?: string | { readonly property: string; } | { readonly attribute: string; };
	readonly choices?: { readonly property: string; readonly valueKey?: string; readonly labelKey?: string; } | { readonly selector: string; readonly valueProperty?: string; readonly valueAttribute?: string; readonly labelProperty?: string; readonly labelAttribute?: string; };
	readonly descriptionProperty?: string;
	readonly errorProperty?: string;
	readonly disabledProperty?: string;
	readonly readOnlyProperty?: string;
	readonly requiredProperty?: string;
	readonly minProperty?: string;
	readonly maxProperty?: string;
	readonly maxLengthProperty?: string;
	readonly multipleProperty?: string;
	readonly format?: string;
}
export interface StateContractViewEntry {
	readonly binds: 'view';
	readonly property: string;
	readonly event: string;
	readonly also?: readonly string[];
	readonly lifecycle?: boolean;
	readonly reasons?: readonly string[];
	readonly personMethods?: readonly string[];
}
export interface StateContractsDocument {
	readonly version: number;
	readonly library: string;
	readonly components: Readonly<Record<string, readonly StateContractEntryLike[]>>;
}
export function bindControl(registry: ControlRegistry, element: BindableElement | readonly BindableElement[], options?: BindControlOptions): () => void;
export function bindControls(registry: ControlRegistry, container: BindableContainer, options?: BindControlsOptions): () => void;
export function isStateContractsDocument(value: unknown): value is StateContractsDocument;
export function parseControlContracts(source: ControlContractsInput): Record<string, ControlContract>;
```

## `./controls/commands`

```ts
export interface ControlChange {
	id: string;
	value: ControlValue;
	previous: ControlValue;
	rev: string;
	error?: string;
}
export type ControlChoicesCommand = ZodCommandDefinition<ChoicesInput, ControlChoicesResult>;
export interface ControlChoicesResult {
	id: string;
	choices: ControlChoice[];
	total: number;
	more: number;
}
export type ControlCommands = [controlList: ControlListCommand, controlSet: ControlSetCommand, controlRestore: ControlRestoreCommand, controlChoices: ControlChoicesCommand];
export interface ControlCommandsOptions {
	expose?: ExposeOptions;
}
export type ControlListCommand = ZodCommandDefinition<ListInput, ControlListResult>;
export interface ControlListResult {
	screen?: string;
	command?: string;
	controls: Control[];
	total: number;
	more: number;
}
export type ControlRestoreCommand = ZodCommandDefinition<RestoreInput, ControlRestoreResult>;
export interface ControlRestoreResult {
	restored: ControlRestored[];
	skipped: ControlSkip[];
	affected: Control[];
	missing: string[];
}
export interface ControlRestored {
	id: string;
	value: ControlValue;
	rev: string;
}
export type ControlSetCommand = ZodCommandDefinition<SetInput, ControlSetResult>;
export interface ControlSetResult {
	changed: ControlChange[];
	unchanged: string[];
	affected: Control[];
	missing: string[];
}
export interface ControlSkip {
	id: string;
	reason: ControlSkipReason;
}
export type ControlSkipReason = 'secret' | 'not-on-screen' | 'changed' | 'not-editable' | 'not-shown';
export function createControlCommands(registry: ControlRegistry, options?: ControlCommandsOptions): ControlCommands;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare type ChoicesInput = ZodObject<{ id: ZodString; search: ZodOptional<ZodString>; limit: ZodDefault<ZodInt>; offset: ZodDefault<ZodInt>; }, $strip>;
declare type GetInput = ZodObject<{ id: ZodString; }, $strip>;
declare type ListInput = ZodObject<{ group: ZodOptional<ZodString>; limit: ZodDefault<ZodInt>; offset: ZodDefault<ZodInt>; }, $strip>;
declare type ListInput = ZodObject<{}, $strip>;
declare type RestoreInput = ZodObject<{ controls: ZodArray<ZodObject<{ id: ZodString; rev: ZodString; }>>; }, $strip>;
declare type SetInput = ZodObject<{ id: ZodString; state: ZodRecord<ZodString, ZodUnknown>; replace: ZodOptional<ZodBoolean>; }, $strip>;
declare type SetInput = ZodObject<{ values: ZodArray<ZodObject<{ id: ZodString; value: ValueInput; rev: ZodString; }>>; }, $strip>;
declare type ValueInput = ZodUnion<[ZodString, ZodNumber, ZodBoolean, ZodArray<ZodString>]>;
```
