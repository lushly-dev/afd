/**
 * Describes a form control inside `host`'s shadow root by the host's `aria-describedby`
 * targets followed by the control's active `caption` (its error or supporting text).
 *
 * IDREFs in a host `aria-describedby` cannot cross the shadow boundary, so the ids are
 * resolved in the host's root node and assigned to the control through element reflection
 * (`ariaDescribedByElements`). Without element reflection only the internal caption is
 * linked, by an IDREF inside the shadow root; light-DOM targets cannot be referenced then.
 */
export function syncHostDescribedBy(
  host: HTMLElement,
  control: HTMLElement,
  caption: Element | null,
): void {
  const targets: Element[] = [];
  const root = host.getRootNode() as Document | ShadowRoot;

  for (const id of (host.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)) {
    const target = root.getElementById?.(id) ?? null;
    if (target && !targets.includes(target)) {
      targets.push(target);
    }
  }

  if (caption) {
    targets.push(caption);
  }

  const hasElementReflection: boolean = "ariaDescribedByElements" in control;
  if (hasElementReflection) {
    control.removeAttribute("aria-describedby");
    control.ariaDescribedByElements = targets.length ? targets : null;
    return;
  }

  if (caption) {
    control.setAttribute("aria-describedby", caption.id);
  } else {
    control.removeAttribute("aria-describedby");
  }
}
