import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import type { VioletAccordionItem } from "../accordion-item/violet-accordion-item";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: block;
    }

    /* One raised panel, ruled between its sections. */
    .root {
        display: block;
        border-radius: var(--_radius-lg);
        background: var(--_surface-card);
        box-shadow: var(--_shadow-control);
        overflow: clip;
    }

    @media (forced-colors: active) {
        .root {
            outline: 1px solid ButtonText;
            outline-offset: -1px;
        }
    }
`;

const template = html<VioletAccordion>`
    <div class="root" part="root" @keydown="${(x, c) => x.handleKeydown(c.event as KeyboardEvent)}">
        <slot
            @slotchange="${(x) => x.handleSlotChange()}"
            @change="${(x, c) => x.handleItemChange(c.event)}"
        ></slot>
    </div>
`;

/**
 * Violet accordion container.
 *
 * @summary Grouped disclosure control that coordinates one or more `violet-accordion-item` children.
 * @slot - `violet-accordion-item` elements.
 * @csspart root - Root wrapper around the slotted items.
 */
export class VioletAccordion extends FASTElement {
  @observable
  declare public slottedItems: HTMLElement[];

  declare public expandMode: string;

  public constructor() {
    super();
    this.slottedItems = [];
    this.expandMode = "multi";
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.syncItems();
  }

  public handleSlotChange(): void {
    const slot = this.shadowRoot?.querySelector("slot") as HTMLSlotElement | null;
    this.slottedItems = (slot?.assignedElements({ flatten: true }) as HTMLElement[]) ?? [];
    this.syncItems();
  }

  /**
   * An item a person expanded announces `change`, which passes this slot on its way out; in
   * single-expand mode the others collapse here, each announcing its own `change`, as a person's
   * press changed them too. Returns `true` so the template keeps the event's default.
   */
  public handleItemChange(event: Event): true {
    const item = event.target as VioletAccordionItem | null;
    if (
      this.expandMode !== "single" ||
      !(event instanceof CustomEvent) ||
      event.detail?.expanded !== true ||
      !this.items.includes(item as VioletAccordionItem)
    ) {
      return true;
    }

    for (const sibling of this.items) {
      if (sibling !== item && sibling.expanded) {
        sibling.expanded = false;
        sibling.$emit("change", { expanded: false });
      }
    }
    return true;
  }

  public handleKeydown(event: KeyboardEvent): boolean {
    const currentItem = event
      .composedPath()
      .find(
        (value) =>
          value instanceof HTMLElement && value.tagName.toLowerCase() === "violet-accordion-item",
      ) as VioletAccordionItem | undefined;

    if (!currentItem) {
      return true;
    }

    const enabledItems = this.items.filter((item) => !item.disabled);
    const currentIndex = enabledItems.indexOf(currentItem);
    if (currentIndex < 0) {
      return true;
    }

    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight": {
        event.preventDefault();
        enabledItems[(currentIndex + 1) % enabledItems.length]?.focusTrigger();
        return false;
      }
      case "ArrowUp":
      case "ArrowLeft": {
        event.preventDefault();
        enabledItems[
          (currentIndex - 1 + enabledItems.length) % enabledItems.length
        ]?.focusTrigger();
        return false;
      }
      case "Home": {
        event.preventDefault();
        enabledItems[0]?.focusTrigger();
        return false;
      }
      case "End": {
        event.preventDefault();
        enabledItems.at(-1)?.focusTrigger();
        return false;
      }
    }

    return true;
  }

  private get items(): VioletAccordionItem[] {
    return Array.from(this.querySelectorAll("violet-accordion-item")).filter(
      (item) => item.closest("violet-accordion") === this,
    ) as VioletAccordionItem[];
  }

  private syncItems(): void {
    const items = this.items;
    if (this.expandMode === "single") {
      const expandedItems = items.filter((item) => item.expanded);
      expandedItems.slice(1).forEach((item) => {
        item.expanded = false;
      });
    }
  }
}

attr({ attribute: "expand-mode" })(VioletAccordion.prototype, "expandMode");

/** The FAST definition of `<violet-accordion>`; `defineVioletAccordion` in `./violet-accordion.define` registers it. */
export const violetAccordionDefinition = {
  name: "violet-accordion",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
