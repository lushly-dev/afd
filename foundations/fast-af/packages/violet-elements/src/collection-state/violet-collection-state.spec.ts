import { afterEach, describe, expect, it, vi } from "vitest";

import "./violet-collection-state.define";
import type { VioletCollectionState } from "./violet-collection-state";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderRegion(attrs = ""): Promise<VioletCollectionState> {
  document.body.innerHTML = `<violet-collection-state ${attrs}><ul aria-label="Greetings"><li>Ada</li></ul></violet-collection-state>`;
  await customElements.whenDefined("violet-collection-state");
  await settle();
  return document.querySelector("violet-collection-state") as VioletCollectionState;
}

function part(region: VioletCollectionState, name: string): HTMLElement | null {
  return region.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) ?? null;
}

describe("violet-collection-state", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("defaults to ready and shows the slotted content", async () => {
    const region = await renderRegion();
    expect(region.state).toBe("ready");
    expect(part(region, "content")?.hidden).toBe(false);
    expect(part(region, "loading")).toBeNull();
    expect(part(region, "empty")).toBeNull();
    expect(part(region, "error")).toBeNull();
  });

  it("treats an unknown state as ready", async () => {
    const region = await renderRegion('state="sideways"');
    expect(region.current).toBe("ready");
    expect(part(region, "content")?.hidden).toBe(false);
  });

  it("keeps one status region outside the empty state, holding the loading label only while loading", async () => {
    const region = await renderRegion('state="ready" loading-label="Loading greetings"');
    const status = part(region, "status");
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent?.trim()).toBe("");

    region.state = "loading";
    await settle();
    expect(part(region, "status")).toBe(status);
    expect(status?.textContent?.trim()).toBe("Loading greetings");
    expect(part(region, "loading")?.querySelector("violet-skeleton")).not.toBeNull();
    expect(part(region, "content")?.hidden).toBe(true);

    region.state = "error";
    await settle();
    expect(part(region, "status")).toBe(status);
    expect(status?.textContent?.trim()).toBe("");

    region.state = "empty";
    await settle();
    expect(part(region, "status")).toBeNull();
  });

  it("shows the empty state as plain text, never an alert", async () => {
    const region = await renderRegion(
      'state="empty" empty-heading="No greetings" empty-message="None yet."',
    );
    const empty = part(region, "empty");
    expect(empty?.hasAttribute("role")).toBe(false);
    const state = empty?.querySelector("violet-empty-state");
    expect(state?.getAttribute("heading")).toBe("No greetings");
    expect(state?.getAttribute("message")).toBe("None yet.");
    expect(region.shadowRoot?.querySelector("violet-error-notice")).toBeNull();
    expect(part(region, "content")?.hidden).toBe(true);
  });

  it("shows the error state as an error notice and forwards retry once", async () => {
    const region = await renderRegion(
      'state="error" error-message="Could not load." suggestion="Retry." retryable retry-label="Try again"',
    );
    const notice = part(region, "error");
    expect(notice?.tagName.toLowerCase()).toBe("violet-error-notice");
    expect(notice?.getAttribute("message")).toBe("Could not load.");
    expect(notice?.getAttribute("suggestion")).toBe("Retry.");
    expect(notice?.hasAttribute("retryable")).toBe(true);

    const onRetry = vi.fn();
    const onBodyRetry = vi.fn();
    region.addEventListener("retry", onRetry);
    document.body.addEventListener("retry", onBodyRetry);
    notice?.shadowRoot?.querySelector<HTMLElement>('[part="retry-button"]')?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onBodyRetry).toHaveBeenCalledTimes(1);
    document.body.removeEventListener("retry", onBodyRetry);
  });

  it("passes busy and retry-label to the notice, which then holds back retry", async () => {
    const region = await renderRegion(
      'state="error" error-message="Could not load." retryable busy retry-label="Try again"',
    );
    const notice = part(region, "error");
    expect(notice?.hasAttribute("busy")).toBe(true);
    const button = notice?.shadowRoot?.querySelector<HTMLElement>('[part="retry-button"]');
    expect(button?.textContent?.trim()).toBe("Try again");
    const onRetry = vi.fn();
    region.addEventListener("retry", onRetry);
    button?.click();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("shows slotted empty content in place of the default empty state", async () => {
    document.body.innerHTML = `<violet-collection-state state="empty"><p slot="empty" id="custom">No greetings. <button>Send one</button></p></violet-collection-state>`;
    await customElements.whenDefined("violet-collection-state");
    await settle();
    const region = document.querySelector("violet-collection-state") as VioletCollectionState;
    const slot = part(region, "empty")?.querySelector<HTMLSlotElement>('slot[name="empty"]');
    expect(slot?.assignedElements()).toEqual([document.querySelector("#custom")]);
  });

  it("passes error-heading to the notice", async () => {
    const region = await renderRegion(
      'state="error" error-heading="Greetings are unavailable" error-message="Failed."',
    );
    expect(part(region, "error")?.getAttribute("heading")).toBe("Greetings are unavailable");
  });

  it("moves between states", async () => {
    const region = await renderRegion('state="loading"');
    region.state = "ready";
    await settle();
    expect(part(region, "loading")).toBeNull();
    expect(part(region, "content")?.hidden).toBe(false);
    region.state = "error";
    await settle();
    expect(part(region, "error")).not.toBeNull();
    expect(part(region, "content")?.hidden).toBe(true);
  });
});
