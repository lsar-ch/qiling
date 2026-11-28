export type ComposerView = {
  visible: boolean; openToken: number; mode: "input" | "menu"; connected: boolean; busy: boolean;
  autoHide: boolean; scale: number; review: boolean; reviewEnabled: boolean;
  session: string; version: number;
};
export type ComposerRequest = { requestId: string; action: string; text?: string; value?: number };
export type ComposerAck = { requestId: string; accepted: boolean; clearDraft: boolean };
/** 窗口失焦后的轻防抖：快速切回窗口不关闭，组字态直接放弃本次关闭。 */
export const FOCUS_LOSS_DEBOUNCE_MS = 200;
/** compositionend 后仍视为组字态的余量，复用 IME Enter/Escape 的 40ms 规则。 */
export const FOCUS_LOSS_IME_GRACE_MS = 40;

export function compositionActive(local: boolean, native: boolean | undefined, keyCode: number, endedRecently = false): boolean {
  return local || native === true || keyCode === 229 || endedRecently;
}

/** 失焦关闭必须避开正在组字 / 刚结束组字的窗口，避免打断输入法候选。 */
export function focusLossCloseAllowed(composing: boolean, endedRecently: boolean): boolean {
  return !compositionActive(composing, false, 0, endedRecently);
}
export function draftAfterAck(draft: string, submitted: string, ack: ComposerAck): string {
  return ack.accepted && ack.clearDraft && draft === submitted ? "" : draft;
}
export function newerView(current: ComposerView, next: ComposerView): ComposerView {
  return next.version >= current.version ? next : current;
}
