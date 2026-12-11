/**
 * In-app confirmation dialog. Replaces `window.confirm`, which shows a native message box (with
 * the system sound on Windows) and is not implemented by every system webview.
 */
export interface ConfirmRequest {
  message: string;
  confirmLabel: string;
  resolve: (ok: boolean) => void;
}

let showRequest: ((r: ConfirmRequest) => void) | null = null;

/** Called by `ConfirmHost`; returns the unregister function. */
export function registerConfirmHost(show: (r: ConfirmRequest) => void): () => void {
  showRequest = show;
  return () => {
    showRequest = null;
  };
}

/** Asks the user to confirm; the first paragraph of `message` is the title. */
export function confirmAction(message: string, confirmLabel = "OK"): Promise<boolean> {
  return new Promise((resolve) => {
    if (!showRequest) {
      resolve(false);
      return;
    }
    showRequest({ message, confirmLabel, resolve });
  });
}
