import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    mouseButton(
      action: "down" | "up",
      point: { x: number; y: number },
      clickCount: number,
    ): Promise<void>;
  }
}

/** Presses and releases the left button at a point in the test frame, as click `clickCount`. */
export async function clickAt(point: { x: number; y: number }, clickCount: number): Promise<void> {
  await commands.mouseButton("down", point, clickCount);
  await commands.mouseButton("up", point, clickCount);
}
