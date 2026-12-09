"""天的生命周期状态机（progressive-plan 01 §5、02 §2.1、02 §7）。

单一入口 `apply_day_status_transition`：任何写路径（agent ops / REST 直改 /
confirm 端点 / 迁移）都过它，模型无法绕过。这里只做**规则**，不做 I/O ——
持久化在 PlanService，SSE 在 loop / routes。
"""

from __future__ import annotations

from datetime import date, datetime, timezone

from app.core.validator import validate_and_derive
from app.schemas.plan import (
    Conflict,
    ConflictSeverity,
    Day,
    DayStatus,
    DecisionEntry,
    Trip,
    TripStatus,
    trim_decision_log,
)

#: 允许的迁移边（source 表示谁发起）。`migration` 只用于读旧数据。
ALLOWED_TRANSITIONS: set[tuple[DayStatus, DayStatus, str]] = {
    (DayStatus.SKELETON, DayStatus.PROPOSED, "agent"),
    (DayStatus.PROPOSED, DayStatus.SKELETON, "agent"),
    (DayStatus.CONFIRMED, DayStatus.PROPOSED, "agent"),
    (DayStatus.CONFIRMED, DayStatus.SKELETON, "agent"),
    (DayStatus.CONFIRMED, DayStatus.PROPOSED, "rest"),
    (DayStatus.PROPOSED, DayStatus.CONFIRMED, "confirm"),
}


class DayTransitionError(Exception):
    """非法迁移：调用方把消息交还给模型/前端，不做任何修改。"""

    def __init__(self, message: str):
        self.message = message
        super().__init__(message)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def find_day_or_error(trip: Trip, day_index: int) -> Day:
    day = trip.find_day(day_index)
    if day is None:
        raise DayTransitionError(f"找不到 Day {day_index}")
    return day


def apply_day_status_transition(
    trip: Trip,
    day_index: int,
    target: DayStatus,
    *,
    source: str = "agent",
) -> Day:
    """按 02 §2.1 的迁移图改一天的状态；非法边直接拒绝。"""
    day = find_day_or_error(trip, day_index)
    current = day.status
    if current == target:
        return day
    if (current, target, source) not in ALLOWED_TRANSITIONS:
        raise DayTransitionError(
            f"非法状态迁移：Day {day_index} {current.value} → {target.value}（来源 {source}）。"
            "只能由对应流程触发：骨架确认后才可细化、只有用户点「确定」才能 confirmed、"
            "已确认天的改动会先降级为 proposed。"
        )
    day.status = target
    sync_trip_status_after_mutation(trip)
    return day


def sync_trip_status_after_mutation(trip: Trip) -> TripStatus:
    """任何天级变化后重推导 Trip.status（不调校验器，便宜且只往 planning 走）。"""
    if not trip.days:
        trip.status = TripStatus.PLANNING
        return trip.status
    if all(day.status == DayStatus.CONFIRMED for day in trip.days):
        if trip.plan_flow == "legacy":
            trip.status = TripStatus.COMPLETE
        elif trip.status == TripStatus.COMPLETE:
            trip.status = TripStatus.COMPLETE
        else:
            trip.status = TripStatus.PLANNING
    else:
        trip.status = TripStatus.PLANNING
    return trip.status


def finalize_completion(trip: Trip, derived=None) -> TripStatus:
    """终验：error 清零才 complete（01 §7 / 02 §5 第 6 条）。"""
    if not trip.days or not all(day.status == DayStatus.CONFIRMED for day in trip.days):
        trip.status = TripStatus.PLANNING
        return trip.status
    derived = derived or validate_and_derive(trip)
    if derived.ok:
        trip.status = TripStatus.COMPLETE
    else:
        trip.status = TripStatus.PLANNING
    return trip.status


def downgrade_day(trip: Trip, day_index: int, *, source: str = "agent") -> Day:
    """已确认天被改动 → 自动降级 proposed（02 §5 第 5 条 / §7）。"""
    day = find_day_or_error(trip, day_index)
    if day.status != DayStatus.CONFIRMED:
        return day
    return apply_day_status_transition(trip, day_index, DayStatus.PROPOSED, source=source)


