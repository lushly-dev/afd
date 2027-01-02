const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1;
}

function isHtmlElementNode(node: Node): node is HTMLElement {
  return isElementNode(node) && node.namespaceURI === HTML_NAMESPACE;
}

function isShadowRootNode(node: Node): node is ShadowRoot {
  return node.nodeType === 11 && "host" in node;
}

function isNativeDialog(node: Element | null | undefined): node is HTMLDialogElement {
  if (!node) {
    return false;
  }
  return (
    node.nodeType === 1 &&
    node.localName === "dialog" &&
    node.namespaceURI === HTML_NAMESPACE &&
    typeof (node as HTMLDialogElement).open === "boolean"
  );
}

/**
 * Walks up through shadow boundaries to find the nearest enclosing `<dialog>` or `<violet-dialog>`.
 */
export function findEnclosingDialog(element: Element): HTMLElement | null {
  let current: Node | null = element.parentNode;
  while (current) {
    if (isElementNode(current)) {
      if (
        isHtmlElementNode(current) &&
        (current.localName === "dialog" || current.localName === "violet-dialog")
      ) {
        return current;
      }
      current = current.parentNode;
    } else if (isShadowRootNode(current)) {
      current = current.host;
    } else {
      break;
    }
  }
  return null;
}

/**
 * Reports whether an enclosing `<dialog>` or `<violet-dialog>` is currently open.
 */
export function isDialogOpen(dialog: HTMLElement): boolean {
  if (isNativeDialog(dialog)) {
    return dialog.open;
  }
  const inner = dialog.shadowRoot?.querySelector("dialog");
  if (isNativeDialog(inner)) {
    return inner.open;
  }
  return dialog.hasAttribute("open");
}

/**
 * Promotes a `popover="manual"` panel into the top layer. When `repromote` is true and the panel
 * is already open, hides and re-shows it so it stacks above an enclosing modal dialog that entered
 * the top layer after it.
 */
export function showManualPopover(panel: HTMLElement, repromote = false): void {
  panel.hidden = false;
  if (!panel.isConnected || typeof panel.showPopover !== "function") {
    return;
  }
  if (panel.matches(":popover-open")) {
    if (!repromote) {
      return;
    }
    panel.hidePopover();
  }
  panel.showPopover();
}

export function hideManualPopover(panel: HTMLElement): void {
  if (typeof panel.hidePopover === "function" && panel.matches(":popover-open")) {
    panel.hidePopover();
  }
  panel.hidden = true;
}

/**
 * Watches an enclosing `<dialog>` or `<violet-dialog>` for open/close transitions so an open
 * manual popover stays hidden while its dialog is closed and is promoted above the modal dialog
 * once that dialog opens.
 */
export function observeEnclosingDialog(
  dialog: HTMLElement,
  onStateChange: (open: boolean) => void,
): () => void {
  let lastOpen = isDialogOpen(dialog);
  const notify = (): void => {
    const nextOpen = isDialogOpen(dialog);
    if (nextOpen !== lastOpen) {
      lastOpen = nextOpen;
      onStateChange(nextOpen);
    }
  };

  const ObserverCtor = dialog.ownerDocument?.defaultView?.MutationObserver ?? MutationObserver;
  const observer = new ObserverCtor(notify);
  observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  const inner = dialog.shadowRoot?.querySelector("dialog");
  if (isNativeDialog(inner)) {
    observer.observe(inner, { attributes: true, attributeFilter: ["open"] });
  }

  const onOpenChange = (event: Event): void => {
    if (event.target === dialog) {
      // violet-dialog fires open-change synchronously after showModal() / close().
      // Always re-sync on open so a late-upgraded <violet-dialog open> never covers the panel.
      const nextOpen = isDialogOpen(dialog);
      lastOpen = nextOpen;
      onStateChange(nextOpen);
    }
  };
  dialog.addEventListener("open-change", onOpenChange);

  return () => {
    observer.disconnect();
    dialog.removeEventListener("open-change", onOpenChange);
  };
}
