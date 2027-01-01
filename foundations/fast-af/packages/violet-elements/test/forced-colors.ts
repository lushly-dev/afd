import { cdp, page } from "vitest/browser";

/**
 * Emulates a forced-colours theme, or restores the media Playwright emulates by default. It goes
 * through the DevTools protocol, which only Chromium offers.
 */
export async function emulateForcedColors(scheme: "light" | "dark" | "none"): Promise<void> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "forced-colors", value: scheme === "none" ? "none" : "active" },
      { name: "prefers-color-scheme", value: scheme === "none" ? "light" : scheme },
    ],
  });
}

/** What a system colour resolves to in the current colour scheme. */
export function systemColor(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = name;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/** The painted colours of an element, as `rgb()` text read at a fraction of its width and height. */
export async function paintedColors(element: Element): Promise<(x: number, y: number) => string> {
  const base64 = await page.elementLocator(element).screenshot({ save: false });
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  context.drawImage(image, 0, 0);
  return (x, y) => {
    const pixel = context.getImageData(
      Math.min(image.width - 1, Math.floor(x * image.width)),
      Math.min(image.height - 1, Math.floor(y * image.height)),
      1,
      1,
    ).data;
    return `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`;
  };
}
