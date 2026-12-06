# @lushly-dev/fast-element API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface AccessCachedPath extends CachedPathCommon {
	type: 'access';
}
export interface Accessor {
	name: string;
	getValue(source: any): any;
	setValue(source: any, value: any): void;
}
export type AddViewBehaviorFactory = (factory: ViewBehaviorFactory) => string;
export interface ArrayObserver extends SubscriberSet {
	strategy: SpliceStrategy | null;
	readonly lengthObserver: LengthObserver;
	readonly sortObserver: SortObserver;
	addSplice(splice: Splice): void;
	addSort(sort: Sort): void;
	reset(oldCollection: any[] | undefined): void;
	flush(): void;
}
export const ArrayObserver: {
	readonly sorted: 0;
	readonly enable: () => void;
}
export interface Aspected {
	sourceAspect: string;
	targetAspect: string;
	aspectType: DOMAspect;
	dataBinding?: Binding<any, any, any>;
}
export type AttributeConfiguration = {
	property: string;
	attribute?: string;
	mode?: AttributeMode;
	converter?: ValueConverter;
}
export const AttributeConfiguration: {
	readonly locate: (target: {}) => AttributeConfiguration[];
}
export class AttributeDefinition implements Accessor {
	constructor(Owner: Function, name: string, attribute?: string, mode?: AttributeMode, converter?: ValueConverter | undefined);
	readonly Owner: Function;
	readonly name: string;
	readonly attribute: string;
	readonly mode: AttributeMode;
	readonly converter?: ValueConverter;
	setValue(source: HTMLElement, newValue: any): void;
	getValue(source: HTMLElement): any;
	onAttributeChangedCallback(element: HTMLElement, value: any): void;
	static collect(Owner: Function, ...attributeLists: (ReadonlyArray<string | AttributeConfiguration> | undefined)[]): ReadonlyArray<AttributeDefinition>;
}
export type AttributeMode = 'boolean' | 'reflect' | 'fromView';
export abstract class Binding<TSource = any, TReturn = any, TParent = any> {
	constructor(evaluate: Expression<TSource, TReturn, TParent>, policy?: DOMPolicy | undefined, isVolatile?: boolean);
	options?: any;
	evaluate: Expression<TSource, TReturn, TParent>;
	policy?: DOMPolicy;
	isVolatile: boolean;
	abstract createObserver(subscriber: Subscriber, directive: BindingDirective): ExpressionObserver<TSource, TReturn, TParent>;
}
export interface BindingDirective {
	readonly dataBinding: Binding<any, any, any>;
	readonly targetAspect?: string;
	readonly aspectType?: DOMAspect;
}
export interface CSSDirective {
	createCSS(): ComposableStyles;
}
export const CSSDirective: {
	readonly getForInstance: (object: any) => CSSDirectiveDefinition<Constructable<CSSDirective>> | undefined;
	readonly getByType: (key: Function) => CSSDirectiveDefinition<Constructable<CSSDirective>> | undefined;
	readonly define: <TType extends Constructable<CSSDirective>>(type: any) => TType;
}
export interface CSSDirectiveDefinition<TType extends Constructable<CSSDirective> = Constructable<CSSDirective>> {
	readonly type: TType;
}
export type CSSTemplateTag = ((strings: TemplateStringsArray, ...values: CSSValue[]) => ElementStyles) & { partial(strings: TemplateStringsArray, ...values: CSSValue[]): CSSDirective; };
export type CSSValue = ComposableStyles | CSSDirective;
export type CachedPath = DefaultCachedPath | RepeatCachedPath | AccessCachedPath | EventCachedPath;
export interface CachedPathCommon {
	parentContext: string | null;
	currentContext: string | null;
	path: string;
}
export type CachedPathMap = Map<string, Map<string, JSONSchema>>;
export type Callable = ((this: Function, thisArg: any, ...argArray: any[]) => any) | { call(): void; };
export interface CaptureType<TSource = any, TParent = any> {}
export interface ChildListDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, Omit<MutationObserverInit, 'subtree' | 'childList'> {}
export class ChildrenDirective extends NodeObservationDirective<ChildrenDirectiveOptions<any>> {
	constructor(options: ChildrenDirectiveOptions<any>);
	observe(target: any): void;
	disconnect(target: any): void;
	getNodes(target: Element): Node[];
}
export type ChildrenDirectiveOptions<T = any> = ChildListDirectiveOptions<T> | SubtreeDirectiveOptions<T>;
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export type Class<T, C = {}> = C & Constructable<T> & { readonly prototype: T; };
export type CompilationStrategy = (html: string | HTMLTemplateElement, factories: Record<string, ViewBehaviorFactory>, policy: DOMPolicy) => HTMLTemplateCompilationResult;
export type CompiledViewBehaviorFactory = {
	id: string;
	targetNodeId: string;
	targetTagName: string | null;
	policy: DOMPolicy;
	createBehavior: () => ViewBehavior;
}
export const Compiler: {
	compile<TSource = any, TParent = any>(html: string | HTMLTemplateElement, factories: Record<string, ViewBehaviorFactory>, policy?: DOMPolicy): HTMLTemplateCompilationResult<TSource, TParent>;
	setDefaultStrategy(strategy: CompilationStrategy): void;
	aggregate(parts: (string | ViewBehaviorFactory)[], policy?: DOMPolicy): ViewBehaviorFactory;
}
export type ComposableStyles = string | ElementStyles | CSSStyleSheet;
export type ComputedBuilder = {
	on: { setup(callback: ComputedSetupCallback): void; };
}
export type ComputedInitializer<T> = (builder: ComputedBuilder) => () => T;
export type ComputedSetupCallback = () => (() => void) | void;
export type ComputedState<T> = ReadonlyState<T> & Disposable & { subscribe(subscriber: Subscriber): void; unsubscribe(subscriber: Subscriber): void; };
export type Constructable<T = {}> = {
	new (...args: any[]): T;
}
export type ConstructibleStyleStrategy = {
	new (styles: (string | CSSStyleSheet)[]): StyleStrategy;
}
export interface ContentTemplate {
	create(): ContentView;
}
export interface ContentView {
	readonly context: ExecutionContext<any>;
	bind(source: any, context?: ExecutionContext): void;
	unbind(): void;
	insertBefore(node: Node): void;
	remove(): void;
}
export const DOM: {
	readonly policy: DOMPolicy;
	readonly setPolicy: (value: DOMPolicy) => void;
	readonly setAttribute: (element: HTMLElement, attributeName: string, value: any) => void;
	readonly setBooleanAttribute: (element: HTMLElement, attributeName: string, value: boolean) => void;
}
export const DOMAspect: {
	readonly none: 0;
	readonly attribute: 1;
	readonly booleanAttribute: 2;
	readonly property: 3;
	readonly content: 4;
	readonly tokenList: 5;
	readonly event: 6;
}
export type DOMAspect = 1 | 2 | 3 | 4 | 5 | 6;
export type DOMAspectGuards = {
	[DOMAspect.attribute]?: DOMSinkGuards;
	[DOMAspect.booleanAttribute]?: DOMSinkGuards;
	[DOMAspect.property]?: DOMSinkGuards;
	[DOMAspect.content]?: DOMSinkGuards;
	[DOMAspect.tokenList]?: DOMSinkGuards;
	[DOMAspect.event]?: DOMSinkGuards;
}
export type DOMElementGuards = { [x: string]: DOMAspectGuards; };
export type DOMGuards = {
	elements: DOMElementGuards;
	aspects: DOMAspectGuards;
}
export interface DOMPolicy {
	createHTML(value: string): string;
	protect(tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink): DOMSink;
}
export const DOMPolicy: {
	readonly create: (options?: DOMPolicyOptions) => Readonly<DOMPolicy>;
}
export type DOMPolicyOptions = {
	trustedType?: TrustedTypesPolicy;
	guards?: Partial<DOMGuards>;
}
export type DOMSink = (target: Node, aspectName: string, value: any, ...args: any[]) => void;
export type DOMSinkGuards = { [x: string]: (tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink) => DOMSink; };
export type DecoratorAttributeConfiguration = {
	attribute?: string | undefined;
	mode?: AttributeMode | undefined;
	converter?: ValueConverter | undefined;
}
export interface DefaultCachedPath extends CachedPathCommon {
	type: 'default';
}
export class DefaultExecutionContext<TParent> implements ExecutionContext<TParent> {
	constructor();
	index: number;
	length: number;
	readonly parent: TParent;
	readonly parentContext: ExecutionContext<TParent>;
	get event(): Event;
	get isEven(): boolean;
	get isOdd(): boolean;
	get isFirst(): boolean;
	get isInMiddle(): boolean;
	get isLast(): boolean;
	eventDetail<TDetail>(): TDetail;
	eventTarget<TTarget extends EventTarget>(): TTarget;
}
export interface Disposable {
	dispose(): void;
}
export class ElementController<TElement extends HTMLElement = HTMLElement> implements Notifier, HostController<TElement> {
	constructor(element: TElement, definition: FASTElementDefinition<Constructable<HTMLElement>>);
	protected needsInitialization: boolean;
	protected hasExistingShadowRoot: boolean;
	readonly isPrerendered: Promise<boolean>;
	readonly isHydrated: Promise<boolean>;
	protected stage: Stages;
	protected behaviors: Map<HostBehavior<TElement>, number> | null;
	readonly source: TElement;
	readonly definition: FASTElementDefinition<Constructable<HTMLElement>>;
	readonly view: ElementView<TElement, any> | null;
	get isConnected(): boolean;
	get context(): ExecutionContext;
	get isBound(): boolean;
	get sourceLifetime(): SourceLifetime | undefined;
	get template(): ElementViewTemplate<TElement> | null;
	set template(value: ElementViewTemplate<TElement> | null);
	get shadowOptions(): ShadowRootOptions | undefined;
	set shadowOptions(value: ShadowRootOptions | undefined);
	get mainStyles(): ElementStyles | null;
	set mainStyles(value: ElementStyles | null);
	get subject(): TElement;
	notify(args: any): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: any): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: any): void;
	onUnbind(behavior: { unbind(controller: ExpressionController<TElement>): any; }): void;
	addBehavior(behavior: HostBehavior<TElement>): void;
	removeBehavior(behavior: HostBehavior<TElement>, force?: boolean): void;
	addStyles(styles: ElementStyles | HTMLStyleElement | null | undefined): void;
	removeStyles(styles: ElementStyles | HTMLStyleElement | null | undefined): void;
	connect(): void;
	protected bindObservables(): void;
	protected captureBoundObservables(): void;
	protected syncLateAttributes(): void;
	protected observeLateAttributes(): void;
	protected connectBehaviors(): void;
	protected disconnectBehaviors(): void;
	disconnect(): void;
	onAttributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	emit(type: string, detail?: any, options?: Omit<CustomEventInit, 'detail'>): void | boolean;
	protected renderTemplate(template: ElementViewTemplate | null | undefined): void;
	static forCustomElement(element: HTMLElement, override?: boolean): ElementController;
	static setStrategy(strategy: ElementControllerStrategy): void;
	static installHydrationHook(hook: (controller: ElementController, template: ElementViewTemplate, element: HTMLElement, host: Node) => boolean): void;
}
export interface ElementControllerStrategy {
	new (element: HTMLElement, definition: FASTElementDefinition): ElementController;
}
export class ElementStyles {
	constructor(styles: readonly ComposableStyles[]);
	readonly styles: readonly ComposableStyles[];
	get strategy(): StyleStrategy;
	addStylesTo(target: StyleTarget): void;
	removeStylesFrom(target: StyleTarget): void;
	isAttachedTo(target: StyleTarget): boolean;
	withStrategy(Strategy: ConstructibleStyleStrategy): this;
	static setDefaultStrategy(Strategy: ConstructibleStyleStrategy): void;
	static normalize(styles: ComposableStyles | ComposableStyles[] | undefined): ElementStyles | undefined;
	static readonly supportsAdoptedStyleSheets: boolean;
}
export interface ElementView<TSource = any, TParent = any> extends View<TSource, TParent> {
	readonly sourceLifetime?: SourceLifetime;
	onUnbind(behavior: { unbind(controller: ViewController<TSource, TParent>): any; }): void;
	appendTo(node: Node): void;
}
export interface ElementViewTemplate<TSource = any, TParent = any> {
	create(hostBindingTarget: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
	render(source: TSource, host: Node, hostBindingTarget?: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
}
export type ElementsFilter = (value: Node, index?: number, array?: Node[]) => boolean;
export interface EventCachedPath extends CachedPathCommon {
	type: 'event';
}
export interface ExecutionContext<TParent = any> {
	index: number;
	length: number;
	parent: TParent;
	parentContext: ExecutionContext<TParent>;
	readonly event: Event;
	readonly isEven: boolean;
	readonly isOdd: boolean;
	readonly isFirst: boolean;
	readonly isInMiddle: boolean;
	readonly isLast: boolean;
	eventDetail<TDetail>(): TDetail;
	eventTarget<TTarget extends EventTarget>(): TTarget;
}
export const ExecutionContext: {
	readonly default: ExecutionContext<any>;
	readonly getEvent: () => Event | null;
	readonly setEvent: (event: Event | null) => void;
}
export type Expression<TSource = any, TReturn = any, TParent = any> = (source: TSource, context: ExecutionContext<TParent>) => TReturn;
export interface ExpressionController<TSource = any, TParent = any> {
	readonly source: TSource;
	readonly sourceLifetime?: SourceLifetime;
	readonly context: ExecutionContext<TParent>;
	readonly isBound: boolean;
	onUnbind(behavior: { unbind(controller: ExpressionController<TSource, TParent>): any; }): void;
}
export interface ExpressionNotifier<TSource = any, TReturn = any, TParent = any> extends Notifier, ExpressionObserver<TSource, TReturn, TParent>, Disposable {
	observe(source: TSource, context?: ExecutionContext): TReturn;
	records(): IterableIterator<ObservationRecord>;
	setMode(isAsync: boolean): void;
}
export interface ExpressionObserver<TSource = any, TReturn = any, TParent = any> {
	bind(controller: ExpressionController<TSource, TParent>): TReturn;
}
export const FAST: {
	warn(_code: number, _values?: Record<string, any>): void;
	error(code: number, _values?: Record<string, any>): Error;
	addMessages(messages: Record<number, string>): void;
}
export interface FASTElement extends HTMLElement {
	readonly $fastController: ElementController<HTMLElement>;
	$emit(type: string, detail?: any, options?: Omit<CustomEventInit, 'detail'>): boolean | void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
}
export const FASTElement: FASTElementConstructor;
export interface FASTElementConstructor {
	new (): FASTElement;
	define<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(this: TType, nameOrDef: string | PartialFASTElementDefinition<TType>, extensions?: FASTElementExtension[]): Promise<TType>;
	define<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(type: TType, nameOrDef?: string | PartialFASTElementDefinition<TType>, extensions?: FASTElementExtension[]): Promise<TType>;
	from<TBase extends typeof HTMLElement>(BaseType: TBase): { new (): InstanceType<TBase> & FASTElement; };
}
export class FASTElementDefinition<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> {
	private constructor();
	readonly type: TType;
	get isDefined(): boolean;
	readonly name: string;
	readonly attributes: readonly AttributeDefinition[];
	readonly propertyLookup: Record<string, AttributeDefinition>;
	readonly attributeLookup: Record<string, AttributeDefinition>;
	template?: ElementViewTemplate<InstanceType<TType>, any>;
	readonly styles?: ElementStyles;
	shadowOptions?: ShadowRootOptions;
	readonly elementOptions: ElementDefinitionOptions;
	readonly registry: CustomElementRegistry;
	schema?: Schema;
	define(registry?: CustomElementRegistry, extensions?: FASTElementExtension[]): this;
	static compose<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(type: TType, nameOrDef?: string | PartialFASTElementDefinition<TType>): Promise<FASTElementDefinition<TType>>;
	static registerBaseType(type: Function): void;
	static readonly getByType: (key: Function) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
	static readonly getForInstance: (object: any) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
}
export type FASTElementExtension = (definition: FASTElementDefinition, registry: CustomElementRegistry) => void;
export interface FASTElementRegistry extends TypeRegistry<FASTElementDefinition<Constructable<HTMLElement>>> {
	whenRegistered(name: string, registry?: CustomElementRegistry): Promise<FASTElementDefinition>;
}
export type FASTElementTemplateResolver<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> = (definition: FASTElementDefinition<TType>) => ElementViewTemplate<InstanceType<TType>> | Promise<ElementViewTemplate<InstanceType<TType>>>;
export class HTMLBindingDirective implements HTMLDirective, ViewBehaviorFactory, ViewBehavior<any, any>, Aspected, BindingDirective {
	constructor(dataBinding: Binding<any, any, any>);
	id: string;
	targetNodeId: string;
	targetTagName: string | null;
	policy: DOMPolicy;
	sourceAspect: string;
	targetAspect: string;
	aspectType: DOMAspect;
	dataBinding: Binding<any, any, any>;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): ViewBehavior;
	bind(controller: ViewController): void;
	unbind(controller: ViewController): void;
	handleEvent(event: Event): void;
	handleChange(binding: Expression, observer: ExpressionObserver): void;
}
export interface HTMLDirective {
	createHTML(add: AddViewBehaviorFactory): string;
}
export const HTMLDirective: {
	readonly getForInstance: (object: any) => HTMLDirectiveDefinition<Constructable<HTMLDirective>> | undefined;
	readonly getByType: (key: Function) => HTMLDirectiveDefinition<Constructable<HTMLDirective>> | undefined;
	readonly define: <TType extends Constructable<HTMLDirective>>(type: TType, options?: PartialHTMLDirectiveDefinition) => TType;
	readonly assignAspect: (directive: Aspected, value?: string) => void;
}
export interface HTMLDirectiveDefinition<TType extends Constructable<HTMLDirective> = Constructable<HTMLDirective>> extends Required<PartialHTMLDirectiveDefinition> {
	readonly type: TType;
}
export interface HTMLTemplateCompilationResult<TSource = any, TParent = any> {
	createView(hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	readonly factories: Required<ViewBehaviorFactory>[];
}
export type HTMLTemplateTag = (<TSource = any, TParent = any>(strings: TemplateStringsArray, ...values: TemplateValue<TSource, TParent>[]) => ViewTemplate<TSource, TParent>) & { partial(html: string): InlineTemplateDirective; };
export class HTMLView<TSource = any, TParent = any> extends DefaultExecutionContext<TParent> implements ElementView<TSource, TParent>, SyntheticView<TSource, TParent>, ExecutionContext<TParent> {
	constructor(fragment: DocumentFragment, factories: readonly Required<ViewBehaviorFactory>[], targets: ViewBehaviorTargets, _scope?: ShadowRoot | undefined);
	readonly targets: ViewBehaviorTargets;
	readonly _scope?: ShadowRoot;
	source: TSource | null;
	isBound: boolean;
	readonly sourceLifetime: SourceLifetime;
	_skipAttrUpdates: boolean;
	isPrerendered: Promise<boolean>;
	isHydrated: Promise<boolean>;
	context: ExecutionContext<TParent>;
	firstChild: Node;
	lastChild: Node;
	appendTo(node: Node): void;
	insertBefore(node: Node): void;
	remove(): void;
	dispose(): void;
	onUnbind(behavior: { unbind(controller: ViewController<TSource, TParent>): void; }): void;
	bind(source: TSource, context?: ExecutionContext<TParent>): void;
	unbind(): void;
	static disposeContiguousBatch(views: SyntheticView[]): void;
}
export interface HostBehavior<TSource = any> {
	addedCallback?(controller: HostController<TSource>): void;
	removedCallback?(controller: HostController<TSource>): void;
	connectedCallback?(controller: HostController<TSource>): void;
	disconnectedCallback?(controller: HostController<TSource>): void;
}
export interface HostController<TSource = any> extends ExpressionController<TSource, any> {
	readonly isConnected: boolean;
	mainStyles: ElementStyles | null;
	addBehavior(behavior: HostBehavior<TSource>): void;
	removeBehavior(behavior: HostBehavior<TSource>, force?: boolean): void;
	addStyles(styles: ElementStyles | HTMLStyleElement | null | undefined): void;
	removeStyles(styles: ElementStyles | HTMLStyleElement | null | undefined): void;
}
export class InlineTemplateDirective implements HTMLDirective {
	constructor(html: string, factories?: Record<string, ViewBehaviorFactory>);
	static readonly empty: InlineTemplateDirective;
	createHTML(add: AddViewBehaviorFactory): string;
}
export interface JSONSchema extends JSONSchemaCommon {
	$schema: string;
	$id: string;
	$defs?: Record<string, JSONSchemaDefinition>;
}
export interface JSONSchemaCommon {
	type?: string;
	properties?: any;
	items?: any;
	anyOf?: any[];
	$ref?: string;
	$observe?: boolean;
}
export interface JSONSchemaDefinition extends JSONSchemaCommon {
	$fast_context: string;
	$fast_parent_contexts: string[];
}
export interface LengthObserver extends Subscriber {
	length: number;
}
export const Markup: {
	readonly interpolation: (id: string) => string;
	readonly attribute: (id: string) => string;
	readonly comment: (id: string) => string;
}
export interface NodeBehaviorOptions<T = any> {
	property: T;
	filter?: ElementsFilter;
}
export abstract class NodeObservationDirective<T extends NodeBehaviorOptions<any>> extends StatelessAttachedAttributeDirective<T> {
	constructor(options: T);
	get id(): string;
	set id(value: string);
	targetNodeId: string;
	bind(controller: ViewController): void;
	unbind(controller: ViewController): void;
	protected getSource(target: Node): any;
	protected updateTarget(source: any, value: ReadonlyArray<any>): void;
	protected computeNodes(target: any): Node[];
	protected abstract observe(target: any): void;
	protected abstract disconnect(target: any): void;
	protected abstract getNodes(target: any): Node[];
}
export interface Notifier {
	readonly subject: any;
	notify(args: any): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: any): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: any): void;
}
export const Observable: {
	readonly setArrayObserverFactory: (factory: (collection: any[]) => Notifier) => void;
	readonly getNotifier: <T extends Notifier = Notifier>(source: any) => T;
	readonly track: (source: unknown, propertyName: string) => void;
	readonly trackVolatile: () => void;
	readonly notify: (source: unknown, args: any) => void;
	readonly defineProperty: (target: {}, nameOrAccessor: string | Accessor) => void;
	readonly getAccessors: (target: {}) => Accessor[];
	readonly binding: <TSource = any, TReturn = any>(expression: Expression<TSource, TReturn>, initialSubscriber?: Subscriber, isVolatileBinding?: boolean) => ExpressionNotifier<TSource, TReturn>;
	readonly isVolatileBinding: <TSource = any, TReturn = any>(expression: Expression<TSource, TReturn>) => boolean;
}
export interface ObservationRecord {
	propertySource: any;
	propertyName: string;
}
export type OwnedState<T> = ReadonlyOwnedState<T> & { set(owner: any, value: T): void; asReadonly(): ReadonlyOwnedState<T>; };
export const Parser: {
	readonly parse: (value: string, factories: Record<string, ViewBehaviorFactory>) => (string | ViewBehaviorFactory)[] | null;
}
export interface PartialFASTElementDefinition<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> {
	readonly name: string;
	readonly template?: ElementViewTemplate<InstanceType<TType>, any> | FASTElementTemplateResolver<TType>;
	readonly styles?: ComposableStyles | ComposableStyles[];
	readonly attributes?: (string | AttributeConfiguration)[];
	readonly shadowOptions?: Partial<ShadowRootOptions> | null;
	readonly elementOptions?: ElementDefinitionOptions;
	readonly registry?: CustomElementRegistry;
	readonly schema?: Schema;
}
export interface PartialHTMLDirectiveDefinition {
	aspected?: boolean;
}
export class PropertyChangeNotifier implements Notifier {
	constructor(subject: any);
	readonly subject: any;
	notify(propertyName: string): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: string): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: string): void;
}
export type ReadonlyOwnedState<T> = {
	(owner: any): T;
}
export type ReadonlyState<T> = {
	(): T;
	readonly current: T;
}
export class RefDirective extends StatelessAttachedAttributeDirective<string> {
	constructor(options: string);
	targetNodeId: string;
	bind(controller: ViewController): void;
}
export interface RegisterPathConfig {
	rootPropertyName: string;
	pathConfig: CachedPath;
	childrenMap: ChildrenMap | null;
}
export class RenderBehavior<TSource = any> implements ViewBehavior<any, any>, Subscriber {
	constructor(directive: RenderDirective<any>);
	bind(controller: ViewController): void;
	unbind(controller: ViewController): void;
	handleChange(source: any, observer: ExpressionObserver): void;
}
export class RenderDirective<TSource = any> implements HTMLDirective, ViewBehaviorFactory, BindingDirective {
	constructor(dataBinding: Binding<TSource, any, any>, templateBinding: Binding<TSource, ContentTemplate, any>, templateBindingDependsOnData: boolean);
	readonly dataBinding: Binding<TSource, any, any>;
	readonly templateBinding: Binding<TSource, ContentTemplate, any>;
	readonly templateBindingDependsOnData: boolean;
	targetNodeId: string;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): RenderBehavior<TSource>;
}
export class RepeatBehavior<TSource = any> implements ViewBehavior<any, any>, Subscriber {
	constructor(directive: RepeatDirective<any>);
	views: SyntheticView<any, any>[];
	bind(controller: ViewController): void;
	unbind(): void;
	handleChange(source: any, args: Splice[] | Sort[] | ExpressionObserver): void;
}
export interface RepeatCachedPath extends CachedPathCommon {
	type: 'repeat';
}
export class RepeatDirective<TSource = any> implements HTMLDirective, ViewBehaviorFactory, BindingDirective {
	constructor(dataBinding: Binding<TSource, any, any>, templateBinding: Binding<TSource, SyntheticViewTemplate<any, any>, any>, options: RepeatOptions);
	readonly dataBinding: Binding<TSource, any, any>;
	readonly templateBinding: Binding<TSource, SyntheticViewTemplate<any, any>, any>;
	readonly options: RepeatOptions;
	targetNodeId: string;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): RepeatBehavior<TSource>;
}
export interface RepeatOptions {
	positioning?: boolean;
	recycle?: boolean;
}
export class Schema {
	constructor(name: string);
	addPath(config: RegisterPathConfig): void;
	getSchema(rootPropertyName: string): JSONSchema | null;
	getRootProperties(): IterableIterator<string>;
}
export interface ShadowRootOptions extends ShadowRootInit {
	registry?: CustomElementRegistry;
}
export const Signal: {
	readonly subscribe: (signal: string, subscriber: Subscriber) => void;
	readonly unsubscribe: (signal: string, subscriber: Subscriber) => void;
	readonly send: (signal: string) => void;
}
export class SlottedDirective extends NodeObservationDirective<SlottedDirectiveOptions<any>> {
	constructor(options: SlottedDirectiveOptions<any>);
	observe(target: EventSource): void;
	disconnect(target: EventSource): void;
	getNodes(target: HTMLSlotElement): Node[];
	handleEvent(event: Event): void;
}
export interface SlottedDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, AssignedNodesOptions {}
export class Sort {
	constructor(sorted?: number[] | undefined);
	sorted?: number[];
}
export interface SortObserver extends Subscriber {
	sorted: number;
}
export const SourceLifetime: {
	readonly unknown: undefined;
	readonly coupled: 1;
}
export type SourceLifetime = 1 | undefined;
export class Splice {
	constructor(index: number, removed: any[], addedCount: number);
	index: number;
	removed: any[];
	addedCount: number;
	reset?: boolean;
	adjustTo(array: any[]): this;
}
export interface SpliceStrategy {
	readonly support: SpliceStrategySupport;
	normalize(previous: unknown[] | undefined, current: unknown[], changes: Splice[] | undefined): readonly Splice[];
	pop(array: any[], observer: ArrayObserver, pop: typeof Array.prototype.pop, args: any[]): any;
	push(array: any[], observer: ArrayObserver, push: typeof Array.prototype.push, args: any[]): any;
	reverse(array: any[], observer: ArrayObserver, reverse: typeof Array.prototype.reverse, args: any[]): any;
	shift(array: any[], observer: ArrayObserver, shift: typeof Array.prototype.shift, args: any[]): any;
	sort(array: any[], observer: ArrayObserver, sort: typeof Array.prototype.sort, args: any[]): any[];
	splice(array: any[], observer: ArrayObserver, splice: typeof Array.prototype.splice, args: any[]): any;
	unshift(array: any[], observer: ArrayObserver, unshift: typeof Array.prototype.unshift, args: any[]): any[];
}
export const SpliceStrategy: {
	readonly reset: Splice[];
	readonly setDefaultStrategy: (strategy: SpliceStrategy) => void;
}
export const SpliceStrategySupport: {
	readonly reset: 1;
	readonly splice: 2;
	readonly optimized: 3;
}
export type SpliceStrategySupport = 1 | 2 | 3;
export const enum Stages {
	connecting = 0,
	connected = 1,
	disconnecting = 2,
	disconnected = 3,
}
export type State<T> = ReadonlyState<T> & { current: T; set(value: T): void; asReadonly(): ReadonlyState<T>; };
export type StateOptions = {
	deep?: boolean;
	name?: string;
}
export abstract class StatelessAttachedAttributeDirective<TOptions> implements HTMLDirective, ViewBehaviorFactory, ViewBehavior<any, any> {
	constructor(options: TOptions);
	protected options: TOptions;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): ViewBehavior;
	abstract bind(controller: ViewController): void;
}
export interface StyleStrategy {
	addStylesTo(target: StyleTarget): void;
	removeStylesFrom(target: StyleTarget): void;
}
export interface StyleTarget extends Pick<Node, 'getRootNode'> {
	adoptedStyleSheets?: CSSStyleSheet[];
	append(styles: HTMLStyleElement): void;
	removeChild(styles: HTMLStyleElement): void;
	querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>;
}
export interface Subscriber {
	handleChange(subject: any, args: any): void;
}
export class SubscriberSet implements Notifier {
	constructor(subject: any, initialSubscriber?: Subscriber | undefined);
	readonly subject: any;
	has(subscriber: Subscriber): boolean;
	subscribe(subscriber: Subscriber): void;
	unsubscribe(subscriber: Subscriber): void;
	notify(args: any): void;
}
export interface SubtreeDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, Omit<MutationObserverInit, 'subtree' | 'childList'> {
	subtree: boolean;
	selector: string;
}
export interface SyntheticView<TSource = any, TParent = any> extends View<TSource, TParent> {
	readonly firstChild: Node;
	readonly lastChild: Node;
	insertBefore(node: Node): void;
	remove(): void;
}
export interface SyntheticViewTemplate<TSource = any, TParent = any> {
	create(): SyntheticView<TSource, TParent>;
	inline(): CaptureType<TSource, TParent>;
}
export type TemplateValue<TSource, TParent = any> = HTMLDirective | Expression<TSource, any, TParent> | Binding<TSource, any, TParent> | CaptureType<TSource, TParent>;
export type TrustedTypesPolicy = {
	createHTML(html: string): string;
}
export type TwoWayBindingOptions = {
	changeEvent?: string;
	fromView?: (value: any) => any;
}
export interface TwoWaySettings {
	determineChangeEvent(bindingSource: BindingDirective, target: HTMLElement): string;
}
export const TwoWaySettings: {
	readonly configure: (settings: TwoWaySettings) => void;
}
export interface TypeDefinition {
	type: Function;
}
export interface TypeRegistry<TDefinition extends TypeDefinition> {
	register(definition: TDefinition): boolean;
	getByType(key: Function): TDefinition | undefined;
	getForInstance(object: any): TDefinition | undefined;
}
export class UnobservableMutationObserver extends MutationObserver {
	constructor(callback: MutationCallback);
	observe(target: Node, options?: MutationObserverInit | undefined): void;
	unobserve(target: Node): void;
}
export interface UpdateQueue {
	enqueue(callable: Callable): void;
	next(): Promise<void>;
	process(): void;
	setMode(isAsync: boolean): void;
}
export const Updates: UpdateQueue;
export interface ValueConverter {
	toView(value: any): any;
	fromView(value: any): any;
}
export interface View<TSource = any, TParent = any> extends Disposable {
	readonly context: ExecutionContext<TParent>;
	readonly source: TSource | null;
	readonly isBound: boolean;
	bind(source: TSource, context?: ExecutionContext<TParent>): void;
	unbind(): void;
}
export interface ViewBehavior<TSource = any, TParent = any> {
	bind(controller: ViewController<TSource, TParent>): void;
}
export interface ViewBehaviorFactory {
	id?: string;
	targetNodeId?: string;
	targetTagName?: string | null;
	policy?: DOMPolicy;
	createBehavior(): ViewBehavior;
}
export interface ViewBehaviorOrchestrator<TSource = any, TParent = any> extends ViewController<TSource, TParent>, HostBehavior<TSource> {
	addTarget(nodeId: string, target: Node): void;
	addBehavior(behavior: ViewBehavior): void;
	addBehaviorFactory(factory: ViewBehaviorFactory, target: Node): void;
}
export const ViewBehaviorOrchestrator: {
	readonly create: <TSource = any, TParent = any>(source: TSource) => ViewBehaviorOrchestrator<TSource, TParent>;
}
export type ViewBehaviorTargets = {
	[id: string]: Node;
}
export interface ViewController<TSource = any, TParent = any> extends ExpressionController<TSource, TParent> {
	readonly targets: ViewBehaviorTargets;
	readonly _skipAttrUpdates?: boolean;
	readonly _scope?: ShadowRoot;
	readonly isPrerendered?: Promise<boolean>;
	readonly isHydrated?: Promise<boolean>;
}
export class ViewTemplate<TSource = any, TParent = any> implements ElementViewTemplate<TSource, TParent>, SyntheticViewTemplate<TSource, TParent> {
	constructor(html: string | HTMLTemplateElement, factories?: Record<string, ViewBehaviorFactory>, policy?: DOMPolicy | undefined);
	readonly html: string | HTMLTemplateElement;
	readonly factories: Record<string, ViewBehaviorFactory>;
	compile(): HTMLTemplateCompilationResult<TSource, TParent>;
	inline(): CaptureType<TSource, TParent>;
	withPolicy(policy: DOMPolicy): this;
	render(source: TSource, host: Node, hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	create(hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	static create<TSource = any, TParent = any>(strings: string[], values: TemplateValue<TSource, TParent>[], policy?: DOMPolicy): ViewTemplate<TSource, TParent>;
}
export function attr(config?: DecoratorAttributeConfiguration): (target: {}, property: string) => void;
export function attr(target: {}, prop: string): void;
export const booleanConverter: ValueConverter;
export function children<TSource = any, TParent = any>(propertyOrOptions: (keyof TSource & string) | ChildrenDirectiveOptions<keyof TSource & string>): CaptureType<TSource, TParent>;
export function composedContains(reference: HTMLElement, test: HTMLElement): boolean;
export function composedParent<T extends HTMLElement>(element: T): HTMLElement | null;
export function computedState<T>(initialize: ComputedInitializer<T>, name?: string): ComputedState<T>;
export const css: CSSTemplateTag;
export function cssDirective(): (type: Constructable<CSSDirective>) => void;
export function customElement(nameOrDef: string | PartialFASTElementDefinition): (type: Constructable<HTMLElement>) => void;
export const elements: (selector?: string) => ElementsFilter;
export const emptyArray: readonly never[];
export function enableDebug(): void;
export const fastElementRegistry: FASTElementRegistry;
export const html: HTMLTemplateTag;
export function htmlDirective(options?: PartialHTMLDirectiveDefinition): (type: Constructable<HTMLDirective>) => void;
export function lengthOf<T>(array: readonly T[]): number;
export function listener<T = any>(expression: Expression<T>, options?: AddEventListenerOptions): Binding<T>;
export function normalizeBinding<TSource = any, TReturn = any, TParent = any>(value: Expression<TSource, TReturn, TParent> | Binding<TSource, TReturn, TParent> | {}): Binding<TSource, TReturn, TParent>;
export const nullableBooleanConverter: ValueConverter;
export const nullableNumberConverter: ValueConverter;
export function observable(target: {}, nameOrAccessor: string | Accessor): void;
export function oneTime<T = any>(expression: Expression<T>, policy?: DOMPolicy): Binding<T>;
export function oneWay<T = any>(expression: Expression<T>, policy?: DOMPolicy, isVolatile?: boolean): Binding<T>;
export function ownedState<T>(value: T | (() => T), options?: string | StateOptions): OwnedState<T>;
export function reactive<T>(object: T, deep?: boolean): T;
export const ref: <TSource = any, TParent = any>(propertyName: keyof TSource & string) => CaptureType<TSource, TParent>;
export function render<TSource = any, TItem = any, TParent = any>(value?: Expression<TSource, TItem> | Binding<TSource, TItem> | {}, template?: ContentTemplate | string | Expression<TSource, ContentTemplate | string | Node, TParent> | Binding<TSource, ContentTemplate | string | Node, TParent>): CaptureType<TSource, TParent>;
export function repeat<TSource = any, TArray extends ReadonlyArray<any> = readonly any[], TParent = any>(items: Expression<TSource, TArray, TParent> | Binding<TSource, TArray, TParent> | ReadonlyArray<any>, template: Expression<TSource, ViewTemplate<any, TSource>> | Binding<TSource, ViewTemplate<any, TSource>> | ViewTemplate<any, TSource>, options?: RepeatOptions): CaptureType<TSource, TParent>;
export const schemaRegistry: CachedPathMap;
export function signal<T = any>(expression: Expression<T>, options: string | Expression<T>, policy?: DOMPolicy): Binding<T>;
export function slotted<TSource = any, TParent = any>(propertyOrOptions: (keyof TSource & string) | SlottedDirectiveOptions<keyof TSource & string>): CaptureType<TSource, TParent>;
export function sortedCount<T>(array: readonly T[]): number;
export function state<T>(value: T, options?: string | StateOptions): State<T>;
export function twoWay<T = any>(expression: Expression<T>, optionsOrChangeEvent?: TwoWayBindingOptions | string, policy?: DOMPolicy, isBindingVolatile?: boolean): Binding<T>;
export function volatile(target: {}, name: string | Accessor, descriptor: PropertyDescriptor): PropertyDescriptor;
export function watch(object: any, subscriber: Subscriber | ((subject: any, args: any) => void)): Disposable;
export function when<TSource = any, TReturn = any, TParent = any>(condition: Expression<TSource, TReturn, TParent> | boolean, templateOrTemplateBinding: SyntheticViewTemplate<TSource, TParent> | Expression<TSource, SyntheticViewTemplate<TSource, TParent>, TParent>, elseTemplateOrTemplateBinding?: SyntheticViewTemplate<TSource, TParent> | Expression<TSource, SyntheticViewTemplate<TSource, TParent>, TParent>): CaptureType<TSource, TParent>;
```

## `./arrays.js`

```ts
export interface ArrayObserver extends SubscriberSet {
	strategy: SpliceStrategy | null;
	readonly lengthObserver: LengthObserver;
	readonly sortObserver: SortObserver;
	addSplice(splice: Splice): void;
	addSort(sort: Sort): void;
	reset(oldCollection: any[] | undefined): void;
	flush(): void;
}
export const ArrayObserver: {
	readonly sorted: 0;
	readonly enable: () => void;
}
export interface LengthObserver extends Subscriber {
	length: number;
}
export interface Notifier {
	readonly subject: any;
	notify(args: any): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: any): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: any): void;
}
export class Sort {
	constructor(sorted?: number[] | undefined);
	sorted?: number[];
}
export interface SortObserver extends Subscriber {
	sorted: number;
}
export class Splice {
	constructor(index: number, removed: any[], addedCount: number);
	index: number;
	removed: any[];
	addedCount: number;
	reset?: boolean;
	adjustTo(array: any[]): this;
}
export interface SpliceStrategy {
	readonly support: SpliceStrategySupport;
	normalize(previous: unknown[] | undefined, current: unknown[], changes: Splice[] | undefined): readonly Splice[];
	pop(array: any[], observer: ArrayObserver, pop: typeof Array.prototype.pop, args: any[]): any;
	push(array: any[], observer: ArrayObserver, push: typeof Array.prototype.push, args: any[]): any;
	reverse(array: any[], observer: ArrayObserver, reverse: typeof Array.prototype.reverse, args: any[]): any;
	shift(array: any[], observer: ArrayObserver, shift: typeof Array.prototype.shift, args: any[]): any;
	sort(array: any[], observer: ArrayObserver, sort: typeof Array.prototype.sort, args: any[]): any[];
	splice(array: any[], observer: ArrayObserver, splice: typeof Array.prototype.splice, args: any[]): any;
	unshift(array: any[], observer: ArrayObserver, unshift: typeof Array.prototype.unshift, args: any[]): any[];
}
export const SpliceStrategy: {
	readonly reset: Splice[];
	readonly setDefaultStrategy: (strategy: SpliceStrategy) => void;
}
export const SpliceStrategySupport: {
	readonly reset: 1;
	readonly splice: 2;
	readonly optimized: 3;
}
export type SpliceStrategySupport = 1 | 2 | 3;
export interface Subscriber {
	handleChange(subject: any, args: any): void;
}
export class SubscriberSet implements Notifier {
	constructor(subject: any, initialSubscriber?: Subscriber | undefined);
	readonly subject: any;
	has(subscriber: Subscriber): boolean;
	subscribe(subscriber: Subscriber): void;
	unsubscribe(subscriber: Subscriber): void;
	notify(args: any): void;
}
export function lengthOf<T>(array: readonly T[]): number;
export function sortedCount<T>(array: readonly T[]): number;
```

## `./attr.js`

```ts
export type AttributeConfiguration = {
	property: string;
	attribute?: string;
	mode?: AttributeMode;
	converter?: ValueConverter;
}
export const AttributeConfiguration: {
	readonly locate: (target: {}) => AttributeConfiguration[];
}
export class AttributeDefinition implements Accessor {
	constructor(Owner: Function, name: string, attribute?: string, mode?: AttributeMode, converter?: ValueConverter | undefined);
	readonly Owner: Function;
	readonly name: string;
	readonly attribute: string;
	readonly mode: AttributeMode;
	readonly converter?: ValueConverter;
	setValue(source: HTMLElement, newValue: any): void;
	getValue(source: HTMLElement): any;
	onAttributeChangedCallback(element: HTMLElement, value: any): void;
	static collect(Owner: Function, ...attributeLists: (ReadonlyArray<string | AttributeConfiguration> | undefined)[]): ReadonlyArray<AttributeDefinition>;
}
export type AttributeMode = 'boolean' | 'reflect' | 'fromView';
export type DecoratorAttributeConfiguration = {
	attribute?: string | undefined;
	mode?: AttributeMode | undefined;
	converter?: ValueConverter | undefined;
}
export interface ValueConverter {
	toView(value: any): any;
	fromView(value: any): any;
}
export function attr(config?: DecoratorAttributeConfiguration): (target: {}, property: string) => void;
export function attr(target: {}, prop: string): void;
export const booleanConverter: ValueConverter;
export const nullableBooleanConverter: ValueConverter;
export const nullableNumberConverter: ValueConverter;
```

## `./attribute-map.js`

```ts
export interface AccessCachedPath extends CachedPathCommon {
	type: 'access';
}
export class AttributeMap {
	constructor(classPrototype: any, schema: Schema, definition?: any, config?: AttributeMapConfig | undefined);
	defineProperties(): void;
}
export interface AttributeMapConfig {
	"attribute-name-strategy"?: 'none' | 'camelCase';
}
export type CachedPath = DefaultCachedPath | RepeatCachedPath | AccessCachedPath | EventCachedPath;
export interface CachedPathCommon {
	parentContext: string | null;
	currentContext: string | null;
	path: string;
}
export type CachedPathMap = Map<string, Map<string, JSONSchema>>;
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export interface DefaultCachedPath extends CachedPathCommon {
	type: 'default';
}
export interface EventCachedPath extends CachedPathCommon {
	type: 'event';
}
export interface JSONSchema extends JSONSchemaCommon {
	$schema: string;
	$id: string;
	$defs?: Record<string, JSONSchemaDefinition>;
}
export interface JSONSchemaCommon {
	type?: string;
	properties?: any;
	items?: any;
	anyOf?: any[];
	$ref?: string;
	$observe?: boolean;
}
export interface JSONSchemaDefinition extends JSONSchemaCommon {
	$fast_context: string;
	$fast_parent_contexts: string[];
}
export interface RegisterPathConfig {
	rootPropertyName: string;
	pathConfig: CachedPath;
	childrenMap: ChildrenMap | null;
}
export interface RepeatCachedPath extends CachedPathCommon {
	type: 'repeat';
}
export class Schema {
	constructor(name: string);
	addPath(config: RegisterPathConfig): void;
	getSchema(rootPropertyName: string): JSONSchema | null;
	getRootProperties(): IterableIterator<string>;
}
export function attributeMap(config?: AttributeMapConfig): FASTElementExtension;
export const schemaRegistry: CachedPathMap;
```

## `./binding.js`

```ts
export abstract class Binding<TSource = any, TReturn = any, TParent = any> {
	constructor(evaluate: Expression<TSource, TReturn, TParent>, policy?: DOMPolicy | undefined, isVolatile?: boolean);
	options?: any;
	evaluate: Expression<TSource, TReturn, TParent>;
	policy?: DOMPolicy;
	isVolatile: boolean;
	abstract createObserver(subscriber: Subscriber, directive: BindingDirective): ExpressionObserver<TSource, TReturn, TParent>;
}
export interface BindingDirective {
	readonly dataBinding: Binding<any, any, any>;
	readonly targetAspect?: string;
	readonly aspectType?: DOMAspect;
}
export /* type-only */ const DOMAspect: {
	readonly none: 0;
	readonly attribute: 1;
	readonly booleanAttribute: 2;
	readonly property: 3;
	readonly content: 4;
	readonly tokenList: 5;
	readonly event: 6;
}
export /* type-only */ type DOMAspect = 1 | 2 | 3 | 4 | 5 | 6;
export interface DOMPolicy extends DOMPolicyDefinition {}
export type Expression<TSource = any, TReturn = any, TParent = any> = (source: TSource, context: ExecutionContext<TParent>) => TReturn;
export interface ExpressionObserver<TSource = any, TReturn = any, TParent = any> {
	bind(controller: ExpressionController<TSource, TParent>): TReturn;
}
export const Signal: {
	readonly subscribe: (signal: string, subscriber: Subscriber) => void;
	readonly unsubscribe: (signal: string, subscriber: Subscriber) => void;
	readonly send: (signal: string) => void;
}
export interface Subscriber {
	handleChange(subject: any, args: any): void;
}
export type TwoWayBindingOptions = {
	changeEvent?: string;
	fromView?: (value: any) => any;
}
export interface TwoWaySettings {
	determineChangeEvent(bindingSource: BindingDirective, target: HTMLElement): string;
}
export const TwoWaySettings: {
	readonly configure: (settings: TwoWaySettings) => void;
}
export function listener<T = any>(expression: Expression<T>, options?: AddEventListenerOptions): Binding<T>;
export function normalizeBinding<TSource = any, TReturn = any, TParent = any>(value: Expression<TSource, TReturn, TParent> | Binding<TSource, TReturn, TParent> | {}): Binding<TSource, TReturn, TParent>;
export function oneTime<T = any>(expression: Expression<T>, policy?: DOMPolicy): Binding<T>;
export function oneWay<T = any>(expression: Expression<T>, policy?: DOMPolicy, isVolatile?: boolean): Binding<T>;
export function signal<T = any>(expression: Expression<T>, options: string | Expression<T>, policy?: DOMPolicy): Binding<T>;
export function twoWay<T = any>(expression: Expression<T>, optionsOrChangeEvent?: TwoWayBindingOptions | string, policy?: DOMPolicy, isBindingVolatile?: boolean): Binding<T>;
```

## `./children.js`

```ts
export interface ChildListDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, Omit<MutationObserverInit, 'subtree' | 'childList'> {}
export class ChildrenDirective extends NodeObservationDirective<ChildrenDirectiveOptions<any>> {
	constructor(options: ChildrenDirectiveOptions<any>);
	observe(target: any): void;
	disconnect(target: any): void;
	getNodes(target: Element): Node[];
}
export type ChildrenDirectiveOptions<T = any> = ChildListDirectiveOptions<T> | SubtreeDirectiveOptions<T>;
export interface SubtreeDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, Omit<MutationObserverInit, 'subtree' | 'childList'> {
	subtree: boolean;
	selector: string;
}
export function children<TSource = any, TParent = any>(propertyOrOptions: (keyof TSource & string) | ChildrenDirectiveOptions<keyof TSource & string>): CaptureType<TSource, TParent>;
```

## `./context.js`

```ts
export type Context<T> = {
	readonly name: string;
	readonly initialValue?: T;
}
export const Context: {
	readonly eventType: 'context-request';
	readonly for: <T = unknown>(name: string) => FASTContext<T>;
	readonly create: <T = unknown>(name: string, initialValue?: T) => FASTContext<T>;
	readonly setDefaultRequestStrategy: (strategy: FASTContextRequestStrategy) => void;
	readonly get: <T extends UnknownContext>(target: EventTarget, context: T) => ContextType<T>;
	readonly request: <T extends UnknownContext>(target: EventTarget, context: T, callback: ContextCallback<ContextType<T>>, multiple?: boolean) => void;
	readonly dispatch: <T extends UnknownContext>(target: EventTarget, context: T, callback: ContextCallback<ContextType<T>>, multiple?: boolean) => void;
	readonly provide: <T extends UnknownContext>(target: EventTarget, context: T, value: ContextType<T>) => void;
	readonly handle: <T extends UnknownContext>(target: EventTarget, callback: (event: ContextEvent<T>) => void, context?: T) => void;
	readonly defineProperty: <T extends UnknownContext>(target: Constructable<EventTarget> | EventTarget, propertyName: string, context: T) => void;
}
export type ContextCallback<ValueType> = (value: ValueType, dispose?: () => void) => void;
export type ContextDecorator<T = any> = Readonly<Context<T>> & PropertyDecorator & ParameterDecorator;
export class ContextEvent<T extends UnknownContext> extends Event {
	constructor(context: T, callback: ContextCallback<ContextType<T>>, multiple?: boolean | undefined);
	readonly context: T;
	readonly callback: ContextCallback<ContextType<T>>;
	readonly multiple?: boolean;
}
export type ContextType<T extends UnknownContext> = T extends Context<infer Y> ? Y : never;
export type FASTContext<T> = Readonly<Context<T>> & PropertyDecorator & ParameterDecorator & { get(target: EventTarget): T; provide(target: EventTarget, value: T): void; request(target: EventTarget, callback: ContextCallback<T>, multiple?: boolean): void; handle(target: EventTarget, callback: (event: ContextEvent<FASTContext<T>>) => void): void; };
export type FASTContextRequestStrategy = <T extends UnknownContext>(target: EventTarget, context: T, callback: ContextCallback<ContextType<T>>, multiple: any) => void;
export type UnknownContext = {
	readonly name: string;
	readonly initialValue?: unknown;
}
```

## `./css.js`

```ts
export type CSSTemplateTag = ((strings: TemplateStringsArray, ...values: CSSValue[]) => ElementStyles) & { partial(strings: TemplateStringsArray, ...values: CSSValue[]): CSSDirective; };
export type CSSValue = ComposableStyles | CSSDirective;
export const css: CSSTemplateTag;
```

## `./debug.js`

```ts
export function enableDebug(): void;
```

## `./declarative-utilities.js`

```ts
export interface AttributeDataBindingBehaviorConfig extends BaseDataBindingBehaviorConfig {
	subtype: 'attribute';
	aspect: '@' | ':' | '?' | null;
}
export type AttributeDirective = 'children' | 'slotted' | 'ref';
export interface AttributeDirectiveBindingBehaviorConfig extends BaseDataBindingBehaviorConfig {
	subtype: 'attributeDirective';
	name: AttributeDirective;
}
export interface BaseDataBindingBehaviorConfig extends BehaviorConfig {
	type: 'dataBinding';
	bindingType: DataBindingBindingType;
	openingStartIndex: number;
	openingEndIndex: number;
	closingStartIndex: number;
	closingEndIndex: number;
}
export interface BehaviorConfig {
	type: BehaviorType;
}
export type BehaviorType = 'dataBinding' | 'templateDirective';
export interface ChainedExpression {
	operator?: LogicalOperator;
	expression: DeclarativeExpression;
	next?: ChainedExpression;
}
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export const ComparisonOperator: {
	readonly ACCESS: 'access';
	readonly EQUALS: '==';
	readonly GREATER_THAN: '>';
	readonly GREATER_THAN_OR_EQUALS: '>=';
	readonly LESS_THAN: '<';
	readonly LESS_THAN_OR_EQUALS: '<=';
	readonly NOT: '!';
	readonly NOT_EQUALS: '!=';
}
export type ComparisonOperator = 'access' | '==' | '>' | '>=' | '<' | '<=' | '!' | '!=';
export interface ContentDataBindingBehaviorConfig extends BaseDataBindingBehaviorConfig {
	subtype: 'content';
}
export type DataBindingBehaviorConfig = ContentDataBindingBehaviorConfig | AttributeDataBindingBehaviorConfig | AttributeDirectiveBindingBehaviorConfig;
export type DataBindingBindingType = 'default' | 'client' | 'unescaped';
export interface DeclarativeExpression {
	operator: Operator;
	left: string;
	leftIsValue: boolean | null;
	right: string | number | boolean | null;
	rightIsValue: boolean | null;
}
export type EventArgType = 'event' | 'binding' | 'context';
export const LogicalOperator: {
	readonly AND: '&&';
	readonly OR: '||';
}
export type LogicalOperator = '&&' | '||';
export const Operator: {
	readonly ACCESS: 'access';
	readonly EQUALS: '==';
	readonly GREATER_THAN: '>';
	readonly GREATER_THAN_OR_EQUALS: '>=';
	readonly LESS_THAN: '<';
	readonly LESS_THAN_OR_EQUALS: '<=';
	readonly NOT: '!';
	readonly NOT_EQUALS: '!=';
	readonly AND: '&&';
	readonly OR: '||';
}
export type Operator = 'access' | '&&' | '||' | '==' | '>' | '>=' | '<' | '<=' | '!' | '!=';
export interface ParsedEventArg {
	type: EventArgType;
	rawArg?: string;
}
export type PathType = 'access' | 'event' | 'repeat' | 'default';
export type TemplateDirective = 'repeat' | 'when';
export interface TemplateDirectiveBehaviorConfig extends BehaviorConfig {
	type: 'templateDirective';
	name: TemplateDirective;
	value: string;
	openingTagStartIndex: number;
	openingTagEndIndex: number;
	closingTagStartIndex: number;
	closingTagEndIndex: number;
}
export function assignObservables(schema: JSONSchema | JSONSchemaDefinition, rootSchema: JSONSchema, data: any, target: any, rootProperty: string): typeof Proxy;
export function assignProxy(schema: JSONSchema | JSONSchemaDefinition, rootSchema: JSONSchema, target: any, rootProperty: string, object: any): typeof Proxy;
export const attributeDirectivePrefix: string;
export function bindingResolver(previousString: string | null, rootPropertyName: string | null, path: string, parentContext: string | null, type: PathType, schema: Schema, currentContext: string | null, level: number): (accessibleObject: any, context: any) => any;
export const clientSideCloseExpression: string;
export const clientSideOpenExpression: string;
export const closeExpression: string;
export const codeElementName: 'code';
export const contextPrefixDot: string;
export function deepEqual(obj1: any, obj2: any): boolean;
export function deepMerge(target: any, source: any): boolean;
export function escapeBracesInCodeElements(innerHTML: string): string;
export const eventArgAccessor: string;
export const executionContextAccessor: string;
export function expressionResolver(rootPropertyName: string | null, expression: ChainedExpression, parentContext: string | null, level: number, schema: Schema): (accessibleObject: any, context: any) => any;
export function extractPathsFromChainedExpression(chainedExpression: ChainedExpression): Set<string>;
export function findDef(schema: JSONSchema | JSONSchemaDefinition): string | null;
export function getBooleanBinding(rootPropertyName: string | null, expression: ChainedExpression, parentContext: string | null, level: number, schema: Schema): (x: boolean, c: any) => any;
export function getChildrenMap(previousString: string | null): ChildrenMap | null;
export function getExpressionChain(value: string): ChainedExpression | void;
export function getIndexOfNextMatchingTag(openingTagStartSlice: string, openingTag: string, closingTag: string, openingTagStartIndex: number): number;
export function getNextBehavior(innerHTML: string, offset?: number): DataBindingBehaviorConfig | TemplateDirectiveBehaviorConfig | null;
export function getRootPropertyName(rootPropertyName: string | null, path: string, context: null | string, type: PathType): string | null;
export function isPlainObject(value: any): value is Record<string, any>;
export const openExpression: string;
export function parseEventArgs(argsString: string): ParsedEventArg[];
export function pathResolver(path: string, contextPath: string | null, level: number, rootSchema: JSONSchema): (accessibleObject: any, context: any) => any;
export function transformInnerHTML(innerHTML: string, index?: number): string;
```

## `./declarative.js`

```ts
export interface AccessCachedPath extends CachedPathCommon {
	type: 'access';
}
export interface Accessor {
	name: string;
	getValue(source: any): any;
	setValue(source: any, value: any): void;
}
export type AttributeConfiguration = {
	property: string;
	attribute?: string;
	mode?: AttributeMode;
	converter?: ValueConverter;
}
export const AttributeConfiguration: {
	readonly locate: (target: {}) => AttributeConfiguration[];
}
export class AttributeDefinition implements Accessor {
	constructor(Owner: Function, name: string, attribute?: string, mode?: AttributeMode, converter?: ValueConverter | undefined);
	readonly Owner: Function;
	readonly name: string;
	readonly attribute: string;
	readonly mode: AttributeMode;
	readonly converter?: ValueConverter;
	setValue(source: HTMLElement, newValue: any): void;
	getValue(source: HTMLElement): any;
	onAttributeChangedCallback(element: HTMLElement, value: any): void;
	static collect(Owner: Function, ...attributeLists: (ReadonlyArray<string | AttributeConfiguration> | undefined)[]): ReadonlyArray<AttributeDefinition>;
}
export type AttributeMode = 'boolean' | 'reflect' | 'fromView';
export type CachedPath = DefaultCachedPath | RepeatCachedPath | AccessCachedPath | EventCachedPath;
export interface CachedPathCommon {
	parentContext: string | null;
	currentContext: string | null;
	path: string;
}
export type CachedPathMap = Map<string, Map<string, JSONSchema>>;
export interface CaptureType<TSource = any, TParent = any> {}
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export type ComposableStyles = string | ElementStyles | CSSStyleSheet;
export type Constructable<T = {}> = {
	new (...args: any[]): T;
}
export type ConstructibleStyleStrategy = {
	new (styles: (string | CSSStyleSheet)[]): StyleStrategy;
}
export const DOMAspect: {
	readonly none: 0;
	readonly attribute: 1;
	readonly booleanAttribute: 2;
	readonly property: 3;
	readonly content: 4;
	readonly tokenList: 5;
	readonly event: 6;
}
export type DOMAspect = 1 | 2 | 3 | 4 | 5 | 6;
export type DOMAspectGuards = {
	[DOMAspect.attribute]?: DOMSinkGuards;
	[DOMAspect.booleanAttribute]?: DOMSinkGuards;
	[DOMAspect.property]?: DOMSinkGuards;
	[DOMAspect.content]?: DOMSinkGuards;
	[DOMAspect.tokenList]?: DOMSinkGuards;
	[DOMAspect.event]?: DOMSinkGuards;
}
export type DOMElementGuards = { [x: string]: DOMAspectGuards; };
export type DOMGuards = {
	elements: DOMElementGuards;
	aspects: DOMAspectGuards;
}
export interface DOMPolicy {
	createHTML(value: string): string;
	protect(tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink): DOMSink;
}
export const DOMPolicy: {
	readonly create: (options?: DOMPolicyOptions) => Readonly<DOMPolicy>;
}
export type DOMPolicyOptions = {
	trustedType?: TrustedTypesPolicy;
	guards?: Partial<DOMGuards>;
}
export type DOMSink = (target: Node, aspectName: string, value: any, ...args: any[]) => void;
export type DOMSinkGuards = { [x: string]: (tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink) => DOMSink; };
export interface DefaultCachedPath extends CachedPathCommon {
	type: 'default';
}
export class ElementStyles {
	constructor(styles: readonly ComposableStyles[]);
	readonly styles: readonly ComposableStyles[];
	get strategy(): StyleStrategy;
	addStylesTo(target: StyleTarget): void;
	removeStylesFrom(target: StyleTarget): void;
	isAttachedTo(target: StyleTarget): boolean;
	withStrategy(Strategy: ConstructibleStyleStrategy): this;
	static setDefaultStrategy(Strategy: ConstructibleStyleStrategy): void;
	static normalize(styles: ComposableStyles | ComposableStyles[] | undefined): ElementStyles | undefined;
	static readonly supportsAdoptedStyleSheets: boolean;
}
export interface ElementView<TSource = any, TParent = any> extends View<TSource, TParent> {
	readonly sourceLifetime?: SourceLifetime;
	onUnbind(behavior: { unbind(controller: ViewController<TSource, TParent>): any; }): void;
	appendTo(node: Node): void;
}
export interface ElementViewTemplate<TSource = any, TParent = any> {
	create(hostBindingTarget: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
	render(source: TSource, host: Node, hostBindingTarget?: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
}
export interface EventCachedPath extends CachedPathCommon {
	type: 'event';
}
export class FASTElementDefinition<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> {
	private constructor();
	readonly type: TType;
	get isDefined(): boolean;
	readonly name: string;
	readonly attributes: readonly AttributeDefinition[];
	readonly propertyLookup: Record<string, AttributeDefinition>;
	readonly attributeLookup: Record<string, AttributeDefinition>;
	template?: ElementViewTemplate<InstanceType<TType>, any>;
	readonly styles?: ElementStyles;
	shadowOptions?: ShadowRootOptions;
	readonly elementOptions: ElementDefinitionOptions;
	readonly registry: CustomElementRegistry;
	schema?: Schema;
	define(registry?: CustomElementRegistry, extensions?: FASTElementExtension[]): this;
	static compose<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(type: TType, nameOrDef?: string | PartialFASTElementDefinition<TType>): Promise<FASTElementDefinition<TType>>;
	static registerBaseType(type: Function): void;
	static readonly getByType: (key: Function) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
	static readonly getForInstance: (object: any) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
}
export type FASTElementExtension = (definition: FASTElementDefinition, registry: CustomElementRegistry) => void;
export type FASTElementTemplateResolver<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> = (definition: FASTElementDefinition<TType>) => ElementViewTemplate<InstanceType<TType>> | Promise<ElementViewTemplate<InstanceType<TType>>>;
export interface HTMLTemplateCompilationResult<TSource = any, TParent = any> {
	createView(hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	readonly factories: Required<ViewBehaviorFactory>[];
}
export class HTMLView<TSource = any, TParent = any> extends DefaultExecutionContext<TParent> implements ElementView<TSource, TParent>, SyntheticView<TSource, TParent>, ExecutionContext<TParent> {
	constructor(fragment: DocumentFragment, factories: readonly Required<ViewBehaviorFactory>[], targets: ViewBehaviorTargets, _scope?: ShadowRoot | undefined);
	readonly targets: ViewBehaviorTargets;
	readonly _scope?: ShadowRoot;
	source: TSource | null;
	isBound: boolean;
	readonly sourceLifetime: SourceLifetime;
	_skipAttrUpdates: boolean;
	isPrerendered: Promise<boolean>;
	isHydrated: Promise<boolean>;
	context: ExecutionContext<TParent>;
	firstChild: Node;
	lastChild: Node;
	appendTo(node: Node): void;
	insertBefore(node: Node): void;
	remove(): void;
	dispose(): void;
	onUnbind(behavior: { unbind(controller: ViewController<TSource, TParent>): void; }): void;
	bind(source: TSource, context?: ExecutionContext<TParent>): void;
	unbind(): void;
	static disposeContiguousBatch(views: SyntheticView[]): void;
}
export interface JSONSchema extends JSONSchemaCommon {
	$schema: string;
	$id: string;
	$defs?: Record<string, JSONSchemaDefinition>;
}
export interface JSONSchemaCommon {
	type?: string;
	properties?: any;
	items?: any;
	anyOf?: any[];
	$ref?: string;
	$observe?: boolean;
}
export interface JSONSchemaDefinition extends JSONSchemaCommon {
	$fast_context: string;
	$fast_parent_contexts: string[];
}
export interface PartialFASTElementDefinition<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> {
	readonly name: string;
	readonly template?: ElementViewTemplate<InstanceType<TType>, any> | FASTElementTemplateResolver<TType>;
	readonly styles?: ComposableStyles | ComposableStyles[];
	readonly attributes?: (string | AttributeConfiguration)[];
	readonly shadowOptions?: Partial<ShadowRootOptions> | null;
	readonly elementOptions?: ElementDefinitionOptions;
	readonly registry?: CustomElementRegistry;
	readonly schema?: Schema;
}
export interface RegisterPathConfig {
	rootPropertyName: string;
	pathConfig: CachedPath;
	childrenMap: ChildrenMap | null;
}
export interface RepeatCachedPath extends CachedPathCommon {
	type: 'repeat';
}
export interface ResolvedStringsAndValues {
	strings: string[];
	values: any[];
}
export class Schema {
	constructor(name: string);
	addPath(config: RegisterPathConfig): void;
	getSchema(rootPropertyName: string): JSONSchema | null;
	getRootProperties(): IterableIterator<string>;
}
export interface ShadowRootOptions extends ShadowRootInit {
	registry?: CustomElementRegistry;
}
export interface StyleStrategy {
	addStylesTo(target: StyleTarget): void;
	removeStylesFrom(target: StyleTarget): void;
}
export interface StyleTarget extends Pick<Node, 'getRootNode'> {
	adoptedStyleSheets?: CSSStyleSheet[];
	append(styles: HTMLStyleElement): void;
	removeChild(styles: HTMLStyleElement): void;
	querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>;
}
export interface SyntheticViewTemplate<TSource = any, TParent = any> {
	create(): SyntheticView<TSource, TParent>;
	inline(): CaptureType<TSource, TParent>;
}
export class TemplateParser {
	constructor();
	parse(innerHTML: string, schema: Schema): ResolvedStringsAndValues;
	createTemplate(strings: Array<string>, values: Array<any>): ViewTemplate<any, any>;
}
export type TemplateValue<TSource, TParent = any> = HTMLDirective | Expression<TSource, any, TParent> | Binding<TSource, any, TParent> | CaptureType<TSource, TParent>;
export type TrustedTypesPolicy = {
	createHTML(html: string): string;
}
export interface ValueConverter {
	toView(value: any): any;
	fromView(value: any): any;
}
export interface ViewBehavior<TSource = any, TParent = any> {
	bind(controller: ViewController<TSource, TParent>): void;
}
export interface ViewBehaviorFactory {
	id?: string;
	targetNodeId?: string;
	targetTagName?: string | null;
	policy?: DOMPolicy;
	createBehavior(): ViewBehavior;
}
export class ViewTemplate<TSource = any, TParent = any> implements ElementViewTemplate<TSource, TParent>, SyntheticViewTemplate<TSource, TParent> {
	constructor(html: string | HTMLTemplateElement, factories?: Record<string, ViewBehaviorFactory>, policy?: DOMPolicy | undefined);
	readonly html: string | HTMLTemplateElement;
	readonly factories: Record<string, ViewBehaviorFactory>;
	compile(): HTMLTemplateCompilationResult<TSource, TParent>;
	inline(): CaptureType<TSource, TParent>;
	withPolicy(policy: DOMPolicy): this;
	render(source: TSource, host: Node, hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	create(hostBindingTarget?: Element, scope?: ShadowRoot): HTMLView<TSource, TParent>;
	static create<TSource = any, TParent = any>(strings: string[], values: TemplateValue<TSource, TParent>[], policy?: DOMPolicy): ViewTemplate<TSource, TParent>;
}
export function declarativeTemplate<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(): FASTElementTemplateResolver<TType>;
export const schemaRegistry: CachedPathMap;
```

## `./definition-schema.js`

```ts
export interface AriaHint {
	role?: string;
	required?: boolean;
	labelledBy?: string;
	describedBy?: string;
	controls?: string;
	live?: 'off' | 'polite' | 'assertive';
	atomic?: boolean;
	expanded?: boolean;
	pressed?: 'true' | 'false' | 'mixed';
}
export interface CSSPropertySchema {
	name: string;
	default?: string;
	syntax?: string;
}
export interface ComponentSchema {
	name: string;
	version?: string;
	description?: string;
	properties: PropertySchema[];
	events: EventSchema[];
	slots: SlotSchema[];
	cssProperties: CSSPropertySchema[];
}
export interface EventSchema {
	name: string;
	detail?: JSONSchema;
}
export type JSONSchema = { [x: string]: unknown; };
export interface PropertySchema {
	name: string;
	type: PropertyType;
	attribute?: string;
	default?: unknown;
	values?: string[];
	required?: boolean;
	deprecated?: string | boolean;
	aria?: AriaHint;
}
export type PropertyType = 'string' | 'number' | 'boolean' | 'object' | 'function' | 'unknown' | 'array';
export interface SchemaDiff {
	added: { properties: PropertySchema[]; events: EventSchema[]; slots: SlotSchema[]; };
	removed: { properties: PropertySchema[]; events: EventSchema[]; slots: SlotSchema[]; };
	changed: { properties: Array<{ before: PropertySchema; after: PropertySchema; }>; events: Array<{ before: EventSchema; after: EventSchema; }>; };
	breaking: boolean;
}
export interface SlotSchema {
	name: string;
	description?: string;
}
export function diffSchemas(a: ComponentSchema, b: ComponentSchema): SchemaDiff;
export function disableDefinitionSchema(): void;
export function enableDefinitionSchema(): () => void;
export function getAllSchemas(registry?: CustomElementRegistry): Map<string, ComponentSchema>;
export function getComponentSchema(cls: Function): ComponentSchema;
export function getSchema(name: string, registry?: CustomElementRegistry): ComponentSchema | undefined;
export function getSchemaOrThrow(name: string, registry?: CustomElementRegistry): ComponentSchema;
```

## `./di.js`

```ts
export type AsyncRegistrationLocator = (key: Key) => Promise<Registration | null>;
export interface Container extends ServiceLocator {
	register(...params: any[]): Container;
	registerResolver<K extends Key, T = K>(key: K, resolver: Resolver<T>): Resolver<T>;
	registerTransformer<K extends Key, T = K>(key: K, transformer: Transformer<T>): boolean;
	getResolver<K extends Key, T = K>(key: K | Key, autoRegister?: boolean): Resolver<T> | null;
	registerFactory<T extends Constructable>(key: T, factory: Factory<T>): void;
	getFactory<T extends Constructable>(key: T): Factory<T>;
	createChild(config?: Partial<Omit<ContainerConfiguration, 'parentLocator'>>): Container;
}
export const Container: ContextDecorator<Container>;
export interface ContainerConfiguration {
	parentLocator: ParentLocator;
	asyncRegistrationLocator: AsyncRegistrationLocator;
	responsibleForOwnerRequests: boolean;
	defaultResolver(key: Key, handler: Container): Resolver;
}
export const ContainerConfiguration: {
	readonly default: Readonly<ContainerConfiguration>;
}
export class ContainerImpl implements DOMContainer {
	constructor(owner: any, config: ContainerConfiguration);
	protected owner: any;
	protected config: ContainerConfiguration;
	get parent(): ContainerImpl | null;
	get depth(): number;
	get responsibleForOwnerRequests(): boolean;
	handleContextRequests(enable: boolean): void;
	register(...params: any[]): Container;
	registerResolver<K extends Key, T = K>(key: K, resolver: Resolver<T>): Resolver<T>;
	registerTransformer<K extends Key, T = K>(key: K, transformer: Transformer<T>): boolean;
	getResolver<K extends Key, T = K>(key: K | Key, autoRegister?: boolean): Resolver<T> | null;
	has<K extends Key>(key: K, searchAncestors?: boolean): boolean;
	getAsync<K extends Key>(key: K): Promise<Resolved<K>>;
	get<K extends Key>(key: K): Resolved<K>;
	getAll<K extends Key>(key: K, searchAncestors?: boolean): readonly Resolved<K>[];
	getFactory<K extends Constructable>(Type: K): Factory<K>;
	registerFactory<K extends Constructable>(key: K, factory: Factory<K>): void;
	createChild(config?: Partial<Omit<ContainerConfiguration, 'parentLocator'>>): Container;
}
export const DI: {
	readonly installAsContextRequestStrategy: (fallback?: () => DOMContainer) => void;
	readonly createContainer: (config?: Partial<ContainerConfiguration>) => Container;
	readonly findResponsibleContainer: (target: EventTarget, fallback?: () => DOMContainer) => DOMContainer;
	readonly findParentContainer: (target: EventTarget, fallback?: () => DOMContainer) => DOMContainer;
	readonly getOrCreateDOMContainer: (target?: EventTarget, config?: Partial<Omit<ContainerConfiguration, 'parentLocator'>>) => DOMContainer;
	readonly getDependencies: (Type: Constructable | Injectable) => Key[];
	readonly defineProperty: (target: {}, propertyName: string, key: Key, respectConnection?: boolean) => void;
	readonly createContext: <K extends Key>(nameConfigOrCallback?: string | ((builder: ResolverBuilder<K>) => Resolver<K>) | InterfaceConfiguration, configuror?: (builder: ResolverBuilder<K>) => Resolver<K>) => ContextDecorator<K>;
	readonly inject: (...dependencies: Key[]) => (target: any, key?: string | number, descriptor?: PropertyDescriptor | number) => void;
	readonly transient: <T extends Constructable>(target: T & Partial<RegisterSelf<T>>) => T & RegisterSelf<T>;
	readonly singleton: <T extends Constructable>(target: T & Partial<RegisterSelf<T>>, options?: SingletonOptions) => T & RegisterSelf<T>;
}
export interface DOMContainer extends Container {
	handleContextRequests(enable: boolean): void;
}
export const DOMContainer: ContextDecorator<DOMContainer>;
export const DefaultResolver: {
	readonly none: (key: Key) => Resolver;
	readonly singleton: (key: Key) => Resolver;
	readonly transient: (key: Key) => Resolver;
}
export interface Factory<T extends Constructable = any> {
	readonly Type: T;
	registerTransformer(transformer: Transformer<T>): void;
	construct(container: Container, dynamicDependencies?: Key[]): Resolved<T>;
	constructAsync(container: Container, dynamicDependencies?: Key[]): Promise<Resolved<T>>;
}
export class FactoryImpl<T extends Constructable = any> implements Factory<T> {
	constructor(Type: T, dependencies: Key[]);
	Type: T;
	constructAsync(container: Container, dynamicDependencies?: Key[]): Promise<Resolved<T>>;
	construct(container: Container, dynamicDependencies?: Key[]): Resolved<T>;
	registerTransformer(transformer: (instance: any) => any): void;
}
export type Injectable<T = {}> = Constructable<T> & { inject?: Key[]; };
export interface InterfaceConfiguration {
	friendlyName?: string;
	respectConnection?: boolean;
}
export type Key = object | PropertyKey | ContextDecorator | Constructable | Resolver<any>;
export type ParentLocator = (owner: any) => Container | null;
export type RegisterSelf<T extends Constructable> = {
	register(container: Container): Resolver<InstanceType<T>>;
	registerInRequestor: boolean;
}
export interface Registration<K = any> {
	register(container: Container): Resolver<K>;
}
export const Registration: {
	readonly instance: <T>(key: Key, value: T) => Registration<T>;
	readonly singleton: <T extends Constructable>(key: Key, value: T) => Registration<InstanceType<T>>;
	readonly transient: <T extends Constructable>(key: Key, value: T) => Registration<InstanceType<T>>;
	readonly callback: <T>(key: Key, callback: ResolveCallback<T>) => Registration<Resolved<T>>;
	readonly cachedCallback: <T>(key: Key, callback: ResolveCallback<T>) => Registration<Resolved<T>>;
	readonly aliasTo: <T>(originalKey: T, aliasKey: Key) => Registration<Resolved<T>>;
}
export interface Registry {
	register(container: Container, ...params: unknown[]): void | Resolver;
}
export type ResolveCallback<T = any> = (handler: Container, requestor: Container, resolver: Resolver<T>) => T;
export type Resolved<K> = K extends ContextDecorator<infer T> ? T : K extends Constructable ? InstanceType<K> : K extends ResolverLike<any, infer T1> ? T1 extends Constructable ? InstanceType<T1> : T1 : K;
export interface Resolver<K = any> extends ResolverLike<Container, K> {}
export class ResolverBuilder<K> {
	constructor(container: Container, key: Key);
	instance(value: K): Resolver<K>;
	singleton(value: Constructable): Resolver<K>;
	transient(value: Constructable): Resolver<K>;
	callback(value: ResolveCallback<K>): Resolver<K>;
	cachedCallback(value: ResolveCallback<K>): Resolver<K>;
	aliasTo(destinationKey: Key): Resolver<K>;
}
export class ResolverImpl implements Resolver<any>, Registration<any> {
	constructor(key: Key, strategy: ResolverStrategy, state: any);
	key: Key;
	strategy: ResolverStrategy;
	state: any;
	get $isResolver(): true;
	register(container: Container): Resolver;
	resolveAsync(handler: Container, requestor: Container): Promise<any>;
	resolve(handler: Container, requestor: Container): any;
	getFactory(container: Container): Factory | null;
}
export const enum ResolverStrategy {
	instance = 0,
	singleton = 1,
	transient = 2,
	callback = 3,
	array = 4,
	alias = 5,
}
export interface ServiceLocator {
	has<K extends Key>(key: K | Key, searchAncestors: boolean): boolean;
	get<K extends Key>(key: K): Resolved<K>;
	get<K extends Key>(key: Key): Resolved<K>;
	get<K extends Key>(key: K | Key): Resolved<K>;
	getAsync<K extends Key>(key: K): Promise<Resolved<K>>;
	getAsync<K extends Key>(key: Key): Promise<Resolved<K>>;
	getAsync<K extends Key>(key: K | Key): Promise<Resolved<K>>;
	getAll<K extends Key>(key: K, searchAncestors?: boolean): readonly Resolved<K>[];
	getAll<K extends Key>(key: Key, searchAncestors?: boolean): readonly Resolved<K>[];
	getAll<K extends Key>(key: K | Key, searchAncestors?: boolean): readonly Resolved<K>[];
}
export const ServiceLocator: ContextDecorator<ServiceLocator>;
export type Transformer<K> = (instance: Resolved<K>) => Resolved<K>;
export const all: (key: any, searchAncestors?: boolean) => ReturnType<typeof DI.inject>;
export function ignore(target: Injectable, property?: string | number, descriptor?: PropertyDescriptor | number): void;
export const inject: (...dependencies: Key[]) => (target: any, key?: string | number, descriptor?: PropertyDescriptor | number) => void;
export const lazy: (key: any) => any;
export const newInstanceForScope: (key: any) => any;
export const newInstanceOf: (key: any) => any;
export const optional: (key: any) => any;
export function singleton<T extends Constructable>(): typeof singletonDecorator;
export function singleton<T extends Constructable>(options?: SingletonOptions): typeof singletonDecorator;
export function singleton<T extends Constructable>(target: T & Partial<RegisterSelf<T>>): T & RegisterSelf<T>;
export function transient<T extends Constructable>(): typeof transientDecorator;
export function transient<T extends Constructable>(target: T & Partial<RegisterSelf<T>>): T & RegisterSelf<T>;
export function validateKey(key: any): void;
```

## `./dom-policy.js`

```ts
export type DOMAspectGuards = {
	[DOMAspect.attribute]?: DOMSinkGuards;
	[DOMAspect.booleanAttribute]?: DOMSinkGuards;
	[DOMAspect.property]?: DOMSinkGuards;
	[DOMAspect.content]?: DOMSinkGuards;
	[DOMAspect.tokenList]?: DOMSinkGuards;
	[DOMAspect.event]?: DOMSinkGuards;
}
export type DOMElementGuards = { [x: string]: DOMAspectGuards; };
export type DOMGuards = {
	elements: DOMElementGuards;
	aspects: DOMAspectGuards;
}
export interface DOMPolicy {
	createHTML(value: string): string;
	protect(tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink): DOMSink;
}
export const DOMPolicy: {
	readonly create: (options?: DOMPolicyOptions) => Readonly<DOMPolicy>;
}
export type DOMPolicyOptions = {
	trustedType?: TrustedTypesPolicy;
	guards?: Partial<DOMGuards>;
}
export type DOMSinkGuards = { [x: string]: (tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink) => DOMSink; };
```

## `./dom.js`

```ts
export const DOM: {
	readonly policy: DOMPolicyDefinition;
	readonly setPolicy: (value: DOMPolicyDefinition) => void;
	readonly setAttribute: (element: HTMLElement, attributeName: string, value: any) => void;
	readonly setBooleanAttribute: (element: HTMLElement, attributeName: string, value: boolean) => void;
}
export const DOMAspect: {
	readonly none: 0;
	readonly attribute: 1;
	readonly booleanAttribute: 2;
	readonly property: 3;
	readonly content: 4;
	readonly tokenList: 5;
	readonly event: 6;
}
export type DOMAspect = 1 | 2 | 3 | 4 | 5 | 6;
export interface DOMPolicy extends DOMPolicyDefinition {}
export type DOMSink = (target: Node, aspectName: string, value: any, ...args: any[]) => void;
```

## `./fast-element.js`

```ts
export interface FASTElement extends HTMLElement {
	readonly $fastController: ElementController<HTMLElement>;
	$emit(type: string, detail?: any, options?: Omit<CustomEventInit, 'detail'>): boolean | void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
}
export const FASTElement: FASTElementConstructor;
export interface FASTElementConstructor {
	new (): FASTElement;
	define<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(this: TType, nameOrDef: string | PartialFASTElementDefinition<TType>, extensions?: FASTElementExtension[]): Promise<TType>;
	define<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(type: TType, nameOrDef?: string | PartialFASTElementDefinition<TType>, extensions?: FASTElementExtension[]): Promise<TType>;
	from<TBase extends typeof HTMLElement>(BaseType: TBase): { new (): InstanceType<TBase> & FASTElement; };
}
export function customElement(nameOrDef: string | PartialFASTElementDefinition): (type: Constructable<HTMLElement>) => void;
```

## `./html.js`

```ts
export const html: HTMLTemplateTag;
```

## `./hydration.js`

```ts
export interface CaptureType<TSource = any, TParent = any> {}
export interface ContentTemplate {
	create(): ContentView;
}
export interface ContentView {
	readonly context: ExecutionContext<any>;
	bind(source: any, context?: ExecutionContext): void;
	unbind(): void;
	insertBefore(node: Node): void;
	remove(): void;
}
export /* type-only */ const DOMAspect: {
	readonly none: 0;
	readonly attribute: 1;
	readonly booleanAttribute: 2;
	readonly property: 3;
	readonly content: 4;
	readonly tokenList: 5;
	readonly event: 6;
}
export /* type-only */ type DOMAspect = 1 | 2 | 3 | 4 | 5 | 6;
export type DOMAspectGuards = {
	[DOMAspect.attribute]?: DOMSinkGuards;
	[DOMAspect.booleanAttribute]?: DOMSinkGuards;
	[DOMAspect.property]?: DOMSinkGuards;
	[DOMAspect.content]?: DOMSinkGuards;
	[DOMAspect.tokenList]?: DOMSinkGuards;
	[DOMAspect.event]?: DOMSinkGuards;
}
export type DOMElementGuards = { [x: string]: DOMAspectGuards; };
export type DOMGuards = {
	elements: DOMElementGuards;
	aspects: DOMAspectGuards;
}
export interface DOMPolicy {
	createHTML(value: string): string;
	protect(tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink): DOMSink;
}
export const DOMPolicy: {
	readonly create: (options?: DOMPolicyOptions) => Readonly<DOMPolicy>;
}
export type DOMPolicyOptions = {
	trustedType?: TrustedTypesPolicy;
	guards?: Partial<DOMGuards>;
}
export type DOMSink = (target: Node, aspectName: string, value: any, ...args: any[]) => void;
export type DOMSinkGuards = { [x: string]: (tagName: string | null, aspect: DOMAspect, aspectName: string, sink: DOMSink) => DOMSink; };
export /* type-only */ class DefaultExecutionContext<TParent> implements ExecutionContext<TParent> {
	constructor();
	index: number;
	length: number;
	readonly parent: TParent;
	readonly parentContext: ExecutionContext<TParent>;
	get event(): Event;
	get isEven(): boolean;
	get isOdd(): boolean;
	get isFirst(): boolean;
	get isInMiddle(): boolean;
	get isLast(): boolean;
	eventDetail<TDetail>(): TDetail;
	eventTarget<TTarget extends EventTarget>(): TTarget;
}
export interface Disposable {
	dispose(): void;
}
export interface ElementView<TSource = any, TParent = any> extends View<TSource, TParent> {
	readonly sourceLifetime?: SourceLifetime;
	onUnbind(behavior: { unbind(controller: ViewController<TSource, TParent>): any; }): void;
	appendTo(node: Node): void;
}
export interface ElementViewTemplate<TSource = any, TParent = any> {
	create(hostBindingTarget: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
	render(source: TSource, host: Node, hostBindingTarget?: Element, scope?: ShadowRoot): ElementView<TSource, TParent>;
}
export /* type-only */ interface ExecutionContext<TParent = any> {
	index: number;
	length: number;
	parent: TParent;
	parentContext: ExecutionContext<TParent>;
	readonly event: Event;
	readonly isEven: boolean;
	readonly isOdd: boolean;
	readonly isFirst: boolean;
	readonly isInMiddle: boolean;
	readonly isLast: boolean;
	eventDetail<TDetail>(): TDetail;
	eventTarget<TTarget extends EventTarget>(): TTarget;
}
export /* type-only */ const ExecutionContext: {
	readonly default: ExecutionContext<any>;
	readonly getEvent: () => Event | null;
	readonly setEvent: (event: Event | null) => void;
}
export interface ExpressionController<TSource = any, TParent = any> {
	readonly source: TSource;
	readonly sourceLifetime?: SourceLifetime;
	readonly context: ExecutionContext<TParent>;
	readonly isBound: boolean;
	onUnbind(behavior: { unbind(controller: ExpressionController<TSource, TParent>): any; }): void;
}
export interface HydratableContentTemplate extends ContentTemplate {
	hydrate(first: Node, last: Node): ContentView;
}
export interface HydratableElementViewTemplate<TSource = any, TParent = any> extends ElementViewTemplate<TSource, TParent> {
	hydrate(firstChild: Node, lastChild: Node, hostBindingTarget?: Element): ElementView<TSource, TParent>;
}
export interface HydratableSyntheticViewTemplate<TSource = any, TParent = any> extends SyntheticViewTemplate<any, any> {
	hydrate(firstChild: Node, lastChild: Node): SyntheticView<TSource, TParent>;
}
export interface HydratableView<TSource = any, TParent = any> extends ElementView<TSource, TParent>, SyntheticView<TSource, TParent>, DefaultExecutionContext<TParent> {
	[Hydratable]: symbol;
	readonly bindingViewBoundaries: Record<string, ViewNodes>;
	readonly hydrationStage: 'unhydrated' | 'hydrating' | 'hydrated';
}
export type HydratableViewController<TSource = any, TParent = any> = HydratableView<TSource, TParent> & ViewController<TSource, TParent>;
export class HydrationBindingError extends Error {
	constructor(message: string | undefined, factory: ViewBehaviorFactory, fragment: DocumentFragment, templateString: string, expected?: HydrationMismatchExpectation | undefined, received?: HydrationMismatchActual | undefined);
	readonly factory: ViewBehaviorFactory;
	readonly fragment: DocumentFragment;
	readonly templateString: string;
	readonly expected?: HydrationMismatchExpectation;
	readonly received?: HydrationMismatchActual;
}
export interface HydrationController {
	whenHydrated(tagName?: string): Promise<void>;
}
export interface HydrationDebugger {
	readonly diagnostic: HydrationDiagnostic;
}
export interface HydrationDiagnostic {
	formatBindingMismatch(factory: ViewBehaviorFactory, firstChild: Node, lastChild: Node, hostName: string | undefined): HydrationDiagnosticResult;
	formatStructuralError(node: Node, hostName: string | undefined, expectedDescription: string): HydrationDiagnosticResult;
}
export interface HydrationDiagnosticResult {
	message: string;
	expected?: string | HydrationMismatchExpectation;
	received?: HydrationMismatchActual;
}
export interface HydrationMarkers {
	readonly [hydrationMarkersBrand]: true;
}
export interface HydrationMismatchActual {
	html: string;
}
export interface HydrationMismatchExpectation {
	tagName: string | null;
	aspect: string;
}
export interface HydrationOptions {
	markers?: HydrationMarkers;
	stopHydration?: StopHydration;
	debugger?: HydrationDebugger;
}
export const HydrationStage: {
	readonly unhydrated: 'unhydrated';
	readonly hydrating: 'hydrating';
	readonly hydrated: 'hydrated';
}
export class HydrationTracker implements HydrationController {
	constructor(options: HydrationOptions);
	whenHydrated(tagName?: string): Promise<void>;
	get shouldHydrate(): boolean;
	add(element: HTMLElement): void;
	remove(element: HTMLElement): void;
	mergeOptions(incoming: HydrationOptions): void;
}
export /* type-only */ const SourceLifetime: {
	readonly unknown: undefined;
	readonly coupled: 1;
}
export /* type-only */ type SourceLifetime = 1 | undefined;
export const StopHydration: {
	readonly hydrationComplete: 'hydration-complete';
	readonly never: 'never';
}
export type StopHydration = 'hydration-complete' | 'never';
export interface SyntheticView<TSource = any, TParent = any> extends View<TSource, TParent> {
	readonly firstChild: Node;
	readonly lastChild: Node;
	insertBefore(node: Node): void;
	remove(): void;
}
export interface SyntheticViewTemplate<TSource = any, TParent = any> {
	create(): SyntheticView<TSource, TParent>;
	inline(): CaptureType<TSource, TParent>;
}
export type TrustedTypesPolicy = {
	createHTML(html: string): string;
}
export interface View<TSource = any, TParent = any> extends Disposable {
	readonly context: ExecutionContext<TParent>;
	readonly source: TSource | null;
	readonly isBound: boolean;
	bind(source: TSource, context?: ExecutionContext<TParent>): void;
	unbind(): void;
}
export interface ViewBehavior<TSource = any, TParent = any> {
	bind(controller: ViewController<TSource, TParent>): void;
}
export interface ViewBehaviorBoundaries {
	[factoryId: string]: ViewBoundaries;
}
export interface ViewBehaviorFactory {
	id?: string;
	targetNodeId?: string;
	targetTagName?: string | null;
	policy?: DOMPolicy;
	createBehavior(): ViewBehavior;
}
export type ViewBehaviorTargets = {
	[id: string]: Node;
}
export interface ViewBoundaries {
	first: Node;
	last: Node;
}
export interface ViewController<TSource = any, TParent = any> extends ExpressionController<TSource, TParent> {
	readonly targets: ViewBehaviorTargets;
	readonly _skipAttrUpdates?: boolean;
	readonly _scope?: ShadowRoot;
	readonly isPrerendered?: Promise<boolean>;
	readonly isHydrated?: Promise<boolean>;
}
export interface ViewNodes {
	first: Node;
	last: Node;
}
export const deferHydrationAttribute: 'defer-hydration';
export function enableHydration(options?: HydrationOptions): HydrationController;
export function hydrationDebugger(): HydrationDebugger;
export function isHydratable(view: ViewController): view is HydratableViewController;
export function isHydratable<TSource = any, TParent = any>(template: SyntheticViewTemplate<TSource, TParent>): template is HydratableSyntheticViewTemplate<TSource, TParent>;
export function isHydratable<TSource = any, TParent = any>(template: ElementViewTemplate<TSource, TParent>): template is HydratableElementViewTemplate<TSource, TParent>;
export function isHydratable(template: ContentTemplate): template is HydratableContentTemplate;
export const markers_v2: HydrationMarkers;
```

## `./notifier.js`

```ts
export interface Notifier {
	readonly subject: any;
	notify(args: any): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: any): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: any): void;
}
export class PropertyChangeNotifier implements Notifier {
	constructor(subject: any);
	readonly subject: any;
	notify(propertyName: string): void;
	subscribe(subscriber: Subscriber, propertyToWatch?: string): void;
	unsubscribe(subscriber: Subscriber, propertyToUnwatch?: string): void;
}
export interface Subscriber {
	handleChange(subject: any, args: any): void;
}
export class SubscriberSet implements Notifier {
	constructor(subject: any, initialSubscriber?: Subscriber | undefined);
	readonly subject: any;
	has(subscriber: Subscriber): boolean;
	subscribe(subscriber: Subscriber): void;
	unsubscribe(subscriber: Subscriber): void;
	notify(args: any): void;
}
```

## `./observable.js`

```ts
export interface Accessor {
	name: string;
	getValue(source: any): any;
	setValue(source: any, value: any): void;
}
export interface ExecutionContext<TParent = any> {
	index: number;
	length: number;
	parent: TParent;
	parentContext: ExecutionContext<TParent>;
	readonly event: Event;
	readonly isEven: boolean;
	readonly isOdd: boolean;
	readonly isFirst: boolean;
	readonly isInMiddle: boolean;
	readonly isLast: boolean;
	eventDetail<TDetail>(): TDetail;
	eventTarget<TTarget extends EventTarget>(): TTarget;
}
export const ExecutionContext: {
	readonly default: ExecutionContext<any>;
	readonly getEvent: () => Event | null;
	readonly setEvent: (event: Event | null) => void;
}
export type Expression<TSource = any, TReturn = any, TParent = any> = (source: TSource, context: ExecutionContext<TParent>) => TReturn;
export interface ExpressionController<TSource = any, TParent = any> {
	readonly source: TSource;
	readonly sourceLifetime?: SourceLifetime;
	readonly context: ExecutionContext<TParent>;
	readonly isBound: boolean;
	onUnbind(behavior: { unbind(controller: ExpressionController<TSource, TParent>): any; }): void;
}
export interface ExpressionNotifier<TSource = any, TReturn = any, TParent = any> extends Notifier, ExpressionObserver<TSource, TReturn, TParent>, Disposable {
	observe(source: TSource, context?: ExecutionContext): TReturn;
	records(): IterableIterator<ObservationRecord>;
	setMode(isAsync: boolean): void;
}
export interface ExpressionObserver<TSource = any, TReturn = any, TParent = any> {
	bind(controller: ExpressionController<TSource, TParent>): TReturn;
}
export const Observable: {
	readonly setArrayObserverFactory: (factory: (collection: any[]) => Notifier) => void;
	readonly getNotifier: <T extends Notifier = Notifier>(source: any) => T;
	readonly track: (source: unknown, propertyName: string) => void;
	readonly trackVolatile: () => void;
	readonly notify: (source: unknown, args: any) => void;
	readonly defineProperty: (target: {}, nameOrAccessor: string | Accessor) => void;
	readonly getAccessors: (target: {}) => Accessor[];
	readonly binding: <TSource = any, TReturn = any>(expression: Expression<TSource, TReturn>, initialSubscriber?: Subscriber, isVolatileBinding?: boolean) => ExpressionNotifier<TSource, TReturn>;
	readonly isVolatileBinding: <TSource = any, TReturn = any>(expression: Expression<TSource, TReturn>) => boolean;
}
export interface ObservationRecord {
	propertySource: any;
	propertyName: string;
}
export const SourceLifetime: {
	readonly unknown: undefined;
	readonly coupled: 1;
}
export type SourceLifetime = 1 | undefined;
export function observable(target: {}, nameOrAccessor: string | Accessor): void;
```

## `./observer-map.js`

```ts
export interface AccessCachedPath extends CachedPathCommon {
	type: 'access';
}
export type CachedPath = DefaultCachedPath | RepeatCachedPath | AccessCachedPath | EventCachedPath;
export interface CachedPathCommon {
	parentContext: string | null;
	currentContext: string | null;
	path: string;
}
export type CachedPathMap = Map<string, Map<string, JSONSchema>>;
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export interface DefaultCachedPath extends CachedPathCommon {
	type: 'default';
}
export interface EventCachedPath extends CachedPathCommon {
	type: 'event';
}
export interface JSONSchema extends JSONSchemaCommon {
	$schema: string;
	$id: string;
	$defs?: Record<string, JSONSchemaDefinition>;
}
export interface JSONSchemaCommon {
	type?: string;
	properties?: any;
	items?: any;
	anyOf?: any[];
	$ref?: string;
	$observe?: boolean;
}
export interface JSONSchemaDefinition extends JSONSchemaCommon {
	$fast_context: string;
	$fast_parent_contexts: string[];
}
export class ObserverMap {
	constructor(classPrototype: any, schema: Schema, config?: ObserverMapConfig | undefined);
	defineProperties(): void;
}
export interface ObserverMapConfig {
	schema?: Schema;
	properties?: { [rootProperty: string]: ObserverMapPathEntry; };
}
export type ObserverMapPathEntry = boolean | ObserverMapPathNode;
export interface ObserverMapPathNode {
	$observe?: boolean;
	[propertyName: string]: ObserverMapPathEntry | undefined;
}
export interface RegisterPathConfig {
	rootPropertyName: string;
	pathConfig: CachedPath;
	childrenMap: ChildrenMap | null;
}
export interface RepeatCachedPath extends CachedPathCommon {
	type: 'repeat';
}
export class Schema {
	constructor(name: string);
	addPath(config: RegisterPathConfig): void;
	getSchema(rootPropertyName: string): JSONSchema | null;
	getRootProperties(): IterableIterator<string>;
}
export function observerMap(config?: ObserverMapConfig): FASTElementExtension;
export const schemaRegistry: CachedPathMap;
```

## `./package.json`

File: `./package.json`

## `./ref.js`

```ts
export class RefDirective extends StatelessAttachedAttributeDirective<string> {
	constructor(options: string);
	targetNodeId: string;
	bind(controller: ViewController): void;
}
export const ref: <TSource = any, TParent = any>(propertyName: keyof TSource & string) => CaptureType<TSource, TParent>;
```

## `./registry.js`

```ts
export class FASTElementDefinition<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>> {
	private constructor();
	readonly type: TType;
	get isDefined(): boolean;
	readonly name: string;
	readonly attributes: readonly AttributeDefinition[];
	readonly propertyLookup: Record<string, AttributeDefinition>;
	readonly attributeLookup: Record<string, AttributeDefinition>;
	template?: ElementViewTemplate<InstanceType<TType>, any>;
	readonly styles?: ElementStyles;
	shadowOptions?: ShadowRootOptions;
	readonly elementOptions: ElementDefinitionOptions;
	readonly registry: CustomElementRegistry;
	schema?: Schema;
	define(registry?: CustomElementRegistry, extensions?: FASTElementExtension[]): this;
	static compose<TType extends Constructable<HTMLElement> = Constructable<HTMLElement>>(type: TType, nameOrDef?: string | PartialFASTElementDefinition<TType>): Promise<FASTElementDefinition<TType>>;
	static registerBaseType(type: Function): void;
	static readonly getByType: (key: Function) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
	static readonly getForInstance: (object: any) => FASTElementDefinition<Constructable<HTMLElement>> | undefined;
}
export interface FASTElementRegistry extends TypeRegistry<FASTElementDefinition<Constructable<HTMLElement>>> {
	whenRegistered(name: string, registry?: CustomElementRegistry): Promise<FASTElementDefinition>;
}
export interface TypeDefinition {
	type: Function;
}
export interface TypeRegistry<TDefinition extends TypeDefinition> {
	register(definition: TDefinition): boolean;
	getByType(key: Function): TDefinition | undefined;
	getForInstance(object: any): TDefinition | undefined;
}
export const fastElementRegistry: FASTElementRegistry;
```

## `./render.js`

```ts
export type AddViewBehaviorFactory = (factory: ViewBehaviorFactory) => string;
export /* type-only */ abstract class Binding<TSource = any, TReturn = any, TParent = any> {
	constructor(evaluate: Expression<TSource, TReturn, TParent>, policy?: DOMPolicy | undefined, isVolatile?: boolean);
	options?: any;
	evaluate: Expression<TSource, TReturn, TParent>;
	policy?: DOMPolicy;
	isVolatile: boolean;
	abstract createObserver(subscriber: Subscriber, directive: BindingDirective): ExpressionObserver<TSource, TReturn, TParent>;
}
export interface BindingDirective {
	readonly dataBinding: Binding<any, any, any>;
	readonly targetAspect?: string;
	readonly aspectType?: DOMAspect;
}
export interface CaptureType<TSource = any, TParent = any> {}
export interface ContentTemplate {
	create(): ContentView;
}
export type Expression<TSource = any, TReturn = any, TParent = any> = (source: TSource, context: ExecutionContext<TParent>) => TReturn;
export interface ExpressionObserver<TSource = any, TReturn = any, TParent = any> {
	bind(controller: ExpressionController<TSource, TParent>): TReturn;
}
export /* type-only */ interface HTMLDirective {
	createHTML(add: AddViewBehaviorFactory): string;
}
export /* type-only */ const HTMLDirective: {
	readonly getForInstance: (object: any) => HTMLDirectiveDefinition<Constructable<HTMLDirective>> | undefined;
	readonly getByType: (key: Function) => HTMLDirectiveDefinition<Constructable<HTMLDirective>> | undefined;
	readonly define: <TType extends Constructable<HTMLDirective>>(type: TType, options?: PartialHTMLDirectiveDefinition) => TType;
	readonly assignAspect: (directive: Aspected, value?: string) => void;
}
export class RenderBehavior<TSource = any> implements ViewBehavior<any, any>, Subscriber {
	constructor(directive: RenderDirective<any>);
	bind(controller: ViewController): void;
	unbind(controller: ViewController): void;
	handleChange(source: any, observer: ExpressionObserver): void;
}
export class RenderDirective<TSource = any> implements HTMLDirective, ViewBehaviorFactory, BindingDirective {
	constructor(dataBinding: Binding<TSource, any, any>, templateBinding: Binding<TSource, ContentTemplate, any>, templateBindingDependsOnData: boolean);
	readonly dataBinding: Binding<TSource, any, any>;
	readonly templateBinding: Binding<TSource, ContentTemplate, any>;
	readonly templateBindingDependsOnData: boolean;
	targetNodeId: string;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): RenderBehavior<TSource>;
}
export interface Subscriber {
	handleChange(subject: any, args: any): void;
}
export interface ViewBehavior<TSource = any, TParent = any> {
	bind(controller: ViewController<TSource, TParent>): void;
}
export interface ViewBehaviorFactory {
	id?: string;
	targetNodeId?: string;
	targetTagName?: string | null;
	policy?: DOMPolicy;
	createBehavior(): ViewBehavior;
}
export interface ViewController<TSource = any, TParent = any> extends ExpressionController<TSource, TParent> {
	readonly targets: ViewBehaviorTargets;
	readonly _skipAttrUpdates?: boolean;
	readonly _scope?: ShadowRoot;
	readonly isPrerendered?: Promise<boolean>;
	readonly isHydrated?: Promise<boolean>;
}
export function render<TSource = any, TItem = any, TParent = any>(value?: Expression<TSource, TItem> | Binding<TSource, TItem> | {}, template?: ContentTemplate | string | Expression<TSource, ContentTemplate | string | Node, TParent> | Binding<TSource, ContentTemplate | string | Node, TParent>): CaptureType<TSource, TParent>;
```

## `./repeat.js`

```ts
export class HydrationRepeatError extends Error {
	constructor(message: string | undefined, propertyBag: { index: number; hydrationStage: string; itemsLength?: number; viewsState: string[]; viewTemplateString?: string; rootNodeContent: string; });
	readonly propertyBag: { index: number; hydrationStage: string; itemsLength?: number; viewsState: string[]; viewTemplateString?: string; rootNodeContent: string; };
}
export class RepeatBehavior<TSource = any> implements ViewBehavior<any, any>, Subscriber {
	constructor(directive: RepeatDirective<any>);
	views: SyntheticView<any, any>[];
	bind(controller: ViewController): void;
	unbind(): void;
	handleChange(source: any, args: Splice[] | Sort[] | ExpressionObserver): void;
}
export class RepeatDirective<TSource = any> implements HTMLDirective, ViewBehaviorFactory, BindingDirective {
	constructor(dataBinding: Binding<TSource, any, any>, templateBinding: Binding<TSource, SyntheticViewTemplate<any, any>, any>, options: RepeatOptions);
	readonly dataBinding: Binding<TSource, any, any>;
	readonly templateBinding: Binding<TSource, SyntheticViewTemplate<any, any>, any>;
	readonly options: RepeatOptions;
	targetNodeId: string;
	createHTML(add: AddViewBehaviorFactory): string;
	createBehavior(): RepeatBehavior<TSource>;
}
export interface RepeatOptions {
	positioning?: boolean;
	recycle?: boolean;
}
export function repeat<TSource = any, TArray extends ReadonlyArray<any> = readonly any[], TParent = any>(items: Expression<TSource, TArray, TParent> | Binding<TSource, TArray, TParent> | ReadonlyArray<any>, template: Expression<TSource, ViewTemplate<any, TSource>> | Binding<TSource, ViewTemplate<any, TSource>> | ViewTemplate<any, TSource>, options?: RepeatOptions): CaptureType<TSource, TParent>;
```

## `./schema.js`

```ts
export interface AccessCachedPath extends CachedPathCommon {
	type: 'access';
}
export type CachedPath = DefaultCachedPath | RepeatCachedPath | AccessCachedPath | EventCachedPath;
export interface CachedPathCommon {
	parentContext: string | null;
	currentContext: string | null;
	path: string;
}
export type CachedPathMap = Map<string, Map<string, JSONSchema>>;
export interface ChildrenMap {
	customElementName: string;
	attributeName: string;
}
export interface DefaultCachedPath extends CachedPathCommon {
	type: 'default';
}
export interface EventCachedPath extends CachedPathCommon {
	type: 'event';
}
export interface JSONSchema extends JSONSchemaCommon {
	$schema: string;
	$id: string;
	$defs?: Record<string, JSONSchemaDefinition>;
}
export interface JSONSchemaCommon {
	type?: string;
	properties?: any;
	items?: any;
	anyOf?: any[];
	$ref?: string;
	$observe?: boolean;
}
export interface JSONSchemaDefinition extends JSONSchemaCommon {
	$fast_context: string;
	$fast_parent_contexts: string[];
}
export interface RegisterPathConfig {
	rootPropertyName: string;
	pathConfig: CachedPath;
	childrenMap: ChildrenMap | null;
}
export interface RepeatCachedPath extends CachedPathCommon {
	type: 'repeat';
}
export class Schema {
	constructor(name: string);
	addPath(config: RegisterPathConfig): void;
	getSchema(rootPropertyName: string): JSONSchema | null;
	getRootProperties(): IterableIterator<string>;
}
export const schemaRegistry: CachedPathMap;
```

## `./scoped.js`

```ts
export interface ScopedShadowRootInit extends ShadowRootInit {
	registry?: CustomElementRegistry;
	customElementRegistry?: CustomElementRegistry;
}
export function ensureScopedRegistrySupport(): Promise<void>;
export function supportsScopedRegistries(): boolean;
```

## `./signal.js`

```ts
export const Signal: {
	readonly subscribe: (signal: string, subscriber: Subscriber) => void;
	readonly unsubscribe: (signal: string, subscriber: Subscriber) => void;
	readonly send: (signal: string) => void;
}
export function signal<T = any>(expression: Expression<T>, options: string | Expression<T>, policy?: DOMPolicy): Binding<T>;
```

## `./slotted.js`

```ts
export class SlottedDirective extends NodeObservationDirective<SlottedDirectiveOptions<any>> {
	constructor(options: SlottedDirectiveOptions<any>);
	observe(target: EventSource): void;
	disconnect(target: EventSource): void;
	getNodes(target: HTMLSlotElement): Node[];
	handleEvent(event: Event): void;
}
export interface SlottedDirectiveOptions<T = any> extends NodeBehaviorOptions<T>, AssignedNodesOptions {}
export function slotted<TSource = any, TParent = any>(propertyOrOptions: (keyof TSource & string) | SlottedDirectiveOptions<keyof TSource & string>): CaptureType<TSource, TParent>;
```

## `./state.js`

```ts
export type ComputedBuilder = {
	on: { setup(callback: ComputedSetupCallback): void; };
}
export type ComputedInitializer<T> = (builder: ComputedBuilder) => () => T;
export type ComputedSetupCallback = () => (() => void) | void;
export type ComputedState<T> = ReadonlyState<T> & Disposable & { subscribe(subscriber: Subscriber): void; unsubscribe(subscriber: Subscriber): void; };
export type OwnedState<T> = ReadonlyOwnedState<T> & { set(owner: any, value: T): void; asReadonly(): ReadonlyOwnedState<T>; };
export type ReadonlyOwnedState<T> = {
	(owner: any): T;
}
export type ReadonlyState<T> = {
	(): T;
	readonly current: T;
}
export type State<T> = ReadonlyState<T> & { current: T; set(value: T): void; asReadonly(): ReadonlyState<T>; };
export type StateOptions = {
	deep?: boolean;
	name?: string;
}
export function computedState<T>(initialize: ComputedInitializer<T>, name?: string): ComputedState<T>;
export function ownedState<T>(value: T | (() => T), options?: string | StateOptions): OwnedState<T>;
export function reactive<T>(object: T, deep?: boolean): T;
export function state<T>(value: T, options?: string | StateOptions): State<T>;
export function watch(object: any, subscriber: Subscriber | ((subject: any, args: any) => void)): Disposable;
```

## `./two-way.js`

```ts
export type TwoWayBindingOptions = {
	changeEvent?: string;
	fromView?: (value: any) => any;
}
export interface TwoWaySettings {
	determineChangeEvent(bindingSource: BindingDirective, target: HTMLElement): string;
}
export const TwoWaySettings: {
	readonly configure: (settings: TwoWaySettings) => void;
}
export function twoWay<T = any>(expression: Expression<T>, optionsOrChangeEvent?: TwoWayBindingOptions | string, policy?: DOMPolicy, isBindingVolatile?: boolean): Binding<T>;
```

## `./updates.js`

```ts
export interface UpdateQueue {
	enqueue(callable: Callable): void;
	next(): Promise<void>;
	process(): void;
	setMode(isAsync: boolean): void;
}
export const Updates: UpdateQueue;
```

## `./utilities.js`

```ts
export class UnobservableMutationObserver extends MutationObserver {
	constructor(callback: MutationCallback);
	observe(target: Node, options?: MutationObserverInit | undefined): void;
	unobserve(target: Node): void;
}
export interface ViewBehaviorOrchestrator<TSource = any, TParent = any> extends ViewController<TSource, TParent>, HostBehavior<TSource> {
	addTarget(nodeId: string, target: Node): void;
	addBehavior(behavior: ViewBehavior): void;
	addBehaviorFactory(factory: ViewBehaviorFactory, target: Node): void;
}
export const ViewBehaviorOrchestrator: {
	readonly create: <TSource = any, TParent = any>(source: TSource) => ViewBehaviorOrchestrator<TSource, TParent>;
}
export function composedContains(reference: HTMLElement, test: HTMLElement): boolean;
export function composedParent<T extends HTMLElement>(element: T): HTMLElement | null;
```

## `./volatile.js`

```ts
export function volatile(target: {}, name: string | Accessor, descriptor: PropertyDescriptor): PropertyDescriptor;
```

## `./when.js`

```ts
export function when<TSource = any, TReturn = any, TParent = any>(condition: Expression<TSource, TReturn, TParent> | boolean, templateOrTemplateBinding: SyntheticViewTemplate<TSource, TParent> | Expression<TSource, SyntheticViewTemplate<TSource, TParent>, TParent>, elseTemplateOrTemplateBinding?: SyntheticViewTemplate<TSource, TParent> | Expression<TSource, SyntheticViewTemplate<TSource, TParent>, TParent>): CaptureType<TSource, TParent>;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare type ParameterDecorator = (target: Object, propertyKey: string | undefined, parameterIndex: number) => void;
declare interface ResolverLike<C, K = any> {
	readonly $isResolver: true;
	resolve(handler: C, requestor: C): Resolved<K>;
	resolveAsync(handler: C, requestor: C): Promise<Resolved<K>>;
	getFactory?(container: C): (K extends Constructable ? Factory<K> : never) | null;
}
declare type SingletonOptions = {
	scoped: boolean;
}
```
