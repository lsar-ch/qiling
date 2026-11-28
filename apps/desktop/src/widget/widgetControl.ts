import type { ExpressionEmotion, WidgetState } from "../api";
import type { ActionTrigger } from "./actions";

/**
 * 挂件交互锁的单一真源。
 *
 * 输入框激活（独立的 composer 窗口）期间必须同时锁住自动游走和舞台拖拽，
 * 且舞台点击不能再借 activateStage() 关掉输入框——否则 inputOpen 一被清掉，
 * useAnimalMobility 的 paused 就会失效，角色立刻恢复游走。
 */
export interface InteractionLockInput {
  inputOpen: boolean;
  ctxMenuOpen: boolean;
  dragging: boolean;
}

export interface InteractionLock {
  /** 输入或菜单处于激活态。 */
  locked: boolean;
  /** 传给 useAnimalMobility.paused；dragging 由 mobility 自己再判一次。 */
  autoWanderPaused: boolean;
  /** 舞台 pointerdown 不得进入拖拽流程。 */
  stageDragBlocked: boolean;
  /** 舞台 click 不得夺取激活态或关闭输入框。 */
  stageClickIgnored: boolean;
}

export function resolveInteractionLock({
  inputOpen,
  ctxMenuOpen,
  dragging,
}: InteractionLockInput): InteractionLock {
  const locked = inputOpen || ctxMenuOpen;
  return {
    locked,
    autoWanderPaused: locked || dragging,
    stageDragBlocked: inputOpen,
    stageClickIgnored: inputOpen,
  };
}

/** 输入窗口打开时只保留聆听/思考/安静待机，其余 trigger 一律降为 idle。 */
export const QUIET_INPUT_TRIGGERS: ReadonlySet<ActionTrigger> = new Set([
  "idle",
  "listening",
  "thinking",
]);

export function quietTriggerForInput(
  trigger: ActionTrigger,
  inputOpen: boolean,
): ActionTrigger {
  return inputOpen && !QUIET_INPUT_TRIGGERS.has(trigger) ? "idle" : trigger;
}

/** 输入态忽略舞台与触摸区的 hover/click 反馈。 */
export function stageFeedbackAllowed(
  inputOpen: boolean,
  trigger: ActionTrigger,
): boolean {
  return !(inputOpen && (trigger === "hover" || trigger === "click"));
}

/** 请求失败统一走 error 情绪：triggerFor(state, "error") → "error" → batch_idle1。 */
export const REQUEST_FAILURE_EMOTION: ExpressionEmotion = "error";

export function requestFailureFeedback(
  error: unknown,
  fallback = "回复失败",
): { bubble: string; emotion: ExpressionEmotion } {
  const detail =
    error instanceof Error
      ? error.message
      : typeof error === "string" && error.trim()
        ? error
        : "";
  return {
    bubble: detail ? `${fallback}：${detail}` : fallback,
    emotion: REQUEST_FAILURE_EMOTION,
  };
}

/** 与动作表完全一致的 11 个可手动触发状态（actions.ts demo 的同款清单）。 */
export const QILING_DEBUG_STATES = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "executing",
  "awaiting_approval",
  "success",
  "error",
  "click",
  "project",
  "hover",
] as const;

export type QilingDebugState = (typeof QILING_DEBUG_STATES)[number];

export interface DebugStateEffect {
  widgetState?: WidgetState;
  emotion?: ExpressionEmotion;
  trigger: ActionTrigger;
  oneShot?: "click" | "hover";
}

const DEBUG_EFFECTS: Record<QilingDebugState, DebugStateEffect> = {
  idle: { widgetState: "idle", emotion: "neutral", trigger: "idle" },
  listening: { widgetState: "listening", emotion: "attentive", trigger: "listening" },
  thinking: { widgetState: "thinking", emotion: "thinking", trigger: "thinking" },
  speaking: { widgetState: "speaking", emotion: "neutral", trigger: "speaking" },
  executing: { widgetState: "executing", emotion: "neutral", trigger: "executing" },
  awaiting_approval: {
    widgetState: "awaiting_approval",
    emotion: "confused",
    trigger: "awaiting_approval",
  },
  success: { widgetState: "completed", emotion: "success", trigger: "success" },
  // error 不改 state：只挂 error 情绪即可让 triggerFor 选中 error 动作。
  error: { emotion: "error", trigger: "error" },
  click: { trigger: "click", oneShot: "click" },
  project: { trigger: "project" },
  hover: { trigger: "hover", oneShot: "hover" },
};

export const DEBUG_RESET_EFFECT: {
  widgetState: WidgetState;
  emotion: ExpressionEmotion;
  trigger: ActionTrigger;
} = { widgetState: "idle", emotion: "neutral", trigger: "idle" };

export function isQilingDebugState(value: unknown): value is QilingDebugState {
  return (
    typeof value === "string" &&
    (QILING_DEBUG_STATES as readonly string[]).includes(value)
  );
}

export function debugStateEffect(state: QilingDebugState): DebugStateEffect {
  return DEBUG_EFFECTS[state];
}
