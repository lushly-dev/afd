import {
  type CaptureType,
  HTMLDirective,
  StatelessAttachedAttributeDirective,
  type ViewController,
} from "@lushly-dev/fast-element";

import type { VioletPresentedCell } from "./violet-data-grid-types";

const PREV_CELL_SYMBOL = Symbol("violetDataGridPrevCell");
const TEXT_SPAN_SYMBOL = Symbol("violetDataGridTextSpan");
const FILL_HANDLE_SYMBOL = Symbol("violetDataGridFillHandle");

interface SyncedDataCellElement extends HTMLTableCellElement {
  [PREV_CELL_SYMBOL]?: VioletPresentedCell;
  [TEXT_SPAN_SYMBOL]?: HTMLSpanElement;
  [FILL_HANDLE_SYMBOL]?: HTMLSpanElement;
}

function setNullableAttr(el: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    el.removeAttribute(name);
  } else {
    el.setAttribute(name, value);
  }
}

/** Why the cell cannot be edited. In row focus mode only a checkbox could have been. */
function reasonTitle(cell: VioletPresentedCell): string | null {
  return (cell.cellRole || cell.editor === "checkbox" ? cell.readonlyReason : null) ?? null;
}

/**
 * Stateless FAST attribute directive that diffs the previous and next immutable
 * {@link VioletPresentedCell} bound to a `<td>` and writes only changed DOM
 * attributes, plain-text content, and the static fill-handle element.
 *
 * Eliminates 17 individual FAST attribute bindings and the nested `render()`
 * view on plain-text cells, and preserves custom `cellTemplate` views when
 * `showFillHandle` toggles.
 */
export class SyncDataCellDirective extends StatelessAttachedAttributeDirective<undefined> {
  public targetNodeId!: string;

