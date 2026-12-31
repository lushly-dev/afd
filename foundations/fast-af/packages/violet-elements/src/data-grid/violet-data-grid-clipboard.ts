import type { VioletDataGrid } from "./violet-data-grid";
import { isEditorEvent, isInteractiveCellWidgetEvent } from "./violet-data-grid-pointer";
import { selectedLocations, type VioletDataGridIdLike } from "./violet-data-grid-selection";
import {
  isEditorElement as isGridEditorElement,
  isInteractiveCellWidgetTarget as isGridInteractiveCellWidgetTarget,
} from "./violet-data-grid-targets";
import type {
  VioletDataGridBounds,
  VioletDataGridCellLocation,
  VioletDataGridChangeDetail,
  VioletDataGridCopyDetail,
  VioletDataGridPasteDetail,
  VioletPresentedCell,
} from "./violet-data-grid-types";
import {
  normalizedEditingValue as normalizeEditingValue,
  resolveNormalizedValue,
} from "./violet-data-grid-values";

export interface VioletDataGridLocationLike {
  rowId: string;
  columnId: string;
}

export interface VioletDataGridBoundsLike {
  rowStart: number;
  rowEnd: number;
  columnStart: number;
  columnEnd: number;
}

export interface VioletDataGridIdRowLike {
  id: string;
}

export interface VioletDataGridIdColumnLike {
  id: string;
}

export interface VioletDataGridPasteCellLike {
  editable: boolean;
  editor?: string;
  rawValue?: unknown;
  text: string;
}

export interface VioletDataGridPasteRowLike<
  CellLike extends VioletDataGridPasteCellLike = VioletDataGridPasteCellLike,
> extends VioletDataGridIdLike {
  cells: CellLike[];
}

export interface VioletDataGridPasteChangeLike {
  rowId: string;
  columnId: string;
  value: unknown;
}

function pasteCellAtLocation<CellLike extends VioletDataGridPasteCellLike>(
  rows: VioletDataGridPasteRowLike<CellLike>[],
  columns: VioletDataGridIdLike[],
  location: VioletDataGridLocationLike,
): CellLike | null {
  const row = rows.find((candidate) => candidate.id === location.rowId);
  const columnIndex = columns.findIndex((column) => column.id === location.columnId);
  if (!row || columnIndex < 0) {
    return null;
  }

  return row.cells[columnIndex] ?? null;
}

export function buildPasteChanges<CellLike extends VioletDataGridPasteCellLike>(options: {
  text: string;
  originIndices: { rowIndex: number; columnIndex: number };
  selection: VioletDataGridBoundsLike | null;
  selectedLocations: VioletDataGridLocationLike[];
  rows: VioletDataGridPasteRowLike<CellLike>[];
  columns: VioletDataGridIdLike[];
  normalizeValue: (cell: CellLike, value: string) => unknown;
}): VioletDataGridPasteChangeLike[] {
  const {
    text,
    originIndices,
    selection,
    selectedLocations: locations,
    rows,
    columns,
    normalizeValue,
  } = options;

  const matrix = parseTsv(text);
  const isSingleValuePaste = matrix.length === 1 && (matrix[0]?.length ?? 0) === 1;

  if (selection && isSingleValuePaste) {
    return locations.flatMap((location) => {
      const cell = pasteCellAtLocation(rows, columns, location);
      if (!cell?.editable) {
        return [];
      }

      const result = resolveNormalizedValue(() => normalizeValue(cell, matrix[0]?.[0] ?? ""));
      if (!result.valid) return [];
      return [
        {
          rowId: location.rowId,
          columnId: location.columnId,
          value: result.value,
        },
      ];
    });
  }

  const changes: VioletDataGridPasteChangeLike[] = [];

  for (let rowOffset = 0; rowOffset < matrix.length; rowOffset += 1) {
    const values = matrix[rowOffset] ?? [];
    const row = rows[originIndices.rowIndex + rowOffset];
    if (!row) {
      break;
    }

    for (let columnOffset = 0; columnOffset < values.length; columnOffset += 1) {
      const column = columns[originIndices.columnIndex + columnOffset];
      const cell = row.cells[originIndices.columnIndex + columnOffset];
      if (!column || !cell) {
        break;
      }

      if (!cell.editable) {
        continue;
      }

      const result = resolveNormalizedValue(() => normalizeValue(cell, values[columnOffset] ?? ""));
      if (!result.valid) continue;
      changes.push({
        rowId: row.id,
        columnId: column.id,
        value: result.value,
      });
    }
  }

  return changes;
}

