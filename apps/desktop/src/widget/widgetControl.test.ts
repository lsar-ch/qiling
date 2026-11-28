import { describe, expect, it } from "vitest";

import widgetCss from "../components/widget.css?raw";
import widgetSource from "../components/Widget.tsx?raw";

import animalContract from "./fixtures/animalContract.json";
import { triggerFor } from "./actions";
import { advanceUnlessPaused } from "./mobilityPause";
import { resolveAnimalClip } from "./animalMotion";
import {
  DEBUG_RESET_EFFECT,
  QILING_DEBUG_STATES,
  REQUEST_FAILURE_EMOTION,
  debugStateEffect,
  isQilingDebugState,
  QUIET_INPUT_TRIGGERS,
  quietTriggerForInput,
  requestFailureFeedback,
  resolveInteractionLock,
  stageFeedbackAllowed,
} from "./widgetControl";

describe("请求失败必须触发 error 动作链", () => {
  it("回复失败回调返回 error 情绪而不是沿用旧状态", () => {
    const feedback = requestFailureFeedback(new Error("模型调用失败"));
    expect(feedback.bubble).toBe("回复失败：模型调用失败");
    expect(feedback.emotion).toBe("error");
    expect(feedback.emotion).toBe(REQUEST_FAILURE_EMOTION);
  });

  it("字符串错误和无信息错误也统一走 error", () => {
    expect(requestFailureFeedback("timeout", "语音识别失败").bubble).toBe(
      "语音识别失败：timeout",
    );
    expect(requestFailureFeedback(undefined).bubble).toBe("回复失败");
    expect(requestFailureFeedback(null).emotion).toBe("error");
  });

  it("error 情绪经状态机映射到 error trigger，再落到 batch_idle1", () => {
    const feedback = requestFailureFeedback(new Error("boom"));
    expect(triggerFor("idle", feedback.emotion)).toBe("error");
    expect(triggerFor("thinking", feedback.emotion)).toBe("error");
    expect(
      resolveAnimalClip({ actions: animalContract.actions } as never, "error", animalContract.clips),
    ).toBe("batch_idle1");
  });
});

describe("输入框激活期间游走与拖拽均被锁定", () => {
  it("inputOpen 时自动游走暂停、舞台拖拽与舞台点击都被拦截", () => {
    const lock = resolveInteractionLock({
      inputOpen: true,
      ctxMenuOpen: false,
      dragging: false,
    });
    expect(lock).toEqual({
      locked: true,
      autoWanderPaused: true,
      stageDragBlocked: true,
      stageClickIgnored: true,
    });

    let advanced = 0;
    const frame = advanceUnlessPaused(lock.autoWanderPaused, false, () => {
      advanced += 1;
      return "moved";
    });
    expect(frame).toBeNull();
    expect(advanced).toBe(0);
  });

  it("关闭输入框后游走与拖拽恢复正常", () => {
    const lock = resolveInteractionLock({
      inputOpen: false,
      ctxMenuOpen: false,
      dragging: false,
    });
    expect(lock.autoWanderPaused).toBe(false);
    expect(lock.stageDragBlocked).toBe(false);
    expect(lock.stageClickIgnored).toBe(false);
    expect(advanceUnlessPaused(lock.autoWanderPaused, false, () => "moved")).toBe("moved");
  });

  it("右键菜单与拖拽仍各自暂停游走，但不误锁舞台拖拽", () => {
    const menu = resolveInteractionLock({
      inputOpen: false,
      ctxMenuOpen: true,
      dragging: false,
    });
    expect(menu.autoWanderPaused).toBe(true);
    expect(menu.stageDragBlocked).toBe(false);

    const dragging = resolveInteractionLock({
      inputOpen: false,
      ctxMenuOpen: false,
      dragging: true,
    });
    expect(dragging.autoWanderPaused).toBe(true);
    expect(dragging.stageDragBlocked).toBe(false);
  });
});

