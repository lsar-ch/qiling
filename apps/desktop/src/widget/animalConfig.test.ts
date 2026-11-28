import { describe, expect, it } from "vitest";

import petMotion from "../../../../data/persona-assets/pet_cat_walk_test/animal-motion.json";
import petManifest from "../../../../data/persona-assets/pet_cat_walk_test/manifest.json";

import animalContract from "./fixtures/animalContract.json";
import { resolveAnimalClip } from "./animalMotion";
import { bridgeClipFor } from "./animalTransition";

const CONFIGS = {
  pet_cat_walk_test: { motion: petMotion, manifest: petManifest },
};
const PERSONAS = Object.keys(CONFIGS) as (keyof typeof CONFIGS)[];

const TRIGGERS = [
  "idle", "listening", "thinking", "speaking", "executing", "awaiting_approval",
  "success", "error", "click", "project", "hover",
] as const;

describe.each(PERSONAS)("persona %s 的配置与 GLB 清单一致", (persona) => {
  const motion: Record<string, unknown> = CONFIGS[persona].motion;
  const manifest: Record<string, unknown> = CONFIGS[persona].manifest;
  const clips = (manifest.clips as { clip: string }[]).map((item) => item.clip);
  const actions = motion.actions as Record<string, unknown>;

  it("11 个 trigger 全部有配置，且都能解析到 GLB 里存在的 clip", () => {
    for (const trigger of TRIGGERS) {
      expect(actions[trigger], `缺 trigger: ${trigger}`).toBeTruthy();
      const clip = resolveAnimalClip(motion as never, trigger, clips);
      expect(clip, `无法解析 ${trigger}`).not.toBeNull();
      expect(clips).toContain(clip as string);
    }
  });

  it("idleCycle 引用的 clip 全部在 GLB 里", () => {
    const cycle = (motion.idleCycle as string[]) ?? [];
    expect(cycle.length).toBeGreaterThan(0);
    for (const clip of cycle) expect(clips).toContain(clip);
  });

  it("project（站）↔ thinking（坐）过渡链正确插入桥接", () => {
    const think = resolveAnimalClip(motion as never, "thinking", clips);
    const walkClip = "batch_walk";
    // 站 → 坐：需要 sit_down
    expect(bridgeClipFor(walkClip, think, clips)).toBe("sit_down");
    // 坐 → 站：需要 stand_up
    expect(bridgeClipFor(think, walkClip, clips)).toBe("stand_up");
    // 同族（坐→坐）不桥接
    const idle = resolveAnimalClip(motion as never, "idle", clips);
    expect(bridgeClipFor(think, idle, clips)).toBeNull();
  });

  it("manifest clipCount 与清单一致且 root_motion 全为原地", () => {
    expect(manifest.clipCount).toBe(clips.length);
    const rows = manifest.clips as { root_motion: string; skeleton_id: string; source: string; license: string }[];
    for (const row of rows) {
      expect(row.root_motion).toBe("in_place");
      expect(row.source.length).toBeGreaterThan(0);
      expect(row.license.length).toBeGreaterThan(0);
      expect(row.skeleton_id).toMatch(/^sha256:[0-9a-f]{32}$/);
    }
  });

  it("sit_idle 时长与 v5 定稿一致（4.8s），轮播才能完整播完", () => {
    const rows = manifest.clips as { clip: string; duration_s: number }[];
    const sit = rows.find((row) => row.clip === "sit_idle");
    expect(sit?.duration_s).toBeCloseTo(4.8, 4);
    expect((manifest.glb as { file: string }).file).toBe("model.glb");
  });
});

describe("已跟踪动作契约夹具", () => {
  const motion = { actions: animalContract.actions };
  const clips = animalContract.clips;

  it("11 个 trigger 均解析到新指定 clip", () => {
    const resolved = Object.fromEntries(
      TRIGGERS.map((trigger) => [trigger, resolveAnimalClip(motion as never, trigger, clips)]),
    );
    expect(resolved.idle).toBe("sit_down");
    expect(resolved.listening).toBe("idle");
    expect(resolved.thinking).toBe("knead");
    expect(resolved.speaking).toBe("lick_paw");
    expect(resolved.executing).toBe("batch_idle2");
    expect(resolved.awaiting_approval).toBe("tap_paw_once");
    expect(resolved.success).toBe("batch_sajiao");
    expect(resolved.error).toBe("batch_idle1");
    expect(resolved.click).toBe("stretch");
    expect(resolved.project).toBe("stand_up");
    expect(resolved.hover).toBe("hiss");
  });

  it("batch_walk / batch_run 不再作为已解析动作，旧 walk/run 已弃用", () => {
    for (const trigger of TRIGGERS) {
      const clip = resolveAnimalClip(motion as never, trigger, clips);
      if (clip === "batch_walk" || clip === "batch_run") {
        expect(trigger).toBe("project");
      }
      expect(clip).not.toBe("walk");
      expect(clip).not.toBe("run");
    }
  });

  it("契约清单覆盖 39 条 clip", () => {
    expect(clips).toHaveLength(39);
  });
});
