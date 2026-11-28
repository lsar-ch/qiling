"""角色呈现桥接：角色切换时广播 PersonaPresentation。

Step 9.5: 统一表现事件流 —— 角色级载荷下发。
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import yaml

from qiling_contracts.events import EventEnvelope
from qiling_contracts.widget import PersonaPresentation

logger = logging.getLogger(__name__)

# 默认主题色（当角色卡未配置 presentation 时回退）
_DEFAULT_THEME = {"primary": "#6366F1", "aura": "#818CF8", "accent": "#C4B5FD"}
_DEFAULT_ANIMATIONS = {
    "breath_rate": 1.0,
    "blink_interval_ms": 4000,
    "idle_action_interval_ms": 8000,
    "transition_ms": 300,
}
_DEFAULT_FX = {
    "thinking_bubble": True,
    "music_note": False,
    "success_sparkle": True,
}
# animal-motion.json 是动作编排的唯一真源；角色卡 YAML 只保留模型/过渡等非编排字段。
_ANIMAL_MOTION_AUTHORITATIVE_KEYS = (
    "schemaVersion",
    "motionSet",
    "idleCycle",
    "actions",
    "fallbacks",
)
# 静态待命轮播禁止出现位移/大幅撒娇动作；project 动作仍可由前端移动护栏控制。
_IDLE_CYCLE_BANNED_CLIPS = frozenset(
    {"walk", "run", "batch_walk", "batch_run", "batch_sajiao"}
)


class PresentationBridge:
    """角色切换时广播 PersonaPresentation 到事件总线。"""

    def __init__(self, personas_dir: Path, assets_dir: Path | None = None) -> None:
        self._personas_dir = personas_dir
        # config/personas/<id>.yaml 与 data/persona-assets/<id>/animal-motion.json 的相对关系。
        self._assets_dir = assets_dir or personas_dir.parent.parent / "data" / "persona-assets"
        self._active_persona_id: str | None = None

    def _read_animal_motion(self, persona_id: str) -> dict[str, Any] | None:
        """读取资产目录中的动作编排；缺失时回退角色卡（兼容旧角色）。"""
        path = self._assets_dir / persona_id / "animal-motion.json"
        if not path.is_file():
            return None
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            logger.exception("failed to read animal motion: %s", path)
            return None
        return data if isinstance(data, dict) else None

    def _read_persona(self, persona_id: str) -> dict[str, Any] | None:
        path = self._personas_dir / f"{persona_id}.yaml"
        if not path.is_file():
            logger.warning("persona file not found: %s", path)
            return None
        try:
            with open(path, encoding="utf-8") as f:
                return yaml.safe_load(f) or {}
        except Exception:
            logger.exception("failed to read persona: %s", path)
            return None

    def _build_presentation(
        self, persona_id: str, raw: dict[str, Any]
    ) -> PersonaPresentation:
        """从角色卡 YAML 构建 PersonaPresentation。

        presentation 块可选；缺失时使用默认值。
        """
        pres = raw.get("presentation", {}) if isinstance(raw, dict) else {}
        theme = {**_DEFAULT_THEME, **pres.get("theme", {})}
        animations = {**_DEFAULT_ANIMATIONS, **pres.get("animations", {})}
        fx = {**_DEFAULT_FX, **pres.get("fx", {})}
        actions = pres.get("actions")
        vrm_motion_config = pres.get("vrm")
        animal_motion_config = pres.get("animal")
        avatar = str(raw.get("avatar") or "")
        vrm_path = str(raw.get("vrm") or "")  # VRM 模型相对 persona 资产目录的路径
        glb_path = str(raw.get("glb") or "")  # GLB 动物模型相对 persona 资产目录的路径
        style = pres.get("style")
        if style not in {"human", "animal", "anime"}:
            style = raw.get("motion_family")
        if style not in {"human", "animal", "anime"}:
            style = "animal" if str(raw.get("kind", "")).lower() in {"cat", "dog", "bird", "rabbit", "animal"} else "human"
        motion_family = raw.get("motion_family")
        if motion_family not in {"human", "animal", "anime"}:
            motion_family = style
        art_style = raw.get("art_style")
        if art_style not in {"realistic", "anime", "chibi", "pixel"}:
            art_style = None

        # 动作编排优先取资产 JSON：旧 YAML 中的 idleCycle/actions/fallbacks 不再覆盖运行态。
        motion_asset = self._read_animal_motion(persona_id)
        if motion_asset is not None:
            animal_motion_config = {
                **(animal_motion_config if isinstance(animal_motion_config, dict) else {}),
                **motion_asset,
            }
            for key in _ANIMAL_MOTION_AUTHORITATIVE_KEYS:
                if key in motion_asset:
                    animal_motion_config[key] = motion_asset[key]
            cycle = animal_motion_config.get("idleCycle")
            if isinstance(cycle, list):
                animal_motion_config["idleCycle"] = [
                    clip
                    for clip in cycle
                    if isinstance(clip, str) and clip not in _IDLE_CYCLE_BANNED_CLIPS
                ]

        asset: dict[str, Any] = {}
        if avatar:
            asset["avatar_url"] = avatar
        if vrm_path:
            asset["vrm_path"] = vrm_path
        if glb_path:
            asset["glb_path"] = glb_path

        return PersonaPresentation(
            persona_id=persona_id,
            persona_name=raw.get("name", persona_id),
            style=style,
            motion_family=motion_family,
            art_style=art_style,
            theme=theme,
            animations=animations,
            fx=fx,
            actions=actions if isinstance(actions, dict) else None,
            vrm=vrm_motion_config if isinstance(vrm_motion_config, dict) else None,
            animal=animal_motion_config if isinstance(animal_motion_config, dict) else None,
            asset=asset or None,
        )

    def build(self, persona_id: str) -> PersonaPresentation | None:
        """按需读取角色呈现，供前端冷启动不依赖事件历史。"""
        raw = self._read_persona(persona_id)
        if raw is None:
            return None
        return self._build_presentation(persona_id, raw)

    async def broadcast(self, persona_id: str, hub) -> None:
        """读取角色卡配置并通过 EventHub 广播 persona.presentation 事件。"""
        presentation = self.build(persona_id)
        if presentation is None:
            return

        envelope = EventEnvelope(
            event_type="persona.presentation",  # type: ignore[arg-type]
            source="system",
            presentation=presentation.model_dump(mode="json"),
        )
        await hub.publish(envelope)
        self._active_persona_id = persona_id
        logger.info(
            "broadcast persona.presentation for %s (%s)",
            persona_id,
            presentation.persona_name,
        )
