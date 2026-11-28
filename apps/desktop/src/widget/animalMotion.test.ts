import { describe, expect, it } from "vitest";

import {
  animalMotionMetrics,
  canPlayLocomotion,
  isLocomotionClip,
  isQuietIdleClip,
  resolveAnimalClip,
} from "./animalMotion";
import type { AnimalMotionConfig } from "../api";

const config: AnimalMotionConfig = {
  model: "model.glb",
  motionSet: "cat_v1",
  actions: {
    idle: [{ clip: "sit_idle" }],
    project: [{ clip: "walk" }],
    success: [{ clip: "jump" }],
  },
  fallbacks: { idle: ["walk"] },
};

describe("animal motion resolution", () => {
  it("用配置选择抽象动作，而不是把猫狗名写死在前端", () => {
    expect(resolveAnimalClip(config, "idle", ["sit_idle", "walk"])).toBe("sit_idle");
    expect(resolveAnimalClip(config, "project", ["walk", "run"])).toBe("walk");
  });

  it("固定动作缺 clip 时不会回退成移动动作", () => {
    expect(resolveAnimalClip(config, "idle", ["walk"])).toBeNull();
    expect(resolveAnimalClip(config, "unknown", ["walk"])).toBeNull();
    expect(resolveAnimalClip(config, "idle", [])).toBeNull();
  });

  it("固定动作的主候选也不能直接配置成移动动作", () => {
    const locomotionOnly = {
      actions: { idle: [{ clip: "walk" }], success: [{ clip: "run" }] },
    } as unknown as AnimalMotionConfig;

    expect(resolveAnimalClip(locomotionOnly, "idle", ["walk", "idle"])).toBe("idle");
    expect(resolveAnimalClip(locomotionOnly, "success", ["run"])).toBeNull();
    expect(resolveAnimalClip(config, "project", ["run", "walk"])).toBe("walk");
  });

  it("识别配置里尚未补上资产的 trigger", () => {
    expect(animalMotionMetrics(config, ["idle", "click"]).missing).toContain("click");
    expect(animalMotionMetrics(config, ["idle", "project", "success"]).resolved).toBe(true);
  });

  it("兼容旧式单对象和字符串动作配置", () => {
    const legacy = {
      actions: {
        idle: { clip: "sit_idle" },
        project: ["walk", { clip: "run", weight: 0.5 }],
      },
      fallbacks: { idle: { clip: "walk" } },
    } as unknown as AnimalMotionConfig;

    expect(resolveAnimalClip(legacy, "idle", ["sit_idle", "walk"])).toBe("sit_idle");
    expect(resolveAnimalClip(legacy, "project", ["walk", "run"])).toBe("walk");
    expect(resolveAnimalClip(legacy, "missing", ["run"])).toBeNull();
    expect(animalMotionMetrics(legacy, ["idle", "project"])).toEqual({
      missing: [],
      resolved: true,
    });
  });

  it("残缺动作配置不会让前端解析抛错", () => {
    const broken = {
      actions: {
        idle: { clip: 42 },
        executing: [{ weight: 1 }, null],
      },
      fallbacks: { idle: [null, { clip: "walk" }] },
    } as unknown as AnimalMotionConfig;

    expect(resolveAnimalClip(broken, "idle", ["walk", "run"])).toBeNull();
    expect(animalMotionMetrics(broken, ["idle", "executing"]).missing).toEqual([
      "idle",
      "executing",
    ]);
  });
});

describe("走跑 clip 硬护栏", () => {
  it("四个位移 clip 全被识别，撒娇与起身过渡不属于安静待机", () => {
    for (const clip of ["walk", "run", "batch_walk", "batch_run"]) {
      expect(isLocomotionClip(clip)).toBe(true);
      expect(isQuietIdleClip(clip)).toBe(false);
    }
    expect(isLocomotionClip("WALK")).toBe(true);
    expect(isLocomotionClip("sit_idle")).toBe(false);
    expect(isQuietIdleClip("batch_sajiao")).toBe(false);
    expect(isQuietIdleClip("sit_idle")).toBe(true);
    expect(isQuietIdleClip("batch_idle")).toBe(true);
  });

  it("窗口静止或角色正对屏幕时禁止位移", () => {
    expect(canPlayLocomotion(null, "right")).toBe(false);
    expect(canPlayLocomotion("walk", "front")).toBe(false);
    expect(canPlayLocomotion("run", "left")).toBe(true);
    expect(canPlayLocomotion("walk", "right")).toBe(true);
  });

  it("静止态的 project 不再解析到 stand_up / walk，而是安静坐姿", () => {
    const stationary = {
      actions: {
        idle: [{ clip: "sit_idle" }],
        project: [{ clip: "stand_up" }, { clip: "walk" }],
      },
      fallbacks: { idle: ["sit_idle"] },
    } as unknown as AnimalMotionConfig;
    const available = ["sit_idle", "stand_up", "walk"];

    expect(resolveAnimalClip(stationary, "project", available)).toBe("stand_up");
    expect(
      resolveAnimalClip(stationary, "project", available, { allowLocomotion: false }),
    ).toBe("sit_idle");
    expect(
      resolveAnimalClip(stationary, "project", ["walk"], { allowLocomotion: false }),
    ).toBeNull();
  });
});
