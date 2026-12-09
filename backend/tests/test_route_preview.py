"""对话内路线预览（preview_routes）的纯函数测试。

不依赖 DB / 外呼：route_fn 由测试注入，锁住点解析、路径几何、失败退化与总里程。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.schemas.plan import Trip  # noqa: E402
from app.services.route_preview import (  # noqa: E402
    RoutePreviewError,
    build_route_preview,
)


def _trip() -> Trip:
    return Trip.model_validate(
        {
            "trip_id": "preview-test",
            "title": "路线预览测试",
            "version": 1,
            "plan_flow": "progressive",
            "spot_candidates": [
                {
                    "candidate_id": "sc_1",
                    "name": "天山天池",
                    "lng": 88.1247,
                    "lat": 43.8842,
                    "source_refs": ["poi:seed:a"],
                    "origin": "research",
                },
                {
                    "candidate_id": "sc_2",
                    "name": "可可托海景区",
                    "lng": 89.7204,
                    "lat": 47.1912,
                    "source_refs": ["poi:seed:b"],
                    "origin": "research",
                },
            ],
            "spot_selection": {"selected_ids": ["sc_1", "sc_2"]},
        }
    )


@pytest.mark.asyncio
async def test_build_route_preview_with_real_polyline_and_totals():
    trip = _trip()

    async def route_fn(left, right, mode):
        return {
            "minutes": 90,
            "distance_km": 80.5,
            "polyline": [
                [left.lng, left.lat],
                [(left.lng + right.lng) / 2, (left.lat + right.lat) / 2],
                [right.lng, right.lat],
            ],
            "source_ref": "route:test:1",
        }

    preview = await build_route_preview(
        trip,
        {
            "title": "两条走法",
            "intro": "同样的点，顺序不同",
            "options": [
                {"label": "A · 正向", "stops": [{"name": "天山天池"}, {"name": "可可托海景区"}]},
                {"label": "B · 反向", "stops": [{"candidate_id": "sc_2"}, {"stop_id": "sc_1"}], "recommended": True},
            ],
        },
        route_fn,
        known_refs={"poi:seed:a", "poi:seed:b"},
    )
    assert preview.title == "两条走法"
    assert [option.label for option in preview.options] == ["A · 正向", "B · 反向"]
    assert preview.options[1].recommended is True
    first = preview.options[0]
    assert first.legs[0].minutes == 90
    assert first.legs[0].distance_km == 80.5
    assert first.total_minutes == 90
    assert first.total_distance_km == 80.5
    assert first.legs[0].polyline and len(first.legs[0].polyline) == 3
    # 反向方案按 candidate_id / stop_id 也能解析出同名坐标
    assert preview.options[1].stops[0].name == "可可托海景区"
    assert preview.options[1].stops[1].name == "天山天池"


@pytest.mark.asyncio
async def test_build_route_preview_failed_leg_falls_back_to_straight_line():
    trip = _trip()

    async def route_fn(left, right, mode):
        return None

    preview = await build_route_preview(
        trip,
        {
            "options": [
                {"label": "A", "stops": [{"name": "天山天池"}, {"name": "可可托海景区"}]}
            ]
        },
        route_fn,
        known_refs={"poi:seed:a", "poi:seed:b"},
    )
    option = preview.options[0]
    assert option.total_minutes is None
    assert option.total_distance_km is None
    leg = option.legs[0]
    assert leg.minutes is None
    assert leg.polyline == [
        [88.1247, 43.8842],
        [89.7204, 47.1912],
    ]
    assert leg.note and "直线示意" in leg.note
    assert option.warnings and "没取到真实路线" in option.warnings[0]


@pytest.mark.asyncio
async def test_explicit_coords_require_known_source_ref():
    trip = _trip()

    async def route_fn(left, right, mode):
        return {"minutes": 10, "distance_km": 5, "polyline": [[left.lng, left.lat], [right.lng, right.lat]], "source_ref": "route:test:2"}

    with pytest.raises(RoutePreviewError) as exc:
        await build_route_preview(
            trip,
            {
                "options": [
                    {
                        "label": "候选外",
                        "stops": [
                            {"name": "伊宁机场", "lng": 81.33, "lat": 43.955},
                            {"name": "天山天池"},
                        ],
                    }
                ]
            },
            route_fn,
            known_refs={"poi:seed:a", "poi:seed:b"},
        )
    assert "source_ref" in str(exc.value)

    preview = await build_route_preview(
        trip,
        {
            "options": [
                {
                    "label": "候选外（已核实）",
                    "stops": [
                        {
                            "name": "伊宁机场",
                            "lng": 81.33,
                            "lat": 43.955,
                            "source_ref": "poi:seed:airport",
                        },
                        {"name": "天山天池"},
                    ],
                }
            ]
        },
        route_fn,
        known_refs={"poi:seed:a", "poi:seed:b", "poi:seed:airport"},
    )
    assert preview.options[0].stops[0].name == "伊宁机场"


@pytest.mark.asyncio
async def test_route_preview_rejects_too_many_stops():
    trip = _trip()

    async def route_fn(left, right, mode):
        return None

    stops = [{"name": "天山天池"}, {"name": "可可托海景区"}] + [
        {"name": f"点{i}"} for i in range(19)
    ]
    with pytest.raises(RoutePreviewError) as exc:
        await build_route_preview(
            trip,
            {"options": [{"label": "太长", "stops": stops}]},
            route_fn,
            known_refs={"poi:seed:a", "poi:seed:b"},
        )
    assert "最多" in str(exc.value)


@pytest.mark.asyncio
async def test_route_preview_timeout_keeps_completed_legs():
    """整体超时后不能丢掉整张图：已完成段保留，未完成段直线示意 + warning。"""
    import asyncio

    trip = _trip()

    async def route_fn(left, right, mode):
        if left.name == "天山天池":
            return {
                "minutes": 90,
                "distance_km": 80.5,
                "polyline": [[left.lng, left.lat], [right.lng, right.lat]],
                "source_ref": "route:test:fast",
            }
        await asyncio.sleep(2)
        return {
            "minutes": 30,
            "distance_km": 20,
            "polyline": [[left.lng, left.lat], [right.lng, right.lat]],
            "source_ref": "route:test:slow",
        }

    preview = await build_route_preview(
        trip,
        {
            "options": [
                {
                    "label": "A · 两段",
                    "stops": [
                        {"name": "天山天池"},
                        {"name": "可可托海景区"},
                        {"name": "天山天池"},
                    ],
                }
            ]
        },
        route_fn,
        known_refs={"poi:seed:a", "poi:seed:b"},
        timeout_seconds=0.15,
    )
    option = preview.options[0]
    assert option.legs[0].minutes == 90
    assert option.legs[0].source_ref == "route:test:fast"
    # 第二段被整体超时取消 → 直线 + 待核实
    assert option.legs[1].minutes is None
    assert option.legs[1].polyline == [[89.7204, 47.1912], [88.1247, 43.8842]]
    assert any("没算完" in warning for warning in option.warnings)
    assert option.total_minutes == 90


@pytest.mark.asyncio
async def test_route_preview_snaps_leg_endpoints_to_stops():
    """高德 steps 缺最后一小段时，段首尾要补到景点坐标，否则地图上线会断。"""
    trip = _trip()

    async def route_fn(left, right, mode):
        return {
            "minutes": 100,
            "distance_km": 120,
            # 故意让首尾偏离景点坐标（模拟 steps 缺失）
            "polyline": [[left.lng + 0.2, left.lat + 0.2], [right.lng - 0.2, right.lat - 0.2]],
            "source_ref": "route:test:offset",
        }

    preview = await build_route_preview(
        trip,
        {
            "options": [
                {
                    "label": "A · 端点偏移",
                    "stops": [{"name": "天山天池"}, {"name": "可可托海景区"}],
                }
            ]
        },
        route_fn,
        known_refs={"poi:seed:a", "poi:seed:b"},
    )
    leg = preview.options[0].legs[0]
    assert leg.polyline is not None
    assert leg.polyline[0] == [88.1247, 43.8842]
    assert leg.polyline[-1] == [89.7204, 47.1912]
    assert len(leg.polyline) >= 4
