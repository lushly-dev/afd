import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

let violetDialogId = 0;

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        --_dialog-border-width: var(--violet-dialog-border-width, var(--_card-border-width, 1px));
        --_dialog-padding: var(--violet-dialog-padding, var(--_space-md));
        --_dialog-width: var(--violet-dialog-width, 35rem);
        --_dialog-margin: var(--violet-dialog-margin, 2rem);
        --_dialog-max-height: var(--violet-dialog-max-height, 85vh);
        --_dialog-radius: var(--violet-dialog-radius, calc(var(--_radius-lg) + 4px));
        --_dialog-background: var(--violet-dialog-background, var(--_surface-floating));
        --_dialog-shadow: var(--violet-dialog-shadow, var(--_shadow-floating));
        --_dialog-backdrop: var(--violet-dialog-backdrop, rgba(0, 0, 0, 0.4));
        --_dialog-backdrop-off: transparent;
    }

    :host([no-backdrop]) {
        --_dialog-backdrop: transparent;
    }

    :host([padding="none"]) {
        --_dialog-padding: var(--violet-dialog-padding, 0);
    }

    :host([padding="small"]) {
        --_dialog-padding: var(--violet-dialog-padding, var(--_space-sm));
    }

    :host([padding="large"]) {
        --_dialog-padding: var(--violet-dialog-padding, var(--_space-lg));
    }

    dialog {
        box-sizing: border-box;
        flex-direction: column;
        inline-size: var(--_dialog-width);
        max-inline-size: calc(100vw - var(--_dialog-margin));
        max-block-size: min(var(--_dialog-max-height), calc(100vh - var(--_dialog-margin)));
        margin: auto;
        padding: 0;
        /* What floats is its surface and shadow. The edge is kept, clear, for forced colours. */
        border: var(--_dialog-border-width) solid transparent;
        border-radius: var(--_dialog-radius);
        background: var(--_dialog-background);
        box-shadow: var(--_dialog-shadow);
        color: inherit;
        font-family: inherit;
        overflow: hidden;

        /*
         * Opacity only: any \`transform\` (even a transitional one) makes the dialog the containing
         * block of its \`position: fixed\` descendants, so popups slotted into it would be placed
         * against the dialog instead of the viewport while it animates.
         */
        opacity: 0;
        transition:
            opacity var(--_duration-base) var(--_easing-standard),
            display var(--_duration-base) var(--_easing-standard) allow-discrete,
            overlay var(--_duration-base) var(--_easing-standard) allow-discrete;
    }

    /*
     * Only lay the dialog out while it is open. A base \`display\` would override the UA's
     * \`dialog:not([open]) { display: none }\`, leaving a closed dialog rendered (just
     * transparent) with its controls still in the tab order. The \`display ... allow-discrete\`
     * transition above keeps the fade-out.
     */
    dialog[open] {
        display: flex;
        opacity: 1;

        @starting-style {
            opacity: 0;
        }
    }

    /* A dialog that connects already open starts settled rather than fading in from invisible (#1171). */
    dialog[open][data-initial-open] {
        transition: none;

        @starting-style {
            opacity: 1;
        }
    }

    dialog::backdrop {
        background: var(--_dialog-backdrop-off);
        transition:
            background var(--_duration-base) var(--_easing-standard),
            display var(--_duration-base) var(--_easing-standard) allow-discrete,
            overlay var(--_duration-base) var(--_easing-standard) allow-discrete;
    }

    dialog[open]::backdrop {
        background: var(--_dialog-backdrop);

        @starting-style {
            background: var(--_dialog-backdrop-off);
        }
    }

    dialog[open][data-initial-open]::backdrop {
        transition: none;

        @starting-style {
            background: var(--_dialog-backdrop);
        }
    }

    .header {
        display: flex;
        align-items: center;
        gap: var(--_space-sm);
        /* The title runs into the body: no inset under it and no rule, which shows only in forced colours. */
        padding: var(--_dialog-padding) var(--_dialog-padding) 0;
        border-block-end: var(--_dialog-border-width) solid transparent;
    }

    .header[hidden] {
        display: none;
    }

    .title {
        flex: 1;
        font-family: var(--violet-font-family-heading, var(--violet-font-family, var(--violet-font-family-body)));
        font-size: var(--violet-type-heading-section-size, 18px);
        line-height: var(--violet-type-heading-section-line, 24px);
        font-weight: var(--violet-type-heading-section-weight, 600);
        letter-spacing: -0.01em;
        min-inline-size: 0;
    }

    .close-button {
        flex-shrink: 0;
    }

    .close-button[hidden] {
        display: none;
    }

    .body {
        flex: 1;
        padding: var(--_dialog-padding);
        overflow-y: auto;
        font-size: var(--_body-size);
        line-height: var(--_body-line);
    }

    .footer {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--_space-sm);
        padding: var(--_dialog-padding);
        border-block-start: var(--_dialog-border-width) solid var(--_border-subtle);
        /* The actions sit on a band. */
        background: var(--_surface-subtle);
    }

    .footer[hidden] {
        display: none;
    }

    @media (forced-colors: active) {
        /* The surface paints itself; what is slotted into it takes the system colours. */
        dialog {
            forced-color-adjust: none;
            border: var(--_dialog-border-width) solid ButtonText;
            background: Canvas;
            box-shadow: none;
            color: CanvasText;
        }

        slot {
            forced-color-adjust: auto;
        }

        dialog::backdrop {
            background: var(--_dialog-backdrop);
        }

        .header {
            border-block-end-color: ButtonText;
        }

        .footer {
            border-block-start-color: ButtonText;
            background: Canvas;
        }
    }
