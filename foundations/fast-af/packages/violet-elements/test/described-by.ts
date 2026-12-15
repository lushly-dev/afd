import { expect } from "vitest";
import { type AxNode, findAxDescription, isChromium } from "./ax-tree";

export interface DescribedByHost extends HTMLElement {
  supportingText: string;
  errorText: string;
  invalid: boolean;
  disabled?: boolean;
}

export interface HostDescribedByScenario<T extends DescribedByHost> {
  host: T;
  getControls: (host: T) => HTMLElement[];
  supportingText: string;
  errorText: string;
  /** Internal description elements always kept ahead of the active caption (e.g. file upload summary). */
  getLeadingCaptions?: (host: T) => Element[];
  /** Matcher for the node in Chromium's accessibility tree whose computed description is checked. */
  axMatcher?: (node: AxNode) => boolean;
}

function twoFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

function visibleCaption(
  host: HTMLElement,
  part: "supporting-text" | "error-message",
): HTMLElement | null {
  const el = host.shadowRoot?.querySelector<HTMLElement>(`[part~="${part}"]`) ?? null;
  return el && !el.hidden ? el : null;
}

function expectedAxText(parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
}

/**
 * Verifies the full host `aria-describedby` contract for a Violet form control:
 * host targets come first, followed by any leading internal descriptions and the active
 * error or supporting text, across attribute changes, invalid toggles, caption clearing,
 * attribute removal, and Chromium's accessibility tree.
 */
export async function assertHostDescribedByLifecycle<T extends DescribedByHost>(
  scenario: HostDescribedByScenario<T>,
): Promise<void> {
  const { host, getControls, supportingText, errorText, getLeadingCaptions, axMatcher } = scenario;
  const leading = () => getLeadingCaptions?.(host) ?? [];
  const leadingText = () =>
    leading()
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean);

  host.supportingText = supportingText;
  const firstHint = document.createElement("p");
  firstHint.id = "violet-host-hint-first";
  firstHint.textContent = "Filled by an agent.";
  const secondHint = document.createElement("p");
  secondHint.id = "violet-host-hint-second";
  secondHint.textContent = "Review before saving.";
  document.body.prepend(firstHint, secondHint);
  host.setAttribute("aria-describedby", firstHint.id);
  await twoFrames();

  const supporting = visibleCaption(host, "supporting-text");
  expect(supporting?.textContent?.trim()).toBe(supportingText);
  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      firstHint,
      ...leading(),
      supporting,
    ]);
  }
  if (isChromium && axMatcher) {
    expect(await findAxDescription(axMatcher)).toBe(
      expectedAxText([firstHint.textContent ?? "", ...leadingText(), supportingText]),
    );
  }

  // Invalid + error text replaces supporting text behind the host target.
  host.errorText = errorText;
  host.invalid = true;
  await twoFrames();

  const error = visibleCaption(host, "error-message");
  expect(error?.textContent?.trim()).toBe(errorText);
  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      firstHint,
      ...leading(),
      error,
    ]);
  }
  if (isChromium && axMatcher) {
    expect(await findAxDescription(axMatcher)).toBe(
      expectedAxText([firstHint.textContent ?? "", ...leadingText(), errorText]),
    );
  }

  // Disabling while invalid suppresses the error and restores supporting text.
  if ("disabled" in host) {
    host.disabled = true;
    await twoFrames();

    const disabledSupporting = visibleCaption(host, "supporting-text");
    expect(disabledSupporting?.textContent?.trim()).toBe(supportingText);
    for (const control of getControls(host)) {
      expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
        firstHint,
        ...leading(),
        disabledSupporting,
      ]);
    }

    host.disabled = false;
    await twoFrames();

    const reenabledError = visibleCaption(host, "error-message");
    expect(reenabledError?.textContent?.trim()).toBe(errorText);
    for (const control of getControls(host)) {
      expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
        firstHint,
        ...leading(),
        reenabledError,
      ]);
    }
  }

  // Clearing invalid restores supporting text.
  host.invalid = false;
  await twoFrames();

  const restored = visibleCaption(host, "supporting-text");
  expect(restored?.textContent?.trim()).toBe(supportingText);
  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      firstHint,
      ...leading(),
      restored,
    ]);
  }

  // Changing host aria-describedby updates targets in order ahead of the caption.
  host.setAttribute("aria-describedby", `${secondHint.id} ${firstHint.id}`);
  await twoFrames();

  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      secondHint,
      firstHint,
      ...leading(),
      restored,
    ]);
  }

  // Clearing supporting text leaves only the host targets (and any leading internal summary).
  host.supportingText = "";
  await twoFrames();

  expect(visibleCaption(host, "supporting-text")).toBeNull();
  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      secondHint,
      firstHint,
      ...leading(),
    ]);
  }

  // Removing host aria-describedby leaves no host targets.
  host.removeAttribute("aria-describedby");
  await twoFrames();

  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([...leading()]);
  }
  if (isChromium && axMatcher) {
    const expectedAfterClear = expectedAxText(leadingText());
    expect((await findAxDescription(axMatcher)) ?? "").toBe(expectedAfterClear);
  }
}

/**
 * Verifies that supporting text added after initial connection is re-synced onto the control(s)
 * behind the host's `aria-describedby` targets. A test that only clears and re-adds existing
 * supporting text cannot catch a missing `supportingTextChanged` hook.
 */
export async function assertLateSupportingTextDescribedBy<T extends DescribedByHost>(
  createHost: () => T,
  options: {
    getControls: (host: T) => HTMLElement[];
    supportingText: string;
    getLeadingCaptions?: (host: T) => Element[];
    axMatcher?: (node: AxNode) => boolean;
  },
): Promise<void> {
  const { getControls, supportingText, getLeadingCaptions, axMatcher } = options;
  document.body.innerHTML = "";
  const hostHint = document.createElement("p");
  hostHint.id = "violet-late-host-hint";
  hostHint.textContent = "Filled by an agent.";
  document.body.append(hostHint);

  const host = createHost();
  host.setAttribute("aria-describedby", hostHint.id);
  document.body.append(host);
  await twoFrames();

  const leading = () => getLeadingCaptions?.(host) ?? [];
  const leadingText = () =>
    leading()
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean);

  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([hostHint, ...leading()]);
  }

  host.supportingText = supportingText;
  await twoFrames();

  const supporting = visibleCaption(host, "supporting-text");
  expect(supporting?.textContent?.trim()).toBe(supportingText);
  for (const control of getControls(host)) {
    expect(Array.from(control.ariaDescribedByElements ?? [])).toEqual([
      hostHint,
      ...leading(),
      supporting,
    ]);
  }
  if (isChromium && axMatcher) {
    expect(await findAxDescription(axMatcher)).toBe(
      expectedAxText([hostHint.textContent ?? "", ...leadingText(), supportingText]),
    );
  }
}
