import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import { logicalArrowKey } from "../foundations/violet-direction";
import { HostDescribedByController, resolveShadowCaptions } from "../shared/described-by";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";
import { VioletTreeItem } from "../tree-item/violet-tree-item";

let violetTreeId = 0;

function isTreeItemElement(value: unknown): value is VioletTreeItem {
  return value instanceof HTMLElement && value.tagName.toLowerCase() === "violet-tree-item";
}

function getTreeChildItems(item: VioletTreeItem): VioletTreeItem[] {
  return Array.isArray(item.childItems) ? item.childItems : [];
}

const styles = css`
    ${violetFieldTokenDefaults}

    :host {
        display: grid;

        --_tree-surface-padding: var(--violet-tree-surface-padding, var(--_space-stack-xs));
        --_tree-surface-radius: var(--violet-tree-surface-radius, var(--_radius-lg));
        --_tree-surface-background: var(--violet-tree-surface-background, var(--_surface-card));
        --_tree-surface-border: var(--violet-tree-surface-border, transparent);
    }

    .field {
        display: grid;
        gap: 0;
        min-inline-size: 0;
    }

    .label {
        color: var(--_text-secondary);
        font-size: var(--_control-label-size);
        font-weight: var(--_type-label-weight);
        line-height: var(--_type-label-line);
        margin-block-end: var(--_space-field-gap);
    }

    .surface {
        min-inline-size: 0;
        padding: 0;
        border: 0;
        border-radius: 0;
        background: transparent;
        box-shadow: none;
    }

    :host([appearance="framed"]) .surface {
        padding: var(--_tree-surface-padding);
        border: 1px solid var(--_tree-surface-border);
        border-radius: var(--_tree-surface-radius);
        background: var(--_tree-surface-background);
        box-shadow: var(--_shadow-control);
    }

    .tree {
        display: grid;
        gap: 0;
        outline: none;
    }

    .supporting,
    .error {
        margin: 0;
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
    }

    .supporting {
        color: var(--_text-muted);
        margin-block-start: var(--_space-stack-2xs);
    }

    .error {
        color: var(--_danger-text);
        margin-block-start: var(--_space-stack-2xs);
    }

    @media (forced-colors: active) {
        .surface {
            forced-color-adjust: none;
            border-color: ButtonText;
            background: Canvas;
            color: ButtonText;
            box-shadow: none;
        }
    }
`;

const template = html<VioletTree>`
    <div class="field" part="field">
        ${when(
          (x) => Boolean(x.label),
          html<VioletTree>`
                <div class="label" part="label" id="${(x) => x.labelId}">${(x) => x.label}</div>
            `,
        )}
        <div class="surface" part="surface">
            <div
                class="tree"
                part="tree"
                role="tree"
                aria-label="${(x) => (x.label ? null : x.ariaLabel)}"
                aria-labelledby="${(x) => (x.label ? x.labelId : null)}"
                aria-invalid="${(x) => (x.invalid ? "true" : "false")}"
            >
                <slot
                    @select-request="${(x, c) => x.handleSelectRequest(c.event as CustomEvent<{ value: string }>)}"
                    @toggle-request="${(x, c) => x.handleToggleRequest(c.event as CustomEvent<{ expanded: boolean }>)}"
                ></slot>
            </div>
        </div>
        ${when(
          (x) => Boolean(x.supportingText) && !x.displayErrorText,
          html<VioletTree>`
                <p class="supporting" part="supporting-text" id="${(x) => x.supportingTextId}">
                    ${(x) => x.supportingText}
                </p>
            `,
        )}
        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletTree>`
                <p class="error" part="error-message" id="${(x) => x.errorTextId}" role="alert">
                    ${(x) => x.displayErrorText}
                </p>
            `,
        )}
    </div>
`;

/**
 * Violet tree primitive.
 *
 * @summary Single-selection treeview with nested `violet-tree-item` children, roving focus, and APG-style keyboard support.
 * @fires change - Emitted when a person's click, Enter or Space selects another item. Detail: `{ value, itemId }`. Assigning `value` emits nothing, and selecting the selected item again emits no `change`.
 * @fires activate - Emitted after `change`, if any, for every item a person's click, Enter or Space selects, the selected one included. Detail: `{ itemValue, itemId }`. Not composed.
 * @fires expanded-change - Emitted when the user expands or collapses an item; detail is `{ value, itemId, expanded }`.
 * @slot - Root `violet-tree-item` elements.
 * @csspart field - Outer field wrapper.
 * @csspart label - Optional label element.
 * @csspart surface - Bordered tree surface.
 * @csspart tree - Internal treeview container.
 * @csspart supporting-text - Supporting text element.
 * @csspart error-message - Error message element shown while invalid.
 */
