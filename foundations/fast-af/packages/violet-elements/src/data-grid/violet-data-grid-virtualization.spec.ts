import { describe, expect, it } from "vitest";

import {
  type HeaderKeyboardHost,
  handleColumnHeaderKeydownEvent,
  handleSelectionHeaderKeydownEvent,
} from "./violet-data-grid-header-nav";
import { syncVirtualScrollOffsetIfStale } from "./violet-data-grid-roving-focus";
import {
  buildRenderedRows,
  buildVirtualizerUpdateOptions,
} from "./violet-data-grid-virtualization";

describe("violet-data-grid-virtualization helpers", () => {
  it("builds non-virtual rendered rows from the full presented row set", () => {
    const rows = [{ id: "row-1" }, { id: "row-2" }];

    const result = buildRenderedRows({
      virtualize: false,
      rows,
      estimatedRowHeight: 44,
      virtualItems: [],
      totalSize: 0,
    });

    expect(result.virtualPaddingStart).toBe(0);
    expect(result.virtualPaddingEnd).toBe(0);
    expect(result.renderedRows.map((row) => row.row.id)).toEqual(["row-1", "row-2"]);
    expect(result.renderedRows.map((row) => row.item.start)).toEqual([0, 44]);
  });

  it("builds rendered rows and padding from virtual items", () => {
    const rows = [{ id: "row-1" }, { id: "row-2" }, { id: "row-3" }];

    const result = buildRenderedRows({
      virtualize: true,
      rows,
      estimatedRowHeight: 44,
      virtualItems: [
        {
          key: "row-2",
          index: 1,
          start: 44,
          end: 88,
          size: 44,
          lane: 0,
        },
        {
          key: "row-3",
          index: 2,
          start: 88,
          end: 132,
          size: 44,
          lane: 0,
        },
      ],
      totalSize: 176,
    });

    expect(result.renderedRows.map((row) => row.row.id)).toEqual(["row-2", "row-3"]);
    expect(result.virtualPaddingStart).toBe(44);
    expect(result.virtualPaddingEnd).toBe(44);
  });

  it("builds stable virtualizer update options from grid state", () => {
    const rows = [{ id: "row-1" }, { id: "row-2" }];
    const options = buildVirtualizerUpdateOptions({
      rows,
      estimatedRowHeight: 32,
      overscanCount: 6,
      virtualize: true,
    });

    expect(options.count).toBe(2);
    expect(options.estimateSize()).toBe(32);
    expect(options.overscan).toBe(6);
    expect(options.enabled).toBe(true);
    expect(options.getItemKey(1)).toBe("row-2");
    expect(options.getItemKey(9)).toBe(9);
  });

  it("dispatches scroll synchronously and flushes pending updates when virtualized (#3522)", () => {
    const scroll = document.createElement("div");
    const order: string[] = [];
    scroll.addEventListener("scroll", () => {
      order.push("scroll");
    });
    const flush = () => {
      order.push("flush");
    };
    expect(syncVirtualScrollOffsetIfStale(true, scroll, 0, flush)).toBe(false);
    expect(order).toEqual(["flush"]);
    order.length = 0;
    expect(syncVirtualScrollOffsetIfStale(true, scroll, 1200, flush)).toBe(true);
    expect(order).toEqual(["scroll", "flush"]);
    order.length = 0;
    expect(syncVirtualScrollOffsetIfStale(false, scroll, 1200, flush)).toBe(false);
    expect(order).toEqual([]);
  });

  it("syncs stale virtualizer scroll on forward Tab from a row-mode header (#3522)", () => {
    const header = document.createElement("button");
    let synced = 0;
    const host: HeaderKeyboardHost = {
      element: document.createElement("div"),
      focusMode: "row",
      presentedColumns: [],
      presentedRows: [],
      selectionHeaderFocusTarget: () => header,
      columnHeaderFocusTargetFor: () => header,
      focusColumnResizer: () => false,
      temporarilySuspendRovingCellTabStop: () => {},
      focusActiveCell: () => false,
      setFocusedSelectionRow: () => {},
      focusFirstRowFromHeader: () => false,
      syncVirtualizerScrollIfStale: () => {
        synced += 1;
      },
    };
    const tabEvent = (shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey });
      Object.defineProperty(event, "target", { value: header });
      return event;
    };
    expect(handleColumnHeaderKeydownEvent(host, "name", tabEvent(false))).toBe(true);
    expect(handleSelectionHeaderKeydownEvent(host, tabEvent(false))).toBe(true);
    expect(synced).toBe(2);
    expect(handleColumnHeaderKeydownEvent(host, "name", tabEvent(true))).toBe(true);
    expect(handleSelectionHeaderKeydownEvent(host, tabEvent(true))).toBe(true);
    expect(synced).toBe(2);
  });
});
