"""健康检查。"""

from __future__ import annotations

import platform
import time
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Request

from app.config import is_lite_mode, obsidian_vault_dir, resolve_llm_provider

router = APIRouter(prefix="/api", tags=["system"])


def _voice_pipeline(request: Request) -> dict[str, Any]:
    """语音链路状态；不暴露任何密钥。lite 模式视为整体禁用。"""
    settings = request.app.state.settings
    if is_lite_mode(settings):
        return {
            "stt_ready": False,
            "tts_ready": False,
            "vad_working": False,
            "degradation_reason": "轻量模式已禁用语音",
        }
    stack = request.app.state.speech
    stt_ready = stack.recognizer.available
    tts_ready = stack.synthesizer.available
    if not stt_ready and not tts_ready:
        reason = "语音供应商未配置"
    elif not stt_ready:
        reason = "语音识别不可用"
    elif not tts_ready:
        reason = "语音合成不可用"
    else:
        reason = None
    return {
        "stt_ready": stt_ready,
        "tts_ready": tts_ready,
        "vad_working": stt_ready,  # V1 无独立 VAD 标志，等同 STT 可用
        "degradation_reason": reason,
    }


def _recent_activity(request: Request) -> list[dict[str, Any]]:
    """最近 5 条事件摘要，来自 EventHub 历史。"""
    items: list[dict[str, Any]] = []
    for item in request.app.state.event_hub.recent(limit=5):
        payload = item.get("payload") or {}
        if item.get("event_type") in ("conversation.input", "conversation.completed"):
            summary = str(payload.get("message") or payload.get("speak_text") or "").strip()
        elif item.get("event_type") == "conversation.response":
            summary = str(payload.get("message") or "").strip()
        elif item.get("event_type") == "speech.started":
            summary = "语音识别开始"
        else:
            task = payload.get("task")
            if isinstance(task, dict):
                summary = str(task.get("input") or task.get("title") or "").strip()
            else:
                summary = str(payload.get("message") or payload.get("executor") or "").strip()
        if not summary and payload:
            first = next(iter(payload.values()))
            summary = str(first).strip() if first is not None else ""
        items.append(
            {
                "event_type": item.get("event_type", "unknown"),
                "timestamp": item.get("timestamp", ""),
                "summary": summary[:120] or item.get("event_type", "unknown"),
            }
        )
    return items


def _memory_stats(request: Request) -> dict[str, Any]:
    """记忆统计：只暴露计数与布尔开关，不返回文件内容。"""
    settings = request.app.state.settings
    memory = request.app.state.memory
    try:
        total = sum(item.entry_count for item in memory.overview())
    except OSError:
        total = 0
    vault = obsidian_vault_dir(settings.obsidian_vault_path)
    compiled = settings.memory_dir / "compiled" / "memory.md"
    last_compile = None
    try:
        if compiled.is_file():
            last_compile = datetime.fromtimestamp(
                compiled.stat().st_mtime, timezone.utc
            ).isoformat()
    except OSError:
        pass
    return {
        "total_entries": total,
        "obsidian_linked": settings.memory_mode == "obsidian_linked" and vault is not None,
        "last_compile": last_compile,
    }



