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
import "./violet-text-field.define";
import type { VioletTextField } from "./violet-text-field";

type VioletTextFieldStoryArgs = {
  label: string;
  placeholder: string;
  value: string;
  supportingText: string;
  errorText: string;
  invalid: boolean;
  disabled: boolean;
  readonly: boolean;
  name: string;
  required: boolean;
  type: "text" | "search" | "email" | "url" | "password" | "tel";
  before: "" | "system/search" | "system/settings" | "system/close";
};

function renderTextField(args: VioletTextFieldStoryArgs): HTMLElement {
  clearVioletIconRegistryForTesting();
  registerSystemSearchIcon();
  registerSystemSettingsIcon();
  registerSystemCloseIcon();

  const element = document.createElement("violet-text-field") as VioletTextField;
  element.label = args.label;
  element.placeholder = args.placeholder;
  element.value = args.value;
  element.supportingText = args.supportingText;
  element.errorText = args.errorText;
  element.invalid = args.invalid;
  element.disabled = args.disabled;
  element.readonly = args.readonly;
  element.name = args.name;
  element.required = args.required;
  element.type = args.type;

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
  title: "Components/Text Field",
  component: "violet-text-field",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Reusable Violet single-line field primitive with built-in label and supporting text.",
      },
    },
  },
  argTypes: {
    invalid: { control: "boolean" },
    disabled: { control: "boolean" },
    readonly: { control: "boolean" },
    required: { control: "boolean" },
    type: {
      control: "inline-radio",
      options: ["text", "search", "email", "url", "password", "tel"],
    },
    before: {
      control: "inline-radio",
      options: ["", "system/search", "system/settings", "system/close"],
    },
  },
  render: (args: VioletTextFieldStoryArgs) => renderTextField(args),
} satisfies Meta<VioletTextFieldStoryArgs>;

export default meta;

type Story = StoryObj<VioletTextFieldStoryArgs>;

export const Overview: Story = {
  args: {
    label: "Plant name",
    placeholder: "Search cultivated rows",
    value: "",
    supportingText: "Use this for quick filtering or manual entry.",
    errorText: "",
    invalid: false,
    disabled: false,
    readonly: false,
    name: "plantName",
    required: true,
    type: "search",
    before: "system/search",
  },
  play: async ({ canvasElement, args }) => {
    const field = canvasElement.querySelector("violet-text-field") as VioletTextField | null;
    await expect(Boolean(field)).toBe(true);

    const input = field?.shadowRoot?.querySelector("input") as HTMLInputElement | null;
    await expect(input?.placeholder).toContain("Search cultivated rows");

    if (!input || !field) {
      throw new Error("Expected violet-text-field to render.");
    }

    await expect(input.required).toBe(true);
    await expect(input.name).toBe("plantName");
    await expect(field.checkValidity()).toBe(false);
    await expect(Boolean(field.querySelector('[slot="before"] violet-icon, [slot="before"]'))).toBe(
      true,
    );

    await userEvent.type(input, "roma");
    await expect(field.value).toContain("roma");
    await expect(field.checkValidity()).toBe(true);

    const form = document.createElement("form");
    form.hidden = true;
    canvasElement.append(form);

    try {
      const mirror = renderTextField({ ...args, value: field.value }) as VioletTextField;
      form.append(mirror);

      await waitFor(() => {
        const formData = new FormData(form);
        expect(formData.get("plantName")).toBe("roma");
      });
    } finally {
      form.remove();
    }
  },
};

export const Invalid: Story = {
  args: {
    label: "Quantity",
    placeholder: "Enter quantity",
    value: "",
    supportingText: "Enter a whole number of trays.",
    errorText: "Required before checkout can continue.",
    invalid: true,
    disabled: false,
    readonly: false,
    name: "quantity",
    required: true,
    type: "text",
    before: "",
  },
};

export const Readonly: Story = {
  args: {
    label: "Variety",
    placeholder: "",
    value: "Midnight Roma",
    supportingText: "Readonly fields should still preserve label and value clarity.",
    errorText: "",
    invalid: false,
    disabled: false,
    readonly: true,
    name: "variety",
    required: false,
    type: "text",
    before: "",
  },
};

export const Disabled: Story = {
  args: {
    label: "Plant name",
    placeholder: "Unavailable while sync is running",
    value: "",
    supportingText: "Disabled fields should stay visibly unavailable without losing structure.",
    errorText: "",
    invalid: false,
    disabled: true,
    readonly: false,
    name: "plantName",
    required: false,
    type: "search",
    before: "",
  },
};

export const Password: Story = {
  args: {
    label: "Account password",
    placeholder: "Enter your password",
    value: "",
    supportingText: "Password fields should preserve the same structure and density model.",
    errorText: "",
    invalid: false,
    disabled: false,
    readonly: false,
    name: "accountPassword",
    required: true,
    type: "password",
    before: "",
  },
};

export const Telephone: Story = {
  args: {
    label: "Contact number",
    placeholder: "Add a callback number",
    value: "",
    supportingText: "Telephone is useful for native keypad and autofill semantics.",
    errorText: "",
    invalid: false,
    disabled: false,
    readonly: false,
    name: "contactNumber",
    required: false,
    type: "tel",
    before: "",
  },
};

function renderPatternField(args: VioletTextFieldStoryArgs): HTMLElement {
  const form = document.createElement("form");
  form.append(renderTextField(args));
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
    invalid: false,
    disabled: false,
    readonly: false,
    name: "email",
    required: false,
    type: "text",
    before: "",
  },
  render: (args: VioletTextFieldStoryArgs) => renderPatternField(args),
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
    invalid: false,
    disabled: true,
    readonly: false,
    name: "email",
    required: false,
    type: "text",
    before: "",
  },
  render: (args: VioletTextFieldStoryArgs) => renderPatternField(args),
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
    invalid: true,
    disabled: false,
    readonly: false,
    name: "email",
    required: true,
    type: "text",
    before: "",
  },
  render: (args: VioletTextFieldStoryArgs) => renderPatternField(args),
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
    const field = document.createElement("violet-text-field") as VioletTextField;
    field.label = "Crop";
    field.name = "crop";
    form.append(field);
    return form;
  },
  play: async ({ canvasElement }) => {
    const field = canvasElement.querySelector("violet-text-field") as VioletTextField;
    const input = field.shadowRoot?.querySelector("input") as HTMLInputElement;
    await person(field, "value", () => editNative(input, "K", "input"));
    await person(field, "value", () => editNative(input, "Ka", "input"));
    // Leaving the field commits the edits since the last change.
    await person(field, "value", () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await script(field, "value", "Kale");
    await claim(field, "state:value", "shows-the-value", () => expect(input.value).toBe("Kale"));
  },
};
