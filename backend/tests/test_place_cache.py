"""地点身份缓存：别名/城市归一、search_poi/plan_route 复用、single-flight、回填。"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
import pytest_asyncio

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402
from app.db import Database  # noqa: E402
from app.schemas.tools import PoiResult, RouteResult  # noqa: E402
from app.services.place_cache import PlaceCacheService, name_variants  # noqa: E402


def _poi(
    name: str,
    poi_id: str,
    lng: float,
    lat: float,
    city: str,
    ref: str,
) -> PoiResult:
    return PoiResult(
        name=name,
        amap_poi_id=poi_id,
        lng=lng,
        lat=lat,
        city=city,
        address=None,
        category="风景名胜",
        source_ref=ref,
    )


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'places.db'}",
        demo_mode=False,
        seed_demo=False,
        amap_web_key="test-key",
        amap_base_url="https://example.invalid/amap",
        mock_latency_ms=0,
        runtime_settings_path=str(tmp_path / "runtime.json"),
    )


@pytest_asyncio.fixture
async def db(settings):
    database = Database(settings)
    await database.connect()
    yield database
    await database.close()


@pytest.mark.asyncio
async def test_place_alias_and_city(settings, db):
    places = PlaceCacheService(db, settings)
    await places.upsert_pois(
        [
            _poi("赛里木湖国家级风景名胜区", "B1", 81.38, 44.61, "博尔塔拉", "poi:test:1"),
            _poi("赛里木湖大酒店", "B2", 81.39, 44.62, "博尔塔拉", "poi:test:2"),
            _poi("喀拉峻大草原", "B3", 82.08, 43.06, "特克斯", "poi:test:3"),
        ],
        query="赛里木湖",
    )
    assert "赛里木湖" in name_variants("赛里木湖国家级风景名胜区")
    found = await places.resolve("赛里木湖", "博乐")
    assert found is not None and found.amap_poi_id == "B1"
    found = await places.resolve("赛里木湖景区", "博乐")
    assert found is not None and found.amap_poi_id == "B1"
    found = await places.resolve("喀拉峻", "特克斯")
    assert found is not None and found.amap_poi_id == "B3"
    assert found.as_poi() is not None

    # 同名异地：有歧义就再查，不能瞎认
    await places.upsert_coord("古城", 100.0, 30.0, city="甲县")
    await places.upsert_coord("古城", 110.0, 35.0, city="乙县")
    assert await places.resolve("古城") is None
    got = await places.resolve("古城", "甲县")
    assert got is not None and got.city == "甲县"


@pytest.mark.asyncio
async def test_backfill_from_cache_and_trip(settings, db):
    places = PlaceCacheService(db, settings)
    outcome = {
        "ok": True,
        "tool": "search_poi",
        "data": {
            "source": "amap",
            "results": [
                _poi(
                    "赛里木湖国家级风景名胜区",
                    "B1",
                    81.38,
                    44.61,
                    "博尔塔拉",
                    "poi:test:1",
                ).model_dump(mode="json")
            ],
        },
        "summary": "搜索「赛里木湖」· 1 条结果",
        "source_refs": ["poi:test:1"],
    }
    await db.cache_set("search_poi", {"keyword": "赛里木湖"}, outcome, 3600)
    from app.schemas.plan import Trip

    trip = Trip.model_validate(
        {
            "trip_id": "place-backfill",
            "title": "回填",
            "version": 1,
            "spot_candidates": [
                {
                    "candidate_id": "sc_1",
                    "name": "喀拉峻",
                    "lng": 82.08,
                    "lat": 43.06,
                    "source_refs": ["poi:test:3"],
                }
            ],
        }
    )
    await db.upsert_trip(trip, 0)
    stats = await places.backfill()
    assert stats["cache"] >= 1
    assert stats["trips"] >= 1
    assert (await places.resolve("赛里木湖", "博乐")).amap_poi_id == "B1"
    assert (await places.resolve("喀拉峻", "特克斯")).lng == 82.08


@pytest.mark.asyncio
async def test_search_poi_reuses_alias_and_single_flight(settings, db):
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    calls = {"n": 0}

    async def fake_search(keyword, city, category, limit=8):
        calls["n"] += 1
        return (
            [
                _poi(
                    "赛里木湖国家级风景名胜区",
                    "B1",
                    81.38,
                    44.61,
                    "博尔塔拉",
                    "poi:test:1",
                )
            ],
            12,
        )

    registry.amap.search_poi_with_total = fake_search  # type: ignore[assignment]
    first = await registry.execute(
        "search_poi",
        {"keyword": "赛里木湖国家级风景名胜区", "city": "博尔塔拉", "category": "景点"},
        "real",
    )
    assert first.ok and not first.cached
    second = await registry.execute(
        "search_poi",
        {"keyword": "赛里木湖", "city": "博乐", "category": "景点"},
        "real",
    )
    assert second.ok and second.cached is True
    assert second.data["source"] == "places"
    assert calls["n"] == 1

    refreshed = await registry.execute(
        "search_poi",
        {"keyword": "赛里木湖", "city": "博乐", "category": "景点", "refresh": True},
        "real",
    )
    assert refreshed.ok and refreshed.cached is False
    assert calls["n"] == 2

    # 并发同一 query 只打一次高德
    gate = asyncio.Event()

    async def slow_search(keyword, city, category, limit=8):
        calls["n"] += 1
        await gate.wait()
        return (
            [_poi("库尔德宁景区", "B3", 82.77, 43.25, "巩留", "poi:test:3")],
            1,
        )

    registry.amap.search_poi_with_total = slow_search  # type: ignore[assignment]
    tasks = [
        asyncio.create_task(
            registry.execute(
                "search_poi",
                {"keyword": "库尔德宁", "city": "巩留", "category": "景点"},
                "real",
            )
        )
        for _ in range(2)
    ]
    await asyncio.sleep(0.05)
    gate.set()
    results = await asyncio.gather(*tasks)
    assert all(item.ok for item in results)
    assert calls["n"] == 3  # 赛里木湖 + refresh + 一次库尔德宁
    assert sum(1 for item in results if item.cached) == 1


@pytest.mark.asyncio
async def test_plan_route_reuses_names_after_coords(settings, db):
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    calls = {"n": 0}

    async def fake_route(from_poi, to_poi, mode, from_coord=None, to_coord=None):
        calls["n"] += 1
        a = from_coord or (89.7204, 47.1912)
        b = to_coord or (88.1247, 43.8842)
        return RouteResult(
            from_poi=from_poi,
            to_poi=to_poi,
            mode=mode,
            distance_km=120.0,
            minutes=100,
            source_ref="route:test:1",
            from_lng=a[0],
            from_lat=a[1],
            to_lng=b[0],
            to_lat=b[1],
        )

    registry.amap.plan_route = fake_route  # type: ignore[assignment]
    first = await registry.execute(
        "plan_route",
        {
            "from": "天山天池",
            "from_lng": 89.7204,
            "from_lat": 47.1912,
            "to": "可可托海景区",
            "to_lng": 88.1247,
            "to_lat": 43.8842,
            "mode": "drive",
        },
        "real",
    )
    assert first.ok and not first.cached
    second = await registry.execute(
        "plan_route",
        {"from": "天山天池", "to": "可可托海景区", "mode": "drive"},
        "real",
    )
    assert second.ok and second.cached is True
    assert calls["n"] == 1


@pytest.mark.asyncio
async def test_propose_spots_autofills_coords(settings, db):
    from app.schemas.plan import Trip
    from app.services.plan_service import PlanService

    places = PlaceCacheService(db, settings)
    await places.upsert_pois(
        [
            _poi(
                "赛里木湖国家级风景名胜区",
                "B1",
                81.38,
                44.61,
                "博尔塔拉",
                "poi:test:1",
            )
        ]
    )
    plans = PlanService(settings, db)
    trip = Trip.model_validate(
        {
            "trip_id": "place-propose",
            "title": "自动补坐标",
            "version": 1,
            "plan_flow": "progressive",
        }
    )
    result = await plans.propose_spots(
        trip,
        [
            {
                "name": "赛里木湖",
                "region": "博州",
                "why": "湖景",
                "suggested_hours": 4,
            }
        ],
        known_refs=None,
    )
    assert result.ok, result.outcome.summary
    candidate = result.trip.spot_candidates[0]
    assert candidate.amap_poi_id == "B1"
    assert candidate.lng == 81.38 and candidate.lat == 44.61
    assert candidate.source_refs == ["poi:test:1"]
    assert candidate.needs_verification is False


@pytest.mark.asyncio
async def test_full_name_and_full_alias_win_over_stripped_alias(settings, db):
    """完整名/完整别名优先；州名 city 要能匹配县查询（那拉提 / 新源）。"""
    places = PlaceCacheService(db, settings)
    await places.upsert_pois(
        [
            _poi(
                "那拉提风景区（空中草原 / 河谷草原）",
                "B10",
                84.02,
                43.24,
                "伊犁哈萨克自治州",
                "poi:test:10",
            ),
            _poi(
                "那拉提国家森林公园",
                "B11",
                84.10,
                43.30,
                "伊犁哈萨克自治州",
                "poi:test:11",
            ),
            _poi("琼库什台村落", "B12", 82.20, 42.92, "特克斯", "poi:test:12"),
        ]
    )
    p = await places.resolve("那拉提风景区", "新源")
    assert p is not None and p.amap_poi_id == "B10"
    p = await places.resolve("琼库什台村", "特克斯")
    assert p is not None and p.amap_poi_id == "B12"
    # 裸名「那拉提」有多个泛化别名，歧义时不猜
    assert await places.resolve("那拉提", "新源") is None