export function sampleAutosizeRows<RowLike>(rows: RowLike[]): RowLike[] {
  if (rows.length <= 150) {
    return rows;
  }

  const sample = rows.slice(0, 100);
  const remaining = rows.length - 100;
  const stride = Math.max(1, Math.floor(remaining / 50));

  for (let index = 100; index < rows.length && sample.length < 150; index += stride) {
    const row = rows[index];
    if (row) {
      sample.push(row);
    }
  }

  const lastRow = rows[rows.length - 1];
  if (lastRow && !sample.includes(lastRow)) {
    sample.push(lastRow);
  }

  return sample;
}

/**
 * Quotes a cell for tab-separated text the way spreadsheets do: cells that
 * contain a tab, newline or double quote are wrapped in quotes with embedded
 * quotes doubled, so the cell survives a round trip through `parseTsv`.
 */
export function quoteTsvCell(text: string): string {
  return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Parses tab-separated text (rows split on newlines) honouring quoted cells,
 * the inverse of `quoteTsvCell`. A quote only opens a quoted cell at the start
 * of a field; elsewhere it is literal. Expects line endings already normalised
 * to "\n" (see `normalizePastedText`).
 */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let index = 0;
  let atFieldStart = true;

  while (index < text.length) {
    const character = text.charAt(index);

    if (atFieldStart && character === '"') {
      index += 1;
      while (index < text.length) {
        if (text[index] === '"') {
          if (text[index + 1] === '"') {
            field += '"';
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        field += text[index];
        index += 1;
      }
      atFieldStart = false;
      continue;
    }

    if (character === "\t") {
      row.push(field);
      field = "";
      atFieldStart = true;
    } else if (character === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      atFieldStart = true;
    } else {
      field += character;
      atFieldStart = false;
    }
    index += 1;
  }

  row.push(field);
  rows.push(row);
  return rows;
}

export function copyTextForSelection(options: {
  selection: VioletDataGridBoundsLike | null;
  locations: VioletDataGridLocationLike[];
  rows: VioletDataGridIdRowLike[];
  columns: VioletDataGridIdColumnLike[];
  getCellText: (location: VioletDataGridLocationLike) => string;
}): string {
  const { selection, locations, rows, columns, getCellText } = options;

  if (!locations.length) {
    return "";
  }

  if (!selection) {
    const first = locations[0];
    return first ? quoteTsvCell(getCellText(first)) || '""' : "";
  }

  const lines: string[] = [];

  for (let rowIndex = selection.rowStart; rowIndex <= selection.rowEnd; rowIndex += 1) {
    const cells: string[] = [];

    for (
      let columnIndex = selection.columnStart;
      columnIndex <= selection.columnEnd;
      columnIndex += 1
    ) {
      const row = rows[rowIndex];
      const column = columns[columnIndex];

      if (!row || !column) {
        continue;
      }

      cells.push(
        quoteTsvCell(
          getCellText({
            rowId: row.id,
            columnId: column.id,
          }),
        ),
      );
    }

    // An empty line would look like a spreadsheet's trailing newline, or an
    // empty clipboard for a single cell. A quoted empty field survives both.
    lines.push(cells.join("\t") || '""');
  }

  return lines.join("\n");
}

export function normalizePastedText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

export function resolvePasteOriginLocation(options: {
  selection: VioletDataGridBoundsLike | null;
  rows: VioletDataGridIdRowLike[];
  columns: VioletDataGridIdColumnLike[];
  activeCell: VioletDataGridLocationLike | null;
}): VioletDataGridLocationLike | null {
  const { selection, rows, columns, activeCell } = options;

  if (!selection) {
    return activeCell;
  }

  const row = rows[selection.rowStart];
  const column = columns[selection.columnStart];
  if (!row || !column) {
    return activeCell;
  }

  return {
    rowId: row.id,
    columnId: column.id,
  };
}

export interface ClipboardControllerDeps {
  normalizedCellSelection(): VioletDataGridBounds | null;
  cellTextAt(location: VioletDataGridCellLocation): string;
  cellIndicesFor(
    location: VioletDataGridCellLocation,
  ): { rowIndex: number; columnIndex: number } | null;
}

export class VioletDataGridClipboardController {
  readonly #grid: VioletDataGrid;
  readonly #deps: ClipboardControllerDeps;
  #nativeCopyPending = false;

  public constructor(grid: VioletDataGrid, deps: ClipboardControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public scheduleNativeCopyFallback(): void {
    this.#nativeCopyPending = true;
    setTimeout(() => {
      if (!this.#nativeCopyPending) {
        return;
      }
      this.#nativeCopyPending = false;
      void this.handleCopyRequest();
    }, 0);
  }

  public async handleCopyRequest(): Promise<void> {
    if (this.#grid.focusedSelectionRowId !== null) {
      return;
    }
    const detail = this.copyDetailForCurrentSelection();
    if (!detail) {
      return;
    }

    this.#grid.$emit("cell-copy", detail);

    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) {
      this.#grid.$emit("cell-copy-error", {
        ...detail,
        error: new Error("Clipboard API is unavailable."),
      });
      return;
    }

    try {
      await clipboard.writeText(detail.text);
    } catch (error) {
      this.#grid.$emit("cell-copy-error", { ...detail, error });
    }
  }

  /** Handles the native `copy` event, writing TSV through `clipboardData`. */
  public handleGridCopy(event: ClipboardEvent): boolean {
    if (
      this.#grid.focusMode !== "cell" ||
      this.#grid.focusedSelectionRowId !== null ||
      isEditorEvent(event) ||
      isGridEditorElement(event.target) ||
      isInteractiveCellWidgetEvent(event) ||
      isGridInteractiveCellWidgetTarget(event.target)
    ) {
      return true;
    }

    this.#nativeCopyPending = false;
    const detail = this.copyDetailForCurrentSelection();
    if (!detail || !event.clipboardData) {
      return true;
    }

    event.clipboardData.setData("text/plain", detail.text);
    event.preventDefault();
    this.#grid.$emit("cell-copy", detail);
    return false;
  }

  public handleGridPaste(event: ClipboardEvent): boolean {
    if (
      this.#grid.focusMode !== "cell" ||
      this.#grid.focusedSelectionRowId !== null ||
      isEditorEvent(event) ||
      isGridEditorElement(event.target) ||
      isInteractiveCellWidgetEvent(event) ||
      isGridInteractiveCellWidgetTarget(event.target)
    ) {
      return true;
    }

    const text = event.clipboardData?.getData("text/plain") ?? "";
    const detail = this.pasteDetailForText(text);
    if (!detail) {
      return true;
    }

    event.preventDefault();
    this.#grid.$emit("cell-paste", detail);
    return false;
  }

  #selectedCellLocations(): VioletDataGridCellLocation[] {
    return selectedLocations(
      this.#grid.presentedRows,
      this.#grid.presentedColumns,
      this.#deps.normalizedCellSelection(),
      this.#grid.activeCell,
    ) as VioletDataGridCellLocation[];
  }

  public copyDetailForCurrentSelection(): VioletDataGridCopyDetail | null {
    if (this.#grid.focusedSelectionRowId !== null) {
      return null;
    }
    const cells = this.#selectedCellLocations();

    if (!cells.length) {
      return null;
    }

    return {
      cells,
      text: copyTextForSelection({
        selection: this.#deps.normalizedCellSelection(),
        locations: cells,
        rows: this.#grid.presentedRows,
        columns: this.#grid.presentedColumns,
        getCellText: (location) => this.#deps.cellTextAt(location as VioletDataGridCellLocation),
      }),
    };
  }

  public pasteOriginLocation(): VioletDataGridCellLocation | null {
    if (this.#grid.focusedSelectionRowId !== null) {
      return null;
    }
    return resolvePasteOriginLocation({
      selection: this.#deps.normalizedCellSelection(),
      rows: this.#grid.presentedRows,
      columns: this.#grid.presentedColumns,
      activeCell: this.#grid.activeCell,
    }) as VioletDataGridCellLocation | null;
  }

  public pasteDetailForText(text: string): VioletDataGridPasteDetail | null {
    const normalizedText = normalizePastedText(text);
    if (!normalizedText) {
      return null;
    }

    const origin = this.pasteOriginLocation();
    if (!origin) {
      return null;
    }

    const originIndices = this.#deps.cellIndicesFor(origin);
    if (!originIndices) {
      return null;
    }

    const changes = buildPasteChanges({
      text: normalizedText,
      originIndices,
      selection: this.#deps.normalizedCellSelection(),
      selectedLocations: this.#selectedCellLocations(),
      rows: this.#grid.presentedRows,
      columns: this.#grid.presentedColumns,
      normalizeValue: (cell, value) => normalizeEditingValue(cell as VioletPresentedCell, value),
    }) as VioletDataGridChangeDetail[];

    if (!changes.length) {
      return null;
    }

    return {
      origin,
      text: normalizedText,
      changes,
    };
  }
}