`;

const template = html<VioletDialog>`
    <dialog
        part="dialog"
        id="${(x) => x.dialogId}"
        aria-labelledby="${(x) => (x.hasTitle ? x.titleId : undefined)}"
        aria-label="${(x) => (x.hasTitle ? undefined : "Dialog")}"
        @close="${(x, c) => x.handleClose(c.event)}"
        @cancel="${(x, c) => x.handleCancel(c.event)}"
    >
        <div class="header" part="header" ?hidden="${(x) => !x.hasTitle && x.noCloseButton}">
            <span class="title" part="title" id="${(x) => x.titleId}">
                <slot name="title" @slotchange="${(x) => x.handleTitleSlotChange()}"></slot>
            </span>
            <violet-icon-button
                class="close-button"
                part="close-button"
                ?hidden="${(x) => x.noCloseButton}"
                appearance="quiet"
                label="Close"
                @click="${(x) => x.requestClose("close-button")}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
        <div class="body" part="body" id="${(x) => x.bodyId}" tabindex="${(x) => (x.bodyScrollable ? "0" : null)}">
            <slot @slotchange="${(x) => x.handleBodySlotChange()}"></slot>
        </div>
        <div class="footer" part="footer" ?hidden="${(x) => !x.hasFooter}">
            <slot name="footer" @slotchange="${(x) => x.handleFooterSlotChange()}"></slot>
        </div>
    </dialog>
