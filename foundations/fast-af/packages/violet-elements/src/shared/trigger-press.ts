/**
 * Tells a `popover="auto"` surface's trigger click that closes it from one that would reopen it.
 *
 * The trigger sits outside the surface and is not its declarative invoker, so a pointer press on
 * it while the surface is open light-dismisses the surface on `pointerup`, before the `click`.
 * Toggling on that click would open it again, and the browser would merge both into one `toggle`
 * from `open` to `open` (#4623). `showPopover({ source })` does not help: it nests popovers but does
 * not exempt the source from light dismiss, and `popovertarget` cannot point into a shadow root.
 */
export class TriggerPress {
  #pressedOpen = false;

  /** The trigger's `pointerdown`: note whether the press begins with the surface open. */
  public down(surface: HTMLElement | null): void {
    this.#pressedOpen = Boolean(surface?.matches(":popover-open"));
  }

  /**
   * The trigger's `click`: whether the press that made it has already closed the surface, so the
   * click must confirm that close rather than toggle. A keyboard's click (`detail` 0) has no press,
   * so a flag left by a press released elsewhere is ignored. Each click consumes the flag.
   */
  public closedBy(event: MouseEvent | undefined, surface: HTMLElement): boolean {
    const pressedOpen = this.#pressedOpen;
    this.#pressedOpen = false;
    return pressedOpen && (event?.detail ?? 0) > 0 && !surface.matches(":popover-open");
  }

  public reset(): void {
    this.#pressedOpen = false;
  }
}