export class VioletTree extends FASTElement {
  @observable
  declare public rootItems: VioletTreeItem[];

  declare public label: string;
  declare public supportingText: string;
  declare public errorText: string;
  declare public invalid: boolean;
  declare public value: string;
  declare public ariaLabel: string;
  declare public appearance: "plain" | "framed";

  readonly #id: number;
  #activeItem: VioletTreeItem | null = null;
  #searchBuffer = "";
  #searchTimer = 0;
  #syncingValue = false;
  /** Items at any depth: a branch's join and leave without a `slotchange` here. */
  readonly #itemObserver: MutationObserver;
  readonly #describedBy = new HostDescribedByController(
    this,
    () => this.shadowRoot?.querySelector('[role="tree"]') as HTMLElement | null,
    () => resolveShadowCaptions(this.shadowRoot, this.describedBy),
  );

  public constructor() {
    super();
    this.#id = violetTreeId;
    violetTreeId += 1;
    this.rootItems = [];
    this.label = "";
    this.supportingText = "";
    this.errorText = "";
    this.invalid = false;
    this.value = "";
    this.ariaLabel = "Tree";
    this.appearance = "plain";
    this.#itemObserver = new MutationObserver((records) => {
      if (records.some((record) => record.type === "childList")) {
        this.handleSlotChange();
        return;
      }

      if (
        records.some((record) => record.type === "attributes" && isTreeItemElement(record.target))
      ) {
        this.#syncTreeState();
      }
    });
  }

  public get labelId(): string {
    return `violet-tree-label-${this.#id}`;
  }

  public get supportingTextId(): string {
    return `violet-tree-supporting-${this.#id}`;
  }

  public get errorTextId(): string {
    return `violet-tree-error-${this.#id}`;
  }

  public get displayErrorText(): string {
    return resolveFieldErrorText({
      invalid: this.invalid,
      errorText: this.errorText,
    });
  }

  public get describedBy(): string | null {
    if (this.displayErrorText) {
      return this.errorTextId;
    }
    return this.supportingText ? this.supportingTextId : null;
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.addEventListener("keydown", this.handleKeydown as EventListener);
    this.addEventListener("focusin", this.handleFocusIn as EventListener);
    this.#itemObserver.observe(this, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["expanded"],
    });
    queueMicrotask(() => {
      this.handleSlotChange();
    });
    this.#describedBy.connect();
  }

  public disconnectedCallback(): void {
    this.#describedBy.disconnect();
    this.#itemObserver.disconnect();
    this.removeEventListener("keydown", this.handleKeydown as EventListener);
    this.removeEventListener("focusin", this.handleFocusIn as EventListener);
    window.clearTimeout(this.#searchTimer);
    super.disconnectedCallback();
  }

  public valueChanged(): void {
    if (this.#syncingValue) {
      return;
    }

    const match = this.#allItems().find((item) => item.resolvedValue === this.value) ?? null;
    this.#applySelection(match);
    this.#syncTreeState();
  }

  public supportingTextChanged(): void {
    this.#describedBy.schedule();
  }

  public errorTextChanged(): void {
    this.#describedBy.schedule();
  }

  public invalidChanged(): void {
    this.#describedBy.schedule();
  }

  /** Reads the items again: their levels, their positions and the one `value` names. */
  public handleSlotChange(): void {
    this.rootItems = this.#ownedRootItems();

    for (const item of this.rootItems) {
      item.syncStructureFromDom();
    }

    const allItems = this.#allItems();
    const match = this.value && allItems.find((item) => item.resolvedValue === this.value);
    this.#applySelection(match || (allItems.find((item) => item.selected) ?? null));
    this.#syncTreeState();
  }

  /**
   * Takes an item's `select-request` at the slot and stops it there, so the item's own event
   * never leaves the tree; returns `true` so the template keeps its default.
   */
  public handleSelectRequest(event: CustomEvent<{ value: string }>): true {
    event.stopPropagation();
    const item = this.#itemFromEvent(event);
    if (!item || item.disabled) {
      return true;
    }

    this.#setActiveItem(item, true);
    this.#select(item);
    return true;
  }

  /** Takes an item's `toggle-request` at the slot and stops it there, as `select-request`. */
  public handleToggleRequest(event: CustomEvent<{ expanded: boolean }>): true {
    event.stopPropagation();
    const item = this.#itemFromEvent(event);
    if (!item || item.disabled || !item.hasChildren) {
      return true;
    }

    this.#setExpanded(item, event.detail?.expanded ?? !item.expanded);
    this.#setActiveItem(item, true);
    this.#syncTreeState();
    return true;
  }

  public handleFocusIn(event: FocusEvent): void {
    const item = this.#itemFromEvent(event);
    if (!item || item.disabled) {
      return;
    }

    this.#setActiveItem(item, false);
  }

  public handleKeydown(event: KeyboardEvent): void {
    const item = this.#itemFromEvent(event) ?? this.#activeItem ?? this.#visibleItems()[0] ?? null;
    if (!item) {
      return;
    }

    const visibleItems = this.#visibleItems();
    const currentIndex = visibleItems.indexOf(item);

    switch (logicalArrowKey(event.key, this)) {
      case "ArrowDown": {
        const next = visibleItems[currentIndex + 1];
        if (!next) {
          return;
        }

        event.preventDefault();
        this.#setActiveItem(next, true);
        break;
      }

      case "ArrowUp": {
        const previous = visibleItems[currentIndex - 1];
        if (!previous) {
          return;
        }

        event.preventDefault();
        this.#setActiveItem(previous, true);
        break;
      }

      case "ArrowRight": {
        event.preventDefault();
        if (!item.disabled && item.hasChildren && !item.expanded) {
          this.#setExpanded(item, true);
          this.#syncTreeState();
          return;
        }

        if (item.hasChildren && item.expanded) {
          const firstChild = item.childItems[0];
          if (firstChild) {
            this.#setActiveItem(firstChild, true);
          }
        }
        break;
      }

      case "ArrowLeft": {
        event.preventDefault();
        if (!item.disabled && item.hasChildren && item.expanded) {
          this.#setExpanded(item, false);
          this.#syncTreeState();
          return;
        }

        const parent = item.parentItem;
        if (parent) {
          this.#setActiveItem(parent, true);
        }
        break;
      }

      case "Home": {
        event.preventDefault();
        const first = visibleItems[0];
        if (first) {
          this.#setActiveItem(first, true);
        }
        break;
      }

      case "End": {
        event.preventDefault();
        const last = visibleItems.at(-1);
        if (last) {
          this.#setActiveItem(last, true);
        }
        break;
      }

      case "Enter":
      case " ": {
        event.preventDefault();
        this.#select(item);
        break;
      }

      default: {
        if (event.altKey || event.ctrlKey || event.metaKey || event.key.length !== 1) {
          return;
        }

        this.#handleTypeahead(event.key, item);
        break;
      }
    }
  }

  /**
   * A person's click, Enter or Space selects the item: `change` only when the value changes, then
   * `activate` for every pick, so an application can act on choosing the selected item again.
   */
  #select(item: VioletTreeItem): void {
    if (item.disabled) {
      return;
    }

    const previous = this.value;
    this.#applySelection(item);
    this.#syncTreeState();
    if (this.value !== previous) {
      this.$emit("change", { value: this.value, itemId: item.id });
    }
    this.$emit("activate", { itemValue: item.resolvedValue, itemId: item.id }, { composed: false });
  }

  #setExpanded(item: VioletTreeItem, expanded: boolean): void {
    if (item.expanded === expanded) {
      return;
    }

    item.expanded = expanded;
    this.$emit("expanded-change", {
      value: item.resolvedValue,
      itemId: item.id,
      expanded,
    });
  }

  #ownedRootItems(): VioletTreeItem[] {
    const slot = this.shadowRoot?.querySelector("slot");
    return (slot?.assignedElements() ?? []).filter(isTreeItemElement);
  }

  #allItems(): VioletTreeItem[] {
    const all: VioletTreeItem[] = [];

    const visit = (items: VioletTreeItem[]) => {
      for (const item of items) {
        all.push(item);
        const childItems = getTreeChildItems(item);
        if (childItems.length > 0) {
          visit(childItems);
        }
      }
    };

    visit(this.rootItems);
    return all;
  }

  #visibleItems(): VioletTreeItem[] {
    const visible: VioletTreeItem[] = [];

    const visit = (items: VioletTreeItem[]) => {
      for (const item of items) {
        visible.push(item);
        const childItems = getTreeChildItems(item);
        if (item.expanded && childItems.length > 0) {
          visit(childItems);
        }
      }
    };

    visit(this.rootItems);
    return visible;
  }

  #syncTreeState(): void {
    const walk = (items: VioletTreeItem[], level: number) => {
      items.forEach((item, index) => {
        item.setTreePosition(level, index + 1, items.length);
        const childItems = getTreeChildItems(item);
        if (childItems.length > 0) {
          walk(childItems, level + 1);
        }
      });
    };

    walk(this.rootItems, 1);

    const visibleItems = this.#visibleItems();
    const selectedItem = this.#allItems().find((item) => item.selected) ?? null;

    if (!this.#activeItem || !visibleItems.includes(this.#activeItem)) {
      const visibleAncestor = this.#findVisibleAncestor(this.#activeItem, visibleItems);
      this.#activeItem =
        visibleAncestor ??
        (selectedItem && visibleItems.includes(selectedItem)
          ? selectedItem
          : (visibleItems[0] ?? null));
    }

    const allItems = this.#allItems();
    for (const item of allItems) {
      item.setActiveFromTree(item === this.#activeItem);
    }
  }

  #findVisibleAncestor(
    item: VioletTreeItem | null,
    visibleItems: VioletTreeItem[],
  ): VioletTreeItem | null {
    let ancestor = item?.parentItem ?? null;
    while (ancestor) {
      if (visibleItems.includes(ancestor)) {
        return ancestor;
      }
      ancestor = ancestor.parentItem;
    }
    return null;
  }

  #setActiveItem(item: VioletTreeItem, focus: boolean): void {
    this.#activeItem = item;
    for (const candidate of this.#allItems()) {
      candidate.setActiveFromTree(candidate === item);
    }

    if (focus) {
      item.focusItem();
    }
  }

  /** Selects `item` alone. With no item the value is kept, since its item may still be on the way. */
  #applySelection(item: VioletTreeItem | null): void {
    for (const candidate of this.#allItems()) {
      candidate.selected = candidate === item;
    }

    if (item) {
      this.#syncingValue = true;
      this.value = item.resolvedValue;
      this.#syncingValue = false;
    }
  }

  #itemFromEvent(event: Event): VioletTreeItem | null {
    const item = event.composedPath().find(isTreeItemElement);
    return item ?? null;
  }

  #handleTypeahead(fragment: string, currentItem: VioletTreeItem): void {
    const visibleItems = this.#visibleItems();
    if (visibleItems.length === 0) {
      return;
    }

    this.#searchBuffer += fragment.toLowerCase();
    window.clearTimeout(this.#searchTimer);
    this.#searchTimer = window.setTimeout(() => {
      this.#searchBuffer = "";
    }, 400);

    const startIndex = Math.max(visibleItems.indexOf(currentItem), 0);

    for (let offset = 1; offset <= visibleItems.length; offset += 1) {
      const candidate = visibleItems[(startIndex + offset) % visibleItems.length];
      if (candidate.textLabel.toLowerCase().startsWith(this.#searchBuffer)) {
        this.#setActiveItem(candidate, true);
        return;
      }
    }
  }
}

attr(VioletTree.prototype, "label");
attr({ attribute: "supporting-text" })(VioletTree.prototype, "supportingText");
attr({ attribute: "error-text" })(VioletTree.prototype, "errorText");
attr({ mode: "boolean" })(VioletTree.prototype, "invalid");
attr(VioletTree.prototype, "value");
attr({ attribute: "aria-label", mode: "fromView" })(VioletTree.prototype, "ariaLabel");
attr(VioletTree.prototype, "appearance");

/** The FAST definition of `<violet-tree>`; `defineVioletTree` in `./violet-tree.define` registers it. */
export const violetTreeDefinition = {
  name: "violet-tree",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