`;

/**
 * The focused element, descending through open shadow roots, so focus can be restored to a
 * trigger that lives inside another component's shadow tree.
 */
function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/** Whether `node` is `host` or inside it, crossing shadow roots. */
function composedContains(host: Element, node: Node): boolean {
  let current: Node | null = node;
  while (current) {
    if (current === host) {
      return true;
    }
    const root = current.getRootNode();
    current = current.parentNode ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return false;
}

/**
 * Violet reusable dialog surface.
 *
 * @summary Token-driven dialog built on the native <dialog> element with modal/non-modal/alert types,
 *          CSS open/close animations, header/footer slots, and adjustable padding.
 * @fires open-change - Emitted after the dialog opens or closes. Detail: `{ open }`, with `reason` (`"keyboard"`, `"overlay"` or `"close-button"`) when the change was not a script's write of `open`, `show()` or `hide()`.
 * @fires request-close - Emitted before a person's close. Detail: `{ source }`: `"keyboard"` for Escape, `"overlay"` for a press outside a non-modal dialog, `"close-button"`. Call preventDefault() to cancel.
 * @slot title - Dialog title text, auto-wired to aria-labelledby.
 * @slot - Dialog body content.
 * @slot footer - Action buttons area.
 * @csspart dialog - The native dialog element.
 * @csspart header - Header section wrapper.
 * @csspart title - Title text wrapper.
 * @csspart close-button - The X close button.
 * @csspart body - Body section wrapper.
 * @csspart footer - Footer section wrapper.
 */
export class VioletDialog extends FASTElement {
  @observable
  declare public hasTitle: boolean;

  @observable
  declare public hasFooter: boolean;

  /**
   * True while the body overflows and therefore needs to be a keyboard tab stop.
   */
  declare public bodyScrollable: boolean;

  declare public open: boolean;
  declare public type: string;
  declare public padding: string;
  declare public noCloseButton: boolean;
  declare public noBackdrop: boolean;

  /**
   * Where focus goes when the dialog closes, in place of the element that had focus when it
   * opened. Set it when the control that opened the dialog may have lost focus before the dialog
   * showed, for example after an asynchronous read. A disconnected element falls back to the
   * recorded one.
   *
   * Set it before opening. The dialog then focuses it for a moment just before it shows, so the
   * element receives focus and blur events on open, and every close returns straight to it. Set
   * after opening, it still wins: a close made by `hide()`, `open`, Escape or the close button
   * moves focus in the same task with nothing painted in between, while a close the browser makes
   * on its own (light dismiss, a script calling the native dialog's `close()`) reaches it a task
   * after the browser's own restore.
   */
  public returnFocusTo: HTMLElement | null = null;

  public readonly dialogId: string;
  public readonly titleId: string;
  public readonly bodyId: string;

  #triggerElement: Element | null = null;
  #focusPending = false;
  #closingProgrammatically = false;
  /**
   * Why `open` is about to change: a person's reason, `null` for a script's write, or
   * `undefined` when nothing is pending. Set just before a call that changes `open`, and cleared
   * when `open-change` carries it or the call changed nothing.
   */
  #cause: string | null | undefined = undefined;
  #escapeTimer = 0;
  /** An Escape keydown in this task, so the `cancel` that follows is the keyboard's. */
  #escapePressed = false;
  #bodyObserver: ResizeObserver | null = null;
  #initialOpenFrame = 0;

  public constructor() {
    super();
    this.hasTitle = false;
    this.hasFooter = false;
    this.bodyScrollable = false;
    this.open = false;
    this.type = "modal";
    this.padding = "medium";
    this.noCloseButton = false;
    this.noBackdrop = false;

    const id = violetDialogId;
    violetDialogId += 1;
    this.dialogId = `violet-dialog-${id}`;
    this.titleId = `violet-dialog-title-${id}`;
    this.bodyId = `violet-dialog-body-${id}`;
  }

  public get returnValue(): string {
    return this.#dialogElement?.returnValue ?? "";
  }

  public set returnValue(value: string) {
    const dialog = this.#dialogElement;
    if (dialog) {
      dialog.returnValue = value;
    }
  }

  get #dialogElement(): HTMLDialogElement | null {
    return this.shadowRoot?.querySelector("dialog") ?? null;
  }

  public show(): void {
    this.open = true;
  }

  public hide(returnValue?: string): void {
    const dialog = this.#dialogElement;
    if (dialog && returnValue !== undefined) {
      dialog.returnValue = returnValue;
    }
    this.open = false;
  }

  public openChanged(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    // FAST calls this inside the setter a person's path uses too, so a reason set first stays.
    if (this.#cause === undefined) {
      this.#cause = null;
    }

    if (this.open) {
      this.#openDialog();
    } else {
      this.#closeDialog();
    }
  }

  public typeChanged(): void {
    this.#syncDialogAttributes();
  }

  public connectedCallback(): void {
    super.connectedCallback();

    if (this.open) {
      this.#openDialog(true);
    }
  }

  public disconnectedCallback(): void {
    this.#watchEscape(false);
    this.#cause = undefined;
    this.#clearInitialOpenFrame();
    if (this.#dialogElement) {
      delete this.#dialogElement.dataset.initialOpen;
    }
    this.#bodyObserver?.disconnect();
    this.#bodyObserver = null;
    super.disconnectedCallback();
  }

  public handleClose(_event: Event): void {
    // A close event queued before a reopen in the same task belongs to the earlier opening.
    if (this.#dialogElement?.open) {
      return;
    }

    this.#bodyObserver?.disconnect();
    this.bodyScrollable = false;
    // `open` already false: `#closeDialog` closed it and announced that, once per write.
    if (!this.open) {
      return;
    }

    this.#watchEscape(false);
    // A close the browser made with nothing pending: a second Escape, which Chrome lets close the
    // dialog without `cancel` (no `<form method="dialog">` is inside).
    if (this.#cause === undefined) {
      this.#cause = "keyboard";
    }
    this.#closingProgrammatically = true;
    this.open = false;
    this.#closingProgrammatically = false;
    this.#bodyObserver?.disconnect();
    this.bodyScrollable = false;

    // Before open-change, as on a close the dialog makes itself, so a listener that moves focus
    // elsewhere wins.
    this.#restoreFocus(!this.#focusMovedAway(true));

    this.#announce(false);
  }

  public handleBodySlotChange(): void {
    if (this.open) {
      this.#observeBody();
    }
  }

  /**
   * The browser's close request: Escape, or with `closedby="any"` a press outside a non-modal
   * dialog, which no key precedes.
   */
  public handleCancel(event: Event): void {
    event.preventDefault();
    // Only a non-modal dialog takes a press outside (`closedby="any"`); another close request,
    // such as a back gesture, counts as the keyboard's.
    const outside = !this.#escapePressed && this.#dialogElement?.getAttribute("closedby") === "any";
    this.requestClose(outside ? "overlay" : "keyboard");
  }

  /**
   * Acts as a person: asks to close with `request-close`, and unless it is cancelled closes with
   * `source` as the `reason` of the `open-change` that follows.
   */
  public requestClose(source: "close-button" | "keyboard" | "overlay"): void {
    const event = new CustomEvent("request-close", {
      bubbles: true,
      composed: true,
      cancelable: true,
      detail: { source },
    });

    this.dispatchEvent(event);

    if (!event.defaultPrevented) {
      if (this.open && this.#dialogElement?.open) {
        this.#cause = source;
      }
      this.hide();
    }
  }

  public handleTitleSlotChange(): void {
    const slot = this.shadowRoot?.querySelector('slot[name="title"]') as HTMLSlotElement | null;
    this.hasTitle = (slot?.assignedNodes({ flatten: true }) ?? []).some((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return Boolean(node.textContent?.trim());
      }
      return true;
    });
  }

  public handleFooterSlotChange(): void {
    const slot = this.shadowRoot?.querySelector('slot[name="footer"]') as HTMLSlotElement | null;
    this.hasFooter = (slot?.assignedNodes({ flatten: true }) ?? []).some((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return Boolean(node.textContent?.trim());
      }
      return true;
    });
  }

  #openDialog(initial = false): void {
    const dialog = this.#dialogElement;
    if (!dialog || dialog.open) {
      this.#cause = undefined;
      // Moved while open: it stays open, and disconnecting stopped watching for Escape.
      if (dialog?.open && this.isConnected) {
        this.#watchEscape(true);
      }
      return;
    }

    this.#clearInitialOpenFrame();
    if (initial) {
      dialog.dataset.initialOpen = "";
    } else {
      delete dialog.dataset.initialOpen;
    }

    this.#triggerElement = deepActiveElement();
    this.#focusPending = true;
    // The native dialog restores focus to what had it at showModal(), before any script runs.
    // Hand it the named element so the close goes straight there (#3976).
    const named = this.returnFocusTo;
    if (named?.isConnected && !named.matches(":focus-within")) {
      named.focus({ preventScroll: true });
    }
    this.#syncDialogAttributes();

    if (this.type === "non-modal") {
      dialog.show();
    } else {
      dialog.showModal();
    }

    if (initial) {
      // Keep transitions off until after the first painted frame so an initially open dialog
      // never fades in from opacity 0, then re-enable them for later close animations (#1171).
      this.#initialOpenFrame = requestAnimationFrame(() => {
        this.#initialOpenFrame = requestAnimationFrame(() => {
          this.#initialOpenFrame = 0;
          if (this.isConnected && dialog.open) {
            delete dialog.dataset.initialOpen;
          }
        });
      });
    }

    this.#observeBody();
    this.#watchEscape(true);

    this.#announce(true);
  }

  #closeDialog(): void {
    const dialog = this.#dialogElement;
    this.#clearInitialOpenFrame();
    if (dialog) {
      delete dialog.dataset.initialOpen;
    }
    if (!dialog?.open) {
      // Closed already: `handleClose`, writing `open`, announces with the cause it set. Otherwise
      // the browser closed it and a script's write reached here before its `close` event, which
      // will find `open` false: announce the write now.
      if (!this.#closingProgrammatically) {
        this.#watchEscape(false);
        this.#announce(false);
      }
      return;
    }

    if (!this.#closingProgrammatically) {
      const movedAway = this.#focusMovedAway(false);
      dialog.close();
      // In the same task as the native restore, so focus never paints on the recorded control
      // when the host names another one (#3976).
      this.#restoreFocus(!movedAway);
      // Announced now, while `open` reads false, not at the `close` event a task later, which a
      // reopening in this task would come before.
      this.#watchEscape(false);
      this.#announce(false);
    }
  }

  #announce(open: boolean): void {
    const reason = this.#cause;
    this.#cause = undefined;
    this.$emit("open-change", reason ? { open, reason } : { open });
  }

  #watchEscape(on: boolean): void {
    const document = this.ownerDocument;
    document.removeEventListener("keydown", this.#onKeydown, true);
    window.clearTimeout(this.#escapeTimer);
    this.#escapePressed = false;
    if (on) {
      document.addEventListener("keydown", this.#onKeydown, true);
    }
  }

  /** The browser's `cancel` follows an Escape keydown in the same task. */
  readonly #onKeydown = (event: KeyboardEvent): void => {
    // An Escape that ends an IME composition cancels the composition, not the dialog.
    if (event.key !== "Escape" || event.isComposing) {
      return;
    }
    this.#escapePressed = true;
    window.clearTimeout(this.#escapeTimer);
    this.#escapeTimer = window.setTimeout(() => {
      this.#escapePressed = false;
    });
  };

  /**
   * True when focus already sits on another control outside the dialog, such as the one whose
   * click dismissed a non-modal dialog: closing then leaves it there. After the browser closed the
   * dialog, focus on the recorded element may be the browser's own restore, so it does not count.
   */
  #focusMovedAway(afterBrowserClose: boolean): boolean {
    const active = deepActiveElement();
    if (!active || active === document.body || !active.isConnected) {
      return false;
    }
    const within = (host: Element | null | undefined): boolean =>
      Boolean(host && composedContains(host, active));
    return (
      !within(this) &&
      !(afterBrowserClose && active === this.#triggerElement) &&
      !within(this.returnFocusTo)
    );
  }

  /** Moves focus out of the closed dialog once per opening: to returnFocusTo, else the recorded element. */
  #restoreFocus(move = true): void {
    if (!this.#focusPending) {
      return;
    }
    this.#focusPending = false;
    const trigger = this.#triggerElement;
    this.#triggerElement = null;
    if (!move) {
      return;
    }
    const target = this.returnFocusTo?.isConnected ? this.returnFocusTo : trigger;
    if (target instanceof HTMLElement && target.isConnected) {
      target.focus();
    }
  }

  #clearInitialOpenFrame(): void {
    if (this.#initialOpenFrame) {
      cancelAnimationFrame(this.#initialOpenFrame);
      this.#initialOpenFrame = 0;
    }
  }

  /**
   * Makes the body a tab stop only while it actually overflows, so scrollable content stays
   * keyboard reachable without adding a permanent empty stop.
   */
  #observeBody(): void {
    const body = this.shadowRoot?.querySelector(".body") as HTMLElement | null;
    if (!body) {
      return;
    }

    this.#bodyObserver ??= new ResizeObserver(() => this.#syncBodyScrollable());
    this.#bodyObserver.disconnect();
    this.#bodyObserver.observe(body);

    const slot = body.querySelector("slot") as HTMLSlotElement | null;
    for (const element of slot?.assignedElements({ flatten: true }) ?? []) {
      this.#bodyObserver.observe(element);
    }

    this.#syncBodyScrollable();
  }

  #syncBodyScrollable(): void {
    const body = this.shadowRoot?.querySelector(".body") as HTMLElement | null;
    this.bodyScrollable = Boolean(body && body.scrollHeight > body.clientHeight);
  }

  #syncDialogAttributes(): void {
    const dialog = this.#dialogElement;
    if (!dialog) {
      return;
    }

    if (this.type === "alert") {
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-describedby", this.bodyId);
      dialog.setAttribute("closedby", "closerequest");
    } else if (this.type === "non-modal") {
      dialog.removeAttribute("role");
      dialog.removeAttribute("aria-describedby");
      dialog.setAttribute("closedby", "any");
    } else {
      dialog.removeAttribute("role");
      dialog.removeAttribute("aria-describedby");
      dialog.setAttribute("closedby", "closerequest");
    }
  }
}

export type VioletDialogType = "modal" | "non-modal" | "alert";

observable(VioletDialog.prototype, "bodyScrollable");
attr({ mode: "boolean" })(VioletDialog.prototype, "open");
attr(VioletDialog.prototype, "type");
attr(VioletDialog.prototype, "padding");
attr({ attribute: "no-close-button", mode: "boolean" })(VioletDialog.prototype, "noCloseButton");
attr({ attribute: "no-backdrop", mode: "boolean" })(VioletDialog.prototype, "noBackdrop");

/** The FAST definition of `<violet-dialog>`; `defineVioletDialog` in `./violet-dialog.define` registers it. */
export const violetDialogDefinition = {
  name: "violet-dialog",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
