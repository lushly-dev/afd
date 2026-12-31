import { describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import * as violet from "./index";

describe("violet-elements barrel", () => {
  it("registers every reusable element, including the range slider", () => {
    expect(violet.VioletRangeSlider).toBeDefined();
    expect(customElements.get("violet-range-slider")).toBe(violet.VioletRangeSlider);
    expect(customElements.get("violet-slider")).toBe(violet.VioletSlider);
  });
});

it("hides Violet elements from layout and keyboard navigation and restores them", async () => {
  const fixture = document.createElement("div");
  const before = document.createElement("button");
  const after = document.createElement("button");
  document.body.append(fixture);
  fixture.append(before);
  try {
    const elements = [];
    for (const [key, definition] of Object.entries(violet)) {
      if (
        !key.endsWith("Definition") ||
        !definition ||
        typeof definition !== "object" ||
        !("name" in definition) ||
        typeof definition.name !== "string"
      )
        continue;
      const host = document.createElement(definition.name);
      // The vertical variant sets its own host display after the shared rule.
      if (host instanceof violet.VioletDivider) host.setAttribute("orientation", "vertical");
      if (host instanceof violet.VioletToast || host instanceof violet.VioletSnackbar) {
        host.setAttribute("timeout", "0");
        host.setAttribute("open", "");
      }
      fixture.append(host);
      // Even non-interactive and display: contents hosts need a focusable descendant.
      const probe = document.createElement("button");
      host.shadowRoot?.append(probe);
      elements.push({ host, probe, display: "" });
    }
    fixture.append(after);
    for (const element of elements) {
      const { host } = element;
      const display = getComputedStyle(host).display;
      expect(display, host.localName).not.toBe("none");
      element.display = display;
    }
    for (const { host } of elements) host.hidden = true;

    expect
      .soft(
        elements
          .filter(({ host }) => getComputedStyle(host).display !== "none")
          .map(({ host }) => host.localName),
      )
      .toEqual([]);
    before.focus();
    await userEvent.tab();
    expect.soft(document.activeElement === after).toBe(true);
    for (const { host } of elements) host.removeAttribute("hidden");
    for (const { host, probe, display } of elements) {
      expect(getComputedStyle(host).display, host.localName).toBe(display);
      probe.focus({ preventScroll: true });
      expect(host.shadowRoot?.activeElement === probe, host.localName).toBe(true);
    }
    const icon = fixture.querySelector<HTMLElement>("violet-icon");
    if (!icon) throw new Error("Missing violet-icon");
    icon.setAttribute("hidden", "UNTIL-FOUND");
    expect(getComputedStyle(icon).display).toBe("inline-flex");
    icon.hidden = true;
    icon.style.display = "grid";
    expect(getComputedStyle(icon).display).toBe("grid");
  } finally {
    fixture.remove();
  }
});
