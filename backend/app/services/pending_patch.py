"""F6-v2：破坏性变更先确认（docs/optimization/03-feature.md F6 第 4 条）。

普通增量改动继续在 `update_itinerary` 里直接落盘；下面这几类「事前就不可逆」的
操作不走自动写入，而是发一条 `pending_patch` 事件挂起，等用户确认后再调
`plans.update`。判据保持保守：宁可多问一次，也不让模型一次性删掉半天行程。

判定规则（与产品文档「改期、整天替换、删除多站」对齐）：
- 删除 ≥2 个地点（remove_stop）；
- 删除 ≥3 个安排（remove_activity）；
- 把还有安排的一天重置为 skeleton（整天替换）；
- 改动出行日期（set_constraints.date_range）。
"""

from __future__ import annotations

from typing import Any

from app.core.plan_engine import OpType
from app.schemas.plan import DayStatus, Trip

#: 低于这些阈值视为普通增量编辑，继续自动落盘（低摩擦）。
REMOVE_STOP_THRESHOLD = 2
REMOVE_ACTIVITY_THRESHOLD = 3


def _as_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def destructive_reason(trip: Trip, ops: list[dict[str, Any]] | None) -> str | None:
    """返回需要先确认的原因；None 表示可以自动落盘。"""
    if not ops:
        return None

    removes = [op for op in ops if op.get("op") == OpType.REMOVE_STOP.value]
    if len(removes) >= REMOVE_STOP_THRESHOLD:
        return f"删除 {len(removes)} 个地点"

    removed_activities = [
        op for op in ops if op.get("op") == OpType.REMOVE_ACTIVITY.value
    ]
    if len(removed_activities) >= REMOVE_ACTIVITY_THRESHOLD:
        return f"删除 {len(removed_activities)} 个安排"

    for op in ops:
        if op.get("op") == OpType.SET_DAY_STATUS.value:
            target = str(op.get("status") or "").strip().lower()
            if target != DayStatus.SKELETON.value:
                continue
            day = trip.find_day(_as_int(op.get("day_index")) or 0)
            if day is not None and any(stop.activities for stop in day.stops):
                return f"整天重置 Day {day.day_index}"
        elif op.get("op") == OpType.SET_CONSTRAINTS.value:
            patch = op.get("patch") or {}
            if "date_range" not in patch:
                continue
            current = (
                trip.constraints.date_range.model_dump(mode="json")
                if trip.constraints.date_range is not None
                else None
            )
            if patch.get("date_range") != current:
                return "改动出行日期"

    return None


def touched_day_indexes(ops: list[dict[str, Any]] | None) -> list[int]:
    """给前端确认卡用的粗略落点天（只用于展示，不做校验）。"""
    days: set[int] = set()
    for op in ops or []:
        day_index = _as_int(op.get("day_index"))
        if day_index is not None:
            days.add(day_index)
    return sorted(days)