def add_decision(
    trip: Trip,
    kind: str,
    text: str,
    *,
    day_index: int | None = None,
    turn_id: str | None = None,
) -> DecisionEntry:
    """append-only 写 decision_log（02 §4）。"""
    text = (text or "").strip()
    if not text:
        raise ValueError("decision_log 的 text 不能为空")
    seq = (trip.decision_log[-1].seq if trip.decision_log else 0) + 1
    entry = DecisionEntry(
        seq=seq,
        day_index=day_index,
        kind=kind,
        text=text[:1000],
        turn_id=turn_id,
        created_at=now_iso(),
    )
    trip.decision_log = trim_decision_log([*trip.decision_log, entry])
    return entry


def confirm_day(
    trip: Trip,
    day_index: int,
    *,
    turn_id: str | None = None,
    note: str | None = None,
) -> tuple[Trip, dict]:
    """纯 REST 确认（01 §5.1 / 02 §8）：不经过 LLM。

    返回 (trip, result)。校验不过时抛 `ConfirmConflict`，调用方返回 409。
    """
    day = find_day_or_error(trip, day_index)
    if day.status != DayStatus.PROPOSED:
        raise ConfirmConflict(
            "not_proposed",
            f"Day {day_index} 当前状态是 {day.status.value}，只有 proposed 的天才能确认。",
            [],
        )
    conflicts = day_level_errors(trip, day_index)
    if conflicts:
        raise ConfirmConflict(
            "validation",
            f"Day {day_index} 还有 {len(conflicts)} 个错误没解决，先修好再确认。",
            conflicts,
        )
    apply_day_status_transition(trip, day_index, DayStatus.CONFIRMED, source="confirm")
    memo = (day.confirm_memo or "").strip()
    if note:
        memo = f"{memo}；用户备注：{note}" if memo else f"用户备注：{note}"
    if memo:
        add_decision(trip, "confirm", memo, day_index=day_index, turn_id=turn_id)
    day.confirm_memo = None

    status = finalize_completion(trip)
    result = {
        "day_index": day_index,
        "day_status": day.status.value,
        "progress": trip.progress,
        "trip_status": status.value,
        "next_skeleton_day": trip.next_skeleton_day(),
        "next_unconfirmed_day": trip.next_unconfirmed_day(),
        "auto_advance": False,
    }
    if trip.days and all(d.status == DayStatus.CONFIRMED for d in trip.days):
        # S5 终验（01 §7）：跨天问题此时才完整暴露
        derived = validate_and_derive(trip)
        errors = [c for c in derived.conflicts if c.severity == ConflictSeverity.ERROR]
        result["final_check"] = {
            "ok": not errors,
            "errors": [c.model_dump(mode="json") for c in errors],
            "warnings": [
                c.model_dump(mode="json")
                for c in derived.conflicts
                if c.severity == ConflictSeverity.WARNING
            ][:20],
        }
    return trip, result


class ConfirmConflict(Exception):
    def __init__(self, reason: str, message: str, conflicts: list[Conflict]):
        self.reason = reason
        self.message = message
        self.conflicts = conflicts
        super().__init__(message)


def day_level_errors(trip: Trip, day_index: int, today: date | None = None) -> list[Conflict]:
    """该天 + 相邻衔接的分级校验（01 §5.1 第 2 步）：只挡 error，warning 放行。

    trip 级错误（必去缺失、总预算、封路）**不在这里挡**：逐天确认时只能看单天
    与骨架，跨天问题要等 S5 终验才完整暴露（01 §7.1）。
    """
    derived = validate_and_derive(trip, today)
    errors = [
        c
        for c in derived.conflicts
        if c.severity == ConflictSeverity.ERROR
        and c.day_index is not None
        and c.day_index in {day_index, day_index + 1}
    ]
    return errors


def full_errors(trip: Trip, today: date | None = None) -> list[Conflict]:
    derived = validate_and_derive(trip, today)
    return [c for c in derived.conflicts if c.severity == ConflictSeverity.ERROR]


__all__ = [
    "ALLOWED_TRANSITIONS",
    "ConfirmConflict",
    "DayTransitionError",
    "add_decision",
    "apply_day_status_transition",
    "confirm_day",
    "day_level_errors",
    "downgrade_day",
    "finalize_completion",
    "find_day_or_error",
    "full_errors",
    "now_iso",
    "sync_trip_status_after_mutation",
]
