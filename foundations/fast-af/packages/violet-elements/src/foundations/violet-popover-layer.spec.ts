import { afterEach, describe, expect, it } from "vitest";

import { findEnclosingDialog, isDialogOpen, observeEnclosingDialog } from "./violet-popover-layer";

async function mountIframe(bodyHtml = ""): Promise<{
  frame: HTMLIFrameElement;
  frameDoc: Document;
  frameWindow: Window;
}> {
  const frame = document.createElement("iframe");
  const loaded = new Promise<void>((resolve) =>
    frame.addEventListener("load", () => resolve(), { once: true }),
  );
  frame.srcdoc = `<!doctype html><html><body>${bodyHtml}</body></html>`;
  document.body.append(frame);
  await loaded;
  return {
    frame,
    frameDoc: frame.contentDocument!,
    frameWindow: frame.contentWindow!,
  };
}

describe("violet-popover-layer", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("finds enclosing native <dialog> and <violet-dialog> across shadow boundaries in an iframe", async () => {
    const { frameDoc } = await mountIframe();

    const nativeDialog = frameDoc.createElement("dialog");
    const shadowHost = frameDoc.createElement("div");
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const innerButton = frameDoc.createElement("button");
    shadowRoot.append(innerButton);
    nativeDialog.append(shadowHost);
    frameDoc.body.append(nativeDialog);

    expect(findEnclosingDialog(innerButton)).toBe(nativeDialog);

    const violetDialog = frameDoc.createElement("violet-dialog");
    const dialogChild = frameDoc.createElement("button");
    violetDialog.append(dialogChild);
    frameDoc.body.append(violetDialog);

    expect(findEnclosingDialog(dialogChild)).toBe(violetDialog);

    const outsideButton = frameDoc.createElement("button");
    frameDoc.body.append(outsideButton);
    expect(findEnclosingDialog(outsideButton)).toBeNull();
  });

  it("reads open state from iframe <dialog> and shadow-nested <violet-dialog>", async () => {
    const { frameDoc } = await mountIframe();

    const nativeDialog = frameDoc.createElement("dialog");
    frameDoc.body.append(nativeDialog);
    expect(isDialogOpen(nativeDialog)).toBe(false);
    nativeDialog.showModal();
    expect(isDialogOpen(nativeDialog)).toBe(true);
    nativeDialog.close();
    expect(isDialogOpen(nativeDialog)).toBe(false);

    const violetDialog = frameDoc.createElement("violet-dialog");
    const shadowRoot = violetDialog.attachShadow({ mode: "open" });
    const innerDialog = frameDoc.createElement("dialog");
    shadowRoot.append(innerDialog);
    frameDoc.body.append(violetDialog);

    // Host has no `open` attribute yet, so only recognizing the iframe's inner <dialog> detects it.
    expect(isDialogOpen(violetDialog)).toBe(false);
    innerDialog.showModal();
    expect(isDialogOpen(violetDialog)).toBe(true);
    innerDialog.close();
    expect(isDialogOpen(violetDialog)).toBe(false);

    // Host `open` attribute while inner <dialog> is closed still reports inner <dialog>.open (false).
    violetDialog.setAttribute("open", "");
    expect(isDialogOpen(violetDialog)).toBe(false);
  });

  it("observes open/close transitions on an iframe <violet-dialog>'s inner <dialog>", async () => {
    const { frameDoc } = await mountIframe();

    const violetDialog = frameDoc.createElement("violet-dialog");
    const shadowRoot = violetDialog.attachShadow({ mode: "open" });
    const innerDialog = frameDoc.createElement("dialog");
    shadowRoot.append(innerDialog);
    frameDoc.body.append(violetDialog);

    const states: boolean[] = [];
    const stop = observeEnclosingDialog(violetDialog, (open) => {
      states.push(open);
    });

    innerDialog.showModal();
    await Promise.resolve();
    innerDialog.close();
    await Promise.resolve();

    expect(states).toEqual([true, false]);

    stop();
    innerDialog.showModal();
    await Promise.resolve();
    expect(states).toEqual([true, false]);
  });
});
