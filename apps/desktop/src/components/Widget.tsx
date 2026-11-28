import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  apiVoiceIntent,
  connectEvents,
  eventToState,
  fetchActivePersonaAsset,
  fetchPersonaAssetManifest,
  fetchVoiceStatus,
  acquireVoiceLease,
  personaAssetUrl,
  releaseVoiceLease,
  recognizeSpeech,
  SERVICE_BASE,
  streamChat,
  synthesizeSpeechStream,
  type ExpressionEmotion,
  type ExpressionEvent,
  type InteractionKind,
  type MotionFamily,
  type PersonaAssetMetrics,
  type PersonaLayer,
  type PersonaSpriteSheet,
  type PersonaPresentation,
  type VoiceEndpointStatus,
  type WsMessage,
  type WidgetState,
} from "../api";
import {
  startAlwaysListener,
  type AlwaysListener,
  type AlwaysListenSegment,
} from "../voiceCapture";
import defaultMascotArt from "../assets/personas/default/main.png";
import { lipSyncBus } from "../widget/lipSync";
import {
  pickAction,
  triggerFor,
  smoothTransition,
  TRANSITION_MS,
  setMotionOverrides,
  type ActionSelection,
  type ActionTrigger,
} from "../widget/actions";
import { attachMouseFollow, detachMouseFollow } from "../widget/mouseFollow";
import { attachBeatDetect, detachBeatDetect } from "../widget/beatDetect";
import { useAnimalMobility } from "../widget/useAnimalMobility";
import { stageFacingForInput } from "../widget/animalFacing";
import { bubbleHeightForWindow, widgetHeightForBubble } from "../widget/widgetGeometry";
import type { ComposerRequest } from "../widget/composerProtocol";
import { collectHitAreas, horizontalClampOffset, legacyHitArea } from "../widget/widgetHitAreas";
import {
  advanceDrive,
  clampWeight,
  createDriveState,
  driveWeightMultiplier,
  noteStateChange,
  type DriveState,
} from "../widget/internalState";
import {
  DEBUG_RESET_EFFECT,
  QILING_DEBUG_STATES,
  REQUEST_FAILURE_EMOTION,
  debugStateEffect,
  isQilingDebugState,
  quietTriggerForInput,
  requestFailureFeedback,
  resolveInteractionLock,
  stageFeedbackAllowed,
  type QilingDebugState,
} from "../widget/widgetControl";

declare global {
  interface Window {
    __qilingDebug?: {
      states: readonly QilingDebugState[];
      trigger: (state: QilingDebugState) => WidgetState;
      reset: () => WidgetState;
      current: () => WidgetState;
    };
  }
}

// Phase 4: 时间感知 - 根据时间段调整待机动作权重
type TimePeriod = "morning" | "afternoon" | "evening" | "night";

function getTimePeriod(): TimePeriod {
  const hour = new Date().getHours();
  if (hour >= 6 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

/**
 * 上下文权重：时间段 + 内在驱动。收在一处，避免两套乘数各算各的。
 * 内在驱动只在低优先级动作（idle/hover/click）上生效，任务类动作权重不受影响；
 * 结果统一夹在 [0.5, 3]，防刷仍由动作表里的 cooldownMs 负责。
 */
function getContextWeightMultiplier(
  actionId: string,
  timePeriod: TimePeriod,
  drive: DriveState,
  lowPriority: boolean,
): number {
  let multiplier = 1;
  if (timePeriod === "night" && actionId.includes("yawn")) {
    multiplier *= 2.0; // 深夜更容易打哈欠
  } else if (timePeriod === "morning" && actionId.includes("glance")) {
    multiplier *= 2.0; // 早晨更容易左右看看
  }
  if (lowPriority) {
    multiplier *= driveWeightMultiplier(actionId, drive);
  }
  return clampWeight(multiplier);
}

// three 依赖较重（~600KB），仅 VRM persona 才动态加载
const VrmStage = lazy(() => import("../widget/VrmStage"));
const AnimalStage = lazy(() => import("../widget/AnimalStage"));

// 动作检阅仅用于开发期资产验收，正式挂件不暴露未定稿动作。
const MOTION_REVIEW_ENABLED = import.meta.env.DEV;

import "./widget.css";

const STATE_LABEL: Record<string, string> = {
  idle: "空闲",
  listening: "聆听中",
  thinking: "思考中",
  speaking: "说话中",
  executing: "执行中",
  awaiting_approval: "需要授权",
  completed: "完成",
  interrupted: "已打断",
};

const ERROR_STATES = new Set<WidgetState>(["interrupted"]);

type VoiceMode = "off" | "starting" | "listening" | "sleeping";

// 情绪衰减：先满强度停留 holdMs，再进入 fading 淡化 fadeMs，最后回落 neutral。
// 覆盖全部非 neutral 情绪——thinking / confused 的动画是 infinite，
// 原先没有停留时长会一直浮动，状态回到 idle 也停不下来。
const EMOTION_DECAY_MS: Record<Exclude<ExpressionEmotion, "neutral">, { holdMs: number; fadeMs: number }> = {
  attentive: { holdMs: 1100, fadeMs: 600 },
  thinking: { holdMs: 1800, fadeMs: 900 },
  confused: { holdMs: 2400, fadeMs: 900 },
  success: { holdMs: 1900, fadeMs: 800 },
  error: { holdMs: 1400, fadeMs: 900 },
  happy: { holdMs: 1900, fadeMs: 800 },
  sad: { holdMs: 1700, fadeMs: 1000 },
  surprised: { holdMs: 1200, fadeMs: 600 },
};

// 这三个情绪同时也是某个持续状态的视觉代理：状态还在就续期，别让长任务中途动画消失。
const EMOTION_STATE_PAIR: Partial<Record<ExpressionEmotion, WidgetState>> = {
  attentive: "listening",
  thinking: "thinking",
  confused: "awaiting_approval",
};

type WidgetPreferences = {
  x: number | null;
  y: number | null;
  monitor: string | null;
  autoHide: boolean;
  scale: number;
  /** 贴在上边缘且平台不允许窗口越过工作区顶部时为 "top"，角色需在窗口内上移。 */
  hiddenEdge?: string | null;
};

type DragStart = {
  pointerId: number;
  x: number;
  y: number;
};

/** 挂件窗口逻辑坐标（CSS px）下的矩形。 */
type InteractiveBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function normText(text: string): string {
  return text.replace(/[\s，。！？、,.!?'"“”‘’；：:;…—\-()（）【】《》~～·]/g, "").toLowerCase();
}

// 气泡显示时长随文字长度变化：短提示至少约 6s，长文本最多 20s
const bubbleDuration = (text: string): number => {
  const len = text.trim().length;
  return Math.min(20000, Math.max(6000, 3500 + len * 120));
};

// Windows 用 240x380；macOS 的气泡/输入布局仍按 430x480 设计。
const IS_WINDOWS = navigator.userAgent.includes("Windows");
const BASE_WINDOW_H = IS_WINDOWS ? 380 : 480;
const MASCOT_BASE_SIZE = IS_WINDOWS ? 280 : 338;
const WIDGET_DRAG_THRESHOLD_PX = 7;
const WIDGET_CLICK_SUPPRESS_MS = 120;
const WIDGET_SCALE_MIN = 0.75;
const WIDGET_SCALE_MAX = 1.15;
// 贴边隐藏后角色仍需露在屏幕内的「抓手」宽度（逻辑像素），按角色实际内容尺寸等比推算。
const WIDGET_HIDE_HANDLE_MIN = 64;
const WIDGET_HIDE_HANDLE_MAX = 140;
const WIDGET_HIDE_HANDLE_RATIO = 0.34;
// 判定鼠标是否落在挂件可交互区域时给的额外容差，便于隐藏后把角色拖回来。
const WIDGET_INTERACTIVE_PADDING = 16;
// 舞台按角色内容矩形贴合时四周预留的操作余量：贴住内容会让边角动作难以点中。
const STAGE_HUG_PADDING = 14;
// 同一轮对话里 submitText 与 conversation.completed 都会要求展开主界面，去重窗口。
const MAIN_UI_AUTO_DEDUPE_MS = 2000;
// 交互模式调整空闲动作节奏：casual 更活跃、work 更克制、project 居中。
const INTERACTION_RHYTHM: Record<InteractionKind, number> = {
  work: 1.2,
  casual: 0.8,
  project: 1.0,
};

function applyPresentation(pres: PersonaPresentation): void {
  const root = document.querySelector<HTMLDivElement>(".w-root");
  if (!root) return;
  root.style.setProperty("--dm-primary", pres.theme.primary);
  root.style.setProperty("--dm-accent", pres.theme.accent);
  root.style.setProperty("--dm-breath-rate", String(pres.animations.breath_rate));
  root.style.setProperty("--dm-blink-ms", `${pres.animations.blink_interval_ms}ms`);
  root.style.setProperty("--dm-transition-ms", `${pres.animations.transition_ms}ms`);
}

function resolveMascotUrl(url: string | undefined): string {
  if (!url) return defaultMascotArt;
  if (url.startsWith("/")) return `${SERVICE_BASE}${url}`;
  return url;
}

function FramedLayer({
  personaId,
  layer,
  trigger,
  state,
}: {
  personaId: string;
  layer: PersonaLayer;
  trigger: ActionTrigger;
  state: WidgetState;
}) {
  const [index, setIndex] = useState(0);
  const frameSet = layer.frames?.[trigger] ?? layer.frames?.[state];
  const fps = layer.frame_fps?.[trigger] ?? layer.frame_fps?.[state] ?? 8;
  useEffect(() => {
    if (!frameSet || frameSet.length <= 1) return;
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % frameSet.length);
    }, Math.max(50, Math.round(1000 / fps)));
    return () => window.clearInterval(timer);
  }, [frameSet, fps]);
  return (
    <img
      className={`mascot-layer ${layer.role ? `role-${layer.role}` : "role-static"}`}
      src={personaAssetUrl(personaId, frameSet?.[index] ?? layer.file)}
      alt=""
      draggable={false}
      style={{ zIndex: layer.z }}
    />
  );
}

function SpriteSheetStage({
  personaId,
  sheet,
}: {
  personaId: string;
  sheet: PersonaSpriteSheet;
}) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setFrame((current) => (current + 1) % sheet.frames);
    }, Math.max(50, Math.round(1000 / sheet.fps)));
    return () => window.clearInterval(timer);
  }, [sheet.file, sheet.frames, sheet.fps]);
  const aspect = sheet.frame_height > 0 ? sheet.frame_width / sheet.frame_height : 1;
  return (
    <div
      className="mascot-sprite"
      style={{
        width: `calc(var(--mascot-size) * ${aspect})`,
        height: "var(--mascot-size)",
      }}
    >
      <img
        src={personaAssetUrl(personaId, sheet.file)}
        alt=""
        draggable={false}
        style={{
          display: "block",
          height: "100%",
          width: "auto",
          maxWidth: "none",
          transform: `translateX(-${(frame / sheet.frames) * 100}%)`,
        }}
      />
    </div>
  );
}

