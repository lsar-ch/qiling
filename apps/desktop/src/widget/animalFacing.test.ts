import { describe, expect, it } from "vitest";

import { canPlayLocomotion } from "./animalMotion";
import { animalFacingForDelta, animalYawForFacing, stageFacingForInput } from "./animalFacing";

describe("animal facing", () => {
  it("把水平位移映射为左右朝向，小位移回到正面", () => {
    expect(animalFacingForDelta(-20)).toBe("left");
    expect(animalFacingForDelta(20)).toBe("right");
    expect(animalFacingForDelta(2)).toBe("front");
  });

  it("正面模型的左侧对应屏幕左侧，右侧对应屏幕右侧", () => {
    expect(animalYawForFacing("left")).toBeCloseTo(-Math.PI / 2);
    expect(animalYawForFacing("right")).toBeCloseTo(Math.PI / 2);
    expect(animalYawForFacing("front")).toBe(0);
  });

  it("输入态即使原本处于左右侧身，解析出的舞台朝向仍为正对屏幕", () => {
    expect(stageFacingForInput("left", true)).toBe("front");
    expect(stageFacingForInput("right", true)).toBe("front");
    expect(stageFacingForInput("front", true)).toBe("front");
    expect(stageFacingForInput("left", false)).toBe("left");
    expect(stageFacingForInput("right", false)).toBe("right");
    expect(stageFacingForInput("front", false)).toBe("front");
  });

  it("输入态强制正面后，走跑硬护栏自然关闭", () => {
    expect(canPlayLocomotion("walk", stageFacingForInput("left", true))).toBe(false);
    expect(canPlayLocomotion("run", stageFacingForInput("right", true))).toBe(false);
    expect(canPlayLocomotion("walk", stageFacingForInput("left", false))).toBe(true);
    expect(canPlayLocomotion("run", stageFacingForInput("right", false))).toBe(true);
  });
});
