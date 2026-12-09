"""Demo data loader.

Seeds the acceptance itinerary (新疆环线 · 五一自驾, v7) plus its two turns of
events.  This makes the workbench open in the same complete state as the UI
prototype, and lets SSE replay be tested without running the agent.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from app.config import Settings
from app.db import Database
from app.schemas.events import EventType, SseEvent
from app.schemas.plan import AskUser, Revision, Trip

DATA_PATH = Path(__file__).with_name("demo_data.json")
#: 渐进式流程的中间态快照（05 §2.3）：Day1 已确认 / Day2 待确认 / Day3 待细化，
#: 让列表页与工作台打开就能看到三种状态，不用先跑一遍 Mock。
PROGRESSIVE_PATH = Path(__file__).with_name("progressive_data.json")
PROGRESSIVE_TRIP_ID = "xj-progressive-demo"
#: S1.5 景点确认阶段的演示态：还没有 days，候选池 + 已选 4 个 + 一张多选卡。
SPOT_STAGE_TRIP_ID = "xj-spots-demo"
EXTRA_PATH = Path(__file__).with_name("extra_data.json")
AMAP_COORDS_PATH = Path(__file__).with_name("amap_coords.json")
DEMO_TRIP_ID = "xj-2026-wuyi"


def _amap_coords() -> dict[str, dict[str, dict]]:
    """高德 POI 校正表（离线生成，来源 = 高德 place/text）。

    demo 数据是早期手写的 GCJ-02 近似值，和真实 POI 偏差可达十几公里
    （例如禾木村旧值在喀纳斯湖以北）。这层校正把 demo 行程的坐标/POI id
    统一到高德真实结果上，避免地图上"定位不准"。
    """
    if not AMAP_COORDS_PATH.exists():
        return {}
    return json.loads(AMAP_COORDS_PATH.read_text(encoding="utf-8"))


def apply_amap_coords(trip: Trip) -> list[str]:
    """把 stop 的坐标 / amap_poi_id / 地址替换成高德真实 POI。

    返回被修改的 stop_id 列表（空 = 无需迁移）。
    """
    overrides = _amap_coords().get(trip.trip_id)
    if not overrides:
        return []
    changed: list[str] = []
    for _day, stop in trip.iter_stops():
        item = overrides.get(stop.stop_id)
        if not item:
            # 没被高德校正的 seed 点：假的 amap_poi_id 会误导浮卡去查一个不存在的 POI，
            # 清掉它，让 PlaceDetail 明确显示「坐标未在高德确认」。
            if stop.poi.source_ref and stop.poi.source_ref.startswith("poi:seed:") and stop.poi.amap_poi_id:
                stop.poi.amap_poi_id = None
                changed.append(stop.stop_id)
            continue
        poi = stop.poi
        same = (
            poi.amap_poi_id == item["amap_poi_id"]
            and poi.lng == item["lng"]
            and poi.lat == item["lat"]
            and (not item.get("address") or poi.address == item.get("address"))
        )
        if same:
            continue
        poi.amap_poi_id = item["amap_poi_id"]
        poi.lng = item["lng"]
        poi.lat = item["lat"]
        if item.get("address"):
            poi.address = item["address"]
        if item.get("city"):
            poi.city = item["city"]
        poi.source_ref = f"poi:amap:{item['amap_poi_id']}"
        changed.append(stop.stop_id)
    return changed


async def _migrate_amap_coords(db: Database) -> bool:
    """启动时把已有 demo 行程的近似坐标迁到高德真实坐标（只改一次）。"""
    overrides = _amap_coords()
    if not overrides:
        return False
    migrated = False
    for trip_id in overrides:
        trip = await db.get_trip(trip_id)
        if trip is None:
            continue
        changed = apply_amap_coords(trip)
        if not changed:
            continue
        trip.version += 1
        trip.updated_at = datetime.now(timezone.utc).isoformat()
        trip.revision_log = list(trip.revision_log) + [
            Revision(
                version=trip.version,
                summary="坐标校正：统一使用高德 POI（不再使用早期近似坐标）",
                op_count=0,
                changed_stop_ids=changed,
                created_at=datetime.now(timezone.utc).isoformat(),
            )
        ]
        await db.upsert_trip(trip)
        # 坐标变了，旧的道路几何/距离失效：清空，让前端按新坐标重新走高德规划
        try:
            await db.replace_route_legs(trip.trip_id, [])
        except Exception:  # noqa: BLE001
            pass
        migrated = True
    return migrated


def _load() -> dict:
    return json.loads(DATA_PATH.read_text(encoding="utf-8"))


def load_progressive_seed() -> dict | None:
    if not PROGRESSIVE_PATH.exists():
        return None
    return json.loads(PROGRESSIVE_PATH.read_text(encoding="utf-8"))


def _load_extra() -> list[Trip]:
    if not EXTRA_PATH.exists():
        return []
    raw = json.loads(EXTRA_PATH.read_text(encoding="utf-8"))
    trips = [Trip.model_validate(item) for item in raw]
    for trip in trips:
        apply_amap_coords(trip)
    return trips


def load_template_trip() -> Trip:
    """The acceptance itinerary used by the mock planner as its draft."""
    trip = Trip.model_validate(_load()["trip"])
    apply_amap_coords(trip)
    return trip


def demo_events(trip_id: str | None = None) -> list[SseEvent]:
    data = _load()
    events: list[SseEvent] = []
    for raw in data["events"]:
        if trip_id:
            raw = {**raw, "trip_id": trip_id}
        events.append(SseEvent.model_validate(raw))
    return events


async def _seed_progressive(db: Database) -> bool:
    data = load_progressive_seed()
    if not data:
        return False
    trip = Trip.model_validate(data["trip"])
    # 坐标校正只作用于老 demo（amap_coords.json 按 trip_id 索引）
    apply_amap_coords(trip)
    await db.upsert_trip(trip, last_seq=int(data.get("last_seq") or 0))
    grouped: dict[str, list[SseEvent]] = {}
    for raw in data.get("events", []):
        event = SseEvent.model_validate(raw)
        grouped.setdefault(event.turn_id or "seed", []).append(event)
    for turn_id, events in grouped.items():
        events.sort(key=lambda e: e.seq)
        messages = [
            {"role": e.payload.get("role"), "content": e.payload.get("text", "")}
            for e in events
            if e.type.value == "message"
        ]
        await db.create_turn(
            trip.trip_id, model="Mock · Trace Planner", messages=messages, turn_id=turn_id
        )
        for event in events:
            await db.append_event(turn_id, event)
        await db.finish_turn(turn_id, messages=messages, status="done")
    return True


async def _seed_spot_stage(db: Database) -> bool:
    """S1.5 景点确认的演示态（2026-11-04）。

    还没有任何 days，只有结构化候选池 + 预选 4 个 + 一张服务端多选卡。
    打开 `/t/xj-spots-demo` 就能直接看到新阶段，不用先跑一遍开场/调研。
    """
    now = datetime.now(timezone.utc).isoformat()
    raw_candidates = [
        ("天山天池", "北疆 · 乌鲁木齐", "昌吉", 88.1247, 43.8842, "B0FFH2N3C1",
         "乌市周边最稳的一站，半天可回", 4.0, ["经典", "湖泊"]),
        ("新疆国际大巴扎", "北疆 · 乌鲁木齐", "乌鲁木齐", 87.6165, 43.7915, "B0FFG1K9A0",
         "老城烟火气，傍晚逛最舒服", 2.5, ["城市", "人文"]),
        ("可可托海景区", "北疆 · 可可托海", "富蕴", 89.7204, 47.1912, "B0FFHR22K1",
         "额尔齐斯大峡谷与神钟山，徒步约 3h", 4.5, ["峡谷", "徒步"]),
        ("阿勒泰市克兰河", "北疆 · 阿勒泰", "阿勒泰", 88.1396, 47.8452, "B0FFHA11K1",
         "傍晚散步点，顺路不绕行", 1.5, ["城市", "散步"]),
        ("布尔津五彩滩", "北疆 · 布尔津", "布尔津", 86.8744, 47.8045, "B0FFHB22K1",
         "上午顺光；去禾木路上的顺带点", 2.0, ["雅丹", "摄影"]),
        ("喀纳斯湖", "北疆 · 布尔津", "布尔津", 87.0206, 48.7231, "B0FFH3V5Q2",
         "北疆招牌，景区内换乘多，至少留半天", 6.0, ["湖泊", "必去"]),
        ("禾木村", "北疆 · 布尔津", "布尔津", 87.4167, 48.8306, "B0FFHP88W3",
         "日出/日落机位；村里住一晚更值", 5.0, ["村落", "日出"]),
        ("乌尔禾世界魔鬼城", "北疆 · 克拉玛依", "克拉玛依", 85.6872, 46.0984, "B0FFHC33K1",
         "雅丹地貌，从乌市北上会多绕一段", 3.0, ["雅丹", "绕路"]),
    ]
    candidates = [
        {
            "candidate_id": f"sc_demo_{index}",
            "name": name,
            "region": region,
            "city": city,
            "lng": lng,
            "lat": lat,
            "amap_poi_id": amap_id,
            "why": why,
            "suggested_hours": hours,
            "tags": tags,
            "source_refs": [f"poi:seed:spots:{index}"],
            "origin": "research",
            "needs_verification": False,
        }
        for index, (name, region, city, lng, lat, amap_id, why, hours, tags) in enumerate(
            raw_candidates, start=1
        )
    ]
    selected = ["sc_demo_1", "sc_demo_3", "sc_demo_5", "sc_demo_7"]
    trip = Trip.model_validate(
        {
            "trip_id": SPOT_STAGE_TRIP_ID,
            "title": "北疆 3 日小环线 · 景点确认（Demo）",
            "version": 1,
            "created_at": now,
            "updated_at": now,
            "plan_flow": "progressive",
            "constraints": {
                "origin": "上海",
                "destination": "新疆",
                "date_range": {"start": "2026-05-01", "end": "2026-05-03"},
                "travelers": 2,
                "budget": {"total": 12000, "level": "mid"},
                "transport_mode": "self_drive",
                "pace": "relaxed",
                "assumptions": ["按 2 人、中等预算估算", "5.1–5.3 三天，乌市取还车"],
            },
            "spot_candidates": candidates,
            "spot_selection": {"selected_ids": selected, "updated_at": now},
            "spots_confirmed": False,
            "days": [],
        }
    )
    ask = AskUser(
        ask_id="ask_spots_seed",
        intro="基于调研结果，先圈定想去的景点；可多选，也可以只选 1 个。",
        purpose="spots",
        questions=[
            {
                "question": f"想去哪些景点？（{len(candidates)} 个候选）",
                "multi": True,
                "options": [
                    {
                        "id": item["candidate_id"],
                        "label": (
                            f"{item['name']} · {item['region']} / 约 {item['suggested_hours']}h"
                        ),
                        "note_hint": item["why"],
                    }
                    for item in candidates
                ],
                "note_hint": (
                    "补充候选里没有的景点，或写下特殊要求"
                    "（如不想爬山、带老人、只看日出）"
                ),
            }
        ],
        allow_note=True,
        allow_skip=True,
    )
    await db.upsert_trip(trip, last_seq=1)
    turn_id = "seed-spots-stage"
    await db.create_turn(
        trip.trip_id,
        model="Mock · Trace Planner",
        messages=[],
        turn_id=turn_id,
    )
    await db.append_event(
        turn_id,
        SseEvent(
            seq=1,
            type=EventType.ASK_USER,
            payload=ask.model_dump(mode="json"),
            trip_id=trip.trip_id,
            turn_id=turn_id,
        ),
    )
    await db.finish_turn(
        turn_id,
        messages=[],
        plan_snapshot=trip.model_dump(mode="json"),
        status="done",
    )
    return True


async def seed_database(db: Database, settings: Settings) -> bool:
    # 坐标校正对已存在的 demo 行程也要生效（用户可能已经跑过旧版本）
    migrated = await _migrate_amap_coords(db)
    if not settings.seed_demo:
        return migrated
    seeded = False
    existing = await db.get_trip(DEMO_TRIP_ID)
    if existing is None:
        data = _load()
        trip = Trip.model_validate(data["trip"])
        last_seq = int(data.get("last_seq") or 0)
        await db.upsert_trip(trip, last_seq=last_seq)

        grouped: dict[str, list[SseEvent]] = {}
        for raw in data.get("events", []):
            event = SseEvent.model_validate(raw)
            grouped.setdefault(event.turn_id or "seed", []).append(event)

        for turn_id, events in grouped.items():
            events.sort(key=lambda e: e.seq)
            turn_messages = [
                {
                    "role": e.payload.get("role"),
                    "content": e.payload.get("text", ""),
                }
                for e in events
                if e.type.value == "message"
            ]
            await db.create_turn(
                trip.trip_id,
                model="Mock · Trace Planner",
                messages=turn_messages,
                turn_id=turn_id,
            )
            for event in events:
                await db.append_event(turn_id, event)
            await db.finish_turn(
                turn_id,
                messages=turn_messages,
                plan_snapshot=trip.model_dump(mode="json"),
                status="done",
            )
        seeded = True

    if await db.get_trip(PROGRESSIVE_TRIP_ID) is None and await _seed_progressive(db):
        seeded = True

    # S1.5 景点确认演示态（2026-11-04）
    if await db.get_trip(SPOT_STAGE_TRIP_ID) is None and await _seed_spot_stage(db):
        seeded = True

    # archived example trips for the list page
    for extra in _load_extra():
        if await db.get_trip(extra.trip_id) is None:
            await db.upsert_trip(extra, last_seq=0)
            seeded = True
    return seeded or migrated
