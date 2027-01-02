import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import {
  assertHostDescribedByLifecycle,
  assertLateSupportingTextDescribedBy,
} from "../../test/described-by";
import type { VioletCalendar } from "../calendar/violet-calendar";
import "./violet-date-range-picker.define";
import type { VioletDateRangePicker } from "./violet-date-range-picker";

function nextFrame(): Promise<void> {
  // FAST flushes template updates in its own animation-frame batch; wait two frames so the DOM has settled.
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

async function renderDateRangePicker(
  configure: (picker: VioletDateRangePicker) => void = () => undefined,
): Promise<VioletDateRangePicker> {
  document.body.innerHTML = "";
  const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
  picker.label = "Harvest window";
  picker.supportingText = "Choose the planned harvest period for this crop plan.";
  picker.start = "2026-03-20";
  picker.end = "2026-03-27";
  picker.min = "2026-03-01";
  picker.max = "2026-04-30";
  configure(picker);
  document.body.append(picker);
  await customElements.whenDefined("violet-date-range-picker");
  await nextFrame();
  return picker;
}

function getTrigger(picker: VioletDateRangePicker): HTMLButtonElement {
  const trigger = picker.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
  if (!trigger) {
    throw new Error("Expected the trigger to render.");
  }
  return trigger;
}

function getPanel(picker: VioletDateRangePicker): HTMLElement {
  const panel = picker.shadowRoot?.querySelector<HTMLElement>(".panel");
  if (!panel) {
    throw new Error("Expected the panel to render.");
  }
  return panel;
}

function getCalendar(picker: VioletDateRangePicker): VioletCalendar {
  const calendar = picker.shadowRoot?.querySelector<VioletCalendar>("violet-calendar");
  if (!calendar) {
    throw new Error("Expected the calendar to render.");
  }
  return calendar;
}

function calendarDay(picker: VioletDateRangePicker, iso: string): HTMLButtonElement {
  const button = getCalendar(picker).shadowRoot?.querySelector<HTMLButtonElement>(
    `button[data-date="${iso}"]`,
  );
  if (!button) {
    throw new Error(`Expected calendar day ${iso} to render.`);
  }
  return button;
}

function segmentTexts(picker: VioletDateRangePicker): string[] {
  return Array.from(picker.shadowRoot?.querySelectorAll(".segment") ?? []).map(
    (element) => element.textContent?.trim() ?? "",
  );
}

function triggerKeydown(picker: VioletDateRangePicker, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  getTrigger(picker).dispatchEvent(event);
  return event;
}

function calendarChange(detail: { start?: string; end?: string }): CustomEvent {
  return new CustomEvent("change", { detail, bubbles: true });
}

function eventDetails(mock: ReturnType<typeof vi.fn>): unknown[] {
  return mock.mock.calls.map(([event]) => (event as CustomEvent).detail);
}

describe("violet-date-range-picker", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("reflects start and end values from the calendar selection detail", async () => {
    const picker = await renderDateRangePicker();

    picker.handleCalendarChange(
      new CustomEvent("change", {
        detail: { start: "2026-03-22", end: "2026-03-29" },
        bubbles: true,
      }),
    );
    await nextFrame();

    expect(picker.start).toBe("2026-03-22");
    expect(picker.end).toBe("2026-03-29");
  });

  it("closes once a complete range is selected", async () => {
    const picker = await renderDateRangePicker();
    picker.show();

    picker.handleCalendarChange(
      new CustomEvent("change", {
        detail: { start: "2026-03-22", end: "2026-03-29" },
        bubbles: true,
      }),
    );
    await nextFrame();

    expect(picker.open).toBe(false);
  });

  it("fails custom validity when required and incomplete", async () => {
    const picker = await renderDateRangePicker();
    picker.required = true;
    picker.start = "2026-03-22";
    picker.end = "";

    expect(picker.checkValidity()).toBe(false);
  });

  describe("rendering and ARIA", () => {
    it("shows localised start and end dates in the trigger", async () => {
      const picker = await renderDateRangePicker();

      expect(segmentTexts(picker)).toEqual(["Mar 20, 2026", "Mar 27, 2026"]);
      expect(picker.shadowRoot?.querySelectorAll(".segment.placeholder")).toHaveLength(0);
    });

    it("shows placeholders for an empty range", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.start = "";
        element.end = "";
      });

      expect(segmentTexts(picker)).toEqual(["Start date", "End date"]);
      expect(picker.shadowRoot?.querySelectorAll(".segment.placeholder")).toHaveLength(2);
    });

    it("shows only the placeholder for the missing end of a partial range", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.end = "";
      });

      expect(segmentTexts(picker)).toEqual(["Mar 20, 2026", "End date"]);
      const placeholders = Array.from(
        picker.shadowRoot?.querySelectorAll(".segment.placeholder") ?? [],
      );
      expect(placeholders.map((element) => element.textContent?.trim())).toEqual(["End date"]);
    });

    it("formats the trigger with the configured locale", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.locale = "de-DE";
      });

      expect(segmentTexts(picker)).toEqual(["20.03.2026", "27.03.2026"]);
    });

    it("exposes the range through the value getter with null for missing ends", async () => {
      const picker = await renderDateRangePicker();
      expect(picker.value).toEqual({ start: "2026-03-20", end: "2026-03-27" });

      picker.start = "";
      picker.end = "";
      expect(picker.value).toEqual({ start: null, end: null });
    });

    it("wires the trigger to the label, panel and descriptions", async () => {
      const picker = await renderDateRangePicker();
      const trigger = getTrigger(picker);

      expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(trigger.getAttribute("aria-controls")).toBe(picker.panelId);
      // The label, then the trigger's own dates: its visible text is part of its name.
      expect(trigger.getAttribute("aria-labelledby")).toBe(`${picker.labelId} ${picker.triggerId}`);
      expect(Array.from(trigger.ariaDescribedByElements ?? [], (el) => el.id)).toEqual([
        picker.supportingId,
      ]);
      expect(trigger.getAttribute("aria-invalid")).toBe("false");
      expect(picker.shadowRoot?.getElementById(picker.labelId)?.textContent?.trim()).toBe(
        "Harvest window",
      );
      expect(getPanel(picker).id).toBe(picker.panelId);
      expect(getPanel(picker).hidden).toBe(true);
    });

    it("labels the trigger by itself when there is no label", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.label = "";
      });

      expect(getTrigger(picker).getAttribute("aria-labelledby")).toBe(picker.triggerId);
      expect(getTrigger(picker).id).toBe(picker.triggerId);
    });

    it("renders the calendar in range mode with the range, min, max and locale", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.locale = "en-GB";
      });
      const calendar = getCalendar(picker);

      expect(calendar.getAttribute("selection-mode")).toBe("range");
      expect(calendar.start).toBe("2026-03-20");
      expect(calendar.end).toBe("2026-03-27");
      expect(calendar.min).toBe("2026-03-01");
      expect(calendar.max).toBe("2026-04-30");
      expect(calendar.locale).toBe("en-GB");
    });

    it("reflects the invalid state and error text", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.invalid = true;
        element.errorText = "Pick dates in season.";
      });

      expect(getTrigger(picker).getAttribute("aria-invalid")).toBe("true");
      expect(Array.from(getTrigger(picker).ariaDescribedByElements ?? [], (el) => el.id)).toEqual([
        picker.errorId,
      ]);
      expect(picker.shadowRoot?.getElementById(picker.supportingId)).toBeNull();
      expect(picker.shadowRoot?.getElementById(picker.errorId)?.getAttribute("role")).toBe("alert");
      expect(picker.shadowRoot?.getElementById(picker.errorId)?.textContent?.trim()).toBe(
        "Pick dates in season.",
      );
    });

    it("describes its trigger by the host's aria-describedby targets and its own caption", async () => {
      const picker = await renderDateRangePicker();
      await assertHostDescribedByLifecycle({
        host: picker,
        getControls: (el) => [getTrigger(el)],
        supportingText: "Choose the planned harvest period.",
        errorText: "Pick dates in season.",
        axMatcher: (node) =>
          node.role?.value === "button" && Boolean(node.name?.value?.startsWith("Harvest window")),
      });
    });

    it("links supporting text added after connection to its trigger", async () => {
      await assertLateSupportingTextDescribedBy(
        () => {
          const picker = document.createElement(
            "violet-date-range-picker",
          ) as VioletDateRangePicker;
          picker.label = "Harvest window";
          return picker;
        },
        {
          getControls: (el) => [getTrigger(el)],
          supportingText: "Choose the planned harvest period.",
          axMatcher: (node) =>
            node.role?.value === "button" &&
            Boolean(node.name?.value?.startsWith("Harvest window")),
        },
      );
    });
  });

  describe("popup", () => {
    it("does not emit open-change or take focus when it connects, open or closed", async () => {
      document.body.innerHTML = "";
      const events: boolean[] = [];
      document.body.addEventListener("open-change", (event) =>
        events.push((event as CustomEvent<{ open: boolean }>).detail.open),
      );
      for (const open of [false, true]) {
        const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
        picker.label = "Planting window";
        picker.open = open;
        document.body.append(picker);
        await customElements.whenDefined("violet-date-range-picker");
        await nextFrame();
        await nextFrame();
        expect(getPanel(picker).hidden).toBe(!open);
        expect(picker.matches(":focus-within")).toBe(false);
        picker.remove();
      }
      expect(events).toEqual([]);
    });

    it("stays closed without emitting open-change when connected or reconnected while disabled with open set", async () => {
      document.body.innerHTML = "";
      const events: boolean[] = [];
      const onOpenChange = (event: Event) =>
        events.push((event as CustomEvent<{ open: boolean }>).detail.open);
      document.body.addEventListener("open-change", onOpenChange);

      try {
        const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
        picker.label = "Planting window";
        picker.disabled = true;
        picker.open = true;
        document.body.append(picker);
        await customElements.whenDefined("violet-date-range-picker");
        await nextFrame();
        expect(picker.open).toBe(false);
        expect(getPanel(picker).hidden).toBe(true);
        expect(getCalendar(picker).disabled).toBe(true);

        picker.disabled = false;
        picker.open = true;
        await nextFrame();
        events.length = 0;
        picker.remove();
        picker.disabled = true;
        document.body.append(picker);
        await nextFrame();
        expect(picker.open).toBe(false);
        expect(getPanel(picker).hidden).toBe(true);
        expect(getCalendar(picker).disabled).toBe(true);
        expect(events).toEqual([]);
      } finally {
        document.body.removeEventListener("open-change", onOpenChange);
      }
    });

    it("opens and closes, updating aria-expanded, the panel and emitting open-change", async () => {
      const picker = await renderDateRangePicker();
      const handler = vi.fn();
      picker.addEventListener("open-change", handler);

      picker.show();
      await nextFrame();
      expect(picker.open).toBe(true);
      expect(getPanel(picker).hidden).toBe(false);
      expect(getTrigger(picker).getAttribute("aria-expanded")).toBe("true");
      expect(picker.shadowRoot?.querySelector(".control-shell")?.classList.contains("open")).toBe(
        true,
      );

      picker.hide();
      await nextFrame();
      expect(picker.open).toBe(false);
      expect(getPanel(picker).hidden).toBe(true);
      expect(getTrigger(picker).getAttribute("aria-expanded")).toBe("false");

      expect(eventDetails(handler)).toEqual([{ open: true }, { open: false }]);
    });

    it("closes with Escape from calendar focus and returns focus to the trigger", async () => {
      const picker = await renderDateRangePicker();
      const outer = vi.fn();
      document.body.addEventListener("keydown", outer);
      const before = picker.value;

      picker.show();
      await vi.waitFor(() => {
        expect(
          getCalendar(picker).shadowRoot?.activeElement?.getAttribute("data-date"),
        ).toBeTruthy();
      });

      await userEvent.keyboard("{Escape}");
      await nextFrame();

      expect(picker.open).toBe(false);
      expect(picker.value).toEqual(before);
      expect(picker.shadowRoot?.activeElement).toBe(getTrigger(picker));
      // A handled Escape must not reach an enclosing dialog.
      expect(outer.mock.calls.some(([e]) => (e as KeyboardEvent).key === "Escape")).toBe(false);
      document.body.removeEventListener("keydown", outer);
    });

    it("lets Escape propagate when the popup is closed", async () => {
      const picker = await renderDateRangePicker();
      const outer = vi.fn();
      document.body.addEventListener("keydown", outer);

      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      getPanel(picker).dispatchEvent(event);

      expect(event.defaultPrevented).toBe(false);
      expect(outer).toHaveBeenCalledTimes(1);
      document.body.removeEventListener("keydown", outer);
    });

    it("toggles from a trigger click", async () => {
      const picker = await renderDateRangePicker();

      getTrigger(picker).click();
      await nextFrame();
      expect(picker.open).toBe(true);

      getTrigger(picker).click();
      await nextFrame();
      expect(picker.open).toBe(false);
    });

    it("moves focus to the tabbable calendar day when opened", async () => {
      const picker = await renderDateRangePicker();

      picker.show();

      await vi.waitFor(() => {
        expect(getCalendar(picker).shadowRoot?.activeElement?.getAttribute("data-date")).toBe(
          "2026-03-27",
        );
      });
    });

    it("opens from the trigger with ArrowDown, Enter and Space and prevents default", async () => {
      for (const key of ["ArrowDown", "Enter", " "]) {
        const picker = await renderDateRangePicker();

        const event = triggerKeydown(picker, key);

        expect(event.defaultPrevented, key).toBe(true);
        expect(picker.open, key).toBe(true);
      }
    });

    it("closes with Escape and ignores Escape while closed", async () => {
      const picker = await renderDateRangePicker();
      const handler = vi.fn();
      picker.addEventListener("open-change", handler);

      triggerKeydown(picker, "Escape");
      await nextFrame();
      expect(handler).not.toHaveBeenCalled();

      picker.show();
      await nextFrame();
      triggerKeydown(picker, "Escape");
      await nextFrame();

      expect(picker.open).toBe(false);
      expect(eventDetails(handler)).toEqual([{ open: true }, { open: false, reason: "keyboard" }]);
    });

    it("does not open when disabled", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.disabled = true;
      });

      picker.show();
      picker.toggleOpen();
      triggerKeydown(picker, "ArrowDown");
      await nextFrame();

      expect(picker.open).toBe(false);
      expect(getTrigger(picker).disabled).toBe(true);
    });

    it("ignores direct open property and attribute writes while disabled", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.disabled = true;
      });
      const openChanges = vi.fn();
      picker.addEventListener("open-change", openChanges);

      picker.open = true;
      picker.setAttribute("open", "");
      await nextFrame();

      expect(picker.open).toBe(false);
      expect(picker.hasAttribute("open")).toBe(false);
      expect(getPanel(picker).hidden).toBe(true);
      expect(getCalendar(picker).disabled).toBe(true);
      expect(openChanges).not.toHaveBeenCalled();
    });

    it("syncs calendar disabled state before open-change fires on disable", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();

      const observed: boolean[] = [];
      picker.addEventListener("open-change", () => {
        observed.push(getCalendar(picker).disabled);
      });

      picker.disabled = true;
      await nextFrame();

      expect(observed).toEqual([true]);
    });

    it("closes the open calendar with a reasonless open-change when disabled and ignores picks", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();

      const openChanges: Array<{ open: boolean; reason?: string; hasReason: boolean }> = [];
      const input = vi.fn();
      const change = vi.fn();
      const bodyChange = vi.fn();
      picker.addEventListener("open-change", (event) => {
        const detail = (event as CustomEvent<{ open: boolean; reason?: string }>).detail;
        openChanges.push({ ...detail, hasReason: Object.hasOwn(detail, "reason") });
      });
      picker.addEventListener("input", input);
      picker.addEventListener("change", change);
      document.body.addEventListener("change", bodyChange);

      try {
        picker.disabled = true;
        expect(picker.open).toBe(false);
        expect(getPanel(picker).hidden).toBe(true);

        // A pick attempted before the next template flush must still be ignored.
        calendarDay(picker, "2026-03-10").click();
        await nextFrame();

        expect(picker.open).toBe(false);
        expect(getPanel(picker).hidden).toBe(true);
        expect(getPanel(picker).matches(":popover-open")).toBe(false);
        expect(getTrigger(picker).getAttribute("aria-expanded")).toBe("false");
        expect(openChanges).toEqual([{ open: false, hasReason: false }]);
        expect(getCalendar(picker).disabled).toBe(true);
        expect(calendarDay(picker, "2026-03-10").disabled).toBe(true);

        calendarDay(picker, "2026-03-10").click();
        getCalendar(picker).handleDaySelect("2026-03-10");
        picker.handleCalendarChange(calendarChange({ start: "2026-03-10", end: "2026-03-14" }));
        await nextFrame();

        expect(picker.start).toBe("2026-03-20");
        expect(picker.end).toBe("2026-03-27");
        expect(getCalendar(picker).start).toBe("2026-03-20");
        expect(getCalendar(picker).end).toBe("2026-03-27");
        expect(input).not.toHaveBeenCalled();
        expect(change).not.toHaveBeenCalled();
        expect(bodyChange).not.toHaveBeenCalled();
      } finally {
        document.body.removeEventListener("change", bodyChange);
      }
    });

    it("closes when the pointer goes down outside and stays open for presses inside", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();

      getTrigger(picker).dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, composed: true }),
      );
      expect(picker.open).toBe(true);

      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, composed: true }),
      );
      expect(picker.open).toBe(false);
    });

    it("lets Tab move focus past the trigger", async () => {
      const picker = await renderDateRangePicker();
      const after = document.createElement("button");
      document.body.append(after);
      getTrigger(picker).focus();

      await userEvent.tab();

      await vi.waitFor(() => expect(document.activeElement).toBe(after));
    });

    it("opens in the top layer under its field and receives pointer clicks inside a contained, transformed, clipping ancestor", async () => {
      document.body.innerHTML = "";
      const container = document.createElement("div");
      container.style.cssText =
        "position: relative; margin: 120px 0 0 32px; padding: 16px; contain: content; transform: translate(16px, 24px); overflow: hidden; block-size: 96px; inline-size: 260px;";
      const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
      picker.label = "Harvest window";
      picker.start = "2026-03-20";
      picker.end = "2026-03-27";
      picker.min = "2026-03-01";
      picker.max = "2026-04-30";
      container.append(picker);
      document.body.append(container);
      await customElements.whenDefined("violet-date-range-picker");
      await nextFrame();

      picker.show();
      await nextFrame();

      const panel = getPanel(picker);
      const triggerRect = getTrigger(picker).getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();

      expect(Math.abs(panelRect.top - (triggerRect.bottom + 4))).toBeLessThanOrEqual(2);
      expect(Math.abs(panelRect.left - triggerRect.left)).toBeLessThanOrEqual(2);
      expect(panelRect.bottom).toBeGreaterThan(containerRect.bottom);
      expect(panel.getAttribute("popover")).toBe("manual");
      expect(panel.matches(":popover-open")).toBe(true);

      await userEvent.click(calendarDay(picker, "2026-03-10"));
      await nextFrame();
      expect(picker.start).toBe("2026-03-10");
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);

      await userEvent.click(calendarDay(picker, "2026-03-14"));
      await nextFrame();
      expect(picker.start).toBe("2026-03-10");
      expect(picker.end).toBe("2026-03-14");
      expect(picker.open).toBe(false);
      expect(panel.matches(":popover-open")).toBe(false);
      expect(panel.hidden).toBe(true);
    });

    it("defers top-layer promotion for an initially open picker inside a closed violet-dialog until the dialog opens", async () => {
      await import("../dialog/violet-dialog.define");
      document.body.innerHTML = "";
      const openButton = document.createElement("button");
      openButton.textContent = "Open dialog";
      const dialog = document.createElement("violet-dialog") as HTMLElement & {
        show(): void;
        hide(): void;
      };
      openButton.addEventListener("click", () => dialog.show());
      const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
      picker.label = "Harvest window";
      picker.start = "2026-03-20";
      picker.end = "2026-03-27";
      picker.min = "2026-03-01";
      picker.max = "2026-04-30";
      picker.open = true;
      dialog.append(picker);
      document.body.append(openButton, dialog);
      await customElements.whenDefined("violet-dialog");
      await customElements.whenDefined("violet-date-range-picker");
      await nextFrame();

      const panel = getPanel(picker);
      expect(panel.matches(":popover-open")).toBe(false);
      expect(panel.hidden).toBe(true);

      // Clicking the trigger fires a capture-phase outside pointerdown before opening the dialog.
      await userEvent.click(openButton);
      await nextFrame();

      const triggerRect = getTrigger(picker).getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      expect(picker.open).toBe(true);
      expect(panel.matches(":popover-open")).toBe(true);
      expect(Math.abs(panelRect.top - (triggerRect.bottom + 4))).toBeLessThanOrEqual(2);
      expect(Math.abs(panelRect.left - triggerRect.left)).toBeLessThanOrEqual(2);

      await userEvent.click(calendarDay(picker, "2026-03-10"));
      await nextFrame();
      expect(picker.start).toBe("2026-03-10");
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);

      dialog.hide();
      await nextFrame();
      expect(picker.open).toBe(true);
      expect(panel.matches(":popover-open")).toBe(false);
      expect(panel.hidden).toBe(true);

      dialog.show();
      await nextFrame();
      expect(panel.matches(":popover-open")).toBe(true);
    });

    it("defers top-layer promotion inside a closed native dialog until showModal() and hides on close()", async () => {
      document.body.innerHTML = "";
      const dialog = document.createElement("dialog");
      dialog.style.cssText = "margin: 40px 0 0 24px; inline-size: 320px;";
      const picker = document.createElement("violet-date-range-picker") as VioletDateRangePicker;
      picker.label = "Harvest window";
      picker.start = "2026-03-20";
      picker.end = "2026-03-27";
      picker.min = "2026-03-01";
      picker.max = "2026-04-30";
      picker.open = true;
      dialog.append(picker);
      document.body.append(dialog);
      await customElements.whenDefined("violet-date-range-picker");
      await nextFrame();

      const panel = getPanel(picker);
      expect(panel.matches(":popover-open")).toBe(false);
      expect(panel.hidden).toBe(true);

      dialog.showModal();
      await nextFrame();

      expect(panel.matches(":popover-open")).toBe(true);
      const triggerRect = getTrigger(picker).getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      expect(Math.abs(panelRect.top - (triggerRect.bottom + 4))).toBeLessThanOrEqual(2);
      expect(Math.abs(panelRect.left - triggerRect.left)).toBeLessThanOrEqual(2);

      dialog.close();
      await nextFrame();
      expect(panel.matches(":popover-open")).toBe(false);
      expect(panel.hidden).toBe(true);

      dialog.showModal();
      await nextFrame();
      await userEvent.click(calendarDay(picker, "2026-03-10"));
      await nextFrame();
      expect(picker.start).toBe("2026-03-10");
      expect(picker.end).toBe("");
    });

    it("re-promotes an open panel to the top layer when reconnected", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();
      const panel = getPanel(picker);
      expect(panel.matches(":popover-open")).toBe(true);

      picker.remove();
      expect(panel.matches(":popover-open")).toBe(false);

      const events: boolean[] = [];
      picker.addEventListener("open-change", (event) =>
        events.push((event as CustomEvent<{ open: boolean }>).detail.open),
      );
      document.body.append(picker);
      await nextFrame();

      expect(picker.open).toBe(true);
      expect(panel.matches(":popover-open")).toBe(true);
      expect(events).toEqual([]);
    });
  });

  describe("selection", () => {
    it("keeps the popup open and reports a partial range after the first pick", async () => {
      const picker = await renderDateRangePicker();
      const input = vi.fn();
      const change = vi.fn();
      picker.addEventListener("input", input);
      picker.addEventListener("change", change);
      picker.show();

      picker.handleCalendarChange(calendarChange({ start: "2026-03-22" }));

      expect(picker.start).toBe("2026-03-22");
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);
      expect(eventDetails(input)).toEqual([{ start: "2026-03-22", end: "" }]);
      expect(eventDetails(change)).toEqual([{ start: "2026-03-22", end: "" }]);
    });

    it("emits the complete range, closes and returns focus to the trigger", async () => {
      const picker = await renderDateRangePicker();
      const change = vi.fn();
      picker.addEventListener("change", change);
      picker.show();

      picker.handleCalendarChange(calendarChange({ start: "2026-03-22", end: "2026-03-29" }));

      expect(eventDetails(change)).toEqual([{ start: "2026-03-22", end: "2026-03-29" }]);
      expect(picker.open).toBe(false);
      expect(picker.shadowRoot?.activeElement).toBe(getTrigger(picker));
    });

    it("clears both ends when the calendar reports an empty detail", async () => {
      const picker = await renderDateRangePicker();

      picker.handleCalendarChange(calendarChange({}));

      expect(picker.value).toEqual({ start: null, end: null });
    });

    it("emits a single change per calendar pick because the nested calendar event is swallowed", async () => {
      const picker = await renderDateRangePicker();
      const outer = vi.fn();
      document.body.addEventListener("change", outer);
      picker.show();
      await nextFrame();

      calendarDay(picker, "2026-03-05").click();
      await nextFrame();
      document.body.removeEventListener("change", outer);

      expect(outer).toHaveBeenCalledTimes(1);
      expect((outer.mock.calls[0]![0] as CustomEvent).detail).toEqual({
        start: "2026-03-05",
        end: "",
      });
    });

    it("selects a range by clicking two days in the calendar", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.start = "";
        element.end = "";
        element.min = "";
        element.max = "";
      });
      const change = vi.fn();
      picker.addEventListener("change", change);
      picker.show();
      await nextFrame();
      const today = new Date();
      const month = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;

      calendarDay(picker, `${month}-10`).click();
      await nextFrame();
      expect(picker.start).toBe(`${month}-10`);
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);
      expect(segmentTexts(picker)[1]).toBe("End date");

      calendarDay(picker, `${month}-14`).click();
      await nextFrame();
      expect(picker.start).toBe(`${month}-10`);
      expect(picker.end).toBe(`${month}-14`);
      expect(picker.open).toBe(false);

      const details = eventDetails(change).filter(Boolean);
      expect(details.at(-1)).toEqual({ start: `${month}-10`, end: `${month}-14` });
      expect(details).toHaveLength(2);
    });

    it("normalises an earlier second pick into a new start instead of a reversed range", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.start = "2026-03-20";
        element.end = "";
      });
      picker.show();
      await nextFrame();

      calendarDay(picker, "2026-03-10").click();
      await nextFrame();

      expect(picker.start).toBe("2026-03-10");
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);
    });

    it("restarts the range when a complete range is clicked again", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();

      calendarDay(picker, "2026-03-05").click();
      await nextFrame();

      expect(picker.start).toBe("2026-03-05");
      expect(picker.end).toBe("");
      expect(picker.open).toBe(true);
    });

    it("does not accept days outside min and max", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.min = "2026-03-10";
        element.max = "2026-03-20";
        element.start = "2026-03-12";
        element.end = "";
      });
      picker.show();
      await nextFrame();

      expect(calendarDay(picker, "2026-03-09").disabled).toBe(true);
      expect(calendarDay(picker, "2026-03-21").disabled).toBe(true);
      calendarDay(picker, "2026-03-25").click();
      await nextFrame();

      expect(picker.start).toBe("2026-03-12");
      expect(picker.end).toBe("");
    });

    it("shows the in-range days and range ends inside the calendar", async () => {
      const picker = await renderDateRangePicker();
      picker.show();
      await nextFrame();

      const calendar = getCalendar(picker);
      expect(calendarDay(picker, "2026-03-20").classList.contains("range-start")).toBe(true);
      expect(calendarDay(picker, "2026-03-27").classList.contains("range-end")).toBe(true);
      expect(calendar.shadowRoot?.querySelectorAll(".day-cell.range")).toHaveLength(8);
    });
  });

  describe("validity", () => {
    it("is valid for an empty optional range and a complete ordered range", async () => {
      const picker = await renderDateRangePicker();
      expect(picker.checkValidity()).toBe(true);

      picker.start = "";
      picker.end = "";
      expect(picker.checkValidity()).toBe(true);
    });

    it("is valid for a single-day range", async () => {
      const picker = await renderDateRangePicker();

      picker.start = "2026-03-20";
      picker.end = "2026-03-20";

      expect(picker.checkValidity()).toBe(true);
    });

    it("rejects a reversed range", async () => {
      const picker = await renderDateRangePicker();

      picker.start = "2026-03-27";
      picker.end = "2026-03-20";

      expect(picker.checkValidity()).toBe(false);
    });

    it("requires both ends when required", async () => {
      const picker = await renderDateRangePicker((element) => {
        element.required = true;
        element.start = "";
        element.end = "";
      });
      expect(picker.checkValidity()).toBe(false);

      picker.start = "2026-03-20";
      expect(picker.checkValidity()).toBe(false);

      picker.end = "2026-03-27";
      expect(picker.checkValidity()).toBe(true);
    });

    it("is invalid when the invalid flag is set", async () => {
      const picker = await renderDateRangePicker();

      picker.invalid = true;

      expect(picker.checkValidity()).toBe(false);
    });

    it("shows displayed error text only while invalid and not disabled", async () => {
      const picker = await renderDateRangePicker();
      expect(picker.displayErrorText).toBe("");

      picker.invalid = true;
      expect(picker.displayErrorText).toBe("");
      picker.errorText = "Pick dates in season.";
      expect(picker.displayErrorText).toBe("Pick dates in season.");

      picker.disabled = true;
      expect(picker.displayErrorText).toBe("");
      picker.disabled = false;

      picker.invalid = false;
      picker.required = true;
      picker.end = "";
      expect(picker.displayErrorText).toBe("");

      picker.end = "2026-03-27";
      expect(picker.displayErrorText).toBe("");
    });
  });

  describe("native key handling", () => {
    it("does not cancel Tab or other unhandled keys on the trigger", async () => {
      const picker = await renderDateRangePicker();

      for (const key of ["Tab", "a", "ArrowLeft"]) {
        expect(triggerKeydown(picker, key).defaultPrevented, key).toBe(false);
      }
    });

    it("still cancels the keys it handles", async () => {
      const picker = await renderDateRangePicker();

      expect(triggerKeydown(picker, "ArrowDown").defaultPrevented).toBe(true);
      expect(picker.open).toBe(true);
      expect(triggerKeydown(picker, "Escape").defaultPrevented).toBe(true);
      expect(picker.open).toBe(false);
    });

    it("does not cancel Escape while closed", async () => {
      const picker = await renderDateRangePicker();

      expect(triggerKeydown(picker, "Escape").defaultPrevented).toBe(false);
    });
  });

  describe("the state contract (#4224)", () => {
    it("emits one input per pick; the calendar's own input does not leak", async () => {
      const picker = await renderDateRangePicker();
      const inputs = vi.fn();
      document.body.addEventListener("input", inputs);
      picker.show();
      await nextFrame();

      calendarDay(picker, "2026-03-05").click();
      await nextFrame();
      document.body.removeEventListener("input", inputs);

      expect(inputs).toHaveBeenCalledTimes(1);
      expect((inputs.mock.calls[0]![0] as CustomEvent).detail).toEqual({
        start: "2026-03-05",
        end: "",
      });
    });

    it("announces open-change with a reason for person actions and echoes without one for script writes (#4978)", async () => {
      const picker = await renderDateRangePicker();
      const heard: Array<{ open: boolean; reason?: string; hasReason: boolean }> = [];
      picker.addEventListener("open-change", (event) => {
        const detail = (event as CustomEvent<{ open: boolean; reason?: string }>).detail;
        heard.push({ ...detail, hasReason: Object.hasOwn(detail, "reason") });
      });

      getTrigger(picker).click();
      await nextFrame();
      triggerKeydown(picker, "Escape");
      await nextFrame();

      triggerKeydown(picker, "ArrowDown");
      await nextFrame();
      calendarDay(picker, "2026-03-10").click();
      calendarDay(picker, "2026-03-12").click();
      await nextFrame();

      getTrigger(picker).click();
      await nextFrame();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await nextFrame();

      picker.open = true;
      picker.open = true;
      picker.open = false;
      picker.toggleOpen();
      picker.hide();
      await nextFrame();

      expect(heard).toEqual([
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "keyboard", hasReason: true },
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "selection", hasReason: true },
        { open: true, reason: "trigger", hasReason: true },
        { open: false, reason: "light-dismiss", hasReason: true },
        { open: true, hasReason: false },
        { open: false, hasReason: false },
        { open: true, hasReason: false },
        { open: false, hasReason: false },
      ]);
    });
  });
});
