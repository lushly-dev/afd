import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import "../theme/violet-theme.define";
import { loadVioletBuiltInTheme } from "../theme/violet-theme-runtime";
import "./violet-data-grid-multi-picker.define";
import "./violet-data-grid-persona-picker.define";
import "./violet-data-grid-pill-select.define";
import "./violet-data-grid-reference-picker.define";
import type { VioletDataGridEditorOption } from "./violet-data-grid";
import type { VioletDataGridPillSelect } from "./violet-data-grid-pill-select";

const toneOptions: VioletDataGridEditorOption[] = [
  { value: "Direct Cover", label: "Direct Cover", tone: "olive" },
  { value: "Transplant Cover", label: "Transplant Cover", tone: "blue" },
  { value: "Direct Outside", label: "Direct Outside", tone: "green" },
];

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function waitForShadow<T>(get: () => T | null, description: string): Promise<T> {
  return vi.waitFor(() => {
    const value = get();
    expect(value, description).not.toBeNull();
    return value as T;
  });
}

async function renderPillSelect(): Promise<VioletDataGridPillSelect> {
  document.body.innerHTML = "";

  const element = document.createElement(
    "violet-data-grid-pill-select",
  ) as VioletDataGridPillSelect;
  element.controlLabel = "Planting method";
  element.placeholder = "Choose a method";
  element.value = "Direct Cover";
  element.options = toneOptions;
  document.body.append(element);

  await customElements.whenDefined("violet-data-grid-pill-select");
  await nextFrame();

  return element;
}

