import { html } from "@lushly-dev/fast-element";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-data-grid.define";
import "./violet-data-grid-pill-select.define";
import type {
  VioletDataGrid,
  VioletDataGridCellTemplateContext,
  VioletDataGridChangeDetail,
  VioletDataGridEditorOption,
} from "./violet-data-grid";
import type { VioletDataGridPillSelect } from "./violet-data-grid-pill-select";

type PillSelectStoryArgs = {
  value: string;
  controlLabel: string;
  placeholder: string;
  options: VioletDataGridEditorOption[];
};

function renderPillSelect(args: PillSelectStoryArgs): HTMLElement {
  const element = document.createElement(
    "violet-data-grid-pill-select",
  ) as VioletDataGridPillSelect;
  element.value = args.value;
  element.placeholder = args.placeholder;
  element.options = args.options;
  element.controlLabel = args.controlLabel;

  return element;
}

const toneOptions: VioletDataGridEditorOption[] = [
  {
    value: "Direct Cover",
    label: "Direct Cover",
    tone: "olive",
    keywords: ["cover crop", "direct"],
  },
  {
    value: "Transplant Cover",
    label: "Transplant Cover",
    tone: "blue",
    keywords: ["cover crop", "transplant"],
  },
  {
    value: "Direct Outside",
    label: "Direct Outside",
    tone: "green",
    keywords: ["field", "direct"],
  },
  { value: "Fall Cover", label: "Fall Cover", tone: "gold", keywords: ["autumn", "cover"] },
];

const meta = {
  title: "Components/Data Grid/Pill Select",
  component: "violet-data-grid-pill-select",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Compact grid-native single-select editor that renders the current value as a pill and opens a searchable option list for fast spreadsheet editing.",
      },
    },
  },
  render: (args: PillSelectStoryArgs) => renderPillSelect(args),
} satisfies Meta<PillSelectStoryArgs>;

export default meta;

type Story = StoryObj<PillSelectStoryArgs>;

export const Overview: Story = {
  args: {
    value: "Direct Cover",
    controlLabel: "Planting method",
    placeholder: "Choose a method",
    options: toneOptions,
  },
  play: async ({ canvasElement }) => {
    const element = canvasElement.querySelector(
      "violet-data-grid-pill-select",
    ) as VioletDataGridPillSelect | null;

    if (!element) {
      throw new Error("Expected violet-data-grid-pill-select to render.");
    }

    const shadow = element.shadowRoot;
    const trigger = shadow?.querySelector(".trigger") as HTMLButtonElement | null;

    if (!shadow || !trigger) {
      throw new Error("Expected pill select trigger to render.");
    }

    await userEvent.click(trigger);

    await waitFor(() => {
      expect(element.open).toBe(true);
    });

    const search = await waitFor(() => {
      const input = shadow.querySelector<HTMLInputElement>(".search");
      expect(input).not.toBeNull();
      return input as HTMLInputElement;
    });
    await userEvent.type(search, "outside");

    await waitFor(() => {
      expect(element.filteredOptions.map((option) => option.value)).toEqual(["Direct Outside"]);
    });

    const option = shadow.querySelector<HTMLButtonElement>(
      '.option[data-option-value="Direct Outside"]',
    );
    if (!option) {
      throw new Error("Expected filtered Direct Outside option to render.");
    }
    await userEvent.click(option);

    await waitFor(() => {
      expect(element.value).toBe("Direct Outside");
      expect(element.open).toBe(false);
    });
  },
};

export const KeyboardNavigation: Story = {
  args: {
    value: "Direct Cover",
    controlLabel: "Planting method",
    placeholder: "Choose a method",
    options: toneOptions,
  },
  play: async ({ canvasElement }) => {
    const element = canvasElement.querySelector(
      "violet-data-grid-pill-select",
    ) as VioletDataGridPillSelect | null;

    if (!element) {
      throw new Error("Expected violet-data-grid-pill-select to render.");
    }

    const shadow = element.shadowRoot;
    const trigger = shadow?.querySelector(".trigger") as HTMLButtonElement | null;

    if (!shadow || !trigger) {
      throw new Error("Expected pill select trigger to render.");
    }

    await userEvent.click(trigger);

    await waitFor(() => {
      expect(element.open).toBe(true);
    });

    const search = await waitFor(() => {
      const input = shadow.querySelector<HTMLInputElement>(".search");
      expect(input).not.toBeNull();
      return input as HTMLInputElement;
    });
    search.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");

    await waitFor(() => {
      expect(element.value).toBe("Transplant Cover");
      expect(element.open).toBe(false);
    });
  },
};

export const EmptyState: Story = {
  args: {
    value: "",
    controlLabel: "Planting method",
    placeholder: "Choose a method",
    options: toneOptions,
  },
};

