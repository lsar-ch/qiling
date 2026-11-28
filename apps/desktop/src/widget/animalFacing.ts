export type AnimalFacing = "front" | "left" | "right";

export function animalFacingForDelta(dx: number, threshold = 12): AnimalFacing {
  if (dx < -threshold) return "left";
  if (dx > threshold) return "right";
  return "front";
}

export function animalYawForFacing(facing: AnimalFacing): number {
  if (facing === "left") return -Math.PI / 2;
  if (facing === "right") return Math.PI / 2;
  return 0;
}

/** 输入框激活时强制正对屏幕，避免停在左右侧身（并因此自然禁止走跑 clip）。 */
export function stageFacingForInput(facing: AnimalFacing, inputOpen: boolean): AnimalFacing {
  return inputOpen ? "front" : facing;
}
