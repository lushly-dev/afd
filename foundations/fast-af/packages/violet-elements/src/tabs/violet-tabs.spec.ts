import { afterEach, describe, expect, it } from "vitest";
import { cdp, server, userEvent } from "vitest/browser";

const isChromium = server.browser === "chromium";

import "../tab-panel/violet-tab-panel.define";
import type { VioletTabPanel } from "../tab-panel/violet-tab-panel";
import "../tab/violet-tab.define";
import type { VioletTab } from "../tab/violet-tab";
import "./violet-tabs.define";
import { VioletTabs, violetTabsDefinition } from "./violet-tabs";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function renderTabs(
  options: {
    appearance?: "open" | "closed" | "mixed";
    orientation?: "horizontal" | "vertical";
    disableThirdTab?: boolean;
  } = {},
): Promise<{
  tabs: VioletTabs;
  tabItems: VioletTab[];
  panels: VioletTabPanel[];
}> {
  document.body.innerHTML = "";

  const tabs = document.createElement("violet-tabs") as VioletTabs;
  tabs.appearance = options.appearance ?? "open";
  tabs.orientation = options.orientation ?? "horizontal";

  const tabItems = ["Overview", "Planting", "Irrigation"].map((label, index) => {
    const tab = document.createElement("violet-tab") as VioletTab;
    tab.textContent = label;
    tab.disabled = Boolean(options.disableThirdTab) && index === 2;
    return tab;
  });

  const panels = ["Overview panel", "Planting panel", "Irrigation panel"].map((copy) => {
    const panel = document.createElement("violet-tab-panel") as VioletTabPanel;
    panel.textContent = copy;
    return panel;
  });

  tabItems.forEach((tab) => {
    tabs.append(tab);
  });
  panels.forEach((panel) => {
    tabs.append(panel);
  });
  document.body.append(tabs);

  await customElements.whenDefined("violet-tabs");
  await nextFrame();

  return { tabs, tabItems, panels };
}

/**
 * Emulates a dark forced-colours theme (Windows "Night sky") with reduced motion, or restores the
 * media Playwright emulates by default, so later spec files on the page do not follow the host.
 */
async function emulateForcedColors(active: boolean): Promise<void> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "forced-colors", value: active ? "active" : "none" },
      { name: "prefers-color-scheme", value: active ? "dark" : "light" },
      { name: "prefers-reduced-motion", value: active ? "reduce" : "no-preference" },
      { name: "prefers-contrast", value: "no-preference" },
    ],
  });
}

/** What a system colour resolves to in the current colour scheme. */
function systemColor(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = name;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/** The name Chromium's accessibility tree gives the tab list, read from the frame the spec runs in. */
async function tablistName(): Promise<string | undefined> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  const { frameTree } = (await session.send("Page.getFrameTree")) as {
    frameTree: { childFrames?: { frame: { id: string; url: string } }[] };
  };
  const frame = frameTree.childFrames?.find((child) => child.frame.url === location.href)?.frame;
  expect(frame).toBeDefined();
  const { nodes } = (await session.send("Accessibility.getFullAXTree", { frameId: frame?.id })) as {
    nodes: { role?: { value?: string }; name?: { value?: string } }[];
  };
  return nodes.find((node) => node.role?.value === "tablist")?.name?.value;
}

