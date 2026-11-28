import type { AnimalMotionAction, AnimalMotionConfig } from "../api";
import type { AnimalFacing, AnimalGait } from "./animalMobility";

export interface AnimalMotionMetrics {
  missing: string[];
  resolved: boolean;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function asClipName(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  const record = asRecord(value);
  return record && typeof record.clip === "string" && record.clip.trim()
    ? record.clip.trim()
    : null;
}

/** 位移 clip 白名单：只有窗口真实移动且角色侧身时才允许播放。 */
const LOCOMOTION_CLIPS: ReadonlySet<string> = new Set([
  "walk",
  "run",
  "batch_walk",
  "batch_run",
]);

export function isLocomotionClip(name: string): boolean {
  return LOCOMOTION_CLIPS.has(name.trim().toLowerCase());
}

/** 安静待命：排除位移、起身过渡与大幅撒娇，避免输入态轮播到大动作。 */
export function isQuietIdleClip(name: string): boolean {
  const clip = name.trim().toLowerCase();
  if (!clip || isLocomotionClip(clip)) return false;
  return !["batch_sajiao", "walk_start", "walk_stop", "jump_once"].includes(clip);
}

/**
 * 走跑硬护栏：gait 为空（窗口静止）或角色正对屏幕（未侧身）时一律禁止位移 clip。
 */
export function canPlayLocomotion(
  gait: AnimalGait | null,
  facing: AnimalFacing,
): boolean {
  return gait !== null && (facing === "left" || facing === "right");
}

function normalizeActionList(value: unknown): AnimalMotionAction[] {
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap((item) => {
    const clip = asClipName(item);
    if (!clip) return [];
    const record = asRecord(item);
    const action: AnimalMotionAction = { clip };
    for (const key of ["repeat", "timeScale", "weight", "cooldownMs"] as const) {
      if (record && typeof record[key] === "number") action[key] = record[key];
    }
    return [action];
  });
}

function normalizeAnimalMotionConfig(
  config: AnimalMotionConfig | undefined,
): AnimalMotionConfig | undefined {
  const record = asRecord(config);
  if (!record) return undefined;
  const rawActions = asRecord(record.actions) ?? {};
  const actions = Object.fromEntries(
    Object.entries(rawActions)
      .map(([trigger, value]) => [trigger, normalizeActionList(value)] as const)
      .filter(([, candidates]) => candidates.length > 0),
  );
  const rawFallbacks = asRecord(record.fallbacks) ?? {};
  const fallbacks = Object.fromEntries(
    Object.entries(rawFallbacks)
      .map(([trigger, value]) => [
        trigger,
        (Array.isArray(value) ? value : [value])
          .map(asClipName)
          .filter((name): name is string => Boolean(name)),
      ] as const)
      .filter(([, names]) => names.length > 0),
  );
  return {
    ...(record as unknown as AnimalMotionConfig),
    actions,
    ...(Object.keys(fallbacks).length > 0 ? { fallbacks } : {}),
  };
}

export interface AnimalClipResolutionOptions {
  /** 窗口静止/正面或输入态时传 false：project 不得解析到任何位移 clip。 */
  allowLocomotion?: boolean;
}

/**
 * 动作候选 → 实际 clip。固定动作只允许静态动作兜底，不能退回 walk/run；
 * project 仅在 allowLocomotion 为真时允许使用移动动作。
 */
export function resolveAnimalClip(
  config: AnimalMotionConfig | undefined,
  trigger: string,
  available: string[],
  options: AnimalClipResolutionOptions = {},
): string | null {
  if (available.length === 0) return null;
  const normalized = normalizeAnimalMotionConfig(config);
  const allowLocomotion = options.allowLocomotion !== false;
  const isLocomotionTrigger = trigger === "project";
  const permitted = (name: string): boolean => {
    if (isLocomotionClip(name)) return isLocomotionTrigger && allowLocomotion;
    // project 是位移语义；静止时整族都不参与，避免解析到 stand_up 后误接 walk。
    return !isLocomotionTrigger || allowLocomotion;
  };
  const candidates = (normalized?.actions[trigger] ?? []).filter((item) =>
    permitted(item.clip),
  );
  const fromTrigger = candidates.find((item) => available.includes(item.clip));
  if (fromTrigger) return fromTrigger.clip;

  const fallbacks = (normalized?.fallbacks?.[trigger] ?? []).filter(permitted);
  const fromFallback = fallbacks.find((name) => available.includes(name));
  if (fromFallback) return fromFallback;

  const stationaryFallbacks = (normalized?.fallbacks?.idle ?? [
    "sit_idle",
    "sleep",
    "crouch",
    "idle",
  ]).filter((name) => !isLocomotionClip(name));
  return stationaryFallbacks.find((name) => available.includes(name)) ?? null;
}

export function animalMotionMetrics(config: AnimalMotionConfig | undefined, triggers: string[]): AnimalMotionMetrics {
  const normalized = normalizeAnimalMotionConfig(config);
  const names = new Set(Object.values(normalized?.actions ?? {}).flat().map((item) => item.clip));
  const missing = triggers.filter((trigger) => !normalized?.actions[trigger]?.length);
  return { missing, resolved: missing.length === 0 && names.size > 0 };
}
