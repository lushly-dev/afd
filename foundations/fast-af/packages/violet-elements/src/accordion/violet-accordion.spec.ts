import { afterEach, describe, expect, it } from "vitest";
import { cdp, server } from "vitest/browser";

const isChromium = server.browser === "chromium";

import "../accordion-item/violet-accordion-item.define";
import "./violet-accordion.define";
import type { VioletAccordionItem } from "../accordion-item/violet-accordion-item";
import type { VioletAccordion } from "./violet-accordion";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderAccordion(expandMode: "single" | "multi" = "multi"): Promise<VioletAccordion> {
  document.body.innerHTML = `
        <violet-accordion expand-mode="${expandMode}">
            <violet-accordion-item expanded>
                <span slot="heading">First</span>
                First body
            </violet-accordion-item>
            <violet-accordion-item>
                <span slot="heading">Second</span>
                Second body
            </violet-accordion-item>
        </violet-accordion>
    `;
  await customElements.whenDefined("violet-accordion");
  await nextFrame();
  return document.querySelector("violet-accordion") as VioletAccordion;
}

describe("violet-accordion", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("supports multi-expand behavior", async () => {
    const accordion = await renderAccordion("multi");
    const items = accordion.querySelectorAll("violet-accordion-item");

    (items[1]?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    await nextFrame();

    expect(items[0]?.hasAttribute("expanded")).toBe(true);
    expect(items[1]?.hasAttribute("expanded")).toBe(true);
  });

  it("collapses siblings in single-expand mode", async () => {
    const accordion = await renderAccordion("single");
    const items = accordion.querySelectorAll("violet-accordion-item");

    (items[1]?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    await nextFrame();

    expect(items[0]?.hasAttribute("expanded")).toBe(false);
    expect(items[1]?.hasAttribute("expanded")).toBe(true);
  });

  it("announces change from each item a press changed, and none from the accordion (#4225)", async () => {
    const accordion = await renderAccordion("single");
    const items = Array.from(accordion.querySelectorAll("violet-accordion-item"));
    const heard: Array<[number, unknown]> = [];
    accordion.addEventListener("change", (event) => {
      heard.push([items.indexOf(event.target as Element), (event as CustomEvent).detail]);
    });

    (items[1]?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    await nextFrame();

    expect(heard).toEqual([
      [0, { expanded: false, item: items[0] }],
      [1, { expanded: true, item: items[1] }],
    ]);

    // Collapsing the open item changes no sibling.
    heard.length = 0;
    (items[1]?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    await nextFrame();
    expect(heard).toEqual([[1, { expanded: false, item: items[1] }]]);
  });

  it("collapses no item for a change from a panel's content or a nested accordion (#4225)", async () => {
    document.body.innerHTML = `
        <violet-accordion expand-mode="single">
            <violet-accordion-item expanded>
                <span slot="heading">First</span>
                <input type="checkbox" />
                <violet-accordion expand-mode="single">
                    <violet-accordion-item>
                        <span slot="heading">Inner</span>
                        Inner body
                    </violet-accordion-item>
                </violet-accordion>
            </violet-accordion-item>
            <violet-accordion-item>
                <span slot="heading">Second</span>
                Second body
            </violet-accordion-item>
        </violet-accordion>
    `;
    await customElements.whenDefined("violet-accordion");
    await nextFrame();
    const outer = document.querySelector("violet-accordion") as VioletAccordion;
    const first = outer.querySelector("violet-accordion-item") as HTMLElement;
    const inner = outer.querySelector(
      ":scope violet-accordion violet-accordion-item",
    ) as HTMLElement;

    (first.querySelector("input") as HTMLInputElement).click();
    (inner.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    await nextFrame();

    expect(inner.hasAttribute("expanded")).toBe(true);
    expect(first.hasAttribute("expanded")).toBe(true);
  });

  // #5615: code written for 0.2.0-preview.8 reads `detail.item`, and has the accordion carry out
  // a `toggle-request` through `handleToggleRequest`. Items no longer send that event.
  describe("preview.8 code beside change (#5615)", () => {
    const itemsOf = (accordion: VioletAccordion): VioletAccordionItem[] =>
      Array.from(accordion.querySelectorAll<VioletAccordionItem>("violet-accordion-item"));

    const press = (item: VioletAccordionItem | undefined): void => {
      (item?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null)?.click();
    };

    it.each(["single", "multi"] as const)(
      "gives a preview.8 change listener the item in detail, once for the pressed item, in %s mode",
      async (mode) => {
        const accordion = await renderAccordion(mode);
        const items = itemsOf(accordion);
        const heard: Array<[VioletAccordionItem, boolean]> = [];
        accordion.addEventListener("change", (event) => {
          const { item, expanded } = (
            event as CustomEvent<{ item: VioletAccordionItem; expanded: boolean }>
          ).detail;
          expect(item).toBe(event.target);
          heard.push([item, expanded]);
        });

        press(items[1]);

        expect(heard.filter(([item]) => item === items[1])).toEqual([[items[1], true]]);
        expect(heard).toHaveLength(mode === "single" ? 2 : 1);
      },
    );

    it("carries out a toggle-request that code dispatches on an item", async () => {
      const accordion = await renderAccordion("single");
      const items = itemsOf(accordion);

      items[1]?.dispatchEvent(
        new CustomEvent("toggle-request", { bubbles: true, detail: { expanded: true } }),
      );

      expect(items.map((item) => item.expanded)).toEqual([false, true]);
    });

    it("toggles the item when a dispatched toggle-request has no detail", async () => {
      const accordion = await renderAccordion("multi");
      const items = itemsOf(accordion);

      items[0]?.dispatchEvent(new CustomEvent("toggle-request", { bubbles: true }));

      expect(items[0]?.expanded).toBe(false);
    });

    it("carries out one request once when a listener also calls handleToggleRequest", async () => {
      const accordion = await renderAccordion("single");
      const items = itemsOf(accordion);
      const changes: unknown[] = [];
      const forward = (event: Event) =>
        accordion.handleToggleRequest(event as CustomEvent<{ expanded: boolean }>);
      items[1]?.addEventListener("toggle-request", forward);
      accordion.addEventListener("toggle-request", forward);
      items[1]?.addEventListener("change", (event) => changes.push((event as CustomEvent).detail));

      items[1]?.dispatchEvent(
        new CustomEvent("toggle-request", { bubbles: true, detail: { expanded: true } }),
      );

      expect(items.map((item) => item.expanded)).toEqual([false, true]);
      expect(changes).toEqual([{ expanded: true, item: items[1] }]);
    });

    it("ignores a toggle-request from anything but its own items", async () => {
      const accordion = await renderAccordion("multi");
      const items = itemsOf(accordion);

      items[0]
        ?.querySelector("span")
        ?.dispatchEvent(
          new CustomEvent("toggle-request", { bubbles: true, detail: { expanded: false } }),
        );

      expect(items.map((item) => item.expanded)).toEqual([true, false]);
    });

    it("carries out a request again only once the accordion is back in the document", async () => {
      const accordion = await renderAccordion("multi");
      const items = itemsOf(accordion);
      const request = () =>
        items[1]?.dispatchEvent(new CustomEvent("toggle-request", { bubbles: true }));

      accordion.remove();
      request();
      expect(items[1]?.expanded).toBe(false);

      document.body.append(accordion);
      request();
      expect(items[1]?.expanded).toBe(true);
    });
  });

  it("moves focus between enabled items with arrow keys", async () => {
    const accordion = await renderAccordion("multi");
    const items = accordion.querySelectorAll("violet-accordion-item");
    const firstButton = items[0]?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;
    const secondButton = items[1]?.shadowRoot?.querySelector(
      ".trigger",
    ) as HTMLButtonElement | null;

    firstButton?.focus();
    firstButton?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, composed: true }),
    );
    await nextFrame();

    expect(items[1]?.shadowRoot?.activeElement).toBe(secondButton);
  });

  describe("native key handling", () => {
    it("does not cancel Tab or Enter on a trigger, but cancels arrow navigation", async () => {
      const accordion = await renderAccordion("multi");
      const trigger = accordion
        .querySelector("violet-accordion-item")
        ?.shadowRoot?.querySelector(".trigger") as HTMLElement;
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        trigger.dispatchEvent(event);
        return event;
      };

      expect(press("Tab").defaultPrevented).toBe(false);
      expect(press("Enter").defaultPrevented).toBe(false);
      expect(press("ArrowDown").defaultPrevented).toBe(true);
    });
  });

  if (isChromium)
    describe("coarse pointer sizing (#1569)", () => {
      async function emulateCoarsePointer(coarse: boolean): Promise<void> {
        const session = cdp() as unknown as {
          send(method: string, params?: object): Promise<unknown>;
        };
        if (coarse) {
          await session.send("Emulation.setTouchEmulationEnabled", {
            enabled: true,
            maxTouchPoints: 1,
          });
          await session.send("Emulation.setDeviceMetricsOverride", {
            width: 390,
            height: 844,
            deviceScaleFactor: 2,
            mobile: true,
          });
        } else {
          await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
          await session.send("Emulation.clearDeviceMetricsOverride");
        }
      }

      afterEach(async () => {
        await emulateCoarsePointer(false);
      });

      it("grows the accordion header control to the comfortable target size on coarse pointers", async () => {
        const accordion = await renderAccordion("multi");
        const item = accordion.querySelector("violet-accordion-item") as HTMLElement;
        const trigger = item.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;

        expect(matchMedia("(any-pointer: coarse)").matches).toBe(false);
        expect(getComputedStyle(item).getPropertyValue("--_target-size").trim()).toBe("32px");
        expect(Number.parseFloat(getComputedStyle(trigger).minBlockSize)).toBe(32);

        await emulateCoarsePointer(true);
        await nextFrame();

        expect(matchMedia("(any-pointer: coarse)").matches).toBe(true);
        expect(getComputedStyle(item).getPropertyValue("--_target-size").trim()).toBe("44px");
        expect(Number.parseFloat(getComputedStyle(trigger).minBlockSize)).toBe(44);
        expect(trigger.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);

        // An explicit --violet-target-size override still wins on coarse pointers.
        item.style.setProperty("--violet-target-size", "24px");
        await nextFrame();
        expect(getComputedStyle(item).getPropertyValue("--_target-size").trim()).toBe("24px");
      });
    });
});