def _diagnostics(
    request: Request,
    *,
    ready_agents: list[str],
    degraded_agents: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """每项能力的可读状态 + 修复建议；复用 health 已有信号，不重复探测。

    status: ok（正常）/ degraded（部分可用）/ error（不可用）。
    fix_action 为前端可识别的入口标识，如 open_settings。
    """
    settings = request.app.state.settings
    voice = _voice_pipeline(request)
    mem = _memory_stats(request)
    items: list[dict[str, Any]] = []

    if is_lite_mode(settings):
        items.append({
            "name": "llm", "label": "对话模型", "status": "ok", "error_code": "lite_mode",
            "detail": "轻量模式，仅文字链路", "fix_hint": None, "fix_action": None,
        })
    elif resolve_llm_provider(settings) == "echo":
        items.append({
            "name": "llm", "label": "对话模型", "status": "error", "error_code": "echo_mode",
            "detail": "未配置模型，当前为 echo 演示模式（无法真实对话）",
            "fix_hint": "在设置页填写 OpenAI 兼容的 base_url 与 API Key",
            "fix_action": "open_settings",
        })
    else:
        items.append({
            "name": "llm", "label": "对话模型", "status": "ok", "error_code": None,
            "detail": f"已配置（{settings.llm_model or 'default'}，未验证连通性）",
            "fix_hint": None, "fix_action": None,
        })

    if is_lite_mode(settings):
        items.append({
            "name": "voice", "label": "语音", "status": "degraded", "error_code": "lite_mode",
            "detail": "轻量模式已禁用语音", "fix_hint": "切换到标准性能模式可启用语音",
            "fix_action": "open_settings",
        })
    elif voice["stt_ready"] and voice["tts_ready"]:
        lease_info = _voice_lease_status(request)
        items.append({
            "name": "voice", "label": "语音", "status": lease_info.get("status", "ok"),
            "error_code": lease_info.get("error_code"),
            "detail": lease_info.get("detail", "识别与合成均可用"),
            "fix_hint": lease_info.get("fix_hint"), "fix_action": lease_info.get("fix_action"),
        })
    else:
        items.append({
            "name": "voice", "label": "语音", "status": "degraded", "error_code": "no_provider",
            "detail": voice["degradation_reason"] or "语音不可用",
            "fix_hint": "语音为可选能力；需要时在设置页配置语音供应商与对应 API key",
            "fix_action": "open_settings",
        })

    if mem["total_entries"] == 0:
        items.append({
            "name": "memory", "label": "项目记忆", "status": "ok", "error_code": None,
            "detail": "暂无记忆条目", "fix_hint": "开始对话或执行任务后会自动写入",
            "fix_action": None,
        })
    else:
        items.append({
            "name": "memory", "label": "项目记忆", "status": "ok", "error_code": None,
            "detail": f"已记录 {mem['total_entries']} 条", "fix_hint": None, "fix_action": None,
        })

    if ready_agents:
        items.append({
            "name": "agents", "label": "执行器", "status": "ok", "error_code": None,
            "detail": "就绪：" + "、".join(ready_agents),
            "fix_hint": None, "fix_action": None,
        })
    elif degraded_agents:
        items.append({
            "name": "agents", "label": "执行器", "status": "error", "error_code": "all_degraded",
            "detail": "无可用执行器", "fix_hint": "在「我的智能体」页检查执行器安装与登录状态",
            "fix_action": "open_agents",
        })
    else:
        items.append({
            "name": "agents", "label": "执行器", "status": "degraded", "error_code": "none_registered",
            "detail": "未注册任何执行器", "fix_hint": "在「我的智能体」页添加执行器",
            "fix_action": "open_agents",
        })

    # 服务自身诊断
    items.append({
        "name": "service", "label": "AI 服务", "status": "ok", "error_code": None,
        "detail": f"{request.app.state.settings.version}，Python {platform.python_version()}，端口 {8736}",
        "fix_hint": None, "fix_action": None,
    })

    return items


@router.get("/health")
async def health(request: Request) -> dict:
    """健康状态 + 发布前能力汇总；只暴露状态，不返回任何密钥或本地文件。"""
    settings = request.app.state.settings
    registry = request.app.state.agent_registry
    # 停用是用户主动选择，不计入能力汇总。
    agents = [agent for agent in await registry.detect_all() if agent.enabled]
    ready = [agent.name for agent in agents if agent.available and agent.integration_status == "ready"]
    degraded = [
        {
            "name": agent.name,
            "integration_status": agent.integration_status,
        }
        for agent in agents
        if not (agent.available and agent.integration_status == "ready")
    ]
    uptime_s = round(time.time() - request.app.state.started_at, 1)
    diagnostics = _diagnostics(request, ready_agents=ready, degraded_agents=degraded)
    # 顶层状态按诊断项聚合：任一 error 即 error，否则任一 degraded 即 degraded。
    if any(item["status"] == "error" for item in diagnostics):
        overall = "error"
    elif any(item["status"] == "degraded" for item in diagnostics):
        overall = "degraded"
    else:
        overall = "ok"
    return {
        "status": overall,
        "service": "qiling-ai-service",
        "version": settings.version,
        "performance_mode": settings.performance_mode,
        "voice_pipeline": _voice_pipeline(request),
        "recent_activity": _recent_activity(request),
        "memory_stats": _memory_stats(request),
        "time": datetime.now(timezone.utc).isoformat(),
        "uptime_s": uptime_s,
        "python": platform.python_version(),
        "features": ["health", "events", "memory", "agents"],
        "capabilities": {
            "text_chat": True,
            "voice": request.app.state.speech.voice_enabled,
            "memory": True,
            "agents": {
                "default_executor": registry.default_executor,
                "ready": ready,
                "degraded": degraded,
            },
        },
        "diagnostics": diagnostics,
    }
def _voice_lease_status(request: Request) -> dict[str, Any]:
    """语音租约中性信息：不把主界面与挂件的正常轮替当成故障。"""
    lease = request.app.state.voice_lease
    if lease.owner and lease.expires_at > time.monotonic():
        return {
            "status": "ok",
            "error_code": None,
            "detail": f"识别与合成均可用（租约持有中）",
            "fix_hint": None,
            "fix_action": None,
        }
    return {
        "status": "ok",
        "error_code": None,
        "detail": "识别与合成均可用",
        "fix_hint": None,
        "fix_action": None,
    }
