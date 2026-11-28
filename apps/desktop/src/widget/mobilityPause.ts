export function mobilityPaused(paused: boolean, dragging: boolean): boolean {
  return paused || dragging;
}

export function advanceUnlessPaused<T>(paused: boolean, dragging: boolean, advance: () => T): T | null {
  return mobilityPaused(paused, dragging) ? null : advance();
}
