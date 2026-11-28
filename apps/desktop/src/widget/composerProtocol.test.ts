import { describe, expect, it } from "vitest";
import composerSource from "../components/Composer.tsx?raw";
import {
  compositionActive,
  draftAfterAck,
  focusLossCloseAllowed,
  FOCUS_LOSS_DEBOUNCE_MS,
  newerView,
  type ComposerView,
} from "./composerProtocol";
import { advanceUnlessPaused } from "./mobilityPause";

describe("independent composer safety", () => {
  it("IME Enter/Escape are guarded by local/native/229 and end-event grace", () => {
    expect(compositionActive(true, false, 13)).toBe(true);
    expect(compositionActive(false, true, 27)).toBe(true);
    expect(compositionActive(false, false, 229)).toBe(true);
    expect(compositionActive(false, false, 13, true)).toBe(true);
    expect(compositionActive(false, false, 13)).toBe(false);
    expect(compositionActive(false, false, 27)).toBe(false);
  });
  it("only an accepted matching submission clears draft; blur/errors/new edits cannot", () => {
    const ack = { requestId: "session:1", accepted: true, clearDraft: true };
    expect(draftAfterAck("你好", "你好", ack)).toBe("");
    expect(draftAfterAck("你好，继续编辑", "你好", ack)).toBe("你好，继续编辑");
    expect(draftAfterAck("你好", "你好", { ...ack, accepted: false })).toBe("你好");
    expect(draftAfterAck("你好", "你好", { ...ack, clearDraft: false })).toBe("你好");
  });
  it("a late ready response never replaces a newer published snapshot", () => {
    const current = { version: 10, visible: true } as ComposerView;
    expect(newerView(current, { version: 9, visible: false } as ComposerView)).toBe(current);
    expect(newerView(current, { ...current, version: 11, visible: false }).visible).toBe(false);
  });
  it("input/menu/drag pause blocks both simulation advancement and the subsequent move path", () => {
    let advanced = 0;
    const run = () => { advanced += 1; return { position: { x: 10, y: 20 } }; };
    for (const [paused, dragging] of [[true, false], [false, true], [true, true]]) {
      expect(advanceUnlessPaused(paused, dragging, run)).toBeNull();
    }
    expect(advanced).toBe(0);
    expect(advanceUnlessPaused(false, false, run)?.position).toEqual({ x: 10, y: 20 });
    expect(advanced).toBe(1);
  });
  it("focus-loss close skips IME composition and waits ~200ms", () => {
    expect(FOCUS_LOSS_DEBOUNCE_MS).toBe(200);
    expect(focusLossCloseAllowed(true, false)).toBe(false);
    expect(focusLossCloseAllowed(false, true)).toBe(false);
    expect(focusLossCloseAllowed(false, false)).toBe(true);
  });
  it("composer UI has no onBlur, no title row or × button, and closes on native focus loss", () => {
    expect(composerSource).not.toContain("onBlur=");
    expect(composerSource).not.toContain("给栖灵的短消息");
    expect(composerSource).not.toContain('aria-label="收起"');
    expect(composerSource).toContain("composer-focus-changed");
    expect(composerSource).toContain("FOCUS_LOSS_DEBOUNCE_MS");
    // 关闭请求的 ack 不携带 clearDraft，草稿不会被窗口级失焦清空。
    expect(
      draftAfterAck("未发送草稿", "", {
        requestId: "session:1",
        accepted: true,
        clearDraft: false,
      }),
    ).toBe("未发送草稿");
  });

  it("输入框按 data-mode 分样式，输入态不走浅米色外框类", () => {
    expect(composerSource).toContain("data-mode={view.mode}");
    expect(composerSource).toContain('className="interaction-panel"');
    expect(composerSource).not.toContain("onBlur=");
  });
});
