import { describe, expect, it } from "vitest";
import { clipHitRect, collectHitAreas, horizontalClampOffset, legacyHitArea, OVERLAY_SAFE_MARGIN } from "./widgetHitAreas";

const role = { x: 40, y: 110, width: 130, height: 200 };
describe("widget control geometry", () => {
  it("includes bubble, composer, voice and menu in the same CSS viewport", () => {
    const rects = [
      { x: 8, y: 20, width: 224, height: 60 },
      { x: 8, y: 334, width: 224, height: 40 },
      { x: 170, y: 90, width: 43, height: 22 },
      { x: 10, y: 160, width: 188, height: 170 },
    ];
    expect(collectHitAreas(role, rects.map((rect) => ({ rect, visible: true })), 240, 380))
      .toEqual({ role, controls: rects });
    const legacy = legacyHitArea(role, rects, 16)!;
    expect(legacy.y).toBe(4);
    expect(legacy.y + legacy.height).toBe(390);
  });
  it("excludes hidden, missing, invalid, zero and off-window controls", () => {
    const controls = [
      { rect: role, visible: false }, { rect: null, visible: true },
      { rect: { ...role, width: 0 }, visible: true },
      { rect: { ...role, x: NaN }, visible: true },
      { rect: { ...role, x: 500 }, visible: true },
    ];
    expect(collectHitAreas(null, controls, 240, 380)).toEqual({ role: null, controls: [] });
    expect(legacyHitArea(null, [], 16)).toBeNull();
  });
  it("clips negative and partially visible rectangles without moving the role", () => {
    expect(clipHitRect({ x: -10, y: -20, width: 30, height: 40 }, 240, 380))
      .toEqual({ x: 0, y: 0, width: 20, height: 20 });
    expect(clipHitRect(role, 0, 380)).toBeNull();
  });
  it("keeps 240px overlays within the 8px side margins without flipping them", () => {
    const width = Math.min(260, 240 - 2 * OVERLAY_SAFE_MARGIN);
    expect(width).toBe(224);
    for (const x of [-30, 8, 30, 220]) {
      const clamped = x + horizontalClampOffset(x, width, 240);
      expect(clamped).toBeGreaterThanOrEqual(8);
      expect(clamped + width).toBeLessThanOrEqual(232);
    }
    expect(horizontalClampOffset(NaN, width, 240)).toBe(0);
    // Production CSS declarations are checked by the Rust include_str test (no Node typings/dependency).
  });
});