  public bind(controller: ViewController<VioletPresentedCell>): void {
    const td = controller.targets[this.targetNodeId] as SyncedDataCellElement | undefined;
    const cell = controller.source;
    if (!td || !cell) {
      return;
    }

    const prev = td[PREV_CELL_SYMBOL];
    if (prev === cell) {
      if (cell.tabIndex === "0" && td.getAttribute("tabindex") !== "0") {
        td.setAttribute("tabindex", "0");
      }
      return;
    }

    if (prev === undefined) {
      td.id = cell.cellId;
      setNullableAttr(td, "role", cell.cellRole);
      td.setAttribute("aria-colindex", cell.ariaColIndex);
      setNullableAttr(td, "aria-selected", cell.ariaSelected);
      setNullableAttr(td, "tabindex", cell.tabIndex);
      setNullableAttr(td, "aria-keyshortcuts", cell.ariaKeyShortcuts);
      setNullableAttr(td, "aria-describedby", cell.ariaDescribedBy);
      setNullableAttr(td, "title", reasonTitle(cell));
      td.setAttribute("headers", cell.headerId);
      td.setAttribute("part", cell.resolvedCellPartText);
      td.setAttribute("data-align", cell.align);
      td.setAttribute("data-row-id", cell.rowId);
      td.setAttribute("data-column-id", cell.columnId);
      td.setAttribute("data-active", cell.active ? "true" : "false");
      td.setAttribute("data-selected", cell.selected ? "true" : "false");
      td.setAttribute("data-fill-preview", cell.fillPreview ? "true" : "false");
      td.setAttribute("data-editing", cell.editing ? "true" : "false");
      td.setAttribute("data-range-edge", cell.rangeEdge);
    } else {
      if (prev.cellId !== cell.cellId) {
        td.id = cell.cellId;
      }
      if (prev.cellRole !== cell.cellRole) {
        setNullableAttr(td, "role", cell.cellRole);
      }
      if (prev.ariaColIndex !== cell.ariaColIndex) {
        td.setAttribute("aria-colindex", cell.ariaColIndex);
      }
      if (prev.ariaSelected !== cell.ariaSelected) {
        setNullableAttr(td, "aria-selected", cell.ariaSelected);
      }
      if (
        prev.tabIndex !== cell.tabIndex ||
        (cell.tabIndex === "0" && td.getAttribute("tabindex") !== "0")
      ) {
        setNullableAttr(td, "tabindex", cell.tabIndex);
      }
      if (prev.ariaKeyShortcuts !== cell.ariaKeyShortcuts) {
        setNullableAttr(td, "aria-keyshortcuts", cell.ariaKeyShortcuts);
      }
      if (prev.ariaDescribedBy !== cell.ariaDescribedBy) {
        setNullableAttr(td, "aria-describedby", cell.ariaDescribedBy);
      }
      if (reasonTitle(prev) !== reasonTitle(cell)) {
        setNullableAttr(td, "title", reasonTitle(cell));
      }
      if (prev.headerId !== cell.headerId) {
        td.setAttribute("headers", cell.headerId);
      }
      if (prev.resolvedCellPartText !== cell.resolvedCellPartText) {
        td.setAttribute("part", cell.resolvedCellPartText);
      }
      if (prev.align !== cell.align) {
        td.setAttribute("data-align", cell.align);
      }
      if (prev.rowId !== cell.rowId) {
        td.setAttribute("data-row-id", cell.rowId);
      }
      if (prev.columnId !== cell.columnId) {
        td.setAttribute("data-column-id", cell.columnId);
      }
      if (prev.active !== cell.active) {
        td.setAttribute("data-active", cell.active ? "true" : "false");
      }
      if (prev.selected !== cell.selected) {
        td.setAttribute("data-selected", cell.selected ? "true" : "false");
      }
      if (prev.fillPreview !== cell.fillPreview) {
        td.setAttribute("data-fill-preview", cell.fillPreview ? "true" : "false");
      }
      if (prev.editing !== cell.editing) {
        td.setAttribute("data-editing", cell.editing ? "true" : "false");
      }
      if (prev.rangeEdge !== cell.rangeEdge) {
        td.setAttribute("data-range-edge", cell.rangeEdge);
      }
    }

    if (!cell.hasRichBody) {
      let textSpan = td[TEXT_SPAN_SYMBOL];
      if (!textSpan) {
        textSpan = td.ownerDocument.createElement("span");
        textSpan.className = "cell-content";
        td[TEXT_SPAN_SYMBOL] = textSpan;
      }
      if (textSpan.parentNode !== td) {
        td.insertBefore(textSpan, td.firstChild);
      }
      if (!prev || prev.hasRichBody || prev.text !== cell.text) {
        textSpan.textContent = cell.text;
      }
    } else {
      const textSpan = td[TEXT_SPAN_SYMBOL];
      if (textSpan && textSpan.parentNode === td) {
        textSpan.remove();
      }
    }

    if (cell.showFillHandle) {
      let fillHandle = td[FILL_HANDLE_SYMBOL];
      if (!fillHandle) {
        fillHandle = td.ownerDocument.createElement("span");
        fillHandle.className = "fill-handle";
        fillHandle.setAttribute("data-fill-handle", "true");
        fillHandle.setAttribute("aria-hidden", "true");
        td[FILL_HANDLE_SYMBOL] = fillHandle;
      }
      if (fillHandle.parentNode !== td) {
        td.appendChild(fillHandle);
      }
    } else if (prev?.showFillHandle) {
      const fillHandle = td[FILL_HANDLE_SYMBOL];
      if (fillHandle && fillHandle.parentNode === td) {
        fillHandle.remove();
      }
    }

    td[PREV_CELL_SYMBOL] = cell;
  }
}

HTMLDirective.define(SyncDataCellDirective);

const singletonSyncDataCell = new SyncDataCellDirective(undefined);

export function syncDataCell(): CaptureType<VioletPresentedCell> {
  return singletonSyncDataCell;
}