export default function Widget() {
  const [state, setState] = useState<WidgetState>("idle");
  const stateRef = useRef<WidgetState>("idle");
  const [emotion, setEmotion] = useState<ExpressionEmotion>("neutral");
  const [emotionDecaying, setEmotionDecaying] = useState(false);
  const [action, setAction] = useState<ActionSelection | null>(null);
  const [motionFamily, setMotionFamily] = useState<MotionFamily>("human");
  const [dragging, setDragging] = useState(false);
  // 当前 GLB 动物 persona id；vrm/glb 路径在渲染段才定义。
  const [glbPersonaId, setGlbPersonaId] = useState<string | null>(null);
  const [idleActionIntervalMs, setIdleActionIntervalMs] = useState(8000);
  const [transitionMs, setTransitionMs] = useState(TRANSITION_MS);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [interactionKind, setInteractionKind] = useState<InteractionKind>("casual");
  const [layers, setLayers] = useState<PersonaLayer[] | null>(null);
  const [spritesheets, setSpritesheets] = useState<PersonaSpriteSheet[]>([]);
  const [layersPersonaId, setLayersPersonaId] = useState<string | null>(null);
  // 当前角色走 VRM：avatar 是 T-pose 占位图，不能用它当立绘显示
  const [vrmDriven, setVrmDriven] = useState(false);
  // 当前角色走 GLB 动物 3D：avatar 是占位图，不能用它当立绘显示
  const [glbDriven, setGlbDriven] = useState(false);
  // GLB 动物一次性反馈动作（点击）：seq 递增触发重播
  const [animalOneShot, setAnimalOneShot] = useState<{ trigger: ActionTrigger; seq: number } | null>(null);
  // VRM 一次性反馈动作（点击/悬停）：seq 递增触发重播，不参与状态机
  const [vrmOneShot, setVrmOneShot] = useState<{ trigger: ActionTrigger; seq: number } | null>(null);
  const oneShotSeqRef = useRef(0);
  const [presentation, setPresentation] = useState<PersonaPresentation | null>(null);
  const [mascotArt, setMascotArt] = useState(defaultMascotArt);
  const [bubble, setBubble] = useState("");
  const [connected, setConnected] = useState(false);
  const [active, setActive] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [composerOwnerReady, setComposerOwnerReady] = useState(false);
  const interactionEpochRef = useRef(Date.now());
  const beginInteraction = (): void => { interactionEpochRef.current = Math.max(Date.now(), interactionEpochRef.current + 1); };
  const composerHandlerRef = useRef<(request: ComposerRequest) => Promise<void>>(async () => {});
  // 开发态调试入口只挂载一次，具体 handler 每帧刷新，避免闭包拿到旧 state/emotion。
  const debugHandlersRef = useRef<{
    trigger: (state: QilingDebugState) => WidgetState;
    reset: () => WidgetState;
  }>({ trigger: () => stateRef.current, reset: () => "idle" });
  const [busy, setBusy] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceEndpointStatus | null>(null);
  const voiceEnabled = voiceStatus?.enabled === true;
  const [voiceMode, setVoiceMode] = useState<VoiceMode>("off");
  const [personaName, setPersonaName] = useState("栖灵");
  const [speaking, setSpeaking] = useState(false);
  const [voiceLeaseOwned, setVoiceLeaseOwned] = useState(false);
  const [alert, setAlert] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  // 开发期动作检阅：右键菜单开启后，3D 角色按 GLB 内全部 clip 顺序逐个播放。
  const [motionReview, setMotionReview] = useState(false);
  const [reviewClip, setReviewClip] = useState<string | null>(null);
  const [assetMetrics, setAssetMetrics] = useState<PersonaAssetMetrics | null>(null);
  const [preferences, setPreferences] = useState<WidgetPreferences>({
    x: null,
    y: null,
    monitor: null,
    autoHide: false,
    scale: 1,
  });

  /** VrmStage 投影出的模型渲染范围（画布 CSS px 坐标），VRM 舞台贴合与内容吸附的数据源。 */
  const vrmBoxRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const bubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emotionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emotionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const driveRef = useRef<DriveState>(createDriveState());
  const driveLastStateRef = useRef<WidgetState>("idle");
  const actionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playedActionsRef = useRef<Record<string, number>>({});
  const actionActiveRef = useRef(false);
  const actionLowRef = useRef(false);
  const motionFamilyRef = useRef<MotionFamily>("human");
  const projectRef = useRef<string | null>(null);
  const layersLoadedRef = useRef<string | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const resizingRef = useRef(false);
  const resizeAgainRef = useRef(false);
  const geometryRevisionRef = useRef(0);
  const pointerGestureRef = useRef(false);
  const pointerGraceTimerRef = useRef<number | null>(null);
  const persistentHintRef = useRef("");
  const conversationIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const alwaysRef = useRef<AlwaysListener | null>(null);
  const segmentHandlerRef = useRef<(segment: AlwaysListenSegment) => void>(() => {});
  const audioCtxRef = useRef<AudioContext | null>(null);
  const playbackRef = useRef<AudioBufferSourceNode | null>(null);
  const playbackAbortRef = useRef<AbortController | null>(null);
  const speakingRef = useRef(false);
  const announceQueueRef = useRef<string[]>([]);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceActiveRef = useRef(false);
  const speakStartAtRef = useRef(0);
  const speakEndAtRef = useRef(0);
  /** 一轮播报的兜底看门狗：到点还在 speaking 就强制收尾（防流挂住/事件丢失）。 */
  const speakGuardRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 播报结束后若服务端状态仍卡在 speaking，多久后本地强制回落。 */
  const stateFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSpokenRef = useRef("");
  const lastSpokenAtRef = useRef(0);
  const voiceModeRef = useRef<VoiceMode>("off");
  const voiceStatusRef = useRef<VoiceEndpointStatus | null>(null);
  const personaNameRef = useRef("栖灵");
  const activeRef = useRef(false);
  const inputOpenRef = useRef(false);
  const autoVoiceRef = useRef(false);
  const widgetTurnRef = useRef(false);
  const dragStartRef = useRef<DragStart | null>(null);
  const draggingRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const dragFallbackTimerRef = useRef<number | null>(null);
  const glbDrivenRef = useRef(false);
  const animalOneShotRef = useRef<((trigger: ActionTrigger) => void) | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mascotRef = useRef<HTMLImageElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const mainUiOpenedAtRef = useRef(0);
  const leaseOwnerEventRef = useRef<(owner: string | null) => void>(() => {});
  // 供 window.resize 监听拿到最新一版同步函数（闭包里要用最新的 assetMetrics）。
  const syncOverlayRef = useRef<(includeEdges?: boolean) => void>(() => {});

  stateRef.current = state;
  busyRef.current = busy;
  voiceModeRef.current = voiceMode;
  voiceStatusRef.current = voiceStatus;
  personaNameRef.current = personaName;
  activeRef.current = active;
  inputOpenRef.current = inputOpen;
  glbDrivenRef.current = glbDriven;

  const interactionLock = resolveInteractionLock({
    inputOpen,
    ctxMenuOpen: ctxMenu !== null,
    dragging,
  });
  const animalMobility = useAnimalMobility({
    enabled: glbDriven,
    taskActive: (busy || state === "executing") && !speaking && !inputOpen && !dragging,
    dragging,
    paused: interactionLock.autoWanderPaused,
  });

  const resizeToBubble = async (): Promise<void> => {
    if (resizingRef.current) {
      resizeAgainRef.current = true;
      return;
    }
    resizingRef.current = true;
    try {
      do {
        resizeAgainRef.current = false;
        const el = bubbleRef.current;
        if (!el) break;
        el.style.maxHeight = "";
        const showing = el.dataset.visible === "1" && (el.textContent ?? "").trim().length > 0;
        const rect = el.getBoundingClientRect();
        const distanceFromBottom = window.innerHeight - rect.bottom;
        const wantH = widgetHeightForBubble(BASE_WINDOW_H, window.innerHeight, showing ? rect.top : null);
        const actualH = await invoke<number>("resize_widget_height", { height: wantH });
        if (showing) el.style.maxHeight = `${bubbleHeightForWindow(actualH, distanceFromBottom)}px`;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        // Native resize rejects intermediate geometry; commit only after its size and position settle.
        syncOverlayRef.current();
      } while (resizeAgainRef.current);
    } catch (error) {
      console.warn("[Widget] 窗口几何同步失败", error);
    } finally {
      resizingRef.current = false;
    }
  };

  const releasePointerGesture = (): void => {
    if (!pointerGestureRef.current) return;
    if (pointerGraceTimerRef.current !== null) window.clearTimeout(pointerGraceTimerRef.current);
    pointerGraceTimerRef.current = window.setTimeout(() => {
      pointerGraceTimerRef.current = null;
      pointerGestureRef.current = false;
      syncOverlayRef.current(false);
    }, 500);
  };

  useLayoutEffect(() => {
    if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    resizeRafRef.current = requestAnimationFrame(() => {
      void resizeToBubble();
    });
    return () => {
      if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    };
  }, [bubble, inputOpen, preferences.scale, preferences.hiddenEdge, assetMetrics, mascotArt, glbDriven]);

  useEffect(() => {
    motionFamilyRef.current = motionFamily;
  }, [motionFamily]);

  // Phase 1: 鼠标视线跟随
  useEffect(() => {
    attachMouseFollow();
    return () => detachMouseFollow();
  }, []);

  // Phase 5: 音乐感知→节奏动画
  useEffect(() => {
    attachBeatDetect();
    return () => detachBeatDetect();
  }, []);

  // Step C: 统一动作播放；低优先级（idle/hover/click）不打断状态动作
  const playTrigger = useCallback((trigger: ActionTrigger): void => {
    const inputOpen = inputOpenRef.current;
    if (!stageFeedbackAllowed(inputOpen, trigger)) return;
    const effectiveTrigger = quietTriggerForInput(trigger, inputOpen);
    const now = Date.now();
    const low = effectiveTrigger === "idle" || effectiveTrigger === "hover" || effectiveTrigger === "click";
    if (actionActiveRef.current) {
      if (low && !actionLowRef.current) return;
      if (effectiveTrigger === "idle") return;
    }
    // Phase 4: 传入时间段；内在驱动只调制空闲类动作（low），任务类动作权重不变
    const timePeriod = getTimePeriod();
    const selection = pickAction(
      motionFamilyRef.current,
      effectiveTrigger,
      playedActionsRef.current,
      now,
      undefined,
      (actionId) => getContextWeightMultiplier(actionId, timePeriod, driveRef.current, low),
    );
    if (!selection) return;
    playedActionsRef.current[selection.id] = now;
    actionActiveRef.current = true;
    actionLowRef.current = low;

    // Phase 2: 动画过渡平滑 - 先回中性位，再设置新动作
    const hasCurrentAction = action !== null && action.className !== "";
    if (hasCurrentAction) {
      setAction(null); // 进入中性位
      setTimeout(() => {
        setAction(selection);
        if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
        actionTimerRef.current = setTimeout(() => {
          actionActiveRef.current = false;
          actionLowRef.current = false;
          setAction((current) => (current?.id === selection.id ? null : current));
        }, selection.durationMs);
      }, transitionMs);
    } else {
      setAction(selection);
      if (actionTimerRef.current) clearTimeout(actionTimerRef.current);
      actionTimerRef.current = setTimeout(() => {
        actionActiveRef.current = false;
        actionLowRef.current = false;
        setAction((current) => (current?.id === selection.id ? null : current));
      }, selection.durationMs);
    }
  }, [action, transitionMs]);

  /**
   * VRM 一次性反馈动作：仅空闲、非播报时推给 3D。
   * 播报中点击=打断语音，不该顺带做动作；非空闲态（思考/执行）不加花。
   */
  const vrmOneShotFeedback = useCallback((trigger: ActionTrigger): void => {
    if (trigger !== "click" && trigger !== "hover") return;
    if (inputOpenRef.current) return;
    if (speakingRef.current) return;
    if (trigger === "click" && stateRef.current !== "idle") return;
    oneShotSeqRef.current += 1;
    setVrmOneShot({ trigger, seq: oneShotSeqRef.current });
  }, []);

  /** GLB 动物一次性反馈动作：仅空闲、非播报时推给 3D。 */
  const animalOneShotFeedback = useCallback((trigger: ActionTrigger): void => {
    if (trigger !== "click" && trigger !== "hover") return;
    if (inputOpenRef.current) return;
    if (speakingRef.current) return;
    if (trigger === "click" && stateRef.current !== "idle") return;
    oneShotSeqRef.current += 1;
    setAnimalOneShot({ trigger, seq: oneShotSeqRef.current });
  }, []);
  animalOneShotRef.current = animalOneShotFeedback;

  // 分层资产：每个 persona 只加载一次，失败或缺失时回退单图
  const loadLayersFor = useCallback((personaId: string): void => {
    if (!personaId || layersLoadedRef.current === personaId) return;
    layersLoadedRef.current = personaId;
    setLayers(null);
    setSpritesheets([]);
    setLayersPersonaId(personaId);
    void fetchPersonaAssetManifest(personaId)
      .then((manifest) => {
        setLayers(manifest.layers);
        setSpritesheets(manifest.spritesheets);
      })
      .catch(() => {
        setLayers(null);
        setSpritesheets([]);
      });
  }, []);

  // 状态/情绪变化触发动作
  useEffect(() => {
    playTrigger(triggerFor(state, emotion));
  }, [emotion, motionFamily, playTrigger, state]);

  // 内在驱动：状态切换的瞬时效应（开始互动清零无聊，任务完成回一点精力）
  useEffect(() => {
    noteStateChange(driveRef.current, driveLastStateRef.current, state);
    driveLastStateRef.current = state;
  }, [state]);

  // 内在驱动：按真实经过时间缓慢推进，定时器被节流也不会算错
  useEffect(() => {
    let last = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      advanceDrive(driveRef.current, now - last, stateRef.current);
      last = now;
    }, 5000);
    return () => window.clearInterval(timer);
  }, []);

  // 空闲调度器：只在 idle 且无动作时播放，间隔按 presentation 配置加随机抖动
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      if (!disposed && state === "idle" && !actionActiveRef.current && !document.hidden) {
        playTrigger("idle");
      }
      timer = setTimeout(
        tick,
        idleActionIntervalMs * INTERACTION_RHYTHM[interactionKind] * (0.8 + Math.random() * 0.4),
      );
    };
    timer = setTimeout(
      tick,
      idleActionIntervalMs * INTERACTION_RHYTHM[interactionKind] * (0.8 + Math.random() * 0.4),
    );
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [idleActionIntervalMs, interactionKind, playTrigger, state]);

  const showBrief = (text: string, ms = bubbleDuration(text)): void => {
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current);
    setBubble(text);
    const clearBubble = (): void => {
      // 语音播报期间保持文字气泡可见，播完后再停留一小会儿隐藏
      if (speakingRef.current) {
        bubbleTimerRef.current = setTimeout(clearBubble, 1200);
        return;
      }
      setBubble(persistentHintRef.current || "");
    };
    bubbleTimerRef.current = setTimeout(clearBubble, ms);
  };

  const setPersistentHint = (text: string): void => {
    if (bubbleTimerRef.current) clearTimeout(bubbleTimerRef.current);
    persistentHintRef.current = text;
    setBubble(text);
  };

  /** 设置情绪；停留期满后先进入 fading 淡化，再回落 neutral。 */
  const applyEmotion = (next: ExpressionEmotion): void => {
    if (emotionTimerRef.current) {
      window.clearTimeout(emotionTimerRef.current);
      emotionTimerRef.current = null;
    }
    if (emotionFadeTimerRef.current) {
      window.clearTimeout(emotionFadeTimerRef.current);
      emotionFadeTimerRef.current = null;
    }
    setEmotionDecaying(false);
    setEmotion(next);
    if (next === "neutral") return;

    const decay = EMOTION_DECAY_MS[next];
    emotionTimerRef.current = window.setTimeout(() => {
      emotionTimerRef.current = null;
      if (EMOTION_STATE_PAIR[next] === stateRef.current) {
        applyEmotion(next); // 状态仍在，续期
        return;
      }
      setEmotionDecaying(true);
      emotionFadeTimerRef.current = window.setTimeout(() => {
        emotionFadeTimerRef.current = null;
        setEmotionDecaying(false);
        setEmotion("neutral");
      }, decay.fadeMs);
    }, decay.holdMs);
  };

  const closeComposer = (deactivate = true): void => {
    setCtxMenu(null);
    setInputOpen(false);
    inputOpenRef.current = false;
    if (deactivate) {
      setActive(false);
      activeRef.current = false;
    }
  };

  const openMainUi = async (page?: string, quiet = false): Promise<void> => {
    try {
      await invoke("open_main_ui", {
        page: page ?? null,
        conversation: conversationIdRef.current,
      });
      // 自动展开时主窗口本身就是反馈：再弹气泡会覆盖回复摘要，让窗口高度二次跳变。
      if (!quiet) showBrief("已打开主界面", 2000);
    } catch (err) {
      const detail =
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "未知错误";
      showBrief(`打开主界面失败：${detail}`, 4000);
      applyEmotion(REQUEST_FAILURE_EMOTION);
    }
  };

  /**
   * 自动展开（长回复落地到对话页）会同时从 submitText 和 conversation.completed
   * 两条路径触发，过去一轮对话会开出两个标签页 —— 这里按时间窗去重。
   */
  const openMainUiAuto = (page?: string): void => {
    const now = Date.now();
    if (now - mainUiOpenedAtRef.current < MAIN_UI_AUTO_DEDUPE_MS) return;
    mainUiOpenedAtRef.current = now;
    void openMainUi(page, true);
  };

  /** 用户主动打开（双击 / 右键菜单）：始终放行，并占用去重窗口避免紧接着再自动弹一次。 */
  const openMainUiManual = (page?: string): void => {
    mainUiOpenedAtRef.current = Date.now();
    void openMainUi(page);
  };

  const ensureAudioContext = async (): Promise<AudioContext | null> => {
    const AC =
      window.AudioContext ??
      (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      audioCtxRef.current = new AC();
    }
    if (audioCtxRef.current.state === "suspended") {
      try {
        await audioCtxRef.current.resume();
      } catch {
        /* 未授权前由点击事件恢复 */
      }
    }
    return audioCtxRef.current;
  };

  const stopSpeaking = (): void => {
    if (speakGuardRef.current) {
      window.clearTimeout(speakGuardRef.current);
      speakGuardRef.current = null;
    }
    playbackAbortRef.current?.abort();
    playbackAbortRef.current = null;
    playbackRef.current?.stop();
    playbackRef.current = null;
    speakingRef.current = false;
    speakEndAtRef.current = Date.now();
    setSpeaking(false);
  };

  /** 播放单个音频 Blob；返回 Promise 在当前块播放结束后 resolve。barge-in 由 playbackRef 停止。 */
  const _playAudioBlob = async (ctx: AudioContext, blob: Blob): Promise<void> => {
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    // 口型同步取数点：source → analyser → destination（对 2D 路径无副作用）
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    analyser.connect(ctx.destination);
    lipSyncBus.analyser = analyser;
    playbackRef.current = source;
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        window.clearTimeout(guard);
        if (playbackRef.current === source) playbackRef.current = null;
        if (lipSyncBus.analyser === analyser) lipSyncBus.analyser = null;
        resolve();
      };
      source.onended = finish;
      // 看门狗：WKWebView 在窗口失焦/被遮挡时偶发不派发 onended，
      // 卡住会让 speak() 的 for-await 永不结束、speaking 永久为真（动作一直"讲话中"）。
      // 以音频真实时长 + 1.5s 容差强制收尾。
      const guard = window.setTimeout(() => {
        try {
          source.stop();
        } catch {
          /* 已停止 */
        }
        finish();
      }, Math.max(1500, buffer.duration * 1000 + 1500));
      source.start();
    });
  };

  /** 任务事件短播报：2s 内多条合并成一句，不占语音租约、不打断正在朗读的回复。 */
  const playTts = (text: string, emotion?: ExpressionEmotion): void => {
    if (!voiceStatusRef.current?.auto_speak) return;
    announceQueueRef.current.push(text);
    if (emotion && emotion !== "neutral") {
      applyEmotion(emotion);
    }
    if (announceTimerRef.current) window.clearTimeout(announceTimerRef.current);
    announceTimerRef.current = window.setTimeout(() => void flushAnnouncements(), 2000);
  };

  const flushAnnouncements = async (): Promise<void> => {
    if (announceActiveRef.current) return;
    if (speakingRef.current) {
      announceTimerRef.current = window.setTimeout(() => void flushAnnouncements(), 1200);
      return;
    }
    const items = announceQueueRef.current.splice(0);
    if (!items.length) return;
    announceActiveRef.current = true;
    try {
      await playTtsOnce(items.join("，"));
    } finally {
      announceActiveRef.current = false;
      if (announceQueueRef.current.length) void flushAnnouncements();
    }
  };

  const playTtsOnce = async (text: string, emotion?: ExpressionEmotion): Promise<void> => {
    const ctx = await ensureAudioContext();
    if (!ctx) return;
    lipSyncBus.long = false; // 任务短播报不算长回复
    // 短播报也走同一条规则：有声就摆说话动作，声停立刻收。
    // ownsSpeaking 防串台：主回复正在播时不抢 speaking 所有权。
    const ownsSpeaking = !speakingRef.current;
    if (ownsSpeaking) {
      cancelStateFallback(); // 新播报开始：作废上一轮可能还在排队的 idle 兜底
      speakingRef.current = true;
      setSpeaking(true);
      armSpeakGuard(12000);
    }
    const abort = new AbortController();
    playbackAbortRef.current = abort;
    const startedAt = performance.now();
    let firstChunk = true;
    try {
      const stream = await synthesizeSpeechStream(text, "widget", abort.signal, emotion);
      for await (const chunk of stream) {
        if (abort.signal.aborted) break;
        if (firstChunk) {
          firstChunk = false;
          if (import.meta.env.DEV) console.info("[widget-tts] first chunk ms:", Math.round(performance.now() - startedAt));
        }
        await _playAudioBlob(ctx, chunk.audio);
        armSpeakGuard(8000); // 有进展就续期：只有真正停住才会触发兜底
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        /* TTS 不可用时静默，保留视觉提醒 */
      }
    } finally {
      if (playbackAbortRef.current === abort) playbackAbortRef.current = null;
      if (ownsSpeaking) finishSpeaking();
    }
  };

  /** 通知服务端「用户打断」：挂件徽标与主界面状态同步回落（V1 按钮打断）。 */
  const notifySpeechInterrupted = async (): Promise<void> => {
    try {
      await fetch(`${SERVICE_BASE}/api/events/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_type: "speech.interrupted",
          source: "speech",
          payload: {},
        }),
      });
    } catch {
      /* 服务不可用时只做本地停止 */
    }
  };

  /**
   * 通知服务端「本轮播报真的结束了」。
   *
   * 语音合成接口（/api/voice/synthesize[\/stream]）只 publish 了 conversation.response
   * （→ speaking），没有对应的收尾事件，服务端 widget_state 会一直停在 speaking，
   * 挂件徽标和「程序驱动」的动作就一起卡在说话态。音频播完/被打断时补这一发，
   * 把状态收回 idle（state_mapper: speech.stopped → idle）。
   */
  /**
   * 取消上一轮播报遗留的 3s 状态兜底。
   *
   * 新旧播报若在 3s 内重叠，旧定时器会在新一轮已经进入 speaking 之后触发，
   * 把刚开播的回复提前拉回 idle（表现为动作早退、徽标跳动）。开播前必须清掉。
   */
  const cancelStateFallback = (): void => {
    if (stateFallbackRef.current) {
      window.clearTimeout(stateFallbackRef.current);
      stateFallbackRef.current = null;
    }
  };

  const notifySpeechStopped = (): void => {
    void fetch(`${SERVICE_BASE}/api/events/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: "speech.stopped", source: "speech", payload: {} }),
    }).catch(() => {
      /* 服务不可用时仅本地回落，下一轮 health 会带最新状态 */
    });
    // 事件可能丢失（WS 未连、服务端状态机没收到）：3s 后服务端状态还卡在
    // speaking，就本地强制回落。否则徽标和「说话动作」会被一个没送到的收尾事件钉死。
    cancelStateFallback();
    stateFallbackRef.current = window.setTimeout(() => {
      stateFallbackRef.current = null;
      setState((cur) => (cur === "speaking" ? "idle" : cur));
    }, 3000);
  };

  /**
   * 一轮播报的兜底看门狗。
   *
   * 音频层正常路径由 onended / SSE done 收尾；但 WKWebView 在窗口失焦时可能
   * 不派发 onended，或 SSE 连接不关闭，for-await 就永远挂着，`speaking` 会一直是
   * true —— 表现就是「声音早停了，角色还在循环讲话动作」。
   *
   * 每收到一块音频就续期；流/播放停住超过 timeoutMs 就强制收尾。
   */
  const armSpeakGuard = (timeoutMs: number): void => {
    if (speakGuardRef.current) window.clearTimeout(speakGuardRef.current);
    speakGuardRef.current = window.setTimeout(() => {
      speakGuardRef.current = null;
      if (!speakingRef.current) return;
      if (import.meta.env.DEV) {
        console.warn("[widget-tts] guard fired, force-stop speaking", { timeoutMs });
      }
      playbackAbortRef.current?.abort();
      playbackAbortRef.current = null;
      playbackRef.current?.stop();
      playbackRef.current = null;
      finishSpeaking();
    }, timeoutMs);
  };

  /** 一轮播报的统一收尾：本地标志、服务端事件、状态兜底三件事一起做。 */
  const finishSpeaking = (): void => {
    if (speakGuardRef.current) {
      window.clearTimeout(speakGuardRef.current);
      speakGuardRef.current = null;
    }
    speakingRef.current = false;
    speakEndAtRef.current = Date.now();
    setSpeaking(false);
    if (stateRef.current === "speaking") notifySpeechStopped();
  };

  const speak = async (text: string, emotion?: ExpressionEmotion): Promise<void> => {
    const voice = voiceStatusRef.current;
    if (!voice?.enabled || !voice.tts.available || speakingRef.current) return;
    const ctx = await ensureAudioContext();
    if (!ctx) return;

    lastSpokenRef.current = text;
    lastSpokenAtRef.current = Date.now();
    cancelStateFallback(); // 新播报开始：作废上一轮可能还在排队的 idle 兜底
    speakingRef.current = true;
    speakStartAtRef.current = Date.now();
    speakEndAtRef.current = 0;
    setSpeaking(true);
    const abort = new AbortController();
    playbackAbortRef.current = abort;
    const startedAt = performance.now();
    let firstChunk = true;
    // 中文 TTS 约 6 字/秒；60 字 ≈ 10s，够放完整条长手势。
    lipSyncBus.long = text.length >= 60;
    // 首块之前的最长等待：按"中文 5 字/秒 + 10s 余量"；收到音频后由循环内续期接管。
    armSpeakGuard(12000 + Math.ceil(text.length / 5) * 1000);

    try {
      const stream = await synthesizeSpeechStream(
        text.length > 1900 ? `${text.slice(0, 1900)}…` : text,
        "widget",
        abort.signal,
        emotion,
      );
      for await (const chunk of stream) {
        if (!speakingRef.current) break;
        if (firstChunk) {
          firstChunk = false;
          if (import.meta.env.DEV) console.info("[widget-tts] first chunk ms:", Math.round(performance.now() - startedAt));
        }
        await _playAudioBlob(ctx, chunk.audio);
        armSpeakGuard(10000); // 每块续期：流还在推进就不急着收尾
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        /* TTS 不可用或供应商失败时静默，气泡仍保留 */
      }
    } finally {
      if (playbackAbortRef.current === abort) playbackAbortRef.current = null;
      playbackRef.current = null;
      finishSpeaking();
    }
  };

  const submitText = async (text: string, speakReply: boolean, closeInput = true): Promise<boolean> => {
    const clean = text.trim();
    if (!clean || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    if (closeInput) { setInputOpen(false); inputOpenRef.current = false; }
    setBubble("正在思考…");
    widgetTurnRef.current = true;

    try {
      const done = await streamChat(conversationIdRef.current, clean, () => {
        /* 挂件只展示短回复，不渲染流式全文 */
      });
      conversationIdRef.current = done.conversation_id;
      // 长回复只把摘要放进气泡并朗读，全文交给对话页。早先这里跳过气泡，
      // 挂件会一直停在「正在思考…」并且一句话都不播报。
      showBrief(done.short ? done.message || done.speak_text : done.speak_text || done.message);
      if (done.emotion && done.emotion !== "neutral") applyEmotion(done.emotion);
      if (speakReply && voiceStatusRef.current?.enabled && voiceStatusRef.current.auto_speak) {
        stopSpeaking();
        void speak(done.speak_text || done.message, done.emotion);
      }
      if (!done.short) {
        // 长回复直接落到对话页，用户不用再手点一次
        openMainUiAuto("chat");
      }
      return true;
    } catch (e) {
      // 请求失败必须同时挂 error 情绪，否则 triggerFor 只会按旧 state 播动作，
      // 状态机里的 error → batch_idle1 永远不会被触发。
      const feedback = requestFailureFeedback(e);
      showBrief(feedback.bubble);
      applyEmotion(feedback.emotion);
      return false;
    } finally {
      widgetTurnRef.current = false;
      busyRef.current = false;
      setBusy(false);
    }
  };

  const stopVoiceResources = (): void => {
    if (announceTimerRef.current) {
      window.clearTimeout(announceTimerRef.current);
      announceTimerRef.current = null;
    }
    announceQueueRef.current = [];
    const listener = alwaysRef.current;
    alwaysRef.current = null;
    if (listener) listener.stop();
    playbackRef.current?.stop();
    playbackRef.current = null;
  };

  /** 只关麦克风（owner 被主页抢走时）：不打断正在播放的播报。 */
  const stopMicOnly = (): void => {
    const listener = alwaysRef.current;
    alwaysRef.current = null;
    if (listener) listener.stop();
  };

  const disableAlwaysListen = (): void => {
    stopVoiceResources();
    speakingRef.current = false;
    setSpeaking(false);
    setVoiceMode("off");
  };

  const enableAlwaysListen = async (mode: VoiceMode): Promise<void> => {
    if (alwaysRef.current) return;
    if (!voiceLeaseOwned) return;
    const voice = voiceStatusRef.current;
    if (!voice?.enabled) {
      setVoiceMode("off");
      showBrief("语音未配置，可使用文字输入", 2800);
      return;
    }
    setVoiceMode("starting");
    const ctx = await ensureAudioContext();
    if (!ctx) {
      setVoiceMode("off");
      showBrief("音频不可用", 2800);
      return;
    }
    const listener = await startAlwaysListener({
      onSegment: (segment) => void segmentHandlerRef.current(segment),
      onError: (message) => {
        alwaysRef.current = null;
        setVoiceMode("off");
        showBrief(message, 3600);
        applyEmotion(REQUEST_FAILURE_EMOTION);
      },
    }, ctx);
    if (!listener) {
      setVoiceMode("off");
      return;
    }
    alwaysRef.current = listener;
    setVoiceMode(mode);
  };

  const toggleVoiceState = (): void => {
    const mode = voiceModeRef.current;
    if (mode === "off" || mode === "starting") {
      void enableAlwaysListen("listening");
    } else if (mode === "listening") {
      stopSpeaking();
      setVoiceMode("sleeping");
      setPersistentHint("");
    } else {
      const existing = alwaysRef.current;
      if (existing) existing.resume();
      setVoiceMode("listening");
      setPersistentHint("");
    }
  };

  const handleVoiceSegment = async (segment: AlwaysListenSegment): Promise<void> => {
    if (busyRef.current) return;
    if (speakingRef.current) return;
    if (
      speakStartAtRef.current > 0 &&
      segment.startedAt >= speakStartAtRef.current - 150 &&
      segment.startedAt <= (speakEndAtRef.current || Date.now()) + 900
    ) {
      return;
    }

    let text = "";
    try {
      const r = await recognizeSpeech(segment.wav, "widget");
      text = (r.text || "").trim();
    } catch (error) {
      // 空识别结果不再走异常分支（服务端已改为 200 + 空文本），这里只报真正的故障。
      const message = error instanceof Error ? error.message : "语音识别失败";
      showBrief(`语音识别失败：${message}`, 5000);
      applyEmotion(REQUEST_FAILURE_EMOTION);
      return;
    }
    if (!text) return;

    const spoken = lastSpokenRef.current;
    if (spoken && Date.now() - lastSpokenAtRef.current < 5000) {
      const a = normText(text);
      const b = normText(spoken);
      if (a && b && (a.includes(b) || b.includes(a))) return;
    }

    let intent = "chat";
    let reply: string | null = null;
    try {
      const resp = await apiVoiceIntent(text);
      intent = resp.intent;
      reply = resp.reply;
      if (resp.persona_name) personaNameRef.current = resp.persona_name;
    } catch {
      /* 意图接口失败按普通对话处理 */
    }

    const mode = voiceModeRef.current;
    if (intent === "sleep") {
      stopSpeaking();
      setVoiceMode("sleeping");
      void speak(reply ?? "好，我先安静一会儿。");
      return;
    }
    if (intent === "wake" && mode === "sleeping") {
      stopSpeaking();
      setVoiceMode("listening");
      void speak(reply ?? `在呢～我是${personaNameRef.current}，有什么想让我帮忙的？`);
      return;
    }
    if (mode === "sleeping") return;

    void submitText(text, true);
  };

  useEffect(() => {
    let alive = true;
    const loadActivePresentation = (): void => {
      void fetchActivePersonaAsset()
        .then((asset) => {
          if (!alive) return;
          setMascotArt(resolveMascotUrl(asset.avatar));
          setVrmDriven(asset.vrm);
          setGlbDriven(asset.glb);
          setGlbPersonaId(asset.glb ? asset.personaId : null);
          setPresentation(asset.presentation);
          applyPresentation(asset.presentation);
          setMotionOverrides(asset.presentation.actions);
          setTransitionMs(Math.max(0, asset.presentation.animations.transition_ms ?? 250));
          setIdleActionIntervalMs(
            Math.max(2000, asset.presentation.animations.idle_action_interval_ms ?? 8000),
          );
          setMotionFamily(asset.motion_family ?? asset.style);
          loadLayersFor(asset.personaId);
          setAssetMetrics({
            personaId: asset.personaId,
            canvasWidth: asset.canvasWidth,
            canvasHeight: asset.canvasHeight,
            contentBbox: asset.contentBbox,
          });
        })
        .catch(() => {
          /* WebSocket 的 persona.presentation 仍会提供角色资产；下次 open 再重试 */
        });
    };
    const wsUrl = "ws://127.0.0.1:8736/api/events";

    const onMsg = (msg: WsMessage) => {
      if (!alive) return;
      if (msg.event_type === "voice.lease.changed") {
        const owner = (msg.payload?.owner as string | null | undefined) ?? null;
        leaseOwnerEventRef.current(owner);
        return;
      }
      if (msg.event_type === "system.health") {
        const wsState = msg.payload?.widget_state as
          | { state?: string; message?: string | null }
          | undefined;
        if (wsState?.state && (wsState.state as WidgetState)) {
          setState(wsState.state as WidgetState);
        }
        if (wsState?.message) showBrief(String(wsState.message), 3000);
        setConnected(true);
        return;
      }

      // 主动提醒：久坐/长工作/备忘录/任务，不进状态机，只气泡+语音
      if (msg.event_type === "reminder.triggered") {
        const bubble = typeof msg.payload?.bubble === "string" ? msg.payload.bubble : "";
        const speakText = typeof msg.payload?.speak_text === "string" ? msg.payload.speak_text : bubble;
        if (bubble) {
          showBrief(bubble, 8000);
          void playTts(speakText || bubble, "attentive");
        }
        return;
      }

      // T3 主动监督：阻塞/里程碑/无进展提醒，不进状态机，只气泡+语音
      if (
        msg.event_type === "project.blocked" ||
        msg.event_type === "project.milestone" ||
        msg.event_type === "task.stale"
      ) {
        const text = typeof msg.payload?.bubble === "string" ? msg.payload.bubble : "";
        if (text) {
          showBrief(text, 6000);
          void playTts(text);
        }
        return;
      }

      const next = eventToState(msg.event_type);
      if (!next) {
        // D 步：task.classified 带 interaction_kind 与 project，作为挂件项目上下文单通道
        if (msg.event_type === "task.classified") {
          const payload = msg.payload ?? {};
          const rawKind = payload.interaction_kind;
          if (rawKind === "work" || rawKind === "casual" || rawKind === "project") {
            setInteractionKind(rawKind);
          }
          const projectPath =
            typeof payload.project === "string" && payload.project ? payload.project : null;
          const key = projectPath ?? "";
          if (key === projectRef.current) return;
          const previous = projectRef.current;
          projectRef.current = key;
          const name =
            projectPath ? projectPath.split(/[\\/]/).filter(Boolean).pop() ?? null : null;
          setProjectName(name);
          if (previous !== null) {
            playTrigger("project");
            showBrief(name ? `已切换到项目：${name}` : "已回到普通对话", 3000);
          }
          return;
        }
        // persona.presentation 事件：更新角色呈现
        if (msg.event_type === "persona.presentation" && msg.presentation) {
          setPresentation(msg.presentation);
          applyPresentation(msg.presentation);
          setMotionOverrides(msg.presentation.actions);
          setTransitionMs(Math.max(0, msg.presentation.animations?.transition_ms ?? 250));
          setMotionFamily(msg.presentation.motion_family ?? msg.presentation.style);
          setIdleActionIntervalMs(Math.max(2000, msg.presentation.animations?.idle_action_interval_ms ?? 8000));
          loadLayersFor(msg.presentation.persona_id);
          setMascotArt(resolveMascotUrl(msg.presentation.asset?.avatar_url));
          setVrmDriven(Boolean(msg.presentation.asset?.vrm_path));
          const glbPath = msg.presentation.asset?.glb_path;
          const glbDriven = Boolean(glbPath);
          setGlbDriven(glbDriven);
          setGlbPersonaId(glbDriven ? msg.presentation.persona_id : null);
        }
        return;
      }
      setState(next);

      // Step 9.5: 从 expression 载荷提取情绪和气泡
      const expr = msg.expression as ExpressionEvent | undefined;
      if (expr) {
        applyEmotion(expr.emotion);
        if (expr.bubble) {
          showBrief(expr.bubble.text, expr.bubble.duration_ms);
        }
      }

      // 任务事件气泡播报（Step 9：外部项目借鉴 — 任务状态挂件主动播报）
      const bubble = msg.payload?.bubble as string | undefined;
      switch (msg.event_type) {
        case "task.started":
          showBrief(bubble || "任务开始执行…", 3000);
          break;
        case "task.progress":
          showBrief(bubble || "执行中…", 2400);
          break;
        case "task.approval_required":
          showBrief(bubble || "需要你确认", 8000);
          break;
        case "task.approval_reminder": {
          const reminderText = bubble || "等待确认已 30 秒，需要你决定";
          showBrief(reminderText, 8000);
          setAlert(true);
          window.setTimeout(() => setAlert(false), 3200);
          void playTts(reminderText);
          break;
        }
        case "task.completed":
          showBrief(bubble || "✓ 任务完成", 4000);
          void playTts(bubble || "任务完成");
          break;
        case "task.failed":
          showBrief(bubble || "✗ 任务失败", 4000);
          void playTts(bubble || "任务执行失败，请到对话页查看原因");
          break;
        case "task.cancelled":
          showBrief(bubble || "已取消", 3000);
          break;
      }

      if (msg.event_type === "conversation.completed") {
        if (msg.payload?.expand_ui === true && widgetTurnRef.current) {
          // 与 submitText 里的长回复分支保持一致，落到对话页（重复触发由去重窗口吸收）
          openMainUiAuto("chat");
        }
      }

      if (next === "interrupted") {
        window.setTimeout(async () => {
          try {
            const resp = await fetch("http://127.0.0.1:8736/api/widget/state");
            const body = (await resp.json()) as {
              widget_state?: { state?: string } | null;
            };
            if (body.widget_state?.state) {
              setState(body.widget_state.state as WidgetState);
            }
          } catch {
            setState("listening");
          }
        }, 1300);
      }
      if (next === "completed") {
        window.setTimeout(() => {
          setState((cur) => (cur === "completed" ? "idle" : cur));
        }, 3200);
      }
    };

    const stop = connectEvents(wsUrl, onMsg, (open) => {
      if (!alive) return;
      setConnected(open);
      if (!open) {
        setPersistentHint("服务未连接");
      } else {
        setPersistentHint("");
        loadActivePresentation();
      }
    });
    return () => {
      alive = false;
      stop();
      stopVoiceResources();
      audioCtxRef.current?.close().catch(() => {
        /* 忽略 */
      });
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const loadVoice = async (): Promise<void> => {
      // 冷启动时 AI 服务可能尚未就绪：失败后自动重试，避免语音芯片缺失
      for (let attempt = 0; alive && attempt < 12; attempt += 1) {
        try {
          const voice = await fetchVoiceStatus();
          if (!alive) return;
          setVoiceStatus(voice);
          if (voice.activation?.persona_name) {
            const name = voice.activation.persona_name;
            setPersonaName(name);
            personaNameRef.current = name;
          }
          return;
        } catch {
          if (!alive) return;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    };
    void loadVoice();
    // 主界面改完设置会广播：重新拉一次，避免挂件一直用挂载时的旧快照。
    let stopListen: UnlistenFn | undefined;
    void listen("settings-changed", () => void loadVoice()).then((stop) => {
      if (alive) stopListen = stop;
      else stop();
    });
    return () => {
      alive = false;
      stopListen?.();
    };
  }, []);

  // 主动健康提醒：每 30s 上报系统空闲秒数，后端据此判断久坐/长时间工作。
  useEffect(() => {
    let alive = true;
    const reportActivity = async (): Promise<void> => {
      try {
        const idle_seconds = await invoke<number>("system_idle_seconds");
        await fetch(`${SERVICE_BASE}/api/events/publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            event_type: "widget.activity",
            source: "widget",
            payload: { idle_seconds },
          }),
        });
      } catch {
        /* 服务未连接或桌面端能力不可用时静默 */
      }
    };
    const timer = window.setInterval(() => void reportActivity(), 30000);
    void reportActivity();
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const image = new Image();
    image.src = mascotArt;
  }, [mascotArt]);

  useEffect(() => {
    let alive = true;
    let prevOwned = false;
    const reclaim = async (attempts: number, delayMs: number): Promise<void> => {
      // 主页释放与挂件收回同刻并发，短重试几次即时拿回，不干等轮询。
      for (let attempt = 0; attempt < attempts && alive; attempt += 1) {
        const owned = await acquireVoiceLease();
        if (!alive) return;
        if (owned) {
          prevOwned = true;
          setVoiceLeaseOwned(true);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    };
    const refreshLease = async (): Promise<void> => {
      const owned = await acquireVoiceLease();
      if (!alive) return;
      if (owned === prevOwned) return;
      prevOwned = owned;
      setVoiceLeaseOwned(owned);
      if (!owned) {
        stopMicOnly();
        setVoiceMode("off");
      }
    };
    void reclaim(6, 250);
    const timer = setInterval(() => void refreshLease(), 4000);
    // owner 变更广播：被抢立即关麦；主页释放后立即尝试收回。
    leaseOwnerEventRef.current = (owner) => {
      if (owner === "web") {
        if (prevOwned) {
          prevOwned = false;
          setVoiceLeaseOwned(false);
          stopMicOnly();
          setVoiceMode("off");
        }
      } else {
        // owner 为 widget（抢占成功）或 null（主页释放）：立即收回
        void reclaim(6, 250);
      }
    };
    return () => {
      alive = false;
      clearInterval(timer);
      leaseOwnerEventRef.current = () => {};
      stopMicOnly();
      void releaseVoiceLease();
    };
  }, []);

  useEffect(() => {
    if (!voiceLeaseOwned) {
      autoVoiceRef.current = false;
      stopMicOnly();
      setVoiceMode("off");
      return;
    }
    if (!voiceStatus?.enabled || voiceStatus.activation?.enabled === false) {
      autoVoiceRef.current = false;
      stopMicOnly();
      setVoiceMode("off");
      setState((current) => (current === "listening" ? "idle" : current));
      return;
    }
    if (autoVoiceRef.current) return;
    autoVoiceRef.current = true;
    const mode = voiceStatus.activation?.default_state === "sleeping" ? "sleeping" : "listening";
    void enableAlwaysListen(mode);
    const resumeOnce = (): void => {
      alwaysRef.current?.resume();
      void ensureAudioContext();
      window.removeEventListener("pointerdown", resumeOnce);
    };
    window.addEventListener("pointerdown", resumeOnce);
    return () => window.removeEventListener("pointerdown", resumeOnce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceLeaseOwned, voiceStatus]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void invoke<WidgetPreferences>("get_widget_preferences")
      .then((next) => {
        if (!disposed) setPreferences(next);
      })
      .catch(() => {
        /* 非 Tauri 环境或配置不可用时使用默认值 */
      });
    void listen<WidgetPreferences>("widget-drag-settled", (event) => {
      if (dragFallbackTimerRef.current !== null) {
        window.clearTimeout(dragFallbackTimerRef.current);
        dragFallbackTimerRef.current = null;
      }
      draggingRef.current = false;
      dragStartRef.current = null;
      setDragging(false);
      releasePointerGesture();
      suppressClickUntilRef.current = Date.now() + WIDGET_CLICK_SUPPRESS_MS;
      setPreferences(event.payload);
      // 被放下：GLB 动物播一次 walk 单循环当落地反应，播完自动回 idle。
      if (glbDrivenRef.current) animalOneShotRef.current?.("click");
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {
        /* 非 Tauri 环境没有事件通道 */
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      // 输入框激活期间即使之前已按下指针，也不允许继续演进成拖拽。
      if (inputOpenRef.current) {
        dragStartRef.current = null;
        releasePointerGesture();
        return;
      }
      const start = dragStartRef.current;
      if (!start || draggingRef.current || event.pointerId !== start.pointerId) return;
      if ((event.buttons & 1) !== 1) {
        dragStartRef.current = null;
        releasePointerGesture();
        return;
      }
      const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (distance < WIDGET_DRAG_THRESHOLD_PX) return;

      draggingRef.current = true;
      dragStartRef.current = null;
      setDragging(true);
      setCtxMenu(null);
      playTrigger("hover");
      void invoke("start_widget_drag")
        .then(() => {
          dragFallbackTimerRef.current = window.setTimeout(() => {
            if (!draggingRef.current) return;
            suppressClickUntilRef.current = Date.now() + WIDGET_CLICK_SUPPRESS_MS;
            void invoke("finish_widget_drag").catch(() => {
              draggingRef.current = false;
              setDragging(false);
              void invoke("cancel_widget_drag").catch(() => {
                /* 非 Tauri 环境忽略 */
              });
            });
          }, 2000);
        })
        .catch(() => {
          draggingRef.current = false;
          setDragging(false);
          releasePointerGesture();
          void invoke("cancel_widget_drag").catch(() => {
            /* 非 Tauri 环境忽略 */
          });
        });
    };
    const onPointerUp = (event: PointerEvent): void => {
      releasePointerGesture();
      if (draggingRef.current) {
        suppressClickUntilRef.current = Date.now() + WIDGET_CLICK_SUPPRESS_MS;
        void invoke("finish_widget_drag").catch(() => {
          draggingRef.current = false;
          setDragging(false);
        });
        return;
      }
      if (dragStartRef.current?.pointerId === event.pointerId) dragStartRef.current = null;
    };
    const onWindowBlur = (): void => {
      if (!draggingRef.current) {
        dragStartRef.current = null;
        releasePointerGesture();
      }
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      if (pointerGraceTimerRef.current !== null) window.clearTimeout(pointerGraceTimerRef.current);
      if (dragFallbackTimerRef.current !== null) {
        window.clearTimeout(dragFallbackTimerRef.current);
        dragFallbackTimerRef.current = null;
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  useEffect(() => {
    const suppressNativeContextMenu = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest(".composer")) return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", suppressNativeContextMenu, true);
    return () =>
      window.removeEventListener("contextmenu", suppressNativeContextMenu, true);
  }, []);



  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable === true;
      if (event.code === "Space" && !typing && !inputOpenRef.current) {
        event.preventDefault();
        beginInteraction();
        setInputOpen(true);
        inputOpenRef.current = true;
      } else if (event.key === "Escape" && inputOpenRef.current) {
        event.preventDefault();
        closeComposer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);


  segmentHandlerRef.current = (segment) => void handleVoiceSegment(segment);

  const activateStage = (): void => {
    // 根因之一：原来这里会 closeComposer()，点一下角色就把 inputOpen 清成 false，
    // useAnimalMobility 的 paused 随即失效，角色边打字边游走。
    if (resolveInteractionLock({
      inputOpen: inputOpenRef.current,
      ctxMenuOpen: ctxMenuRef.current !== null,
      dragging: draggingRef.current,
    }).stageClickIgnored) return;
    setActive(true);
  };

  const startStageDrag = (event: React.PointerEvent): void => {
    if (event.button !== 0) return;
    if (resolveInteractionLock({
      inputOpen: inputOpenRef.current,
      ctxMenuOpen: ctxMenuRef.current !== null,
      dragging: draggingRef.current,
    }).stageDragBlocked) return;
    if (event.target instanceof Element && event.target.closest("[data-no-drag]")) return;
    if (pointerGraceTimerRef.current !== null) window.clearTimeout(pointerGraceTimerRef.current);
    pointerGestureRef.current = true;
    syncOverlayRef.current(false);
    dragStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };

  const clickSuppressed = (): boolean => Date.now() < suppressClickUntilRef.current;

  const toggleAutoHide = (): void => {
    const previous = preferences;
    const autoHide = !preferences.autoHide;
    setPreferences((current) => ({ ...current, autoHide }));
    void invoke<WidgetPreferences>("set_widget_auto_hide", { autoHide })
      .then(setPreferences)
      .catch(() => setPreferences(previous));
  };

  const changeScale = (scale: number): void => {
    setPreferences((current) => ({ ...current, scale }));
    void invoke<WidgetPreferences>("set_widget_scale", { scale })
      .then(setPreferences)
      .catch(() => {
        /* 保存失败时保留当前会话的预览值 */
      });
  };

  composerHandlerRef.current = async (request) => {
    let accepted = true;
    let clearDraft = false;
    switch (request.action) {
      case "submit": {
        const text = request.text?.trim() ?? "";
        accepted = connected && !busyRef.current && text.length > 0;
        if (accepted) accepted = await submitText(text, true, false);
        clearDraft = accepted;
        if (accepted) closeComposer();
        break;
      }
      case "close": closeComposer(); break;
      case "input": beginInteraction(); setCtxMenu(null); setInputOpen(true); inputOpenRef.current = true; break;
      case "main": closeComposer(); void openMainUiManual("chat"); break;
      case "autoHide": toggleAutoHide(); break;
      case "scale": if (request.value !== undefined) changeScale(request.value); else accepted = false; break;
      case "review":
        if (MOTION_REVIEW_ENABLED) { setMotionReview((on) => !on); setReviewClip(null); }
        else accepted = false;
        break;
      case "quit": closeComposer(); void invoke("quit_app"); break;
      default: accepted = false;
    }
    await invoke("composer_ack", { ack: { requestId: request.requestId, accepted, clearDraft } });
  };
  useEffect(() => {
    let cancelled = false; const stops: UnlistenFn[] = [];
    const attached = (promise: Promise<UnlistenFn>) => promise.then((stop) => { if (cancelled) stop(); else stops.push(stop); });
    void Promise.all([
      attached(listen<ComposerRequest>("composer-request", (event) => {
        void invoke<ComposerRequest | null>("composer_claim", { requestId: event.payload.requestId })
          .then((request) => { if (request && !cancelled) return composerHandlerRef.current(request); })
          .catch((error) => console.warn("[Widget] composer request", error));
      })),
      attached(listen<number>("composer-hidden", (event) => { if (event.payload >= interactionEpochRef.current) closeComposer(); })),
    ]).then(() => { if (!cancelled) setComposerOwnerReady(true); })
      .catch((error) => console.warn("[Widget] composer owner initialization", error));
    return () => { cancelled = true; stops.forEach((stop) => stop()); };
  }, []);
  useEffect(() => {
    if (!composerOwnerReady) return;
    void invoke("composer_publish", { view: {
      visible: inputOpen || ctxMenu !== null, openToken: interactionEpochRef.current, mode: ctxMenu !== null ? "menu" : "input",
      connected, busy, autoHide: preferences.autoHide, scale: preferences.scale,
      review: motionReview, reviewEnabled: MOTION_REVIEW_ENABLED,
    } }).catch((error) => console.warn("[Widget] composer view", error));
  }, [composerOwnerReady, inputOpen, ctxMenu, connected, busy, preferences.autoHide, preferences.scale, motionReview]);

  /**
   * 把素材清单里的内容包围盒换算成窗口逻辑坐标矩形。
   * 用 stage 的 getBoundingClientRect（含 translateX(-50%)）叠加 img 的 offset 系列，
   * 既含舞台定位偏移、又不含呼吸缩放动画，测量值不会随动画抖动。
   * img 可能嵌在定位过的 .mascot-wrap 里，offset 系列要沿 offsetParent 链累计到 stage。
   */
  const measureContentBox = (): InteractiveBox | null => {
    const img = mascotRef.current;
    const stage = stageRef.current;
    const metrics = assetMetrics;
    if (!img || !stage) return null;
    // VRM 3D 角色：没有 2D 立绘的 contentBbox，用 VrmStage 投影出的模型渲染范围
    // （画布 CSS px 坐标）叠加画布在窗口里的位置。
    if (!metrics?.contentBbox) {
      const canvas = stage.querySelector<HTMLCanvasElement>("canvas.vrm-canvas");
      const rect = vrmBoxRef.current;
      if (!canvas || !rect) return null;
      const canvasRect = canvas.getBoundingClientRect();
      if (canvasRect.width <= 0 || canvasRect.height <= 0) return null;
      return {
        x: canvasRect.left + rect.x,
        y: canvasRect.top + rect.y,
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
      };
    }
    const baseW = metrics.canvasWidth || img.naturalWidth;
    const baseH = metrics.canvasHeight || img.naturalHeight;
    const boxW = img.offsetWidth;
    const boxH = img.offsetHeight;
    if (!baseW || !baseH || !boxW || !boxH) return null;
    // .mascot 是 object-fit: contain —— 图片在元素内等比居中绘制
    const drawScale = Math.min(boxW / baseW, boxH / baseH);
    let offsetX = img.offsetLeft;
    let offsetY = img.offsetTop;
    let parent = img.offsetParent as HTMLElement | null;
    while (parent && parent !== stage) {
      offsetX += parent.offsetLeft;
      offsetY += parent.offsetTop;
      parent = parent.offsetParent as HTMLElement | null;
    }
    const stageRect = stage.getBoundingClientRect();
    const drawX = stageRect.left + offsetX + (boxW - baseW * drawScale) / 2;
    const drawY = stageRect.top + offsetY + (boxH - baseH * drawScale) / 2;
    const [x0, y0, x1, y1] = metrics.contentBbox;
    return {
      x: drawX + x0 * drawScale,
      y: drawY + y0 * drawScale,
      width: Math.max(1, (x1 - x0 + 1) * drawScale),
      height: Math.max(1, (y1 - y0 + 1) * drawScale),
    };
  };

  /** Read actual visible boxes once, in the same viewport/revision as the role. */
  const collectControlGeometry = (role: InteractiveBox | null) => {
    const control = (el: HTMLElement | null | undefined, visible = true) => {
      if (!el || !visible) return { rect: null, visible: false };
      // Only horizontal clamping; retain the existing above/below and left/right layout direction.
      if (el.classList.contains("bubble") || el.classList.contains("voice-chip")) {
        el.style.translate = "";
        const raw = el.getBoundingClientRect();
        el.style.translate = `${horizontalClampOffset(raw.left, raw.width, window.innerWidth)}px 0`;
      }
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        visible: style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none",
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      };
    };
    return collectHitAreas(role, [
      control(bubbleRef.current, bubbleRef.current?.dataset.visible === "1"),
      control(composerRef.current, inputOpen),
      control(stageRef.current?.querySelector<HTMLElement>(".voice-chip")),
      control(ctxMenuRef.current, ctxMenu !== null),
    ], window.innerWidth, window.innerHeight);
  };

  /**
   * 同步角色几何：
   * 1. 舞台按角色内容矩形贴合（点击/拖拽/右键区域紧贴角色，不再是一大片固定区域）；
   * 2. 「贴边保留量」与「鼠标穿透区域」回传给 Rust 侧（保留量按内容包围盒推算，
   *    旧实现写死常量，换角色或调大小后切边位置就会错位）；
   * 3. 「角色内容矩形 + 抓手宽度」回传，贴边吸附的触发与落点改为角色基准 ——
   *    角色视觉贴边即吸附，吸附后只露抓手宽度，不再出现“角色贴边了却不吸附”。
   */
  const syncWidgetOverlayGeometry = (includeEdges: boolean): void => {
    const stage = stageRef.current;
    if (includeEdges && stage) {
      // 先把舞台还原到自然布局再测量：内联贴合样式会让测量形成反馈回路。
      stage.style.left = "";
      stage.style.top = "";
      stage.style.width = "";
      stage.style.height = "";
      stage.style.transform = "";
    }
    const box = measureContentBox();
    let handle = WIDGET_HIDE_HANDLE_MIN;
    if (includeEdges && box) {
      handle = Math.min(
        WIDGET_HIDE_HANDLE_MAX,
        Math.max(
          WIDGET_HIDE_HANDLE_MIN,
          Math.round(Math.min(box.width, box.height) * WIDGET_HIDE_HANDLE_RATIO),
        ),
      );
      const edges = {
        // 吸附到屏幕左 / 右边缘时保留的宽度
        whenLeft: Math.round(window.innerWidth - box.x - box.width + handle),
        whenRight: Math.round(box.x + handle),
        // 吸附到屏幕上 / 下边缘时保留的高度
        whenTop: Math.round(window.innerHeight - box.y - box.height + handle),
        whenBottom: Math.round(box.y + handle),
      };
      void invoke("set_widget_visible_edges", { edges }).catch(() => {
        /* 非 Tauri 环境或后端不支持时忽略 */
      });
      void invoke("set_widget_content_rect", {
        rect: { x: box.x, y: box.y, width: box.width, height: box.height },
        handle,
      }).catch(() => {
        /* 同上 */
      });
    }
    if (includeEdges) {
      if (stage && box) {
        // 输入条的上移已由自然布局的 bottom: 68px 完成，不能再叠加一次。
        const pad = STAGE_HUG_PADDING;
        // VRM 3D：画布是固定 --mascot-size 方块（自然布局下位置稳定），
        // 舞台必须锚定画布矩形而不是动画中的内容矩形 —— 内容矩形每 2s 随动作
        // 重测，若用它驱动可见布局，角色动作一改变轮廓，整个角色就被舞台重摆
        // 拖着抖动/瞬移（录屏逐帧分析证实）。紧凑内容矩形仍原样回传 Rust
        // （吸附/鼠标穿透），只是不再影响可见布局。
        const vrmCanvas = assetMetrics?.contentBbox
          ? null
          : stage.querySelector<HTMLCanvasElement>("canvas.vrm-canvas");
        const hug = vrmCanvas ? vrmCanvas.getBoundingClientRect() : box;
        let top = hug.y - pad;
        if (preferences.hiddenEdge === "top") {
          // 上边缘隐藏（macOS 窗口越不过菜单栏）：角色在窗口内上移，
          // 上移量让内容下缘正好落在窗口顶部 handle 像素处，与其它三边的隐藏效果对齐。
          top -= Math.max(0, Math.round(box.y + box.height - handle));
        }
        stage.style.left = `${Math.round(hug.x - pad)}px`;
        stage.style.top = `${Math.round(top)}px`;
        stage.style.width = `${Math.round(hug.width + pad * 2)}px`;
        stage.style.height = `${Math.round(hug.height + pad * 2)}px`;
        stage.style.transform = "none";
      }
    }
    const pointerBox = measureContentBox();
    const suspended = inputOpen || ctxMenu !== null || pointerGestureRef.current || draggingRef.current;
    const hitAreas = collectControlGeometry(pointerBox);
    // macOS + GLB 动物才启用；输入条/菜单显示时整窗可点，避免漏算动态控件。
    void invoke("set_widget_interactive_area", {
      area: legacyHitArea(hitAreas.role, hitAreas.controls, WIDGET_INTERACTIVE_PADDING),
      animalAreas: {
        revision: ++geometryRevisionRef.current,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        enabled: glbDriven && pointerBox !== null,
        suspend: suspended,
        role: hitAreas.role,
        controls: hitAreas.controls,
      },
    }).catch(() => {
      /* 非 Tauri 环境或后端不支持时忽略 */
    });
  };
  syncOverlayRef.current = (includeEdges = true) => syncWidgetOverlayGeometry(includeEdges);

  /** VrmStage 模型范围回报：记下矩形并立即重跑几何同步（舞台贴合 + 内容吸附）。 */
  const handleVrmContentBox = useCallback(
    (rect: { x: number; y: number; width: number; height: number } | null): void => {
      vrmBoxRef.current = rect;
      syncOverlayRef.current?.();
    },
    [],
  );

  // 素材 / 缩放 / 气泡 / 输入条 / 隐藏边变化会同时改变内容位置与窗口高度，需重新测量。
  useLayoutEffect(() => {
    syncWidgetOverlayGeometry(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetMetrics, mascotArt, preferences.scale, preferences.autoHide, preferences.hiddenEdge, bubble, inputOpen, voiceEnabled, glbDriven]);

  // 右键菜单展开时把菜单本身并入可交互区域。
  useLayoutEffect(() => {
    syncWidgetOverlayGeometry(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctxMenu]);

  useEffect(() => {
    const onResize = (): void => syncOverlayRef.current();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const openContextMenu = (event: React.MouseEvent): void => {
    event.preventDefault();
    beginInteraction();
    setInputOpen(false); inputOpenRef.current = false;
    setCtxMenu({ x: event.clientX, y: event.clientY });
  };

  // 注意：胶囊整体受下方 `{voiceEnabled && …}` 门禁保护，语音总开关关闭时**不渲染**。
  // 因此这里的分支无需再判 voiceEnabled（原「无 / 语音未配置」是不可达死代码，已移除）。
  // 若要改成「总开关关闭时显示『无』」，需要同时放宽 :1951 的渲染门禁。
  const chipText =
    voiceMode === "listening"
      ? "听"
      : voiceMode === "sleeping"
        ? "静"
        : voiceMode === "starting"
          ? "·"
          : "关";
  const chipTitle =
    voiceMode === "listening"
      ? "聆听中：点击静默，右键关闭"
      : voiceMode === "sleeping"
        ? "静默中：点击唤醒"
        : "语音未开启：点击开启";

  const vrmPath = presentation?.asset?.vrm_path;
  const vrmPersonaId = presentation?.persona_id;
  const glbPath = presentation?.asset?.glb_path;
  // 动作以「真实播放状态」为准：音频还在放就是 speaking，音频一停立刻回落。
  // 只看服务端 state 会踩两个坑：/api/voice/synthesize 只发 conversation.response
  // 不发结束事件（状态卡在 speaking）；chat 侧的 completed 又早于音频播完。
  const activeTrigger = speaking ? "speaking" : triggerFor(state, emotion);
  const animalStageTrigger = inputOpen
    ? quietTriggerForInput(activeTrigger, true)
    : animalMobility.gait || animalMobility.phase !== "home"
      ? "idle"
      : activeTrigger;
  const activeSpriteSheet =
    spritesheets.find((sheet) => sheet.state_name === activeTrigger) ??
    spritesheets.find((sheet) => sheet.state_name === state) ??
    null;

  // 仅开发态的状态调试入口：只挂 window 对象，不渲染 DOM，不参与命中区/穿透计算。
  // handler 每次渲染刷新，effect 只挂载一次，避免闭包拿到旧 state/emotion。
  debugHandlersRef.current = {
    trigger: (name) => {
      if (!isQilingDebugState(name)) return stateRef.current;
      const effect = debugStateEffect(name);
      if (effect.widgetState) setState(effect.widgetState);
      if (effect.emotion) applyEmotion(effect.emotion);
      playTrigger(effect.trigger);
      if (effect.oneShot) {
        vrmOneShotFeedback(effect.oneShot);
        animalOneShotFeedback(effect.oneShot);
      }
      return effect.widgetState ?? stateRef.current;
    },
    reset: () => {
      setState(DEBUG_RESET_EFFECT.widgetState);
      applyEmotion(DEBUG_RESET_EFFECT.emotion);
      playTrigger(DEBUG_RESET_EFFECT.trigger);
      return DEBUG_RESET_EFFECT.widgetState;
    },
  };

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    window.__qilingDebug = {
      states: QILING_DEBUG_STATES,
      trigger: (name) => {
        const next = debugHandlersRef.current.trigger(name);
        console.info("[qiling-debug] trigger", name, "→", next);
        return next;
      },
      reset: () => {
        const next = debugHandlersRef.current.reset();
        console.info("[qiling-debug] reset →", next);
        return next;
      },
      current: () => stateRef.current,
    };
    return () => {
      delete window.__qilingDebug;
    };
  }, []);

  return (
    <div
      className="w-root"
      data-state={state}
      data-emotion={emotion}
      data-emotion-decay={emotionDecaying ? "fading" : "full"}
      data-vrm={vrmPath ? "1" : "0"}
      data-persona-style={presentation?.style ?? motionFamily}
      data-motion-family={motionFamily}
      data-interaction={interactionKind}
      data-action={action?.className ?? ""}
      data-fx={action?.fx ?? ""}
      data-alert={alert ? "1" : "0"}
      data-voice={voiceMode}
      data-speaking={speaking ? "1" : "0"}
      data-connected={connected}
      data-active={active ? "1" : "0"}
      data-input-open={inputOpen ? "1" : "0"}
      data-hidden-edge={preferences.hiddenEdge === "top" ? "top" : undefined}
    >
      <div
        className="stage"
        ref={stageRef}
        data-active={active ? "1" : "0"}
        style={{ "--mascot-size": `${MASCOT_BASE_SIZE * preferences.scale}px` } as CSSProperties}
        title="点击反馈（播报中打断）· 双击打开主界面 · 按住拖动 · 右键菜单输入"
        onPointerDown={startStageDrag}
        onMouseEnter={() => {
          if (inputOpenRef.current) return;
          playTrigger("hover");
        }}
        onMouseLeave={() => {
          if (state === "idle") applyEmotion("neutral");
        }}
        onMouseUp={() => {
          if (state === "idle") applyEmotion("neutral");
        }}
        onClick={(event) => {
          if (clickSuppressed()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          // 输入态点舞台 = 关闭输入框；草稿留在 composer 组件状态里，且不触发 click 动作。
          if (inputOpenRef.current) {
            closeComposer();
            return;
          }
          playTrigger("click");
          // 播报中点击 = 打断当前语音（与主界面 ⏹ 停止等价）
          if (speakingRef.current) {
            stopSpeaking();
            showBrief("已打断", 1600);
            void notifySpeechInterrupted();
            setCtxMenu(null);
            return;
          }
          // VRM：空闲时点击给一次性反馈动作（动画播完自动回当前状态）
          vrmOneShotFeedback("click");
          // GLB 动物：同样给一次性反馈动作
          animalOneShotFeedback("click");
          activateStage();
          setCtxMenu(null);
        }}
        onDoubleClick={(event) => {
          if (clickSuppressed()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (inputOpenRef.current) {
            closeComposer();
            return;
          }
          void openMainUiManual("chat");
        }}
        onContextMenu={(e) => {
          openContextMenu(e);
        }}
      >
        <div
          className="bubble"
          ref={bubbleRef}
          data-no-drag
          data-visible={bubble && !inputOpen ? "1" : "0"}
          aria-live="polite"
          tabIndex={bubble && !inputOpen ? 0 : -1}
          role={!connected && bubble === persistentHintRef.current ? "button" : undefined}
          title={!connected ? "点击打开主界面查看服务状态" : undefined}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            // 断连态气泡直达主界面；WS 本身每 3s 自动重连，挂件内不放详细诊断。
            if (!connected && bubble === persistentHintRef.current) void openMainUi();
          }}
        >
          {bubble}
        </div>
        <div
          className="widget-context"
          data-visible={(projectName && state !== "idle") || ERROR_STATES.has(state) ? "1" : "0"}
          aria-hidden="true"
        >
          {projectName && <span className="widget-context-project">{projectName}</span>}
          {ERROR_STATES.has(state) && (
            <span className="widget-context-state">{STATE_LABEL[state] ?? state}</span>
          )}
        </div>
        {MOTION_REVIEW_ENABLED && motionReview && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute", top: 4, left: 8, zIndex: 30,
              padding: "2px 8px", borderRadius: 8,
              background: "rgba(18,20,24,.78)", color: "#fff",
              fontSize: 11, lineHeight: "16px", pointerEvents: "none",
              whiteSpace: "nowrap",
            }}
          >
            动作检阅 · {reviewClip ?? "准备中…"}
          </div>
        )}
        {glbPath && glbPersonaId ? (
          <div className="mascot mascot-wrap" data-animal="1">
            <img
              className="mascot-base"
              ref={mascotRef}
              src={mascotArt}
              alt={`栖灵 ${bubble || (connected ? "状态正常" : "服务未连接")}`}
              draggable={false}
              data-hidden="1"
            />
            <Suspense fallback={null}>
              <AnimalStage
                personaId={glbPersonaId}
                glbPath={glbPath}
                trigger={animalStageTrigger}
                presentation={presentation}
                oneShot={animalOneShot}
                onContentBox={handleVrmContentBox}
                gait={animalMobility.gait}
                facing={stageFacingForInput(animalMobility.facing, inputOpen)}
                inputOpen={inputOpen}
                mobilityPhase={animalMobility.phase}
                review={MOTION_REVIEW_ENABLED && motionReview}
                onReviewClip={MOTION_REVIEW_ENABLED ? setReviewClip : undefined}
                assetVersion="v6-s4-20261109"
              />
            </Suspense>
          </div>
        ) : vrmPath && vrmPersonaId ? (
          <div className="mascot mascot-wrap" data-vrm="1">
            <img
              className="mascot-base"
              ref={mascotRef}
              src={mascotArt}
              alt={`栖灵 ${bubble || (connected ? "状态正常" : "服务未连接")}`}
              draggable={false}
              data-hidden="1"
            />
            <Suspense fallback={null}>
              <VrmStage
                personaId={vrmPersonaId}
                vrmPath={vrmPath}
                trigger={activeTrigger}
                emotion={emotion}
                vrmConfig={presentation?.vrm}
                idleIntervalMs={idleActionIntervalMs}
                oneShot={vrmOneShot}
                onContentBox={handleVrmContentBox}
              />
            </Suspense>
          </div>
        ) : activeSpriteSheet && layersPersonaId ? (
          <div className="mascot mascot-wrap" data-sprite="1">
            <img
              className="mascot-base"
              ref={mascotRef}
              src={mascotArt}
              alt={`栖灵 ${bubble || (connected ? "状态正常" : "服务未连接")}`}
              draggable={false}
              data-hidden="1"
            />
            <div className="mascot-sprite-stage">
              <SpriteSheetStage
                personaId={layersPersonaId}
                sheet={activeSpriteSheet}
              />
            </div>
          </div>
        ) : layers && layersPersonaId ? (
          <div className="mascot mascot-wrap" data-layers="1">
            <img
              className="mascot-base"
              ref={mascotRef}
              src={mascotArt}
              alt={`栖灵 ${bubble || (connected ? "状态正常" : "服务未连接")}`}
              draggable={false}
              data-hidden="1"
            />
            <div className="mascot-layers">
              {layers.map((layer) => (
                <FramedLayer
                  key={layer.id || `${layer.z}-${layer.file}`}
                  personaId={layersPersonaId}
                  layer={layer}
                  trigger={activeTrigger}
                  state={state}
                />
              ))}
            </div>
          </div>
        ) : vrmDriven ? null : (
          <img
            className="mascot"
            ref={mascotRef}
            src={mascotArt}
            alt={`栖灵 ${bubble || (connected ? "状态正常" : "服务未连接")}`}
            draggable={false}
          />
        )}

        {/* Phase 3: 触摸/悬停区域反应 */}
        <div 
          className="hover-zone hover-zone-head"
          onMouseEnter={() => {
            if (inputOpenRef.current) return;
            playTrigger("hover");
            showBrief("❤", 1200);
          }}
          aria-hidden="true"
        />
        <div 
          className="hover-zone hover-zone-body"
          onMouseEnter={() => {
            if (inputOpenRef.current) return;
            playTrigger("hover");
            showBrief("...", 1000);
          }}
          aria-hidden="true"
        />

        <div className="fx-layer" aria-hidden="true">
          <span className="fx-sparkle" />
          <span className="fx-magic" />
          <span className="fx-speed" />
          <span className="fx-thought" />
          <span className="fx-question" />
          <span className="fx-note" />
        </div>

        <div className="badge">
          <span className="badge-thinking">···</span>
          <span className="badge-question">?</span>
          <span className="badge-warn">!</span>
          <span className="badge-done">✓</span>
          <span className="badge-ring" />
        </div>

        <div className="waves" aria-hidden="true">
          <i /><i /><i />
        </div>

        {voiceEnabled && (
          <button
            className={`voice-chip voice-${voiceMode}`}
            data-no-drag
            title={chipTitle}
            aria-label={chipTitle}
            onClick={(e) => {
              e.stopPropagation();
              toggleVoiceState();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              disableAlwaysListen();
            }}
          >
            <span className="voice-dot" />
            <span>{chipText}</span>
          </button>
        )}
      </div>

    </div>
  );
}
