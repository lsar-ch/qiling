import { useCallback, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "@tauri-apps/api/core";
import { fetchHealth, type HealthResponse, type DiagnosticItem } from "../api";

type ModuleStatus = "ok" | "degraded" | "error" | "unknown";

interface ModuleLight {
  name: string;
  label: string;
  status: ModuleStatus;
  detail: string;
  fixHint: string | null;
}

interface KnownIssue {
  guidance: string;
  action?: () => void;
  actionLabel?: string;
}

const LABELS: Record<string, string> = {
  service: "AI 服务",
  llm: "模型",
  voice: "语音",
  memory: "记忆",
  agents: "执行器",
};

function mapModules(
  health: HealthResponse | null,
  serviceReachable: boolean,
  everChecked: boolean,
): ModuleLight[] {
  if (!everChecked) {
    return ["service", "llm", "voice", "memory", "agents"].map((key) => ({
      name: key,
      label: LABELS[key] || key,
      status: "unknown",
      detail: "尚未检查",
      fixHint: null,
    }));
  }

  if (!health) {
    // 服务不可达：AI 服务红灯，其余四项占位
    return [
      { name: "service", label: "AI 服务", status: "error", detail: "无法连接 AI 服务", fixHint: null },
      { name: "llm", label: LABELS.llm, status: "unknown", detail: "未知", fixHint: null },
      { name: "voice", label: LABELS.voice, status: "unknown", detail: "未知", fixHint: null },
      { name: "memory", label: LABELS.memory, status: "unknown", detail: "未知", fixHint: null },
      { name: "agents", label: LABELS.agents, status: "unknown", detail: "未知", fixHint: null },
    ];
  }

  const diagMap: Record<string, DiagnosticItem> = {};
  if (health.diagnostics) {
    for (const item of health.diagnostics) {
      diagMap[item.name] = item;
    }
  }

  // 仅这五项，key 唯一
  const keys = ["service", "llm", "voice", "memory", "agents"];
  return keys.map((key) => {
    if (key === "service") {
      const svcDiag = diagMap[key];
      return {
        name: "service",
        label: "AI 服务",
        status: (svcDiag?.status as ModuleStatus) || "ok",
        detail: svcDiag?.detail || `运行中（${health.service}，已运行 ${Math.round(health.uptime_s)} 秒）`,
        fixHint: svcDiag?.fix_hint || null,
      };
    }
    const diag = diagMap[key];
    return {
      name: key,
      label: LABELS[key] || key,
      status: diag ? (diag.status as ModuleStatus) : "unknown",
      detail: diag?.detail || "未获取到状态信息",
      fixHint: diag?.fix_hint || null,
    };
  });
}

function buildSummary(modules: ModuleLight[]): string {
  const errored = modules.filter((m) => m.status === "error");
  const degraded = modules.filter((m) => m.status === "degraded");
  if (errored.length > 0) {
    const names = errored.map((m) => m.label).join("、");
    return `${names}异常，建议优先处理。`;
  }
  if (degraded.length > 0) {
    const names = degraded.map((m) => m.label);
    return `${names.join("、")}部分不可用，系统基本可用。`;
  }
  return "所有模块运行正常。";
}

function statusDot(status: ModuleStatus): string {
  switch (status) {
    case "ok": return "bg-ok";
    case "degraded": return "bg-warn";
    case "error": return "bg-bad";
    default: return "bg-muted";
  }
}

function badgeLabel(
  health: HealthResponse | null,
  checkError: string | null,
  everChecked: boolean,
): { text: string; cls: string } {
  if (!everChecked) {
    return { text: "尚未检查", cls: "bg-line-subtle text-muted" };
  }
  if (checkError) {
    return { text: "检查失败", cls: "bg-bad-50 text-bad" };
  }
  if (health?.status === "ok") {
    return { text: "系统正常", cls: "bg-ok-50 text-ok" };
  }
  return { text: "需要关注", cls: "bg-warn-50 text-warn" };
}

function detectIssues(
  health: HealthResponse | null,
  checkError: string | null,
  portStatus: string | null,
  modules: ModuleLight[],
  onCheck: () => void,
  onRestart: () => void,
): KnownIssue[] {
  const issues: KnownIssue[] = [];

  // 服务不可达
  if (checkError) {
    if (portStatus === "port_occupied") {
      issues.push({
        guidance: "端口 8736 被其他进程占用，栖灵 AI 服务无法启动。请先关闭占用进程，再点击「重启 AI 服务」。",
      });
    } else if (portStatus === "free") {
      issues.push({
        guidance: "AI 服务未运行。点击「重启 AI 服务」启动，或检查日志排查启动失败原因。",
        action: onRestart,
        actionLabel: "重启服务",
      });
    } else {
      issues.push({
        guidance: `AI 服务连接失败：${checkError}。请检查服务是否运行、端口 8736 是否可达，或导出诊断包排查。`,
      });
    }
  }

  if (health?.diagnostics) {
    for (const diag of health.diagnostics) {
      switch (diag.error_code) {
        case "echo_mode":
          issues.push({
            guidance: "对话模型未配置（当前为 echo 演示模式，无法真实对话）。请在设置页填写模型供应商信息。",
          });
          break;
        case "no_provider":
          issues.push({
            guidance: `${diag.label}供应商未配置。可在「语音能力」卡片中补充 API Key（不影响文字对话）。`,
          });
          break;
        case "all_degraded":
          issues.push({
            guidance: "所有执行器不可用，任务分发无法执行。请在「我的智能体」页检查执行器安装与登录状态。",
          });
          break;
        case "lite_mode":
          issues.push({
            guidance: "当前为轻量模式，语音已关闭。切回「均衡/高质量」性能模式后可重新启用语音。",
          });
          break;
      }
    }
  }

  return issues;
}

export function SystemMaintenanceCard() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [everChecked, setEverChecked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartMsg, setRestartMsg] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportPath, setExportPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [backupPath, setBackupPath] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [showQuit, setShowQuit] = useState(false);
  const [portStatus, setPortStatus] = useState<string | null>(null);
  const quitDialogRef = useRef<HTMLDialogElement>(null);

  const serviceReachable = checkError === null && health !== null;
  const modules = mapModules(health, serviceReachable, everChecked);

  const doCheck = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    setRestartMsg(null);
    setPortStatus(null);
    // 先查端口（Tauri 专属，非阻塞）
    if (isTauri()) {
      invoke<string>("check_port_status").then(setPortStatus).catch(() => setPortStatus(null));
    }
    try {
      const h = await fetchHealth();
      setHealth(h);
      setEverChecked(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setCheckError(msg || "无法连接 AI 服务");
      setHealth(null);
      setEverChecked(true);
    } finally {
      setChecking(false);
    }
  }, []);

  const doRestart = useCallback(async () => {
    if (!isTauri()) return;
    setRestarting(true);
    setRestartMsg(null);
    setHealth(null);
    setCheckError(null);
    setPortStatus(null);
    try {
      await invoke("restart_ai_service");
      await new Promise((resolve) => setTimeout(resolve, 3000));
      try {
        const h = await fetchHealth();
        setHealth(h);
        setRestartMsg("AI 服务已重启。");
        invoke<string>("check_port_status").then(setPortStatus).catch(() => {});
      } catch {
        setRestartMsg("重启命令已发出，但服务尚未就绪。请稍后点击「检查系统」。");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRestartMsg(`重启失败：${msg}`);
    } finally {
      setRestarting(false);
    }
  }, []);

  const doExport = useCallback(async () => {
    if (!isTauri()) return;
    setExporting(true);
    setExportPath(null);
    setExportError(null);
    try {
      const path = await invoke<string>("export_diagnostics");
      setExportPath(path);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setExportError(msg || "导出失败");
    } finally {
      setExporting(false);
    }
  }, []);
  const doBackup = useCallback(async () => {
    if (!isTauri()) return;
    setBackingUp(true);
    setBackupPath(null);
    setBackupError(null);
    try {
      const path = await invoke<string>("backup_data");
      setBackupPath(path);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setBackupError(msg || "备份失败");
    } finally {
      setBackingUp(false);
    }
  }, []);


  const doQuit = useCallback(() => {
    invoke("quit_app").catch(() => {});
  }, []);

  const badge = badgeLabel(health, checkError, everChecked);
  const tauri = isTauri();
  const knownIssues = detectIssues(health, checkError, portStatus, modules, doCheck, doRestart);

  return (
    <>
      {/* 标题 + 状态徽章 */}
      <div className="flex items-center justify-between gap-2.5">
        <h3 className="card-title text-sm font-semibold text-ink">系统维护</h3>
        <span className={`rounded-full px-2 py-0.5 text-[11px] ${badge.cls}`}>
          {badge.text}
        </span>
      </div>

      {/* 模块状态灯 */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {modules.map((m) => (
          <div
            key={m.name}
            className="rounded-lg border border-line px-2.5 py-2 flex items-center gap-2"
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${statusDot(m.status)}`}
              title={m.detail}
            />
            <div className="min-w-0">
              <div className="text-xs font-medium text-ink truncate">{m.label}</div>
              <div className="text-[10px] text-muted truncate">{m.detail}</div>
            </div>
          </div>
        ))}
      </div>

      {/* 白话总结 */}
      {(everChecked || checking) && (
        <div className="text-xs text-muted leading-relaxed">
          {checking
            ? "正在检查系统状态…"
            : checkError
              ? `检查失败：${checkError}`
              : buildSummary(modules)}
          {health?.status === "degraded" &&
            !modules.some((m) => m.status === "error") &&
            " 语音等可选能力可到「语音能力」中补齐配置。"}
        </div>
      )}

      {/* 已知问题与修复建议 */}
      {everChecked && knownIssues.length > 0 && (
        <div className="rounded-lg border border-warn/30 bg-warn-50 px-3 py-2.5 flex flex-col gap-2">
          <div className="text-xs font-medium text-warn">已知问题</div>
          {knownIssues.map((issue, idx) => (
            <div key={idx} className="text-[11px] text-ink leading-relaxed flex flex-wrap items-start gap-x-1.5">
              <span>{issue.guidance}</span>
              {issue.action && (
                <button
                  type="button"
                  className="px-2 py-0.5 text-[10px] rounded border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer shrink-0"
                  onClick={issue.action}
                >
                  {issue.actionLabel}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 操作按钮 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={checking}
          className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer disabled:opacity-50"
          onClick={doCheck}
        >
          {checking ? "检查中…" : "检查系统"}
        </button>

        <button
          type="button"
          disabled={restarting || !tauri}
          className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer disabled:opacity-50"
          onClick={doRestart}
          title={!tauri ? "请在桌面端使用" : undefined}
        >
          {restarting ? "重启中…" : "重启 AI 服务"}
          {!tauri && <span className="ml-1 text-[10px] opacity-60">仅桌面端</span>}
        </button>

        <button
          type="button"
          disabled={exporting || !tauri}
          className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer disabled:opacity-50"
          onClick={doExport}
          title={!tauri ? "请在桌面端使用" : undefined}
        >
          {exporting ? "导出中…" : "导出诊断包"}
          {!tauri && <span className="ml-1 text-[10px] opacity-60">仅桌面端</span>}
        </button>

        {tauri && (
          <button
            type="button"
            className="px-3 py-1.5 text-xs rounded-lg border border-bad/40 text-bad hover:bg-bad-50 transition-colors cursor-pointer"
            onClick={() => {
              setShowQuit(true);
              quitDialogRef.current?.showModal();
            }}
          >
            退出栖灵
          </button>
        )}
      </div>

      {/* 操作结果 */}
      {restartMsg && (
        <div className="text-xs text-muted">{restartMsg}</div>
      )}
      {backupPath && (
        <div className="text-xs text-ok">
          备份已保存：<span className="font-mono">{backupPath}</span>
        </div>
      )}
      {backupError && (
        <div className="text-xs text-bad">备份失败：{backupError}</div>
      )}
      {exportPath && (
        <div className="text-xs text-ok">
          诊断包已导出：<span className="font-mono">{exportPath}</span>
        </div>
      )}
      {exportError && (
        <div className="text-xs text-bad">导出失败：{exportError}</div>
      )}

      {/* 后续版本预留 */}
      {/* 备份与更新 */}
      <div className="flex flex-wrap items-center gap-2">
        {tauri && (
          <button
            type="button"
            disabled={backingUp}
            className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer disabled:opacity-50"
            onClick={doBackup}
          >
            {backingUp ? "备份中…" : "备份数据"}
          </button>
        )}
        {tauri && (
          <a
            href="https://github.com/lsar-ch/qiling/releases"
            target="_blank"
            rel="noopener noreferrer"
            className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer no-underline text-ink"
          >
            检查更新
          </a>
        )}
        <span className="text-[10px] text-muted/60">日志清理将在后续版本提供。</span>
      </div>

      {/* 退出确认对话框 */}
      <dialog
        ref={quitDialogRef}
        className="rounded-xl border border-line bg-surface p-5 shadow-popup backdrop:bg-ink/30 open:flex flex-col gap-4 max-w-sm"
        onClose={() => setShowQuit(false)}
      >
        <div className="text-sm text-ink font-medium">确认退出栖灵？</div>
        <div className="text-xs text-muted">
          退出后挂件与语音将停止，未保存的设置不受影响。
        </div>
        <div className="flex items-center justify-end gap-2.5">
          <button
            type="button"
            className="px-3 py-1.5 text-xs rounded-lg border border-line bg-surface hover:bg-line-subtle transition-colors cursor-pointer"
            onClick={() => quitDialogRef.current?.close()}
          >
            取消
          </button>
          <button
            type="button"
            className="px-3 py-1.5 text-xs rounded-lg bg-bad text-white hover:bg-bad-600 transition-colors cursor-pointer"
            onClick={() => {
              quitDialogRef.current?.close();
              doQuit();
            }}
          >
            退出
          </button>
        </div>
      </dialog>
    </>
  );
}
