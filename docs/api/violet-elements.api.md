# @lushly-dev/violet-elements API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const VIOLET_CSS_PREFIX: 'violet';
export const VIOLET_GANTT_DATE_LIMITS: {
	readonly min: '0000-01-01';
	readonly max: '9999-12-30';
	readonly endExclusive: '9999-12-31';
	readonly maxViewportDays: 36600;
}
export const VIOLET_THEME_DEFAULT_PRESET: 'light';
export const VIOLET_THEME_PRESET_ATTRIBUTE: 'data-violet-theme';
export const VIOLET_THEME_ROOT_ATTRIBUTE: 'data-violet-theme-root';
export const VIOLET_TOKEN_TYPES: readonly ['color', 'dimension', 'duration', 'cubicBezier', 'fontWeight', 'fontFamily', 'number', 'shadow'];
export class VioletAccordion extends FASTElement {
	constructor();
	slottedItems: HTMLElement[];
	expandMode: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleSlotChange(): void;
	handleToggleRequest(event: CustomEvent<{ expanded: boolean; }>): void;
	handleItemChange(event: Event): true;
	handleKeydown(event: KeyboardEvent): boolean;
}
export class VioletAccordionItem extends FASTElement {
	constructor();
	expanded: boolean;
	disabled: boolean;
	headingLevel: number;
	readonly panelId: string;
	readonly buttonId: string;
	focusTrigger(): void;
	handleTriggerClick(): void;
}
export class VioletAlert extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasActions: boolean;
	hasSingleAction: boolean;
	hasIcon: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	connectedCallback(): void;
	get showLeading(): boolean;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
	get defaultIconTemplate(): ViewTemplate<any, any>;
	handleTitleSlotChange(): void;
	handleActionsSlotChange(): void;
	handleIconSlotChange(): void;
	handleDismiss(): void;
}
export type VioletAlertAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletAlertTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export class VioletApprovalCard extends FASTElement {
	constructor();
	state: string;
	hasSummary: boolean;
	hasDetail: boolean;
	connectedCallback(): void;
	handleApprove(): void;
	handleDeny(): void;
	handleSummarySlotChange(): void;
	handleDetailSlotChange(): void;
}
export type VioletApprovalState = 'pending' | 'approved' | 'denied';
export class VioletBadge extends FASTElement {
	constructor();
	appearance: VioletBadgeAppearance;
	color: VioletBadgeColor;
	size: VioletBadgeSize;
	decorative: boolean;
	icon: string;
	label: string;
	connectedCallback(): void;
	decorativeChanged(): void;
	labelChanged(): void;
}
export type VioletBadgeAppearance = 'filled' | 'outline' | 'subtle';
export type VioletBadgeColor = 'success' | 'warning' | 'danger' | 'neutral' | 'accent';
export type VioletBadgeSize = 'sm' | 'md' | 'lg';
export class VioletBreadcrumb extends FASTElement {
	constructor();
	items: VioletBreadcrumbItem[];
	label: string;
	connectedCallback(): void;
	handleSlotChange(): void;
	labelChanged(): void;
}
export class VioletBreadcrumbItem extends FASTElement {
	constructor();
	href: string;
	current: boolean;
	connectedCallback(): void;
	currentChanged(): void;
}
export type VioletBuiltInThemePreset = 'light' | 'dark' | 'high-contrast' | 'high-contrast-dark';
export class VioletButton extends FASTElement {
	constructor();
	appearance: VioletButtonAppearance;
	type: 'button' | 'submit' | 'reset';
	disabled: boolean;
	ariaLabel: string;
	ariaLabelledby: string | null;
	ariaDescribedby: string | null;
	ariaErrormessage: string | null;
	ariaControls: string | null;
	ariaDescription: string | null;
	ariaExpanded: string | null;
	ariaHasPopup: string | null;
	ariaKeyShortcuts: string | null;
	ariaPressed: string | null;
	connectedCallback(): void;
}
export type VioletButtonAppearance = 'danger' | 'primary' | 'secondary' | 'quiet' | 'transparent';
export class VioletCalendar extends FASTElement {
	constructor();
	monthDate: Date;
	focusedDate: string;
	weekStartDay: number;
	selectionMode: VioletCalendarSelectionMode;
	locale: string;
	value: string;
	start: string;
	end: string;
	min: string;
	max: string;
	disabled: boolean;
	disabledDates: ((iso: string) => boolean) | null;
	connectedCallback(): void;
	get resolvedLocale(): string;
	get resolvedWeekStartDay(): number;
	get weekdayLabels(): Array<{ short: string; long: string; }>;
	get monthLabel(): string;
	get weeks(): VioletCalendarCell[][];
	valueChanged(): void;
	startChanged(): void;
	endChanged(): void;
	selectionModeChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	disabledDatesChanged(): void;
	localeChanged(): void;
	showPreviousMonth(): void;
	showNextMonth(): void;
	handleDayFocus(iso: string): void;
	handleDayFocusEvent(event: Event): void;
	handleGridFocusIn(event: Event): void;
	handleDaySelect(iso: string): void;
	handleDaySelectEvent(event: Event): void;
	handleGridClick(event: Event): void;
	handleGridKeydown(event: KeyboardEvent): boolean;
}
export type VioletCalendarSelectionMode = 'single' | 'range';
export class VioletCard extends FASTElement {
	constructor();
	hasHeader: boolean;
	hasFooter: boolean;
	padding: string;
	appearance: string;
	interactive: boolean;
	orientation: string;
	connectedCallback(): void;
	interactiveChanged(): void;
	handleHeaderSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletCardAppearance = 'filled' | 'outline' | 'subtle';
export type VioletCardOrientation = 'vertical' | 'horizontal';
export type VioletCardPadding = 'none' | 'small' | 'medium' | 'large';
export class VioletCarousel extends FASTElement {
	constructor();
	slideCount: number;
	slides: VioletCarouselSlide[];
	appearance: 'framed' | 'plain';
	label: string;
	activeIndex: number;
	slidesPerView: number;
	loop: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	activeIndexChanged(): void;
	slidesPerViewChanged(): void;
	handleSlidesSlotChange(): void;
	handleViewportScroll(): void;
	handleViewportScrollEnd(): void;
	handleViewportKeydown(event: KeyboardEvent): boolean;
	goTo(index: number): void;
	next(): void;
	previous(): void;
	get canGoPrevious(): boolean;
	get canGoNext(): boolean;
	get currentSlideStatus(): string;
}
export class VioletChatComposer extends FASTElement {
	constructor();
	status: string;
	placeholder: string;
	label: string;
	disabled: boolean;
	value: string;
	hasInput: boolean;
	hasActions: boolean;
	hasFooter: boolean;
	connectedCallback(): void;
	get textAreaField(): VioletTextArea | null;
	get textareaEl(): HTMLTextAreaElement | null;
	get canSubmit(): boolean;
	handleKeydown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleFieldChange(event: Event): true;
	handleSubmit(): void;
	handleStop(): void;
	handleActionsSlotChange(): void;
	handleFooterSlotChange(): void;
	valueChanged(): void;
	syncInputState(): void;
	syncTextareaHeight(): void;
}
export type VioletChatComposerStatus = 'ready' | 'submitted' | 'streaming' | 'error';
export class VioletChatSuggestions extends FASTElement {
	constructor();
	orientation: string;
	connectedCallback(): void;
	handleClick(event: Event): void;
	handleKeydown(event: KeyboardEvent): boolean;
	ensureChipRoles(): void;
}
export class VioletCheckbox extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	indeterminate: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleChange(event: Event): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get explicitAriaLabel(): string | null;
	get controlAriaLabel(): string | null;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	checkedChanged(): void;
	indeterminateChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	requiredChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
}
export class VioletCollectionState extends FASTElement {
	constructor();
	state: VioletCollectionStateValue;
	loadingLabel: string;
	emptyHeading: string;
	emptyMessage: string;
	errorHeading: string;
	errorMessage: string;
	suggestion: string;
	retryable: boolean;
	retryLabel: string;
	busy: boolean;
	get current(): VioletCollectionStateValue;
	handleRetry(event: Event): void;
}
export type VioletCollectionStateValue = 'ready' | 'error' | 'loading' | 'empty';
export class VioletColorPicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly labelId: string;
	readonly triggerId: string;
	readonly valueId: string;
	readonly metaId: string;
	readonly panelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly hexInputId: string;
	readonly hexHintId: string;
	readonly hueInputId: string;
	readonly saturationInputId: string;
	readonly lightnessInputId: string;
	open: boolean;
	hue: number;
	saturation: number;
	lightness: number;
	hexDraft: string;
	validationInvalid: boolean;
	label: string;
	value: string;
	name: string;
	supportingText: string;
	errorText: string;
	disabled: boolean;
	required: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	openChanged(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get presets(): string[];
	get currentDisplayColor(): string;
	get currentSelectedColor(): string;
	get displayErrorText(): string;
	get describedBy(): string;
	get labelledBy(): string;
	get panelLabel(): string;
	get panelTitleText(): string;
	get controlShellClass(): string;
	get panelClass(): string;
	get expandedText(): string;
	get ariaInvalidText(): string;
	get isInvalid(): boolean;
	get swatchSize(): 'sm' | 'md' | 'lg';
	get triggerValueClass(): string;
	get triggerValueText(): string;
	get triggerMetaText(): string;
	get saturationTrackStyle(): string;
	get lightnessTrackStyle(): string;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	toggleOpen(): void;
	close(): void;
	handleToggle(event: ToggleEvent): void;
	handleHexInput(event: Event): void;
	handleInput(event: Event): void;
	handleHexCommit(event: Event): void;
	handleCommit(event: Event): void;
	handleChannelInput(channel: 'h' | 's' | 'l', event: Event): void;
	handleChannelCommit(channel: 'h' | 's' | 'l', event: Event): void;
	handleHueInput(event: Event): void;
	handleHueCommit(event: Event): void;
	handleSaturationInput(event: Event): void;
	handleSaturationCommit(event: Event): void;
	handleLightnessInput(event: Event): void;
	handleLightnessCommit(event: Event): void;
	applyPreset(color: string): void;
	presetAriaLabel(color: string): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletColorPickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletColorPickerSize = 'compact' | 'natural' | 'comfortable';
export class VioletColorSwatch extends FASTElement {
	constructor();
	value: string;
	label: string;
	decorative: boolean;
	shape: VioletColorSwatchShape;
	size: VioletColorSwatchSize;
	get normalizedValue(): string;
	get ariaLabel(): string;
}
export type VioletColorSwatchShape = 'square' | 'circle';
export type VioletColorSwatchSize = 'sm' | 'md' | 'lg' | 'compact' | 'natural' | 'comfortable';
export class VioletCombobox extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	activeValue: string;
	selectedOptionValue: string;
	label: string;
	placeholder: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	openOnFocus: boolean;
	readonly inputId: string;
	readonly labelId: string;
	readonly listboxId: string;
	readonly supportingId: string;
	readonly errorId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	get visibleOptions(): VioletOption[];
	get activeOptionId(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	handleInputFocus(): void;
	handleControlClick(): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleKeydown(event: KeyboardEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	valueChanged(): void;
	activeValueChanged(): void;
	selectedOptionValueChanged(): void;
	requiredChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	openChanged(): void;
	show(): void;
	hide(commitSelection: boolean): void;
	selectValue(nextValue: string): void;
}
export class VioletConfirmDialog extends FASTElement {
	constructor();
	open: boolean;
	heading: string;
	message: string;
	confirmLabel: string;
	cancelLabel: string;
	destructive: boolean;
	busy: boolean;
	errorMessage: string;
	returnFocusTo: HTMLElement | null;
	show(): void;
	hide(): void;
	openChanged(): void;
	disconnectedCallback(): void;
	handleOpenChange(event: CustomEvent<{ open: boolean; reason?: string; }>): void;
	handleRequestClose(event: Event): boolean;
	handleCancel(): void;
	handleConfirm(): void;
}
export class VioletConversationThread extends FASTElement {
	constructor();
	busy: boolean;
	empty: boolean;
	isOverflowing: boolean;
	userScrolledAway: boolean;
	connectedCallback(): void;
	scrollToBottom(): void;
	cancelAutoScroll(): boolean;
	handleScroll(_event: Event): void;
	disconnectedCallback(): void;
}
export class VioletDataGrid extends FASTElement {
	constructor();
	selectionMode: VioletDataGridSelectionMode;
	selectionLabel: string | null;
	stickyHeader: boolean;
	busy: boolean;
	virtualize: boolean;
	density: VioletDataGridDensity;
	focusMode: VioletDataGridFocusMode;
	noFill: boolean;
	sortMode: VioletDataGridSortMode;
	columns: VioletDataGridColumn<unknown>[];
	columnWidths: Record<string, string>;
	rows: VioletDataGridRow<unknown>[];
	showFilter: boolean;
	sort: VioletDataGridSort | null;
	filterState: VioletDataGridFilterState;
	selectedRowIds: string[];
	presentedColumns: VioletPresentedColumn<unknown>[];
	renderedColumns: VioletPresentedColumn<unknown>[];
	horizontalPaddingStart: number;
	horizontalPaddingEnd: number;
	presentedRows: VioletPresentedRow<unknown>[];
	renderedRows: VioletRenderedRow[];
	activeCell: VioletDataGridCellLocation | null;
	cellSelection: VioletDataGridCellRange | null;
	editingCell: VioletDataGridCellLocation | null;
	editingValue: string;
	editingError: string;
	editAnnouncement: string;
	fillAnnouncement: string;
	fillPreview: VioletDataGridCellRange | null;
	estimatedRowHeight: number;
	overscanCount: number;
	virtualPaddingStart: number;
	virtualPaddingEnd: number;
	virtualTotalSize: number;
	hasToolbarSlotContent: boolean;
	headerFocusColumnId: string | null;
	headerFocusSelection: boolean;
	hostAriaLabel: string | null;
	focusedSelectionRowId: string | null;
	rowModeFocusRowId: string | null;
	rowModeFocusColumnId: string | null;
	rowModeMountedRowId: string | null;
	rovingCellMounted: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	selectionModeChanged(): void;
	stickyHeaderChanged(): void;
	busyChanged(): void;
	virtualizeChanged(): void;
	focusModeChanged(): void;
	noFillChanged(): void;
	sortModeChanged(): void;
	columnsChanged(): void;
	columnWidthsChanged(): void;
	rowsChanged(): void;
	showFilterChanged(): void;
	sortChanged(): void;
	selectedRowIdsChanged(): void;
	activeCellChanged(): void;
	focusedSelectionRowIdChanged(): void;
	cellSelectionChanged(): void;
	editingCellChanged(): void;
	fillPreviewChanged(): void;
	estimatedRowHeightChanged(): void;
	densityChanged(): void;
	overscanCountChanged(): void;
	get hasRows(): boolean;
	get columnSpan(): number;
	get logicalRowCount(): number;
	get logicalColumnCount(): number;
	get selectionHeaderId(): string;
	columnHeaderIdFor(columnId: string): string;
	get filterQuery(): string;
	get showsBuiltInFilter(): boolean;
	get shouldShowToolbar(): boolean;
	get activeCellLabelId(): string;
	get activeCellDescribeId(): string;
	get activeCellDescribeText(): string;
	columnAriaColIndexFor(columnId: string): number;
	isSelectionCellActive(rowId: string): boolean;
	get hasSelectAllHeaderControl(): boolean;
	get selectionHeaderCellTabIndex(): string | null;
	get selectAllTabIndex(): string;
	focus(options?: FocusOptions): void;
	get scrollContainerTabIndex(): string;
	selectionCellTabIndexFor(rowId: string): string | null;
	cellTabIndexFor(rowId: string, columnId: string): string | null;
	cellAriaSelectedFor(cell: VioletPresentedCell): string | null;
	cellAriaDescribedByFor(cell: VioletPresentedCell): string | null;
	rowSelectionControlTabIndexFor(rowId: string): number;
	cellCheckboxTabIndexFor(rowId: string, columnId: string): number;
	get activeCellDescription(): string;
	get rowSummary(): string;
	get selectionHeaderLabel(): string;
	get selectionControlName(): string;
	get allRowsSelected(): boolean;
	get partiallySelected(): boolean;
	sortStateFor(columnId: string): string;
	sortDirectionFor(columnId: string): string;
	isSortedColumn(columnId: string): boolean;
	sortIconNameFor(columnId: string): string;
	isRowSelected(rowId: string): boolean;
	selectionLabelFor(rowId: string, rowLabel?: string): string;
	handleToolbarSlotChange(event: Event): void;
	handleFilterInput(event: Event): void;
	handleSelectionControlPointerDown(event: PointerEvent): void;
	handleSelectionControlClick(event: Event): void;
	handleToggleAllCheckboxClick(event: Event): void;
	handleRowCheckboxClick(rowId: string, event: Event): void;
	handleCellCheckboxClick(rowId: string, columnId: string, event: Event): void;
	handleGridFocus(event?: FocusEvent): void;
	handleGridFocusIn(event: FocusEvent): void;
	handleGridKeydown(event: KeyboardEvent): boolean;
	handleGridClick(event: Event): boolean;
	handleGridDoubleClick(event: MouseEvent): boolean;
	handleGridPointerDown(event: PointerEvent): boolean;
	handleGridPointerMove(event: PointerEvent): void;
	handleGridPointerUp(event: PointerEvent): void;
	handleGridPointerCancel(event: PointerEvent): void;
	handleGridInput(event: Event): void;
	handleGridChange(event: Event): void;
	handleGridPaste(event: ClipboardEvent): boolean;
	handleGridFocusOut(event: Event): void;
	handleCopyRequest(): Promise<void>;
	handleGridCopy(event: ClipboardEvent): boolean;
	handleSortRequest(columnId: string): void;
	handleColumnResizePointerDown(columnId: string, event: PointerEvent): void;
	handleColumnResizePointerMove(event: PointerEvent): void;
	handleColumnResizePointerUp(event: PointerEvent): void;
	handleColumnResizePointerCancel(event: PointerEvent): void;
	handleColumnResizeKeyDown(columnId: string, event: KeyboardEvent): boolean;
	columnHeaderTabIndexFor(columnId: string): string;
	handleSelectionHeaderFocus(event: FocusEvent): void;
	handleSelectionHeaderKeydown(event: KeyboardEvent): boolean;
	handleColumnHeaderFocus(columnId: string, event: FocusEvent): void;
	handleColumnHeaderKeydown(columnId: string, event: KeyboardEvent): boolean;
	handleColumnResizeDoubleClick(columnId: string, event: Event): void;
	handleToggleAll(event: Event): void;
	handleRowSelection(rowId: string, event: Event): void;
	handleCellPointerActivate(rowId: string, columnId: string, extendRange?: boolean): void;
	commitActiveEdit(): boolean;
	cancelActiveEdit(): boolean;
	fillSelection(direction: VioletDataGridFillDirection, count?: number): VioletDataGridFillDetail | null;
	canFillSelection(direction: VioletDataGridFillDirection): boolean;
	handleFillAction(direction: VioletDataGridFillDirection): void;
	handleGridScroll(): void;
	shouldShowFillHandleForCell(rowId: string, columnId: string): boolean;
	isActiveCell(rowId: string, columnId: string): boolean;
	cellIdFor(rowId: string, columnId: string): string;
	cellEditorErrorIdFor(rowId: string, columnId: string): string;
	cellEditorHintIdFor(rowId: string, columnId: string): string;
}
export type VioletDataGridAlignment = 'start' | 'center' | 'end';
export class VioletDataGridAttachmentCell extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	readonly: boolean;
	attachments: VioletDataGridAttachmentItem[];
	open: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get visibleAttachments(): VioletDataGridAttachmentItem[];
	get overflowCount(): number;
	get selectionLabel(): string;
	get selectionSummary(): string;
	attachmentsChanged(previous: VioletDataGridAttachmentItem[] | undefined, next: VioletDataGridAttachmentItem[] | undefined): void;
	handleTriggerClick(): void;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	handlePanelKeydown(event: KeyboardEvent): void;
	handleUploadChange(event: Event): void;
	appendFiles(files: readonly File[]): void;
	appendAttachments(items: readonly VioletDataGridAttachmentItem[]): void;
	removeAttachmentById(id: string): void;
	isImageItem(item: VioletDataGridAttachmentItem): boolean;
}
export type VioletDataGridAttachmentCellChangeDetail = {
	attachments: VioletDataGridAttachmentItem[];
	value: string;
}
export type VioletDataGridAttachmentCellUploadRequestDetail = {
	files: File[];
	attachments: VioletDataGridAttachmentItem[];
}
export interface VioletDataGridBounds {
	rowStart: number;
	rowEnd: number;
	columnStart: number;
	columnEnd: number;
}
export interface VioletDataGridCellEditability {
	editable: boolean;
	reason: string | null;
}
export type VioletDataGridCellEditorTemplate<_RowData = unknown> = ContentTemplate;
export interface VioletDataGridCellLocation {
	rowId: string;
	columnId: string;
}
export interface VioletDataGridCellRange {
	anchor: VioletDataGridCellLocation;
	focus: VioletDataGridCellLocation;
}
export type VioletDataGridCellTemplate<_RowData = unknown> = ContentTemplate;
export interface VioletDataGridCellTemplateContext<RowData = unknown> {
	rowId: string;
	rowLabel: string;
	columnId: string;
	columnLabel: string;
	rowData: RowData;
	rawValue: unknown;
	text: string;
	active: boolean;
	selected: boolean;
	editable: boolean;
	editing: boolean;
	fillPreview: boolean;
	editValue?: string;
	editingError?: string;
	editingErrorId?: string;
	editingHint?: string;
	editingHintId?: string;
	editorOptions?: VioletDataGridEditorOption[];
}
export interface VioletDataGridChangeDetail {
	rowId: string;
	columnId: string;
	value: unknown;
}
export interface VioletDataGridColumn<RowData = unknown> {
	id: string;
	label: string;
	sortable?: boolean;
	sortMissingLast?: boolean;
	filterable?: boolean;
	editable?: boolean;
	editableFor?: (row: RowData) => boolean | { editable: boolean; reason?: string | null; };
	editor?: VioletDataGridEditor;
	width?: string;
	align?: VioletDataGridAlignment;
	cellPart?: string;
	headerPart?: string;
	value?: (row: RowData) => unknown;
	render?: (row: RowData) => unknown;
	cellTemplate?: ContentTemplate;
	editorTemplate?: ContentTemplate;
	editorOptions?: VioletDataGridEditorOption[] | ((row: RowData) => VioletDataGridEditorOption[]);
	editorHint?: (row: RowData) => string | undefined;
	describe?: (row: RowData) => string | undefined;
	serialize?: (value: unknown, row: RowData) => string;
	parse?: (value: unknown, row: RowData) => unknown;
}
export interface VioletDataGridColumnWidthDetail {
	columnId: string;
	width: string;
}
export interface VioletDataGridCopyDetail {
	cells: VioletDataGridCellLocation[];
	text: string;
}
export type VioletDataGridDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDataGridEditor = 'number' | 'text' | 'checkbox' | 'select' | 'custom';
export interface VioletDataGridEditorOption {
	label: string;
	value: string;
	description?: string;
	src?: string;
	initials?: string;
	tone?: 'green' | 'teal' | 'olive' | 'gold' | 'blue' | 'gray';
	background?: string;
	foreground?: string;
	borderColor?: string;
	keywords?: string[];
}
export interface VioletDataGridFillDetail {
	source: VioletDataGridCellRange;
	target: VioletDataGridCellRange;
	changes: VioletDataGridChangeDetail[];
}
export type VioletDataGridFillDirection = 'up' | 'down' | 'left' | 'right';
export interface VioletDataGridFilterState {
	query?: string;
}
export type VioletDataGridFocusMode = 'row' | 'cell';
export class VioletDataGridMultiPicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get listboxId(): string;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	filterQueryChanged(): void;
	get selectedEntries(): VioletDataGridMultiPickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridMultiPickerSelectedEntry[];
	get overflowCount(): number;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
	pillStyleForValue(value: string): string;
	optionSwatchStyle(option: VioletDataGridEditorOption): string;
}
export interface VioletDataGridPasteDetail {
	origin: VioletDataGridCellLocation;
	text: string;
	changes: VioletDataGridChangeDetail[];
}
export class VioletDataGridPersonaPicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	multiple: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	handlePanelKeydown(event: KeyboardEvent): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get selectedEntries(): VioletDataGridPersonaPickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridPersonaPickerSelectedEntry[];
	get overflowCount(): number;
	get selectionLabel(): string;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
}
export class VioletDataGridPillSelect extends FASTElement {
	constructor();
	value: string;
	controlLabel: string;
	placeholder: string;
	invalid: boolean;
	errorText: string;
	errorAnnouncement: 'external' | 'self';
	openOnFocus: boolean;
	noSearch: boolean;
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get selectedOption(): VioletDataGridEditorOption | null;
	get selectedLabel(): string;
	get triggerLabel(): string;
	get selectedOptionStyle(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	get panelId(): string;
	get displayErrorText(): string;
	get errorTextId(): string;
	show(): void;
	hide(): void;
	handleTriggerMouseDown(): boolean;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handleSearchInput(event: Event): boolean;
	handleSearchKeydown(event: KeyboardEvent): boolean;
	handleOptionKeydown(event: KeyboardEvent, value: string): boolean;
	handleListKeydown(event: KeyboardEvent): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	openChanged(): void;
	selectOption(value: string): void;
	optionStyle(option: VioletDataGridEditorOption): string;
}
export class VioletDataGridRating extends FASTElement {
	constructor();
	disabled: boolean;
	readonly: boolean;
	ariaLabel: string;
	rating: number | null;
	max: number;
	connectedCallback(): void;
	ratingChanged(): void;
	maxChanged(): void;
	get value(): string;
	set value(nextValue: string);
	focus(options?: FocusOptions): void;
	get resolvedMax(): number;
	get starValues(): number[];
	get interactive(): boolean;
	get selectionSummary(): string;
	get controlLabel(): string;
	get accessibleValueText(): string;
	get readonlyLabel(): string;
	isFilled(index: number): boolean;
	selectRating(nextRating: number | null): void;
	clearRating(): void;
	handleControlClick(event: MouseEvent): void;
	handleControlKeydown(event: KeyboardEvent): void;
}
export class VioletDataGridReferencePicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	multiple: boolean;
	allowCreate: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get listboxId(): string;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	filterQueryChanged(): void;
	get selectedEntries(): VioletDataGridReferencePickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridReferencePickerSelectedEntry[];
	get overflowCount(): number;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	get hasCreateAction(): boolean;
	get createActionText(): string;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	handleCreateAction(): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
	optionTokenStyle(option: VioletDataGridEditorOption): string;
	optionTokenText(option: VioletDataGridEditorOption): string;
	pillDotStyleForValue(value: string): string;
}
export interface VioletDataGridRow<RowData = unknown> {
	id: string;
	label?: string;
	data: RowData;
}
export type VioletDataGridSelectionMode = 'single' | 'none' | 'multiple';
export interface VioletDataGridSort {
	columnId: string;
	direction: VioletDataGridSortDirection;
}
export type VioletDataGridSortDirection = 'ascending' | 'descending';
export type VioletDataGridSortMode = 'local' | 'external';
export class VioletDatePicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	min: string;
	max: string;
	locale: string;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly panelId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get displayValue(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	openChanged(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleInputKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	handleCalendarInput(event: Event): true;
	handleCalendarChange(event: CustomEvent<{ value?: string; }>): void;
	handleCalendarPick(_event: Event): true;
	handleToggleClick(): void;
	show(): void;
	hide(): void;
	toggleOpen(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletDatePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDatePickerSize = 'compact' | 'natural' | 'comfortable';
export class VioletDateRangePicker extends FASTElement {
	constructor();
	open: boolean;
	label: string;
	supportingText: string;
	errorText: string;
	start: string;
	end: string;
	min: string;
	max: string;
	locale: string;
	required: boolean;
	disabled: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly triggerId: string;
	readonly labelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly panelId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): { start: string | null; end: string | null; };
	get labelledBy(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	get startDisplay(): string;
	get endDisplay(): string;
	openChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	disabledChanged(): void;
	handleTriggerClick(): void;
	toggleOpen(): void;
	show(): void;
	hide(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleCalendarInput(event: Event): true;
	handleCalendarChange(event: CustomEvent<{ start?: string; end?: string; }>): void;
	checkValidity(): boolean;
}
export type VioletDateRangePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDateRangePickerSize = 'compact' | 'natural' | 'comfortable';
export class VioletDialog extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasFooter: boolean;
	bodyScrollable: boolean;
	open: boolean;
	type: string;
	padding: string;
	noCloseButton: boolean;
	noBackdrop: boolean;
	returnFocusTo: HTMLElement | null;
	readonly dialogId: string;
	readonly titleId: string;
	readonly bodyId: string;
	get returnValue(): string;
	set returnValue(value: string);
	show(): void;
	hide(returnValue?: string): void;
	openChanged(): void;
	typeChanged(): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleClose(_event: Event): void;
	handleBodySlotChange(): void;
	handleCancel(event: Event): void;
	requestClose(source: 'close-button' | 'keyboard' | 'overlay'): void;
	handleTitleSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletDialogType = 'alert' | 'modal' | 'non-modal';
export class VioletDivider extends FASTElement {
	constructor();
	appearance: VioletDividerAppearance;
	orientation: VioletDividerOrientation;
	decorative: boolean;
}
export type VioletDividerAppearance = 'subtle' | 'strong';
export type VioletDividerOrientation = 'vertical' | 'horizontal';
export class VioletEmptyState extends FASTElement {
	constructor();
	hasMedia: boolean;
	hasActions: boolean;
	heading: string;
	message: string;
	appearance: VioletEmptyStateAppearance;
	orientation: VioletEmptyStateOrientation;
	handleMediaSlotChange(): void;
	handleActionsSlotChange(): void;
	handleDefaultSlotChange(): void;
}
export type VioletEmptyStateAppearance = 'outline' | 'subtle' | 'plain';
export type VioletEmptyStateOrientation = 'vertical' | 'horizontal';
export class VioletErrorNotice extends FASTElement {
	constructor();
	heading: string;
	message: string;
	suggestion: string;
	retryable: boolean;
	retryLabel: string;
	busy: boolean;
	handleRetry(): void;
}
export class VioletFileExplorer extends FASTElement {
	constructor();
	items: VioletFileExplorerItem[];
	selectedIds: string[];
	crumbs: Crumb[];
	folderTree: FolderNode[];
	rows: Row[];
	statusMessage: string;
	isLoading: boolean;
	isEmpty: boolean;
	treeValue: string;
	listLabel: string;
	hasFooter: boolean;
	currentFolderId: string;
	rootLabel: string;
	selectionMode: VioletFileExplorerSelectionMode;
	busy: boolean;
	loadError: string;
	label: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	itemsChanged(): void;
	selectedIdsChanged(): void;
	currentFolderIdChanged(): void;
	rootLabelChanged(): void;
	selectionModeChanged(): void;
	busyChanged(): void;
	loadErrorChanged(): void;
	focusList(): void;
	handleFooterSlotChange(event: Event): void;
	handleCrumbClick(crumb: Crumb, _event: MouseEvent): void;
	handleTreeChange(event: CustomEvent<{ value: string; }>): void;
	handleTreeExpandedChange(event: CustomEvent<{ value: string; expanded: boolean; }>): void;
	handleRetry(): void;
	handleRowClick(row: Row, event: MouseEvent): void;
	handleRowDoubleClick(row: Row): void;
	handleListFocusIn(event: FocusEvent): boolean;
	handleListKeydown(event: KeyboardEvent): boolean;
}
export interface VioletFileExplorerFolderChangeDetail {
	folderId: string | null;
	path: string[];
}
export interface VioletFileExplorerFolderRequestDetail {
	folderId: string | null;
	reason: VioletFileExplorerFolderRequestReason;
}
export type VioletFileExplorerFolderRequestReason = 'expand' | 'navigate' | 'retry';
export interface VioletFileExplorerItem {
	id: string;
	name: string;
	kind: VioletFileExplorerItemKind;
	parentId?: string | null;
	loaded?: boolean;
	meta?: string;
	icon?: string;
	disabled?: boolean;
}
export interface VioletFileExplorerItemActivateDetail {
	id: string;
	kind: VioletFileExplorerItemKind;
	item: VioletFileExplorerItem;
}
export type VioletFileExplorerItemKind = 'file' | 'folder';
export interface VioletFileExplorerSelectionChangeDetail {
	selectedIds: string[];
	items: VioletFileExplorerItem[];
}
export type VioletFileExplorerSelectionMode = 'single' | 'none' | 'multiple';
export class VioletFileUpload extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly labelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly summaryId: string;
	label: string;
	supportingText: string;
	errorText: string;
	appearance: VioletFileUploadAppearance;
	density: VioletControlDensity;
	size: VioletControlDensity;
	accept: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	required: boolean;
	invalid: boolean;
	multiple: boolean;
	maxFiles: string;
	maxFileSize: string;
	dragActive: boolean;
	files: File[];
	customValidationMessage: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	filesChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	appearanceChanged(): void;
	customValidationMessageChanged(): void;
	dragActiveChanged(): void;
	multipleChanged(): void;
	formResetCallback(): void;
	focus(options?: FocusOptions): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get value(): string;
	checkValidity(): boolean;
	reportValidity(): boolean;
	setFiles(files: readonly File[]): boolean;
	clearFiles(): void;
	removeFileAt(index: number): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleBrowseButtonClick(event: Event): void;
	handleSurfaceClick(event: Event): void;
	handleInputChange(event: Event): void;
	handleDragEnter(event: DragEvent): void;
	handleDragOver(event: DragEvent): void;
	handleDragLeave(event: DragEvent): void;
	handleDrop(event: DragEvent): void;
	openPicker(): void;
	get hasFiles(): boolean;
	get fileItems(): VioletFileListItem[];
	get browseButtonLabel(): string;
	get buttonTitle(): string;
	get summaryText(): string;
	get dropzoneTitle(): string;
	get dropzoneMessage(): string;
	get selectionSummaryText(): string;
	get triggerAriaLabel(): string;
	get describedBy(): string | null;
	get errorMessageId(): string | null;
	get displayErrorText(): string;
	get effectiveErrorText(): string;
	get showErrorText(): boolean;
	get showSupportingText(): boolean;
	formatFileMeta(file: File): string;
}
export type VioletFileUploadAppearance = 'button' | 'dropzone';
export type VioletFileUploadDensity = 'compact' | 'natural' | 'comfortable';
export type VioletFileUploadSize = 'compact' | 'natural' | 'comfortable';
export class VioletGantt extends FASTElement {
	constructor();
	rows: readonly VioletGanttRow[];
	items: readonly VioletGanttItem[];
	expandedRowIds: readonly string[];
	selectedItemId: string | null;
	viewport: VioletGanttViewport;
	status: VioletGanttStatus;
	today: string | null;
	presentedRowCount: number;
	renderedRows: RenderedRow[];
	renderedDays: RenderedDay[];
	axisContextLabel: string;
	axisContextStyle: string;
	validationMessage: string;
	viewportError: string;
	activeRowId: string | null;
	activeItemId: string | null;
	viewportWidth: number;
	viewportHeight: number;
	scrollTop: number;
	scrollLeft: number;
	hasToolbarContent: boolean;
	density: VioletGanttDensity;
	locale: string;
	ariaLabel: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	rowsChanged(): void;
	itemsChanged(): void;
	expandedRowIdsChanged(): void;
	selectedItemIdChanged(): void;
	viewportChanged(previous?: VioletGanttViewport): void;
	statusChanged(): void;
	localeChanged(): void;
	densityChanged(): void;
	get instructionsId(): string;
	get rowHeight(): number;
	get dayWidth(): number;
	get logicalRowCount(): number;
	get chartWidth(): number;
	get gridStyle(): string;
	get bodyStyle(): string;
	get effectiveStatusKind(): VioletGanttStatus['kind'];
	get statusText(): string;
	get shouldShowStatus(): boolean;
	handleScroll(): void;
	handleToolbarSlotChange(event?: Event): void;
	handleFocusIn(event: FocusEvent): void;
	handleClick(event: Event): void;
	handleKeydown(event: KeyboardEvent): void;
	focusItem(itemId: string): boolean;
	scrollToDate(date: VioletGanttDate): boolean;
	panBy(days: number): boolean;
	showToday(): boolean;
	fitItems(): boolean;
	get resolvedLocale(): string;
}
export type VioletGanttDate = string;
export type VioletGanttDensity = 'compact' | 'natural' | 'comfortable';
export interface VioletGanttExpandedChangeDetail {
	expandedRowIds: readonly string[];
}
export interface VioletGanttItem {
	id: string;
	rowId: string;
	label: string;
	time: VioletGanttTime | null;
	presentation: VioletGanttPresentation;
	provenance: VioletGanttProvenance;
	note?: string;
	readOnlyReason?: string;
}
export interface VioletGanttItemActivateDetail {
	itemId: string;
}
export interface VioletGanttItemSelectionChangeDetail {
	itemId: string | null;
}
export type VioletGanttPresentation = 'work' | 'window' | 'milestone';
export type VioletGanttProvenance = 'planned' | 'derived' | 'actual' | 'advisory';
export interface VioletGanttRange {
	start: string;
	endExclusive: string;
}
export interface VioletGanttRow {
	id: string;
	parentId?: string;
	label: string;
	itemIds: readonly string[];
	description?: string;
}
export interface VioletGanttRowInspectDetail {
	rowId: string;
}
export type VioletGanttScale = 'day' | 'week' | 'month';
export interface VioletGanttStatus {
	kind: 'ready' | 'error' | 'loading' | 'empty';
	message?: string;
}
export type VioletGanttTime = { kind: 'day-range'; start: VioletGanttDate; endExclusive: VioletGanttDate; } | { kind: 'day-point'; at: VioletGanttDate; };
export interface VioletGanttViewport extends VioletGanttRange {
	scale: VioletGanttScale;
}
export interface VioletGanttViewportChangeDetail {
	viewport: VioletGanttViewport;
	reason: 'pan' | 'today' | 'fit' | 'programmatic' | 'resize';
}
export class VioletIcon extends FASTElement {
	constructor();
	icon: string;
	label: string;
	decorative: boolean;
}
export class VioletIconButton extends FASTElement {
	constructor();
	appearance: VioletIconButtonAppearance;
	label: string;
	type: 'button' | 'submit' | 'reset';
	disabled: boolean;
}
export type VioletIconButtonAppearance = 'primary' | 'secondary' | 'quiet' | 'transparent';
export type VioletIconDefinition = {
	name: string;
	svg: string;
	sourceId: string;
	originalFile: string;
}
export type VioletIconSource = {
	id: string;
	title: string;
	license: string;
	attribution: string;
	homepage: string;
	notes: string;
}
export class VioletImage extends FASTElement {
	constructor();
	imageFailed: boolean;
	src: string;
	alt: string;
	fit: VioletImageFit;
	ratio: VioletImageRatio;
	shape: VioletImageShape;
	loading: VioletImageLoading;
	decorative: boolean;
	connectedCallback(): void;
	srcChanged(): void;
	get showImage(): boolean;
	get computedAlt(): string;
	get accessibleRole(): string | null;
	get accessibleLabel(): string | null;
	handleImageError(): void;
}
export type VioletImageFit = 'cover' | 'contain' | 'fill';
export type VioletImageLoading = 'eager' | 'lazy';
export type VioletImageRatio = 'square' | 'auto' | 'landscape' | 'portrait' | 'video';
export type VioletImageShape = 'square' | 'circle' | 'rounded';
export class VioletListbox extends FASTElement {
	constructor();
	activeValue: string;
	label: string;
	disabled: boolean;
	multiple: boolean;
	selectionFollowsFocus: boolean;
	selectedValues: string[];
	readonly listboxId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get activeOptionId(): string;
	handleSlotChange(): void;
	handleFocus(): void;
	handlePointerDown(): boolean;
	handleKeydown(event: KeyboardEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	activeValueChanged(): void;
	selectedValuesChanged(): void;
	selectValue(nextValue: string, emit?: boolean): void;
	toggleValue(nextValue: string, emit?: boolean): void;
	toggleAll(): void;
}
export class VioletMenu extends FASTElement {
	constructor();
	open: boolean;
	label: string;
	readonly panelId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	toggle(): void;
	show(): void;
	hide(): void;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleToggle(event: ToggleEvent): void;
	handleItemsSlotChange(): void;
	openChanged(): void;
}
export class VioletMenuItem extends FASTElement {
	constructor();
	disabled: boolean;
	handleClick(event: Event): void;
	get labelText(): string;
}
export class VioletMessage extends FASTElement {
	constructor();
	hasAvatar: boolean;
	hasMeta: boolean;
	messageRole: string;
	tone: string;
	streaming: boolean;
	handleAvatarSlotChange(): void;
	handleMetaSlotChange(): void;
}
export class VioletMessageMedia extends FASTElement {
	constructor();
	src: string;
	mediaType: string;
	filename: string;
	alt: string;
	allowedOrigins: string;
	connectedCallback(): void;
	isSourceAllowed(): boolean;
	handleImageError(): void;
	renderMedia(): ReturnType<typeof html>;
}
export type VioletMessageRole = 'user' | 'assistant' | 'system';
export class VioletMessageStatus extends FASTElement {
	constructor();
	status: string;
	defaultText(): string;
}
export type VioletMessageStatusType = 'submitted' | 'streaming' | 'error' | 'cancelled' | 'retrying';
export class VioletMessageText extends FASTElement {
	constructor();
	state: string;
}
export type VioletMessageTextState = 'streaming' | 'done';
export type VioletMessageTone = 'default' | 'success' | 'error' | 'muted';
export class VioletOption extends FASTElement {
	constructor();
	hasDescription: boolean;
	groupDisabled: boolean;
	label: string;
	selected: boolean;
	active: boolean;
	disabled: boolean;
	readonly optionId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	selectedChanged(): void;
	disabledChanged(): void;
	groupDisabledChanged(): void;
	labelChanged(): void;
	handleDescriptionSlotChange(): void;
	handleClick(event: Event): void;
	get labelText(): string;
	get isDisabled(): boolean;
}
export class VioletOptionGroup extends FASTElement {
	constructor();
	label: string;
	disabled: boolean;
	labelId: string;
	connectedCallback(): void;
	labelChanged(): void;
	disabledChanged(): void;
}
export class VioletPagination extends FASTElement {
	constructor();
	label: string;
	disabled: boolean;
	page: number;
	pageCount: number;
	siblingCount: number;
	boundaryCount: number;
	connectedCallback(): void;
	disabledChanged(): void;
	pageChanged(): void;
	pageCountChanged(): void;
	siblingCountChanged(): void;
	boundaryCountChanged(): void;
	goPrevious(): void;
	goNext(): void;
	goToPage(nextPage: number): void;
}
export class VioletPersona extends FASTElement {
	constructor();
	imageFailed: boolean;
	tone: string;
	label: string;
	src: string;
	initials: string;
	decorative: boolean;
	size: 'sm' | 'md' | 'lg' | 'xs' | 'xl';
	readonly personaId: string;
	connectedCallback(): void;
	labelChanged(): void;
	initialsChanged(): void;
	srcChanged(): void;
	handleImageError(): void;
	get accessibleLabel(): string;
	get displayInitials(): string;
}
export interface VioletPlanStep {
	id: string;
	label: string;
	status: VioletPlanStepStatus;
	detail?: string;
}
export type VioletPlanStepStatus = 'pending' | 'in_progress' | 'complete' | 'failed' | 'skipped';
export class VioletPlanSteps extends FASTElement {
	constructor();
	label: string;
	steps: VioletPlanStep[];
	get summary(): string;
	markerFor(step: VioletPlanStep, index: number): string | ViewTemplate<any, any>;
}
export class VioletPopover extends FASTElement {
	constructor();
	open: boolean;
	positioning: string;
	anchor: string;
	readonly surfaceId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	show(): void;
	hide(): void;
	toggle(): void;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	handleToggle(event: ToggleEvent): void;
}
export class VioletProgress extends FASTElement {
	constructor();
	label: string;
	value: string;
	max: string;
	valueText: string;
	readonly labelId: string;
	get normalizedMax(): string;
	get progressValueAttribute(): string | null;
	get accessibleLabel(): string;
	get showValueLabel(): boolean;
	get valueLabel(): string;
}
export class VioletRadio extends FASTElement {
	constructor();
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	disabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get effectiveDisabled(): boolean;
	setCheckedFromGroup(checked: boolean): void;
	setGroupDisabled(disabled: boolean): void;
	get managedTabIndex(): number | null;
	set managedTabIndex(tabIndex: number | null);
	setManagedTabIndex(tabIndex: number | null): void;
	handleClick(event: Event): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	checkedChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	valueChanged(): void;
	get controlAriaLabel(): string | null;
	handleKeydown: (event: KeyboardEvent) => void;
}
export class VioletRadioGroup extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	radios: VioletRadio[];
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	required: boolean;
	orientation: VioletRadioGroupOrientation;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	radiosChanged(): void;
	labelChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	requiredChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	handleRadioChange: (event: Event) => true;
	handleKeydown: (event: KeyboardEvent) => void;
}
export type VioletRadioGroupOrientation = 'vertical' | 'horizontal';
export class VioletRangeSlider extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputStartId: string;
	readonly inputEndId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	readonly labelId: string;
	readonly labelStartId: string;
	readonly labelEndId: string;
	label: string;
	supportingText: string;
	errorText: string;
	valueStart: string;
	valueEnd: string;
	min: string;
	max: string;
	step: string;
	name: string;
	labelStart: string;
	labelEnd: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	showTicks: boolean;
	orientation: VioletRangeSliderOrientation;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	connectedCallback(): void;
	formResetCallback(): void;
	valueStartChanged(): void;
	valueEndChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	disabledChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	get validationMessageText(): string;
	thumbLabelledBy(thumb: 'start' | 'end'): string;
	get describedByIds(): string;
	get value(): string;
	get controlStyle(): string;
	get tickStyle(): string;
	get tickImage(): string;
	handleKeyDown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handlePointerDown(event: PointerEvent, thumb: 'start' | 'end'): void;
	disconnectedCallback(): void;
	get minAsNumber(): number;
	get maxAsNumber(): number;
	get stepAsNumber(): number;
	get valueStartAsNumber(): number;
	get valueEndAsNumber(): number;
	get startPercent(): string;
	get endPercent(): string;
	get midPercent(): string;
}
export type VioletRangeSliderOrientation = 'vertical' | 'horizontal';
export class VioletReasoningBlock extends FASTElement {
	constructor();
	expanded: boolean;
	state: string;
	label: string;
	connectedCallback(): void;
	toggleExpanded(): void;
	handleToggleClick(): void;
}
export type VioletReasoningState = 'streaming' | 'done';
export class VioletSegment extends FASTElement {
	constructor();
	checked: boolean;
	disabled: boolean;
	value: string;
	disabledChanged(): void;
	get effectiveDisabled(): boolean;
	get buttonTabIndex(): number;
	setManagedTabIndex(tabIndex: number | null): void;
	setCheckedFromGroup(checked: boolean): void;
	setGroupDisabled(disabled: boolean): void;
	focusButton(options?: FocusOptions): void;
	handleClick(): void;
}
export class VioletSegmentedControl extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	segments: VioletSegment[];
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	focus(options?: FocusOptions): void;
	handleSlotChange(): void;
	valueChanged(): void;
	labelChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	requiredChanged(): void;
	handleSelectRequest(event: CustomEvent<{ value: string; }>): true;
	handleSegmentDisabledChange(event: Event): true;
	handleKeydown(event: KeyboardEvent): void;
	get displayErrorText(): string;
}
export class VioletSelect extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	activeValue: string;
	label: string;
	placeholder: string;
	supportingText: string;
	errorText: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	readonly triggerId: string;
	readonly labelId: string;
	readonly valueId: string;
	readonly listboxId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	get selectedLabel(): string;
	get activeOptionId(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handleListboxKeydown(event: KeyboardEvent): boolean;
	handleControlFocusOut(event: FocusEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	activeValueChanged(): void;
	nameChanged(): void;
	openChanged(): void;
	requiredChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	show(): void;
	hide(): void;
	selectValue(nextValue: string): void;
}
export class VioletSkeleton extends FASTElement {
	constructor();
	shape: VioletSkeletonShape;
	size: VioletSkeletonSize;
	lines: string;
	animated: boolean;
	connectedCallback(): void;
}
export type VioletSkeletonShape = 'circle' | 'text' | 'rect';
export type VioletSkeletonSize = 'sm' | 'md' | 'lg';
export class VioletSlider extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	label: string;
	supportingText: string;
	errorText: string;
	valueText: string;
	value: string;
	min: string;
	max: string;
	step: string;
	name: string;
	required: boolean;
	orientation: VioletSliderOrientation;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	showFill: boolean;
	showTicks: boolean;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	connectedCallback(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	nameChanged(): void;
	valueChanged(): void;
	errorTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	get validationMessageText(): string;
	get describedByIds(): string;
	get controlStyle(): string;
	get tickStyle(): string;
	get tickImage(): string;
	handleKeyDown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handlePointerDown(event: PointerEvent): void;
	disconnectedCallback(): void;
	get minAsNumber(): number;
	get maxAsNumber(): number;
	get stepAsNumber(): number;
	get valueAsNumber(): number;
	get percent(): string;
}
export type VioletSliderOrientation = 'vertical' | 'horizontal';
export class VioletSnackbar extends FASTElement {
	constructor();
	hasAction: boolean;
	open: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	timeout: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(previous: boolean | undefined, next: boolean): void;
	timeoutChanged(): void;
	handleActionSlotChange(): void;
	dismiss(reason: 'timeout' | 'dismiss-button'): void;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
}
export type VioletSnackbarAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletSnackbarTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export class VioletSourceCitation extends FASTElement {
	constructor();
	type: string;
	href: string;
	sourceTitle: string;
	sourceId: string;
	mediaType: string;
	index: string;
	connectedCallback(): void;
}
export type VioletSourceCitationType = 'url' | 'document';
export class VioletSpinner extends FASTElement {
	constructor();
	label: string;
	decorative: boolean;
	size: 'sm' | 'md' | 'lg';
	get accessibleLabel(): string;
}
export type VioletSpinnerSize = 'sm' | 'md' | 'lg';
export class VioletSwitch extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	required: boolean;
	readonly controlId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleChange(event: Event): void;
	handleTrackClick(): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get explicitAriaLabel(): string | null;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	checkedChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	requiredChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
}
export class VioletTab extends FASTElement {
	constructor();
	disabled: boolean;
	get effectiveDisabled(): boolean;
	setDisabledFromTabs(disabled: boolean): void;
	syncPresentation(appearance: VioletTabInternalAppearance, orientation: VioletTabInternalOrientation): void;
}
export class VioletTabPanel extends FASTElement {
	constructor();
}
export class VioletTabs extends FASTElement {
	constructor();
	tabs: VioletTab[];
	panels: VioletTabPanel[];
	hasPanels: boolean;
	appearance: VioletTabsAppearance;
	disabled: boolean;
	orientation: VioletTabsOrientation;
	activeid: string;
	label: string;
	activetab: VioletTab | null;
	connectedCallback(): void;
	disconnectedCallback(): void;
	appearanceChanged(): void;
	disabledChanged(): void;
	orientationChanged(): void;
	activeidChanged(_previous?: string, _next?: string): void;
	handleTabSlotChange(): void;
	handlePanelSlotChange(): void;
}
export type VioletTabsAppearance = 'open' | 'closed' | 'mixed';
export type VioletTabsOrientation = 'vertical' | 'horizontal';
export type VioletTaskState = 'cancelled' | 'failed' | 'working' | 'input_required' | 'completed';
export class VioletTaskStatus extends FASTElement {
	constructor();
	state: VioletTaskState;
	heading: string;
	message: string;
	cancellable: boolean;
	cancelLabel: string;
	respondLabel: string;
	get current(): VioletTaskState;
	get canCancel(): boolean;
	get marker(): ViewTemplate<any, any>;
	handleRespond(): void;
	handleCancel(): void;
	stateChanged(): void;
	cancellableChanged(): void;
}
export class VioletTeachingTip extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasFooter: boolean;
	content: string;
	positioning: string;
	open: boolean;
	anchor: string;
	noCloseButton: boolean;
	currentStep: number;
	totalSteps: number;
	readonly tipId: string;
	readonly titleId: string;
	readonly anchorName: string;
	show(): void;
	hide(): void;
	handleCloseClick(): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	handleSlotChange(): void;
	handleTitleSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletTeachingTipPositioning = 'above' | 'below' | 'before' | 'after';
export class VioletText extends FASTElement {
	constructor();
	as: VioletTextAs;
	variant: VioletTextVariant;
	tone: VioletTextTone;
	truncate: boolean;
}
export class VioletTextArea extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get displayErrorText(): string;
	label: string;
	placeholder: string;
	value: string;
	supportingText: string;
	errorText: string;
	maxLength: number | null;
	rows: number;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	readonly: boolean;
	invalid: boolean;
	name: string;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	valueChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	readonlyChanged(): void;
	requiredChanged(): void;
}
export type VioletTextAs = 'small' | 'strong' | 'span' | 'p' | 'label' | 'h1' | 'h2' | 'h3' | 'h4';
export class VioletTextField extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get displayErrorText(): string;
	label: string;
	placeholder: string;
	value: string;
	type: VioletTextFieldType;
	supportingText: string;
	errorText: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	readonly: boolean;
	invalid: boolean;
	name: string;
	required: boolean;
	min?: string | null;
	max?: string | null;
	step?: string | null;
	minLength?: number | null;
	maxLength?: number | null;
	pattern?: string | null;
	autocomplete?: string | null;
	inputMode: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	valueChanged(): void;
	typeChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	minLengthChanged(): void;
	maxLengthChanged(): void;
	patternChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	readonlyChanged(): void;
	requiredChanged(): void;
}
export type VioletTextFieldType = 'number' | 'text' | 'url' | 'search' | 'email' | 'password' | 'tel' | 'date';
export type VioletTextTone = 'default' | 'success' | 'warning' | 'danger' | 'secondary' | 'muted';
export type VioletTextVariant = 'label' | 'body' | 'caption' | 'title-sm' | 'title-md';
export class VioletTheme extends FASTElement {
	constructor();
	preset: string;
	connectedCallback(): void;
	presetChanged(): void;
}
export type VioletThemePreset = string;
export interface VioletThemeSet {
	readonly defaultPreset: string;
	readonly presets: Readonly<Record<string, readonly VioletThemeToken[]>>;
}
export interface VioletThemeSetGap {
	readonly preset: string;
	readonly id: string;
	readonly property: string;
}
export interface VioletThemeSetGaps {
	readonly problems: readonly string[];
	readonly missing: readonly VioletThemeSetGap[];
	readonly complete: boolean;
}
export interface VioletThemeToken {
	readonly id: string;
	readonly value: string;
}
export class VioletTimePicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	min: string;
	max: string;
	step: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get describedBy(): string;
	get displayErrorText(): string;
	get stepValue(): string;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	stepChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletTimePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletTimePickerSize = 'compact' | 'natural' | 'comfortable';
