/** Window CSS-pixel geometry; no layout, focus, or animation side effects. */
export type HitRect = { x: number; y: number; width: number; height: number };
export type VisibleControl = { rect: HitRect | null; visible: boolean };
export const OVERLAY_SAFE_MARGIN = 8;

export function clipHitRect(rect: HitRect | null, width: number, height: number): HitRect | null {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height, width, height].every(Number.isFinite)
    || rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null;
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

export function collectHitAreas(role: HitRect | null, controls: readonly VisibleControl[], width: number, height: number) {
  return {
    role: clipHitRect(role, width, height),
    controls: controls.flatMap((control) => {
      const rect = control.visible ? clipHitRect(control.rect, width, height) : null;
      return rect ? [rect] : [];
    }),
  };
}

/** Legacy single-box fallback includes every control, not only the menu. */
export function legacyHitArea(role: HitRect | null, controls: readonly HitRect[], padding: number): HitRect | null {
  const rects = role ? [role, ...controls] : [...controls];
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x)) - padding;
  const y = Math.min(...rects.map((r) => r.y)) - padding;
  return { x, y, width: Math.max(...rects.map((r) => r.x + r.width)) + padding - x,
    height: Math.max(...rects.map((r) => r.y + r.height)) + padding - y };
}

export function horizontalClampOffset(x: number, width: number, viewportWidth: number): number {
  if (![x, width, viewportWidth].every(Number.isFinite)) return 0;
  const available = Math.max(0, viewportWidth - 2 * OVERLAY_SAFE_MARGIN);
  return Math.max(OVERLAY_SAFE_MARGIN, Math.min(x, viewportWidth - OVERLAY_SAFE_MARGIN - Math.min(width, available))) - x;
}
