import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open dialogs, innermost last: only the top one handles keys. */
const stack: symbol[] = [];

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) =>
      el.getClientRects().length > 0 &&
      // Content of a closed <details> still has boxes but cannot take focus.
      !el.closest("details:not([open]) > :not(summary)"),
  );
}

/**
 * Modal dialog keyboard behaviour: moves focus into the dialog when it opens, keeps Tab and
 * Shift+Tab inside it, closes it on Escape (when `onEscape` is given) and gives focus back to
 * the element that had it before.
 */
export function useModal(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  onEscape?: () => void,
): void {
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });

  useEffect(() => {
    const root = ref.current;
    if (!open || !root) {
      return;
    }
    const id = Symbol("modal");
    stack.push(id);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!root.contains(document.activeElement)) {
      (focusables(root)[0] ?? root).focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) {
        return;
      }
      if (e.key === "Escape") {
        if (escapeRef.current) {
          e.preventDefault();
          e.stopPropagation();
          escapeRef.current();
        }
        return;
      }
      if (e.key !== "Tab") {
        return;
      }
      const items = focusables(root);
      const first = items.at(0);
      const last = items.at(-1);
      if (!first || !last) {
        e.preventDefault();
        root.focus();
        return;
      }
      const inside = root.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const i = stack.indexOf(id);
      if (i !== -1) {
        stack.splice(i, 1);
      }
      if (previous?.isConnected) {
        previous.focus();
      }
    };
  }, [open, ref]);
}