export class VioletToast extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasActions: boolean;
	hasIcon: boolean;
	open: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	timeout: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(previous: boolean | undefined, next: boolean): void;
	timeoutChanged(): void;
	handleTitleSlotChange(): void;
	handleActionsSlotChange(): void;
	handleIconSlotChange(): void;
	dismiss(reason: 'timeout' | 'dismiss-button'): void;
	get showLeading(): boolean;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
	get defaultIconTemplate(): ViewTemplate<any, any>;
}
export type VioletToastAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletToastTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export interface VioletTokenInterface {
	readonly contractVersion: number;
	readonly cssPrefix?: string;
	readonly tokens: Readonly<Record<string, VioletTokenInterfaceEntry>>;
}
export interface VioletTokenInterfaceEntry {
	readonly property: string;
	readonly type: 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
	readonly reserved?: boolean;
}
export type VioletTokenType = 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
export class VioletToolCallCard extends FASTElement {
	constructor();
	toolName: string;
	toolCallId: string;
	state: string;
	hasBody: boolean;
	hasDetailContent: boolean;
	connectedCallback(): void;
	updateHasBody(): void;
	badgeText(): string;
	handleApprove(innerEvent?: Event): void;
	handleDeny(innerEvent?: Event): void;
}
export type VioletToolCallState = 'pending' | 'cancelled' | 'approval-requested' | 'executing' | 'output-available' | 'output-error';
export class VioletToolResultCard extends FASTElement {
	constructor();
	state: string;
	expanded: boolean;
	hasFooter: boolean;
	connectedCallback(): void;
	toggleExpanded(): void;
	handleToggleClick(): void;
	handleFooterSlotChange(): void;
}
export type VioletToolResultState = 'pending' | 'executing' | 'output-available' | 'output-error';
export class VioletTooltip extends FASTElement {
	constructor();
	content: string;
	positioning: string;
	delay: number;
	open: boolean;
	anchor: string;
	readonly tooltipId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	contentChanged(): void;
	handleSlotChange(): void;
	syncDescription(): void;
}
export type VioletTooltipPositioning = 'above' | 'below' | 'before' | 'after';
export class VioletTree extends FASTElement {
	constructor();
	rootItems: VioletTreeItem[];
	label: string;
	supportingText: string;
	errorText: string;
	invalid: boolean;
	value: string;
	ariaLabel: string;
	appearance: 'framed' | 'plain';
	get labelId(): string;
	get supportingTextId(): string;
	get errorTextId(): string;
	get displayErrorText(): string;
	get describedBy(): string | null;
	connectedCallback(): void;
	disconnectedCallback(): void;
	valueChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	handleSlotChange(): void;
	handleSelectRequest(event: CustomEvent<{ value: string; }>): true;
	handleToggleRequest(event: CustomEvent<{ expanded: boolean; }>): true;
	handleFocusIn(event: FocusEvent): void;
	handleKeydown(event: KeyboardEvent): void;
}
export class VioletTreeItem extends FASTElement {
	constructor();
	childItems: VioletTreeItem[];
	expanded: boolean;
	expandable: boolean;
	selected: boolean;
	disabled: boolean;
	value: string;
	labelSlot: HTMLSlotElement;
	itemSlot: HTMLSlotElement;
	connectedCallback(): void;
	disconnectedCallback(): void;
	expandedChanged(): void;
	expandableChanged(): void;
	selectedChanged(): void;
	disabledChanged(): void;
	childItemsChanged(): void;
	get hasChildren(): boolean;
	get parentItem(): VioletTreeItem | null;
	get resolvedValue(): string;
	get textLabel(): string;
	focusItem(): void;
	setActiveFromTree(active: boolean): void;
	setTreePosition(level: number, posInSet: number, setSize: number): void;
	refreshNestingSlot(): void;
	handleItemSlotChange(): void;
	syncStructureFromDom(): void;
	handleRowClick(event: MouseEvent): void;
}
export class VioletUndoNotice extends FASTElement {
	constructor();
	heading: string;
	message: string;
	undoLabel: string;
	busy: boolean;
	dismissible: boolean;
	handleUndo(): void;
	handleDismiss(event: Event): void;
}
export function applyVioletThemePreset<T extends Document | HTMLElement>(target: T, preset?: VioletThemePreset): T;
export function applyVioletThemeRoot<T extends HTMLElement>(element: T, preset?: VioletThemePreset): T;
export function clearVioletIconRegistryForTesting(): void;
export function createVioletThemeCss(themeSet: VioletThemeSet): string;
export function findVioletThemeSetGaps(themeSet: VioletThemeSet, tokenInterface: VioletTokenInterface): VioletThemeSetGaps;
export function getVioletThemeDefaultPreset(): VioletThemePreset;
export function getVioletThemePreset(target?: Document | HTMLElement): VioletThemePreset;
export function getVioletThemePresets(): readonly VioletThemePreset[];
export function hasVioletIcon(name: string): boolean;
export function installVioletTheme(target?: Document | ShadowRoot): CSSStyleSheet;
export function installVioletThemeSet(themeSet: VioletThemeSet, target?: Document | ShadowRoot): CSSStyleSheet;
export function isVioletThemePreset(value: string | null | undefined): value is VioletThemePreset;
export function listRegisteredVioletIcons(): string[];
export function loadVioletBuiltInTheme(): Promise<string>;
export function normalizeVioletThemePreset(value: string | null | undefined): VioletThemePreset;
export function registerVioletIcon(definition: VioletIconDefinition): VioletIconDefinition;
export function registerVioletIcons(definitions: readonly VioletIconDefinition[]): readonly VioletIconDefinition[];
export function resetVioletThemeSet(): void;
export function resolveCellEditability<RowData>(column: Pick<VioletDataGridColumn<RowData>, 'editable' | 'editableFor'>, rowData: RowData): VioletDataGridCellEditability;
export function resolveVioletIcon(name: string): VioletIconDefinition | null;
export function validateVioletThemeSet(themeSet: VioletThemeSet): string[];
export const violetAccordionDefinition: {
	name: string;
	template: ViewTemplate<VioletAccordion, any>;
	styles: ElementStyles;
}
export const violetAccordionItemDefinition: {
	name: string;
	template: ViewTemplate<VioletAccordionItem, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetAlertDefinition: {
	name: string;
	template: ViewTemplate<VioletAlert, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetApprovalCardDefinition: {
	name: string;
	template: ViewTemplate<VioletApprovalCard, any>;
	styles: ElementStyles;
}
export const violetBadgeDefinition: {
	name: string;
	template: ViewTemplate<VioletBadge, any>;
	styles: ElementStyles;
}
export const violetBreadcrumbDefinition: {
	name: string;
	template: ViewTemplate<VioletBreadcrumb, any>;
	styles: ElementStyles;
}
export const violetBreadcrumbItemDefinition: {
	name: string;
	template: ViewTemplate<VioletBreadcrumbItem, any>;
	styles: ElementStyles;
}
export const violetButtonDefinition: {
	name: string;
	template: ViewTemplate<VioletButton, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetCalendarDefinition: {
	name: string;
	template: ViewTemplate<VioletCalendar, any>;
	styles: ElementStyles;
}
export const violetCardDefinition: {
	name: string;
	template: ViewTemplate<VioletCard, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetCarouselDefinition: {
	name: string;
	template: ViewTemplate<VioletCarousel, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetChatComposerDefinition: {
	name: string;
	template: ViewTemplate<VioletChatComposer, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetChatSuggestionsDefinition: {
	name: string;
	template: ViewTemplate<VioletChatSuggestions, any>;
	styles: ElementStyles;
}
export const violetCheckboxDefinition: {
	name: string;
	template: ViewTemplate<VioletCheckbox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetCollectionStateDefinition: {
	name: string;
	template: ViewTemplate<VioletCollectionState, any>;
	styles: ElementStyles;
}
export const violetColorPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletColorPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetColorPickerExtensions: FASTElementExtension[];
export const violetColorSwatchDefinition: {
	name: string;
	template: ViewTemplate<VioletColorSwatch, any>;
	styles: ElementStyles;
}
export const violetComboboxDefinition: {
	name: string;
	template: ViewTemplate<VioletCombobox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetConfirmDialogDefinition: {
	name: string;
	template: ViewTemplate<VioletConfirmDialog, any>;
	styles: ElementStyles;
}
export const violetConversationThreadDefinition: {
	name: string;
	template: ViewTemplate<VioletConversationThread, any>;
	styles: ElementStyles;
}
export const violetDataGridAttachmentCellDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridAttachmentCell, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGrid, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridMultiPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridMultiPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridPersonaPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridPersonaPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridPillSelectDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridPillSelect, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridRatingDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridRating, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDataGridReferencePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridReferencePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDatePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDatePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDatePickerExtensions: FASTElementExtension[];
export const violetDateRangePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDateRangePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDateRangePickerExtensions: FASTElementExtension[];
export const violetDialogDefinition: {
	name: string;
	template: ViewTemplate<VioletDialog, any>;
	styles: ElementStyles;
}
export const violetDividerDefinition: {
	name: string;
	template: ViewTemplate<VioletDivider, any>;
	styles: ElementStyles;
}
export const violetEmptyStateDefinition: {
	name: string;
	template: ViewTemplate<VioletEmptyState, any>;
	styles: ElementStyles;
}
export const violetErrorNoticeDefinition: {
	name: string;
	template: ViewTemplate<VioletErrorNotice, any>;
	styles: ElementStyles;
}
export const violetFileExplorerDefinition: {
	name: string;
	template: ViewTemplate<VioletFileExplorer, any>;
	styles: ElementStyles;
}
export const violetFileUploadDefinition: {
	name: string;
	template: ViewTemplate<VioletFileUpload, any>;
	styles: ElementStyles;
}
export const violetFileUploadExtensions: FASTElementExtension[];
export const violetGanttDefinition: {
	name: string;
	template: ViewTemplate<VioletGantt, any>;
	styles: ElementStyles;
}
export const violetIconButtonDefinition: {
	name: string;
	template: ViewTemplate<VioletIconButton, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetIconDefinition: {
	name: string;
	template: ViewTemplate<VioletIcon, any>;
	styles: ElementStyles;
}
export const violetImageDefinition: {
	name: string;
	template: ViewTemplate<VioletImage, any>;
	styles: ElementStyles;
}
export const violetListboxDefinition: {
	name: string;
	template: ViewTemplate<VioletListbox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetListboxExtensions: FASTElementExtension[];
export const violetMenuDefinition: {
	name: string;
	template: ViewTemplate<VioletMenu, any>;
	styles: ElementStyles;
}
export const violetMenuItemDefinition: {
	name: string;
	template: ViewTemplate<VioletMenuItem, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetMessageDefinition: {
	name: string;
	template: ViewTemplate<VioletMessage, any>;
	styles: ElementStyles;
}
export const violetMessageMediaDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageMedia, any>;
	styles: ElementStyles;
}
export const violetMessageStatusDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageStatus, any>;
	styles: ElementStyles;
}
export const violetMessageTextDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageText, any>;
	styles: ElementStyles;
}
export const violetOptionDefinition: {
	name: string;
	template: ViewTemplate<VioletOption, any>;
	styles: ElementStyles;
}
export const violetOptionExtensions: FASTElementExtension[];
export const violetOptionGroupDefinition: {
	name: string;
	template: ViewTemplate<VioletOptionGroup, any>;
	styles: ElementStyles;
}
export const violetPaginationDefinition: {
	name: string;
	template: ViewTemplate<VioletPagination, any>;
	styles: ElementStyles;
}
export const violetPersonaDefinition: {
	name: string;
	template: ViewTemplate<VioletPersona, any>;
	styles: ElementStyles;
}
export const violetPlanStepsDefinition: {
	name: string;
	template: ViewTemplate<VioletPlanSteps, any>;
	styles: ElementStyles;
}
export const violetPopoverDefinition: {
	name: string;
	template: ViewTemplate<VioletPopover, any>;
	styles: ElementStyles;
}
export const violetProgressDefinition: {
	name: string;
	template: ViewTemplate<VioletProgress, any>;
	styles: ElementStyles;
}
export const violetRadioDefinition: {
	name: string;
	template: ViewTemplate<VioletRadio, any>;
	styles: ElementStyles;
}
export const violetRadioGroupDefinition: {
	name: string;
	template: ViewTemplate<VioletRadioGroup, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetRangeSliderDefinition: {
	name: string;
	template: ViewTemplate<VioletRangeSlider, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetReasoningBlockDefinition: {
	name: string;
	template: ViewTemplate<VioletReasoningBlock, any>;
	styles: ElementStyles;
}
export const violetSegmentDefinition: {
	name: string;
	template: ViewTemplate<VioletSegment, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetSegmentedControlDefinition: {
	name: string;
	template: ViewTemplate<VioletSegmentedControl, any>;
	styles: ElementStyles;
}
export const violetSelectDefinition: {
	name: string;
	template: ViewTemplate<VioletSelect, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetSelectExtensions: FASTElementExtension[];
export const violetSkeletonDefinition: {
	name: string;
	template: ViewTemplate<VioletSkeleton, any>;
	styles: ElementStyles;
}
export const violetSliderDefinition: {
	name: string;
	template: ViewTemplate<VioletSlider, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetSnackbarDefinition: {
	name: string;
	template: ViewTemplate<VioletSnackbar, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetSourceCitationDefinition: {
	name: string;
	template: ViewTemplate<VioletSourceCitation, any>;
	styles: ElementStyles;
}
export const violetSpinnerDefinition: {
	name: string;
	template: ViewTemplate<VioletSpinner, any>;
	styles: ElementStyles;
}
export const violetSwitchDefinition: {
	name: string;
	template: ViewTemplate<VioletSwitch, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetTabDefinition: {
	name: string;
	template: ViewTemplate<VioletTab, any>;
	styles: ElementStyles;
}
export const violetTabPanelDefinition: {
	name: string;
	template: ViewTemplate<VioletTabPanel, any>;
	styles: ElementStyles;
}
export const violetTabsDefinition: {
	name: string;
	template: ViewTemplate<VioletTabs, any>;
	styles: ElementStyles;
}
export const violetTaskStatusDefinition: {
	name: string;
	template: ViewTemplate<VioletTaskStatus, any>;
	styles: ElementStyles;
}
export const violetTeachingTipDefinition: {
	name: string;
	template: ViewTemplate<VioletTeachingTip, any>;
	styles: ElementStyles;
}
export const violetTextAreaDefinition: {
	name: string;
	template: ViewTemplate<VioletTextArea, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetTextDefinition: {
	name: string;
	template: ViewTemplate<VioletText, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetTextFieldDefinition: {
	name: string;
	template: ViewTemplate<VioletTextField, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetThemeBuiltInSet: {
	readonly defaultPreset: 'light';
	readonly presets: { readonly light: readonly [{ readonly id: 'color.accent.background'; readonly value: '#dfecf4'; }, { readonly id: 'color.accent.text'; readonly value: '#1b5f80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#181b1a'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#2f383e'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#262e33'; }, { readonly id: 'color.action.primary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(24, 27, 26, 0.07)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(24, 27, 26, 0.11)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(24, 27, 26, 0.15)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#181b1a'; }, { readonly id: 'color.border.strong'; readonly value: '#6b7d6e'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(24, 27, 26, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#c0daeb'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(27, 95, 128, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#1b5f80'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(24, 27, 26, 0.05)'; }, { readonly id: 'color.field.border'; readonly value: '#869089'; }, { readonly id: 'color.field.border.focus'; readonly value: '#28769e'; }, { readonly id: 'color.field.border.hover'; readonly value: '#48534b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#c42a1a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#5e6460'; }, { readonly id: 'color.field.text'; readonly value: '#181b1a'; }, { readonly id: 'color.focus.ring'; readonly value: '#28769e'; }, { readonly id: 'color.state.danger.background'; readonly value: '#f7e4df'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.success.background'; readonly value: '#dfeae3'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.success.text'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.warning.background'; readonly value: '#f3e8d2'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#92400e'; }, { readonly id: 'color.surface.card'; readonly value: '#f8f9f3'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#f4f0ea'; }, { readonly id: 'color.surface.pressed'; readonly value: '#d8dcd6'; }, { readonly id: 'color.surface.selected'; readonly value: '#dfecf4'; }, { readonly id: 'color.surface.subtle'; readonly value: '#e9e5de'; }, { readonly id: 'color.text.muted'; readonly value: '#5e6460'; }, { readonly id: 'color.text.primary'; readonly value: '#181b1a'; }, { readonly id: 'color.text.secondary'; readonly value: '#48534b'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.06), 0 1px 2px rgba(24, 27, 26, 0.06), 0 4px 10px -2px rgba(24, 27, 26, 0.06)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.05), 0 1px 2px rgba(24, 27, 26, 0.10)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.1)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly dark: readonly [{ readonly id: 'color.accent.background'; readonly value: '#162832'; }, { readonly id: 'color.accent.text'; readonly value: '#a1d4f3'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#d8dcd6'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#bec6bd'; }, { readonly id: 'color.action.primary.text'; readonly value: '#141515'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(244, 240, 234, 0.09)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(244, 240, 234, 0.13)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(244, 240, 234, 0.17)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.border.strong'; readonly value: '#999e9b'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(244, 240, 234, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#162832'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(61, 146, 191, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#a1d4f3'; }, { readonly id: 'color.field.background'; readonly value: 'rgba(0, 0, 0, 0.26)'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(244, 240, 234, 0.06)'; }, { readonly id: 'color.field.border'; readonly value: '#767b78'; }, { readonly id: 'color.field.border.focus'; readonly value: '#3d92bf'; }, { readonly id: 'color.field.border.hover'; readonly value: '#999e9b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#ff897a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#999e9b'; }, { readonly id: 'color.field.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.focus.ring'; readonly value: '#3d92bf'; }, { readonly id: 'color.state.danger.background'; readonly value: '#3d211d'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#ff897a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#ffab99'; }, { readonly id: 'color.state.success.background'; readonly value: '#1b2823'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.success.text'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.warning.background'; readonly value: '#3a2b18'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#f3d6a3'; }, { readonly id: 'color.surface.card'; readonly value: '#1b1c1c'; }, { readonly id: 'color.surface.floating'; readonly value: '#252727'; }, { readonly id: 'color.surface.highlight'; readonly value: '#333333'; }, { readonly id: 'color.surface.page'; readonly value: '#141515'; }, { readonly id: 'color.surface.pressed'; readonly value: 'rgba(244, 240, 234, 0.14)'; }, { readonly id: 'color.surface.selected'; readonly value: '#162832'; }, { readonly id: 'color.surface.subtle'; readonly value: '#202222'; }, { readonly id: 'color.text.muted'; readonly value: '#999e9b'; }, { readonly id: 'color.text.primary'; readonly value: '#f4f0ea'; }, { readonly id: 'color.text.secondary'; readonly value: '#CCCCCC'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.32), 0 6px 14px -2px rgba(0, 0, 0, 0.30)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.40)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.13), 0 6px 16px -2px rgba(0, 0, 0, 0.45), 0 22px 48px -8px rgba(0, 0, 0, 0.60)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.28)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast": readonly [{ readonly id: 'color.accent.background'; readonly value: '#ffffff'; }, { readonly id: 'color.accent.text'; readonly value: '#004A80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#A30000'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#8A0000'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#700000'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#333333'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#4D4D4D'; }, { readonly id: 'color.action.primary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#E6E6E6'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#000000'; }, { readonly id: 'color.border.strong'; readonly value: '#000000'; }, { readonly id: 'color.border.subtle'; readonly value: '#595959'; }, { readonly id: 'color.control.selected.background'; readonly value: '#E0E0E0'; }, { readonly id: 'color.control.selected.border'; readonly value: '#000000'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#000000'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#F2F2F2'; }, { readonly id: 'color.field.border'; readonly value: '#595959'; }, { readonly id: 'color.field.border.focus'; readonly value: '#000000'; }, { readonly id: 'color.field.border.hover'; readonly value: '#000000'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#A30000'; }, { readonly id: 'color.field.placeholder'; readonly value: '#3D3D3D'; }, { readonly id: 'color.field.text'; readonly value: '#000000'; }, { readonly id: 'color.focus.ring'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.border'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.text'; readonly value: '#A30000'; }, { readonly id: 'color.state.success.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.success.border'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.text'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.warning.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.warning.border'; readonly value: '#6B3200'; }, { readonly id: 'color.state.warning.text'; readonly value: '#6B3200'; }, { readonly id: 'color.surface.card'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.pressed'; readonly value: '#E6E6E6'; }, { readonly id: 'color.surface.selected'; readonly value: '#E0E0E0'; }, { readonly id: 'color.surface.subtle'; readonly value: '#F2F2F2'; }, { readonly id: 'color.text.muted'; readonly value: '#3D3D3D'; }, { readonly id: 'color.text.primary'; readonly value: '#000000'; }, { readonly id: 'color.text.secondary'; readonly value: '#1F1F1F'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #000000'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #000000'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast-dark": readonly [{ readonly id: 'color.accent.background'; readonly value: '#000000'; }, { readonly id: 'color.accent.text'; readonly value: '#8FC8FF'; }, { readonly id: 'color.action.danger.background'; readonly value: '#FF8A80'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#FFA399'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#FFBDB5'; }, { readonly id: 'color.action.danger.text'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#B3B3B3'; }, { readonly id: 'color.action.primary.text'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#1A1A1A'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#333333'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.border.strong'; readonly value: '#ffffff'; }, { readonly id: 'color.border.subtle'; readonly value: '#A6A6A6'; }, { readonly id: 'color.control.selected.background'; readonly value: '#1F1F1F'; }, { readonly id: 'color.control.selected.border'; readonly value: '#ffffff'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background'; readonly value: '#000000'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#1A1A1A'; }, { readonly id: 'color.field.border'; readonly value: '#A6A6A6'; }, { readonly id: 'color.field.border.focus'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.hover'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#FF8A80'; }, { readonly id: 'color.field.placeholder'; readonly value: '#CCCCCC'; }, { readonly id: 'color.field.text'; readonly value: '#ffffff'; }, { readonly id: 'color.focus.ring'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.background'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.border'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.text'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.success.background'; readonly value: '#000000'; }, { readonly id: 'color.state.success.border'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.text'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.warning.background'; readonly value: '#000000'; }, { readonly id: 'color.state.warning.border'; readonly value: '#FFC25C'; }, { readonly id: 'color.state.warning.text'; readonly value: '#FFC25C'; }, { readonly id: 'color.surface.card'; readonly value: '#000000'; }, { readonly id: 'color.surface.floating'; readonly value: '#000000'; }, { readonly id: 'color.surface.highlight'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.page'; readonly value: '#000000'; }, { readonly id: 'color.surface.pressed'; readonly value: '#1A1A1A'; }, { readonly id: 'color.surface.selected'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.subtle'; readonly value: '#0D0D0D'; }, { readonly id: 'color.text.muted'; readonly value: '#CCCCCC'; }, { readonly id: 'color.text.primary'; readonly value: '#ffffff'; }, { readonly id: 'color.text.secondary'; readonly value: '#E6E6E6'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #ffffff'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #ffffff'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; };
}
export const violetThemeCssText: string;
export const violetThemeDeclarations: string;
export const violetThemeDeclarationsByPreset: {
	readonly light: string;
	readonly dark: string;
	readonly "high-contrast": string;
	readonly "high-contrast-dark": string;
}
export const violetThemeDefinition: {
	name: string;
	template: ViewTemplate<VioletTheme, any>;
	styles: ElementStyles;
}
export const violetThemePresets: readonly ['light', 'dark', 'high-contrast', 'high-contrast-dark'];
export const violetTimePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletTimePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetTimePickerExtensions: FASTElementExtension[];
export const violetToastDefinition: {
	name: string;
	template: ViewTemplate<VioletToast, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export function violetTokenProperty(id: string): string;
export const violetToolCallCardDefinition: {
	name: string;
	template: ViewTemplate<VioletToolCallCard, any>;
	styles: ElementStyles;
}
export const violetToolResultCardDefinition: {
	name: string;
	template: ViewTemplate<VioletToolResultCard, any>;
	styles: ElementStyles;
}
export const violetTooltipDefinition: {
	name: string;
	template: ViewTemplate<VioletTooltip, any>;
	styles: ElementStyles;
}
export const violetTreeDefinition: {
	name: string;
	template: ViewTemplate<VioletTree, any>;
	styles: ElementStyles;
}
export const violetTreeItemDefinition: {
	name: string;
	template: ViewTemplate<VioletTreeItem, any>;
	styles: ElementStyles;
}
export const violetUndoNoticeDefinition: {
	name: string;
	template: ViewTemplate<VioletUndoNotice, any>;
	styles: ElementStyles;
}
```

## `./accordion`

```ts
export class VioletAccordion extends FASTElement {
	constructor();
	slottedItems: HTMLElement[];
	expandMode: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleSlotChange(): void;
	handleToggleRequest(event: CustomEvent<{ expanded: boolean; }>): void;
	handleItemChange(event: Event): true;
	handleKeydown(event: KeyboardEvent): boolean;
}
export const violetAccordionDefinition: {
	name: string;
	template: ViewTemplate<VioletAccordion, any>;
	styles: ElementStyles;
}
```

## `./accordion-item`

```ts
export class VioletAccordionItem extends FASTElement {
	constructor();
	expanded: boolean;
	disabled: boolean;
	headingLevel: number;
	readonly panelId: string;
	readonly buttonId: string;
	focusTrigger(): void;
	handleTriggerClick(): void;
}
export const violetAccordionItemDefinition: {
	name: string;
	template: ViewTemplate<VioletAccordionItem, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./accordion-item/define`

```ts
export function defineVioletAccordionItem(registry?: CustomElementRegistry): Promise<void>;
```

## `./accordion/define`

```ts
export function defineVioletAccordion(registry?: CustomElementRegistry): Promise<void>;
```

## `./alert`

```ts
export class VioletAlert extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasActions: boolean;
	hasSingleAction: boolean;
	hasIcon: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	connectedCallback(): void;
	get showLeading(): boolean;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
	get defaultIconTemplate(): ViewTemplate<any, any>;
	handleTitleSlotChange(): void;
	handleActionsSlotChange(): void;
	handleIconSlotChange(): void;
	handleDismiss(): void;
}
export type VioletAlertAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletAlertTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export const violetAlertDefinition: {
	name: string;
	template: ViewTemplate<VioletAlert, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./alert/define`

```ts
export function defineVioletAlert(registry?: CustomElementRegistry): Promise<void>;
```

## `./approval-card`

```ts
export class VioletApprovalCard extends FASTElement {
	constructor();
	state: string;
	hasSummary: boolean;
	hasDetail: boolean;
	connectedCallback(): void;
	handleApprove(): void;
	handleDeny(): void;
	handleSummarySlotChange(): void;
	handleDetailSlotChange(): void;
}
export type VioletApprovalState = 'pending' | 'approved' | 'denied';
export const violetApprovalCardDefinition: {
	name: string;
	template: ViewTemplate<VioletApprovalCard, any>;
	styles: ElementStyles;
}
```

## `./approval-card/define`

```ts
export function defineVioletApprovalCard(registry?: CustomElementRegistry): Promise<void>;
```

## `./badge`

```ts
export class VioletBadge extends FASTElement {
	constructor();
	appearance: VioletBadgeAppearance;
	color: VioletBadgeColor;
	size: VioletBadgeSize;
	decorative: boolean;
	icon: string;
	label: string;
	connectedCallback(): void;
	decorativeChanged(): void;
	labelChanged(): void;
}
export type VioletBadgeAppearance = 'filled' | 'outline' | 'subtle';
export type VioletBadgeColor = 'success' | 'warning' | 'danger' | 'neutral' | 'accent';
export type VioletBadgeSize = 'sm' | 'md' | 'lg';
export const violetBadgeDefinition: {
	name: string;
	template: ViewTemplate<VioletBadge, any>;
	styles: ElementStyles;
}
```

## `./badge/define`

```ts
export function defineVioletBadge(registry?: CustomElementRegistry): Promise<void>;
```

## `./breadcrumb`

```ts
export class VioletBreadcrumb extends FASTElement {
	constructor();
	items: VioletBreadcrumbItem[];
	label: string;
	connectedCallback(): void;
	handleSlotChange(): void;
	labelChanged(): void;
}
export const violetBreadcrumbDefinition: {
	name: string;
	template: ViewTemplate<VioletBreadcrumb, any>;
	styles: ElementStyles;
}
```

## `./breadcrumb-item`

```ts
export class VioletBreadcrumbItem extends FASTElement {
	constructor();
	href: string;
	current: boolean;
	connectedCallback(): void;
	currentChanged(): void;
}
export const violetBreadcrumbItemDefinition: {
	name: string;
	template: ViewTemplate<VioletBreadcrumbItem, any>;
	styles: ElementStyles;
}
```

## `./breadcrumb-item/define`

```ts
export function defineVioletBreadcrumbItem(registry?: CustomElementRegistry): Promise<void>;
```

## `./breadcrumb/define`

```ts
export function defineVioletBreadcrumb(registry?: CustomElementRegistry): Promise<void>;
```

## `./button`

```ts
export class VioletButton extends FASTElement {
	constructor();
	appearance: VioletButtonAppearance;
	type: 'button' | 'submit' | 'reset';
	disabled: boolean;
	ariaLabel: string;
	ariaLabelledby: string | null;
	ariaDescribedby: string | null;
	ariaErrormessage: string | null;
	ariaControls: string | null;
	ariaDescription: string | null;
	ariaExpanded: string | null;
	ariaHasPopup: string | null;
	ariaKeyShortcuts: string | null;
	ariaPressed: string | null;
	connectedCallback(): void;
}
export type VioletButtonAppearance = 'danger' | 'primary' | 'secondary' | 'quiet' | 'transparent';
export const violetButtonDefinition: {
	name: string;
	template: ViewTemplate<VioletButton, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./button/define`

```ts
export function defineVioletButton(registry?: CustomElementRegistry): Promise<void>;
```

## `./calendar`

```ts
export class VioletCalendar extends FASTElement {
	constructor();
	monthDate: Date;
	focusedDate: string;
	weekStartDay: number;
	selectionMode: VioletCalendarSelectionMode;
	locale: string;
	value: string;
	start: string;
	end: string;
	min: string;
	max: string;
	disabled: boolean;
	disabledDates: ((iso: string) => boolean) | null;
	connectedCallback(): void;
	get resolvedLocale(): string;
	get resolvedWeekStartDay(): number;
	get weekdayLabels(): Array<{ short: string; long: string; }>;
	get monthLabel(): string;
	get weeks(): VioletCalendarCell[][];
	valueChanged(): void;
	startChanged(): void;
	endChanged(): void;
	selectionModeChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	disabledDatesChanged(): void;
	localeChanged(): void;
	showPreviousMonth(): void;
	showNextMonth(): void;
	handleDayFocus(iso: string): void;
	handleDayFocusEvent(event: Event): void;
	handleGridFocusIn(event: Event): void;
	handleDaySelect(iso: string): void;
	handleDaySelectEvent(event: Event): void;
	handleGridClick(event: Event): void;
	handleGridKeydown(event: KeyboardEvent): boolean;
}
export type VioletCalendarSelectionMode = 'single' | 'range';
export const violetCalendarDefinition: {
	name: string;
	template: ViewTemplate<VioletCalendar, any>;
	styles: ElementStyles;
}
```

## `./calendar/define`

```ts
export function defineVioletCalendar(registry?: CustomElementRegistry): Promise<void>;
```

## `./card`

```ts
export class VioletCard extends FASTElement {
	constructor();
	hasHeader: boolean;
	hasFooter: boolean;
	padding: string;
	appearance: string;
	interactive: boolean;
	orientation: string;
	connectedCallback(): void;
	interactiveChanged(): void;
	handleHeaderSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletCardAppearance = 'filled' | 'outline' | 'subtle';
export type VioletCardOrientation = 'vertical' | 'horizontal';
export type VioletCardPadding = 'none' | 'small' | 'medium' | 'large';
export const violetCardDefinition: {
	name: string;
	template: ViewTemplate<VioletCard, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./card/define`

```ts
export function defineVioletCard(registry?: CustomElementRegistry): Promise<void>;
```

## `./carousel`

```ts
export class VioletCarousel extends FASTElement {
	constructor();
	slideCount: number;
	slides: VioletCarouselSlide[];
	appearance: 'framed' | 'plain';
	label: string;
	activeIndex: number;
	slidesPerView: number;
	loop: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	activeIndexChanged(): void;
	slidesPerViewChanged(): void;
	handleSlidesSlotChange(): void;
	handleViewportScroll(): void;
	handleViewportScrollEnd(): void;
	handleViewportKeydown(event: KeyboardEvent): boolean;
	goTo(index: number): void;
	next(): void;
	previous(): void;
	get canGoPrevious(): boolean;
	get canGoNext(): boolean;
	get currentSlideStatus(): string;
}
export const violetCarouselDefinition: {
	name: string;
	template: ViewTemplate<VioletCarousel, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./carousel/define`

```ts
export function defineVioletCarousel(registry?: CustomElementRegistry): Promise<void>;
```

## `./chat-composer`

```ts
export class VioletChatComposer extends FASTElement {
	constructor();
	status: string;
	placeholder: string;
	label: string;
	disabled: boolean;
	value: string;
	hasInput: boolean;
	hasActions: boolean;
	hasFooter: boolean;
	connectedCallback(): void;
	get textAreaField(): VioletTextArea | null;
	get textareaEl(): HTMLTextAreaElement | null;
	get canSubmit(): boolean;
	handleKeydown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleFieldChange(event: Event): true;
	handleSubmit(): void;
	handleStop(): void;
	handleActionsSlotChange(): void;
	handleFooterSlotChange(): void;
	valueChanged(): void;
	syncInputState(): void;
	syncTextareaHeight(): void;
}
export type VioletChatComposerStatus = 'ready' | 'submitted' | 'streaming' | 'error';
export const violetChatComposerDefinition: {
	name: string;
	template: ViewTemplate<VioletChatComposer, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./chat-composer/define`

```ts
export function defineVioletChatComposer(registry?: CustomElementRegistry): Promise<void>;
```

## `./chat-suggestions`

```ts
export class VioletChatSuggestions extends FASTElement {
	constructor();
	orientation: string;
	connectedCallback(): void;
	handleClick(event: Event): void;
	handleKeydown(event: KeyboardEvent): boolean;
	ensureChipRoles(): void;
}
export const violetChatSuggestionsDefinition: {
	name: string;
	template: ViewTemplate<VioletChatSuggestions, any>;
	styles: ElementStyles;
}
```

## `./chat-suggestions/define`

```ts
export function defineVioletChatSuggestions(registry?: CustomElementRegistry): Promise<void>;
```

## `./checkbox`

```ts
export class VioletCheckbox extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	indeterminate: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleChange(event: Event): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get explicitAriaLabel(): string | null;
	get controlAriaLabel(): string | null;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	checkedChanged(): void;
	indeterminateChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	requiredChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
}
export const violetCheckboxDefinition: {
	name: string;
	template: ViewTemplate<VioletCheckbox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./checkbox/define`

```ts
export function defineVioletCheckbox(registry?: CustomElementRegistry): Promise<void>;
```

## `./collection-state`

```ts
export class VioletCollectionState extends FASTElement {
	constructor();
	state: VioletCollectionStateValue;
	loadingLabel: string;
	emptyHeading: string;
	emptyMessage: string;
	errorHeading: string;
	errorMessage: string;
	suggestion: string;
	retryable: boolean;
	retryLabel: string;
	busy: boolean;
	get current(): VioletCollectionStateValue;
	handleRetry(event: Event): void;
}
export type VioletCollectionStateValue = 'ready' | 'error' | 'loading' | 'empty';
export const violetCollectionStateDefinition: {
	name: string;
	template: ViewTemplate<VioletCollectionState, any>;
	styles: ElementStyles;
}
```

## `./collection-state/define`

```ts
export function defineVioletCollectionState(registry?: CustomElementRegistry): Promise<void>;
```

## `./color-picker`

```ts
export class VioletColorPicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly labelId: string;
	readonly triggerId: string;
	readonly valueId: string;
	readonly metaId: string;
	readonly panelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly hexInputId: string;
	readonly hexHintId: string;
	readonly hueInputId: string;
	readonly saturationInputId: string;
	readonly lightnessInputId: string;
	open: boolean;
	hue: number;
	saturation: number;
	lightness: number;
	hexDraft: string;
	validationInvalid: boolean;
	label: string;
	value: string;
	name: string;
	supportingText: string;
	errorText: string;
	disabled: boolean;
	required: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	openChanged(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get presets(): string[];
	get currentDisplayColor(): string;
	get currentSelectedColor(): string;
	get displayErrorText(): string;
	get describedBy(): string;
	get labelledBy(): string;
	get panelLabel(): string;
	get panelTitleText(): string;
	get controlShellClass(): string;
	get panelClass(): string;
	get expandedText(): string;
	get ariaInvalidText(): string;
	get isInvalid(): boolean;
	get swatchSize(): 'sm' | 'md' | 'lg';
	get triggerValueClass(): string;
	get triggerValueText(): string;
	get triggerMetaText(): string;
	get saturationTrackStyle(): string;
	get lightnessTrackStyle(): string;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	toggleOpen(): void;
	close(): void;
	handleToggle(event: ToggleEvent): void;
	handleHexInput(event: Event): void;
	handleInput(event: Event): void;
	handleHexCommit(event: Event): void;
	handleCommit(event: Event): void;
	handleChannelInput(channel: 'h' | 's' | 'l', event: Event): void;
	handleChannelCommit(channel: 'h' | 's' | 'l', event: Event): void;
	handleHueInput(event: Event): void;
	handleHueCommit(event: Event): void;
	handleSaturationInput(event: Event): void;
	handleSaturationCommit(event: Event): void;
	handleLightnessInput(event: Event): void;
	handleLightnessCommit(event: Event): void;
	applyPreset(color: string): void;
	presetAriaLabel(color: string): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletColorPickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletColorPickerSize = 'compact' | 'natural' | 'comfortable';
export const violetColorPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletColorPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetColorPickerExtensions: FASTElementExtension[];
```

## `./color-picker/define`

```ts
export function defineVioletColorPicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./color-swatch`

```ts
export class VioletColorSwatch extends FASTElement {
	constructor();
	value: string;
	label: string;
	decorative: boolean;
	shape: VioletColorSwatchShape;
	size: VioletColorSwatchSize;
	get normalizedValue(): string;
	get ariaLabel(): string;
}
export type VioletColorSwatchShape = 'square' | 'circle';
export type VioletColorSwatchSize = 'sm' | 'md' | 'lg' | 'compact' | 'natural' | 'comfortable';
export const violetColorSwatchDefinition: {
	name: string;
	template: ViewTemplate<VioletColorSwatch, any>;
	styles: ElementStyles;
}
```

## `./color-swatch/define`

```ts
export function defineVioletColorSwatch(registry?: CustomElementRegistry): Promise<void>;
```

## `./combobox`

```ts
export class VioletCombobox extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	activeValue: string;
	selectedOptionValue: string;
	label: string;
	placeholder: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	openOnFocus: boolean;
	readonly inputId: string;
	readonly labelId: string;
	readonly listboxId: string;
	readonly supportingId: string;
	readonly errorId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	get visibleOptions(): VioletOption[];
	get activeOptionId(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	handleInputFocus(): void;
	handleControlClick(): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleKeydown(event: KeyboardEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	valueChanged(): void;
	activeValueChanged(): void;
	selectedOptionValueChanged(): void;
	requiredChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	openChanged(): void;
	show(): void;
	hide(commitSelection: boolean): void;
	selectValue(nextValue: string): void;
}
export const violetComboboxDefinition: {
	name: string;
	template: ViewTemplate<VioletCombobox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./combobox/define`

```ts
export function defineVioletCombobox(registry?: CustomElementRegistry): Promise<void>;
```

## `./confirm-dialog`

```ts
export class VioletConfirmDialog extends FASTElement {
	constructor();
	open: boolean;
	heading: string;
	message: string;
	confirmLabel: string;
	cancelLabel: string;
	destructive: boolean;
	busy: boolean;
	errorMessage: string;
	returnFocusTo: HTMLElement | null;
	show(): void;
	hide(): void;
	openChanged(): void;
	disconnectedCallback(): void;
	handleOpenChange(event: CustomEvent<{ open: boolean; reason?: string; }>): void;
	handleRequestClose(event: Event): boolean;
	handleCancel(): void;
	handleConfirm(): void;
}
export const violetConfirmDialogDefinition: {
	name: string;
	template: ViewTemplate<VioletConfirmDialog, any>;
	styles: ElementStyles;
}
```

## `./confirm-dialog/define`

```ts
export function defineVioletConfirmDialog(registry?: CustomElementRegistry): Promise<void>;
```

## `./conversation-thread`

```ts
export class VioletConversationThread extends FASTElement {
	constructor();
	busy: boolean;
	empty: boolean;
	isOverflowing: boolean;
	userScrolledAway: boolean;
	connectedCallback(): void;
	scrollToBottom(): void;
	cancelAutoScroll(): boolean;
	handleScroll(_event: Event): void;
	disconnectedCallback(): void;
}
export const violetConversationThreadDefinition: {
	name: string;
	template: ViewTemplate<VioletConversationThread, any>;
	styles: ElementStyles;
}
```

## `./conversation-thread/define`

```ts
export function defineVioletConversationThread(registry?: CustomElementRegistry): Promise<void>;
```

## `./custom-elements.json`

File: `./custom-elements.json`

## `./data-grid`

```ts
export class VioletDataGrid extends FASTElement {
	constructor();
	selectionMode: VioletDataGridSelectionMode;
	selectionLabel: string | null;
	stickyHeader: boolean;
	busy: boolean;
	virtualize: boolean;
	density: VioletDataGridDensity;
	focusMode: VioletDataGridFocusMode;
	noFill: boolean;
	sortMode: VioletDataGridSortMode;
	columns: VioletDataGridColumn<unknown>[];
	columnWidths: Record<string, string>;
	rows: VioletDataGridRow<unknown>[];
	showFilter: boolean;
	sort: VioletDataGridSort | null;
	filterState: VioletDataGridFilterState;
	selectedRowIds: string[];
	presentedColumns: VioletPresentedColumn<unknown>[];
	renderedColumns: VioletPresentedColumn<unknown>[];
	horizontalPaddingStart: number;
	horizontalPaddingEnd: number;
	presentedRows: VioletPresentedRow<unknown>[];
	renderedRows: VioletRenderedRow[];
	activeCell: VioletDataGridCellLocation | null;
	cellSelection: VioletDataGridCellRange | null;
	editingCell: VioletDataGridCellLocation | null;
	editingValue: string;
	editingError: string;
	editAnnouncement: string;
	fillAnnouncement: string;
	fillPreview: VioletDataGridCellRange | null;
	estimatedRowHeight: number;
	overscanCount: number;
	virtualPaddingStart: number;
	virtualPaddingEnd: number;
	virtualTotalSize: number;
	hasToolbarSlotContent: boolean;
	headerFocusColumnId: string | null;
	headerFocusSelection: boolean;
	hostAriaLabel: string | null;
	focusedSelectionRowId: string | null;
	rowModeFocusRowId: string | null;
	rowModeFocusColumnId: string | null;
	rowModeMountedRowId: string | null;
	rovingCellMounted: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	selectionModeChanged(): void;
	stickyHeaderChanged(): void;
	busyChanged(): void;
	virtualizeChanged(): void;
	focusModeChanged(): void;
	noFillChanged(): void;
	sortModeChanged(): void;
	columnsChanged(): void;
	columnWidthsChanged(): void;
	rowsChanged(): void;
	showFilterChanged(): void;
	sortChanged(): void;
	selectedRowIdsChanged(): void;
	activeCellChanged(): void;
	focusedSelectionRowIdChanged(): void;
	cellSelectionChanged(): void;
	editingCellChanged(): void;
	fillPreviewChanged(): void;
	estimatedRowHeightChanged(): void;
	densityChanged(): void;
	overscanCountChanged(): void;
	get hasRows(): boolean;
	get columnSpan(): number;
	get logicalRowCount(): number;
	get logicalColumnCount(): number;
	get selectionHeaderId(): string;
	columnHeaderIdFor(columnId: string): string;
	get filterQuery(): string;
	get showsBuiltInFilter(): boolean;
	get shouldShowToolbar(): boolean;
	get activeCellLabelId(): string;
	get activeCellDescribeId(): string;
	get activeCellDescribeText(): string;
	columnAriaColIndexFor(columnId: string): number;
	isSelectionCellActive(rowId: string): boolean;
	get hasSelectAllHeaderControl(): boolean;
	get selectionHeaderCellTabIndex(): string | null;
	get selectAllTabIndex(): string;
	focus(options?: FocusOptions): void;
	get scrollContainerTabIndex(): string;
	selectionCellTabIndexFor(rowId: string): string | null;
	cellTabIndexFor(rowId: string, columnId: string): string | null;
	cellAriaSelectedFor(cell: VioletPresentedCell): string | null;
	cellAriaDescribedByFor(cell: VioletPresentedCell): string | null;
	rowSelectionControlTabIndexFor(rowId: string): number;
	cellCheckboxTabIndexFor(rowId: string, columnId: string): number;
	get activeCellDescription(): string;
	get rowSummary(): string;
	get selectionHeaderLabel(): string;
	get selectionControlName(): string;
	get allRowsSelected(): boolean;
	get partiallySelected(): boolean;
	sortStateFor(columnId: string): string;
	sortDirectionFor(columnId: string): string;
	isSortedColumn(columnId: string): boolean;
	sortIconNameFor(columnId: string): string;
	isRowSelected(rowId: string): boolean;
	selectionLabelFor(rowId: string, rowLabel?: string): string;
	handleToolbarSlotChange(event: Event): void;
	handleFilterInput(event: Event): void;
	handleSelectionControlPointerDown(event: PointerEvent): void;
	handleSelectionControlClick(event: Event): void;
	handleToggleAllCheckboxClick(event: Event): void;
	handleRowCheckboxClick(rowId: string, event: Event): void;
	handleCellCheckboxClick(rowId: string, columnId: string, event: Event): void;
	handleGridFocus(event?: FocusEvent): void;
	handleGridFocusIn(event: FocusEvent): void;
	handleGridKeydown(event: KeyboardEvent): boolean;
	handleGridClick(event: Event): boolean;
	handleGridDoubleClick(event: MouseEvent): boolean;
	handleGridPointerDown(event: PointerEvent): boolean;
	handleGridPointerMove(event: PointerEvent): void;
	handleGridPointerUp(event: PointerEvent): void;
	handleGridPointerCancel(event: PointerEvent): void;
	handleGridInput(event: Event): void;
	handleGridChange(event: Event): void;
	handleGridPaste(event: ClipboardEvent): boolean;
	handleGridFocusOut(event: Event): void;
	handleCopyRequest(): Promise<void>;
	handleGridCopy(event: ClipboardEvent): boolean;
	handleSortRequest(columnId: string): void;
	handleColumnResizePointerDown(columnId: string, event: PointerEvent): void;
	handleColumnResizePointerMove(event: PointerEvent): void;
	handleColumnResizePointerUp(event: PointerEvent): void;
	handleColumnResizePointerCancel(event: PointerEvent): void;
	handleColumnResizeKeyDown(columnId: string, event: KeyboardEvent): boolean;
	columnHeaderTabIndexFor(columnId: string): string;
	handleSelectionHeaderFocus(event: FocusEvent): void;
	handleSelectionHeaderKeydown(event: KeyboardEvent): boolean;
	handleColumnHeaderFocus(columnId: string, event: FocusEvent): void;
	handleColumnHeaderKeydown(columnId: string, event: KeyboardEvent): boolean;
	handleColumnResizeDoubleClick(columnId: string, event: Event): void;
	handleToggleAll(event: Event): void;
	handleRowSelection(rowId: string, event: Event): void;
	handleCellPointerActivate(rowId: string, columnId: string, extendRange?: boolean): void;
	commitActiveEdit(): boolean;
	cancelActiveEdit(): boolean;
	fillSelection(direction: VioletDataGridFillDirection, count?: number): VioletDataGridFillDetail | null;
	canFillSelection(direction: VioletDataGridFillDirection): boolean;
	handleFillAction(direction: VioletDataGridFillDirection): void;
	handleGridScroll(): void;
	shouldShowFillHandleForCell(rowId: string, columnId: string): boolean;
	isActiveCell(rowId: string, columnId: string): boolean;
	cellIdFor(rowId: string, columnId: string): string;
	cellEditorErrorIdFor(rowId: string, columnId: string): string;
	cellEditorHintIdFor(rowId: string, columnId: string): string;
}
export type VioletDataGridAlignment = 'start' | 'center' | 'end';
export interface VioletDataGridBounds {
	rowStart: number;
	rowEnd: number;
	columnStart: number;
	columnEnd: number;
}
export interface VioletDataGridCellEditability {
	editable: boolean;
	reason: string | null;
}
export type VioletDataGridCellEditorTemplate<_RowData = unknown> = ContentTemplate;
export interface VioletDataGridCellLocation {
	rowId: string;
	columnId: string;
}
export interface VioletDataGridCellRange {
	anchor: VioletDataGridCellLocation;
	focus: VioletDataGridCellLocation;
}
export type VioletDataGridCellTemplate<_RowData = unknown> = ContentTemplate;
export interface VioletDataGridCellTemplateContext<RowData = unknown> {
	rowId: string;
	rowLabel: string;
	columnId: string;
	columnLabel: string;
	rowData: RowData;
	rawValue: unknown;
	text: string;
	active: boolean;
	selected: boolean;
	editable: boolean;
	editing: boolean;
	fillPreview: boolean;
	editValue?: string;
	editingError?: string;
	editingErrorId?: string;
	editingHint?: string;
	editingHintId?: string;
	editorOptions?: VioletDataGridEditorOption[];
}
export interface VioletDataGridChangeDetail {
	rowId: string;
	columnId: string;
	value: unknown;
}
export interface VioletDataGridColumn<RowData = unknown> {
	id: string;
	label: string;
	sortable?: boolean;
	sortMissingLast?: boolean;
	filterable?: boolean;
	editable?: boolean;
	editableFor?: (row: RowData) => boolean | { editable: boolean; reason?: string | null; };
	editor?: VioletDataGridEditor;
	width?: string;
	align?: VioletDataGridAlignment;
	cellPart?: string;
	headerPart?: string;
	value?: (row: RowData) => unknown;
	render?: (row: RowData) => unknown;
	cellTemplate?: ContentTemplate;
	editorTemplate?: ContentTemplate;
	editorOptions?: VioletDataGridEditorOption[] | ((row: RowData) => VioletDataGridEditorOption[]);
	editorHint?: (row: RowData) => string | undefined;
	describe?: (row: RowData) => string | undefined;
	serialize?: (value: unknown, row: RowData) => string;
	parse?: (value: unknown, row: RowData) => unknown;
}
export interface VioletDataGridColumnWidthDetail {
	columnId: string;
	width: string;
}
export interface VioletDataGridCopyDetail {
	cells: VioletDataGridCellLocation[];
	text: string;
}
export type VioletDataGridDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDataGridEditor = 'number' | 'text' | 'checkbox' | 'select' | 'custom';
export interface VioletDataGridEditorOption {
	label: string;
	value: string;
	description?: string;
	src?: string;
	initials?: string;
	tone?: 'green' | 'teal' | 'olive' | 'gold' | 'blue' | 'gray';
	background?: string;
	foreground?: string;
	borderColor?: string;
	keywords?: string[];
}
export interface VioletDataGridFillDetail {
	source: VioletDataGridCellRange;
	target: VioletDataGridCellRange;
	changes: VioletDataGridChangeDetail[];
}
export type VioletDataGridFillDirection = 'up' | 'down' | 'left' | 'right';
export interface VioletDataGridFilterState {
	query?: string;
}
export type VioletDataGridFocusMode = 'row' | 'cell';
export interface VioletDataGridPasteDetail {
	origin: VioletDataGridCellLocation;
	text: string;
	changes: VioletDataGridChangeDetail[];
}
export interface VioletDataGridRow<RowData = unknown> {
	id: string;
	label?: string;
	data: RowData;
}
export type VioletDataGridSelectionMode = 'single' | 'none' | 'multiple';
export interface VioletDataGridSort {
	columnId: string;
	direction: VioletDataGridSortDirection;
}
export type VioletDataGridSortDirection = 'ascending' | 'descending';
export type VioletDataGridSortMode = 'local' | 'external';
export function resolveCellEditability<RowData>(column: Pick<VioletDataGridColumn<RowData>, 'editable' | 'editableFor'>, rowData: RowData): VioletDataGridCellEditability;
export const violetDataGridDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGrid, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-attachment-cell`

```ts
export class VioletDataGridAttachmentCell extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	readonly: boolean;
	attachments: VioletDataGridAttachmentItem[];
	open: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get visibleAttachments(): VioletDataGridAttachmentItem[];
	get overflowCount(): number;
	get selectionLabel(): string;
	get selectionSummary(): string;
	attachmentsChanged(previous: VioletDataGridAttachmentItem[] | undefined, next: VioletDataGridAttachmentItem[] | undefined): void;
	handleTriggerClick(): void;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	handlePanelKeydown(event: KeyboardEvent): void;
	handleUploadChange(event: Event): void;
	appendFiles(files: readonly File[]): void;
	appendAttachments(items: readonly VioletDataGridAttachmentItem[]): void;
	removeAttachmentById(id: string): void;
	isImageItem(item: VioletDataGridAttachmentItem): boolean;
}
export type VioletDataGridAttachmentCellChangeDetail = {
	attachments: VioletDataGridAttachmentItem[];
	value: string;
}
export type VioletDataGridAttachmentCellUploadRequestDetail = {
	files: File[];
	attachments: VioletDataGridAttachmentItem[];
}
export const violetDataGridAttachmentCellDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridAttachmentCell, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-attachment-cell/define`

```ts
export function defineVioletDataGridAttachmentCell(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid-multi-picker`

```ts
export class VioletDataGridMultiPicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get listboxId(): string;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	filterQueryChanged(): void;
	get selectedEntries(): VioletDataGridMultiPickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridMultiPickerSelectedEntry[];
	get overflowCount(): number;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
	pillStyleForValue(value: string): string;
	optionSwatchStyle(option: VioletDataGridEditorOption): string;
}
export const violetDataGridMultiPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridMultiPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-multi-picker/define`

```ts
export function defineVioletDataGridMultiPicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid-persona-picker`

```ts
export class VioletDataGridPersonaPicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	multiple: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	handlePanelKeydown(event: KeyboardEvent): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get selectedEntries(): VioletDataGridPersonaPickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridPersonaPickerSelectedEntry[];
	get overflowCount(): number;
	get selectionLabel(): string;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
}
export const violetDataGridPersonaPickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridPersonaPicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-persona-picker/define`

```ts
export function defineVioletDataGridPersonaPicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid-pill-select`

```ts
export class VioletDataGridPillSelect extends FASTElement {
	constructor();
	value: string;
	controlLabel: string;
	placeholder: string;
	invalid: boolean;
	errorText: string;
	errorAnnouncement: 'external' | 'self';
	openOnFocus: boolean;
	noSearch: boolean;
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get selectedOption(): VioletDataGridEditorOption | null;
	get selectedLabel(): string;
	get triggerLabel(): string;
	get selectedOptionStyle(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	get panelId(): string;
	get displayErrorText(): string;
	get errorTextId(): string;
	show(): void;
	hide(): void;
	handleTriggerMouseDown(): boolean;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handleSearchInput(event: Event): boolean;
	handleSearchKeydown(event: KeyboardEvent): boolean;
	handleOptionKeydown(event: KeyboardEvent, value: string): boolean;
	handleListKeydown(event: KeyboardEvent): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	openChanged(): void;
	selectOption(value: string): void;
	optionStyle(option: VioletDataGridEditorOption): string;
}
export const violetDataGridPillSelectDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridPillSelect, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-pill-select/define`

```ts
export function defineVioletDataGridPillSelect(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid-rating`

```ts
export class VioletDataGridRating extends FASTElement {
	constructor();
	disabled: boolean;
	readonly: boolean;
	ariaLabel: string;
	rating: number | null;
	max: number;
	connectedCallback(): void;
	ratingChanged(): void;
	maxChanged(): void;
	get value(): string;
	set value(nextValue: string);
	focus(options?: FocusOptions): void;
	get resolvedMax(): number;
	get starValues(): number[];
	get interactive(): boolean;
	get selectionSummary(): string;
	get controlLabel(): string;
	get accessibleValueText(): string;
	get readonlyLabel(): string;
	isFilled(index: number): boolean;
	selectRating(nextRating: number | null): void;
	clearRating(): void;
	handleControlClick(event: MouseEvent): void;
	handleControlKeydown(event: KeyboardEvent): void;
}
export const violetDataGridRatingDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridRating, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-rating/define`

```ts
export function defineVioletDataGridRating(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid-reference-picker`

```ts
export class VioletDataGridReferencePicker extends FASTElement {
	constructor();
	placeholder: string;
	disabled: boolean;
	multiple: boolean;
	allowCreate: boolean;
	selectedValues: string[];
	options: VioletDataGridEditorOption[];
	open: boolean;
	filterQuery: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): string;
	set value(nextValue: string);
	get triggerLabel(): string;
	get triggerLabelledBy(): string;
	get panelId(): string;
	get listboxId(): string;
	disabledChanged(): void;
	handlePanelToggle(event: ToggleEvent): void;
	filterQueryChanged(): void;
	get selectedEntries(): VioletDataGridReferencePickerSelectedEntry[];
	get visibleSelectedEntries(): VioletDataGridReferencePickerSelectedEntry[];
	get overflowCount(): number;
	get selectionSummary(): string;
	get filteredOptions(): VioletDataGridEditorOption[];
	get hasCreateAction(): boolean;
	get createActionText(): string;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): void;
	handleSearchInput(event: Event): void;
	handleSearchKeydown(event: KeyboardEvent): void;
	handleListboxInput(event: Event): void;
	handleListboxChange(event: Event): void;
	handleListboxKeydown(event: KeyboardEvent): void;
	handleCreateAction(): void;
	toggleValue(value: string): void;
	toggleOption(value: string): void;
	isSelected(value: string): boolean;
	optionTokenStyle(option: VioletDataGridEditorOption): string;
	optionTokenText(option: VioletDataGridEditorOption): string;
	pillDotStyleForValue(value: string): string;
}
export const violetDataGridReferencePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDataGridReferencePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./data-grid-reference-picker/define`

```ts
export function defineVioletDataGridReferencePicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./data-grid/define`

```ts
export function defineVioletDataGrid(registry?: CustomElementRegistry): Promise<void>;
```

## `./date-picker`

```ts
export class VioletDatePicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	min: string;
	max: string;
	locale: string;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly panelId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get displayValue(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	openChanged(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleInputKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleFocusOut(event: FocusEvent): boolean;
	handleCalendarInput(event: Event): true;
	handleCalendarChange(event: CustomEvent<{ value?: string; }>): void;
	handleCalendarPick(_event: Event): true;
	handleToggleClick(): void;
	show(): void;
	hide(): void;
	toggleOpen(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletDatePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDatePickerSize = 'compact' | 'natural' | 'comfortable';
export const violetDatePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDatePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDatePickerExtensions: FASTElementExtension[];
```

## `./date-picker/define`

```ts
export function defineVioletDatePicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./date-range-picker`

```ts
export class VioletDateRangePicker extends FASTElement {
	constructor();
	open: boolean;
	label: string;
	supportingText: string;
	errorText: string;
	start: string;
	end: string;
	min: string;
	max: string;
	locale: string;
	required: boolean;
	disabled: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly triggerId: string;
	readonly labelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly panelId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get value(): { start: string | null; end: string | null; };
	get labelledBy(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	get startDisplay(): string;
	get endDisplay(): string;
	openChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	disabledChanged(): void;
	handleTriggerClick(): void;
	toggleOpen(): void;
	show(): void;
	hide(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleCalendarInput(event: Event): true;
	handleCalendarChange(event: CustomEvent<{ start?: string; end?: string; }>): void;
	checkValidity(): boolean;
}
export type VioletDateRangePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletDateRangePickerSize = 'compact' | 'natural' | 'comfortable';
export const violetDateRangePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletDateRangePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetDateRangePickerExtensions: FASTElementExtension[];
```

## `./date-range-picker/define`

```ts
export function defineVioletDateRangePicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./dialog`

```ts
export class VioletDialog extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasFooter: boolean;
	bodyScrollable: boolean;
	open: boolean;
	type: string;
	padding: string;
	noCloseButton: boolean;
	noBackdrop: boolean;
	returnFocusTo: HTMLElement | null;
	readonly dialogId: string;
	readonly titleId: string;
	readonly bodyId: string;
	get returnValue(): string;
	set returnValue(value: string);
	show(): void;
	hide(returnValue?: string): void;
	openChanged(): void;
	typeChanged(): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleClose(_event: Event): void;
	handleBodySlotChange(): void;
	handleCancel(event: Event): void;
	requestClose(source: 'close-button' | 'keyboard' | 'overlay'): void;
	handleTitleSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletDialogType = 'alert' | 'modal' | 'non-modal';
export const violetDialogDefinition: {
	name: string;
	template: ViewTemplate<VioletDialog, any>;
	styles: ElementStyles;
}
```

## `./dialog/define`

```ts
export function defineVioletDialog(registry?: CustomElementRegistry): Promise<void>;
```

## `./divider`

```ts
export class VioletDivider extends FASTElement {
	constructor();
	appearance: VioletDividerAppearance;
	orientation: VioletDividerOrientation;
	decorative: boolean;
}
export type VioletDividerAppearance = 'subtle' | 'strong';
export type VioletDividerOrientation = 'vertical' | 'horizontal';
export const violetDividerDefinition: {
	name: string;
	template: ViewTemplate<VioletDivider, any>;
	styles: ElementStyles;
}
```

## `./divider/define`

```ts
export function defineVioletDivider(registry?: CustomElementRegistry): Promise<void>;
```

## `./empty-state`

```ts
export class VioletEmptyState extends FASTElement {
	constructor();
	hasMedia: boolean;
	hasActions: boolean;
	heading: string;
	message: string;
	appearance: VioletEmptyStateAppearance;
	orientation: VioletEmptyStateOrientation;
	handleMediaSlotChange(): void;
	handleActionsSlotChange(): void;
	handleDefaultSlotChange(): void;
}
export type VioletEmptyStateAppearance = 'outline' | 'subtle' | 'plain';
export type VioletEmptyStateOrientation = 'vertical' | 'horizontal';
export const violetEmptyStateDefinition: {
	name: string;
	template: ViewTemplate<VioletEmptyState, any>;
	styles: ElementStyles;
}
```

## `./empty-state/define`

```ts
export function defineVioletEmptyState(registry?: CustomElementRegistry): Promise<void>;
```

## `./error-notice`

```ts
export class VioletErrorNotice extends FASTElement {
	constructor();
	heading: string;
	message: string;
	suggestion: string;
	retryable: boolean;
	retryLabel: string;
	busy: boolean;
	handleRetry(): void;
}
export const violetErrorNoticeDefinition: {
	name: string;
	template: ViewTemplate<VioletErrorNotice, any>;
	styles: ElementStyles;
}
```

## `./error-notice/define`

```ts
export function defineVioletErrorNotice(registry?: CustomElementRegistry): Promise<void>;
```

## `./file-explorer`

```ts
export class VioletFileExplorer extends FASTElement {
	constructor();
	items: VioletFileExplorerItem[];
	selectedIds: string[];
	crumbs: Crumb[];
	folderTree: FolderNode[];
	rows: Row[];
	statusMessage: string;
	isLoading: boolean;
	isEmpty: boolean;
	treeValue: string;
	listLabel: string;
	hasFooter: boolean;
	currentFolderId: string;
	rootLabel: string;
	selectionMode: VioletFileExplorerSelectionMode;
	busy: boolean;
	loadError: string;
	label: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	itemsChanged(): void;
	selectedIdsChanged(): void;
	currentFolderIdChanged(): void;
	rootLabelChanged(): void;
	selectionModeChanged(): void;
	busyChanged(): void;
	loadErrorChanged(): void;
	focusList(): void;
	handleFooterSlotChange(event: Event): void;
	handleCrumbClick(crumb: Crumb, _event: MouseEvent): void;
	handleTreeChange(event: CustomEvent<{ value: string; }>): void;
	handleTreeExpandedChange(event: CustomEvent<{ value: string; expanded: boolean; }>): void;
	handleRetry(): void;
	handleRowClick(row: Row, event: MouseEvent): void;
	handleRowDoubleClick(row: Row): void;
	handleListFocusIn(event: FocusEvent): boolean;
	handleListKeydown(event: KeyboardEvent): boolean;
}
export interface VioletFileExplorerFolderChangeDetail {
	folderId: string | null;
	path: string[];
}
export interface VioletFileExplorerFolderRequestDetail {
	folderId: string | null;
	reason: VioletFileExplorerFolderRequestReason;
}
export type VioletFileExplorerFolderRequestReason = 'expand' | 'navigate' | 'retry';
export interface VioletFileExplorerItem {
	id: string;
	name: string;
	kind: VioletFileExplorerItemKind;
	parentId?: string | null;
	loaded?: boolean;
	meta?: string;
	icon?: string;
	disabled?: boolean;
}
export interface VioletFileExplorerItemActivateDetail {
	id: string;
	kind: VioletFileExplorerItemKind;
	item: VioletFileExplorerItem;
}
export type VioletFileExplorerItemKind = 'file' | 'folder';
export interface VioletFileExplorerSelectionChangeDetail {
	selectedIds: string[];
	items: VioletFileExplorerItem[];
}
export type VioletFileExplorerSelectionMode = 'single' | 'none' | 'multiple';
export const violetFileExplorerDefinition: {
	name: string;
	template: ViewTemplate<VioletFileExplorer, any>;
	styles: ElementStyles;
}
```

## `./file-explorer/define`

```ts
export function defineVioletFileExplorer(registry?: CustomElementRegistry): Promise<void>;
```

## `./file-upload`

```ts
export class VioletFileUpload extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly labelId: string;
	readonly supportingId: string;
	readonly errorId: string;
	readonly summaryId: string;
	label: string;
	supportingText: string;
	errorText: string;
	appearance: VioletFileUploadAppearance;
	density: VioletControlDensity;
	size: VioletControlDensity;
	accept: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	required: boolean;
	invalid: boolean;
	multiple: boolean;
	maxFiles: string;
	maxFileSize: string;
	dragActive: boolean;
	files: File[];
	customValidationMessage: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	filesChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	appearanceChanged(): void;
	customValidationMessageChanged(): void;
	dragActiveChanged(): void;
	multipleChanged(): void;
	formResetCallback(): void;
	focus(options?: FocusOptions): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get value(): string;
	checkValidity(): boolean;
	reportValidity(): boolean;
	setFiles(files: readonly File[]): boolean;
	clearFiles(): void;
	removeFileAt(index: number): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handleBrowseButtonClick(event: Event): void;
	handleSurfaceClick(event: Event): void;
	handleInputChange(event: Event): void;
	handleDragEnter(event: DragEvent): void;
	handleDragOver(event: DragEvent): void;
	handleDragLeave(event: DragEvent): void;
	handleDrop(event: DragEvent): void;
	openPicker(): void;
	get hasFiles(): boolean;
	get fileItems(): VioletFileListItem[];
	get browseButtonLabel(): string;
	get buttonTitle(): string;
	get summaryText(): string;
	get dropzoneTitle(): string;
	get dropzoneMessage(): string;
	get selectionSummaryText(): string;
	get triggerAriaLabel(): string;
	get describedBy(): string | null;
	get errorMessageId(): string | null;
	get displayErrorText(): string;
	get effectiveErrorText(): string;
	get showErrorText(): boolean;
	get showSupportingText(): boolean;
	formatFileMeta(file: File): string;
}
export type VioletFileUploadAppearance = 'button' | 'dropzone';
export type VioletFileUploadDensity = 'compact' | 'natural' | 'comfortable';
export type VioletFileUploadSize = 'compact' | 'natural' | 'comfortable';
export const violetFileUploadDefinition: {
	name: string;
	template: ViewTemplate<VioletFileUpload, any>;
	styles: ElementStyles;
}
export const violetFileUploadExtensions: FASTElementExtension[];
```

## `./file-upload/define`

```ts
export function defineVioletFileUpload(registry?: CustomElementRegistry): Promise<void>;
```

## `./gantt`

```ts
export const VIOLET_GANTT_DATE_LIMITS: {
	readonly min: '0000-01-01';
	readonly max: '9999-12-30';
	readonly endExclusive: '9999-12-31';
	readonly maxViewportDays: 36600;
}
export class VioletGantt extends FASTElement {
	constructor();
	rows: readonly VioletGanttRow[];
	items: readonly VioletGanttItem[];
	expandedRowIds: readonly string[];
	selectedItemId: string | null;
	viewport: VioletGanttViewport;
	status: VioletGanttStatus;
	today: string | null;
	presentedRowCount: number;
	renderedRows: RenderedRow[];
	renderedDays: RenderedDay[];
	axisContextLabel: string;
	axisContextStyle: string;
	validationMessage: string;
	viewportError: string;
	activeRowId: string | null;
	activeItemId: string | null;
	viewportWidth: number;
	viewportHeight: number;
	scrollTop: number;
	scrollLeft: number;
	hasToolbarContent: boolean;
	density: VioletGanttDensity;
	locale: string;
	ariaLabel: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	rowsChanged(): void;
	itemsChanged(): void;
	expandedRowIdsChanged(): void;
	selectedItemIdChanged(): void;
	viewportChanged(previous?: VioletGanttViewport): void;
	statusChanged(): void;
	localeChanged(): void;
	densityChanged(): void;
	get instructionsId(): string;
	get rowHeight(): number;
	get dayWidth(): number;
	get logicalRowCount(): number;
	get chartWidth(): number;
	get gridStyle(): string;
	get bodyStyle(): string;
	get effectiveStatusKind(): VioletGanttStatus['kind'];
	get statusText(): string;
	get shouldShowStatus(): boolean;
	handleScroll(): void;
	handleToolbarSlotChange(event?: Event): void;
	handleFocusIn(event: FocusEvent): void;
	handleClick(event: Event): void;
	handleKeydown(event: KeyboardEvent): void;
	focusItem(itemId: string): boolean;
	scrollToDate(date: VioletGanttDate): boolean;
	panBy(days: number): boolean;
	showToday(): boolean;
	fitItems(): boolean;
	get resolvedLocale(): string;
}
export type VioletGanttDate = string;
export type VioletGanttDensity = 'compact' | 'natural' | 'comfortable';
export interface VioletGanttExpandedChangeDetail {
	expandedRowIds: readonly string[];
}
export interface VioletGanttItem {
	id: string;
	rowId: string;
	label: string;
	time: VioletGanttTime | null;
	presentation: VioletGanttPresentation;
	provenance: VioletGanttProvenance;
	note?: string;
	readOnlyReason?: string;
}
export interface VioletGanttItemActivateDetail {
	itemId: string;
}
export interface VioletGanttItemSelectionChangeDetail {
	itemId: string | null;
}
export type VioletGanttPresentation = 'work' | 'window' | 'milestone';
export type VioletGanttProvenance = 'planned' | 'derived' | 'actual' | 'advisory';
export interface VioletGanttRange {
	start: string;
	endExclusive: string;
}
export interface VioletGanttRow {
	id: string;
	parentId?: string;
	label: string;
	itemIds: readonly string[];
	description?: string;
}
export interface VioletGanttRowInspectDetail {
	rowId: string;
}
export type VioletGanttScale = 'day' | 'week' | 'month';
export interface VioletGanttStatus {
	kind: 'ready' | 'error' | 'loading' | 'empty';
	message?: string;
}
export type VioletGanttTime = { kind: 'day-range'; start: VioletGanttDate; endExclusive: VioletGanttDate; } | { kind: 'day-point'; at: VioletGanttDate; };
export interface VioletGanttViewport extends VioletGanttRange {
	scale: VioletGanttScale;
}
export interface VioletGanttViewportChangeDetail {
	viewport: VioletGanttViewport;
	reason: 'pan' | 'today' | 'fit' | 'programmatic' | 'resize';
}
export const violetGanttDefinition: {
	name: string;
	template: ViewTemplate<VioletGantt, any>;
	styles: ElementStyles;
}
```

## `./gantt/define`

```ts
export function defineVioletGantt(registry?: CustomElementRegistry): Promise<void>;
```

## `./icon`

```ts
export class VioletIcon extends FASTElement {
	constructor();
	icon: string;
	label: string;
	decorative: boolean;
}
export const violetIconDefinition: {
	name: string;
	template: ViewTemplate<VioletIcon, any>;
	styles: ElementStyles;
}
```

## `./icon-button`

```ts
export class VioletIconButton extends FASTElement {
	constructor();
	appearance: VioletIconButtonAppearance;
	label: string;
	type: 'button' | 'submit' | 'reset';
	disabled: boolean;
}
export type VioletIconButtonAppearance = 'primary' | 'secondary' | 'quiet' | 'transparent';
export const violetIconButtonDefinition: {
	name: string;
	template: ViewTemplate<VioletIconButton, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./icon-button/define`

```ts
export function defineVioletIconButton(registry?: CustomElementRegistry): Promise<void>;
```

## `./icon-registry`

```ts
export type VioletIconDefinition = {
	name: string;
	svg: string;
	sourceId: string;
	originalFile: string;
}
export type VioletIconSource = {
	id: string;
	title: string;
	license: string;
	attribution: string;
	homepage: string;
	notes: string;
}
export function clearVioletIconRegistryForTesting(): void;
export function hasVioletIcon(name: string): boolean;
export function listRegisteredVioletIcons(): string[];
export function registerVioletIcon(definition: VioletIconDefinition): VioletIconDefinition;
export function registerVioletIcons(definitions: readonly VioletIconDefinition[]): readonly VioletIconDefinition[];
export function resolveVioletIcon(name: string): VioletIconDefinition | null;
```

## `./icon/define`

```ts
export function defineVioletIcon(registry?: CustomElementRegistry): Promise<void>;
```

## `./icons/brand-loam`

```ts
export const brandLoamIcon: {
	readonly "name": 'brand/loam';
	readonly "sourceId": 'brand';
	readonly "originalFile": 'loam.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.7 3.83 L17.11 2.31 A2.75 2.75 0 0 1 20.17 4.7 L21.69 17.11 A2.75 2.75 0 0 1 19.3 20.17 L6.89 21.69 A2.75 2.75 0 0 1 3.83 19.3 L2.31 6.89 A2.75 2.75 0 0 1 4.7 3.83 Z"/><path d="M7.19 17.93 h0 M10.86 17.48 h0 M14.53 17.03 h0 M18.2 16.58 h0 M8.61 14.33 h0 M12.28 13.88 h0 M15.95 13.43 h0 M6.36 11.18 h0 M13.7 10.28 h0 M17.38 9.83 h0"/></svg>';
}
export function registerBrandLoamIcon(): VioletIconDefinition;
```

## `./icons/system-arrow-left`

```ts
export function registerSystemArrowLeftIcon(): VioletIconDefinition;
export const systemArrowLeftIcon: {
	readonly "name": 'system/arrow-left';
	readonly "sourceId": 'system';
	readonly "originalFile": 'arrow-left.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12 H4.5"/><path d="M11 5.5 L4.5 12 L11 18.5"/></svg>';
}
```

## `./icons/system-arrow-right`

```ts
export function registerSystemArrowRightIcon(): VioletIconDefinition;
export const systemArrowRightIcon: {
	readonly "name": 'system/arrow-right';
	readonly "sourceId": 'system';
	readonly "originalFile": 'arrow-right.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12 H19.5"/><path d="M13 5.5 L19.5 12 L13 18.5"/></svg>';
}
```

## `./icons/system-arrow-up`

```ts
export function registerSystemArrowUpIcon(): VioletIconDefinition;
export const systemArrowUpIcon: {
	readonly "name": 'system/arrow-up';
	readonly "sourceId": 'system';
	readonly "originalFile": 'arrow-up.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19.5 L12 4.5"/><path d="M5.5 11 L12 4.5 L18.5 11"/></svg>';
}
```

## `./icons/system-attach`

```ts
export function registerSystemAttachIcon(): VioletIconDefinition;
export const systemAttachIcon: {
	readonly "name": 'system/attach';
	readonly "sourceId": 'system';
	readonly "originalFile": 'attach.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.71 6.72 L5.37 11.89 A4.25 4.25 0 0 0 11.88 17.35 L19.35 8.45 A2.13 2.13 0 0 0 16.1 5.72 L8.79 14.43"/></svg>';
}
```

## `./icons/system-calendar`

```ts
export function registerSystemCalendarIcon(): VioletIconDefinition;
export const systemCalendarIcon: {
	readonly "name": 'system/calendar';
	readonly "sourceId": 'system';
	readonly "originalFile": 'calendar.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 7.35 A2.25 2.25 0 0 1 6.15 5.1 L17.85 5.1 A2.25 2.25 0 0 1 20.1 7.35 L20.1 18.35 A2.25 2.25 0 0 1 17.85 20.6 L6.15 20.6 A2.25 2.25 0 0 1 3.9 18.35 Z"/><path d="M3.9 10 L20.1 10"/><path d="M8.5 3 L8.5 7"/><path d="M15.5 3 L15.5 7"/><circle cx="15.25" cy="15.25" r="1.4" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-chat`

```ts
export function registerSystemChatIcon(): VioletIconDefinition;
export const systemChatIcon: {
	readonly "name": 'system/chat';
	readonly "sourceId": 'system';
	readonly "originalFile": 'chat.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5.25 4 H18.75 A2.25 2.25 0 0 1 21 6.25 V14 A2.25 2.25 0 0 1 18.75 16.25 H11 L5.25 20 V16.25 A2.25 2.25 0 0 1 3 14 V6.25 A2.25 2.25 0 0 1 5.25 4 Z"/><path d="M8 10.25 H16"/></svg>';
}
```

## `./icons/system-checkmark`

```ts
export function registerSystemCheckmarkIcon(): VioletIconDefinition;
export const systemCheckmarkIcon: {
	readonly "name": 'system/checkmark';
	readonly "sourceId": 'system';
	readonly "originalFile": 'checkmark.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5 L9.5 17.5 L19.5 6.5"/></svg>';
}
```

## `./icons/system-chevron-right`

```ts
export function registerSystemChevronRightIcon(): VioletIconDefinition;
export const systemChevronRightIcon: {
	readonly "name": 'system/chevron-right';
	readonly "sourceId": 'system';
	readonly "originalFile": 'chevron-right.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.25 5.25 L15.75 12 L9.25 18.75"/></svg>';
}
```

## `./icons/system-clock`

```ts
export function registerSystemClockIcon(): VioletIconDefinition;
export const systemClockIcon: {
	readonly "name": 'system/clock';
	readonly "sourceId": 'system';
	readonly "originalFile": 'clock.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.1"/><path d="M12 6.75 V12 L15.75 14.25"/></svg>';
}
```

## `./icons/system-close`

```ts
export function registerSystemCloseIcon(): VioletIconDefinition;
export const systemCloseIcon: {
	readonly "name": 'system/close';
	readonly "sourceId": 'system';
	readonly "originalFile": 'close.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 5.5 L18.5 18.5"/><path d="M18.5 5.5 L5.5 18.5"/></svg>';
}
```

## `./icons/system-copy`

```ts
export function registerSystemCopyIcon(): VioletIconDefinition;
export const systemCopyIcon: {
	readonly "name": 'system/copy';
	readonly "sourceId": 'system';
	readonly "originalFile": 'copy.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="7.25" width="11.5" height="13.75" rx="2"/><path d="M4.5 16.25 A2 2 0 0 1 3.5 14.52 V5 A2 2 0 0 1 5.5 3 H13.25 A2 2 0 0 1 14.98 4"/></svg>';
}
```

## `./icons/system-delete`

```ts
export function registerSystemDeleteIcon(): VioletIconDefinition;
export const systemDeleteIcon: {
	readonly "name": 'system/delete';
	readonly "sourceId": 'system';
	readonly "originalFile": 'delete.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.75 6.75 H20.25 M9 6.75 V5 A2 2 0 0 1 11 3 H13 A2 2 0 0 1 15 5 V6.75 M5.75 6.75 L6.65 19.14 A2 2 0 0 0 8.65 21 H15.35 A2 2 0 0 0 17.35 19.14 L18.25 6.75 M10 11 L10.25 16.75 M14 11 L13.75 16.75"/></svg>';
}
```

## `./icons/system-dismiss`

```ts
export function registerSystemDismissIcon(): VioletIconDefinition;
export const systemDismissIcon: {
	readonly "name": 'system/dismiss';
	readonly "sourceId": 'system';
	readonly "originalFile": 'dismiss.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6.75 6.75 L17.25 17.25"/><path d="M17.25 6.75 L6.75 17.25"/></svg>';
}
```

## `./icons/system-document`

```ts
export function registerSystemDocumentIcon(): VioletIconDefinition;
export const systemDocumentIcon: {
	readonly "name": 'system/document';
	readonly "sourceId": 'system';
	readonly "originalFile": 'document.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 4.9 A2 2 0 0 1 6.9 2.9 L12.92 2.9 A2 2 0 0 1 14.34 3.49 L18.51 7.66 A2 2 0 0 1 19.1 9.08 L19.1 19.1 A2 2 0 0 1 17.1 21.1 L6.9 21.1 A2 2 0 0 1 4.9 19.1 Z"/><path d="M8.5 12.5 L15.5 12.5"/><path d="M8.5 16.5 L12.5 16.5"/></svg>';
}
```

## `./icons/system-download`

```ts
export function registerSystemDownloadIcon(): VioletIconDefinition;
export const systemDownloadIcon: {
	readonly "name": 'system/download';
	readonly "sourceId": 'system';
	readonly "originalFile": 'download.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 V15.5 M6.75 10.25 L12 15.5 L17.25 10.25"/><path d="M3.5 14 V18 A2 2 0 0 0 5.5 20 H18.5 A2 2 0 0 0 20.5 18 V14"/></svg>';
}
```

## `./icons/system-edit`

```ts
export function registerSystemEditIcon(): VioletIconDefinition;
export const systemEditIcon: {
	readonly "name": 'system/edit';
	readonly "sourceId": 'system';
	readonly "originalFile": 'edit.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.62 14.54 L15.6 3.56 A2 2 0 0 1 18.43 3.56 L20.44 5.57 A2 2 0 0 1 20.44 8.4 L9.46 19.38 L3 21 Z"/><path d="M13 6.16 L17.84 11"/></svg>';
}
```

## `./icons/system-folder`

```ts
export function registerSystemFolderIcon(): VioletIconDefinition;
export const systemFolderIcon: {
	readonly "name": 'system/folder';
	readonly "sourceId": 'system';
	readonly "originalFile": 'folder.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.9 6.4 A2 2 0 0 1 4.9 4.4 L8.5 4.4 A2 2 0 0 1 10 5.08 L11 6.22 A2 2 0 0 0 12.5 6.9 L19.1 6.9 A2 2 0 0 1 21.1 8.9 L21.1 17.6 A2 2 0 0 1 19.1 19.6 L4.9 19.6 A2 2 0 0 1 2.9 17.6 Z"/></svg>';
}
```

## `./icons/system-grid`

```ts
export function registerSystemGridIcon(): VioletIconDefinition;
export const systemGridIcon: {
	readonly "name": 'system/grid';
	readonly "sourceId": 'system';
	readonly "originalFile": 'grid.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="6.75" height="6.75" rx="1.8"/><rect x="13.75" y="3.5" width="6.75" height="6.75" rx="1.8"/><rect x="3.5" y="13.75" width="6.75" height="6.75" rx="1.8"/><rect x="13.75" y="13.75" width="6.75" height="6.75" rx="1.8"/></svg>';
}
```

## `./icons/system-grip`

```ts
export function registerSystemGripIcon(): VioletIconDefinition;
export const systemGripIcon: {
	readonly "name": 'system/grip';
	readonly "sourceId": 'system';
	readonly "originalFile": 'grip.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="5.5" r="1.45" fill="currentColor" stroke="none"/><circle cx="15" cy="5.5" r="1.45" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.45" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.45" fill="currentColor" stroke="none"/><circle cx="9" cy="18.5" r="1.45" fill="currentColor" stroke="none"/><circle cx="15" cy="18.5" r="1.45" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-image`

```ts
export function registerSystemImageIcon(): VioletIconDefinition;
export const systemImageIcon: {
	readonly "name": 'system/image';
	readonly "sourceId": 'system';
	readonly "originalFile": 'image.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3.6" y="3.5" width="16.8" height="17" rx="2.25"/><circle cx="8.43" cy="8.65" r="1.43" fill="currentColor" stroke="none"/><path d="M4.32 19.89 L13.07 11.14 A2 2 0 0 1 15.9 11.14 L20.4 15.64"/></svg>';
}
```

## `./icons/system-inbox`

```ts
export function registerSystemInboxIcon(): VioletIconDefinition;
export const systemInboxIcon: {
	readonly "name": 'system/inbox';
	readonly "sourceId": 'system';
	readonly "originalFile": 'inbox.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13 L5.5 6 A2 2 0 0 1 7.38 4.67 H16.62 A2 2 0 0 1 18.5 6 L21 13 V17.33 A2 2 0 0 1 19 19.33 H5 A2 2 0 0 1 3 17.33 Z"/><path d="M3 13 H8.5 A3.5 3.5 0 0 0 15.5 13 H21"/></svg>';
}
```

## `./icons/system-info`

```ts
export function registerSystemInfoIcon(): VioletIconDefinition;
export const systemInfoIcon: {
	readonly "name": 'system/info';
	readonly "sourceId": 'system';
	readonly "originalFile": 'info.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M10.75 11 H12 V16.5 M10 16.5 H14"/><circle cx="12" cy="7.8" r="1.1" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-layout`

```ts
export function registerSystemLayoutIcon(): VioletIconDefinition;
export const systemLayoutIcon: {
	readonly "name": 'system/layout';
	readonly "sourceId": 'system';
	readonly "originalFile": 'layout.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.2" width="9" height="15.6" rx="2"/><rect x="15.45" y="4.2" width="5.55" height="6.1" rx="1.6"/><rect x="15.45" y="13.7" width="5.55" height="6.1" rx="1.6"/></svg>';
}
```

## `./icons/system-music`

```ts
export function registerSystemMusicIcon(): VioletIconDefinition;
export const systemMusicIcon: {
	readonly "name": 'system/music';
	readonly "sourceId": 'system';
	readonly "originalFile": 'music.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="6.35" cy="18.2" r="2.65"/><circle cx="17.35" cy="16.2" r="2.65"/><path d="M9 18.2 V6.42 A1.5 1.5 0 0 1 10.23 4.95 L18.82 3.38 A1 1 0 0 1 20 4.37 V16.2 M9 9.75 L20 7.75"/></svg>';
}
```

## `./icons/system-panel-bottom`

```ts
export function registerSystemPanelBottomIcon(): VioletIconDefinition;
export const systemPanelBottomIcon: {
	readonly "name": 'system/panel-bottom';
	readonly "sourceId": 'system';
	readonly "originalFile": 'panel-bottom.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.25"/><path d="M3 14 H21"/></svg>';
}
```

## `./icons/system-panel-left`

```ts
export function registerSystemPanelLeftIcon(): VioletIconDefinition;
export const systemPanelLeftIcon: {
	readonly "name": 'system/panel-left';
	readonly "sourceId": 'system';
	readonly "originalFile": 'panel-left.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.25"/><path d="M9 4 V20"/></svg>';
}
```

## `./icons/system-panel-right`

```ts
export function registerSystemPanelRightIcon(): VioletIconDefinition;
export const systemPanelRightIcon: {
	readonly "name": 'system/panel-right';
	readonly "sourceId": 'system';
	readonly "originalFile": 'panel-right.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.25"/><path d="M15 4 V20"/></svg>';
}
```

## `./icons/system-pause`

```ts
export function registerSystemPauseIcon(): VioletIconDefinition;
export const systemPauseIcon: {
	readonly "name": 'system/pause';
	readonly "sourceId": 'system';
	readonly "originalFile": 'pause.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4" width="5" height="16" rx="1.5" fill="currentColor" stroke="none"/><rect x="14" y="4" width="5" height="16" rx="1.5" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-person`

```ts
export function registerSystemPersonIcon(): VioletIconDefinition;
export const systemPersonIcon: {
	readonly "name": 'system/person';
	readonly "sourceId": 'system';
	readonly "originalFile": 'person.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="7" r="3.9"/><path d="M4.5 20.6 V19 C4.5 16.1 7.8 14.5 12 14.5 S19.5 16.1 19.5 19 V20.6"/></svg>';
}
```

## `./icons/system-play`

```ts
export function registerSystemPlayIcon(): VioletIconDefinition;
export const systemPlayIcon: {
	readonly "name": 'system/play';
	readonly "sourceId": 'system';
	readonly "originalFile": 'play.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M8.55 3.99 L19 10.46 A1.8 1.8 0 0 1 19 13.54 L8.55 20.01 A1.8 1.8 0 0 1 5.8 18.47 V5.53 A1.8 1.8 0 0 1 8.55 3.99 Z"/></svg>';
}
```

## `./icons/system-plus`

```ts
export function registerSystemPlusIcon(): VioletIconDefinition;
export const systemPlusIcon: {
	readonly "name": 'system/plus';
	readonly "sourceId": 'system';
	readonly "originalFile": 'plus.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12 H20 M12 4 V20"/></svg>';
}
```

## `./icons/system-redo`

```ts
export function registerSystemRedoIcon(): VioletIconDefinition;
export const systemRedoIcon: {
	readonly "name": 'system/redo';
	readonly "sourceId": 'system';
	readonly "originalFile": 'redo.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15.25 3.5 L20.5 8.75 L15.25 14"/><path d="M20.5 8.75 H9 A5.5 5.5 0 0 0 9 19.75 H13.25"/></svg>';
}
```

## `./icons/system-refresh`

```ts
export function registerSystemRefreshIcon(): VioletIconDefinition;
export const systemRefreshIcon: {
	readonly "name": 'system/refresh';
	readonly "sourceId": 'system';
	readonly "originalFile": 'refresh.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 3.75 V9.5 H14.75"/><path d="M20 9 A8.5 8.5 0 1 0 20.05 14.75"/></svg>';
}
```

## `./icons/system-save`

```ts
export function registerSystemSaveIcon(): VioletIconDefinition;
export const systemSaveIcon: {
	readonly "name": 'system/save';
	readonly "sourceId": 'system';
	readonly "originalFile": 'save.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.75 5.75 A2 2 0 0 1 5.75 3.75 H14.9 L20.25 9.1 V18.25 A2 2 0 0 1 18.25 20.25 H5.75 A2 2 0 0 1 3.75 18.25 Z"/><path d="M8.25 7.75 H12.5 M7.75 20.25 V13.5 H16.25 V20.25"/></svg>';
}
```

## `./icons/system-search`

```ts
export function registerSystemSearchIcon(): VioletIconDefinition;
export const systemSearchIcon: {
	readonly "name": 'system/search';
	readonly "sourceId": 'system';
	readonly "originalFile": 'search.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.75"/><path d="M15.4 15.4 L20.5 20.5"/></svg>';
}
```

## `./icons/system-settings`

```ts
export function registerSystemSettingsIcon(): VioletIconDefinition;
export const systemSettingsIcon: {
	readonly "name": 'system/settings';
	readonly "sourceId": 'system';
	readonly "originalFile": 'settings.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 5.57 L10.5 3.1 L13.5 3.1 L13.5 5.57 A6.6 6.6 0 0 1 16.82 7.49 L18.96 6.25 L20.46 8.85 L18.32 10.09 A6.6 6.6 0 0 1 18.32 13.91 L20.46 15.15 L18.96 17.75 L16.82 16.51 A6.6 6.6 0 0 1 13.5 18.43 L13.5 20.9 L10.5 20.9 L10.5 18.43 A6.6 6.6 0 0 1 7.18 16.51 L5.04 17.75 L3.54 15.15 L5.68 13.91 A6.6 6.6 0 0 1 5.68 10.09 L3.54 8.85 L5.04 6.25 L7.18 7.49 A6.6 6.6 0 0 1 10.5 5.57 Z"/><circle cx="12" cy="12" r="2.6"/></svg>';
}
```

## `./icons/system-shapes`

```ts
export function registerSystemShapesIcon(): VioletIconDefinition;
export const systemShapesIcon: {
	readonly "name": 'system/shapes';
	readonly "sourceId": 'system';
	readonly "originalFile": 'shapes.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M11.18 3.3 A1 1 0 0 1 12.82 3.3 L16.4 8.7 A0.9 0.9 0 0 1 15.65 10.1 H8.35 A0.9 0.9 0 0 1 7.6 8.7 Z"/><rect x="3.5" y="13.53" width="6.68" height="6.68" rx="1.45"/><circle cx="17.15" cy="16.87" r="3.5"/></svg>';
}
```

## `./icons/system-sort-ascending`

```ts
export function registerSystemSortAscendingIcon(): VioletIconDefinition;
export const systemSortAscendingIcon: {
	readonly "name": 'system/sort-ascending';
	readonly "sourceId": 'system';
	readonly "originalFile": 'sort-ascending.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18 L12 6"/><path d="M8 10 L12 6 L16 10"/></svg>';
}
```

## `./icons/system-sort-descending`

```ts
export function registerSystemSortDescendingIcon(): VioletIconDefinition;
export const systemSortDescendingIcon: {
	readonly "name": 'system/sort-descending';
	readonly "sourceId": 'system';
	readonly "originalFile": 'sort-descending.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6 L12 18"/><path d="M8 14 L12 18 L16 14"/></svg>';
}
```

## `./icons/system-sparkle`

```ts
export function registerSystemSparkleIcon(): VioletIconDefinition;
export const systemSparkleIcon: {
	readonly "name": 'system/sparkle';
	readonly "sourceId": 'system';
	readonly "originalFile": 'sparkle.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5 C10.6 11 12 12.4 18 13 C12 13.6 10.6 15 10 21 C9.4 15 8 13.6 2.97 13 C8 12.4 9.4 11 10 5 Z"/><path d="M18.25 3 V8.5 M15.5 5.75 H21"/></svg>';
}
```

## `./icons/system-stop`

```ts
export function registerSystemStopIcon(): VioletIconDefinition;
export const systemStopIcon: {
	readonly "name": 'system/stop';
	readonly "sourceId": 'system';
	readonly "originalFile": 'stop.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8.5 A2.5 2.5 0 0 1 8.5 6 L15.5 6 A2.5 2.5 0 0 1 18 8.5 L18 15.5 A2.5 2.5 0 0 1 15.5 18 L8.5 18 A2.5 2.5 0 0 1 6 15.5 Z" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-target`

```ts
export function registerSystemTargetIcon(): VioletIconDefinition;
export const systemTargetIcon: {
	readonly "name": 'system/target';
	readonly "sourceId": 'system';
	readonly "originalFile": 'target.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7.25"/><path d="M12 3 V6.5 M12 17.5 V21 M3 12 H6.5 M17.5 12 H21"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/></svg>';
}
```

## `./icons/system-type`

```ts
export function registerSystemTypeIcon(): VioletIconDefinition;
export const systemTypeIcon: {
	readonly "name": 'system/type';
	readonly "sourceId": 'system';
	readonly "originalFile": 'type.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 8 V5.75 A1.25 1.25 0 0 1 5.75 4.5 H18.25 A1.25 1.25 0 0 1 19.5 5.75 V8 M12 4.5 V19.5 M8.5 19.5 H15.5"/></svg>';
}
```

## `./icons/system-undo`

```ts
export function registerSystemUndoIcon(): VioletIconDefinition;
export const systemUndoIcon: {
	readonly "name": 'system/undo';
	readonly "sourceId": 'system';
	readonly "originalFile": 'undo.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M8.75 3.5 L3.5 8.75 L8.75 14"/><path d="M3.5 8.75 H15 A5.5 5.5 0 0 1 15 19.75 H10.75"/></svg>';
}
```

## `./icons/system-upload`

```ts
export function registerSystemUploadIcon(): VioletIconDefinition;
export const systemUploadIcon: {
	readonly "name": 'system/upload';
	readonly "sourceId": 'system';
	readonly "originalFile": 'upload.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15.5 V3.5 M6.75 8.75 L12 3.5 L17.25 8.75"/><path d="M3.5 14 V18 A2 2 0 0 0 5.5 20 H18.5 A2 2 0 0 0 20.5 18 V14"/></svg>';
}
```

## `./icons/system-video`

```ts
export function registerSystemVideoIcon(): VioletIconDefinition;
export const systemVideoIcon: {
	readonly "name": 'system/video';
	readonly "sourceId": 'system';
	readonly "originalFile": 'video.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="12.8" height="14" rx="2.25"/><path d="M15.8 10 L20.05 7.2 A0.55 0.55 0 0 1 20.9 7.66 V16.34 A0.55 0.55 0 0 1 20.05 16.8 L15.8 14"/></svg>';
}
```

## `./icons/system-warning`

```ts
export function registerSystemWarningIcon(): VioletIconDefinition;
export const systemWarningIcon: {
	readonly "name": 'system/warning';
	readonly "sourceId": 'system';
	readonly "originalFile": 'warning.svg';
	readonly "svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10.25 6.73 A2 2 0 0 1 13.75 6.73 L19.44 16.93 A2 2 0 0 1 17.69 19.9 L6.31 19.9 A2 2 0 0 1 4.56 16.93 Z"/><path d="M12 9.5 L12 13.5"/><circle cx="12" cy="16.6" r="1.1" fill="currentColor" stroke="none"/></svg>';
}
```

## `./image`

```ts
export class VioletImage extends FASTElement {
	constructor();
	imageFailed: boolean;
	src: string;
	alt: string;
	fit: VioletImageFit;
	ratio: VioletImageRatio;
	shape: VioletImageShape;
	loading: VioletImageLoading;
	decorative: boolean;
	connectedCallback(): void;
	srcChanged(): void;
	get showImage(): boolean;
	get computedAlt(): string;
	get accessibleRole(): string | null;
	get accessibleLabel(): string | null;
	handleImageError(): void;
}
export type VioletImageFit = 'cover' | 'contain' | 'fill';
export type VioletImageLoading = 'eager' | 'lazy';
export type VioletImageRatio = 'square' | 'auto' | 'landscape' | 'portrait' | 'video';
export type VioletImageShape = 'square' | 'circle' | 'rounded';
export const violetImageDefinition: {
	name: string;
	template: ViewTemplate<VioletImage, any>;
	styles: ElementStyles;
}
```

## `./image/define`

```ts
export function defineVioletImage(registry?: CustomElementRegistry): Promise<void>;
```

## `./listbox`

```ts
export class VioletListbox extends FASTElement {
	constructor();
	activeValue: string;
	label: string;
	disabled: boolean;
	multiple: boolean;
	selectionFollowsFocus: boolean;
	selectedValues: string[];
	readonly listboxId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get activeOptionId(): string;
	handleSlotChange(): void;
	handleFocus(): void;
	handlePointerDown(): boolean;
	handleKeydown(event: KeyboardEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	activeValueChanged(): void;
	selectedValuesChanged(): void;
	selectValue(nextValue: string, emit?: boolean): void;
	toggleValue(nextValue: string, emit?: boolean): void;
	toggleAll(): void;
}
export const violetListboxDefinition: {
	name: string;
	template: ViewTemplate<VioletListbox, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetListboxExtensions: FASTElementExtension[];
```

## `./listbox/define`

```ts
export function defineVioletListbox(registry?: CustomElementRegistry): Promise<void>;
```

## `./menu`

```ts
export class VioletMenu extends FASTElement {
	constructor();
	open: boolean;
	label: string;
	readonly panelId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	toggle(): void;
	show(): void;
	hide(): void;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handlePanelKeydown(event: KeyboardEvent): boolean;
	handleToggle(event: ToggleEvent): void;
	handleItemsSlotChange(): void;
	openChanged(): void;
}
export const violetMenuDefinition: {
	name: string;
	template: ViewTemplate<VioletMenu, any>;
	styles: ElementStyles;
}
```

## `./menu-item`

```ts
export class VioletMenuItem extends FASTElement {
	constructor();
	disabled: boolean;
	handleClick(event: Event): void;
	get labelText(): string;
}
export const violetMenuItemDefinition: {
	name: string;
	template: ViewTemplate<VioletMenuItem, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./menu-item/define`

```ts
export function defineVioletMenuItem(registry?: CustomElementRegistry): Promise<void>;
```

## `./menu/define`

```ts
export function defineVioletMenu(registry?: CustomElementRegistry): Promise<void>;
```

## `./message`

```ts
export class VioletMessage extends FASTElement {
	constructor();
	hasAvatar: boolean;
	hasMeta: boolean;
	messageRole: string;
	tone: string;
	streaming: boolean;
	handleAvatarSlotChange(): void;
	handleMetaSlotChange(): void;
}
export type VioletMessageRole = 'user' | 'assistant' | 'system';
export type VioletMessageTone = 'default' | 'success' | 'error' | 'muted';
export const violetMessageDefinition: {
	name: string;
	template: ViewTemplate<VioletMessage, any>;
	styles: ElementStyles;
}
```

## `./message-media`

```ts
export class VioletMessageMedia extends FASTElement {
	constructor();
	src: string;
	mediaType: string;
	filename: string;
	alt: string;
	allowedOrigins: string;
	connectedCallback(): void;
	isSourceAllowed(): boolean;
	handleImageError(): void;
	renderMedia(): ReturnType<typeof html>;
}
export const violetMessageMediaDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageMedia, any>;
	styles: ElementStyles;
}
```

## `./message-media/define`

```ts
export function defineVioletMessageMedia(registry?: CustomElementRegistry): Promise<void>;
```

## `./message-status`

```ts
export class VioletMessageStatus extends FASTElement {
	constructor();
	status: string;
	defaultText(): string;
}
export type VioletMessageStatusType = 'submitted' | 'streaming' | 'error' | 'cancelled' | 'retrying';
export const violetMessageStatusDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageStatus, any>;
	styles: ElementStyles;
}
```

## `./message-status/define`

```ts
export function defineVioletMessageStatus(registry?: CustomElementRegistry): Promise<void>;
```

## `./message-text`

```ts
export class VioletMessageText extends FASTElement {
	constructor();
	state: string;
}
export type VioletMessageTextState = 'streaming' | 'done';
export const violetMessageTextDefinition: {
	name: string;
	template: ViewTemplate<VioletMessageText, any>;
	styles: ElementStyles;
}
```

## `./message-text/define`

```ts
export function defineVioletMessageText(registry?: CustomElementRegistry): Promise<void>;
```

## `./message/define`

```ts
export function defineVioletMessage(registry?: CustomElementRegistry): Promise<void>;
```

## `./option`

```ts
export class VioletOption extends FASTElement {
	constructor();
	hasDescription: boolean;
	groupDisabled: boolean;
	label: string;
	selected: boolean;
	active: boolean;
	disabled: boolean;
	readonly optionId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	selectedChanged(): void;
	disabledChanged(): void;
	groupDisabledChanged(): void;
	labelChanged(): void;
	handleDescriptionSlotChange(): void;
	handleClick(event: Event): void;
	get labelText(): string;
	get isDisabled(): boolean;
}
export const violetOptionDefinition: {
	name: string;
	template: ViewTemplate<VioletOption, any>;
	styles: ElementStyles;
}
export const violetOptionExtensions: FASTElementExtension[];
```

## `./option-group`

```ts
export class VioletOptionGroup extends FASTElement {
	constructor();
	label: string;
	disabled: boolean;
	labelId: string;
	connectedCallback(): void;
	labelChanged(): void;
	disabledChanged(): void;
}
export const violetOptionGroupDefinition: {
	name: string;
	template: ViewTemplate<VioletOptionGroup, any>;
	styles: ElementStyles;
}
```

## `./option-group/define`

```ts
export function defineVioletOptionGroup(registry?: CustomElementRegistry): Promise<void>;
```

## `./option/define`

```ts
export function defineVioletOption(registry?: CustomElementRegistry): Promise<void>;
```

## `./pack/*`

File: `./dist/pack/*`

## `./package.json`

File: `./package.json`

## `./pagination`

```ts
export class VioletPagination extends FASTElement {
	constructor();
	label: string;
	disabled: boolean;
	page: number;
	pageCount: number;
	siblingCount: number;
	boundaryCount: number;
	connectedCallback(): void;
	disabledChanged(): void;
	pageChanged(): void;
	pageCountChanged(): void;
	siblingCountChanged(): void;
	boundaryCountChanged(): void;
	goPrevious(): void;
	goNext(): void;
	goToPage(nextPage: number): void;
}
export const violetPaginationDefinition: {
	name: string;
	template: ViewTemplate<VioletPagination, any>;
	styles: ElementStyles;
}
```

## `./pagination/define`

```ts
export function defineVioletPagination(registry?: CustomElementRegistry): Promise<void>;
```

## `./persona`

```ts
export class VioletPersona extends FASTElement {
	constructor();
	imageFailed: boolean;
	tone: string;
	label: string;
	src: string;
	initials: string;
	decorative: boolean;
	size: 'sm' | 'md' | 'lg' | 'xs' | 'xl';
	readonly personaId: string;
	connectedCallback(): void;
	labelChanged(): void;
	initialsChanged(): void;
	srcChanged(): void;
	handleImageError(): void;
	get accessibleLabel(): string;
	get displayInitials(): string;
}
export const violetPersonaDefinition: {
	name: string;
	template: ViewTemplate<VioletPersona, any>;
	styles: ElementStyles;
}
```

## `./persona/define`

```ts
export function defineVioletPersona(registry?: CustomElementRegistry): Promise<void>;
```

## `./plan-steps`

```ts
export interface VioletPlanStep {
	id: string;
	label: string;
	status: VioletPlanStepStatus;
	detail?: string;
}
export type VioletPlanStepStatus = 'pending' | 'in_progress' | 'complete' | 'failed' | 'skipped';
export class VioletPlanSteps extends FASTElement {
	constructor();
	label: string;
	steps: VioletPlanStep[];
	get summary(): string;
	markerFor(step: VioletPlanStep, index: number): string | ViewTemplate<any, any>;
}
export const violetPlanStepsDefinition: {
	name: string;
	template: ViewTemplate<VioletPlanSteps, any>;
	styles: ElementStyles;
}
```

## `./plan-steps/define`

```ts
export function defineVioletPlanSteps(registry?: CustomElementRegistry): Promise<void>;
```

## `./popover`

```ts
export class VioletPopover extends FASTElement {
	constructor();
	open: boolean;
	positioning: string;
	anchor: string;
	readonly surfaceId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	show(): void;
	hide(): void;
	toggle(): void;
	handleTriggerPointerDown(): boolean;
	handleTriggerClick(event?: MouseEvent): void;
	handleToggle(event: ToggleEvent): void;
}
export const violetPopoverDefinition: {
	name: string;
	template: ViewTemplate<VioletPopover, any>;
	styles: ElementStyles;
}
```

## `./popover/define`

```ts
export function defineVioletPopover(registry?: CustomElementRegistry): Promise<void>;
```

## `./progress`

```ts
export class VioletProgress extends FASTElement {
	constructor();
	label: string;
	value: string;
	max: string;
	valueText: string;
	readonly labelId: string;
	get normalizedMax(): string;
	get progressValueAttribute(): string | null;
	get accessibleLabel(): string;
	get showValueLabel(): boolean;
	get valueLabel(): string;
}
export const violetProgressDefinition: {
	name: string;
	template: ViewTemplate<VioletProgress, any>;
	styles: ElementStyles;
}
```

## `./progress/define`

```ts
export function defineVioletProgress(registry?: CustomElementRegistry): Promise<void>;
```

## `./radio`

```ts
export class VioletRadio extends FASTElement {
	constructor();
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	disabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get effectiveDisabled(): boolean;
	setCheckedFromGroup(checked: boolean): void;
	setGroupDisabled(disabled: boolean): void;
	get managedTabIndex(): number | null;
	set managedTabIndex(tabIndex: number | null);
	setManagedTabIndex(tabIndex: number | null): void;
	handleClick(event: Event): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	checkedChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	valueChanged(): void;
	get controlAriaLabel(): string | null;
	handleKeydown: (event: KeyboardEvent) => void;
}
export const violetRadioDefinition: {
	name: string;
	template: ViewTemplate<VioletRadio, any>;
	styles: ElementStyles;
}
```

## `./radio-group`

```ts
export class VioletRadioGroup extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	radios: VioletRadio[];
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	required: boolean;
	orientation: VioletRadioGroupOrientation;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	radiosChanged(): void;
	labelChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	requiredChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	handleRadioChange: (event: Event) => true;
	handleKeydown: (event: KeyboardEvent) => void;
}
export type VioletRadioGroupOrientation = 'vertical' | 'horizontal';
export const violetRadioGroupDefinition: {
	name: string;
	template: ViewTemplate<VioletRadioGroup, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./radio-group/define`

```ts
export function defineVioletRadioGroup(registry?: CustomElementRegistry): Promise<void>;
```

## `./radio/define`

```ts
export function defineVioletRadio(registry?: CustomElementRegistry): Promise<void>;
```

## `./range-slider`

```ts
export class VioletRangeSlider extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputStartId: string;
	readonly inputEndId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	readonly labelId: string;
	readonly labelStartId: string;
	readonly labelEndId: string;
	label: string;
	supportingText: string;
	errorText: string;
	valueStart: string;
	valueEnd: string;
	min: string;
	max: string;
	step: string;
	name: string;
	labelStart: string;
	labelEnd: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	showTicks: boolean;
	orientation: VioletRangeSliderOrientation;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	connectedCallback(): void;
	formResetCallback(): void;
	valueStartChanged(): void;
	valueEndChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	disabledChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	get validationMessageText(): string;
	thumbLabelledBy(thumb: 'start' | 'end'): string;
	get describedByIds(): string;
	get value(): string;
	get controlStyle(): string;
	get tickStyle(): string;
	get tickImage(): string;
	handleKeyDown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handlePointerDown(event: PointerEvent, thumb: 'start' | 'end'): void;
	disconnectedCallback(): void;
	get minAsNumber(): number;
	get maxAsNumber(): number;
	get stepAsNumber(): number;
	get valueStartAsNumber(): number;
	get valueEndAsNumber(): number;
	get startPercent(): string;
	get endPercent(): string;
	get midPercent(): string;
}
export type VioletRangeSliderOrientation = 'vertical' | 'horizontal';
export const violetRangeSliderDefinition: {
	name: string;
	template: ViewTemplate<VioletRangeSlider, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./range-slider/define`

```ts
export function defineVioletRangeSlider(registry?: CustomElementRegistry): Promise<void>;
```

## `./reasoning-block`

```ts
export class VioletReasoningBlock extends FASTElement {
	constructor();
	expanded: boolean;
	state: string;
	label: string;
	connectedCallback(): void;
	toggleExpanded(): void;
	handleToggleClick(): void;
}
export type VioletReasoningState = 'streaming' | 'done';
export const violetReasoningBlockDefinition: {
	name: string;
	template: ViewTemplate<VioletReasoningBlock, any>;
	styles: ElementStyles;
}
```

## `./reasoning-block/define`

```ts
export function defineVioletReasoningBlock(registry?: CustomElementRegistry): Promise<void>;
```

## `./segment`

```ts
export class VioletSegment extends FASTElement {
	constructor();
	checked: boolean;
	disabled: boolean;
	value: string;
	disabledChanged(): void;
	get effectiveDisabled(): boolean;
	get buttonTabIndex(): number;
	setManagedTabIndex(tabIndex: number | null): void;
	setCheckedFromGroup(checked: boolean): void;
	setGroupDisabled(disabled: boolean): void;
	focusButton(options?: FocusOptions): void;
	handleClick(): void;
}
export const violetSegmentDefinition: {
	name: string;
	template: ViewTemplate<VioletSegment, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./segment/define`

```ts
export function defineVioletSegment(registry?: CustomElementRegistry): Promise<void>;
```

## `./segmented-control`

```ts
export class VioletSegmentedControl extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	segments: VioletSegment[];
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	focus(options?: FocusOptions): void;
	handleSlotChange(): void;
	valueChanged(): void;
	labelChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	nameChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	requiredChanged(): void;
	handleSelectRequest(event: CustomEvent<{ value: string; }>): true;
	handleSegmentDisabledChange(event: Event): true;
	handleKeydown(event: KeyboardEvent): void;
	get displayErrorText(): string;
}
export const violetSegmentedControlDefinition: {
	name: string;
	template: ViewTemplate<VioletSegmentedControl, any>;
	styles: ElementStyles;
}
```

## `./segmented-control/define`

```ts
export function defineVioletSegmentedControl(registry?: CustomElementRegistry): Promise<void>;
```

## `./select`

```ts
export class VioletSelect extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	open: boolean;
	validationMessageText: string;
	activeValue: string;
	label: string;
	placeholder: string;
	supportingText: string;
	errorText: string;
	name: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	readonly triggerId: string;
	readonly labelId: string;
	readonly valueId: string;
	readonly listboxId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get value(): string;
	set value(next: string);
	attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get options(): VioletOption[];
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	get selectedLabel(): string;
	get activeOptionId(): string;
	get describedBy(): string;
	get displayErrorText(): string;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	handleSlotChange(): void;
	handleTriggerClick(): void;
	handleTriggerKeydown(event: KeyboardEvent): boolean;
	handleListboxKeydown(event: KeyboardEvent): boolean;
	handleControlFocusOut(event: FocusEvent): boolean;
	handleRequestSelect(event: CustomEvent<{ value?: string; }>): true;
	activeValueChanged(): void;
	nameChanged(): void;
	openChanged(): void;
	requiredChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	show(): void;
	hide(): void;
	selectValue(nextValue: string): void;
}
export const violetSelectDefinition: {
	name: string;
	template: ViewTemplate<VioletSelect, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetSelectExtensions: FASTElementExtension[];
```

## `./select/define`

```ts
export function defineVioletSelect(registry?: CustomElementRegistry): Promise<void>;
```

## `./skeleton`

```ts
export class VioletSkeleton extends FASTElement {
	constructor();
	shape: VioletSkeletonShape;
	size: VioletSkeletonSize;
	lines: string;
	animated: boolean;
	connectedCallback(): void;
}
export type VioletSkeletonShape = 'circle' | 'text' | 'rect';
export type VioletSkeletonSize = 'sm' | 'md' | 'lg';
export const violetSkeletonDefinition: {
	name: string;
	template: ViewTemplate<VioletSkeleton, any>;
	styles: ElementStyles;
}
```

## `./skeleton/define`

```ts
export function defineVioletSkeleton(registry?: CustomElementRegistry): Promise<void>;
```

## `./slider`

```ts
export class VioletSlider extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	label: string;
	supportingText: string;
	errorText: string;
	valueText: string;
	value: string;
	min: string;
	max: string;
	step: string;
	name: string;
	required: boolean;
	orientation: VioletSliderOrientation;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	showFill: boolean;
	showTicks: boolean;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	connectedCallback(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	nameChanged(): void;
	valueChanged(): void;
	errorTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	orientationChanged(): void;
	get displayErrorText(): string;
	get validationMessageText(): string;
	get describedByIds(): string;
	get controlStyle(): string;
	get tickStyle(): string;
	get tickImage(): string;
	handleKeyDown(event: KeyboardEvent): boolean;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	handlePointerDown(event: PointerEvent): void;
	disconnectedCallback(): void;
	get minAsNumber(): number;
	get maxAsNumber(): number;
	get stepAsNumber(): number;
	get valueAsNumber(): number;
	get percent(): string;
}
export type VioletSliderOrientation = 'vertical' | 'horizontal';
export const violetSliderDefinition: {
	name: string;
	template: ViewTemplate<VioletSlider, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./slider/define`

```ts
export function defineVioletSlider(registry?: CustomElementRegistry): Promise<void>;
```

## `./snackbar`

```ts
export class VioletSnackbar extends FASTElement {
	constructor();
	hasAction: boolean;
	open: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	timeout: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(previous: boolean | undefined, next: boolean): void;
	timeoutChanged(): void;
	handleActionSlotChange(): void;
	dismiss(reason: 'timeout' | 'dismiss-button'): void;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
}
export type VioletSnackbarAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletSnackbarTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export const violetSnackbarDefinition: {
	name: string;
	template: ViewTemplate<VioletSnackbar, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./snackbar/define`

```ts
export function defineVioletSnackbar(registry?: CustomElementRegistry): Promise<void>;
```

## `./source-citation`

```ts
export class VioletSourceCitation extends FASTElement {
	constructor();
	type: string;
	href: string;
	sourceTitle: string;
	sourceId: string;
	mediaType: string;
	index: string;
	connectedCallback(): void;
}
export type VioletSourceCitationType = 'url' | 'document';
export const violetSourceCitationDefinition: {
	name: string;
	template: ViewTemplate<VioletSourceCitation, any>;
	styles: ElementStyles;
}
```

## `./source-citation/define`

```ts
export function defineVioletSourceCitation(registry?: CustomElementRegistry): Promise<void>;
```

## `./spinner`

```ts
export class VioletSpinner extends FASTElement {
	constructor();
	label: string;
	decorative: boolean;
	size: 'sm' | 'md' | 'lg';
	get accessibleLabel(): string;
}
export type VioletSpinnerSize = 'sm' | 'md' | 'lg';
export const violetSpinnerDefinition: {
	name: string;
	template: ViewTemplate<VioletSpinner, any>;
	styles: ElementStyles;
}
```

## `./spinner/define`

```ts
export function defineVioletSpinner(registry?: CustomElementRegistry): Promise<void>;
```

## `./state-contracts.json`

File: `./state-contracts.json`

## `./switch`

```ts
export class VioletSwitch extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	hasSupporting: boolean;
	hasLabel: boolean;
	get displayErrorText(): string;
	checked: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	inline: boolean;
	invalid: boolean;
	errorText: string;
	name: string;
	value: string;
	required: boolean;
	readonly controlId: string;
	readonly supportingTextId: string;
	readonly errorTextId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleChange(event: Event): void;
	handleTrackClick(): void;
	handleDefaultSlotChange(): void;
	handleSupportingSlotChange(): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get explicitAriaLabel(): string | null;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	checkedChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	requiredChanged(): void;
	valueChanged(): void;
	nameChanged(): void;
}
export const violetSwitchDefinition: {
	name: string;
	template: ViewTemplate<VioletSwitch, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./switch/define`

```ts
export function defineVioletSwitch(registry?: CustomElementRegistry): Promise<void>;
```

## `./tab`

```ts
export class VioletTab extends FASTElement {
	constructor();
	disabled: boolean;
	get effectiveDisabled(): boolean;
	setDisabledFromTabs(disabled: boolean): void;
	syncPresentation(appearance: VioletTabInternalAppearance, orientation: VioletTabInternalOrientation): void;
}
export const violetTabDefinition: {
	name: string;
	template: ViewTemplate<VioletTab, any>;
	styles: ElementStyles;
}
```

## `./tab-panel`

```ts
export class VioletTabPanel extends FASTElement {
	constructor();
}
export const violetTabPanelDefinition: {
	name: string;
	template: ViewTemplate<VioletTabPanel, any>;
	styles: ElementStyles;
}
```

## `./tab-panel/define`

```ts
export function defineVioletTabPanel(registry?: CustomElementRegistry): Promise<void>;
```

## `./tab/define`

```ts
export function defineVioletTab(registry?: CustomElementRegistry): Promise<void>;
```

## `./tabs`

```ts
export class VioletTabs extends FASTElement {
	constructor();
	tabs: VioletTab[];
	panels: VioletTabPanel[];
	hasPanels: boolean;
	appearance: VioletTabsAppearance;
	disabled: boolean;
	orientation: VioletTabsOrientation;
	activeid: string;
	label: string;
	activetab: VioletTab | null;
	connectedCallback(): void;
	disconnectedCallback(): void;
	appearanceChanged(): void;
	disabledChanged(): void;
	orientationChanged(): void;
	activeidChanged(_previous?: string, _next?: string): void;
	handleTabSlotChange(): void;
	handlePanelSlotChange(): void;
}
export type VioletTabsAppearance = 'open' | 'closed' | 'mixed';
export type VioletTabsOrientation = 'vertical' | 'horizontal';
export const violetTabsDefinition: {
	name: string;
	template: ViewTemplate<VioletTabs, any>;
	styles: ElementStyles;
}
```

## `./tabs/define`

```ts
export function defineVioletTabs(registry?: CustomElementRegistry): Promise<void>;
```

## `./task-status`

```ts
export type VioletTaskState = 'cancelled' | 'failed' | 'working' | 'input_required' | 'completed';
export class VioletTaskStatus extends FASTElement {
	constructor();
	state: VioletTaskState;
	heading: string;
	message: string;
	cancellable: boolean;
	cancelLabel: string;
	respondLabel: string;
	get current(): VioletTaskState;
	get canCancel(): boolean;
	get marker(): ViewTemplate<any, any>;
	handleRespond(): void;
	handleCancel(): void;
	stateChanged(): void;
	cancellableChanged(): void;
}
export const violetTaskStatusDefinition: {
	name: string;
	template: ViewTemplate<VioletTaskStatus, any>;
	styles: ElementStyles;
}
```

## `./task-status/define`

```ts
export function defineVioletTaskStatus(registry?: CustomElementRegistry): Promise<void>;
```

## `./teaching-tip`

```ts
export class VioletTeachingTip extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasFooter: boolean;
	content: string;
	positioning: string;
	open: boolean;
	anchor: string;
	noCloseButton: boolean;
	currentStep: number;
	totalSteps: number;
	readonly tipId: string;
	readonly titleId: string;
	readonly anchorName: string;
	show(): void;
	hide(): void;
	handleCloseClick(): void;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	handleSlotChange(): void;
	handleTitleSlotChange(): void;
	handleFooterSlotChange(): void;
}
export type VioletTeachingTipPositioning = 'above' | 'below' | 'before' | 'after';
export const violetTeachingTipDefinition: {
	name: string;
	template: ViewTemplate<VioletTeachingTip, any>;
	styles: ElementStyles;
}
```

## `./teaching-tip/define`

```ts
export function defineVioletTeachingTip(registry?: CustomElementRegistry): Promise<void>;
```

## `./text`

```ts
export class VioletText extends FASTElement {
	constructor();
	as: VioletTextAs;
	variant: VioletTextVariant;
	tone: VioletTextTone;
	truncate: boolean;
}
export type VioletTextAs = 'small' | 'strong' | 'span' | 'p' | 'label' | 'h1' | 'h2' | 'h3' | 'h4';
export type VioletTextTone = 'default' | 'success' | 'warning' | 'danger' | 'secondary' | 'muted';
export type VioletTextVariant = 'label' | 'body' | 'caption' | 'title-sm' | 'title-md';
export const violetTextDefinition: {
	name: string;
	template: ViewTemplate<VioletText, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./text-area`

```ts
export class VioletTextArea extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get displayErrorText(): string;
	label: string;
	placeholder: string;
	value: string;
	supportingText: string;
	errorText: string;
	maxLength: number | null;
	rows: number;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	readonly: boolean;
	invalid: boolean;
	name: string;
	required: boolean;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	valueChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	readonlyChanged(): void;
	requiredChanged(): void;
}
export const violetTextAreaDefinition: {
	name: string;
	template: ViewTemplate<VioletTextArea, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./text-area/define`

```ts
export function defineVioletTextArea(registry?: CustomElementRegistry): Promise<void>;
```

## `./text-field`

```ts
export class VioletTextField extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	get displayErrorText(): string;
	label: string;
	placeholder: string;
	value: string;
	type: VioletTextFieldType;
	supportingText: string;
	errorText: string;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	readonly: boolean;
	invalid: boolean;
	name: string;
	required: boolean;
	min?: string | null;
	max?: string | null;
	step?: string | null;
	minLength?: number | null;
	maxLength?: number | null;
	pattern?: string | null;
	autocomplete?: string | null;
	inputMode: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	checkValidity(): boolean;
	reportValidity(): boolean;
	valueChanged(): void;
	typeChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	stepChanged(): void;
	minLengthChanged(): void;
	maxLengthChanged(): void;
	patternChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	disabledChanged(): void;
	invalidChanged(): void;
	readonlyChanged(): void;
	requiredChanged(): void;
}
export type VioletTextFieldType = 'number' | 'text' | 'url' | 'search' | 'email' | 'password' | 'tel' | 'date';
export const violetTextFieldDefinition: {
	name: string;
	template: ViewTemplate<VioletTextField, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./text-field/define`

```ts
export function defineVioletTextField(registry?: CustomElementRegistry): Promise<void>;
```

## `./text/define`

```ts
export function defineVioletText(registry?: CustomElementRegistry): Promise<void>;
```

## `./theme`

```ts
export const VIOLET_CSS_PREFIX: 'violet';
export const VIOLET_THEME_DEFAULT_PRESET: 'light';
export const VIOLET_THEME_PRESET_ATTRIBUTE: 'data-violet-theme';
export const VIOLET_THEME_ROOT_ATTRIBUTE: 'data-violet-theme-root';
export const VIOLET_TOKEN_TYPES: readonly ['color', 'dimension', 'duration', 'cubicBezier', 'fontWeight', 'fontFamily', 'number', 'shadow'];
export type VioletBuiltInThemePreset = 'light' | 'dark' | 'high-contrast' | 'high-contrast-dark';
export class VioletTheme extends FASTElement {
	constructor();
	preset: string;
	connectedCallback(): void;
	presetChanged(): void;
}
export type VioletThemePreset = string;
export interface VioletThemeSet {
	readonly defaultPreset: string;
	readonly presets: Readonly<Record<string, readonly VioletThemeToken[]>>;
}
export interface VioletThemeSetGap {
	readonly preset: string;
	readonly id: string;
	readonly property: string;
}
export interface VioletThemeSetGaps {
	readonly problems: readonly string[];
	readonly missing: readonly VioletThemeSetGap[];
	readonly complete: boolean;
}
export interface VioletThemeToken {
	readonly id: string;
	readonly value: string;
}
export interface VioletTokenInterface {
	readonly contractVersion: number;
	readonly cssPrefix?: string;
	readonly tokens: Readonly<Record<string, VioletTokenInterfaceEntry>>;
}
export interface VioletTokenInterfaceEntry {
	readonly property: string;
	readonly type: 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
	readonly reserved?: boolean;
}
export type VioletTokenType = 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
export function applyVioletThemePreset<T extends Document | HTMLElement>(target: T, preset?: VioletThemePreset): T;
export function applyVioletThemeRoot<T extends HTMLElement>(element: T, preset?: VioletThemePreset): T;
export function createVioletThemeCss(themeSet: VioletThemeSet): string;
export function findVioletThemeSetGaps(themeSet: VioletThemeSet, tokenInterface: VioletTokenInterface): VioletThemeSetGaps;
export function getVioletThemeDefaultPreset(): VioletThemePreset;
export function getVioletThemePreset(target?: Document | HTMLElement): VioletThemePreset;
export function getVioletThemePresets(): readonly VioletThemePreset[];
export function installVioletTheme(target?: Document | ShadowRoot): CSSStyleSheet;
export function installVioletThemeSet(themeSet: VioletThemeSet, target?: Document | ShadowRoot): CSSStyleSheet;
export function isVioletThemePreset(value: string | null | undefined): value is VioletThemePreset;
export function loadVioletBuiltInTheme(): Promise<string>;
export function normalizeVioletThemePreset(value: string | null | undefined): VioletThemePreset;
export function resetVioletThemeSet(): void;
export function validateVioletThemeSet(themeSet: VioletThemeSet): string[];
export const violetThemeBuiltInSet: {
	readonly defaultPreset: 'light';
	readonly presets: { readonly light: readonly [{ readonly id: 'color.accent.background'; readonly value: '#dfecf4'; }, { readonly id: 'color.accent.text'; readonly value: '#1b5f80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#181b1a'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#2f383e'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#262e33'; }, { readonly id: 'color.action.primary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(24, 27, 26, 0.07)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(24, 27, 26, 0.11)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(24, 27, 26, 0.15)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#181b1a'; }, { readonly id: 'color.border.strong'; readonly value: '#6b7d6e'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(24, 27, 26, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#c0daeb'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(27, 95, 128, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#1b5f80'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(24, 27, 26, 0.05)'; }, { readonly id: 'color.field.border'; readonly value: '#869089'; }, { readonly id: 'color.field.border.focus'; readonly value: '#28769e'; }, { readonly id: 'color.field.border.hover'; readonly value: '#48534b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#c42a1a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#5e6460'; }, { readonly id: 'color.field.text'; readonly value: '#181b1a'; }, { readonly id: 'color.focus.ring'; readonly value: '#28769e'; }, { readonly id: 'color.state.danger.background'; readonly value: '#f7e4df'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.success.background'; readonly value: '#dfeae3'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.success.text'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.warning.background'; readonly value: '#f3e8d2'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#92400e'; }, { readonly id: 'color.surface.card'; readonly value: '#f8f9f3'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#f4f0ea'; }, { readonly id: 'color.surface.pressed'; readonly value: '#d8dcd6'; }, { readonly id: 'color.surface.selected'; readonly value: '#dfecf4'; }, { readonly id: 'color.surface.subtle'; readonly value: '#e9e5de'; }, { readonly id: 'color.text.muted'; readonly value: '#5e6460'; }, { readonly id: 'color.text.primary'; readonly value: '#181b1a'; }, { readonly id: 'color.text.secondary'; readonly value: '#48534b'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.06), 0 1px 2px rgba(24, 27, 26, 0.06), 0 4px 10px -2px rgba(24, 27, 26, 0.06)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.05), 0 1px 2px rgba(24, 27, 26, 0.10)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.1)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly dark: readonly [{ readonly id: 'color.accent.background'; readonly value: '#162832'; }, { readonly id: 'color.accent.text'; readonly value: '#a1d4f3'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#d8dcd6'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#bec6bd'; }, { readonly id: 'color.action.primary.text'; readonly value: '#141515'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(244, 240, 234, 0.09)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(244, 240, 234, 0.13)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(244, 240, 234, 0.17)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.border.strong'; readonly value: '#999e9b'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(244, 240, 234, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#162832'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(61, 146, 191, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#a1d4f3'; }, { readonly id: 'color.field.background'; readonly value: 'rgba(0, 0, 0, 0.26)'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(244, 240, 234, 0.06)'; }, { readonly id: 'color.field.border'; readonly value: '#767b78'; }, { readonly id: 'color.field.border.focus'; readonly value: '#3d92bf'; }, { readonly id: 'color.field.border.hover'; readonly value: '#999e9b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#ff897a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#999e9b'; }, { readonly id: 'color.field.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.focus.ring'; readonly value: '#3d92bf'; }, { readonly id: 'color.state.danger.background'; readonly value: '#3d211d'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#ff897a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#ffab99'; }, { readonly id: 'color.state.success.background'; readonly value: '#1b2823'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.success.text'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.warning.background'; readonly value: '#3a2b18'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#f3d6a3'; }, { readonly id: 'color.surface.card'; readonly value: '#1b1c1c'; }, { readonly id: 'color.surface.floating'; readonly value: '#252727'; }, { readonly id: 'color.surface.highlight'; readonly value: '#333333'; }, { readonly id: 'color.surface.page'; readonly value: '#141515'; }, { readonly id: 'color.surface.pressed'; readonly value: 'rgba(244, 240, 234, 0.14)'; }, { readonly id: 'color.surface.selected'; readonly value: '#162832'; }, { readonly id: 'color.surface.subtle'; readonly value: '#202222'; }, { readonly id: 'color.text.muted'; readonly value: '#999e9b'; }, { readonly id: 'color.text.primary'; readonly value: '#f4f0ea'; }, { readonly id: 'color.text.secondary'; readonly value: '#CCCCCC'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.32), 0 6px 14px -2px rgba(0, 0, 0, 0.30)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.40)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.13), 0 6px 16px -2px rgba(0, 0, 0, 0.45), 0 22px 48px -8px rgba(0, 0, 0, 0.60)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.28)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast": readonly [{ readonly id: 'color.accent.background'; readonly value: '#ffffff'; }, { readonly id: 'color.accent.text'; readonly value: '#004A80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#A30000'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#8A0000'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#700000'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#333333'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#4D4D4D'; }, { readonly id: 'color.action.primary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#E6E6E6'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#000000'; }, { readonly id: 'color.border.strong'; readonly value: '#000000'; }, { readonly id: 'color.border.subtle'; readonly value: '#595959'; }, { readonly id: 'color.control.selected.background'; readonly value: '#E0E0E0'; }, { readonly id: 'color.control.selected.border'; readonly value: '#000000'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#000000'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#F2F2F2'; }, { readonly id: 'color.field.border'; readonly value: '#595959'; }, { readonly id: 'color.field.border.focus'; readonly value: '#000000'; }, { readonly id: 'color.field.border.hover'; readonly value: '#000000'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#A30000'; }, { readonly id: 'color.field.placeholder'; readonly value: '#3D3D3D'; }, { readonly id: 'color.field.text'; readonly value: '#000000'; }, { readonly id: 'color.focus.ring'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.border'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.text'; readonly value: '#A30000'; }, { readonly id: 'color.state.success.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.success.border'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.text'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.warning.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.warning.border'; readonly value: '#6B3200'; }, { readonly id: 'color.state.warning.text'; readonly value: '#6B3200'; }, { readonly id: 'color.surface.card'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.pressed'; readonly value: '#E6E6E6'; }, { readonly id: 'color.surface.selected'; readonly value: '#E0E0E0'; }, { readonly id: 'color.surface.subtle'; readonly value: '#F2F2F2'; }, { readonly id: 'color.text.muted'; readonly value: '#3D3D3D'; }, { readonly id: 'color.text.primary'; readonly value: '#000000'; }, { readonly id: 'color.text.secondary'; readonly value: '#1F1F1F'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #000000'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #000000'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast-dark": readonly [{ readonly id: 'color.accent.background'; readonly value: '#000000'; }, { readonly id: 'color.accent.text'; readonly value: '#8FC8FF'; }, { readonly id: 'color.action.danger.background'; readonly value: '#FF8A80'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#FFA399'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#FFBDB5'; }, { readonly id: 'color.action.danger.text'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#B3B3B3'; }, { readonly id: 'color.action.primary.text'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#1A1A1A'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#333333'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.border.strong'; readonly value: '#ffffff'; }, { readonly id: 'color.border.subtle'; readonly value: '#A6A6A6'; }, { readonly id: 'color.control.selected.background'; readonly value: '#1F1F1F'; }, { readonly id: 'color.control.selected.border'; readonly value: '#ffffff'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background'; readonly value: '#000000'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#1A1A1A'; }, { readonly id: 'color.field.border'; readonly value: '#A6A6A6'; }, { readonly id: 'color.field.border.focus'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.hover'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#FF8A80'; }, { readonly id: 'color.field.placeholder'; readonly value: '#CCCCCC'; }, { readonly id: 'color.field.text'; readonly value: '#ffffff'; }, { readonly id: 'color.focus.ring'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.background'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.border'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.text'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.success.background'; readonly value: '#000000'; }, { readonly id: 'color.state.success.border'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.text'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.warning.background'; readonly value: '#000000'; }, { readonly id: 'color.state.warning.border'; readonly value: '#FFC25C'; }, { readonly id: 'color.state.warning.text'; readonly value: '#FFC25C'; }, { readonly id: 'color.surface.card'; readonly value: '#000000'; }, { readonly id: 'color.surface.floating'; readonly value: '#000000'; }, { readonly id: 'color.surface.highlight'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.page'; readonly value: '#000000'; }, { readonly id: 'color.surface.pressed'; readonly value: '#1A1A1A'; }, { readonly id: 'color.surface.selected'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.subtle'; readonly value: '#0D0D0D'; }, { readonly id: 'color.text.muted'; readonly value: '#CCCCCC'; }, { readonly id: 'color.text.primary'; readonly value: '#ffffff'; }, { readonly id: 'color.text.secondary'; readonly value: '#E6E6E6'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #ffffff'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #ffffff'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; };
}
export const violetThemeCssText: string;
export const violetThemeDeclarations: string;
export const violetThemeDeclarationsByPreset: {
	readonly light: string;
	readonly dark: string;
	readonly "high-contrast": string;
	readonly "high-contrast-dark": string;
}
export const violetThemeDefinition: {
	name: string;
	template: ViewTemplate<VioletTheme, any>;
	styles: ElementStyles;
}
export const violetThemePresets: readonly ['light', 'dark', 'high-contrast', 'high-contrast-dark'];
export function violetTokenProperty(id: string): string;
```

## `./theme-builtin`

```ts
export const violetThemeBuiltInSet: {
	readonly defaultPreset: 'light';
	readonly presets: { readonly light: readonly [{ readonly id: 'color.accent.background'; readonly value: '#dfecf4'; }, { readonly id: 'color.accent.text'; readonly value: '#1b5f80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#181b1a'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#2f383e'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#262e33'; }, { readonly id: 'color.action.primary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(24, 27, 26, 0.07)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(24, 27, 26, 0.11)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(24, 27, 26, 0.15)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#181b1a'; }, { readonly id: 'color.border.strong'; readonly value: '#6b7d6e'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(24, 27, 26, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#c0daeb'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(27, 95, 128, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#1b5f80'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(24, 27, 26, 0.05)'; }, { readonly id: 'color.field.border'; readonly value: '#869089'; }, { readonly id: 'color.field.border.focus'; readonly value: '#28769e'; }, { readonly id: 'color.field.border.hover'; readonly value: '#48534b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#c42a1a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#5e6460'; }, { readonly id: 'color.field.text'; readonly value: '#181b1a'; }, { readonly id: 'color.focus.ring'; readonly value: '#28769e'; }, { readonly id: 'color.state.danger.background'; readonly value: '#f7e4df'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#c42a1a'; }, { readonly id: 'color.state.success.background'; readonly value: '#dfeae3'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.success.text'; readonly value: '#2c5e4b'; }, { readonly id: 'color.state.warning.background'; readonly value: '#f3e8d2'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#92400e'; }, { readonly id: 'color.surface.card'; readonly value: '#f8f9f3'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#f4f0ea'; }, { readonly id: 'color.surface.pressed'; readonly value: '#d8dcd6'; }, { readonly id: 'color.surface.selected'; readonly value: '#dfecf4'; }, { readonly id: 'color.surface.subtle'; readonly value: '#e9e5de'; }, { readonly id: 'color.text.muted'; readonly value: '#5e6460'; }, { readonly id: 'color.text.primary'; readonly value: '#181b1a'; }, { readonly id: 'color.text.secondary'; readonly value: '#48534b'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.06), 0 1px 2px rgba(24, 27, 26, 0.06), 0 4px 10px -2px rgba(24, 27, 26, 0.06)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.05), 0 1px 2px rgba(24, 27, 26, 0.10)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.1)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly dark: readonly [{ readonly id: 'color.accent.background'; readonly value: '#162832'; }, { readonly id: 'color.accent.text'; readonly value: '#a1d4f3'; }, { readonly id: 'color.action.danger.background'; readonly value: '#c42a1a'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#ad2416'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#96200f'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#f4f0ea'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#d8dcd6'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#bec6bd'; }, { readonly id: 'color.action.primary.text'; readonly value: '#141515'; }, { readonly id: 'color.action.secondary.background'; readonly value: 'rgba(244, 240, 234, 0.09)'; }, { readonly id: 'color.action.secondary.border'; readonly value: 'transparent'; }, { readonly id: 'color.action.secondary.hover'; readonly value: 'rgba(244, 240, 234, 0.13)'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: 'rgba(244, 240, 234, 0.17)'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.border.strong'; readonly value: '#999e9b'; }, { readonly id: 'color.border.subtle'; readonly value: 'rgba(244, 240, 234, 0.10)'; }, { readonly id: 'color.control.selected.background'; readonly value: '#162832'; }, { readonly id: 'color.control.selected.border'; readonly value: 'rgba(61, 146, 191, 0.5)'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#a1d4f3'; }, { readonly id: 'color.field.background'; readonly value: 'rgba(0, 0, 0, 0.26)'; }, { readonly id: 'color.field.background.readonly'; readonly value: 'rgba(244, 240, 234, 0.06)'; }, { readonly id: 'color.field.border'; readonly value: '#767b78'; }, { readonly id: 'color.field.border.focus'; readonly value: '#3d92bf'; }, { readonly id: 'color.field.border.hover'; readonly value: '#999e9b'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#ff897a'; }, { readonly id: 'color.field.placeholder'; readonly value: '#999e9b'; }, { readonly id: 'color.field.text'; readonly value: '#f4f0ea'; }, { readonly id: 'color.focus.ring'; readonly value: '#3d92bf'; }, { readonly id: 'color.state.danger.background'; readonly value: '#3d211d'; }, { readonly id: 'color.state.danger.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#ff897a'; }, { readonly id: 'color.state.danger.text'; readonly value: '#ffab99'; }, { readonly id: 'color.state.success.background'; readonly value: '#1b2823'; }, { readonly id: 'color.state.success.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.success.text'; readonly value: '#a3ebcd'; }, { readonly id: 'color.state.warning.background'; readonly value: '#3a2b18'; }, { readonly id: 'color.state.warning.border'; readonly value: 'transparent'; }, { readonly id: 'color.state.warning.text'; readonly value: '#f3d6a3'; }, { readonly id: 'color.surface.card'; readonly value: '#1b1c1c'; }, { readonly id: 'color.surface.floating'; readonly value: '#252727'; }, { readonly id: 'color.surface.highlight'; readonly value: '#333333'; }, { readonly id: 'color.surface.page'; readonly value: '#141515'; }, { readonly id: 'color.surface.pressed'; readonly value: 'rgba(244, 240, 234, 0.14)'; }, { readonly id: 'color.surface.selected'; readonly value: '#162832'; }, { readonly id: 'color.surface.subtle'; readonly value: '#202222'; }, { readonly id: 'color.text.muted'; readonly value: '#999e9b'; }, { readonly id: 'color.text.primary'; readonly value: '#f4f0ea'; }, { readonly id: 'color.text.secondary'; readonly value: '#CCCCCC'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.32), 0 6px 14px -2px rgba(0, 0, 0, 0.30)'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.40)'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 1px rgba(244, 240, 234, 0.13), 0 6px 16px -2px rgba(0, 0, 0, 0.45), 0 22px 48px -8px rgba(0, 0, 0, 0.60)'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 2px 3px -1px rgba(0, 0, 0, 0.28)'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast": readonly [{ readonly id: 'color.accent.background'; readonly value: '#ffffff'; }, { readonly id: 'color.accent.text'; readonly value: '#004A80'; }, { readonly id: 'color.action.danger.background'; readonly value: '#A30000'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#8A0000'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#700000'; }, { readonly id: 'color.action.danger.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#333333'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#4D4D4D'; }, { readonly id: 'color.action.primary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#E6E6E6'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#000000'; }, { readonly id: 'color.border.strong'; readonly value: '#000000'; }, { readonly id: 'color.border.subtle'; readonly value: '#595959'; }, { readonly id: 'color.control.selected.background'; readonly value: '#E0E0E0'; }, { readonly id: 'color.control.selected.border'; readonly value: '#000000'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#000000'; }, { readonly id: 'color.field.background'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#F2F2F2'; }, { readonly id: 'color.field.border'; readonly value: '#595959'; }, { readonly id: 'color.field.border.focus'; readonly value: '#000000'; }, { readonly id: 'color.field.border.hover'; readonly value: '#000000'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#A30000'; }, { readonly id: 'color.field.placeholder'; readonly value: '#3D3D3D'; }, { readonly id: 'color.field.text'; readonly value: '#000000'; }, { readonly id: 'color.focus.ring'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.border'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#A30000'; }, { readonly id: 'color.state.danger.text'; readonly value: '#A30000'; }, { readonly id: 'color.state.success.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.success.border'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.success.text'; readonly value: '#0B5A1E'; }, { readonly id: 'color.state.warning.background'; readonly value: '#ffffff'; }, { readonly id: 'color.state.warning.border'; readonly value: '#6B3200'; }, { readonly id: 'color.state.warning.text'; readonly value: '#6B3200'; }, { readonly id: 'color.surface.card'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.floating'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.highlight'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.page'; readonly value: '#ffffff'; }, { readonly id: 'color.surface.pressed'; readonly value: '#E6E6E6'; }, { readonly id: 'color.surface.selected'; readonly value: '#E0E0E0'; }, { readonly id: 'color.surface.subtle'; readonly value: '#F2F2F2'; }, { readonly id: 'color.text.muted'; readonly value: '#3D3D3D'; }, { readonly id: 'color.text.primary'; readonly value: '#000000'; }, { readonly id: 'color.text.secondary'; readonly value: '#1F1F1F'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #000000'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #000000'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #000000'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; readonly "high-contrast-dark": readonly [{ readonly id: 'color.accent.background'; readonly value: '#000000'; }, { readonly id: 'color.accent.text'; readonly value: '#8FC8FF'; }, { readonly id: 'color.action.danger.background'; readonly value: '#FF8A80'; }, { readonly id: 'color.action.danger.hover'; readonly value: '#FFA399'; }, { readonly id: 'color.action.danger.pressed'; readonly value: '#FFBDB5'; }, { readonly id: 'color.action.danger.text'; readonly value: '#000000'; }, { readonly id: 'color.action.primary.background'; readonly value: '#ffffff'; }, { readonly id: 'color.action.primary.hover'; readonly value: '#CCCCCC'; }, { readonly id: 'color.action.primary.pressed'; readonly value: '#B3B3B3'; }, { readonly id: 'color.action.primary.text'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.background'; readonly value: '#000000'; }, { readonly id: 'color.action.secondary.border'; readonly value: '#ffffff'; }, { readonly id: 'color.action.secondary.hover'; readonly value: '#1A1A1A'; }, { readonly id: 'color.action.secondary.pressed'; readonly value: '#333333'; }, { readonly id: 'color.action.secondary.text'; readonly value: '#ffffff'; }, { readonly id: 'color.border.strong'; readonly value: '#ffffff'; }, { readonly id: 'color.border.subtle'; readonly value: '#A6A6A6'; }, { readonly id: 'color.control.selected.background'; readonly value: '#1F1F1F'; }, { readonly id: 'color.control.selected.border'; readonly value: '#ffffff'; }, { readonly id: 'color.control.selected.foreground'; readonly value: '#ffffff'; }, { readonly id: 'color.field.background'; readonly value: '#000000'; }, { readonly id: 'color.field.background.readonly'; readonly value: '#1A1A1A'; }, { readonly id: 'color.field.border'; readonly value: '#A6A6A6'; }, { readonly id: 'color.field.border.focus'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.hover'; readonly value: '#ffffff'; }, { readonly id: 'color.field.border.invalid'; readonly value: '#FF8A80'; }, { readonly id: 'color.field.placeholder'; readonly value: '#CCCCCC'; }, { readonly id: 'color.field.text'; readonly value: '#ffffff'; }, { readonly id: 'color.focus.ring'; readonly value: '#ffffff'; }, { readonly id: 'color.state.danger.background'; readonly value: '#000000'; }, { readonly id: 'color.state.danger.border'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.foreground'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.danger.text'; readonly value: '#FF8A80'; }, { readonly id: 'color.state.success.background'; readonly value: '#000000'; }, { readonly id: 'color.state.success.border'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.foreground'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.success.text'; readonly value: '#5FD38A'; }, { readonly id: 'color.state.warning.background'; readonly value: '#000000'; }, { readonly id: 'color.state.warning.border'; readonly value: '#FFC25C'; }, { readonly id: 'color.state.warning.text'; readonly value: '#FFC25C'; }, { readonly id: 'color.surface.card'; readonly value: '#000000'; }, { readonly id: 'color.surface.floating'; readonly value: '#000000'; }, { readonly id: 'color.surface.highlight'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.page'; readonly value: '#000000'; }, { readonly id: 'color.surface.pressed'; readonly value: '#1A1A1A'; }, { readonly id: 'color.surface.selected'; readonly value: '#1F1F1F'; }, { readonly id: 'color.surface.subtle'; readonly value: '#0D0D0D'; }, { readonly id: 'color.text.muted'; readonly value: '#CCCCCC'; }, { readonly id: 'color.text.primary'; readonly value: '#ffffff'; }, { readonly id: 'color.text.secondary'; readonly value: '#E6E6E6'; }, { readonly id: 'duration.base'; readonly value: '180ms'; }, { readonly id: 'duration.fast'; readonly value: '120ms'; }, { readonly id: 'duration.slow'; readonly value: '280ms'; }, { readonly id: 'easing.emphasized'; readonly value: 'cubic-bezier(0.16, 1, 0.3, 1)'; }, { readonly id: 'easing.standard'; readonly value: 'cubic-bezier(0.2, 0, 0, 1)'; }, { readonly id: 'font.family.body'; readonly value: '"Inter", system-ui, sans-serif'; }, { readonly id: 'font.family.heading'; readonly value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif'; }, { readonly id: 'font.family.mono'; readonly value: '"IBM Plex Mono", ui-monospace, Consolas, monospace'; }, { readonly id: 'radius.control'; readonly value: '8px'; }, { readonly id: 'radius.floating'; readonly value: '12px'; }, { readonly id: 'radius.inset'; readonly value: '4px'; }, { readonly id: 'radius.round'; readonly value: '9999px'; }, { readonly id: 'shadow.card'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.control'; readonly value: '0 0 0 1px #ffffff'; }, { readonly id: 'shadow.floating'; readonly value: '0 0 0 2px #ffffff'; }, { readonly id: 'shadow.well'; readonly value: 'inset 0 0 0 0 #ffffff'; }, { readonly id: 'size.focus-ring.width'; readonly value: '2px'; }, { readonly id: 'size.target.comfortable'; readonly value: '44px'; }, { readonly id: 'size.target.compact'; readonly value: '24px'; }, { readonly id: 'size.target.natural'; readonly value: '32px'; }, { readonly id: 'space.inline.group'; readonly value: '8px'; }, { readonly id: 'space.inline.hairline'; readonly value: '2px'; }, { readonly id: 'space.inline.tight'; readonly value: '4px'; }, { readonly id: 'space.layout.page'; readonly value: '24px'; }, { readonly id: 'space.layout.panel'; readonly value: '12px'; }, { readonly id: 'space.stack.group'; readonly value: '8px'; }, { readonly id: 'space.stack.section'; readonly value: '12px'; }, { readonly id: 'space.stack.tight'; readonly value: '4px'; }, { readonly id: 'type.body.line'; readonly value: '20px'; }, { readonly id: 'type.body.size'; readonly value: '14px'; }, { readonly id: 'type.body.weight'; readonly value: '400'; }, { readonly id: 'type.caption.line'; readonly value: '16px'; }, { readonly id: 'type.caption.size'; readonly value: '12px'; }, { readonly id: 'type.caption.weight'; readonly value: '400'; }, { readonly id: 'type.heading.page.line'; readonly value: '32px'; }, { readonly id: 'type.heading.page.size'; readonly value: '24px'; }, { readonly id: 'type.heading.page.weight'; readonly value: '600'; }, { readonly id: 'type.heading.section.line'; readonly value: '24px'; }, { readonly id: 'type.heading.section.size'; readonly value: '18px'; }, { readonly id: 'type.heading.section.weight'; readonly value: '600'; }, { readonly id: 'type.label.line'; readonly value: '16px'; }, { readonly id: 'type.label.size'; readonly value: '13px'; }, { readonly id: 'type.label.weight'; readonly value: '500'; }, { readonly id: 'weight.light'; readonly value: '100'; }, { readonly id: 'weight.medium'; readonly value: '500'; }, { readonly id: 'weight.regular'; readonly value: '400'; }, { readonly id: 'weight.semibold'; readonly value: '600'; }, { readonly id: 'z-index.base'; readonly value: '0'; }, { readonly id: 'z-index.modal'; readonly value: '300'; }, { readonly id: 'z-index.overlay'; readonly value: '100'; }, { readonly id: 'z-index.popover'; readonly value: '200'; }, { readonly id: 'z-index.raised'; readonly value: '1'; }, { readonly id: 'z-index.sticky'; readonly value: '10'; }, { readonly id: 'z-index.toast'; readonly value: '400'; }]; };
}
export const violetThemeCssText: string;
export const violetThemeDeclarations: string;
export const violetThemeDeclarationsByPreset: {
	readonly light: string;
	readonly dark: string;
	readonly "high-contrast": string;
	readonly "high-contrast-dark": string;
}
```

## `./theme-css`

```ts
export const VIOLET_CSS_PREFIX: 'violet';
export const VIOLET_THEME_PRESET_ATTRIBUTE: 'data-violet-theme';
export const VIOLET_THEME_ROOT_ATTRIBUTE: 'data-violet-theme-root';
export const VIOLET_TOKEN_TYPES: readonly ['color', 'dimension', 'duration', 'cubicBezier', 'fontWeight', 'fontFamily', 'number', 'shadow'];
export type VioletThemePreset = string;
export interface VioletThemeSet {
	readonly defaultPreset: string;
	readonly presets: Readonly<Record<string, readonly VioletThemeToken[]>>;
}
export interface VioletThemeSetGap {
	readonly preset: string;
	readonly id: string;
	readonly property: string;
}
export interface VioletThemeSetGaps {
	readonly problems: readonly string[];
	readonly missing: readonly VioletThemeSetGap[];
	readonly complete: boolean;
}
export interface VioletThemeToken {
	readonly id: string;
	readonly value: string;
}
export interface VioletTokenInterface {
	readonly contractVersion: number;
	readonly cssPrefix?: string;
	readonly tokens: Readonly<Record<string, VioletTokenInterfaceEntry>>;
}
export interface VioletTokenInterfaceEntry {
	readonly property: string;
	readonly type: 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
	readonly reserved?: boolean;
}
export type VioletTokenType = 'number' | 'color' | 'dimension' | 'duration' | 'cubicBezier' | 'fontWeight' | 'fontFamily' | 'shadow';
export function createVioletThemeCss(themeSet: VioletThemeSet): string;
export function findVioletThemeSetGaps(themeSet: VioletThemeSet, tokenInterface: VioletTokenInterface): VioletThemeSetGaps;
export function validateVioletThemeSet(themeSet: VioletThemeSet): string[];
export function violetTokenProperty(id: string): string;
```

## `./theme-runtime`

```ts
export const VIOLET_THEME_DEFAULT_PRESET: 'light';
export type VioletBuiltInThemePreset = 'light' | 'dark' | 'high-contrast' | 'high-contrast-dark';
export function applyVioletThemePreset<T extends Document | HTMLElement>(target: T, preset?: VioletThemePreset): T;
export function applyVioletThemeRoot<T extends HTMLElement>(element: T, preset?: VioletThemePreset): T;
export function getVioletThemeDefaultPreset(): VioletThemePreset;
export function getVioletThemePreset(target?: Document | HTMLElement): VioletThemePreset;
export function getVioletThemePresets(): readonly VioletThemePreset[];
export function installVioletTheme(target?: Document | ShadowRoot): CSSStyleSheet;
export function installVioletThemeSet(themeSet: VioletThemeSet, target?: Document | ShadowRoot): CSSStyleSheet;
export function isVioletThemePreset(value: string | null | undefined): value is VioletThemePreset;
export function loadVioletBuiltInTheme(): Promise<string>;
export function normalizeVioletThemePreset(value: string | null | undefined): VioletThemePreset;
export function resetVioletThemeSet(): void;
export function setVioletBuiltInThemeImporterForTesting(importer: BuiltInImporter): void;
export const violetThemePresets: readonly ['light', 'dark', 'high-contrast', 'high-contrast-dark'];
```

## `./theme/define`

```ts
export function defineVioletTheme(registry?: CustomElementRegistry): Promise<void>;
```

## `./time-picker`

```ts
export class VioletTimePicker extends FASTElement {
	constructor();
	static readonly formAssociated: true;
	validationMessageText: string;
	label: string;
	supportingText: string;
	errorText: string;
	value: string;
	name: string;
	min: string;
	max: string;
	step: string;
	required: boolean;
	disabled: boolean;
	fieldsetDisabled: boolean;
	readonly effectiveDisabled: boolean;
	invalid: boolean;
	density: VioletControlDensity;
	size: VioletControlDensity;
	readonly inputId: string;
	readonly supportingId: string;
	readonly errorId: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	get form(): HTMLFormElement | null;
	get validity(): ValidityState;
	get validationMessage(): string;
	get willValidate(): boolean;
	get describedBy(): string;
	get displayErrorText(): string;
	get stepValue(): string;
	valueChanged(): void;
	disabledChanged(): void;
	requiredChanged(): void;
	stepChanged(): void;
	invalidChanged(): void;
	errorTextChanged(): void;
	supportingTextChanged(): void;
	minChanged(): void;
	maxChanged(): void;
	handleInput(event: Event): void;
	handleCommit(event: Event): void;
	formStateRestoreCallback(state: File | string | FormData | null): void;
	formResetCallback(): void;
	checkValidity(): boolean;
	reportValidity(): boolean;
}
export type VioletTimePickerDensity = 'compact' | 'natural' | 'comfortable';
export type VioletTimePickerSize = 'compact' | 'natural' | 'comfortable';
export const violetTimePickerDefinition: {
	name: string;
	template: ViewTemplate<VioletTimePicker, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
export const violetTimePickerExtensions: FASTElementExtension[];
```

## `./time-picker/define`

```ts
export function defineVioletTimePicker(registry?: CustomElementRegistry): Promise<void>;
```

## `./toast`

```ts
export class VioletToast extends FASTElement {
	constructor();
	hasTitle: boolean;
	hasActions: boolean;
	hasIcon: boolean;
	open: boolean;
	tone: string;
	announcement: string;
	dismissible: boolean;
	timeout: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(previous: boolean | undefined, next: boolean): void;
	timeoutChanged(): void;
	handleTitleSlotChange(): void;
	handleActionsSlotChange(): void;
	handleIconSlotChange(): void;
	dismiss(reason: 'timeout' | 'dismiss-button'): void;
	get showLeading(): boolean;
	get liveRegionRole(): 'alert' | 'status' | null;
	get liveRegionPoliteness(): 'assertive' | 'polite' | null;
	get defaultIconTemplate(): ViewTemplate<any, any>;
}
export type VioletToastAnnouncement = 'assertive' | 'polite' | 'off';
export type VioletToastTone = 'default' | 'info' | 'success' | 'warning' | 'danger';
export const violetToastDefinition: {
	name: string;
	template: ViewTemplate<VioletToast, any>;
	styles: ElementStyles;
	shadowOptions: { delegatesFocus: true; };
}
```

## `./toast/define`

```ts
export function defineVioletToast(registry?: CustomElementRegistry): Promise<void>;
```

## `./tokens/*`

File: `./tokens/*`

## `./tool-call-card`

```ts
export class VioletToolCallCard extends FASTElement {
	constructor();
	toolName: string;
	toolCallId: string;
	state: string;
	hasBody: boolean;
	hasDetailContent: boolean;
	connectedCallback(): void;
	updateHasBody(): void;
	badgeText(): string;
	handleApprove(innerEvent?: Event): void;
	handleDeny(innerEvent?: Event): void;
}
export type VioletToolCallState = 'pending' | 'cancelled' | 'approval-requested' | 'executing' | 'output-available' | 'output-error';
export const violetToolCallCardDefinition: {
	name: string;
	template: ViewTemplate<VioletToolCallCard, any>;
	styles: ElementStyles;
}
```

## `./tool-call-card/define`

```ts
export function defineVioletToolCallCard(registry?: CustomElementRegistry): Promise<void>;
```

## `./tool-result-card`

```ts
export class VioletToolResultCard extends FASTElement {
	constructor();
	state: string;
	expanded: boolean;
	hasFooter: boolean;
	connectedCallback(): void;
	toggleExpanded(): void;
	handleToggleClick(): void;
	handleFooterSlotChange(): void;
}
export type VioletToolResultState = 'pending' | 'executing' | 'output-available' | 'output-error';
export const violetToolResultCardDefinition: {
	name: string;
	template: ViewTemplate<VioletToolResultCard, any>;
	styles: ElementStyles;
}
```

## `./tool-result-card/define`

```ts
export function defineVioletToolResultCard(registry?: CustomElementRegistry): Promise<void>;
```

## `./tooltip`

```ts
export class VioletTooltip extends FASTElement {
	constructor();
	content: string;
	positioning: string;
	delay: number;
	open: boolean;
	anchor: string;
	readonly tooltipId: string;
	readonly anchorName: string;
	connectedCallback(): void;
	disconnectedCallback(): void;
	openChanged(): void;
	positioningChanged(): void;
	anchorChanged(): void;
	contentChanged(): void;
	handleSlotChange(): void;
	syncDescription(): void;
}
export type VioletTooltipPositioning = 'above' | 'below' | 'before' | 'after';
export const violetTooltipDefinition: {
	name: string;
	template: ViewTemplate<VioletTooltip, any>;
	styles: ElementStyles;
}
```

## `./tooltip/define`

```ts
export function defineVioletTooltip(registry?: CustomElementRegistry): Promise<void>;
```

## `./tree`

```ts
export class VioletTree extends FASTElement {
	constructor();
	rootItems: VioletTreeItem[];
	label: string;
	supportingText: string;
	errorText: string;
	invalid: boolean;
	value: string;
	ariaLabel: string;
	appearance: 'framed' | 'plain';
	get labelId(): string;
	get supportingTextId(): string;
	get errorTextId(): string;
	get displayErrorText(): string;
	get describedBy(): string | null;
	connectedCallback(): void;
	disconnectedCallback(): void;
	valueChanged(): void;
	supportingTextChanged(): void;
	errorTextChanged(): void;
	invalidChanged(): void;
	handleSlotChange(): void;
	handleSelectRequest(event: CustomEvent<{ value: string; }>): true;
	handleToggleRequest(event: CustomEvent<{ expanded: boolean; }>): true;
	handleFocusIn(event: FocusEvent): void;
	handleKeydown(event: KeyboardEvent): void;
}
export const violetTreeDefinition: {
	name: string;
	template: ViewTemplate<VioletTree, any>;
	styles: ElementStyles;
}
```

## `./tree-item`

```ts
export class VioletTreeItem extends FASTElement {
	constructor();
	childItems: VioletTreeItem[];
	expanded: boolean;
	expandable: boolean;
	selected: boolean;
	disabled: boolean;
	value: string;
	labelSlot: HTMLSlotElement;
	itemSlot: HTMLSlotElement;
	connectedCallback(): void;
	disconnectedCallback(): void;
	expandedChanged(): void;
	expandableChanged(): void;
	selectedChanged(): void;
	disabledChanged(): void;
	childItemsChanged(): void;
	get hasChildren(): boolean;
	get parentItem(): VioletTreeItem | null;
	get resolvedValue(): string;
	get textLabel(): string;
	focusItem(): void;
	setActiveFromTree(active: boolean): void;
	setTreePosition(level: number, posInSet: number, setSize: number): void;
	refreshNestingSlot(): void;
	handleItemSlotChange(): void;
	syncStructureFromDom(): void;
	handleRowClick(event: MouseEvent): void;
}
export const violetTreeItemDefinition: {
	name: string;
	template: ViewTemplate<VioletTreeItem, any>;
	styles: ElementStyles;
}
```

## `./tree-item/define`

```ts
export function defineVioletTreeItem(registry?: CustomElementRegistry): Promise<void>;
```

## `./tree/define`

```ts
export function defineVioletTree(registry?: CustomElementRegistry): Promise<void>;
```

## `./undo-notice`

```ts
export class VioletUndoNotice extends FASTElement {
	constructor();
	heading: string;
	message: string;
	undoLabel: string;
	busy: boolean;
	dismissible: boolean;
	handleUndo(): void;
	handleDismiss(event: Event): void;
}
export const violetUndoNoticeDefinition: {
	name: string;
	template: ViewTemplate<VioletUndoNotice, any>;
	styles: ElementStyles;
}
```

## `./undo-notice/define`

```ts
export function defineVioletUndoNotice(registry?: CustomElementRegistry): Promise<void>;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare type BuiltInImporter = () => Promise<{ violetThemeCssText: string; }>;
declare class Crumb {
	constructor(id: string, name: string);
	id: string;
	name: string;
}
declare class FolderNode {
	constructor(value: string);
	value: string;
	name: string;
	expanded: boolean;
	expandable: boolean;
	children: FolderNode[];
}
declare interface PresentedRow {
	row: VioletGanttRow;
	logicalIndex: number;
	level: number;
	positionInSet: number;
	setSize: number;
	parentId: string | null;
	hasChildren: boolean;
	expanded: boolean;
}
declare interface RenderedDay {
	date: string;
	label: string;
	title: string;
	style: string;
	gridStyle: string;
	gridBoundary: boolean;
}
declare interface RenderedItem {
	item: VioletGanttItem;
	style: string;
	className: string;
	partName: string;
	selected: boolean;
	active: boolean;
	title: string;
	elementId: string;
}
declare interface RenderedRow extends PresentedRow {
	style: string;
	indentStyle: string;
	items: RenderedItem[];
	tabIndex: string;
	activeDescendant: string | null;
	overflowCount: number;
	singleItemOverflow: boolean;
}
declare class Row {
	constructor(id: string);
	id: string;
	name: string;
	kind: VioletFileExplorerItemKind;
	meta: string;
	icon: string;
	selected: boolean;
	disabled: boolean;
	active: boolean;
	get accessibleName(): string;
}
declare interface VioletCalendarCell {
	iso: string;
	label: string;
	day: number;
	currentMonth: boolean;
	disabled: boolean;
	selected: boolean;
	rangeStart: boolean;
	rangeEnd: boolean;
	inRange: boolean;
	today: boolean;
	tabIndex: number;
}
declare type VioletCarouselSlide = {
	index: number;
	label: string;
}
declare type VioletControlDensity = 'compact' | 'natural' | 'comfortable';
declare interface VioletDataGridAttachmentItem {
	id: string;
	label: string;
	kind?: VioletDataGridAttachmentKind;
	previewSrc?: string;
	meta?: string;
}
declare type VioletDataGridMultiPickerSelectedEntry = {
	label: string;
	option: VioletDataGridEditorOption | null;
	value: string;
}
declare type VioletDataGridPersonaPickerSelectedEntry = {
	label: string;
	option: VioletDataGridEditorOption | null;
	value: string;
}
declare type VioletDataGridReferencePickerSelectedEntry = {
	label: string;
	option: VioletDataGridEditorOption | null;
	value: string;
}
declare type VioletFileListItem = {
	readonly file: File;
	readonly index: number;
	readonly key: string;
	readonly meta: string;
}
declare interface VioletPresentedCell {
	rowId: string;
	rowLabel: string;
	columnId: string;
	columnLabel: string;
	rowData: unknown;
	align: VioletDataGridAlignment;
	rawValue: unknown;
	text: string;
	widthStyle: string;
	cellId: string;
	headerId: string;
	ariaColIndex: string;
	cellRole: string | null;
	ariaKeyShortcuts: string | null;
	tabIndex: string | null;
	ariaSelected: string | null;
	ariaDescribedBy: string | null;
	showFillHandle: boolean;
	hasRichBody: boolean;
	isPlainTextCell: boolean;
	active: boolean;
	selected: boolean;
	rangeEdge: string;
	editable: boolean;
	readonlyReason?: string | null;
	rowLocked?: boolean;
	editor: VioletDataGridEditor;
	editing: boolean;
	editValue: string;
	editingError: string;
	editingErrorId: string;
	editingHint?: string;
	editingHintId?: string;
	fillPreview: boolean;
	cellPart?: string;
	cellPartText: string;
	resolvedCellPartText: string;
	cellTemplate?: ContentTemplate;
	editorTemplate?: ContentTemplate;
	editorOptions: VioletDataGridEditorOption[];
	parse?: (value: unknown, row: unknown) => unknown;
}
declare interface VioletPresentedColumn<RowData = unknown> {
	id: string;
	sanitizedId?: string;
	label: string;
	sortable: boolean;
	width?: string;
	widthStyle: string;
	align: VioletDataGridAlignment;
	headerId?: string;
	ariaColIndex?: string;
	headerPart?: string;
	headerPartText: string;
	cellPart?: string;
	cellPartText: string;
	source: VioletDataGridColumn<RowData>;
}
declare interface VioletPresentedRow<RowData = unknown> {
	id: string;
	label: string;
	data: RowData;
	cells: VioletPresentedCell[];
}
declare interface VioletRenderedRow {
	item: VirtualItem;
	row: VioletPresentedRow<unknown>;
	cells: VioletPresentedCell[];
	interactionRevision?: number;
	colStart?: number;
	colEnd?: number;
}
declare type VioletTabInternalAppearance = 'open' | 'closed' | 'mixed';
declare type VioletTabInternalOrientation = 'vertical' | 'horizontal';
```
