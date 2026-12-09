import { afterEach, describe, expect, it } from "vitest";

import "./violet-snackbar.define";
import type { VioletSnackbar } from "./violet-snackbar";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderSnackbar(
  template = `<violet-snackbar open>Row changes synced.</violet-snackbar>`,
): Promise<VioletSnackbar> {
  document.body.innerHTML = template;
  await customElements.whenDefined("violet-snackbar");
  await nextFrame();
  return document.querySelector("violet-snackbar") as VioletSnackbar;
}

describe("violet-snackbar", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to polite status semantics when open", async () => {
    const snackbar = await renderSnackbar();
    const messageCopy = snackbar.shadowRoot?.querySelector(".message-copy");

    expect(messageCopy?.getAttribute("role")).toBe("status");
    expect(messageCopy?.getAttribute("aria-live")).toBe("polite");
  });

  it("renders action slot content when provided", async () => {
    const snackbar = await renderSnackbar(`
            <violet-snackbar open>
                Row changes synced.
                <span slot="action">Undo</span>
            </violet-snackbar>
        `);
    const actionSlot = snackbar.shadowRoot?.querySelector(
      'slot[name="action"]',
    ) as HTMLSlotElement | null;
    const actionText = actionSlot
      ?.assignedNodes({ flatten: true })
      .map((node) => node.textContent ?? "")
      .join("")
      .trim();

    expect(actionText).toBe("Undo");
  });

  it("does not auto-dismiss when an action is present", async () => {
    const snackbar = await renderSnackbar(`
            <violet-snackbar open timeout="20">
                Row changes synced.
                <span slot="action">Undo</span>
            </violet-snackbar>
        `);

    await new Promise((resolve) => window.setTimeout(resolve, 60));

    expect(snackbar.hasAttribute("open")).toBe(true);
  });

  it("dismisses when the dismiss button is clicked", async () => {
    const snackbar = await renderSnackbar(
      `<violet-snackbar open dismissible>Dismiss me.</violet-snackbar>`,
    );
    const dismissButton = snackbar.shadowRoot
      ?.querySelector("violet-icon-button")
      ?.shadowRoot?.querySelector("button") as HTMLButtonElement | null;

    dismissButton?.click();
    await nextFrame();

    expect(snackbar.open).toBe(false);
  });
});

function listen(target: EventTarget, types: string[]): Array<[string, unknown]> {
  const heard: Array<[string, unknown]> = [];
  for (const type of types) {
    target.addEventListener(type, (event) => heard.push([type, (event as CustomEvent).detail]));
  }
  return heard;
}

describe("violet-snackbar's open state (#4226)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("gives the timer's and dismiss()'s close a reason, and a script's none", async () => {
    const snackbar = await renderSnackbar(`<violet-snackbar timeout="0">Synced.</violet-snackbar>`);
    const heard = listen(snackbar, ["open-change", "dismiss"]);
    snackbar.open = true;
    snackbar.open = false;
    snackbar.open = true;
    snackbar.dismiss("dismiss-button");
    snackbar.timeout = "20";
    snackbar.open = true;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(heard).toEqual([
      ["open-change", { open: true }],
      ["open-change", { open: false }],
      ["open-change", { open: true }],
      ["open-change", { open: false, reason: "dismiss-button" }],
      ["dismiss", { reason: "dismiss-button" }],
      ["open-change", { open: true }],
      ["open-change", { open: false, reason: "timeout" }],
      ["dismiss", { reason: "timeout" }],
    ]);
  });
});