describe("violet-data-grid-pill-select", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("opens from the trigger with arrow navigation and commits the focused option", async () => {
    const element = await renderPillSelect();
    const shadowRoot = element.shadowRoot;
    const trigger = shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;

    if (!trigger) throw new Error("Expected the pill-select trigger.");
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    expect(element.open).toBe(true);

    const selectedOption = shadowRoot?.querySelector(
      '.option[data-option-value="Direct Cover"]',
    ) as HTMLButtonElement | null;
    expect(shadowRoot?.activeElement).toBe(selectedOption);

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    const nextOption = shadowRoot?.querySelector(
      '.option[data-option-value="Transplant Cover"]',
    ) as HTMLButtonElement | null;
    expect(shadowRoot?.activeElement).toBe(nextOption);
    const focusedPill = nextOption?.querySelector<HTMLElement>(".option-pill");
    expect(focusedPill ? getComputedStyle(focusedPill).boxShadow : "none").toContain("2px");

    await userEvent.keyboard("{Enter}");
    await nextFrame();

    expect(element.value).toBe("Transplant Cover");
    expect(element.open).toBe(false);
    expect(shadowRoot?.activeElement).toBe(trigger);
  });

  it("places invalid state and its explanation on the focused trigger", async () => {
    const element = (await renderPillSelect()) as VioletDataGridPillSelect & {
      invalid: boolean;
      errorText: string;
    };
    element.invalid = true;
    element.errorText = "Choose a supported planting method.";
    await nextFrame();

    const trigger = element.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    trigger?.focus();
    const messageId = trigger?.getAttribute("aria-errormessage");

    expect(element.shadowRoot?.activeElement).toBe(trigger);
    expect(trigger?.getAttribute("aria-invalid")).toBe("true");
    expect(trigger?.getAttribute("aria-describedby")).toBe(messageId);
    expect(messageId).toBeTruthy();
    const alert = element.shadowRoot?.querySelector('[part="error-message"][role="alert"]');
    expect(alert?.id).toBe(messageId);
    expect(alert?.textContent?.trim()).toBe("Choose a supported planting method.");

    element.errorText = "Choose a different planting method.";
    await nextFrame();
    expect(
      element.shadowRoot
        ?.querySelector('[part="error-message"][role="alert"]')
        ?.textContent?.trim(),
    ).toBe("Choose a different planting method.");

    element.errorText = "";
    await nextFrame();
    expect(element.shadowRoot?.querySelector('[part="error-message"][role="alert"]')).toBeNull();
    expect(trigger?.hasAttribute("aria-errormessage")).toBe(false);
    expect(trigger?.hasAttribute("aria-describedby")).toBe(false);

    element.errorText = "Choose a listed planting method.";
    await nextFrame();
    const revalidatedAlert = element.shadowRoot?.querySelector(
      '[part="error-message"][role="alert"]',
    );
    expect(revalidatedAlert?.id).toBe(trigger?.getAttribute("aria-errormessage"));
    expect(revalidatedAlert?.textContent?.trim()).toBe("Choose a listed planting method.");

    element.invalid = false;
    await nextFrame();
    expect(trigger?.hasAttribute("aria-invalid")).toBe(false);
    expect(trigger?.hasAttribute("aria-errormessage")).toBe(false);
    expect(element.shadowRoot?.getElementById(messageId ?? "")).toBeNull();
  });

  it("keeps its error association when an integrating surface owns announcement", async () => {
    const element = await renderPillSelect();
    element.errorAnnouncement = "external";
    element.invalid = true;
    element.errorText = "Choose a supported planting method.";
    await nextFrame();

    const trigger = element.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    const messageId = trigger?.getAttribute("aria-errormessage");
    const message = element.shadowRoot?.getElementById(messageId ?? "");

    expect(trigger?.getAttribute("aria-invalid")).toBe("true");
    expect(messageId).toBeTruthy();
    expect(message?.textContent?.trim()).toBe("Choose a supported planting method.");
    expect(message?.hasAttribute("role")).toBe(false);
    expect(element.shadowRoot?.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("closes when clicking outside the component document context", async () => {
    const element = await renderPillSelect();

    element.handleTriggerClick();
    await nextFrame();

    expect(element.open).toBe(true);

    document.body.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
      }),
    );
    await nextFrame();

    expect(element.open).toBe(false);
  });

  it("keeps native search editing and focus traversal while handling rendered keyboard selection", async () => {
    const element = await renderPillSelect();
    const shadowRoot = element.shadowRoot;
    const trigger = shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    const before = document.createElement("button");
    const outside = document.createElement("button");
    before.textContent = "Before";
    outside.textContent = "Outside";
    document.body.prepend(before);
    document.body.append(outside);

    if (!trigger) {
      throw new Error("Expected pill select trigger to render.");
    }
    expect(trigger?.getAttribute("aria-label")).toBe("Planting method: Direct Cover");

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(element.open).toBe(true));
    const escapeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Escape",
    });
    const openWithSpace = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: " ",
    });
    const searchBeforeEscape = await waitForShadow(
      () => shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render before closing.",
    );
    searchBeforeEscape.dispatchEvent(escapeEvent);
    await vi.waitFor(() => expect(element.open).toBe(false));
    trigger.dispatchEvent(openWithSpace);
    expect(openWithSpace.defaultPrevented).toBe(true);
    const search = await waitForShadow(
      () => shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render.",
    );
    expect(element.open).toBe(true);
    await nextFrame();
    search.focus();
    await userEvent.fill(search, "grow");
    expect(search.value).toBe("grow");
    await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{Backspace}");
    expect(search.value).toBe("grw");
    await vi.waitFor(() => expect(element.filterQuery).toBe("grw"));
    const backspace = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Backspace",
    });
    search.dispatchEvent(backspace);
    expect(backspace.defaultPrevented).toBe(false);

    await userEvent.fill(search, "");
    expect(search.value).toBe("");
    await vi.waitFor(() => expect(element.filterQuery).toBe(""));
    await waitForShadow(
      () => shadowRoot?.querySelector<HTMLButtonElement>(".option") ?? null,
      "Expected pill select options to rerender after clearing search.",
    );
    const moveDown = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "ArrowDown",
    });
    search.dispatchEvent(moveDown);
    expect(moveDown.defaultPrevented).toBe(true);
    const firstOption = shadowRoot?.querySelector<HTMLButtonElement>(".option");
    expect(shadowRoot?.activeElement).toBe(firstOption);
    const commit = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
    });
    firstOption?.dispatchEvent(commit);
    expect(commit.defaultPrevented).toBe(true);
    await nextFrame();

    expect(element.value).toBe("Direct Cover");
    expect(element.open).toBe(false);

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(element.open).toBe(true));
    const forwardTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Tab",
    });
    shadowRoot?.querySelector<HTMLElement>(".search")?.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(false);
    outside.focus();
    await nextFrame();
    expect(element.open).toBe(false);
    expect(document.activeElement).toBe(outside);

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(element.open).toBe(true));
    const reverseTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Tab",
      shiftKey: true,
    });
    shadowRoot?.querySelector<HTMLElement>(".search")?.dispatchEvent(reverseTab);
    expect(reverseTab.defaultPrevented).toBe(false);
    before.focus();
    await nextFrame();
    expect(element.open).toBe(false);
    expect(document.activeElement).toBe(before);
  });

  it("passes composing keys through the rendered search and preserves internal focus transfers", async () => {
    const outside = document.createElement("button");
    outside.textContent = "Outside";
    document.body.append(outside);

    const element = await renderPillSelect();
    const shadowRoot = element.shadowRoot;
    const trigger = shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    if (!trigger) {
      throw new Error("Expected pill select trigger to render.");
    }

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(element.open).toBe(true));
    const search = await waitForShadow(
      () => shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render.",
    );

    const composingEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "ArrowDown",
    });
    search.dispatchEvent(composingEvent);
    expect(composingEvent.defaultPrevented).toBe(false);
    expect(shadowRoot?.activeElement).toBe(search);
    const composingEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      isComposing: true,
      key: "Enter",
    });
    search.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(false);
    expect(element.open).toBe(true);

    const option = shadowRoot?.querySelector<HTMLButtonElement>(".option");
    expect(option).not.toBeNull();
    option?.focus();
    expect(element.open).toBe(true);

    const focusOut = new FocusEvent("focusout", {
      bubbles: true,
      composed: true,
      relatedTarget: outside,
    });
    search.dispatchEvent(focusOut);
    await vi.waitFor(() => expect(element.open).toBe(false));
    await nextFrame();
    expect(element.open).toBe(false);
  });

  it("opens and restores trigger focus for Enter and Escape", async () => {
    const element = await renderPillSelect();
    const shadowRoot = element.shadowRoot;
    const trigger = shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    if (!trigger) {
      throw new Error("Expected pill select trigger to render.");
    }

    await userEvent.click(trigger);
    await vi.waitFor(() => expect(element.open).toBe(true));
    const escapeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Escape",
    });
    const searchBeforeEscape = await waitForShadow(
      () => shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render before closing.",
    );
    searchBeforeEscape.dispatchEvent(escapeEvent);
    await vi.waitFor(() => expect(element.open).toBe(false));
    const enter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
    });
    trigger.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(element.open).toBe(true));
    expect(element.open).toBe(true);

    const secondEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Escape",
    });
    const searchBeforeSecondEscape = await waitForShadow(
      () => shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render before restoring focus.",
    );
    searchBeforeSecondEscape.dispatchEvent(secondEscape);
    await vi.waitFor(() => expect(element.open).toBe(false));
    expect(element.open).toBe(false);
    await nextFrame();
    expect(shadowRoot?.activeElement).toBe(trigger);

    element.value = "unknown-value";
    await nextFrame();
    expect(element.selectedLabel).toBe("unknown-value");
    expect(trigger?.getAttribute("aria-label")).toBe("Planting method: unknown-value");
  });

  it("ignores option colours that would inject extra declarations into the inline style", async () => {
    const element = await renderPillSelect();

    expect(
      element.optionStyle({
        value: "ok",
        label: "ok",
        background: "#123456",
        foreground: "white",
        borderColor: "rgb(1 2 3)",
      }),
    ).toBe("background:#123456;color:white;border-color:rgb(1 2 3);");

    const hostile = element.optionStyle({
      value: "bad",
      label: "bad",
      background: "red;position:fixed;inset:0",
      foreground: "blue}*{display:none",
      borderColor: "url(https://example.com/track.png)",
    });

    expect(hostile).toBe(
      "background:var(--_surface-subtle);color:var(--_text-primary);border-color:transparent;",
    );
  });

  it.each(["light", "dark", "high-contrast"])(
    "keeps picker search resting and focus borders at >= 3:1 across all four data-grid pickers in %s (#657)",
    async (preset) => {
      await loadVioletBuiltInTheme();
      const parseRgba = (color: string): [number, number, number, number] => {
        const nums = (color.match(/[\d.]+/g) ?? []).map(Number);
        return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
      };
      const composite = (
        fg: [number, number, number, number],
        bg: [number, number, number, number],
      ): [number, number, number] => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ];
      const luminance = (rgb: [number, number, number]): number => {
        const [r = 0, g = 0, b = 0] = rgb.map((v) => {
          const c = v / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return r * 0.2126 + g * 0.7152 + b * 0.0722;
      };
      const contrast = (fgColor: string, bgColor: string, backdropColor: string): number => {
        const bg = composite(parseRgba(bgColor), parseRgba(backdropColor));
        const fg = composite(parseRgba(fgColor), [bg[0], bg[1], bg[2], 1]);
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const tags = [
        "violet-data-grid-pill-select",
        "violet-data-grid-reference-picker",
        "violet-data-grid-persona-picker",
        "violet-data-grid-multi-picker",
      ] as const;

      for (const tag of tags) {
        document.body.innerHTML = "";
        const theme = document.createElement("violet-theme");
        theme.setAttribute("preset", preset);
        const picker = document.createElement(tag) as HTMLElement & {
          options: Array<{ value: string; label: string }>;
          open: boolean;
        };
        picker.options = [{ value: "alpha", label: "Alpha" }];
        theme.append(picker);
        document.body.append(theme);
        await customElements.whenDefined(tag);
        await nextFrame();

        const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
        trigger.focus();
        await userEvent.keyboard("{Enter}");
        await nextFrame();
        await nextFrame();

        const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
        const search = picker.shadowRoot?.querySelector(".search") as HTMLInputElement;
        expect(search, `${tag} search input`).toBeTruthy();
        search.style.transition = "none";
        const panelBg = getComputedStyle(panel).backgroundColor;

        // Keyboard open focuses the search input (:focus-visible).
        expect(picker.shadowRoot?.activeElement, `${tag} activeElement`).toBe(search);
        expect(search.matches(":focus-visible"), `${tag} :focus-visible`).toBe(true);
        const focused = getComputedStyle(search);
        const focusedBorder = focused.borderTopColor;
        expect(
          contrast(focusedBorder, focused.backgroundColor, panelBg),
          `${tag} focused (${preset})`,
        ).toBeGreaterThanOrEqual(3);

        // Move focus to the trigger inside the same component so the panel stays open while
        // `.search` returns to its resting border state.
        trigger.focus();
        await nextFrame();
        expect(getComputedStyle(panel).display).not.toBe("none");
        const resting = getComputedStyle(search);
        const restingBorder = resting.borderTopColor;
        expect(restingBorder, `${tag} focus vs resting (${preset})`).not.toBe(focusedBorder);
        expect(
          contrast(restingBorder, resting.backgroundColor, panelBg),
          `${tag} resting (${preset})`,
        ).toBeGreaterThanOrEqual(3);

        await userEvent.hover(search);
        await nextFrame();
        expect(search.matches(":hover"), `${tag} :hover`).toBe(true);
        const hovered = getComputedStyle(search);
        expect(
          contrast(hovered.borderTopColor, hovered.backgroundColor, panelBg),
          `${tag} hover (${preset})`,
        ).toBeGreaterThanOrEqual(3);
        await userEvent.unhover(search);
      }
    },
  );

  it("keeps a downward caret drawn from physical edges in right-to-left", async () => {
    const element = await renderPillSelect();
    element.setAttribute("dir", "rtl");
    await nextFrame();

    const caret = getComputedStyle(element.shadowRoot?.querySelector(".caret") as HTMLElement);
    expect(caret.borderRightStyle).toBe("solid");
    expect(caret.borderBottomStyle).toBe("solid");
    expect(caret.borderLeftStyle).toBe("none");
  });

  const shadowOf = <T extends HTMLElement>(
    element: VioletDataGridPillSelect,
    selector: string,
  ): T => {
    const match = element.shadowRoot?.querySelector<T>(selector);
    if (!match) throw new Error(`Expected ${selector}.`);
    return match;
  };

  it("keeps the list closed on focus and its search box shown unless asked otherwise", async () => {
    const element = await renderPillSelect();
    element.focus();
    await nextFrame();
    await nextFrame();
    expect(element.open).toBe(false);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".search")),
    );
  });

  it("opens and closes through show() and hide()", async () => {
    const element = await renderPillSelect();
    element.show();
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".search")),
    );

    element.hide();
    expect(element.open).toBe(false);
    await nextFrame();
    expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".trigger"));
  });

  it("opens in the top layer, outside an ancestor that clips and stacks", async () => {
    const element = await renderPillSelect();
    const clip = document.createElement("div");
    clip.style.cssText = "overflow:hidden;block-size:32px;transform:translateX(0);z-index:0";
    const cover = document.createElement("div");
    cover.style.cssText = "position:relative;z-index:9;block-size:300px;background:white";
    document.body.append(clip, cover);
    clip.append(element);
    element.show();

    const option = await vi.waitFor(() =>
      shadowOf(element, '[data-option-value="Direct Outside"]'),
    );
    await nextFrame();
    const rect = option.getBoundingClientRect();
    const hit = element.shadowRoot?.elementFromPoint(rect.left + 12, rect.top + rect.height / 2);
    expect(hit?.closest(".option")).toBe(option);
  });

  it("lines the list up with the pill's start edge in both directions", async () => {
    const element = await renderPillSelect();
    const holder = document.createElement("div");
    holder.style.cssText = "margin-left:20px;inline-size:300px";
    document.body.append(holder);
    holder.append(element);
    for (const [dir, edge] of [
      ["ltr", "left"],
      ["rtl", "right"],
    ] as const) {
      holder.dir = dir;
      element.show();
      await vi.waitFor(() =>
        expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true),
      );
      expect(shadowOf(element, ".panel").getBoundingClientRect()[edge]).toBeCloseTo(
        shadowOf(element, ".trigger").getBoundingClientRect()[edge],
        0,
      );
      element.hide();
      await nextFrame();
    }
  });

  it("closes when it is moved, and opens again for the focus that follows", async () => {
    const element = await renderPillSelect();
    element.openOnFocus = true;
    element.focus();
    await vi.waitFor(() => expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true));
    const home = document.createElement("div");
    document.body.append(home);
    home.append(element);
    await nextFrame();
    expect(element.open).toBe(false);

    element.focus();
    await vi.waitFor(() => expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true));
  });

  it("stays beside its pill when a scroller in an outer shadow root moves or its options change", async () => {
    const element = await renderPillSelect();
    const host = document.createElement("div");
    document.body.append(host);
    const scroller = document.createElement("div");
    scroller.style.cssText = "overflow:auto;block-size:200px;margin-block-start:300px";
    const inner = document.createElement("div");
    inner.style.cssText = "block-size:900px;padding-block-start:80px";
    host.attachShadow({ mode: "open" }).append(scroller);
    scroller.append(inner);
    const innerHost = document.createElement("div");
    inner.append(innerHost);
    innerHost.attachShadow({ mode: "open" }).append(element);
    await nextFrame();
    element.show();
    await vi.waitFor(() => expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true));
    const rect = (selector: string) => shadowOf(element, selector).getBoundingClientRect();
    const gap = () => rect(".panel").top - rect(".trigger").bottom;
    const before = gap();

    scroller.scrollTop = 50;
    await nextFrame();
    await nextFrame();
    expect(gap()).toBeCloseTo(before, 0);

    element.hide();
    element.show();
    await nextFrame();
    scroller.scrollTop = 20;
    await nextFrame();
    await nextFrame();
    expect(gap()).toBeCloseTo(before, 0);

    element.options = Array.from({ length: 30 }, (_, index) => ({
      value: `choice-${index}`,
      label: `Choice ${index}`,
    }));
    await nextFrame();
    await nextFrame();
    await nextFrame();
    expect(rect(".panel").bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  it("closes once its pill scrolls out of view, and a press elsewhere lands without a jump", async () => {
    const element = await renderPillSelect();
    const scroller = document.createElement("div");
    scroller.style.cssText = "overflow:auto;block-size:120px";
    const spacer = document.createElement("div");
    spacer.style.blockSize = "900px";
    const outside = document.createElement("button");
    outside.textContent = "Outside";
    scroller.append(element, spacer);
    document.body.append(scroller, outside);
    await nextFrame();

    element.show();
    await vi.waitFor(() => expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true));
    await nextFrame();
    await nextFrame();
    scroller.scrollTop = 300;
    await vi.waitFor(() => expect(element.open).toBe(false));
    expect(scroller.scrollTop).toBe(300);

    // Pressing away while the pill is only partly in view does not scroll it back either.
    scroller.scrollTop = 0;
    element.show();
    await vi.waitFor(() => expect(shadowOf(element, ".panel").matches(":popover-open")).toBe(true));
    scroller.scrollTop = 14;
    await nextFrame();
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
    expect(element.open).toBe(false);
    expect(scroller.scrollTop).toBe(14);
  });

  it("marks only the current choice with a visible check", async () => {
    const element = await renderPillSelect();
    element.show();
    await vi.waitFor(() => shadowOf(element, ".option"));

    const marked = [...(element.shadowRoot?.querySelectorAll<HTMLElement>(".option") ?? [])]
      .filter((option) => {
        const mark = getComputedStyle(option, "::after");
        return mark.content !== "none" && mark.borderBottomStyle === "solid";
      })
      .map((option) => option.dataset.optionValue);
    expect(marked).toEqual(["Direct Cover"]);
  });

  it("brings a current choice below the fold into view when the list opens on its search", async () => {
    const element = await renderPillSelect();
    element.options = Array.from({ length: 30 }, (_, index) => ({
      value: `choice-${index}`,
      label: `Choice ${index}`,
    }));
    element.value = "choice-25";
    element.show();
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".search")),
    );

    const list = shadowOf(element, ".options").getBoundingClientRect();
    const current = shadowOf(element, '[data-option-value="choice-25"]').getBoundingClientRect();
    expect(current.top).toBeGreaterThanOrEqual(list.top);
    expect(current.bottom).toBeLessThanOrEqual(list.bottom);
  });

  it("draws its options in the host's font", async () => {
    const element = await renderPillSelect();
    element.style.setProperty("--violet-data-grid-font-family", "Georgia, serif");
    element.show();
    await vi.waitFor(() => shadowOf(element, ".option-pill"));
    expect(getComputedStyle(shadowOf(element, ".option-pill")).fontFamily).toBe("Georgia, serif");
  });

  it("without its search box, opens on the current choice and keeps the arrow keys in the list", async () => {
    const element = await renderPillSelect();
    element.noSearch = true;
    element.value = "Transplant Cover";
    await nextFrame();
    const active = () => element.shadowRoot?.activeElement?.getAttribute("data-option-value");

    await userEvent.click(shadowOf(element, ".trigger"));
    await vi.waitFor(() => expect(active()).toBe("Transplant Cover"));
    expect(element.shadowRoot?.querySelector(".search")).toBeNull();

    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(active()).toBe("Direct Cover");
    await userEvent.keyboard("{End}");
    expect(active()).toBe("Direct Outside");
    await userEvent.keyboard("t");
    expect(active()).toBe("Transplant Cover");
    await userEvent.keyboard("d");
    expect(active()).toBe("Direct Outside");
    await userEvent.keyboard("d");
    expect(active()).toBe("Direct Cover");

    await userEvent.click(shadowOf(element, ".trigger"));
    expect(element.open).toBe(false);
    expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".trigger"));
  });

  it("with open-on-focus, opens for the Tab key and one press, and not when focus returns", async () => {
    const element = await renderPillSelect();
    element.openOnFocus = true;
    element.noSearch = true;
    const before = document.createElement("button");
    before.textContent = "Before";
    document.body.prepend(before);

    before.focus();
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement?.getAttribute("role")).toBe("option"),
    );
    await userEvent.keyboard("{Escape}");
    await nextFrame();
    await nextFrame();
    expect(element.open).toBe(false);
    expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".trigger"));

    before.focus();
    await userEvent.click(shadowOf(element, ".trigger"));
    await nextFrame();
    expect(element.open).toBe(true);
    await userEvent.click(shadowOf(element, ".trigger"));
    expect(element.open).toBe(false);
  });

  it("keeps typing in the search box when it matches nothing", async () => {
    const element = await renderPillSelect();
    await userEvent.click(shadowOf(element, ".trigger"));
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".search")),
    );
    await userEvent.keyboard("zzz");
    await vi.waitFor(() => shadowOf(element, ".empty"));
    await userEvent.keyboard("{ArrowDown}{ArrowUp}{Backspace}");
    expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".search"));
    expect((shadowOf(element, ".search") as HTMLInputElement).value).toBe("zz");
  });

  it("closes with Escape when the list itself has focus", async () => {
    const element = await renderPillSelect();
    element.options = Array.from({ length: 30 }, (_, index) => ({
      value: `choice-${index}`,
      label: `Choice ${index}`,
    }));
    element.show();
    await vi.waitFor(() => shadowOf(element, ".search"));
    const list = shadowOf(element, ".options");
    list.tabIndex = -1;
    list.focus();
    expect(element.shadowRoot?.activeElement).toBe(list);
    await userEvent.keyboard("{Escape}");
    expect(element.open).toBe(false);
    expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".trigger"));
  });

  it("keeps focus and Escape working when it opens with no options", async () => {
    const element = await renderPillSelect();
    element.noSearch = true;
    element.options = [];
    element.show();
    await vi.waitFor(() =>
      expect(element.shadowRoot?.activeElement).toBe(shadowOf(element, ".trigger")),
    );
    await userEvent.keyboard("{Escape}");
    expect(element.open).toBe(false);
  });

  it("does not emit input on the host while typing in search, but emits input when choosing an option", async () => {
    const element = await renderPillSelect();
    const inputSpy = vi.fn();
    element.addEventListener("input", inputSpy);

    await userEvent.click(shadowOf(element, ".trigger"));
    const search = await waitForShadow(
      () => element.shadowRoot?.querySelector<HTMLInputElement>(".search") ?? null,
      "Expected pill select search to render.",
    );
    await vi.waitFor(() => expect(element.shadowRoot?.activeElement).toBe(search));

    await userEvent.keyboard("trans");
    await vi.waitFor(() => expect(element.filterQuery).toBe("trans"));
    expect(element.value).toBe("Direct Cover");
    expect(inputSpy).not.toHaveBeenCalled();

    const option = await waitForShadow(
      () =>
        element.shadowRoot?.querySelector<HTMLButtonElement>(
          '.option[data-option-value="Transplant Cover"]',
        ) ?? null,
      "Expected filtered option to render.",
    );
    await userEvent.click(option);
    await nextFrame();

    expect(element.value).toBe("Transplant Cover");
    expect(inputSpy).toHaveBeenCalledTimes(1);
  });
});