export const Invalid: Story = {
  args: {
    value: "Direct Cover",
    controlLabel: "Planting method",
    placeholder: "Choose a method",
    options: toneOptions,
  },
  play: async ({ canvasElement }) => {
    const element = canvasElement.querySelector(
      "violet-data-grid-pill-select",
    ) as VioletDataGridPillSelect | null;

    if (!element) {
      throw new Error("Expected violet-data-grid-pill-select to render.");
    }

    const shadow = element.shadowRoot;
    const trigger = shadow?.querySelector<HTMLButtonElement>(".trigger");

    if (!shadow || !trigger) {
      throw new Error("Expected pill select trigger to render.");
    }

    trigger.focus();
    element.errorText = "Choose a supported planting method.";
    element.invalid = true;

    await waitFor(() => {
      expect(shadow.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-invalid")).toBe("true");
      const messageId = trigger.getAttribute("aria-errormessage");
      expect(messageId).toBeTruthy();
      expect(shadow.getElementById(messageId ?? "")?.textContent).toContain(
        "Choose a supported planting method.",
      );
      expect(element.getAttribute("aria-errormessage")).toBeNull();
    });

    element.invalid = false;

    await waitFor(() => {
      expect(trigger.hasAttribute("aria-invalid")).toBe(false);
      expect(trigger.hasAttribute("aria-errormessage")).toBe(false);
      expect(shadow.querySelector('[part="error-message"]')).toBeNull();
    });
  },
};

const sunOptions: VioletDataGridEditorOption[] = [
  { value: "Full sun", label: "Full sun", tone: "gold" },
  { value: "Part sun", label: "Part sun", tone: "olive" },
  { value: "Shade", label: "Shade", tone: "blue" },
];

type PlantRow = { name: string; sun: string };

const choiceEditorTemplate = html<VioletDataGridCellTemplateContext<PlantRow>>`
    <violet-data-grid-pill-select
        class="cell-editor"
        data-cell-editor="custom"
        data-commit-on-change="true"
        data-row-id="${(x) => x.rowId}"
        data-column-id="${(x) => x.columnId}"
        control-label="${(x) => `Edit ${x.columnLabel} for ${x.rowLabel}`}"
        open-on-focus
        no-search
        :value="${(x) => x.editValue ?? ""}"
        :options="${(x) => x.editorOptions ?? []}"
    ></violet-data-grid-pill-select>
`;

/** A short list without its search box, opened by the focus that arrives on it. */
export const FewChoices: Story = {
  args: { value: "Part sun", controlLabel: "Sun", placeholder: "Choose", options: sunOptions },
  render: (args) => {
    const element = renderPillSelect(args) as VioletDataGridPillSelect;
    element.openOnFocus = true;
    element.noSearch = true;
    return element;
  },
  play: async ({ canvasElement }) => {
    const element = canvasElement.querySelector(
      "violet-data-grid-pill-select",
    ) as VioletDataGridPillSelect;
    element.focus();
    await waitFor(() => {
      const focused = element.shadowRoot?.activeElement as HTMLElement | null;
      expect(focused?.dataset.optionValue).toBe("Part sun");
      expect(focused?.getAttribute("aria-selected")).toBe("true");
    });
    expect(element.shadowRoot?.querySelector(".search")).toBeNull();
  },
};

/** A grid column of fixed choices: an edit starts on the open list, and a choice ends it. */
export const CellEditor: Story = {
  args: { value: "Part sun", controlLabel: "Sun", placeholder: "Choose", options: sunOptions },
  render: () => {
    const grid = document.createElement("violet-data-grid") as VioletDataGrid;
    grid.ariaLabel = "Plants";
    grid.focusMode = "cell";
    grid.stickyHeader = true;
    grid.columns = [
      { id: "name", label: "Plant", value: (row) => (row as PlantRow).name },
      {
        id: "sun",
        label: "Sun",
        editable: true,
        editor: "custom",
        value: (row) => (row as PlantRow).sun,
        editorTemplate: choiceEditorTemplate,
        editorOptions: sunOptions,
      },
    ];
    grid.rows = ["Black currant", "Romanesco", "Sweet basil"].map((name) => ({
      id: name,
      label: name,
      data: { name, sun: "Part sun" },
    }));
    grid.addEventListener("cell-change", (event) => {
      const { rowId, value } = (event as CustomEvent<VioletDataGridChangeDetail>).detail;
      grid.rows = grid.rows.map((row) =>
        row.id === rowId
          ? { ...row, data: { ...(row.data as PlantRow), sun: String(value) } }
          : row,
      );
    });
    return grid;
  },
  play: async ({ canvasElement }) => {
    const grid = canvasElement.querySelector("violet-data-grid") as VioletDataGrid;
    const cell = () =>
      grid.shadowRoot?.querySelector<HTMLElement>(
        'td[data-row-id="Romanesco"][data-column-id="sun"]',
      );
    await waitFor(() => expect(cell()).toBeTruthy());
    grid.activeCell = { rowId: "Romanesco", columnId: "sun" };
    grid.shadowRoot?.querySelector<HTMLElement>(".table-scroll")?.focus();
    await userEvent.keyboard("{Enter}");
    const focusedOption = () =>
      (
        grid.shadowRoot?.querySelector("violet-data-grid-pill-select")?.shadowRoot
          ?.activeElement as HTMLElement | null
      )?.dataset.optionValue;
    await waitFor(() => expect(focusedOption()).toBe("Part sun"));
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => {
      expect(grid.editingCell).toBeNull();
      expect(cell()?.textContent).toContain("Shade");
    });
  },
};
