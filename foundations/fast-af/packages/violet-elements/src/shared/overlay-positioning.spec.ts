import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearAnchorName,
  clearFallbackPosition,
  computeFallbackPosition,
  createAnchorName,
  FallbackPositionController,
  normalizePlacement,
  positionFloatingFallback,
  resolveCssLengthPx,
  syncAnchorNames,
} from "./overlay-positioning";

describe("overlay-positioning", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("generates distinct CSS dashed-ident anchor names per instance", () => {
    const a = createAnchorName("violet-popover", 0);
    const b = createAnchorName("violet-popover", 1);
    expect(a).toBe("--violet-popover-anchor-0");
    expect(b).toBe("--violet-popover-anchor-1");
    expect(a).not.toBe(b);
  });

  it("normalizes placement values with fallback", () => {
    expect(normalizePlacement("above")).toBe("above");
    expect(normalizePlacement("below")).toBe("below");
    expect(normalizePlacement("before")).toBe("before");
    expect(normalizePlacement("after")).toBe("after");
    expect(normalizePlacement("invalid", "above")).toBe("above");
    expect(normalizePlacement(undefined)).toBe("below");
  });

  it("computes positions for all four sides and flips on viewport overflow", () => {
    const viewport = { width: 800, height: 600 };
    const floating = { width: 160, height: 80 };

    // Centered below
    const below = computeFallbackPosition(
      { top: 100, bottom: 132, left: 200, right: 280, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "below", align: "center", gap: 8 },
    );
    expect(below).toEqual({ top: 140, left: 160, placement: "below" });

    // Flips below -> above near bottom edge
    const flippedAbove = computeFallbackPosition(
      { top: 540, bottom: 572, left: 200, right: 280, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "below", align: "center", gap: 8 },
    );
    expect(flippedAbove.placement).toBe("above");
    expect(flippedAbove.top).toBe(452);

    // Flips above -> below near top edge
    const flippedBelow = computeFallbackPosition(
      { top: 10, bottom: 42, left: 200, right: 280, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "above", align: "center", gap: 8 },
    );
    expect(flippedBelow.placement).toBe("below");
    expect(flippedBelow.top).toBe(50);

    // Flips after -> before near right edge
    const flippedBefore = computeFallbackPosition(
      { top: 200, bottom: 232, left: 700, right: 780, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "after", align: "center", gap: 8 },
    );
    expect(flippedBefore.placement).toBe("before");
    expect(flippedBefore.left).toBe(532);

    // Flips before -> after near left edge
    const flippedAfter = computeFallbackPosition(
      { top: 200, bottom: 232, left: 20, right: 100, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "before", align: "center", gap: 8 },
    );
    expect(flippedAfter.placement).toBe("after");
    expect(flippedAfter.left).toBe(108);

    // Start-aligned menu flips horizontally when overflowing right edge
    const startAligned = computeFallbackPosition(
      { top: 100, bottom: 132, left: 700, right: 780, width: 80, height: 32 },
      floating,
      viewport,
      { placement: "below", align: "start", gap: 4 },
    );
    expect(startAligned).toEqual({ top: 136, left: 620, placement: "below" });
  });

  it("syncs internal anchor names without mutating an external trigger's anchor-name", () => {
    const internal = document.createElement("span");
    const external = document.createElement("button");
    external.style.setProperty("anchor-name", "--author-owned");
    const floating = document.createElement("div");

    syncAnchorNames({
      internalAnchor: internal,
      externalAnchor: null,
      floating,
      anchorName: "--violet-popover-anchor-1",
    });
    expect(internal.style.getPropertyValue("anchor-name")).toBe("--violet-popover-anchor-1");
    expect(floating.style.getPropertyValue("position-anchor")).toBe("--violet-popover-anchor-1");

    // Switch to external anchor: clears internal anchor and position-anchor, preserves external author anchor-name.
    syncAnchorNames({
      internalAnchor: internal,
      externalAnchor: external,
      floating,
      anchorName: "--violet-popover-anchor-1",
    });
    expect(internal.style.getPropertyValue("anchor-name")).toBe("");
    expect(floating.style.getPropertyValue("position-anchor")).toBe("");
    expect(external.style.getPropertyValue("anchor-name")).toBe("--author-owned");

    // clearAnchorName removes only a matching name.
    clearAnchorName(external, "--violet-popover-anchor-99");
    expect(external.style.getPropertyValue("anchor-name")).toBe("--author-owned");
    clearAnchorName(external, "--author-owned");
    expect(external.style.getPropertyValue("anchor-name")).toBe("");
  });

  it("resolves CSS length values including leading-decimal rem, calc, absolute units, and 0px", () => {
    const host = document.createElement("div");
    host.style.fontSize = "20px";
    document.body.append(host);

    expect(resolveCssLengthPx("", host, 8)).toBe(8);
    expect(resolveCssLengthPx("not-a-length", host, 8)).toBe(8);
    expect(resolveCssLengthPx("0px", host, 8)).toBe(0);
    expect(resolveCssLengthPx("0", host, 8)).toBe(0);
    const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    expect(resolveCssLengthPx("0.5rem", host, 8)).toBeCloseTo(rootPx * 0.5, 1);
    expect(resolveCssLengthPx(".5rem", host, 8)).toBeCloseTo(rootPx * 0.5, 1);
    expect(resolveCssLengthPx("1rem", host, 8)).toBeCloseTo(rootPx, 1);
    expect(resolveCssLengthPx("calc(0.5rem + 2px)", host, 8)).toBeCloseTo(rootPx * 0.5 + 2, 1);
    expect(resolveCssLengthPx("1.5em", host, 8)).toBeCloseTo(30, 1);
    expect(resolveCssLengthPx("1in", host, 8)).toBeCloseTo(96, 1);
    expect(resolveCssLengthPx("12px", host, 8)).toBe(12);
  });

  it("positions floating elements via FallbackPositionController and clears on stop", () => {
    const anchor = document.createElement("button");
    anchor.style.position = "fixed";
    anchor.style.top = "120px";
    anchor.style.left = "140px";
    anchor.style.width = "80px";
    anchor.style.height = "30px";

    const floating = document.createElement("div");
    floating.style.width = "120px";
    floating.style.height = "40px";

    document.body.append(anchor, floating);

    const controller = new FallbackPositionController();
    controller.start(
      () => anchor,
      () => floating,
      () => ({ placement: "below", align: "center", gap: 8 }),
      true,
    );

    expect(floating.style.position).toBe("fixed");
    expect(floating.style.top).toBe("158px");
    expect(floating.style.left).toBe("120px");

    const result = positionFloatingFallback(anchor, floating, { placement: "above", gap: 8 });
    expect(result.placement).toBe("above");
    expect(floating.style.top).toBe("72px");

    controller.stop(floating);
    expect(floating.style.top).toBe("");
    expect(floating.style.left).toBe("");
    clearFallbackPosition(null);
  });

  it("positions and flips floating elements against an iframe viewport", async () => {
    const frame = document.createElement("iframe");
    frame.style.width = "220px";
    frame.style.height = "160px";
    frame.style.border = "0";
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    frame.srcdoc = "<!doctype html><html><body style='margin:0'></body></html>";
    document.body.append(frame);
    await loaded;

    const frameDoc = frame.contentDocument!;
    const anchor = frameDoc.createElement("button");
    anchor.style.position = "fixed";
    anchor.style.top = "120px";
    anchor.style.left = "150px";
    anchor.style.width = "60px";
    anchor.style.height = "24px";

    const floating = frameDoc.createElement("div");
    floating.style.width = "100px";
    floating.style.height = "60px";

    frameDoc.body.append(anchor, floating);

    const result = positionFloatingFallback(anchor, floating, {
      placement: "below",
      align: "start",
      gap: 8,
      margin: 8,
    });

    // In a 220x160 iframe, placing below (top 152 + 60 = 212) overflows 160px, so it flips above.
    expect(result.placement).toBe("above");
    expect(result.top).toBe(52);
    expect(floating.style.top).toBe("52px");
    // Clamped inside the 220px iframe width (max left = 220 - 100 - 8 = 112).
    expect(result.left).toBeLessThanOrEqual(112);
  });

  it("tracks iframe scroll, resize, and animation frames in FallbackPositionController", async () => {
    const frame = document.createElement("iframe");
    frame.style.width = "220px";
    frame.style.height = "160px";
    frame.style.border = "0";
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    frame.srcdoc = "<!doctype html><html><body style='margin:0;height:600px'></body></html>";
    document.body.append(frame);
    await loaded;

    const frameDoc = frame.contentDocument!;
    const frameWindow = frame.contentWindow as Window & typeof globalThis;

    const anchor = frameDoc.createElement("button");
    anchor.style.position = "absolute";
    anchor.style.top = "120px";
    anchor.style.left = "20px";
    anchor.style.width = "60px";
    anchor.style.height = "24px";

    const floating = frameDoc.createElement("div");
    floating.style.width = "100px";
    floating.style.height = "60px";

    frameDoc.body.append(anchor, floating);

    const rafSpy = vi.spyOn(frameWindow, "requestAnimationFrame");
    const cafSpy = vi.spyOn(frameWindow, "cancelAnimationFrame");

    const controller = new FallbackPositionController();
    controller.start(
      () => anchor,
      () => floating,
      () => ({ placement: "below", align: "start", gap: 8, margin: 8 }),
      true,
    );

    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(floating.style.top).toBe("52px");

    // Stop immediately cancels the iframe's pending animation frame.
    controller.stop(floating);
    expect(cafSpy).toHaveBeenCalledTimes(1);

    // Restart and verify iframe scroll and resize listeners reposition the floating element.
    controller.start(
      () => anchor,
      () => floating,
      () => ({ placement: "below", align: "start", gap: 8, margin: 8 }),
      true,
    );
    expect(floating.style.top).toBe("52px");

    // Scrolling the iframe moves the anchor to top=30px, flipping from above (52px) to below (62px).
    frameWindow.scrollTo(0, 90);
    frameWindow.dispatchEvent(new frameWindow.Event("scroll"));
    expect(floating.style.top).toBe("62px");

    // Scroll back to 0 so anchor is at top=120 again, then grow the iframe so below fits (152px).
    frameWindow.scrollTo(0, 0);
    frameWindow.dispatchEvent(new frameWindow.Event("scroll"));
    expect(floating.style.top).toBe("52px");
    frame.style.height = "300px";
    // Force layout flush and trigger iframe resize.
    expect(frameWindow.innerHeight).toBe(300);
    frameWindow.dispatchEvent(new frameWindow.Event("resize"));
    expect(floating.style.top).toBe("152px");

    // Scroll inside the 300px iframe moves anchor up by 40px -> top moves from 152px to 112px.
    frameWindow.scrollTo(0, 40);
    frameWindow.dispatchEvent(new frameWindow.Event("scroll"));
    expect(floating.style.top).toBe("112px");

    controller.stop(floating);
    expect(floating.style.top).toBe("");

    // Restarting in the parent window verifies iframe scroll/resize listeners were actually detached.
    const parentAnchor = document.createElement("button");
    parentAnchor.style.position = "fixed";
    parentAnchor.style.top = "80px";
    parentAnchor.style.left = "20px";
    parentAnchor.style.width = "60px";
    parentAnchor.style.height = "24px";

    const parentFloating = document.createElement("div");
    parentFloating.style.width = "100px";
    parentFloating.style.height = "40px";
    document.body.append(parentAnchor, parentFloating);

    controller.start(
      () => parentAnchor,
      () => parentFloating,
      () => ({ placement: "below", align: "start", gap: 8, margin: 8 }),
      true,
    );
    expect(parentFloating.style.top).toBe("112px");

    parentAnchor.style.top = "120px";
    frameWindow.dispatchEvent(new frameWindow.Event("scroll"));
    frameWindow.dispatchEvent(new frameWindow.Event("resize"));
    expect(parentFloating.style.top).toBe("112px");

    window.dispatchEvent(new Event("scroll"));
    expect(parentFloating.style.top).toBe("152px");
    controller.stop(parentFloating);

    rafSpy.mockRestore();
    cafSpy.mockRestore();
  });

  it("resolves CSS lengths with the iframe window's getComputedStyle", async () => {
    const frame = document.createElement("iframe");
    frame.style.width = "220px";
    frame.style.height = "160px";
    frame.style.border = "0";
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    frame.srcdoc =
      "<!doctype html><html style='font-size:24px'><body style='margin:0'></body></html>";
    document.body.append(frame);
    await loaded;

    const frameDoc = frame.contentDocument!;
    const frameWindow = frame.contentWindow as Window & typeof globalThis;
    const connected = frameDoc.createElement("div");
    connected.style.fontSize = "20px";
    frameDoc.body.append(connected);

    const disconnected = frameDoc.createElement("div");
    disconnected.style.fontSize = "20px";

    const computedStyleSpy = vi.spyOn(frameWindow, "getComputedStyle");

    expect(resolveCssLengthPx("0.5rem", connected, 8)).toBeCloseTo(12, 1);
    expect(resolveCssLengthPx("1.5em", connected, 8)).toBeCloseTo(30, 1);
    expect(resolveCssLengthPx("10vw", connected, 8)).toBeCloseTo(22, 1);
    expect(resolveCssLengthPx("0.5rem", disconnected, 8)).toBeCloseTo(12, 1);
    expect(resolveCssLengthPx("1.5em", disconnected, 8)).toBeCloseTo(24, 1);
    expect(computedStyleSpy).toHaveBeenCalledTimes(5);

    computedStyleSpy.mockRestore();
  });
});
