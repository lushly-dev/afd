import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";
import {
  registerSystemCloseIcon,
  registerSystemSearchIcon,
  registerSystemSettingsIcon,
} from "../icon/generated";
import { clearVioletIconRegistryForTesting } from "../icon/icon-registry";
import "../icon/violet-icon.define";
import "./violet-text-area.define";
import type { VioletTextArea } from "./violet-text-area";

type VioletTextAreaStoryArgs = {
  label: string;
  placeholder: string;
  value: string;
  supportingText: string;
  errorText: string;
  rows: number;
  invalid: boolean;
  disabled: boolean;
  readonly: boolean;
  name: string;
  required: boolean;
  before: "" | "system/search" | "system/settings" | "system/close";
};

function renderTextArea(args: VioletTextAreaStoryArgs): HTMLElement {
  clearVioletIconRegistryForTesting();
  registerSystemSearchIcon();
  registerSystemSettingsIcon();
  registerSystemCloseIcon();

  const element = document.createElement("violet-text-area") as VioletTextArea;
  element.label = args.label;
  element.placeholder = args.placeholder;
  element.value = args.value;
  element.supportingText = args.supportingText;
  element.errorText = args.errorText;
  element.rows = args.rows;
  element.invalid = args.invalid;
  element.disabled = args.disabled;
  element.readonly = args.readonly;
  element.name = args.name;
  element.required = args.required;

  if (args.before) {
    const before = document.createElement("violet-icon");
    before.slot = "before";
    before.setAttribute("icon", args.before);
    before.setAttribute("decorative", "");
    element.append(before);
  }

  return element;
}

const meta = {
  title: "Components/Text Area",
  component: "violet-text-area",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Reusable Violet multiline text area primitive with built-in label and supporting text.",
      },
    },
  },
  argTypes: {
    rows: { control: "number" },
    invalid: { control: "boolean" },
    disabled: { control: "boolean" },
    readonly: { control: "boolean" },
    required: { control: "boolean" },
    before: {
      control: "inline-radio",
      options: ["", "system/search", "system/settings", "system/close"],
    },
  },
  render: (args: VioletTextAreaStoryArgs) => renderTextArea(args),
} satisfies Meta<VioletTextAreaStoryArgs>;

export default meta;

type Story = StoryObj<VioletTextAreaStoryArgs>;

export const Overview: Story = {
  args: {
    label: "Planting notes",
    placeholder: "Add observations for this bed...",
    value: "",
    supportingText: "Keep the most recent field notes with the current plan.",
    errorText: "",
    rows: 4,
    invalid: false,
    disabled: false,
    readonly: false,
    name: "plantingNotes",
    required: true,
    before: "",
  },
  play: async ({ canvasElement, args }) => {
    const area = canvasElement.querySelector("violet-text-area") as VioletTextArea | null;
    await expect(Boolean(area)).toBe(true);

    const control = area?.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null;
    await expect(control?.placeholder).toContain("Add observations");

    if (!control || !area) {
      throw new Error("Expected violet-text-area to render.");
    }

    await expect(control.required).toBe(true);
    await expect(control.name).toBe("plantingNotes");
    await expect(area.checkValidity()).toBe(false);

    if (args.before) {
      await expect(Boolean(area.querySelector('[slot="before"]'))).toBe(true);
    }

    await userEvent.type(control, "Needs another week before transplant.");
    await expect(area.value).toContain("transplant");
    await expect(area.checkValidity()).toBe(true);

    const form = document.createElement("form");
    form.hidden = true;
    canvasElement.append(form);

    try {
      const mirror = renderTextArea({ ...args, value: area.value }) as VioletTextArea;
      form.append(mirror);

      await waitFor(() => {
        const formData = new FormData(form);
        expect(formData.get("plantingNotes")).toContain("transplant");
      });
    } finally {
      form.remove();
    }
  },
};

export const Invalid: Story = {
  args: {
    label: "Harvest notes",
    placeholder: "Describe the issue...",
    value: "",
    supportingText: "Include date and bed number.",
    errorText: "Required before submitting the crop review.",
    rows: 5,
    invalid: true,
    disabled: false,
    readonly: false,
    name: "harvestNotes",
    required: true,
    before: "",
  },
};

