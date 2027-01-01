import { type FASTElement, Observable, Updates } from "@lushly-dev/fast-element";

/** Make the native host attribute observable to FAST template bindings. */
export function hostAriaLabel(host: HTMLElement): string | null {
  Observable.track(host, "aria-label");
  return host.ariaLabel;
}

/**
 * Describes a form control inside `host`'s shadow root by the host's `aria-describedby`
 * targets followed by the control's active `caption` (its error or supporting text, or
 * multiple internal caption elements such as a file upload's status summary and caption).
 *
 * IDREFs in a host `aria-describedby` cannot cross the shadow boundary, so the ids are
 * resolved in the host's root node and assigned to the control through element reflection
 * (`ariaDescribedByElements`). Without element reflection only same-root internal captions
 * are linked, by an IDREF inside the shadow root; light-DOM targets cannot be referenced then.
 */
export function syncHostDescribedBy(
  host: HTMLElement,
  control: HTMLElement,
  caption: Element | readonly (Element | null)[] | null,
): void {
  const targets: Element[] = [];
  const root = host.getRootNode() as Document | ShadowRoot;

  for (const id of (host.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)) {
    const target = root.getElementById?.(id) ?? null;
    if (target && !targets.includes(target)) {
      targets.push(target);
    }
  }

  const captions = [...new Set([caption].flat())].filter((item) => item !== null);
  for (const item of captions) {
    if (!targets.includes(item)) {
      targets.push(item);
    }
  }

  const hasElementReflection: boolean = "ariaDescribedByElements" in control;
  if (hasElementReflection) {
    control.removeAttribute("aria-describedby");
    control.ariaDescribedByElements = targets.length ? targets : null;
    return;
  }

  const controlRoot = control.getRootNode();
  const ids = captions
    .filter((item) => item.id && item.getRootNode() === controlRoot)
    .map((item) => item.id);
  if (ids.length > 0) {
    control.setAttribute("aria-describedby", ids.join(" "));
  } else {
    control.removeAttribute("aria-describedby");
  }
}

/**
 * Resolves a space-separated list of shadow-root caption ids to live elements in id-list order.
 */
export function resolveShadowCaptions(
  shadowRoot: ShadowRoot | null,
  ids: string | null | undefined,
): Element[] {
  if (!shadowRoot || !ids) {
    return [];
  }

  const elements: Element[] = [];
  for (const id of ids.split(/\s+/).filter(Boolean)) {
    const element = shadowRoot.getElementById(id);
    if (element && !elements.includes(element)) {
      elements.push(element);
    }
  }
  return elements;
}

/**
 * Keeps one or more internal controls' descriptions aligned with the host's `aria-describedby`
 * targets followed by the control's active caption(s), re-syncing on connect, host attribute
 * changes, `focusin` (late targets), and scheduled caption updates.
 */
export class HostDescribedByController {
  readonly #host: FASTElement;
  readonly #resolveControls: () => HTMLElement | readonly (HTMLElement | null)[] | null;
  readonly #resolveCaption: () => Element | readonly (Element | null)[] | null;
  readonly #beforeScheduledSync?: () => void;
  readonly #observer: MutationObserver;
  readonly #handleFocusIn: () => void;
  /** The scheduled pass, or null. `again` asks for one more pass after it. */
  #pending: { again: boolean } | null = null;

  public constructor(
    host: FASTElement,
    resolveControls: () => HTMLElement | readonly (HTMLElement | null)[] | null,
    resolveCaption: () => Element | readonly (Element | null)[] | null,
    beforeScheduledSync?: () => void,
  ) {
    this.#beforeScheduledSync = beforeScheduledSync;
    this.#host = host;
    this.#resolveControls = resolveControls;
    this.#resolveCaption = resolveCaption;
    this.#observer = new MutationObserver((records) => {
      for (const attributeName of new Set(records.map((record) => record.attributeName))) {
        if (attributeName === "aria-label") Observable.notify(host, attributeName);
        else this.schedule();
      }
    });
    this.#handleFocusIn = () => this.sync();
  }

  /** Opt in to label changes only for controls using hostAriaLabel in their template. */
  public connect(...additionalAttributes: "aria-label"[]): void {
    this.#observer.observe(this.#host, {
      attributeFilter: ["aria-describedby", ...additionalAttributes],
    });
    this.#host.addEventListener("focusin", this.#handleFocusIn);
    this.sync();
    this.schedule();
  }

  public disconnect(): void {
    this.#observer.disconnect();
    this.#host.removeEventListener("focusin", this.#handleFocusIn);
    this.#pending = null;
  }

  /**
   * The caption elements render on the next update batch, so the control's description is
   * re-synced once that batch has landed. A call while a pass is pending may come from a caption
   * that renders behind that pass, so any number of them add one more pass after it.
   */
  public schedule(): void {
    if (!this.#host.$fastController.isConnected) {
      return;
    }
    if (this.#pending) {
      this.#pending.again = true;
      return;
    }

    const pass = { again: false };
    this.#pending = pass;
    Updates.enqueue(() => {
      Updates.enqueue(() => {
        // A disconnect abandons this pass, even when the host has reconnected since.
        if (this.#pending !== pass) {
          return;
        }
        // A newly discovered native error shares this pass’s follow-up.
        this.#beforeScheduledSync?.();
        this.#pending = null;
        this.sync();
        if (pass.again) {
          this.schedule();
        }
      });
    });
  }

  public sync(): void {
    const resolved = this.#resolveControls();
    const controls = Array.isArray(resolved) ? resolved : resolved ? [resolved] : [];
    const caption = this.#resolveCaption();
    for (const control of controls) {
      if (control) {
        syncHostDescribedBy(this.#host, control, caption);
      }
    }
  }
}
