import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import "./violet-gantt.define";
import type { VioletGantt, VioletGanttItem, VioletGanttRow } from "./violet-gantt";

const settle = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    ),
  );
const rows: VioletGanttRow[] = [
  { id: "one", label: "First record", itemIds: ["item-one"] },
  { id: "two", label: "Second record", itemIds: ["item-two"] },
];
const items: VioletGanttItem[] = rows.map((row) => ({
  id: row.itemIds[0]!,
  rowId: row.id,
  label: row.label,
  time: { kind: "day-range", start: "2028-02-28", endExclusive: "2028-03-04" },
  presentation: "window",
  provenance: "derived",
}));
async function mount(overrides: Partial<VioletGantt> = {}): Promise<VioletGantt> {
  const element = document.createElement("violet-gantt") as VioletGantt;
  element.style.cssText = "display:block;width:760px;height:320px";
  element.rows = rows;
  element.items = items;
  element.viewport = {
    start: "2028-02-25",
    endExclusive: "2028-03-10",
    scale: "day",
  };
  Object.assign(element, overrides);
  document.body.append(element);
  await settle();
  return element;
}

describe("violet-gantt UX regression contract", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("retains a visible month label after scrolling within a narrow month-scale viewport", async () => {
    const element = await mount({
      viewport: {
        start: "2028-01-01",
        endExclusive: "2028-04-01",
        scale: "month",
      },
    });
    element.style.width = "280px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>(".viewport")!;
    viewport.scrollLeft = 15 * element.dayWidth;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    expect(element.axisContextLabel).toBe("2028");
    const labels = [...element.shadowRoot!.querySelectorAll<HTMLElement>(".day-label")];
    const january = labels.find((label) => label.textContent?.trim() === "Jan");
    expect(january).toBeTruthy();
    const nameHeader = element.shadowRoot!.querySelector<HTMLElement>(".name-header")!;
    expect(january!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      nameHeader.getBoundingClientRect().right,
    );
    const february = labels.find((label) => label.textContent?.trim() === "Feb");
    if (february) {
      expect(january!.getBoundingClientRect().right).toBeLessThanOrEqual(
        february.getBoundingClientRect().left,
      );
    }
  });

  function mountTallChart() {
    return mount({
      rows: Array.from({ length: 40 }, (_, index) => ({
        id: `row-${index}`,
        label: `Record ${index}`,
        itemIds: [],
      })),
      items: [],
    });
  }

  it("keeps one visible keyboard entry after scrolling an unfocused chart", async () => {
    const before = document.createElement("button");
    document.body.append(before);
    before.focus();
    const element = await mountTallChart();
    const root = element.shadowRoot!;
    const viewport = root.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollTop = 1024;
    await settle();
    expect(root.querySelectorAll('[part~="row"][tabindex="0"]')).toHaveLength(1);
    await userEvent.keyboard("{Tab}");
    await settle();
    const focused = root.activeElement as HTMLElement;
    expect(focused.matches('[part~="row"]')).toBe(true);
    const header = root.querySelector('[part~="header"]')!;
    expect(focused.getBoundingClientRect().bottom).toBeGreaterThan(
      header.getBoundingClientRect().bottom,
    );
    expect(focused.getBoundingClientRect().top).toBeLessThan(
      viewport.getBoundingClientRect().bottom,
    );
  });

  it("keeps focus on the same record when scrolling a focused chart", async () => {
    const element = await mountTallChart();
    const root = element.shadowRoot!;
    const viewport = root.querySelector<HTMLElement>('[part~="viewport"]')!;
    const focused = root.querySelectorAll<HTMLElement>('[part~="row"]')[2]!;
    focused.focus();
    await settle();
    const rowId = focused.dataset.rowId;
    viewport.scrollTop = viewport.scrollHeight;
    await settle();
    expect((root.activeElement as HTMLElement).dataset.rowId).toBe(rowId);
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
  });

  it("keeps a focused row control on its record when scrolling", async () => {
    const element = await mountTallChart();
    const root = element.shadowRoot!;
    const viewport = root.querySelector<HTMLElement>('[part~="viewport"]')!;
    const label = root.querySelectorAll<HTMLButtonElement>('[part~="row-label"]')[2]!;
    const rowId = label.dataset.rowId;
    label.focus();
    await settle();
    viewport.scrollTop = viewport.scrollHeight;
    await settle();
    expect(root.activeElement?.getAttribute("data-action")).toBe("inspect-row");
    expect(root.activeElement?.getAttribute("data-row-id")).toBe(rowId);
  });

  it("retains a keyboard entry and valid focus when a refresh removes the active row", async () => {
    const element = await mount();
    element.focusItem("item-one");
    await settle();
    element.rows = [rows[1]!];
    element.items = [items[1]!];
    await settle();
    const focusable = element.shadowRoot?.querySelectorAll('[part~="row"][tabindex="0"]');
    expect(focusable).toHaveLength(1);
    expect(element.shadowRoot?.activeElement?.getAttribute("data-row-id")).toBe("two");
    element.rows = [];
    element.items = [];
    await settle();
    element.rows = rows;
    element.items = items;
    await settle();
    expect(element.shadowRoot?.querySelectorAll('[part~="row"][tabindex="0"]')).toHaveLength(1);
  });

  it("reconciles filtered identities without stealing focus from an external control", async () => {
    const element = await mount();
    element.focusItem("item-one");
    await settle();
    const outside = document.createElement("button");
    outside.textContent = "Another view";
    document.body.append(outside);
    outside.focus();
    element.rows = [rows[1]!];
    element.items = [items[1]!];
    await settle();
    expect(document.activeElement).toBe(outside);
    expect(element.shadowRoot?.querySelectorAll('[part~="row"][tabindex="0"]')).toHaveLength(1);
  });

  it("offers row inspection separately from item activation through the keyboard", async () => {
    const element = await mount();
    const inspected: string[] = [];
    const activated: string[] = [];
    element.addEventListener("row-inspect", (event) =>
      inspected.push((event as CustomEvent<{ rowId: string }>).detail.rowId),
    );
    element.addEventListener("item-activate", (event) =>
      activated.push((event as CustomEvent<{ itemId: string }>).detail.itemId),
    );
    element.focusItem("item-one");
    await settle();
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(inspected).toEqual(["one"]);
    expect(activated).toEqual([]);
    await userEvent.keyboard("{Enter}");
    expect(activated).toEqual(["item-one"]);
  });

  it("retains native overflow button focus and cycles with Enter and Space without activation", async () => {
    const denseItemIds = ["a", "b", "c", "d", "e", "f", "g"];
    const denseItems = denseItemIds.map((id) => ({ ...items[0]!, id }));
    const element = await mount({
      rows: [{ id: "one", label: "Research", itemIds: denseItemIds }],
      items: denseItems,
    });
    const activated: string[] = [];
    element.addEventListener("item-activate", (event) =>
      activated.push((event as CustomEvent<{ itemId: string }>).detail.itemId),
    );
    element.focusItem("a");
    await settle();
    await userEvent.keyboard("{Tab}");
    await settle();
    expect(element.shadowRoot?.activeElement?.getAttribute("data-action")).toBe("cycle-overflow");
    expect(element.shadowRoot?.activeElement?.getAttribute("data-direction")).toBe("previous");
    await userEvent.keyboard("{Enter}");
    await settle();
    expect(element.activeItemId).toBe("g");
    expect(element.shadowRoot?.activeElement?.getAttribute("data-action")).toBe("cycle-overflow");
    await userEvent.keyboard(" ");
    await settle();
    expect(element.activeItemId).toBe("f");
    expect(activated).toEqual([]);
  });

  it("keeps ordinary narrow row names readable alongside overflow actions", async () => {
    const denseItemIds = ["a", "b", "c", "d", "e", "f", "g"];
    const element = await mount({
      rows: [{ id: "one", label: "Research", itemIds: denseItemIds }],
      items: denseItemIds.map((id) => ({ ...items[0]!, id })),
    });
    element.style.width = "380px";
    await settle();
    const label = element.shadowRoot!.querySelector<HTMLElement>(".row-label")!;
    expect(element.shadowRoot?.querySelector(".item-overflow")).not.toBeNull();
    expect(label.clientWidth).toBeGreaterThanOrEqual(label.scrollWidth);
  });

  it.each(["today", "programmatic"])(
    "reveals the requested date after a controlled %s viewport change",
    async (reason) => {
      const target = "2031-06-01";
      const element = await mount({
        rows: [{ id: "one", label: "Future record", itemIds: ["target"] }],
        items: [
          {
            ...items[0]!,
            id: "target",
            time: { kind: "day-point", at: target },
            presentation: "milestone",
          },
        ],
        viewport: {
          start: "2028-01-01",
          endExclusive: "2030-01-01",
          scale: "month",
        },
        today: target,
      });
      element.style.width = "380px";
      await settle();
      const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
      viewport.scrollLeft = 2500;
      await settle();
      element.addEventListener("viewport-change", (event) => {
        element.viewport = (
          event as CustomEvent<{ viewport: VioletGantt["viewport"] }>
        ).detail.viewport;
      });
      expect(reason === "today" ? element.showToday() : element.scrollToDate(target)).toBe(true);
      await settle();
      const mark = element.shadowRoot!.querySelector<HTMLElement>('[data-item-id="target"]');
      expect(mark).not.toBeNull();
      const name = element.shadowRoot!.querySelector<HTMLElement>('[part~="name-header"]')!;
      expect(mark!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        name.getBoundingClientRect().right - 1,
      );
      expect(mark!.getBoundingClientRect().left).toBeLessThan(
        viewport.getBoundingClientRect().right,
      );
    },
  );

  it("distinguishes projected provenance without selection-like duration outlines", async () => {
    const provenance = ["planned", "derived", "advisory", "actual"] as const;
    const element = await mount({
      rows: provenance.map((value) => ({
        id: value,
        label: value,
        itemIds: [value],
      })),
      items: provenance.map((value) => ({
        ...items[0]!,
        id: value,
        rowId: value,
        provenance: value,
      })),
    });
    const marks = provenance.map(
      (value) => element.shadowRoot!.querySelector<HTMLElement>(`[data-item-id="${value}"]`)!,
    );
    for (const mark of marks) {
      expect(getComputedStyle(mark).borderTopStyle).toBe("dashed");
      expect(getComputedStyle(mark).borderBottomStyle).not.toBe("dashed");
      if (mark.dataset.active !== "true") {
        expect(getComputedStyle(mark).outlineStyle).toBe("none");
      }
      expect(mark.getAttribute("aria-label")).toContain(mark.dataset.provenance);
    }
    const glyphs = marks.slice(0, 3).map((mark) => getComputedStyle(mark, "::before").content);
    expect(new Set(glyphs).size).toBe(3);
    expect(getComputedStyle(marks[3]!).borderBottomWidth).toBe("3px");
  });

  it("distinguishes work from windows on the true interval shape without relying on color", async () => {
    const variants = ["work", "window"] as const;
    const intervalItems = variants.flatMap((presentation) => [
      {
        ...items[0]!,
        id: presentation,
        rowId: presentation,
        presentation,
        time: {
          kind: "day-range" as const,
          start: "2028-02-01",
          endExclusive: "2028-02-20",
        },
      },
      {
        ...items[0]!,
        id: `${presentation}-short`,
        rowId: `${presentation}-short`,
        presentation,
        time: {
          kind: "day-range" as const,
          start: "2028-02-01",
          endExclusive: "2028-02-02",
        },
      },
    ]);
    const element = await mount({
      density: "compact",
      rows: intervalItems.map(({ id }) => ({ id, label: id, itemIds: [id] })),
      items: intervalItems,
      viewport: {
        start: "2028-02-01",
        endExclusive: "2028-03-01",
        scale: "month",
      },
    });
    for (const presentation of variants) {
      const normal = element.shadowRoot!.querySelector<HTMLElement>(
        `[data-item-id="${presentation}"]`,
      )!;
      const short = element.shadowRoot!.querySelector<HTMLElement>(
        `[data-item-id="${presentation}-short"]`,
      )!;
      const geometry = short.querySelector<HTMLElement>(".item-geometry")!;
      expect(getComputedStyle(normal).borderTopStyle).toBe(
        presentation === "window" ? "dashed" : "solid",
      );
      expect(getComputedStyle(geometry).borderTopStyle).toBe(
        presentation === "window" ? "dashed" : "solid",
      );
      expect(getComputedStyle(short).borderTopWidth).toBe("0px");
      expect(geometry.getBoundingClientRect().width).toBe(element.dayWidth);
    }
  });

  it("keeps derived and advisory labels inside visible item bounds", async () => {
    const element = await mount({
      rows: [{ id: "one", label: "Record", itemIds: ["a", "b"] }],
      items: [
        {
          ...items[0]!,
          id: "a",
          label: "Derived interval",
          provenance: "derived",
        },
        {
          ...items[0]!,
          id: "b",
          label: "Advisory interval",
          provenance: "advisory",
        },
      ],
    });
    const mounted = [...element.shadowRoot!.querySelectorAll<HTMLElement>('[part~="item"]')];
    expect(mounted).toHaveLength(2);
    for (const node of mounted) {
      const bounds = node.getBoundingClientRect();
      const label = node.querySelector(".item-label")!.getBoundingClientRect();
      expect(label.top).toBeGreaterThanOrEqual(bounds.top - 1);
      expect(label.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
      expect(bounds.height).toBeGreaterThanOrEqual(24);
    }
  });

  it("uses a narrower name column and reveals items within the actual chart viewport", async () => {
    const far: VioletGanttItem = {
      ...items[0]!,
      id: "far",
      time: { kind: "day-point", at: "2028-07-01" },
      presentation: "milestone",
    };
    const element = await mount({
      rows: [{ id: "one", label: "A long record name", itemIds: ["far"] }],
      items: [far],
      viewport: {
        start: "2028-01-01",
        endExclusive: "2029-01-01",
        scale: "week",
      },
    });
    element.style.width = "380px";
    await settle();
    const name = element.shadowRoot!.querySelector<HTMLElement>('[part~="name-header"]')!;
    expect(name.getBoundingClientRect().width).toBeLessThanOrEqual(190);
    element.focusItem("far");
    await settle();
    const mark = element.shadowRoot!.querySelector<HTMLElement>('[data-item-id="far"]')!;
    expect(mark).toBeTruthy();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    expect(mark.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      name.getBoundingClientRect().right - 1,
    );
    expect(mark.getBoundingClientRect().left).toBeLessThan(viewport.getBoundingClientRect().right);
  });

  it("keeps the leading date in view when the scale changes while scrolled right (#4016)", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    const leading = element.renderedDays.find(
      (day) => Number.parseFloat(day.style.split("--_day-left:")[1]!) >= viewport.scrollLeft,
    )!.date;
    const dayMs = 86_400_000;
    const leadingDay = Date.parse(leading) / dayMs;

    element.viewport = { ...element.viewport, scale: "month" };
    await settle();
    expect(element.shadowRoot!.querySelectorAll('[part~="day"]').length).toBeGreaterThan(0);
    expect(viewport.scrollLeft).toBe(element.scrollLeft);
    const shownDay =
      Date.parse(element.viewport.start) / dayMs +
      Math.floor(viewport.scrollLeft / element.dayWidth);
    expect(Math.abs(shownDay - leadingDay)).toBeLessThanOrEqual(1);

    element.viewport = { ...element.viewport, scale: "day" };
    await settle();
    expect(element.shadowRoot!.querySelectorAll('[part~="day"]').length).toBeGreaterThan(0);
    const shownAgain =
      Date.parse(element.viewport.start) / dayMs +
      Math.floor(viewport.scrollLeft / element.dayWidth);
    expect(Math.abs(shownAgain - leadingDay)).toBeLessThanOrEqual(1);
  });

  it("keeps a window rendered when a same-scale viewport shrinks while scrolled right (#4017)", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "day" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = viewport.scrollWidth;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    expect(element.scrollLeft).toBeGreaterThan(0);

    element.viewport = { start: "2027-12-01", endExclusive: "2028-01-01", scale: "day" };
    await settle();
    expect(element.shadowRoot!.querySelectorAll('[part~="day"]').length).toBeGreaterThan(0);
    expect(viewport.scrollLeft).toBe(element.scrollLeft);
    // The user can still scroll to the last day of the narrower chart.
    viewport.scrollLeft = viewport.scrollWidth;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    expect(element.renderedDays.at(-1)?.date).toBe("2027-12-31");
  });

  it("keeps the scroll offset when a same-scale pan is applied while scrolled", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "day" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = 3000;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    const before = viewport.scrollLeft;
    let panned: VioletGantt["viewport"] | undefined;
    element.addEventListener("viewport-change", (event) => {
      panned = (event as CustomEvent<{ viewport: VioletGantt["viewport"] }>).detail.viewport;
    });
    expect(element.panBy(7)).toBe(true);
    element.viewport = panned!;
    await settle();
    expect(viewport.scrollLeft).toBe(before);
    expect(element.scrollLeft).toBe(before);
    expect(element.shadowRoot!.querySelectorAll('[part~="day"]').length).toBeGreaterThan(0);
  });

  it("lets a scroll or date reveal after a viewport change win over the re-anchor", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();

    element.viewport = { ...element.viewport, scale: "day" };
    viewport.scrollLeft = 200;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    expect(viewport.scrollLeft).toBe(200);
    expect(element.scrollLeft).toBe(200);

    element.viewport = { ...element.viewport, scale: "week" };
    expect(element.scrollToDate("2026-01-15")).toBe(true);
    const revealed = viewport.scrollLeft;
    await settle();
    expect(viewport.scrollLeft).toBe(revealed);
    expect(element.renderedDays.some((day) => day.date === "2026-01-15")).toBe(true);
  });

  it("lets an item reveal or an out-of-range date reveal win over the re-anchor", async () => {
    const early: VioletGanttItem = {
      ...items[0]!,
      id: "early",
      time: { kind: "day-point", at: "2026-02-10" },
      presentation: "milestone",
    };
    const element = await mount({
      rows: [{ id: "one", label: "First record", itemIds: ["early"] }],
      items: [early],
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    element.addEventListener("viewport-change", (event) => {
      element.viewport = (
        event as CustomEvent<{ viewport: VioletGantt["viewport"] }>
      ).detail.viewport;
    });
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();

    element.viewport = { ...element.viewport, scale: "day" };
    expect(element.focusItem("early")).toBe(true);
    const focused = viewport.scrollLeft;
    await settle();
    expect(viewport.scrollLeft).toBe(focused);
    expect(element.shadowRoot!.querySelector('[data-item-id="early"]')).toBeTruthy();

    element.viewport = { ...element.viewport, scale: "week" };
    expect(element.scrollToDate("2029-06-01")).toBe(true);
    expect(element.viewport.start > "2028-01-01").toBe(true);
    const revealed = viewport.scrollLeft;
    await settle();
    expect(viewport.scrollLeft).toBe(revealed);
    expect(element.renderedDays.some((day) => day.date === "2029-06-01")).toBe(true);
  });

  it("keeps the re-anchor when an item reveal finds the item already in the new window", async () => {
    const inside: VioletGanttItem = {
      ...items[0]!,
      id: "inside",
      time: { kind: "day-point", at: "2026-05-11" },
      presentation: "milestone",
    };
    const element = await mount({
      rows: [{ id: "one", label: "First record", itemIds: ["inside"] }],
      items: [inside],
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = 2000;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();

    // 2000 px at week scale is day 125 (2026-05-06), 5000 px at day scale.
    element.viewport = { ...element.viewport, scale: "day" };
    expect(element.focusItem("inside")).toBe(true);
    await settle();
    expect(viewport.scrollLeft).toBe(5000);
    expect(element.scrollLeft).toBe(5000);
    expect(element.shadowRoot!.querySelector('[data-item-id="inside"]')).toBeTruthy();
  });

  it("reveals an item past the old chart's end right after a zoom in", async () => {
    const late: VioletGanttItem = {
      ...items[0]!,
      id: "late",
      time: { kind: "day-point", at: "2027-06-01" },
      presentation: "milestone",
    };
    const element = await mount({
      rows: [{ id: "one", label: "First record", itemIds: ["late"] }],
      items: [late],
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "month" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;

    element.viewport = { ...element.viewport, scale: "day" };
    expect(element.focusItem("late")).toBe(true);
    await settle();
    expect(viewport.scrollLeft).toBe(element.scrollLeft);
    expect(viewport.scrollLeft).toBeGreaterThan(500 * 40 - 1440);
    expect(element.shadowRoot!.querySelector('[data-item-id="late"]')).toBeTruthy();
  });

  it("keeps a revealed window inside a chart that shrank in the same task", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "day" },
    });
    element.style.width = "1440px";
    element.addEventListener("viewport-change", (event) => {
      element.viewport = (
        event as CustomEvent<{ viewport: VioletGantt["viewport"] }>
      ).detail.viewport;
    });
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;

    element.viewport = { ...element.viewport, scale: "month" };
    expect(element.scrollToDate("2027-12-25")).toBe(true);
    const name = element.shadowRoot!.querySelector<HTMLElement>(".name-header")!;
    const chartViewport = element.viewportWidth - name.getBoundingClientRect().width;
    expect(element.scrollLeft).toBeLessThanOrEqual(element.chartWidth - chartViewport);
    await settle();
    expect(viewport.scrollLeft).toBe(element.scrollLeft);
    expect(element.renderedDays.some((day) => day.date === "2027-12-25")).toBe(true);
  });

  it("syncs the window at once when an in-range date reveal moves the chart", async () => {
    const element = await mount({
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    expect(element.scrollToDate("2026-09-01")).toBe(true);
    expect(element.scrollLeft).toBe(viewport.scrollLeft);
    expect(element.scrollLeft).toBeGreaterThan(0);
  });

  it("keeps a re-anchor across a vertical scroll before it applies", async () => {
    const tall = Array.from({ length: 40 }, (_, index) => ({
      id: `row-${index}`,
      label: `Record ${index}`,
      itemIds: [] as string[],
    }));
    const element = await mount({
      rows: tall,
      items: [],
      viewport: { start: "2026-01-01", endExclusive: "2028-01-01", scale: "week" },
    });
    element.style.width = "1440px";
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    viewport.scrollLeft = 2000;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();

    element.viewport = { ...element.viewport, scale: "day" };
    viewport.scrollTop = 120;
    viewport.dispatchEvent(new Event("scroll"));
    await settle();
    expect(viewport.scrollTop).toBe(120);
    expect(viewport.scrollLeft).toBe(5000);
    expect(element.scrollLeft).toBe(5000);
  });

  it("keeps chronological scrolling coherent under inherited RTL and preserves RTL names", async () => {
    const element = await mount({
      viewport: {
        start: "2028-01-01",
        endExclusive: "2029-01-01",
        scale: "week",
      },
    });
    element.setAttribute("dir", "rtl");
    await settle();
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    const rowHeader = element.shadowRoot!.querySelector<HTMLElement>('[part~="row-header"]')!;
    expect(getComputedStyle(viewport).direction).toBe("ltr");
    expect(getComputedStyle(rowHeader).direction).toBe("rtl");
    const before = element.renderedDays[0]?.date;
    viewport.scrollLeft = 1200;
    await settle();
    expect(viewport.scrollLeft).toBeGreaterThan(0);
    expect(element.renderedDays[0]?.date).not.toBe(before);
    const viewportLeft = viewport.getBoundingClientRect().left;
    const name = element.shadowRoot!.querySelector<HTMLElement>('[part~="name-header"]')!;
    expect(Math.abs(name.getBoundingClientRect().left - viewportLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(rowHeader.getBoundingClientRect().left - viewportLeft)).toBeLessThanOrEqual(1);
  });

  it.each([320, 360])(
    "reveals the whole requested day inside a %ipx narrow chart on scrollToDate (#6728)",
    async (width) => {
      const target = "2028-02-15";
      const element = await mount({
        viewport: {
          start: "2028-01-01",
          endExclusive: "2028-04-01",
          scale: "day",
        },
      });
      element.style.width = `${width}px`;
      await settle();

      expect(element.scrollToDate(target)).toBe(true);
      await settle();

      const index = element.renderedDays.findIndex((day) => day.date === target);
      expect(index).toBeGreaterThanOrEqual(0);
      const dayElement = element.shadowRoot!.querySelectorAll<HTMLElement>('[part~="day"]')[index];
      expect(dayElement).toBeTruthy();

      const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
      const nameHeader = element.shadowRoot!.querySelector<HTMLElement>('[part~="name-header"]')!;
      const dayRect = dayElement!.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      const visibleRight = viewportRect.left + viewport.clientWidth;

      expect(dayRect.left).toBeGreaterThanOrEqual(nameHeader.getBoundingClientRect().right - 1);
      expect(dayRect.right).toBeLessThanOrEqual(visibleRight + 1);
    },
  );

  it.each(["scrollToDate", "focusItem", "panBy", "fitItems"] as const)(
    "clears an unapplied out-of-range scrollToDate once %s succeeds (#6728)",
    async (action) => {
      const item: VioletGanttItem = {
        ...items[0]!,
        id: "in-range-item",
        rowId: "one",
        time:
          action === "fitItems"
            ? { kind: "day-range", start: "2028-01-10", endExclusive: "2028-05-10" }
            : { kind: "day-point", at: "2028-02-15" },
        presentation: action === "fitItems" ? "work" : "milestone",
      };
      const element = await mount({
        rows: [{ id: "one", label: "First record", itemIds: [item.id] }],
        items: [item],
        viewport: {
          start: "2028-01-01",
          endExclusive: "2028-04-01",
          scale: "day",
        },
      });
      const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;

      // First request is outside the range and the app ignores it.
      const ignoredDate =
        action === "panBy" ? "2028-04-05" : action === "fitItems" ? "2028-05-01" : "2029-06-01";
      expect(element.scrollToDate(ignoredDate)).toBe(true);
      await settle();

      let requestedViewport: VioletGantt["viewport"] | undefined;
      element.addEventListener("viewport-change", (event) => {
        requestedViewport = (event as CustomEvent<{ viewport: VioletGantt["viewport"] }>).detail
          .viewport;
      });

      // Second request succeeds and must supersede the earlier ignored reveal.
      if (action === "scrollToDate") {
        expect(element.scrollToDate("2028-02-15")).toBe(true);
      } else if (action === "focusItem") {
        expect(element.focusItem(item.id)).toBe(true);
      } else if (action === "panBy") {
        expect(element.panBy(7)).toBe(true);
      } else {
        expect(element.fitItems()).toBe(true);
      }
      await settle();
      const expectedScrollLeft = viewport.scrollLeft;
      if (action === "scrollToDate" || action === "focusItem") {
        expect(expectedScrollLeft).toBeGreaterThan(0);
      }

      // Later, the app updates the range so it includes the earlier ignored date.
      element.viewport = requestedViewport ?? {
        start: "2028-01-01",
        endExclusive: "2030-01-01",
        scale: "day",
      };
      await settle();

      expect(viewport.scrollLeft).toBe(expectedScrollLeft);
      expect(element.renderedDays.some((day) => day.date === ignoredDate)).toBe(false);
    },
  );

  it("still reveals a pending out-of-range scrollToDate when the app applies the range later (#6728)", async () => {
    const target = "2029-06-01";
    const element = await mount({
      viewport: {
        start: "2028-01-01",
        endExclusive: "2028-04-01",
        scale: "day",
      },
    });
    let requested: VioletGantt["viewport"] | undefined;
    element.addEventListener("viewport-change", (event) => {
      requested = (event as CustomEvent<{ viewport: VioletGantt["viewport"] }>).detail.viewport;
    });

    expect(element.scrollToDate(target)).toBe(true);
    expect(requested).toBeTruthy();
    await settle();

    element.viewport = requested!;
    await settle();

    const index = element.renderedDays.findIndex((day) => day.date === target);
    expect(index).toBeGreaterThanOrEqual(0);
    const dayElement = element.shadowRoot!.querySelectorAll<HTMLElement>('[part~="day"]')[index]!;
    const viewport = element.shadowRoot!.querySelector<HTMLElement>('[part~="viewport"]')!;
    const nameHeader = element.shadowRoot!.querySelector<HTMLElement>('[part~="name-header"]')!;
    const dayRect = dayElement.getBoundingClientRect();
    const visibleRight = viewport.getBoundingClientRect().left + viewport.clientWidth;

    expect(dayRect.left).toBeGreaterThanOrEqual(nameHeader.getBoundingClientRect().right - 1);
    expect(dayRect.right).toBeLessThanOrEqual(visibleRight + 1);
  });
});
