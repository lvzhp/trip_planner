"""FastAPI routes.

POST /trips/{id}/messages is the only streaming endpoint: seven SSE event types
(`route` 为 mindtrip/06 §13.2 新增)，each with a per-trip monotonic seq.
GET /trips/{id}/events?after_seq=N is the reconnect/replay endpoint (docs §6.5).
地图旁路接口（浮卡 / 加地点 / 收藏 / 导入 / 评论 / 导出）在 routes_mindtrip.py。
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import secrets
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from app.api.serialize import to_camel
from app.agent.loop import AgentLoop
from app.config import BACKEND_DIR, Settings
from app.core.validator import validate_and_derive
from app.db import Database
from app.schemas.api import (
    ChatRequest,
    ConfirmDayRequest,
    SkeletonEditRequest,
    GuideRequest,
    IntegrationCheckRequest,
    ProfileUpdate,
    RuntimeSettingsUpdate,
    ConfigResponse,
    CreateTripRequest,
    HealthResponse,
    ModelSelection,
    RenameTripRequest,
    RestoreRequest,
    TripDetail,
    TripSummary,
    VersionDetail,
    VersionItem,
)
from app.schemas.events import EventType, SseEvent
from app.schemas.plan import (
    AskUser,
    DayStatus,
    PlanFlow,
    Trip,
    TripStatus,
)
from app.seed.loader import DEMO_TRIP_ID
from app.services.guide_service import GuideService
from app.services.message_segments import attach_segments
from app.services.plan_service import PlanService, SkeletonLocked
from app.services.system_events import emit_system_turn, system_message
from app.services.route_enricher import derive_legs
from app.services.trip_actions import publish_patch
from app.services.user_profile import UserProfileStore
from app.services.integrations import check_integrations
from app.services.wiring import wire_services
from app.runtime import RuntimeSettingsError, RuntimeSettingsStore

router = APIRouter(prefix="/api")

PLACEHOLDER_TITLES = {"未命名行程", "New trip", ""}


def _settings(request: Request) -> Settings:
    return request.app.state.settings


def _db(request: Request) -> Database:
    return request.app.state.db


def _loop(request: Request) -> AgentLoop:
    return request.app.state.agent_loop


def _plans(request: Request) -> PlanService:
    return request.app.state.plan_service


def _guides(request: Request):
    return request.app.state.guides


def _profile_store(request: Request):
    return request.app.state.profile


def _today(settings: Settings):
    return settings.demo_today if settings.demo_mode else datetime.now().date()


def _summary(trip: Trip, derived) -> TripSummary:
    start = trip.constraints.date_range.start if trip.constraints.date_range else None
    end = trip.constraints.date_range.end if trip.constraints.date_range else None
    errors = sum(1 for c in derived.conflicts if c.severity.value == "error")
    warnings = sum(1 for c in derived.conflicts if c.severity.value == "warning")
    dest = None
    if trip.days:
        first = trip.days[0].stops[0].poi.city if trip.days[0].stops else None
        dest = first or (trip.days[0].stops[0].poi.name if trip.days[0].stops else None)
    return TripSummary(
        trip_id=trip.trip_id,
        title=trip.title or "未命名行程",
        version=trip.version,
        origin=trip.constraints.origin,
        dest=dest,
        date_start=start,
        date_end=end,
        days=len(trip.days),
        transport_mode=(
            trip.constraints.transport_mode.value if trip.constraints.transport_mode else None
        ),
        updated_at=trip.updated_at,
        error_count=errors,
        warning_count=warnings,
        done=bool(trip.days) and errors == 0,
        trip_status=trip.status.value,
        confirmed_days=trip.confirmed_count,
        skeleton_confirmed=trip.skeleton_confirmed,
        spots_confirmed=trip.spots_confirmed,
        spot_candidates=len(trip.spot_candidates),
        spots_selected=len(trip.spot_selection.selected_ids),
        route_points=[
            (stop.poi.lng, stop.poi.lat)
            for _, stop in trip.iter_stops()
            if stop.poi.lng is not None and stop.poi.lat is not None
        ],
    )


async def _route_legs(db: Database, trip: Trip) -> list[dict[str, Any]]:
    """距离行：以行程文档派生为准，用 route_legs 表里更完整的高德结果覆盖。"""
    legs = derive_legs(trip)
    try:
        rows = await db.list_route_legs(trip.trip_id)
    except Exception:  # noqa: BLE001 - 距离行不该让整份详情 500
        rows = []
    by_id = {row["leg_id"]: row for row in rows}
    out: list[dict[str, Any]] = []
    for leg in legs:
        row = by_id.get(leg.leg_id)
        if row:
            if row.get("distance_m") is not None:
                leg.distance_m = int(row["distance_m"])
            if row.get("duration_min") is not None:
                leg.duration_min = int(row["duration_min"])
            if row.get("source"):
                leg.source = row["source"]
            if row.get("fetched_at"):
                leg.fetched_at = row["fetched_at"]
            if row.get("polyline"):
                leg.polyline = [[float(point[0]), float(point[1])] for point in row["polyline"] if len(point) >= 2]
        out.append(leg.model_dump(mode="json"))
    return out


def sync_read_status(trip: Trip, derived) -> None:
    """读时推导（progressive-plan 05 §1.1）：老 trip 打开即完成态；
    progressive trip 的 complete 需要终验 error 清零。"""
    if not trip.days:
        return
    all_confirmed = all(day.status == DayStatus.CONFIRMED for day in trip.days)
    if trip.plan_flow == PlanFlow.LEGACY:
        if all_confirmed:
            trip.status = TripStatus.COMPLETE
        return
    if all_confirmed and derived.ok:
        trip.status = TripStatus.COMPLETE
    elif not all_confirmed or not derived.ok:
        trip.status = TripStatus.PLANNING


def _attach_segments(events: list[SseEvent], trip: Trip) -> list[SseEvent]:
    out: list[SseEvent] = []
    for event in events:
        if event.type == EventType.MESSAGE and isinstance(event.payload, dict):
            payload = attach_segments(event.payload, trip)
            if payload is not event.payload:
                event = event.model_copy(update={"payload": payload})
        out.append(event)
    return out


def _edit_secret(request: Request) -> str:
    """写接口签名密钥；未配置时进程内生成一次（多实例需显式配置）。"""
    settings = request.app.state.settings
    secret = getattr(settings, "share_secret", "") or ""
    if secret:
        return secret
    if not getattr(request.app.state, "edit_secret", None):
        request.app.state.edit_secret = secrets.token_urlsafe(32)
    return request.app.state.edit_secret


def _edit_token(request: Request, trip_id: str) -> str:
    return hmac.new(_edit_secret(request).encode(), trip_id.encode(), hashlib.sha256).hexdigest()


def _require_edit_token(request: Request, trip_id: str) -> None:
    """PATCH 等写接口至少要求 trip-scoped token，分享页拿不到它（H5）。"""
    supplied = request.headers.get("x-trip-edit-token", "")
    if not supplied or not hmac.compare_digest(supplied, _edit_token(request, trip_id)):
        raise HTTPException(403, "缺少或无效的行程编辑凭证")


def _share_trip(trip: Trip) -> dict[str, Any]:
    """只读分享视图的字段白名单（H5）：剥掉过程记忆与个人约束。"""
    data = trip.model_dump(mode="json")
    for key in ("decision_log", "revision_log"):
        data.pop(key, None)
    constraints = data.get("constraints")
    if isinstance(constraints, dict):
        for key in ("origin", "budget", "assumptions", "diet", "must_avoid", "vehicle"):
            constraints.pop(key, None)
    return data


async def _detail(request: Request, trip: Trip, *, readonly: bool = False) -> dict[str, Any]:
    settings = request.app.state.settings
    derived = validate_and_derive(trip, _today(settings))
    sync_read_status(trip, derived)
    db = _db(request)
    events = await db.get_events_after(trip.trip_id, 0)
    if readonly:
        # 分享页隐私（docs/07 §10）：qa 回合是行程主人的个人消费性提问，
        # 对看行程的人没价值，却暴露行为习惯 —— 过滤掉，只保留 plan 侧。
        events = _strip_qa_events(events)
        # 原始 reasoning / thinking 也属于过程记忆，分享页不下发（H5）
        events = [e for e in events if e.type != EventType.THINKING]
        # F6-v2：挂起确认卡是「可执行状态」，分享页既不能看也不能点
        events = [
            e
            for e in events
            if e.type
            not in {EventType.PENDING_PATCH, EventType.PENDING_PATCH_CANCELLED}
        ]
    events = _attach_segments(events, trip)
    meta = await db.get_trip_meta(trip.trip_id) or {}
    payload: dict[str, Any] = {
        # 只读视图走字段白名单，不再整份 trip + decision_log 下发（H5）
        "trip": _share_trip(trip) if readonly else trip.model_dump(mode="json"),
        "derived": derived.model_dump(mode="json"),
        "events": [e.model_dump(mode="json") for e in events],
        "route_legs": await _route_legs(db, trip),
        "last_seq": int(meta.get("last_seq") or 0),
        "readonly": readonly,
    }
    if not readonly:
        # 编辑凭证只发给可编辑视图；分享链接拿不到（H5）
        payload["edit_token"] = _edit_token(request, trip.trip_id)
    return to_camel(payload)


def _strip_qa_events(events: list[SseEvent]) -> list[SseEvent]:
    """与前端 analyzeTurns 同一判据（docs/07 §8）：turn 含 plan_patch 或
    ask_user → plan 侧保留；否则是 qa 回合，整体剔除。"""
    plan_turns: set[str] = set()
    for e in events:
        if e.type.value in {"plan_patch", "ask_user", "route_preview"} and e.turn_id:
            plan_turns.add(e.turn_id)
    return [e for e in events if not e.turn_id or e.turn_id in plan_turns]


def _sse(event: SseEvent) -> str:
    payload = to_camel(event.model_dump(mode="json"))
    import json

    return f"id: {event.seq}\nevent: {event.type}\ndata: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n"


# --------------------------------------------------------------------------
# health / config
# --------------------------------------------------------------------------


@router.get("/health", response_model=HealthResponse)
async def health(request: Request):
    db = _db(request)
    settings = request.app.state.settings
    return HealthResponse(database=db.backend, demo_mode=settings.demo_mode)


@router.get("/config")
async def config(request: Request):
    settings = request.app.state.settings
    provider = settings.default_provider
    model = settings.default_model
    catalog = settings.provider_catalog()
    current = next((p for p in catalog if p["id"] == provider), None)
    if current is None or not current["available"]:
        if settings.demo_mode:
            provider, model = "mock", "trace-mock-v1"
        else:
            # Production mode must not silently pretend a real provider exists.
            # If another real provider is configured, prefer it; otherwise keep
            # the requested provider so the UI can show "needs configuration".
            real = next(
                (p for p in catalog if p["id"] != "mock" and p["available"] and p["models"]),
                None,
            )
            if real:
                provider = real["id"]
                model = real["models"][0]["id"]
    selected = next((p for p in catalog if p["id"] == provider), None)
    agent_mode = "real" if (provider != "mock" and selected is not None and selected.get("available")) else "demo"
    return to_camel(
        ConfigResponse(
            app_name=settings.app_name,
            demo_mode=settings.demo_mode,
            agent_mode=agent_mode,
            amap_js_key=settings.amap_js_key,
            amap_js_security_code=settings.amap_js_security_code,
            amap_web_configured=bool(settings.amap_web_key),
            tavily_configured=bool(settings.tavily_api_key),
            llm_configured=settings.llm_configured,
            demo_today=_today(settings),
            default_model=ModelSelection(provider=provider, model=model),
            providers=catalog,
            map_provider=settings.effective_map_provider,
            guide_max_urls=settings.guide_max_urls,
        ).model_dump(mode="json")
    )


#: F12：客户端可热更新配置。只放文案 / 开关 / 时长；设计 token 不进来，
#: 否则界面一致性会被远程配置打散。
CLIENT_CONFIG_DEFAULT: dict[str, dict[str, Any]] = {
    "copy": {
        "emptyChatTitle": "把一次旅行，聊成一份行程",
        "emptyChatSub": "说目的地和时间，我会查地点、排天数、画路线。",
        "composerPlaceholder": "对整个行程说话，或用「改这里」定位到某个节点…",
        "thinkingLabel": "正在理解需求…",
        "writingLabel": "正在写…",
        "failureRetained": "已生成的内容已保留",
    },
    "flags": {
        "conflictCheck": True,
        "replayLink": True,
        "exportBook": True,
    },
    "timings": {
        "agentHintAfterMs": 20000,
        "doneFlashMs": 500,
    },
}


@router.get("/client-config")
async def client_config():
    """返回 {copy, flags, timings}；data/client_config.json 可按组覆盖。"""
    merged = {group: dict(values) for group, values in CLIENT_CONFIG_DEFAULT.items()}
    override_path = BACKEND_DIR / "data" / "client_config.json"
    if override_path.exists():
        try:
            override = json.loads(override_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            override = {}
        if isinstance(override, dict):
            for group in merged:
                patch = override.get(group)
                if isinstance(patch, dict):
                    merged[group].update(patch)
    return merged


# --------------------------------------------------------------------------
# runtime settings / integrations
# --------------------------------------------------------------------------


@router.get("/settings")
async def get_runtime_settings(request: Request):
    settings = request.app.state.settings
    runtime: RuntimeSettingsStore = request.app.state.runtime
    return to_camel(runtime.public(settings))


@router.put("/settings")
async def update_runtime_settings(request: Request, body: RuntimeSettingsUpdate):
    settings = request.app.state.settings
    runtime: RuntimeSettingsStore = request.app.state.runtime
    before = {
        "amap_js_key": settings.amap_js_key,
        "amap_js_security_code": settings.amap_js_security_code,
        "effective_map_provider": settings.effective_map_provider,
        "default_provider": settings.default_provider,
        "default_model": settings.default_model,
    }
    try:
        runtime.update(settings, body.model_dump())
    except RuntimeSettingsError as exc:
        raise HTTPException(400, str(exc)) from exc
    wire_services(request.app, settings, request.app.state.db)
    after = {
        "amap_js_key": settings.amap_js_key,
        "amap_js_security_code": settings.amap_js_security_code,
        "effective_map_provider": settings.effective_map_provider,
        "default_provider": settings.default_provider,
        "default_model": settings.default_model,
    }
    reload_required = any(
        before[k] != after[k]
        for k in ("amap_js_key", "amap_js_security_code", "effective_map_provider")
    )
    return to_camel(
        {
            "settings": runtime.public(settings),
            "reloadRequired": reload_required,
        }
    )


@router.post("/settings/check")
async def check_runtime_integrations(request: Request, body: IntegrationCheckRequest):
    settings = request.app.state.settings
    result = await check_integrations(settings, body.provider, body.model)
    return to_camel(result)


# --------------------------------------------------------------------------
# profile (用户长期口味档案 · docs/07 §7)
# --------------------------------------------------------------------------


@router.get("/profile")
async def get_profile(request: Request):
    """首屏问卷与设置弹窗「我的偏好」读取入口。

    隐私铁律：本档案绝不进 Trip / 详情 / 分享任何响应，只有这个独立端点。
    """
    store: UserProfileStore = _profile_store(request)
    profile = store.load()
    return to_camel({**profile.to_dict(), "exists": profile.exists, "options": store.options()})


@router.put("/profile")
async def put_profile(request: Request, body: ProfileUpdate):
    """写入长期口味档案。skip=True（首屏问卷跳过）后 dismissed 永久为真，不再弹问卷。"""
    store: UserProfileStore = _profile_store(request)
    profile = store.save(body.model_dump(exclude_none=True))
    return to_camel({**profile.to_dict(), "exists": profile.exists, "options": store.options()})


# --------------------------------------------------------------------------
# trips
# --------------------------------------------------------------------------


@router.get("/trips")
async def list_trips(request: Request):
    db = _db(request)
    settings = request.app.state.settings
    rows = await db.list_trips()
    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            trip = Trip.model_validate(row["plan"])
        except Exception:
            continue
        derived = validate_and_derive(trip, _today(settings))
        sync_read_status(trip, derived)
        out.append(to_camel(_summary(trip, derived).model_dump(mode="json")))
    return {"trips": out}


@router.post("/trips", status_code=201)
async def create_trip(request: Request, body: CreateTripRequest):
    db = _db(request)
    now = datetime.now(timezone.utc).isoformat()
    trip = Trip(
        trip_id="trip_" + uuid.uuid4().hex[:12],
        title=body.title or "未命名行程",
        version=0,
        created_at=now,
        updated_at=now,
        # 新建 trip 走渐进式流程（05 §1.2）；存量 trip 保持 legacy 语义
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, last_seq=0)
    return await _detail(request, trip)


@router.get("/trips/{trip_id}")
async def get_trip(request: Request, trip_id: str):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    return await _detail(request, trip)


@router.patch("/trips/{trip_id}")
async def rename_trip(request: Request, trip_id: str, body: RenameTripRequest):
    _require_edit_token(request, trip_id)
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    trip.title = body.title
    trip.updated_at = datetime.now(timezone.utc).isoformat()
    await db.upsert_trip(trip)
    return await _detail(request, trip)


@router.get("/trips/{trip_id}/events")
async def replay_events(
    request: Request,
    trip_id: str,
    after_seq: int = Query(default=0, ge=0),
):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    events = _attach_segments(await db.get_events_after(trip_id, after_seq), trip)
    meta = await db.get_trip_meta(trip_id) or {}
    return {
        "events": to_camel([e.model_dump(mode="json") for e in events]),
        "lastSeq": int(meta.get("last_seq") or 0),
    }


# --------------------------------------------------------------------------
# 天的生命周期（progressive-plan 01 §5、02 §7/§8）
# --------------------------------------------------------------------------


def _schedule_system_turn(app, trip_id: str, content: str) -> None:
    """服务端自动推进（system-origin turn）：等价于用户说「继续 Day N+1」。

    事件照常写库，前端用 /events?after_seq 对账；停不停止由前端 abort 语义决定。
    """
    async def runner() -> None:
        try:
            db: Database = app.state.db
            trip = await db.get_trip(trip_id)
            if trip is None:
                return
            loop: AgentLoop = app.state.agent_loop
            request = ChatRequest(content=content, origin="system")
            async for _event in loop.stream(trip, request):
                pass
        except Exception:  # noqa: BLE001 - 自动推进失败不该让服务端崩
            import logging

            logging.getLogger("trace.agent").exception("system turn failed")

    asyncio.create_task(runner())


@router.patch("/trips/{trip_id}/days/{day_index}/confirm")
async def confirm_day_endpoint(
    request: Request,
    trip_id: str,
    day_index: int,
    advance: bool = Query(default=True),
    body: ConfirmDayRequest | None = None,
):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    note = (body.note if body else None) or None
    updated, result, conflict = await _plans(request).confirm(
        trip, day_index, note=note
    )
    if conflict is not None:
        from fastapi.responses import JSONResponse

        return JSONResponse(
            status_code=409,
            content=to_camel(
                {
                    "ok": False,
                    "reason": conflict.reason,
                    "message": conflict.message,
                    "conflicts": [c.model_dump(mode="json") for c in conflict.conflicts],
                    "progress": trip.progress,
                    "day_status": (
                        trip.find_day(day_index).status.value
                        if trip.find_day(day_index)
                        else None
                    ),
                }
            ),
        )
    assert updated is not None and result is not None

    events: list[tuple] = [
        (
            EventType.DAY_CONFIRMED,
            {
                "day_index": day_index,
                "progress": result["progress"],
                "trip_status": result["trip_status"],
                "day_status": result["day_status"],
            },
        )
    ]
    day = updated.find_day(day_index)
    label = f"Day {day_index} 已确认 ✓"
    if day is not None and day.theme:
        label += f" · {day.theme}"
    final_check = result.get("final_check")
    if result["trip_status"] == "complete":
        label += "（全部天已确认，终验通过，行程完成）"
    elif final_check and final_check.get("errors"):
        label += f"（全部天已确认，但终验发现 {len(final_check['errors'])} 个错误，正在处理）"
    else:
        remaining = result["progress"]["total"] - result["progress"]["confirmed"]
        label += f"（还有 {remaining} 天待确认）"
    events.append(
        (
            EventType.SYSTEM_MESSAGE,
            {"role": "system", "origin": "system", "text": label, "at": datetime.now().strftime("%H:%M")},
        )
    )
    emitted = await emit_system_turn(
        db, trip_id, events, plan_snapshot=updated.model_dump(mode="json")
    )

    auto_advance = False
    if final_check and final_check.get("errors"):
        # S5 终验没过：error 清零才算完成（01 §7）。交给 agent 按规则处理。
        errors = final_check["errors"]
        await system_message(
            db,
            trip_id,
            f"终验发现 {len(errors)} 个错误，行程还没定稿："
            + "；".join(error.get("message", "") for error in errors[:3]),
        )
        _schedule_system_turn(
            request.app,
            trip_id,
            "终验发现以下错误，请按规则处理（机械可修的自己修，涉取舍的发 conflict 卡）："
            + "；".join(error.get("message", "") for error in errors[:5]),
        )
        auto_advance = True
    elif advance and updated.plan_flow == PlanFlow.PROGRESSIVE:
        next_day = updated.next_skeleton_day()
        if next_day is not None:
            # 「✓ 确定，继续下一天」→ 服务端发起 system-origin turn（01 §5.2/5.4）
            _schedule_system_turn(
                request.app, trip_id, f"继续规划 Day {next_day}。先 recall_research 再出草案。"
            )
            auto_advance = True

    payload = {
        "ok": True,
        **{key: value for key, value in result.items() if key not in {"final_check"}},
        "auto_advance": auto_advance,
        "final_check": final_check,
        "system_event_seqs": [event.seq for event in emitted],
    }
    return to_camel(payload)


@router.put("/trips/{trip_id}/skeleton")
async def edit_skeleton_endpoint(request: Request, trip_id: str, body: SkeletonEditRequest):
    """骨架卡片里的拖动 / 删除 / 新增 / 每天一句要求。

    确定性改写，不过 LLM：改完返回最新详情，卡片直接重绘；用户再点「可以，开始细化」。
    """
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    was_confirmed = trip.skeleton_confirmed
    try:
        result = await _plans(request).edit_skeleton(
            trip, body.days, note=body.note
        )
    except SkeletonLocked as exc:
        raise HTTPException(409, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - PlanValidationError 等
        raise HTTPException(400, str(exc)) from exc
    if not result.ok or result.trip is None:
        raise HTTPException(400, result.outcome.summary)
    if was_confirmed and result.trip is not None:
        # 之前确认过、但还没开始细化：重发一张骨架确认卡，让用户确认新分天
        ask = AskUser(
            ask_id="ask_skeleton_" + uuid.uuid4().hex[:8],
            intro="骨架已按你的调整更新，确认后从 Day 1 开始逐天细化",
            purpose="skeleton",
            questions=[
                {
                    "question": "骨架分天",
                    "multi": False,
                    "options": [
                        {"id": "ok", "label": "可以，开始细化"},
                        {"id": "adjust", "label": "调整分天", "note_hint": "点卡片继续拖动/增删"},
                    ],
                    "note_hint": "过夜地与每日锚点以上方列表为准",
                }
            ],
        )
        await emit_system_turn(
            db,
            trip_id,
            [(EventType.ASK_USER, ask.model_dump(mode="json"))],
        )
    await system_message(
        db,
        trip_id,
        f"骨架已按你的调整更新为 {len(result.trip.days)} 天（可拖动/增删/写要求），再确认一次",
        kind="skeleton_edited",
    )
    return await _detail(request, result.trip)


@router.delete("/trips/{trip_id}/spots/{candidate_id}")
async def remove_spot_endpoint(request: Request, trip_id: str, candidate_id: str):
    """从景点清单删除一个候选（移动端点 ×）。

    已锁定时先重新打开清单，再移除该候选；随后补一张新的景点多选卡，
    让用户继续删/重新确认。纯服务端状态迁移，不过 LLM。
    """
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    plans = _plans(request)
    result = await plans.remove_spot_selection(trip, candidate_id)
    if not result.ok or result.trip is None:
        raise HTTPException(409, result.outcome.summary)
    updated = result.trip
    ask = _loop(request)._build_spots_ask(updated)
    events: list[tuple] = [
        (
            EventType.PLAN_PATCH,
            plans.patch_payload(
                result, [{"op": "remove_spot"}], "删除景点并重新确认"
            ),
        )
    ]
    if ask is not None:
        events.append((EventType.ASK_USER, ask.model_dump(mode="json")))
    await emit_system_turn(
        db, trip_id, events, plan_snapshot=updated.model_dump(mode="json")
    )
    return await _detail(request, updated)


def _sse_response(request: Request, trip_id: str, stream) -> StreamingResponse:
    """把 AgentLoop 的事件流包成 SSE；客户端断开时后台任务会收到取消。"""
    db = _db(request)

    async def generate():
        yield ": connected\n\n"
        try:
            async for event in stream:
                if (
                    event.type == EventType.MESSAGE
                    and (event.payload or {}).get("role") == "assistant"
                    and not (event.payload or {}).get("partial")
                ):
                    latest = await db.get_trip(trip_id)
                    payload = attach_segments(event.payload, latest)
                    if payload is not event.payload:
                        event = event.model_copy(update={"payload": payload})
                yield _sse(event)
        except asyncio.CancelledError:
            raise
        finally:
            yield ": done\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/trips/{trip_id}/messages")
async def post_message(request: Request, trip_id: str, body: ChatRequest):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    return _sse_response(request, trip_id, _loop(request).stream(trip, body))


@router.post("/trips/{trip_id}/turns/{turn_id}/resume")
async def resume_turn(request: Request, trip_id: str, turn_id: str):
    """续写被中断的回合（F4-v2）：不新建 turn，从已记录消息继续。"""
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    turn = await db.get_turn(trip_id, turn_id)
    if turn is None:
        raise HTTPException(404, "turn not found")
    if turn.get("status") not in {"cancelled", "error"}:
        raise HTTPException(409, "这回合已经结束，不能续写")
    if not turn.get("messages"):
        raise HTTPException(409, "这回合没有可续写的上下文")
    return _sse_response(request, trip_id, _loop(request).resume(trip, turn))


@router.post("/trips/{trip_id}/turns/{turn_id}/stop")
async def stop_turn(request: Request, trip_id: str, turn_id: str, body: dict[str, Any] | None = None):
    """F3：停止生成后写一条可回放的 system 事件「已停止 · 保留已生成的 N 段」。"""
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    try:
        segments = max(0, int((body or {}).get("segments") or 0))
    except (TypeError, ValueError):
        segments = 0
    text = (
        f"已停止 · 保留已生成的 {segments} 段"
        if segments > 0
        else "已停止 · 已生成的内容已保留"
    )
    events = await db.get_events_after(trip_id, 0)
    for event in events:
        if (
            event.type == EventType.SYSTEM_MESSAGE
            and (event.payload or {}).get("stopped_turn_id") == turn_id
        ):
            # 幂等：同回合重复点停止不重复写
            return to_camel({"ok": True, "event": event.model_dump(mode="json")})
    event = await system_message(
        db,
        trip_id,
        text,
        kind="stopped",
        stopped_turn_id=turn_id,
        segments=segments,
    )
    return to_camel({"ok": True, "event": event.model_dump(mode="json")})


# --------------------------------------------------------------------------
# guide (攻略层 · docs/07 §9)
# --------------------------------------------------------------------------


def _guide_sse(stage) -> str:
    """详情专用 SSE：与主对话流完全隔离，不进 turns、不占 per-trip seq。"""
    import json

    payload = to_camel(stage.model_dump(mode="json"))
    return f"event: {stage.stage}\ndata: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n"


def _find_stop_for_guide(trip: Trip, stop_id: str):
    found = trip.find_stop(stop_id)
    if found is None:
        raise HTTPException(404, f"stop not found: {stop_id}")
    day, stop = found
    return day, stop


@router.get("/trips/{trip_id}/stops/{stop_id}/guide")
async def stop_guide(
    request: Request,
    trip_id: str,
    stop_id: str,
    filters: str = Query(default=""),
    refresh: bool = Query(default=False),
    provider: str | None = Query(default=None),
    model: str | None = Query(default=None),
):
    """攻略层流式生成（stage + done，不做 partial）。

    分享页（readonly）**不能**触发本端点 —— 见 /share/{id}/guide。
    """
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    day, stop = _find_stop_for_guide(trip, stop_id)

    settings = _settings(request)
    profile: UserProfileStore = _profile_store(request)
    user = profile.load()
    guides: GuideService = _guides(request)

    model_sel = ModelSelection(
        provider=provider or settings.default_provider,
        model=model or settings.default_model,
    )
    season_note = _season_note_for(day)
    stream = guides.stream(
        trip_id=trip_id,
        trip_title=trip.title,
        season_note=season_note,
        stop=stop,
        filters=[f for f in filters.split(",") if f.strip()],
        diet=user.diet,
        taste=user.taste,
        provider_id=model_sel.provider,
        model=model_sel.model,
        refresh=refresh,
    )

    async def generate():
        yield ": connected\n\n"
        try:
            async for stage in stream:
                yield _guide_sse(stage)
        except asyncio.CancelledError:
            raise
        finally:
            yield ": done\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


def _season_note_for(day) -> str | None:
    """给攻略生成器的季节上下文（如「五一期间独库公路未开放」）。"""
    if day.date:
        return f"{day.date.month} 月出行"
    return None


@router.get("/share/{trip_id}/stops/{stop_id}/guide")
async def share_stop_guide(request: Request, trip_id: str, stop_id: str, filters: str = Query(default="")):
    """分享页只读攻略：**只能读缓存，不能触发生成**（docs/07 §10）。

    否则任何拿到链接的人都能无限刷 token（成本攻击面），而且是拿分享者的
    API Key 花钱。缓存未命中就返回空，前端显示「行程主人未生成此地攻略」。
    """
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    _, stop = _find_stop_for_guide(trip, stop_id)

    guides: GuideService = _guides(request)
    profile: UserProfileStore = _profile_store(request)
    user = profile.load()
    filter_list = [f for f in filters.split(",") if f.strip()]
    params = guides.cache_params(trip_id, stop, filter_list, user.diet, user.taste)
    cached = await guides.cached(params)
    if cached is None:
        return to_camel({"available": False, "guide": None})
    return to_camel({"available": True, "guide": cached.model_dump(mode="json")})


# --------------------------------------------------------------------------
# versions / share
# --------------------------------------------------------------------------


@router.get("/trips/{trip_id}/knowledge")
async def trip_knowledge(request: Request, trip_id: str, day_index: int | None = None, limit: int = 20):
    """trip 级知识库（progressive-plan 03）：调试 / 前端「调研素材」入口。"""
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    kb = request.app.state.knowledge
    stats = await kb.stats(trip_id)
    hits = await kb.query(trip_id, day_index=day_index, limit=max(1, min(limit, 50)))
    return to_camel(
        {
            "stats": stats.model_dump(mode="json"),
            "chunks": [chunk.model_dump(mode="json") for chunk in hits],
        }
    )


@router.get("/trips/{trip_id}/versions")
async def list_versions(request: Request, trip_id: str):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    turns = await db.list_turns(trip_id)
    snapshots = {
        int(t["plan_snapshot"].get("version", -1))
        for t in turns
        if t.get("plan_snapshot")
    }
    items: list[dict[str, Any]] = []
    for rev in reversed(trip.revision_log):
        item = VersionItem(
            version=rev.version,
            title=trip.title,
            summary=rev.summary,
            user_request=rev.user_request,
            op_count=rev.op_count,
            created_at=rev.created_at,
            changed_stop_ids=rev.changed_stop_ids,
            changed_activity_ids=rev.changed_activity_ids,
        ).model_dump(mode="json")
        item["available"] = rev.version == trip.version or rev.version in snapshots
        items.append(item)
    return to_camel({"versions": items, "currentVersion": trip.version})


@router.get("/trips/{trip_id}/versions/{version}")
async def get_version(request: Request, trip_id: str, version: int):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    if version == trip.version:
        derived = validate_and_derive(trip, _today(request.app.state.settings))
        return to_camel(
            VersionDetail(
                version=trip.version,
                title=trip.title,
                summary=(trip.revision_log[-1].summary if trip.revision_log else None),
                op_count=0,
                trip=trip,
                derived=derived,
            ).model_dump(mode="json")
        )
    snapshot = await db.find_snapshot(trip_id, version)
    if snapshot is None:
        raise HTTPException(404, f"v{version} 没有可恢复的快照")
    snap_trip = Trip.model_validate(snapshot)
    derived = validate_and_derive(snap_trip, _today(request.app.state.settings))
    rev = next((r for r in trip.revision_log if r.version == version), None)
    return to_camel(
        VersionDetail(
            version=version,
            title=snap_trip.title,
            summary=rev.summary if rev else None,
            user_request=rev.user_request if rev else None,
            op_count=rev.op_count if rev else 0,
            created_at=rev.created_at if rev else None,
            changed_stop_ids=rev.changed_stop_ids if rev else [],
            changed_activity_ids=rev.changed_activity_ids if rev else [],
            trip=snap_trip,
            derived=derived,
        ).model_dump(mode="json")
    )


@router.post("/trips/{trip_id}/restore")
async def restore_version(request: Request, trip_id: str, body: RestoreRequest):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    snapshot = await db.find_snapshot(trip_id, body.version)
    if snapshot is None:
        raise HTTPException(404, f"v{body.version} 没有可恢复的快照")
    result = await _plans(request).restore(trip, snapshot, body.version)
    if not result.ok or result.trip is None:
        raise HTTPException(400, result.outcome.summary)
    return await _detail(request, result.trip)


async def _pending_patch_event(request: Request, trip_id: str, pending_id: str) -> SseEvent:
    """F6-v2：从事件流里找挂起的破坏性变更（事件本身就是持久化载体）。"""
    db = _db(request)
    events = await db.get_events_after(trip_id, 0)
    for event in events:
        if event.type == EventType.PENDING_PATCH and (event.payload or {}).get(
            "pending_id"
        ) == pending_id:
            return event
    raise HTTPException(404, "pending patch not found")


@router.post("/trips/{trip_id}/pending-patches/{pending_id}/confirm")
async def confirm_pending_patch(request: Request, trip_id: str, pending_id: str):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    pending = await _pending_patch_event(request, trip_id, pending_id)
    events = await db.get_events_after(trip_id, 0)
    if any(
        event.type == EventType.PLAN_PATCH
        and (event.payload or {}).get("pending_id") == pending_id
        for event in events
    ):
        raise HTTPException(409, "该变更已经执行过了")
    if any(
        event.type == EventType.PENDING_PATCH_CANCELLED
        and (event.payload or {}).get("pending_id") == pending_id
        for event in events
    ):
        raise HTTPException(409, "该变更已经取消")
    base_version = pending.payload.get("base_version")
    if isinstance(base_version, int) and trip.version != base_version:
        raise HTTPException(409, "行程在确认前已经变化，请重新发起这次修改")

    ops = pending.payload.get("ops") or []
    reason = pending.payload.get("reason")
    result = await _plans(request).update(
        trip,
        ops,
        summary=pending.payload.get("summary"),
        user_request="用户在确认卡上确认了这次破坏性变更",
        policy="agent",
        turn_id=pending.turn_id,
    )
    if not result.ok or result.trip is None:
        raise HTTPException(400, result.outcome.summary)
    await publish_patch(
        db,
        _plans(request),
        result,
        ops,
        f"用户确认：{reason}" if reason else "用户确认",
        pending_id=pending_id,
    )
    return await _detail(request, result.trip)


@router.post("/trips/{trip_id}/pending-patches/{pending_id}/cancel")
async def cancel_pending_patch(request: Request, trip_id: str, pending_id: str):
    db = _db(request)
    pending = await _pending_patch_event(request, trip_id, pending_id)
    events = await db.get_events_after(trip_id, 0)
    if any(
        event.type in {EventType.PLAN_PATCH, EventType.PENDING_PATCH_CANCELLED}
        and (event.payload or {}).get("pending_id") == pending_id
        for event in events
    ):
        raise HTTPException(409, "该变更已经处理过了")
    event = SseEvent(
        seq=await db.reserve_seq(trip_id),
        type=EventType.PENDING_PATCH_CANCELLED,
        payload={"pending_id": pending_id},
        trip_id=trip_id,
        turn_id=pending.turn_id,
    )
    if pending.turn_id:
        await db.append_event(pending.turn_id, event)
    return to_camel({"ok": True, "event": event.model_dump(mode="json")})


@router.get("/share/{trip_id}")
async def share(trip_id: str, request: Request):
    db = _db(request)
    trip = await db.get_trip(trip_id)
    if trip is None:
        raise HTTPException(404, "trip not found")
    return await _detail(request, trip, readonly=True)
