import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  compositionActive,
  draftAfterAck,
  focusLossCloseAllowed,
  newerView,
  FOCUS_LOSS_DEBOUNCE_MS,
  FOCUS_LOSS_IME_GRACE_MS,
  type ComposerAck,
  type ComposerRequest,
  type ComposerView,
} from "../widget/composerProtocol";
import qilingIcon from "../assets/qiling-icon.svg";
import "./composer.css";

const EMPTY: ComposerView = { visible: false, openToken: 0, mode: "input", connected: false, busy: false, autoHide: false, scale: 1, review: false, reviewEnabled: false, session: "", version: 0 };
export default function Composer() {
  const [view, setView] = useState(EMPTY);
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<ComposerRequest | null>(null);
  const pendingRef = useRef<ComposerRequest | null>(null);
  const composing = useRef(false);
  const compositionEnded = useRef(-Infinity);
  const sequence = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const requestRef = useRef<(action: string, value?: number) => void>(() => {});
  const applyAck = useCallback((ack: ComposerAck) => {
    const sent = pendingRef.current;
    if (!sent || sent.requestId !== ack.requestId) return;
    setDraft((current) => draftAfterAck(current, sent.text ?? "", ack));
    pendingRef.current = null; setPending(null);
    setMessage(ack.accepted ? "" : "未发送，草稿已保留");
  }, []);
  useEffect(() => {
    let cancelled = false; const stops: Array<() => void> = [];
    const attach = <T,>(event: string, fn: (payload: T) => void) => listen<T>(event, (e) => fn(e.payload)).then((stop) => {
      if (cancelled) stop(); else stops.push(stop);
    });
    void Promise.all([
      attach<ComposerView>("composer-view", (next) => setView((old) => newerView(old, next))),
      attach<ComposerAck>("composer-ack", applyAck),
    ]).then(async () => {
      if (cancelled) return;
      const initial = await invoke<ComposerView>("composer_ready");
      if (!cancelled) setView((old) => newerView(old, initial));
    }).catch((error) => { if (!cancelled) setMessage(String(error)); });
    return () => { cancelled = true; stops.forEach((stop) => stop()); };
  }, [applyAck]);
  useLayoutEffect(() => {
    if (!view.visible || view.mode !== "input") {
      composing.current = false;
      compositionEnded.current = -Infinity;
    }
    if (!view.visible) return;
    // Only an explicit open/mode change focuses DOM, never connection/hover/bubble updates.
    if (view.mode === "input") input.current?.focus();
    else menu.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [view.visible, view.mode]);

  // 菜单高度自适应：把内容实际高度上报给 Rust，由其 clamp 到 300–420 并重排 anchoring。
  // 纯布局通道，不进入 composer_request 的业务 ledger（不 claim、不 ack、不影响草稿）。
  useEffect(() => {
    if (!view.visible || view.mode !== "menu") return;
    const menuEl = menu.current;
    const panel = menuEl?.parentElement;
    if (!menuEl || !panel) return;
    let last = -1;
    const report = (): void => {
      const style = window.getComputedStyle(panel);
      const height =
        menuEl.scrollHeight
        + parseFloat(style.paddingTop || "0")
        + parseFloat(style.paddingBottom || "0")
        + parseFloat(style.borderTopWidth || "0")
        + parseFloat(style.borderBottomWidth || "0");
      const rounded = Math.ceil(height);
      if (!Number.isFinite(rounded) || rounded === last || rounded <= 0) return;
      last = rounded;
      void invoke("composer_menu_height", { height: rounded }).catch(() => {});
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(menuEl);
    return () => observer.disconnect();
  }, [view.visible, view.mode]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => {
      setMessage("等待确认，草稿已保留…");
      // Replay the SAME request ID; the native claim ledger forbids a second business dispatch.
      void invoke<ComposerAck | null>("composer_request", { request: pending }).then((ack) => {
        if (ack) applyAck(ack);
      }).catch((error) => setMessage(String(error)));
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pending, applyAck]);
  const request = (action: string, value?: number): void => {
    if (!view.session) return;
    if (action === "submit" && (composing.current || pendingRef.current || view.busy || !view.connected || !draft.trim())) return;
    if (action === "submit" && new TextEncoder().encode(draft).length > 16000) { setMessage("消息过长，请缩短后发送"); return; }
    const payload: ComposerRequest = { requestId: `${view.session}:${++sequence.current}`, action, ...(action === "submit" ? { text: draft } : {}), ...(value === undefined ? {} : { value }) };
    if (action === "submit") { pendingRef.current = payload; setPending(payload); setMessage(""); }
    void invoke<ComposerAck | null>("composer_request", { request: payload }).then((ack) => {
      if (ack) applyAck(ack);
    }).catch((error) => setMessage(String(error))); // never clear draft on a transport error
  };
  requestRef.current = request;

  // 点桌面/其他应用：原生窗口失焦事件关闭输入框。无 onBlur，不打断 IME，
  // 也不发任何携带 text 的请求，因此草稿完整保留在组件 state 中。
  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    let stopFocus: (() => void) | null = null;
    const cancelTimer = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    void listen<boolean>("composer-focus-changed", (event) => {
      cancelTimer();
      if (event.payload) return;
      const endedRecently = () =>
        performance.now() - compositionEnded.current < FOCUS_LOSS_IME_GRACE_MS;
      if (!focusLossCloseAllowed(composing.current, endedRecently())) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled) return;
        if (!focusLossCloseAllowed(composing.current, endedRecently())) return;
        requestRef.current("close");
      }, FOCUS_LOSS_DEBOUNCE_MS);
    }).then((stop) => {
      if (cancelled) stop();
      else stopFocus = stop;
    }).catch(() => {
      // 非 Tauri 环境没有窗口焦点通道，Escape 关闭仍可用。
    });
    return () => { cancelled = true; cancelTimer(); stopFocus?.(); };
  }, []);

  return <main className="interaction-panel" data-mode={view.mode} onKeyDown={(event) => {
    if (compositionActive(composing.current, event.nativeEvent.isComposing, event.keyCode, performance.now() - compositionEnded.current < 40)) return;
    if (event.key === "Escape") { event.preventDefault(); request("close"); }
  }}>
    {view.mode === "input" ? <form onSubmit={(event) => { event.preventDefault(); }}>
      <input ref={input} value={draft} aria-label="输入短消息" placeholder="输入短消息…" maxLength={8000}
        onChange={(event) => setDraft(event.target.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(event) => { composing.current = false; compositionEnded.current = performance.now(); setDraft(event.currentTarget.value); }}
        onKeyDown={(event) => {
          if (compositionActive(composing.current, event.nativeEvent.isComposing, event.keyCode, performance.now() - compositionEnded.current < 40)) return;
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); request("submit"); }
        }} />
      <button type="button" onClick={() => request("submit")} disabled={!view.connected || view.busy || pending !== null || !draft.trim()}>发送</button>
    </form> : <div className="interaction-menu" ref={menu}>
      {/* 身份头：状态由控制器 view.connected 驱动 */}
      <div className="menu-identity">
        <img className="mi-badge" src={qilingIcon} alt="栖灵" aria-hidden="true" />
        <div>
          <div className="mi-name">栖灵 · 工作台</div>
          <div className="mi-state"><i className={`mi-dot${view.connected ? "" : " off"}`} />{view.connected ? "在线 · 随时待命" : "服务未连接"}</div>
        </div>
      </div>

      <div className="menu-group">主操作</div>
      <button className="ctx-action primary" onClick={() => request("main")}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/></svg>
        打开主界面<span className="ctx-kbd">双击</span>
      </button>
      <button className="ctx-action" onClick={() => request("input")}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        输入短消息<span className="ctx-kbd">空格</span>
      </button>

      <div className="menu-group">偏好</div>
      <div className="ctx-row">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 2v20M2 12h20"/><circle cx="12" cy="12" r="4"/></svg>
        <span className="lbl">靠近边缘自动隐藏</span>
        <button
          className={`ctx-toggle${view.autoHide ? " on" : ""}`}
          role="switch"
          aria-checked={view.autoHide}
          aria-label="靠近边缘自动隐藏"
          onClick={() => request("autoHide")}
        />
      </div>
      <div className="ctx-range-block">
        <div className="ctx-range-top">
          <span className="lbl">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>
            角色大小
          </span>
          <span className="ctx-pct">{Math.round(view.scale * 100)}%</span>
        </div>
        <input
          aria-label="角色大小"
          type="range"
          min="0.75" max="2" step="0.05"
          value={view.scale}
          style={{ "--fill": `${((view.scale - 0.75) / 1.25) * 100}%` } as CSSProperties}
          onChange={(event) => request("scale", Number(event.target.value))}
        />
      </div>

      <div className="ctx-sep" />
      <button className="ctx-action quiet" onClick={() => request("quit")}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>
        退出栖灵
      </button>
    </div>}
    <small role="status">{message || (!view.connected ? "服务未连接，草稿会保留" : view.busy ? "正在发送…" : "")}</small>
  </main>;
}
