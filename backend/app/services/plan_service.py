"""Plan write pipeline: mutate -> validate -> persist -> patch payload."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any

import hashlib
import re
import uuid
from datetime import timedelta

from app.config import Settings
from app.core.lifecycle import ConfirmConflict, add_decision, confirm_day, finalize_completion
from app.core.plan_engine import PlanValidationError, apply_ops, draft_trip
from app.core.validator import hard_errors, validate_and_derive
from app.db import Database
from app.schemas.plan import (
    Day,
    DayStatus,
    Derived,
    PlanFlow,
    Poi,
    PoiRef,
    Revision,
    Rhythm,
    SpotCandidate,
    Stop,
    Trip,
)
from app.schemas.tools import ToolError, ToolOutcome
from app.services.route_enricher import derive_legs, legs_payload
from app.services.place_cache import PlaceCacheService
from app.services.source_registry import SourceRegistry, collect_trip_refs


class SkeletonLocked(Exception):
    """骨架已确认 / 已有细化内容时，不允许再从卡片改分天。"""


@dataclass
class PlanWriteResult:
    ok: bool
    outcome: ToolOutcome
    trip: Trip | None = None
    derived: Derived | None = None
    diff: list[dict[str, Any]] = field(default_factory=list)
    changed: dict[str, Any] = field(default_factory=dict)


class PlanService:
    def __init__(self, settings: Settings, db: Database, sources: SourceRegistry | None = None):
        self.settings = settings
        self.db = db
        # 来源登记簿（new-plan 01 §9.1）：写入前核对 source_ref 是否真的发出过
        self.sources = sources
        # 地点身份缓存：候选只给名字时自动补坐标/POI ID（progressive-plan 06/08）
        self.places = PlaceCacheService(db, settings)

    async def _write_context(
        self, trip: Trip
    ) -> tuple[set[str] | None, dict[str, dict[str, Any]] | None]:
        if self.sources is None:
            return None, None
        try:
            known = await self.sources.known(trip.trip_id)
            payloads = await self.sources.opening_hours_payloads(trip.trip_id)
        except Exception:  # noqa: BLE001 - 登记簿故障不该阻塞行程写入
            return None, None
        # 补丁没碰过的旧数据不该因为「不在本趟清单里」被整份拒掉
        return known | collect_trip_refs(trip), payloads

    def _today(self) -> date:
        return self.settings.demo_today if self.settings.demo_mode else date.today()

    def derive(self, trip: Trip) -> Derived:
        return validate_and_derive(trip, self._today())

    async def draft(
        self,
        trip: Trip,
        payload: dict[str, Any],
        *,
        summary: str | None = None,
        user_request: str | None = None,
        turn_seq: int | None = None,
        policy: str = "legacy",
        known_refs: set[str] | None = None,
        opening_hours_payloads: dict[str, dict[str, Any]] | None = None,
    ) -> PlanWriteResult:
        if known_refs is None and opening_hours_payloads is None:
            known_refs, opening_hours_payloads = await self._write_context(trip)
        # S1.5 门禁（progressive-plan 06）：景点清单没锁定，不允许写路线/骨架。
        # 放在 service 层而不是只放 loop：Mock 也走同一条写入路径，不能绕过。
        if (
            policy == "agent"
            and trip.plan_flow == PlanFlow.PROGRESSIVE
            and not trip.days
            and not trip.spots_confirmed
        ):
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="draft_itinerary",
                    error=ToolError(
                        tool="draft_itinerary",
                        code="spots_not_confirmed",
                        message="景点清单还没有锁定，不能写路线/骨架。",
                    ),
                    summary="行程写入被拒绝：景点清单还没有锁定。",
                    data={
                        "ok": False,
                        "error": "spots_not_confirmed",
                        "message": (
                            "先做 S1.5 景点确认：调用 propose_spots 给出候选，"
                            "用户多选/补充后，用 ask_user(purpose=\"spots_lock\") 确认；"
                            "服务端锁定清单（spots_confirmed=true）后才能写骨架。"
                        ),
                    },
                ),
            )
        try:
            new_trip, diff = draft_trip(
                trip,
                payload,
                summary=summary,
                user_request=user_request,
                turn_seq=turn_seq,
                known_refs=known_refs,
                opening_hours_payloads=opening_hours_payloads,
                policy=policy,
                flow=trip.plan_flow.value,
            )
        except PlanValidationError as exc:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="draft_itinerary",
                    error=ToolError(
                        tool="draft_itinerary", code="validation_error", message=str(exc)
                    ),
                    summary=f"行程写入被拒绝：{exc.errors[0]}",
                    data=exc.as_tool_error(),
                ),
            )
        derived = self.derive(new_trip)
        await self.db.upsert_trip(new_trip)
        await self._persist_legs(new_trip)
        outcome = self._success_outcome("draft_itinerary", new_trip, derived, "生成初版行程")
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=new_trip,
            derived=derived,
            diff=diff,
            changed={"day_indexes": [d.day_index for d in new_trip.days], "stop_ids": ["*"], "activity_ids": ["*"]},
        )

    # ------------------------------------------------------------------
    # S1.5 景点确认（progressive-plan 06）
    # ------------------------------------------------------------------

    async def propose_spots(
        self,
        trip: Trip,
        candidates: list[dict[str, Any]],
        *,
        summary: str | None = None,
        user_request: str | None = None,
        turn_seq: int | None = None,
        known_refs: set[str] | None = None,
    ) -> PlanWriteResult:
        """提交/更新结构化候选景点池。

        服务端把关：候选必须有可核实来源；坐标必须带 amap_poi_id 与来源；
        已锁定的清单在开始细化后不能改，只能走重规划。
        """
        if known_refs is None:
            known_refs, _ = await self._write_context(trip)
        candidates = await self._enrich_spot_candidates(candidates)
        try:
            working = _apply_spot_proposal(
                trip,
                candidates,
                known_refs=known_refs,
                summary=summary,
            )
        except PlanValidationError as exc:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="propose_spots",
                    error=ToolError(
                        tool="propose_spots", code="validation_error", message=str(exc)
                    ),
                    summary=f"候选清单被拒绝：{exc.errors[0]}",
                    data=exc.as_tool_error(),
                ),
            )
        working.version = trip.version + 1
        working.updated_at = datetime.now(timezone.utc).isoformat()
        working.revision_log = list(trip.revision_log) + [
            Revision(
                version=working.version,
                turn_seq=turn_seq,
                summary=summary or f"候选景点 {len(working.spot_candidates)} 个",
                user_request=user_request,
                op_count=len(working.spot_candidates),
                changed_stop_ids=[],
                changed_activity_ids=[],
                created_at=working.updated_at,
            )
        ]
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        unverified = sum(
            1 for item in working.spot_candidates if item.needs_verification
        )
        data = {
            "ok": True,
            "candidates": [
                item.model_dump(mode="json") for item in working.spot_candidates
            ],
            "selected_ids": list(working.spot_selection.selected_ids),
            "selected_names": [
                item.name for item in working.selected_spot_candidates
            ],
            "spots_confirmed": working.spots_confirmed,
            "count": len(working.spot_candidates),
            "unverified": unverified,
            "next": (
                "服务端会自动发出景点多选卡；你只需在正文说明候选范围，然后停止，"
                "不要再自己发 ask_user。"
            ),
        }
        outcome = ToolOutcome(
            ok=True,
            tool="propose_spots",
            summary=(
                (summary or "候选景点已提交")
                + f" · {len(working.spot_candidates)} 个候选"
                + (f"（{unverified} 个待定位）" if unverified else "")
            ),
            data=data,
        )
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=working,
            derived=derived,
            changed={
                "day_indexes": [],
                "stop_ids": [],
                "activity_ids": [],
                "spot_candidate_ids": [
                    item.candidate_id for item in working.spot_candidates
                ],
            },
        )

    async def _enrich_spot_candidates(
        self, candidates: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """候选只给了名字/区域时，从 places 自动补坐标与高德 POI。

        不覆盖模型已经给出的坐标；只有「名字 only」或「有 POI ID 没坐标」才补，
        避免拿地点库的坐标去覆盖模型从别处拿到的真实坐标。
        """
        enriched: list[dict[str, Any]] = []
        for raw in candidates:
            if not isinstance(raw, dict):
                enriched.append(raw)
                continue
            item = dict(raw)
            name = str(item.get("name") or "").strip()
            if not name:
                enriched.append(item)
                continue
            has_lng = item.get("lng") is not None
            has_lat = item.get("lat") is not None
            has_id = bool(item.get("amap_poi_id") or item.get("poi_id"))
            if has_lng and has_lat and has_id:
                enriched.append(item)
                continue
            if (has_lng != has_lat) or (has_lng and not has_id):
                # 半套坐标/有坐标无 ID：交给原校验器明确拒绝，不静默替换
                enriched.append(item)
                continue
            place = await self.places.resolve(
                name,
                item.get("city") or item.get("region"),
                require_amap=True,
            )
            if place is None:
                enriched.append(item)
                continue
            poi = place.as_poi()
            if poi is None:
                enriched.append(item)
                continue
            if not has_lng and not has_lat:
                item["lng"] = place.lng
                item["lat"] = place.lat
            if not has_id:
                item["amap_poi_id"] = place.amap_poi_id
            refs = list(item.get("source_refs") or [])
            if place.source_ref and place.source_ref not in refs:
                refs.append(place.source_ref)
            item["source_refs"] = refs
            if not item.get("region") and place.city:
                item["region"] = place.city
            if not item.get("city") and place.city:
                item["city"] = place.city
            enriched.append(item)
        return enriched

    async def record_spot_selection(
        self,
        trip: Trip,
        selected_ids: list[str],
        requirements: list[str],
        *,
        turn_id: str | None = None,
    ) -> PlanWriteResult:
        """把用户在多选卡上的结构化答案落到 Trip（不经过模型）。"""
        if trip.spots_confirmed:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="spot_selection",
                    summary="景点清单已锁定，不能直接改选择；需要先重新打开清单",
                    data={"ok": False, "error": "already_confirmed"},
                ),
            )
        working = trip.model_copy(deep=True)
        valid = {item.candidate_id for item in working.spot_candidates}
        selected = _dedupe([str(sid) for sid in selected_ids if str(sid) in valid])
        reqs = _dedupe(
            [str(text).strip() for text in requirements if str(text).strip()]
        )
        changed = selected != working.spot_selection.selected_ids or any(
            text not in working.spot_selection.requirements for text in reqs
        )
        if not changed:
            return PlanWriteResult(
                ok=True,
                outcome=ToolOutcome(
                    ok=True,
                    tool="spot_selection",
                    summary="景点选择没有变化",
                    data={
                        "ok": True,
                        "selected_ids": selected,
                        "spots_confirmed": working.spots_confirmed,
                    },
                ),
                trip=trip,
                derived=self.derive(trip),
            )
        working.spot_selection.selected_ids = selected
        working.spot_selection.requirements = _dedupe(
            [*working.spot_selection.requirements, *reqs]
        )[-20:]
        working.spot_selection.updated_at = datetime.now(timezone.utc).isoformat()
        working.version = trip.version + 1
        working.updated_at = datetime.now(timezone.utc).isoformat()
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        names = [item.name for item in working.selected_spot_candidates]
        outcome = ToolOutcome(
            ok=True,
            tool="spot_selection",
            summary=f"已记录景点选择：{len(selected)} 个",
            data={
                "ok": True,
                "selected_ids": selected,
                "selected_names": names,
                "requirements": working.spot_selection.requirements,
                "spots_confirmed": working.spots_confirmed,
            },
        )
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=working,
            derived=derived,
            changed={
                "day_indexes": [],
                "stop_ids": [],
                "activity_ids": [],
                "spot_candidate_ids": selected,
            },
        )

    async def remove_spot_selection(
        self,
        trip: Trip,
        candidate_id: str,
        *,
        turn_id: str | None = None,
    ) -> PlanWriteResult:
        """从景点清单里删掉一个候选（移动端点 ×）。

        如果清单已经锁定：先重新打开（清掉候选 must_go、spots_confirmed=false），
        再把该候选从选择里移除；返回的 Trip 由路由补一张新的景点多选卡。
        """
        working = trip.model_copy(deep=True)
        candidate = working.find_spot_candidate(candidate_id)
        if candidate is None:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="remove_spot",
                    summary="找不到这个景点",
                    data={"ok": False, "error": "candidate_not_found"},
                ),
            )
        if candidate_id not in working.spot_selection.selected_ids:
            return PlanWriteResult(
                ok=True,
                outcome=ToolOutcome(
                    ok=True,
                    tool="remove_spot",
                    summary=f"「{candidate.name}」本来就不在清单里",
                    data={"ok": True, "removed": False},
                ),
                trip=trip,
                derived=self.derive(trip),
            )
        was_confirmed = working.spots_confirmed
        if was_confirmed:
            if working.days:
                return PlanWriteResult(
                    ok=False,
                    outcome=ToolOutcome(
                        ok=False,
                        tool="remove_spot",
                        summary="已经开始逐天细化，改清单请走重规划流程",
                        data={"ok": False, "error": "already_planned"},
                    ),
                )
            old_names = {_norm_name(item.name) for item in working.spot_candidates}
            working.constraints.must_go = [
                ref
                for ref in working.constraints.must_go
                if _norm_name(ref.name) not in old_names
            ]
            working.spots_confirmed = False
            working.locked_spot_ids = []
            add_decision(
                working,
                "replan",
                f"景点清单重新打开：删除「{candidate.name}」后重新确认。",
                turn_id=turn_id,
            )
        working.spot_selection.selected_ids = [
            sid
            for sid in working.spot_selection.selected_ids
            if sid != candidate_id
        ]
        working.spot_selection.updated_at = datetime.now(timezone.utc).isoformat()
        working.version = trip.version + 1
        working.updated_at = datetime.now(timezone.utc).isoformat()
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        return PlanWriteResult(
            ok=True,
            outcome=ToolOutcome(
                ok=True,
                tool="remove_spot",
                summary=f"已从清单删除「{candidate.name}」，等待重新确认",
                data={
                    "ok": True,
                    "removed": True,
                    "candidate_id": candidate_id,
                    "spots_confirmed": working.spots_confirmed,
                    "remaining": len(working.spot_selection.selected_ids),
                },
            ),
            trip=working,
            derived=derived,
            changed={
                "day_indexes": [],
                "stop_ids": [],
                "activity_ids": [],
                "spot_candidate_ids": [candidate_id],
            },
        )

    async def lock_spots(
        self,
        trip: Trip,
        *,
        turn_id: str | None = None,
    ) -> PlanWriteResult:
        """用户明确同意后锁清单：写 must_go（必去硬约束）+ spots_confirmed。"""
        if trip.spots_confirmed:
            return PlanWriteResult(
                ok=True,
                outcome=ToolOutcome(
                    ok=True,
                    tool="lock_spots",
                    summary="景点清单已锁定（无需重复）",
                    data={
                        "ok": True,
                        "locked_ids": list(trip.locked_spot_ids),
                        "locked_names": [
                            item.name for item in trip.locked_spot_candidates
                        ],
                        "spots_confirmed": True,
                    },
                ),
                trip=trip,
                derived=self.derive(trip),
            )
        if trip.days:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="lock_spots",
                    summary="已经有行程内容，景点清单只能通过重规划流程修改",
                    data={"ok": False, "error": "already_planned"},
                ),
            )
        selected = trip.selected_spot_candidates
        if not selected:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="lock_spots",
                    summary="还没有选中任何景点，不能锁定清单",
                    data={"ok": False, "error": "empty_selection"},
                ),
            )
        working = trip.model_copy(deep=True)
        # 先摘掉上一轮锁定产生的候选 must_go，保留用户自己写的 must_go
        old_names = {_norm_name(item.name) for item in working.locked_spot_candidates}
        kept = [
            ref
            for ref in working.constraints.must_go
            if _norm_name(ref.name) not in old_names
        ]
        for candidate in selected:
            ref = candidate.to_poi_ref()
            if any(_same_poi(existing, ref) for existing in kept):
                continue
            kept.append(ref)
        working.constraints.must_go = kept
        working.locked_spot_ids = [item.candidate_id for item in selected]
        working.spots_confirmed = True
        names = "、".join(item.name for item in selected)
        add_decision(
            working,
            "confirm",
            f"景点清单锁定（{len(selected)} 个）：{names}",
            turn_id=turn_id,
        )
        if working.spot_selection.requirements:
            add_decision(
                working,
                "preference",
                "景点确认阶段的补充要求："
                + "；".join(working.spot_selection.requirements[-5:]),
                turn_id=turn_id,
            )
        working.version = trip.version + 1
        working.updated_at = datetime.now(timezone.utc).isoformat()
        working.revision_log = list(trip.revision_log) + [
            Revision(
                version=working.version,
                summary=f"锁定景点清单：{len(selected)} 个",
                op_count=len(selected),
                changed_stop_ids=[],
                changed_activity_ids=[],
                created_at=working.updated_at,
            )
        ]
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        unverified = [item.name for item in selected if item.needs_verification]
        outcome = ToolOutcome(
            ok=True,
            tool="lock_spots",
            summary=f"景点清单已锁定：{len(selected)} 个",
            data={
                "ok": True,
                "locked_ids": list(working.locked_spot_ids),
                "locked_names": [item.name for item in selected],
                "unverified": unverified,
                "spots_confirmed": True,
                "must_go": [
                    ref.model_dump(mode="json")
                    for ref in working.constraints.must_go
                ],
                "next": "进入 S2：基于已锁定清单给 2–3 条路线方案 + outline 卡。",
            },
        )
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=working,
            derived=derived,
            changed={
                "day_indexes": [],
                "stop_ids": [],
                "activity_ids": [],
                "spot_candidate_ids": list(working.locked_spot_ids),
            },
        )

    async def update(
        self,
        trip: Trip,
        ops: list[dict[str, Any]],
        *,
        summary: str | None = None,
        user_request: str | None = None,
        turn_seq: int | None = None,
        policy: str = "legacy",
        known_refs: set[str] | None = None,
        opening_hours_payloads: dict[str, dict[str, Any]] | None = None,
        scope_days: set[int] | None = None,
        confirm_memo: str | None = None,
        memo_day: int | None = None,
        decision_note: str | None = None,
        turn_id: str | None = None,
        rest_direct: bool = False,
    ) -> PlanWriteResult:
        if known_refs is None and opening_hours_payloads is None:
            known_refs, opening_hours_payloads = await self._write_context(trip)
        try:
            new_trip, diff, changed = apply_ops(
                trip,
                ops,
                summary=summary,
                user_request=user_request,
                turn_seq=turn_seq,
                known_refs=known_refs,
                opening_hours_payloads=opening_hours_payloads,
                policy=policy,
                scope_days=scope_days,
                confirm_memo=confirm_memo,
                memo_day=memo_day,
                decision_note=decision_note,
                turn_id=turn_id,
                rest_direct=rest_direct,
            )
        except PlanValidationError as exc:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="update_itinerary",
                    error=ToolError(
                        tool="update_itinerary", code="validation_error", message=str(exc)
                    ),
                    summary=f"补丁被拒绝：{exc.errors[0]}",
                    data=exc.as_tool_error(),
                ),
            )
        derived = self.derive(new_trip)
        await self.db.upsert_trip(new_trip)
        await self._persist_legs(new_trip)
        outcome = self._success_outcome(
            "update_itinerary", new_trip, derived, summary or f"{len(ops)} 处修改"
        )
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=new_trip,
            derived=derived,
            diff=diff,
            changed=changed,
        )

    async def edit_skeleton(
        self,
        trip: Trip,
        edits: list,
        *,
        note: str | None = None,
    ) -> PlanWriteResult:
        """骨架编辑（拖动/删除/新增/每天要求）：确定性改写，不过 LLM。

        只在「骨架未确认且全部天都是 skeleton」时允许；已确认/已细化要走重规划。
        """
        if trip.plan_flow != PlanFlow.PROGRESSIVE:
            raise PlanValidationError(["存量行程没有骨架阶段，不能改分天"])
        # 只要还没开始逐天细化（全部天仍是 skeleton），就允许改分天。
        # 这样「骨架已确认但第一天填充失败」的行程仍能回到确认卡，而不是卡死。
        if any(day.status != DayStatus.SKELETON for day in trip.days):
            raise SkeletonLocked(
                "已经有天进入细化，改分天请直接在对话里说，我会先做级联影响分析再动。"
            )
        was_confirmed = trip.skeleton_confirmed
        if not edits:
            raise PlanValidationError(["至少保留一天"])

        working = trip.model_copy(deep=True)
        existing = {day.day_index: day for day in working.days}
        new_days: list[Day] = []
        for position, edit in enumerate(edits, start=1):
            source = existing.get(edit.day_index) if edit.day_index else None
            anchors = [str(name).strip() for name in (edit.anchors or []) if str(name).strip()][:3]
            overnight = (edit.overnight or "").strip() or None
            theme = (edit.theme or "").strip() or (source.theme if source else None)
            if not (theme or overnight or anchors):
                raise PlanValidationError(
                    [f"第 {position} 天至少填一个主题、过夜地或目的地"]
                )
            new_days.append(
                Day(
                    day_index=position,
                    date=edit.date or (source.date if source else None),
                    theme=theme or " · ".join(anchors) or overnight,
                    rhythm=source.rhythm.model_copy(deep=True) if source else Rhythm(),
                    stops=_skeleton_stops(source, anchors),
                    status=DayStatus.SKELETON,
                    overnight=overnight,
                )
            )
        working.days = new_days
        # 改过骨架就要重新确认（之前即使确认过也重置）
        working.skeleton_confirmed = False

        # 日期按顺序重排：拖动/插天之后「Day N = 第 N 天」必须成立
        dates = [day.date for day in trip.days if day.date]
        start = trip.constraints.date_range.start if trip.constraints.date_range else None
        base = start or (min(dates) if dates else None)
        if base is not None:
            for offset, day in enumerate(working.days):
                day.date = base + timedelta(days=offset)

        for position, edit in enumerate(edits, start=1):
            requirement = (edit.requirement or "").strip()
            if requirement:
                add_decision(
                    working,
                    "replan",
                    f"骨架 Day {position} 用户要求：{requirement}",
                    day_index=position,
                )
        if note and note.strip():
            add_decision(working, "replan", f"骨架调整备注：{note.strip()}")

        errors = hard_errors(working, None)
        if errors:
            raise PlanValidationError(errors)

        working.version = trip.version + 1
        working.updated_at = datetime.now(timezone.utc).isoformat()
        working.revision_log = list(trip.revision_log) + [
            Revision(
                version=working.version,
                summary=f"骨架编辑：{len(working.days)} 天（拖动/增删/备注）",
                op_count=len(edits),
                changed_stop_ids=["*"],
                changed_activity_ids=[],
                created_at=working.updated_at,
            )
        ]
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        outcome = self._success_outcome(
            "edit_skeleton", working, derived, f"骨架已更新为 {len(working.days)} 天"
        )
        return PlanWriteResult(
            ok=True,
            outcome=outcome,
            trip=working,
            derived=derived,
            changed={"day_indexes": [d.day_index for d in working.days], "stop_ids": [], "activity_ids": []},
        )

    async def confirm(
        self,
        trip: Trip,
        day_index: int,
        *,
        note: str | None = None,
        turn_id: str | None = None,
    ) -> tuple[Trip | None, dict[str, Any] | None, ConfirmConflict | None]:
        """纯 REST 确认（01 §5.1）：不过 LLM，服务端顺序执行 6 步。"""
        working = trip.model_copy(deep=True)
        try:
            working, result = confirm_day(working, day_index, turn_id=turn_id, note=note)
        except ConfirmConflict as exc:
            return None, None, exc
        derived = self.derive(working)
        await self.db.upsert_trip(working)
        await self._persist_legs(working)
        result["derived"] = derived.model_dump(mode="json")
        result["trip"] = working.model_dump(mode="json")
        return working, result, None

    async def note_preference(
        self,
        trip: Trip,
        text: str,
        *,
        day_index: int | None = None,
        turn_id: str | None = None,
    ) -> PlanWriteResult:
        """`note_preference` 工具落地（02 §4 第 2 条）：只进 trip，不进长期档案。"""
        working = trip.model_copy(deep=True)
        try:
            add_decision(working, "preference", text, day_index=day_index, turn_id=turn_id)
        except ValueError as exc:
            return PlanWriteResult(
                ok=False,
                outcome=ToolOutcome(
                    ok=False,
                    tool="note_preference",
                    error=ToolError(tool="note_preference", code="bad_args", message=str(exc)),
                    summary=f"偏好没有记录：{exc}",
                    data={"ok": False, "error": str(exc)},
                ),
            )
        working.updated_at = datetime.now(timezone.utc).isoformat()
        await self.db.upsert_trip(working)
        derived = self.derive(working)
        outcome = ToolOutcome(
            ok=True,
            tool="note_preference",
            summary=f"已记下这趟的偏好：{text}",
            data={"ok": True, "decision": working.decision_log[-1].model_dump(mode="json")},
        )
        return PlanWriteResult(ok=True, outcome=outcome, trip=working, derived=derived)

    async def restore(self, trip: Trip, snapshot: dict[str, Any], version: int) -> PlanWriteResult:
        restored = Trip.model_validate(snapshot)
        restored.trip_id = trip.trip_id
        restored.version = trip.version + 1
        restored.updated_at = datetime.now(timezone.utc).isoformat()
        restored.revision_log = list(trip.revision_log) + [
            Revision(
                version=restored.version,
                summary=f"恢复到 v{version}",
                op_count=0,
                changed_stop_ids=["*"],
                changed_activity_ids=["*"],
                created_at=datetime.now(timezone.utc).isoformat(),
            )
        ]
        derived = self.derive(restored)
        # 恢复后 Trip.status 按恢复内容重推导（可能从 complete 退回 planning）
        finalize_completion(restored, derived)
        await self.db.upsert_trip(restored)
        await self._persist_legs(restored)
        outcome = self._success_outcome("restore_version", restored, derived, f"恢复到 v{version}")
        return PlanWriteResult(ok=True, outcome=outcome, trip=restored, derived=derived)

    def _success_outcome(
        self, tool: str, trip: Trip, derived: Derived, summary: str
    ) -> ToolOutcome:
        conflicts = [c.model_dump(mode="json") for c in derived.conflicts]
        data = {
            "ok": True,
            "version": trip.version,
            "summary": summary,
            "conflicts": conflicts,
            "conflict_count": len(conflicts),
            "error_count": sum(1 for c in derived.conflicts if c.severity.value == "error"),
            "warning_count": sum(1 for c in derived.conflicts if c.severity.value == "warning"),
            "derived": {
                "days": [d.model_dump(mode="json") for d in derived.days],
                "budget_summary": derived.budget_summary.model_dump(mode="json"),
                "booking_count": len(derived.booking_timeline),
                "ok": derived.ok,
            },
            "progress": trip.progress,
            "trip_status": trip.status.value,
            "day_statuses": {d.day_index: d.status.value for d in trip.days},
        }
        errs = data["error_count"]
        warns = data["warning_count"]
        msg = summary
        if conflicts:
            msg += f" · 校验：{errs} 错误 / {warns} 警告"
        else:
            msg += " · 校验通过"
        return ToolOutcome(
            ok=True,
            tool=tool,
            summary=msg,
            data=data,
            source_refs=[],
        )

    async def _persist_legs(self, trip: Trip) -> None:
        """距离行的唯一事实来源落库（mindtrip/06 §13.4 route_legs 表）。

        行程写入时重新派生 legs，但**不能把已缓存的真实道路几何冲掉**：
        按 leg_id 合并旧的 polyline / source / fetched_at，只有端点变了才丢弃。
        """
        try:
            previous = {
                row["leg_id"]: row for row in await self.db.list_route_legs(trip.trip_id)
            }
            payload = legs_payload(derive_legs(trip))
            for item in payload:
                old = previous.get(item["leg_id"])
                if not old:
                    continue
                if old.get("polyline") and old.get("from_stop_id") == item["from_stop_id"] and old.get("to_stop_id") == item["to_stop_id"]:
                    item["polyline"] = old["polyline"]
                    if item.get("source") is None:
                        item["source"] = old.get("source")
                    if item.get("fetched_at") is None:
                        item["fetched_at"] = old.get("fetched_at")
                    if item.get("distance_m") is None:
                        item["distance_m"] = old.get("distance_m")
                    if item.get("duration_min") is None:
                        item["duration_min"] = old.get("duration_min")
            await self.db.replace_route_legs(trip.trip_id, payload)
        except Exception:  # noqa: BLE001 - 距离行不该阻塞行程写入
            pass

    def patch_payload(self, result: PlanWriteResult, ops: list[dict[str, Any]], reason: str | None) -> dict[str, Any]:
        assert result.trip is not None and result.derived is not None
        # SSE 里不带 polyline：几何有几百个点，会把事件流撑大。
        # 前端保留已有几何，落库的路线由下一次 /routes/refresh 或详情加载补齐。
        legs = legs_payload(derive_legs(result.trip))
        for leg in legs:
            leg["polyline"] = None
        return {
            "version": result.trip.version,
            "ops": ops,
            "trip": result.trip.model_dump(mode="json"),
            "derived": result.derived.model_dump(mode="json"),
            "changed": result.changed,
            "diff": result.diff,
            "reason": reason,
            "route_legs": legs,
        }


def _skeleton_stops(source: Day | None, anchors: list[str]) -> list[Stop]:
    """按名字复用已有骨架 stop（保住 id/坐标/source_ref），新名字给 `poi:user:` 出处。"""
    by_name: dict[str, Stop] = {}
    if source is not None:
        for stop in source.stops:
            by_name[stop.poi.name.strip()] = stop
    out: list[Stop] = []
    for name in anchors:
        existing = by_name.pop(name, None)
        if existing is not None:
            out.append(existing.model_copy(deep=True))
            continue
        digest = hashlib.sha1(name.encode()).hexdigest()[:8]
        out.append(
            Stop(
                stop_id="s_" + uuid.uuid4().hex[:8],
                poi=Poi(name=name, source_ref=f"poi:user:{digest}"),
                activities=[],
            )
        )
    return out


def _dedupe(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


# --------------------------------------------------------------------------
# 景点候选池（progressive-plan 06 S1.5）
# --------------------------------------------------------------------------

#: 一次最多给多少个候选：再多就失去「先圈定」的意义，也超出卡片的可读范围。
SPOT_POOL_MAX = 80


def _norm_name(value: str | None) -> str:
    return re.sub(r"\s+", "", (value or "")).lower()


def _str_or_none(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _as_list(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return list(value)
    return [value]


def _same_poi(left: PoiRef, right: PoiRef) -> bool:
    if left.amap_poi_id and right.amap_poi_id and left.amap_poi_id == right.amap_poi_id:
        return True
    return _norm_name(left.name) == _norm_name(right.name)


def _build_candidate(
    raw: dict[str, Any],
    existing_by_name: dict[str, SpotCandidate],
    existing_by_id: dict[str, SpotCandidate],
    known_refs: set[str] | None,
    position: int,
) -> SpotCandidate:
    """把一个模型候选规范化成严格 ``SpotCandidate``（来源/坐标硬校验）。"""
    name = _str_or_none(raw.get("name") or raw.get("title"))
    if not name:
        raise PlanValidationError([f"第 {position} 个候选缺少 name"])
    candidate_id = _str_or_none(raw.get("candidate_id"))
    existing = (
        existing_by_id.get(candidate_id) if candidate_id else None
    ) or existing_by_name.get(_norm_name(name))
    if not candidate_id:
        candidate_id = (
            existing.candidate_id if existing is not None else f"sc_{uuid.uuid4().hex[:8]}"
        )

    references: list[str] = []
    for key in ("source_refs", "source_ref"):
        if key in raw:
            references.extend(_as_list(raw.get(key)))
    if not references and existing is not None:
        references = list(existing.source_refs)
    references = _dedupe([str(ref).strip() for ref in references if str(ref).strip()])
    origin_raw = raw.get("origin")
    origin = (
        str(origin_raw).strip().lower()
        if origin_raw
        else (existing.origin if existing is not None else "research")
    )
    if origin not in {"research", "user"}:
        origin = "research"
    # 登记簿核对：编造的 ref 直接丢弃，而不是写进候选池
    if known_refs is not None:
        references = [
            ref
            for ref in references
            if ref in known_refs or ref.startswith("poi:user:")
        ]
    if not references:
        raise PlanValidationError(
            [
                f"候选「{name}」没有可核实来源：source_refs 必须来自本趟调研知识库或工具返回；"
                "没有来源就先 search_poi / recall_research，不要编。"
            ]
        )

    lng = raw.get("lng")
    lat = raw.get("lat")
    if lng is None and existing is not None:
        lng = existing.lng
    if lat is None and existing is not None:
        lat = existing.lat
    if (lng is None) != (lat is None):
        raise PlanValidationError([f"候选「{name}」坐标必须成对给出"])
    amap_poi_id = _str_or_none(raw.get("amap_poi_id") or raw.get("poi_id")) or (
        existing.amap_poi_id if existing is not None else None
    )
    if lng is not None and lat is not None:
        if not amap_poi_id:
            raise PlanValidationError(
                [
                    f"候选「{name}」有坐标但缺少 amap_poi_id；坐标只能来自 search_poi 的真实返回。"
                ]
            )
        lng, lat = float(lng), float(lat)
    if origin == "user":
        # 用户补充的景点必须先 search_poi 核实（progressive-plan 06 §3.2）：
        # 只收有坐标、有高德 POI、有工具来源的条目；查不到就让用户确认。
        if lng is None or lat is None or not amap_poi_id:
            raise PlanValidationError(
                [
                    f"用户补充的候选「{name}」还没定位：先 search_poi 拿到坐标与 amap_poi_id，"
                    "再提交；查不到就明确问用户，不要只写名字。"
                ]
            )
        if not any(
            ref.startswith(("poi:", "tool:")) and not ref.startswith("poi:user:")
            for ref in references
        ):
            raise PlanValidationError(
                [
                    f"用户补充的候选「{name}」缺少工具来源：source_refs 必须包含 "
                    "search_poi 返回的 ref。"
                ]
            )

    why = (
        _str_or_none(raw.get("why") or raw.get("reason") or raw.get("note"))
        or (existing.why if existing is not None else None)
    )
    hours_raw = raw.get("suggested_hours")
    hours: float | None = None
    if hours_raw is not None:
        try:
            hours = float(hours_raw)
        except (TypeError, ValueError):
            hours = None
    elif existing is not None:
        hours = existing.suggested_hours
    if hours is not None:
        hours = max(0.25, min(48.0, hours))
    tags_raw = raw.get("tags")
    tags = (
        tags_raw
        if isinstance(tags_raw, list)
        else (existing.tags if existing is not None else [])
    )
    tags = _dedupe([str(tag).strip() for tag in tags if str(tag).strip()])[:6]
    needs_verification = bool(raw.get("needs_verification"))
    if lng is None or lat is None:
        needs_verification = True
    return SpotCandidate(
        candidate_id=candidate_id,
        name=name,
        region=_str_or_none(raw.get("region"))
        or (existing.region if existing is not None else None),
        city=_str_or_none(raw.get("city"))
        or (existing.city if existing is not None else None),
        amap_poi_id=amap_poi_id,
        lng=lng,
        lat=lat,
        why=why,
        suggested_hours=hours,
        tags=tags,
        source_refs=references,
        origin=origin,  # type: ignore[arg-type]
        needs_verification=needs_verification,
    )


def _apply_spot_proposal(
    existing: Trip,
    raw_candidates: list[dict[str, Any]],
    *,
    known_refs: set[str] | None,
    summary: str | None = None,
) -> Trip:
    if not isinstance(raw_candidates, list):
        raise PlanValidationError(["propose_spots.candidates 必须是数组"])
    if not raw_candidates:
        raise PlanValidationError(["候选清单不能为空：至少给 3 个候选，让用户有得选"])
    if len(raw_candidates) > SPOT_POOL_MAX:
        raise PlanValidationError(
            [f"候选太多（{len(raw_candidates)} 个），单次最多 {SPOT_POOL_MAX} 个；如果确实更多，按区域分两批提交，不要漏掉值得去的点"]
        )
    working = existing.model_copy(deep=True)
    if working.spots_confirmed:
        if working.days:
            raise PlanValidationError(
                [
                    "景点清单已锁定且已经开始细化；要换景点请走重规划流程"
                    "（先说明影响面，拿到用户同意后再改骨架/清单）。"
                ]
            )
        old_names = {_norm_name(item.name) for item in working.spot_candidates}
        working.constraints.must_go = [
            ref
            for ref in working.constraints.must_go
            if _norm_name(ref.name) not in old_names
        ]
        working.spots_confirmed = False
        working.locked_spot_ids = []
        add_decision(
            working,
            "replan",
            "景点清单重新打开：候选池更新，等待用户重新确认。",
        )

    existing_by_name = {
        _norm_name(item.name): item for item in working.spot_candidates
    }
    existing_by_id = {item.candidate_id: item for item in working.spot_candidates}
    built = [
        _build_candidate(
            raw if isinstance(raw, dict) else {"name": str(raw)},
            existing_by_name,
            existing_by_id,
            known_refs,
            position,
        )
        for position, raw in enumerate(raw_candidates, start=1)
    ]

    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    deduped: list[SpotCandidate] = []
    for item in built:
        if item.candidate_id in seen_ids:
            raise PlanValidationError([f"candidate_id 重复：{item.candidate_id}"])
        key = _norm_name(item.name)
        if key in seen_names:
            continue
        seen_ids.add(item.candidate_id)
        seen_names.add(key)
        deduped.append(item)

    working.spot_candidates = deduped
    valid_ids = {item.candidate_id for item in deduped}
    selected = [
        sid for sid in working.spot_selection.selected_ids if sid in valid_ids
    ]
    # 用户补充的景点（origin=user）默认直接选中：它本来就是用户点名要的
    for item in deduped:
        if item.origin == "user" and item.candidate_id not in selected:
            selected.append(item.candidate_id)
    working.spot_selection.selected_ids = selected
    working.spot_selection.updated_at = datetime.now(timezone.utc).isoformat()
    return working