describe("violet-tabs", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("pairs tabs and panels, updates selection on click, and wires aria relationships", async () => {
    const { tabs, tabItems, panels } = await renderTabs();

    const secondTab = tabItems[1];
    secondTab?.click();
    await nextFrame();

    expect(tabs.activeid).toBe(secondTab?.id);
    expect(secondTab?.getAttribute("aria-selected")).toBe("true");
    expect(secondTab?.getAttribute("aria-controls")).toBe(panels[1]?.id);
    expect(panels[1]?.getAttribute("aria-labelledby")).toBe(secondTab?.id);
    expect(panels[1]?.hidden).toBe(false);
    expect(panels[0]?.hidden).toBe(true);
  });

  it("announces { activeid } for a person's change only: not at startup, on a script's write or on the active tab (#4225)", async () => {
    document.body.innerHTML = "";
    const heard: unknown[] = [];
    const tabs = document.createElement("violet-tabs") as VioletTabs;
    tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));
    const tabItems = ["Overview", "Planting", "Irrigation"].map((label) => {
      const tab = document.createElement("violet-tab") as VioletTab;
      tab.textContent = label;
      tabs.append(tab);
      return tab;
    });
    document.body.append(tabs);
    await customElements.whenDefined("violet-tabs");
    await nextFrame();
    expect(tabs.activeid).toBe(tabItems[0]?.id);
    expect(heard).toEqual([]);

    tabItems[1]?.click();
    tabItems[1]?.click();
    await nextFrame();
    expect(heard).toEqual([{ activeid: tabItems[1]?.id }]);

    tabItems[1]?.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(heard).toEqual([{ activeid: tabItems[1]?.id }, { activeid: tabItems[2]?.id }]);

    tabs.activeid = tabItems[0]?.id ?? "";
    await nextFrame();
    expect(tabItems[0]?.getAttribute("aria-selected")).toBe("true");
    expect(heard).toHaveLength(2);
  });

  // #5615: preview.8 declared `activeidChanged(previous, next)`; the callback now needs neither.
  // The type check is what fails without the fix: at run time extra arguments were always ignored.
  describe("activeidChanged beside preview.8 calls (#5615)", () => {
    it.each<[string, (tabs: VioletTabs, previous: string, next: string) => void]>([
      ["preview.8", (tabs, previous, next) => tabs.activeidChanged(previous, next)],
      ["current", (tabs) => tabs.activeidChanged()],
    ])("applies the active tab again for a %s call and announces nothing", async (_name, call) => {
      const { tabs, tabItems, panels } = await renderTabs();
      const heard: unknown[] = [];
      tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));
      const [first, second] = tabItems.map((tab) => tab.id);
      tabs.activeid = second ?? "";
      tabItems[1]?.setAttribute("aria-selected", "false");
      (panels[1] as VioletTabPanel).hidden = true;

      call(tabs, first ?? "", second ?? "");

      expect(tabs.activeid).toBe(second);
      expect(tabItems[1]?.getAttribute("aria-selected")).toBe("true");
      expect(panels[1]?.hidden).toBe(false);
      expect(heard).toEqual([]);

      tabItems[0]?.click();
      expect(heard).toEqual([{ activeid: first }]);
    });

    it("passes a preview.8 subclass both ids, and applies the tab through its super call", async () => {
      const seen: Array<[string, string]> = [];
      class LegacyTabs extends VioletTabs {
        public override activeidChanged(previous: string, next: string): void {
          super.activeidChanged(previous, next);
          if (this.isConnected) {
            seen.push([previous, next]);
          }
        }
      }
      await LegacyTabs.define({ ...violetTabsDefinition, name: "legacy-violet-tabs" });
      document.body.innerHTML = `
        <legacy-violet-tabs activeid="one">
          <violet-tab id="one">One</violet-tab>
          <violet-tab id="two">Two</violet-tab>
        </legacy-violet-tabs>`;
      await nextFrame();
      const tabs = document.querySelector("legacy-violet-tabs") as LegacyTabs;
      seen.length = 0;

      tabs.activeid = "two";

      expect(seen).toEqual([["one", "two"]]);
      expect(tabs.querySelector("#two")?.getAttribute("aria-selected")).toBe("true");
      expect(tabs.querySelector("#one")?.getAttribute("aria-selected")).toBe("false");
    });
  });

  it("supports roving keyboard selection, Home/End, and skips disabled tabs", async () => {
    const { tabs, tabItems } = await renderTabs({
      disableThirdTab: true,
    });

    tabItems[0]?.focus();
    tabItems[0]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }),
    );
    await nextFrame();

    expect(tabs.activeid).toBe(tabItems[1]?.id);
    expect(tabItems[1]?.tabIndex).toBe(0);

    tabItems[1]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }),
    );
    await nextFrame();

    expect(tabs.activeid).toBe(tabItems[0]?.id);

    tabItems[0]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "End",
      }),
    );
    await nextFrame();

    expect(tabs.activeid).toBe(tabItems[1]?.id);

    tabItems[1]?.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Home",
      }),
    );
    await nextFrame();

    expect(tabs.activeid).toBe(tabItems[0]?.id);
  });

  // #1172: parsed markup upgrades in tree order, so violet-tabs connects before its violet-tab
  // children are upgraded and called methods they did not have yet.
  describe("mounted from parsed markup", () => {
    async function renderMarkup(): Promise<{
      tabs: VioletTabs;
      tabItems: VioletTab[];
      panels: VioletTabPanel[];
      errors: unknown[];
    }> {
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => {
        errors.push(event.error ?? event.message);
        event.preventDefault();
      };
      window.addEventListener("error", onError);
      try {
        document.body.innerHTML = `
                    <violet-tabs appearance="mixed" label="Account settings">
                        <violet-tab>Profile</violet-tab>
                        <violet-tab>Security</violet-tab>
                        <violet-tab disabled>Billing</violet-tab>
                        <violet-tab>Notifications</violet-tab>
                        <violet-tab-panel>Profile panel</violet-tab-panel>
                        <violet-tab-panel>Security panel</violet-tab-panel>
                        <violet-tab-panel>Billing panel</violet-tab-panel>
                        <violet-tab-panel>Notifications panel</violet-tab-panel>
                    </violet-tabs>`;
        await nextFrame();
        await nextFrame();
      } finally {
        window.removeEventListener("error", onError);
      }
      const tabs = document.querySelector("violet-tabs") as VioletTabs;
      return {
        tabs,
        tabItems: Array.from(tabs.querySelectorAll("violet-tab")),
        panels: Array.from(tabs.querySelectorAll("violet-tab-panel")),
        errors,
      };
    }

    it("connects without errors and presents every tab", async () => {
      const { tabItems, panels, errors } = await renderMarkup();

      expect(errors).toEqual([]);
      expect(tabItems.map((tab) => tab.getAttribute("data-appearance"))).toEqual([
        "mixed",
        "open",
        "open",
        "open",
      ]);
      expect(tabItems.map((tab) => tab.getAttribute("aria-selected"))).toEqual([
        "true",
        "false",
        "false",
        "false",
      ]);
      expect(tabItems.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);
      expect(tabItems[2]?.getAttribute("aria-disabled")).toBe("true");
      expect(panels.map((panel) => panel.hidden)).toEqual([false, true, true, true]);
      expect(panels[0]?.getAttribute("aria-labelledby")).toBe(tabItems[0]?.id);
    });

    it("selects on click and moves past the disabled tab from the keyboard", async () => {
      const { tabs, tabItems, panels } = await renderMarkup();

      await userEvent.click(tabItems[1] as VioletTab);
      await nextFrame();
      expect(tabs.activeid).toBe(tabItems[1]?.id);
      expect(panels[1]?.hidden).toBe(false);
      expect(tabItems[1]?.getAttribute("data-appearance")).toBe("mixed");
      expect(document.activeElement).toBe(tabItems[1]);

      await userEvent.keyboard("{ArrowRight}");
      await nextFrame();
      expect(tabs.activeid).toBe(tabItems[3]?.id);
      expect(document.activeElement).toBe(tabItems[3]);
      expect(panels[3]?.hidden).toBe(false);
      expect(panels[1]?.hidden).toBe(true);
    });
  });

  it("resolves mixed appearance so only the active tab gets the closed treatment", async () => {
    const { tabItems } = await renderTabs({
      appearance: "mixed",
    });

    expect(tabItems[0]?.getAttribute("data-appearance")).toBe("mixed");
    expect(tabItems[1]?.getAttribute("data-appearance")).toBe("open");
  });

  // #1585: the tab list is in the shadow root, so the host's aria-label did not reach it.
  describe("naming the tab list", () => {
    it("is unnamed by default", async () => {
      const { tabs } = await renderTabs();
      const tablist = tabs.shadowRoot?.querySelector('[role="tablist"]') as HTMLElement;

      expect(tablist.hasAttribute("aria-label")).toBe(false);
    });

    it("takes its name from label", async () => {
      const { tabs } = await renderTabs();
      tabs.label = "Account settings";
      await nextFrame();
      const tablist = tabs.shadowRoot?.querySelector('[role="tablist"]') as HTMLElement;

      expect(tablist.getAttribute("aria-label")).toBe("Account settings");
      if (isChromium) {
        expect(await tablistName()).toBe("Account settings");
      }
    });

    it("follows label as it changes", async () => {
      const { tabs } = await renderTabs();
      const tablist = tabs.shadowRoot?.querySelector('[role="tablist"]') as HTMLElement;

      tabs.setAttribute("label", "Billing");
      await nextFrame();
      expect(tablist.getAttribute("aria-label")).toBe("Billing");

      tabs.removeAttribute("label");
      await nextFrame();
      expect(tablist.hasAttribute("aria-label")).toBe(false);
    });

    it("leaves the host's aria-label and its native property alone", async () => {
      const { tabs } = await renderTabs();
      tabs.setAttribute("aria-label", "Old");
      tabs.ariaLabel = "New";
      await nextFrame();
      const tablist = tabs.shadowRoot?.querySelector('[role="tablist"]') as HTMLElement;

      // ARIAMixin reflection still works: violet-tabs defines no aria-label of its own.
      expect(tabs.getAttribute("aria-label")).toBe("New");
      expect(tablist.hasAttribute("aria-label")).toBe(false);
    });
  });

  // #1584: each panel is a tab stop, and a focused panel drew no focus indicator.
  describe("a focused panel", () => {
    afterEach(async () => {
      if (isChromium) {
        await emulateForcedColors(false);
      }
    });

    for (const forcedColors of isChromium ? [false, true] : [false]) {
      it(`shows the focus ring${forcedColors ? " under forced colours" : ""}`, async () => {
        if (isChromium) {
          await emulateForcedColors(forcedColors);
        }
        const { tabItems, panels } = await renderTabs();
        tabItems[0]?.focus();
        await userEvent.tab();

        const panel = panels[0] as VioletTabPanel;
        expect(document.activeElement).toBe(panel);
        expect(panel.matches(":focus-visible")).toBe(true);
        const style = getComputedStyle(panel);
        expect(style.outlineStyle).toBe("solid");
        expect(style.outlineWidth).toBe("2px");
        if (forcedColors) {
          expect(style.outlineColor).toBe(systemColor("Highlight"));
        }
      });
    }
  });

  // #6751: enabling or disabling a tab later and adding tabs/panels later without slot.
  describe("dynamic tab state and children (#6751)", () => {
    it("clears aria-disabled and disabled presentation when a disabled tab is enabled later", async () => {
      const { tabs, tabItems, panels } = await renderTabs({ disableThirdTab: true });
      const thirdTab = tabItems[2] as VioletTab;
      const label = thirdTab.shadowRoot?.querySelector(".label") as HTMLElement;
      const heard: unknown[] = [];
      tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

      expect(thirdTab.getAttribute("aria-disabled")).toBe("true");
      expect(getComputedStyle(label).opacity).toBe("0.55");

      thirdTab.disabled = false;
      await nextFrame();

      expect(thirdTab.hasAttribute("disabled")).toBe(false);
      expect(thirdTab.getAttribute("aria-disabled")).toBe("false");
      expect(getComputedStyle(label).opacity).toBe("1");

      thirdTab.click();
      await nextFrame();

      expect(tabs.activeid).toBe(thirdTab.id);
      expect(thirdTab.getAttribute("aria-selected")).toBe("true");
      expect(panels[2]?.hidden).toBe(false);
      expect(panels[0]?.hidden).toBe(true);
      expect(heard).toEqual([{ activeid: thirdTab.id }]);
    });

    it("activates the first enabled tab quietly and preserves keyboard navigation when the active tab is disabled", async () => {
      const { tabs, tabItems, panels } = await renderTabs();
      const firstTab = tabItems[0] as VioletTab;
      const secondTab = tabItems[1] as VioletTab;
      const thirdTab = tabItems[2] as VioletTab;
      const heard: unknown[] = [];
      tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

      firstTab.focus();
      firstTab.disabled = true;
      await nextFrame();

      expect(firstTab.getAttribute("aria-disabled")).toBe("true");
      expect(firstTab.getAttribute("aria-selected")).toBe("false");
      expect(firstTab.tabIndex).toBe(-1);
      expect(panels[0]?.hidden).toBe(true);

      expect(tabs.activeid).toBe(secondTab.id);
      expect(tabs.activetab).toBe(secondTab);
      expect(secondTab.getAttribute("aria-selected")).toBe("true");
      expect(secondTab.tabIndex).toBe(0);
      expect(panels[1]?.hidden).toBe(false);
      expect(document.activeElement).toBe(secondTab);
      expect(heard).toEqual([]);

      await userEvent.keyboard("{ArrowRight}");
      await nextFrame();

      expect(tabs.activeid).toBe(thirdTab.id);
      expect(document.activeElement).toBe(thirdTab);
      expect(panels[2]?.hidden).toBe(false);
      expect(panels[1]?.hidden).toBe(true);
      expect(heard).toEqual([{ activeid: thirdTab.id }]);

      // Disabling a non-first active tab falls back to the first enabled tab (secondTab, since firstTab is disabled).
      thirdTab.setAttribute("disabled", "");
      await nextFrame();

      expect(tabs.activeid).toBe(secondTab.id);
      expect(secondTab.getAttribute("aria-selected")).toBe("true");
      expect(panels[1]?.hidden).toBe(false);
      expect(panels[2]?.hidden).toBe(true);
      expect(heard).toHaveLength(1);

      // Re-enabling via removeAttribute clears aria-disabled too.
      thirdTab.removeAttribute("disabled");
      await nextFrame();
      expect(thirdTab.getAttribute("aria-disabled")).toBe("false");

      // Disabling an unfocused active tab updates selection without stealing focus from elsewhere.
      const outside = document.createElement("button");
      outside.textContent = "Outside";
      document.body.append(outside);
      outside.focus();
      secondTab.disabled = true;
      await nextFrame();

      expect(tabs.activeid).toBe(thirdTab.id);
      expect(panels[2]?.hidden).toBe(false);
      expect(panels[1]?.hidden).toBe(true);
      expect(document.activeElement).toBe(outside);
      expect(heard).toHaveLength(1);
    });

    it("moves focus to the fallback tab when the active tab is disabled while its panel holds focus", async () => {
      const { tabs, tabItems, panels } = await renderTabs();
      const firstTab = tabItems[0] as VioletTab;
      const secondTab = tabItems[1] as VioletTab;
      const heard: unknown[] = [];
      tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

      const panelButton = document.createElement("button");
      panelButton.textContent = "Inside active panel";
      panels[0]?.append(panelButton);
      panelButton.focus();
      expect(document.activeElement).toBe(panelButton);

      firstTab.disabled = true;
      await nextFrame();

      expect(tabs.activeid).toBe(secondTab.id);
      expect(panels[1]?.hidden).toBe(false);
      expect(panels[0]?.hidden).toBe(true);
      expect(document.activeElement).toBe(secondTab);
      expect(heard).toEqual([]);
    });

    it("slots and pairs tabs and panels added later without a slot attribute", async () => {
      const { tabs, tabItems, panels } = await renderTabs();
      const heard: unknown[] = [];
      tabs.addEventListener("change", (event) => heard.push((event as CustomEvent).detail));

      const appendedTab = document.createElement("violet-tab") as VioletTab;
      appendedTab.textContent = "Harvest";
      const appendedPanel = document.createElement("violet-tab-panel") as VioletTabPanel;
      appendedPanel.textContent = "Harvest panel";
      tabs.append(appendedTab, appendedPanel);
      await nextFrame();

      expect(appendedTab.slot).toBe("tab");
      expect(appendedTab.assignedSlot?.name).toBe("tab");
      expect(appendedPanel.slot).toBe("tabpanel");
      expect(appendedPanel.assignedSlot?.name).toBe("tabpanel");
      expect(appendedTab.getAttribute("role")).toBe("tab");
      expect(appendedPanel.getAttribute("role")).toBe("tabpanel");
      expect(appendedTab.getAttribute("aria-controls")).toBe(appendedPanel.id);
      expect(appendedPanel.getAttribute("aria-labelledby")).toBe(appendedTab.id);
      expect(appendedPanel.hidden).toBe(true);
      expect(heard).toEqual([]);

      appendedTab.click();
      await nextFrame();

      expect(tabs.activeid).toBe(appendedTab.id);
      expect(appendedTab.getAttribute("aria-selected")).toBe("true");
      expect(appendedPanel.hidden).toBe(false);
      expect(panels[0]?.hidden).toBe(true);
      expect(heard).toEqual([{ activeid: appendedTab.id }]);

      // Inserting a tab and panel in the middle pairs them by source order.
      const insertedTab = document.createElement("violet-tab") as VioletTab;
      insertedTab.textContent = "Soil";
      const insertedPanel = document.createElement("violet-tab-panel") as VioletTabPanel;
      insertedPanel.textContent = "Soil panel";
      tabs.insertBefore(insertedTab, tabItems[1] as VioletTab);
      tabs.insertBefore(insertedPanel, panels[1] as VioletTabPanel);
      await nextFrame();

      expect(insertedTab.slot).toBe("tab");
      expect(insertedPanel.slot).toBe("tabpanel");
      expect(insertedTab.getAttribute("aria-controls")).toBe(insertedPanel.id);
      expect(insertedPanel.getAttribute("aria-labelledby")).toBe(insertedTab.id);
      expect(tabItems[1]?.getAttribute("aria-controls")).toBe(panels[1]?.id);

      insertedTab.click();
      await nextFrame();

      expect(tabs.activeid).toBe(insertedTab.id);
      expect(insertedPanel.hidden).toBe(false);
      expect(appendedPanel.hidden).toBe(true);

      // Disabling a dynamically added active tab falls back to the first enabled tab quietly.
      insertedTab.disabled = true;
      await nextFrame();

      expect(tabs.activeid).toBe(tabItems[0]?.id);
      expect(insertedTab.getAttribute("aria-disabled")).toBe("true");
      expect(insertedPanel.hidden).toBe(true);
      expect(panels[0]?.hidden).toBe(false);
      expect(heard).toEqual([{ activeid: appendedTab.id }, { activeid: insertedTab.id }]);
    });

    it("preserves activeid assigned synchronously after appending a tab", async () => {
      const { tabs, panels } = await renderTabs();

      const immediateTab = document.createElement("violet-tab") as VioletTab;
      immediateTab.id = "late-explicit-tab";
      immediateTab.textContent = "Compost";
      const immediatePanel = document.createElement("violet-tab-panel") as VioletTabPanel;
      immediatePanel.textContent = "Compost panel";
      tabs.append(immediateTab, immediatePanel);
      tabs.activeid = "late-explicit-tab";
      await nextFrame();

      expect(tabs.activeid).toBe("late-explicit-tab");
      expect(immediateTab.slot).toBe("tab");
      expect(immediatePanel.slot).toBe("tabpanel");
      expect(immediateTab.getAttribute("aria-selected")).toBe("true");
      expect(immediatePanel.hidden).toBe(false);
      expect(panels[0]?.hidden).toBe(true);
    });

    it("keeps a panel added before any tab hidden until its matching tab arrives", async () => {
      document.body.innerHTML = "";
      const tabs = document.createElement("violet-tabs") as VioletTabs;
      document.body.append(tabs);
      await customElements.whenDefined("violet-tabs");
      await nextFrame();

      const panel = document.createElement("violet-tab-panel") as VioletTabPanel;
      panel.textContent = "Early panel";
      tabs.append(panel);
      await nextFrame();

      expect(panel.slot).toBe("tabpanel");
      expect(panel.hidden).toBe(true);

      const tab = document.createElement("violet-tab") as VioletTab;
      tab.textContent = "First tab";
      tabs.append(tab);
      await nextFrame();

      expect(tab.slot).toBe("tab");
      expect(tabs.activeid).toBe(tab.id);
      expect(tab.getAttribute("aria-controls")).toBe(panel.id);
      expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
      expect(panel.hidden).toBe(false);
    });
  });
});
