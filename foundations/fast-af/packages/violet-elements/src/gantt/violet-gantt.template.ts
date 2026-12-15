import { html, repeat, when } from "@lushly-dev/fast-element";

import type { VioletGantt } from "./violet-gantt";
import type { RenderedDay, RenderedItem, RenderedRow } from "./violet-gantt.types";

const itemTemplate = html<RenderedItem>`
  <div
    id="${(x) => x.elementId}"
    class="${(x) => x.className}"
    part="${(x) => x.partName}"
    style="${(x) => x.style}"
    role="button"
    tabindex="-1"
    data-item-id="${(x) => x.item.id}"
    data-presentation="${(x) => x.item.presentation}"
    data-provenance="${(x) => x.item.provenance}"
    data-active="${(x) => String(x.active)}"
    aria-pressed="${(x) => String(x.selected)}"
    aria-label="${(x) => x.title}"
  >
    <span class="item-geometry" aria-hidden="true"></span>
    <span class="item-label">${(x) => x.item.label}</span>
  </div>
`;

const rowTemplate = html<RenderedRow>`
  <div
    class="row"
    part="row"
    style="${(x) => x.style}"
    role="row"
    tabindex="${(x) => x.tabIndex}"
    data-row-id="${(x) => x.row.id}"
    aria-rowindex="${(x) => String(x.logicalIndex + 2)}"
    aria-level="${(x) => String(x.level)}"
    aria-posinset="${(x) => String(x.positionInSet)}"
    aria-setsize="${(x) => String(x.setSize)}"
    aria-expanded="${(x) => (x.hasChildren ? String(x.expanded) : null)}"
    aria-activedescendant="${(x) => x.activeDescendant}"
  >
    <div
      class="row-header"
      part="row-header"
      role="rowheader"
      style="${(x) => x.indentStyle}"
    >
      ${when(
        (x) => x.hasChildren,
        html<RenderedRow>`
          <button
            class="expander"
            type="button"
            tabindex="-1"
            data-action="toggle"
            data-row-id="${(x) => x.row.id}"
            aria-label="${(x) => `${x.expanded ? "Collapse" : "Expand"} ${x.row.label}`}"
            aria-expanded="${(x) => String(x.expanded)}"
          >
            ${(x) => (x.expanded ? "▾" : "▸")}
          </button>
        `,
        html`<span class="expander-placeholder" aria-hidden="true"></span>`,
      )}
      <button
        class="row-label"
        part="row-label"
        type="button"
        tabindex="-1"
        data-action="inspect-row"
        data-row-id="${(x) => x.row.id}"
        title="${(x) => x.row.description || null}"
      >
        ${(x) => x.row.label}
      </button>
      ${when(
        (x) => x.singleItemOverflow,
        html<RenderedRow>`
          <button
            class="overflow-step single-item-overflow"
            part="overflow"
            type="button"
            data-action="cycle-overflow"
            data-direction="next"
            data-row-id="${(x) => x.row.id}"
            aria-label="${(x) => `Reveal item in ${x.row.label}`}"
          >
            ›
          </button>
        `,
      )}
      ${when(
        (x) => x.overflowCount > 0 && !x.singleItemOverflow,
        html<RenderedRow>`
          <div
            class="overflow-controls"
            role="group"
            aria-label="${(x) =>
              `Review ${x.overflowCount} additional item${
                x.overflowCount === 1 ? "" : "s"
              } in ${x.row.label}`}"
          >
            <button
              class="overflow-step"
              type="button"
              data-action="cycle-overflow"
              data-direction="previous"
              data-row-id="${(x) => x.row.id}"
              aria-label="${(x) => `Previous item in ${x.row.label}`}"
            >
              ‹
            </button>
            <span class="item-overflow" part="overflow"
              >+${(x) => x.overflowCount}</span
            >
            <button
              class="overflow-step"
              type="button"
              data-action="cycle-overflow"
              data-direction="next"
              data-row-id="${(x) => x.row.id}"
              aria-label="${(x) => `Next item in ${x.row.label}`}"
            >
              ›
            </button>
          </div>
        `,
      )}
    </div>
    <div class="chart" part="chart" role="gridcell">
      ${repeat((x) => x.items, itemTemplate)}
    </div>
  </div>
`;