describe("输入态只播安静动作且禁 hover/click", () => {
  it("聆听/思考/待机保留，走跑撒娇等大动作 trigger 全部降为 idle", () => {
    for (const trigger of QUIET_INPUT_TRIGGERS) {
      expect(quietTriggerForInput(trigger, true)).toBe(trigger);
    }
    for (const trigger of [
      "click", "hover", "project", "executing", "success", "error",
      "speaking", "awaiting_approval",
    ] as const) {
      expect(quietTriggerForInput(trigger, true)).toBe("idle");
    }
    expect(quietTriggerForInput("project", false)).toBe("project");
  });

  it("仅输入态拦截舞台 hover/click，关闭后恢复", () => {
    expect(stageFeedbackAllowed(true, "hover")).toBe(false);
    expect(stageFeedbackAllowed(true, "click")).toBe(false);
    expect(stageFeedbackAllowed(true, "idle")).toBe(true);
    expect(stageFeedbackAllowed(false, "hover")).toBe(true);
    expect(stageFeedbackAllowed(false, "click")).toBe(true);
  });
});

describe("输入态保持透明背景", () => {
  it("不再渲染 input-open 红圈或粉色光晕", () => {
    expect(widgetCss).not.toContain('[data-input-open="1"] .stage::after');
    expect(widgetCss).not.toContain("0 0 20px rgba(var(--brand-rgb)");
  });
});

describe("输入态舞台事件接线", () => {
  it("舞台 click / dblclick 使用 interaction lock 且不会关闭 composer", () => {
    const stageStart = widgetSource.indexOf('title="点击反馈（播报中打断）· 双击打开主界面 · 按住拖动 · 右键菜单输入"');
    const clickStart = widgetSource.indexOf("onClick={(event) => {", stageStart);
    const contextMenuStart = widgetSource.indexOf("onContextMenu=", clickStart);
    expect(stageStart).toBeGreaterThan(-1);
    expect(clickStart).toBeGreaterThan(stageStart);
    expect(contextMenuStart).toBeGreaterThan(clickStart);
    const stageHandlers = widgetSource.slice(stageStart, contextMenuStart);
    expect(stageHandlers.match(/interactionLock\.stageClickIgnored/g)).toHaveLength(2);
    expect(stageHandlers).not.toContain("closeComposer()");
  });
});

describe("开发态 __qilingDebug 状态切换", () => {
  it("导出与动作表一致的 11 个状态，且全部可识别", () => {
    expect(QILING_DEBUG_STATES).toEqual([
      "idle",
      "listening",
      "thinking",
      "speaking",
      "executing",
      "awaiting_approval",
      "success",
      "error",
      "click",
      "project",
      "hover",
    ]);
    for (const state of QILING_DEBUG_STATES) {
      expect(isQilingDebugState(state), `无法识别 ${state}`).toBe(true);
      // 11 个状态名与 11 个 ActionTrigger 一一对应。
      expect(debugStateEffect(state).trigger).toBe(state);
    }
    expect(isQilingDebugState("completed")).toBe(false);
    expect(isQilingDebugState("unknown")).toBe(false);
    expect(isQilingDebugState(42)).toBe(false);
  });

  it("状态类状态同时切换 state/emotion，一次性状态不改 state", () => {
    expect(debugStateEffect("success")).toMatchObject({
      widgetState: "completed",
      emotion: "success",
      trigger: "success",
    });
    expect(debugStateEffect("error")).toMatchObject({
      emotion: "error",
      trigger: "error",
    });
    expect(debugStateEffect("error").widgetState).toBeUndefined();
    expect(debugStateEffect("click")).toMatchObject({
      trigger: "click",
      oneShot: "click",
    });
    expect(debugStateEffect("project")).toMatchObject({ trigger: "project" });
    expect(debugStateEffect("hover")).toMatchObject({
      trigger: "hover",
      oneShot: "hover",
    });
  });

  it("状态 + 情绪组合与状态机映射一致，reset 回到 idle", () => {
    for (const state of QILING_DEBUG_STATES) {
      const effect = debugStateEffect(state);
      if (effect.widgetState && effect.emotion) {
        expect(triggerFor(effect.widgetState, effect.emotion), state).toBe(effect.trigger);
      }
    }
    expect(DEBUG_RESET_EFFECT).toEqual({
      widgetState: "idle",
      emotion: "neutral",
      trigger: "idle",
    });
  });
});
