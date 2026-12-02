import { describe, expect, it } from "vitest";

import {
  IDLE_CYCLE_DWELL_MS,
  SIT_IDLE_DWELL_MARGIN_MS,
  animalLoopModeFor,
  animalTimeScaleFor,
  idleCycleDwellMs,
} from "./AnimalStage";
import * as THREE from "three";

describe("animal loop mode", () => {
  it("walk/run 单向前进，必须 LoopRepeat", () => {
    expect(animalLoopModeFor("executing", "walk")).toBe(THREE.LoopRepeat);
    expect(animalLoopModeFor("executing", "run")).toBe(THREE.LoopRepeat);
    // gait 路径会把 gait 名当作第一个参数传入，也必须保持循环
    expect(animalLoopModeFor("walk", "walk")).toBe(THREE.LoopRepeat);
  });

  it("batch_walk / batch_run 在 gait 名作第一参数时也必须是 LoopRepeat", () => {
    expect(animalLoopModeFor("walk", "batch_walk")).toBe(THREE.LoopRepeat);
    expect(animalLoopModeFor("run", "batch_run")).toBe(THREE.LoopRepeat);
    expect(animalLoopModeFor("executing", "batch_walk")).toBe(THREE.LoopRepeat);
    expect(animalLoopModeFor("executing", "batch_run")).toBe(THREE.LoopRepeat);
  });

  it("one-shot 动作只播一次", () => {
    expect(animalLoopModeFor("success", "jump")).toBe(THREE.LoopOnce);
  });

  it("闲置/坐姿等循环动作原地单向循环，不往返倒放", () => {
    for (const clip of ["sit_idle", "idle_tail", "pose_sit_tall", "sleep", "idle"]) {
      expect(animalLoopModeFor("idle", clip)).toBe(THREE.LoopRepeat);
      expect(animalLoopModeFor("idle", clip)).not.toBe(THREE.LoopPingPong);
    }
  });

  it("只放慢 idle_tail 以匹配 Blender 24fps 下的 86 帧周期", () => {
    expect(animalTimeScaleFor("idle_tail")).toBeCloseTo(68 / 86);
    expect(animalTimeScaleFor("sit_idle")).toBe(1);
    // 走跑统一播 batch_*，gait=run 不再回落 walk 提速
    expect(animalTimeScaleFor("walk", "run")).toBe(1);
  });

  it("batch_walk / batch_run 在 gait 名路径下 timeScale 均为 1", () => {
    expect(animalTimeScaleFor("batch_walk", "walk")).toBe(1);
    expect(animalTimeScaleFor("batch_run", "run")).toBe(1);
  });
});

describe("idle 轮播展示时长", () => {
  const clips = [
    new THREE.AnimationClip("idle", 5.2917, []),
    new THREE.AnimationClip("sit_idle", 4.8, []), // v5：按 v17 轨迹重建并拉长到 4.8s
    new THREE.AnimationClip("idle_tail", 2.8333, []),
  ];

  it("sit_idle 完整播完一遍才切换，且留出 crossFade / 节流余量", () => {
    expect(idleCycleDwellMs(clips, "sit_idle")).toBe(4800 + SIT_IDLE_DWELL_MARGIN_MS);
    expect(idleCycleDwellMs(clips, "sit_idle")).toBeGreaterThan(IDLE_CYCLE_DWELL_MS);
  });

  it("其余 clip 按自身时长加余量停留，缺资产时回退默认时长", () => {
    expect(idleCycleDwellMs(clips, "idle")).toBe(
      Math.max(1, Math.ceil((5.2917 / 1) * 1000)) + SIT_IDLE_DWELL_MARGIN_MS,
    );
    expect(idleCycleDwellMs(clips, "idle_tail")).toBe(
      Math.max(1, Math.ceil((2.8333 / (68 / 86)) * 1000)) + SIT_IDLE_DWELL_MARGIN_MS,
    );
    expect(idleCycleDwellMs(clips, "sleep")).toBe(IDLE_CYCLE_DWELL_MS);
    expect(idleCycleDwellMs(clips, "walk")).toBe(IDLE_CYCLE_DWELL_MS);
  });

  it("缺 clip 或时长非法时安全回退到默认展示时长", () => {
    expect(idleCycleDwellMs([], "sit_idle")).toBe(IDLE_CYCLE_DWELL_MS);
    expect(idleCycleDwellMs([new THREE.AnimationClip("sit_idle", 0, [])], "sit_idle"))
      .toBe(IDLE_CYCLE_DWELL_MS);
  });

  it("资产再次改长度时无需手改常量", () => {
    const longer = [new THREE.AnimationClip("sit_idle", 5, [])];
    expect(idleCycleDwellMs(longer, "sit_idle")).toBe(5000 + SIT_IDLE_DWELL_MARGIN_MS);
  });
});
