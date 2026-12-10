"""F6-v2：破坏性变更先确认（docs/optimization/03-feature.md F6 第 4 条）。"""

from __future__ import annotations

import asyncio

import pytest

from app.config import Settings
from app.schemas.events import EventType, SseEvent
from app.seed.loader import load_template_trip
from app.services.pending_patch import destructive_reason, touched_day_indexes


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'pending.db'}",
        demo_mode=True,
        seed_demo=True,
        mock_latency_ms=0,
        runtime_settings_path=str(tmp_path / "runtime_settings.json"),
    )


def test_destructive_reason_thresholds():
    trip = load_template_trip()
    day3 = trip.days[2]
    stop_ids = [stop.stop_id for stop in day3.stops]

    assert destructive_reason(trip, [{"op": "remove_stop", "stop_id": stop_ids[0]}]) is None
    assert (
        destructive_reason(
            trip,
            [{"op": "remove_stop", "stop_id": stop_id} for stop_id in stop_ids[:2]],
        )
        == "删除 2 个地点"
    )
    assert (
        destructive_reason(
            trip,
            [
                {"op": "remove_activity", "activity_id": f"a{index}"}
                for index in range(3)
            ],
        )
        == "删除 3 个安排"
    )
    assert (
        destructive_reason(
            trip,
            [{"op": "set_day_status", "day_index": day3.day_index, "status": "skeleton"}],
        )
        == f"整天重置 Day {day3.day_index}"
    )
    assert destructive_reason(
        trip,
        [
            {
                "op": "set_constraints",
                "patch": {"date_range": {"start": "2026-10-01", "end": "2026-10-08"}},
            }
        ],
    ) == "改动出行日期"
    assert touched_day_indexes(
        [{"op": "update_stop", "day_index": 2}, {"op": "set_day_status", "day_index": 2}]
    ) == [2]


def test_confirm_and_cancel_pending_patch(settings):
    """确认后才落盘；取消只记一条 resolved 事件，不动 trip。"""
    from fastapi.testclient import TestClient

    import app.main as main_module
    from app.config import get_settings

    trip_id = "xj-2026-wuyi"
    ops = [
        {"op": "remove_stop", "stop_id": "d3s2"},
        {"op": "remove_stop", "stop_id": "d3s3"},
    ]

    get_settings.cache_clear()
    main_module.get_settings = lambda: settings
    with TestClient(main_module.app) as client:
        app_db = client.app.state.db

        async def stage(pending_id: str, base_version: int) -> None:
            turn_id = await app_db.create_turn(trip_id, "test")
            await app_db.append_event(
                turn_id,
                SseEvent(
                    seq=await app_db.reserve_seq(trip_id),
                    type=EventType.PENDING_PATCH,
                    payload={
                        "pending_id": pending_id,
                        "ops": ops,
                        "summary": "删掉 Day3 的两个点",
                        "reason": "删除 2 个地点",
                        "base_version": base_version,
                        "day_indexes": [3],
                    },
                    trip_id=trip_id,
                    turn_id=turn_id,
                ),
            )

        # 服务启动时会做一次 places backfill，version 会 +1；以启动后的版本为准
        base_version = asyncio.run(app_db.get_trip(trip_id)).version
        for pending_id in ("pp_confirm", "pp_cancel", "pp_stale"):
            asyncio.run(stage(pending_id, base_version))

        detail = client.post(
            f"/api/trips/{trip_id}/pending-patches/pp_confirm/confirm"
        ).json()
        assert detail["trip"]["version"] == base_version + 1
        patch = [
            event
            for event in detail["events"]
            if event["type"] == "plan_patch"
            and event["payload"].get("pendingId") == "pp_confirm"
        ]
        assert len(patch) == 1
        assert all(
            stop["stopId"] not in {"d3s2", "d3s3"}
            for day in detail["trip"]["days"]
            for stop in day["stops"]
        )

        # 重复确认是显式错误，而不是再写一次
        again = client.post(
            f"/api/trips/{trip_id}/pending-patches/pp_confirm/confirm"
        )
        assert again.status_code == 409

        cancelled = client.post(
            f"/api/trips/{trip_id}/pending-patches/pp_cancel/cancel"
        )
        assert cancelled.status_code == 200
        assert cancelled.json()["event"]["type"] == "pending_patch_cancelled"

        # 版本已变：旧确认卡的 base_version 过期，必须重新发起
        stale = client.post(
            f"/api/trips/{trip_id}/pending-patches/pp_stale/confirm"
        )
        assert stale.status_code == 409
    get_settings.cache_clear()


def test_loop_stages_destructive_write(settings, monkeypatch):
    """真实的 agent 循环：破坏性 update_itinerary 只发 pending_patch，不落盘。"""
    import asyncio

    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.db import Database, set_db
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.tools import ToolCall
    from app.seed.loader import load_template_trip, seed_database
    from app.tools.registry import ToolRegistry

    async def run() -> tuple[list, object]:
        db = Database(settings)
        await db.connect()
        set_db(db)
        await seed_database(db, settings)

        class FakeProvider:
            id = "fake"
            display_name = "Fake"

            async def chat(self, messages, tools, model):
                if not any(message.get("role") == "tool" for message in messages):
                    return ProviderResponse(
                        content="可以，先把 Day 3 这两个点去掉。",
                        tool_calls=[
                            ToolCall(
                                id="call_remove",
                                name="update_itinerary",
                                arguments={
                                    "ops": [
                                        {"op": "remove_stop", "stop_id": "d3s2"},
                                        {"op": "remove_stop", "stop_id": "d3s3"},
                                    ],
                                    "summary": "删掉 Day3 的五彩滩与三湾",
                                },
                            )
                        ],
                        finish_reason="tool_calls",
                    )
                return ProviderResponse(
                    content="这次改动会删除 2 个地点，我已挂起等你确认。",
                    finish_reason="stop",
                )

        monkeypatch.setattr(loop_module, "build_provider", lambda *_: FakeProvider())
        registry = ToolRegistry(settings, db)
        agent = AgentLoop(settings, db, registry)
        trip = load_template_trip()
        await db.upsert_trip(trip, 0)
        events = [
            event
            async for event in agent.stream(
                trip,
                ChatRequest(
                    content="Day 3 删掉五彩滩和三湾这两个点",
                    model={"provider": "deepseek", "model": "deepseek-flash"},
                ),
            )
        ]
        refreshed = await db.get_trip(trip.trip_id)
        await db.close()
        return events, refreshed

    events, refreshed = asyncio.run(run())
    types = [event.type.value for event in events]
    assert "pending_patch" in types
    assert "plan_patch" not in types
    pending = next(event for event in events if event.type.value == "pending_patch")
    assert pending.payload["pending_id"].startswith("pp_")
    assert pending.payload["base_version"] == refreshed.version
    # 没有落盘：两天前的 stop 还在
    assert any(stop.stop_id == "d3s2" for stop in refreshed.days[2].stops)
