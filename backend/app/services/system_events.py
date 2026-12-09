"""系统消息 / 天确认回执（progressive-plan 02 §8、04 §6）。

这些事件**不是 agent 回合**：不调模型、不花 token，只给对话流一个可回放的状态行。
用一条合成 turn 承载（`model="system"`），因此断线补发、seq 单调性都沿用现有机制。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from app.db import Database, utcnow
from app.schemas.events import EventType, SseEvent


def _now_hm() -> str:
    return datetime.now().strftime("%H:%M")


async def emit_system_turn(
    db: Database,
    trip_id: str,
    events: list[tuple[EventType, dict[str, Any]]],
    *,
    plan_snapshot: dict[str, Any] | None = None,
) -> list[SseEvent]:
    """把一个或多个系统事件写进一条合成 turn，返回事件列表。"""
    if not events:
        return []
    turn_id = await db.create_turn(trip_id, model="system")
    out: list[SseEvent] = []
    try:
        for etype, payload in events:
            seq = await db.reserve_seq(trip_id)
            event = SseEvent(
                seq=seq,
                type=etype,
                payload=payload,
                trip_id=trip_id,
                turn_id=turn_id,
            )
            await db.append_event(turn_id, event)
            out.append(event)
    finally:
        # 每次 confirm 成功后留一份快照（02 §9）：版本历史可以恢复到这个节点
        await db.finish_turn(turn_id, messages=[], plan_snapshot=plan_snapshot, status="done")
    return out


async def system_message(db: Database, trip_id: str, text: str, **extra: Any) -> SseEvent:
    events = await emit_system_turn(
        db,
        trip_id,
        [
            (
                EventType.SYSTEM_MESSAGE,
                {
                    "role": "system",
                    "origin": "system",
                    "text": text,
                    "at": _now_hm(),
                    "created_at": utcnow(),
                    **extra,
                },
            )
        ],
    )
    return events[0]


__all__ = ["emit_system_turn", "system_message"]
