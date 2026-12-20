import type {} from "@vitest/browser-playwright";
import { afterEach, describe, expect, it } from "vitest";
import { cdp, server } from "vitest/browser";

import "./violet-range-slider.define";
import "./violet-slider.define";

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(() => {
  document.body.replaceChildren();
});

for (const [tag, selector, fraction] of [
  ["violet-slider", "input", 0.2],
  ["violet-range-slider", ".input-start", 0.2],
  ["violet-range-slider", ".input-end", 0.8],
] as const) {
  describe(`${tag} ${selector}`, () => {
    const moved = fraction === 0.2 ? 30 : 70;

    async function mount() {
      const slider = document.createElement(tag);
      slider.style.width = "250px";
      slider.setAttribute("step", "1");
      document.body.append(slider);
      await frame();
      const input = slider.shadowRoot!.querySelector<HTMLInputElement>(selector)!;
      const previews: string[] = [];
      const commits: string[] = [];
      slider.addEventListener("input", () => previews.push(input.value));
      slider.addEventListener("change", () => commits.push(input.value));
      return { input, previews, commits };
    }

    it("commits the preview on interruption without using the cancellation coordinates", async () => {
      const { input, previews, commits } = await mount();
      const rect = input.getBoundingClientRect();
      const pointer = { pointerId: 1, pointerType: "touch", clientY: rect.top + rect.height * 0.5 };
      input.dispatchEvent(
        new PointerEvent("pointerdown", {
          ...pointer,
          clientX: rect.left + rect.width * fraction,
        }),
      );
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          ...pointer,
          clientX: rect.left + (rect.width * moved) / 100,
        }),
      );
      document.dispatchEvent(new PointerEvent("pointercancel", pointer));
      expect(previews).toEqual([String(fraction * 100), String(moved)]);
      expect(commits).toEqual([String(moved)]);
    });

    // A synthetic PointerEvent alone cannot trigger a native range input's competing touch edit.
    it.runIf(server.browser === "chromium")(
      "one touch drag commits just the final preview",
      async () => {
        const session = cdp();
        await session.send("Emulation.setTouchEmulationEnabled", {
          enabled: true,
          maxTouchPoints: 1,
        });
        try {
          const { input, previews, commits } = await mount();
          const rect = input.getBoundingClientRect();
          const offset = window.frameElement?.getBoundingClientRect();
          const x = rect.x + rect.width * fraction + (offset?.x ?? 0);
          const y = rect.y + rect.height / 2 + (offset?.y ?? 0);
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          await session.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: x + rect.width * (moved / 100 - fraction), y }],
          });
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await frame();
          expect(previews).toEqual([String(fraction * 100), String(moved)]);
          expect(commits).toEqual([String(moved)]);
        } finally {
          await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
        }
      },
    );
  });
}
