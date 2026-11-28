/**
 * 动物面部控制公共层。
 *
 * 当前启用 gaze 与 blink 两个通道；后续 mouth / tongue / brow 按同样方式追加，
 * 每个角色通过 adapter 声明自己的节点名与幅度，公共层不认识具体资产。
 *
 * 输入来自原生光标轮询事件 widget-gaze（透明挂件穿透时 WebView 收不到 mousemove）。
 */
export interface AnimalGaze {
  x: number;
  y: number;
}

type GazeListener = (gaze: AnimalGaze) => void;

const IDLE_RESET_MS = 3000;
const listeners = new Set<GazeListener>();
let current: AnimalGaze = { x: 0, y: 0 };
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function clamp(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

function emit(gaze: AnimalGaze): void {
  current = gaze;
  for (const listener of listeners) {
    try {
      listener(gaze);
    } catch {
      // 一个坏监听器不应阻断其余通道。
    }
  }
}

/** 发布归一化视线；事件停止时兜底回中，避免眼睛长期停在边缘。 */
export function publishGaze(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  emit({ x: clamp(x), y: clamp(y) });
  if (resetTimer !== null) clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    resetTimer = null;
    emit({ x: 0, y: 0 });
  }, IDLE_RESET_MS);
}

export function subscribeGaze(listener: GazeListener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

export function resetGaze(): void {
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  emit({ x: 0, y: 0 });
}

export interface AnimalFaceAdapter {
  /** three.js 中的眼骨名。转骨而非转节点：蒙皮眼球会随头骨动画一起走。 */
  gazeBones: readonly string[];
  /** 水平视线幅度（弧度）。垂直转 eye_master 会露白球，暂不启用。 */
  yawRad: number;
  /** 指数阻尼系数，越大跟随越紧。 */
  smoothing: number;
  /** 眨眼时临时隐藏的眼球网格名（父节点会连带虹膜/瞳孔）。 */
  blinkMeshes: readonly string[];
}

/**
 * 蓝猫正式资产与实验资产共用同一套眼骨/眼球命名，因此两条都声明 adapter。
 * 金毛后续只需在这里加一条，公共层不用改。
 */
export const ANIMAL_FACE_ADAPTERS: Readonly<Record<string, AnimalFaceAdapter>> = {
  pet_cat_walk_test: {
    gazeBones: ["eye_masterL", "eye_masterR"],
    yawRad: 0.25,
    smoothing: 10,
    blinkMeshes: ["EyeL", "EyeR"],
  },
  pet_cat_eye_lab: {
    gazeBones: ["eye_masterL", "eye_masterR"],
    yawRad: 0.25,
    smoothing: 10,
    blinkMeshes: ["EyeL", "EyeR"],
  },
};

export function faceAdapterFor(personaId: string): AnimalFaceAdapter | null {
  return ANIMAL_FACE_ADAPTERS[personaId] ?? null;
}

/** 眨眼：随机 2–6 秒一次，单次 140ms 正弦脉冲。由渲染循环驱动，不额外起定时器。 */
const BLINK_MS = 200;

let nextBlinkAt = 0;
let blinkStart = -1;

export function resetBlink(now: number = performance.now()): void {
  blinkStart = -1;
  nextBlinkAt = now + 2000 + Math.random() * 4000;
}

/** 返回当前眨眼权重 0..1。未初始化时先排一次眨眼。 */
export function sampleBlink(now: number = performance.now()): number {
  if (nextBlinkAt === 0) resetBlink(now);
  if (blinkStart < 0 && now >= nextBlinkAt) blinkStart = now;
  if (blinkStart < 0) return 0;
  const elapsed = now - blinkStart;
  if (elapsed >= BLINK_MS) {
    blinkStart = -1;
    nextBlinkAt = now + 2000 + Math.random() * 4000;
    return 0;
  }
  return Math.sin((Math.PI * elapsed) / BLINK_MS);
}

export function demo(): void {
  const seen: AnimalGaze[] = [];
  const stop = subscribeGaze((gaze) => seen.push(gaze));
  publishGaze(2, -3);
  if (seen.at(-1)?.x !== 1 || seen.at(-1)?.y !== -1) throw new Error("gaze must clamp");
  resetGaze();
  stop();
  resetBlink(1000);
  if (sampleBlink(1000) !== 0) throw new Error("blink must start closed");
  if (sampleBlink(3000) <= 0) throw new Error("blink must fire after idle");
}