const dayTemplate = html<RenderedDay>`
  <div
    class="${(x) => `day${x.gridBoundary ? " grid-boundary" : ""}`}"
    part="day"
    style="${(x) => x.style}"
    aria-hidden="true"
    title="${(x) => x.title}"
  >
    <span class="day-label">${(x) => x.label}</span>
  </div>
`;

const gridLineTemplate = html<RenderedDay>`
  <span
    class="grid-line"
    style="${(x) => x.gridStyle}"
    aria-hidden="true"
    ?hidden="${(x) => !x.gridBoundary}"
  ></span>
`;

export const template = html<VioletGantt>`
  <section class="root" part="root">
    <div
      class="toolbar"
      part="toolbar"
      ?hidden="${(x) => !x.hasToolbarContent}"
    >
      <slot
        name="toolbar"
        @slotchange="${(x, context) => x.handleToolbarSlotChange(context.event)}"
      ></slot>
    </div>
    <div
      class="viewport"
      part="viewport"
      tabindex="${(x) => (x.renderedRows.length === 0 ? "0" : null)}"
      @scroll="${(x) => {
        x.handleScroll();
        return true;
      }}"
      @click="${(x, context) => {
        x.handleClick(context.event);
        return true;
      }}"
      @keydown="${(x, context) => {
        x.handleKeydown(context.event as KeyboardEvent);
        return true;
      }}"
      @focusin="${(x, context) => {
        x.handleFocusIn(context.event as FocusEvent);
        return true;
      }}"
    >
      <div
        class="grid"
        part="canvas"
        role="treegrid"
        aria-label="${(x) => x.ariaLabel}"
        aria-rowcount="${(x) => String(x.logicalRowCount)}"
        aria-colcount="2"
        aria-describedby="${(x) => x.instructionsId}"
        style="${(x) => x.gridStyle}"
      >
        <p class="sr-only" id="${(x) => x.instructionsId}">
          Use Up and Down to move between rows. Use Right and Left to expand or
          collapse groups. Use Alt plus Right or Left to move between items in a
          row, Enter to activate an item, Shift plus Enter to inspect the row,
          and Escape to return to the row.
        </p>
        <div class="header" part="header" role="row" aria-rowindex="1">
          <div class="name-header" part="name-header" role="columnheader">
            Name
          </div>
          <div
            class="time-header"
            part="time-header"
            role="columnheader"
            aria-label="Timeline"
          >
            <span class="sr-only">Timeline</span>
            <span
              class="axis-context"
              part="axis-context"
              style="${(x) => x.axisContextStyle}"
            >
              ${(x) => x.axisContextLabel}
            </span>
            ${repeat((x) => x?.renderedDays ?? [], dayTemplate)}
          </div>
        </div>
        <div class="body" part="body" style="${(x) => x.bodyStyle}">
          <div class="body-grid" aria-hidden="true">
            ${repeat((x) => x?.renderedDays ?? [], gridLineTemplate)}
          </div>
          ${repeat((x) => x?.renderedRows ?? [], rowTemplate)}
        </div>
      </div>
      ${when(
        (x) => x.shouldShowStatus,
        html<VioletGantt>`
          <div
            class="status"
            part="status"
            data-kind="${(x) => x.effectiveStatusKind}"
            role="${(x) => (x.effectiveStatusKind === "error" ? "alert" : "status")}"
            aria-live="polite"
          >
            ${(x) => x.statusText}
          </div>
        `,
      )}
    </div>
  </section>
`;