export const Readonly: Story = {
  args: {
    label: "Planting notes",
    placeholder: "",
    value: "Mulched after irrigation and covered overnight.",
    supportingText: "Readonly areas should remain legible and structurally calm.",
    errorText: "",
    rows: 4,
    invalid: false,
    disabled: false,
    readonly: true,
    name: "plantingNotes",
    required: false,
    before: "",
  },
};

export const Disabled: Story = {
  args: {
    label: "Harvest notes",
    placeholder: "Unavailable while sync is running",
    value: "",
    supportingText: "Disabled areas should still show their footprint in a dense form.",
    errorText: "",
    rows: 5,
    invalid: false,
    disabled: true,
    readonly: false,
    name: "harvestNotes",
    required: false,
    before: "",
  },
};

export const WithLeadingAffordance: Story = {
  args: {
    label: "Field journal",
    placeholder: "Capture the latest observation...",
    value: "",
    supportingText: "Leading content can frame the entry purpose without replacing the label.",
    errorText: "",
    rows: 4,
    invalid: false,
    disabled: false,
    readonly: false,
    name: "fieldJournal",
    required: false,
    before: "system/search",
  },
};

function renderPatternField(args: VioletTextAreaStoryArgs): HTMLElement {
  const form = document.createElement("form");
  form.append(renderTextArea(args));
  return form;
}

export const PatternFieldDefault: Story = {
  parameters: {
    specimen: {
      patternSetup: { pattern: "field", setup: "default" },
    },
  },
  args: {
    label: "Email",
    placeholder: "name@example.com",
    value: "ada@example.com",
    supportingText: "We send receipts to this address.",
    errorText: "",
    rows: 3,
    invalid: false,
    disabled: false,
    readonly: false,
    name: "email",
    required: false,
    before: "",
  },
  render: (args: VioletTextAreaStoryArgs) => renderPatternField(args),
};

export const PatternFieldDisabled: Story = {
  parameters: {
    specimen: {
      patternSetup: { pattern: "field", setup: "disabled" },
    },
  },
  args: {
    label: "Email",
    placeholder: "name@example.com",
    value: "ada@example.com",
    supportingText: "Locked while account sync is running.",
    errorText: "",
    rows: 3,
    invalid: false,
    disabled: true,
    readonly: false,
    name: "email",
    required: false,
    before: "",
  },
  render: (args: VioletTextAreaStoryArgs) => renderPatternField(args),
};

export const PatternFieldInvalid: Story = {
  parameters: {
    specimen: {
      patternSetup: { pattern: "field", setup: "invalid" },
    },
  },
  args: {
    label: "Email",
    placeholder: "name@example.com",
    value: "",
    supportingText: "We send receipts to this address.",
    errorText: "Enter an email address.",
    rows: 3,
    invalid: true,
    disabled: false,
    readonly: false,
    name: "email",
    required: true,
    before: "",
  },
  render: (args: VioletTextAreaStoryArgs) => renderPatternField(args),
};

/** What a browser does when a person edits the native input: set its value, then fire the events. */
function editNative(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
  ...types: ("input" | "change")[]
): void {
  input.value = value;
  for (const type of types) {
    input.dispatchEvent(new Event(type, { bubbles: true, composed: type === "input" }));
  }
}

/** The state contract (`component-state@1`): each edit announces on `input`, a commit on `change`, and a script's write is quiet. */
export const State: Story = {
  render: () => {
    const form = document.createElement("form");
    const field = document.createElement("violet-text-area") as VioletTextArea;
    field.label = "Notes";
    field.name = "notes";
    form.append(field);
    return form;
  },
  play: async ({ canvasElement }) => {
    const field = canvasElement.querySelector("violet-text-area") as VioletTextArea;
    const textarea = field.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement;
    await person(field, "value", () => editNative(textarea, "W", "input"));
    // Leaving the field commits the edits since the last change.
    await person(field, "value", () =>
      textarea.dispatchEvent(new Event("change", { bubbles: true })),
    );
    await script(field, "value", "Water at dawn");
    await claim(field, "state:value", "shows-the-value", () =>
      expect(textarea.value).toBe("Water at dawn"),
    );
  },
};
