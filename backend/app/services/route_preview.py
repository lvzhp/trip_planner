"""对话内路线预览：把「方案 → 途经点序列」变成可画的地图数据。

模型只给方案名与点顺序；这里负责：
1. 从 Trip 的候选池/行程点/必去点里解析坐标（候选外地点必须带 search_poi 来源）；
2. 对每个方案的相邻点调用 `plan_route`（由调用方注入），拿真实里程/时长/路径几何；
3. 组装成 RoutePreview（前端 tab + 高德/Leaflet 小地图）。

不写 Trip：预览是说明图，不是行程事实。
"""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from app.schemas.plan import Trip
from app.schemas.preview import (
    PreviewLeg,
    PreviewStop,
    RoutePreview,
    RoutePreviewOption,
)

MAX_OPTIONS = 4
MAX_STOPS = 20
MAX_TOTAL_LEGS = 48
#: 单段路径几何点数上限：预览图不需要 900 个点，控制 SSE 事件体积。
MAX_POLYLINE_POINTS = 120

#: route_fn 返回 {minutes, distance_km, polyline, source_ref} 或 None。
RouteFn = Callable[[PreviewStop, PreviewStop, str], Awaitable[dict[str, Any] | None]]


class RoutePreviewError(Exception):
    def __init__(self, message: str):
        self.message = message
        super().__init__(message)


def _norm(value: str | None) -> str:
    return re.sub(r"\s+", "", (value or "")).lower()


def _as_float(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _downsample(points: Any, limit: int = MAX_POLYLINE_POINTS) -> list[list[float]] | None:
    """[[lng,lat],...] 抽稀；保留首尾。"""
    if not isinstance(points, list):
        return None
    cleaned: list[list[float]] = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            continue
        lng, lat = _as_float(point[0]), _as_float(point[1])
        if lng is None or lat is None:
            continue
        cleaned.append([round(lng, 6), round(lat, 6)])
    if len(cleaned) <= limit:
        return cleaned or None
    step = max(1, len(cleaned) // limit)
    sampled = cleaned[::step]
    if sampled[-1] != cleaned[-1]:
        sampled.append(cleaned[-1])
    return sampled[: limit + 1]


def _snap_polyline(
    polyline: list[list[float]] | None,
    left: PreviewStop,
    right: PreviewStop,
    *,
    tolerance: float = 0.002,
) -> list[list[float]] | None:
    """把路径首尾补到景点坐标上。

    高德 driving 的 steps 偶尔缺最后一小段（实测 5–45km 的端点偏移），
    逐段 Polyline 画出来就是「线断了」。这里只补首尾两个点，不改中间几何；
    端点对齐后相邻段首尾相接，前端再合成一条连续线。
    """
    if not polyline:
        return polyline
    first = polyline[0]
    last = polyline[-1]
    if abs(first[0] - left.lng) > tolerance or abs(first[1] - left.lat) > tolerance:
        polyline.insert(0, [left.lng, left.lat])
    if abs(last[0] - right.lng) > tolerance or abs(last[1] - right.lat) > tolerance:
        polyline.append([right.lng, right.lat])
    return polyline


def _stop_key(value: str | None) -> str:
    return _norm(value)


def _trip_stop_lookup(trip: Trip) -> dict[str, PreviewStop]:
    """Trip 内已知的坐标来源：候选池 / 行程点 / 必去点。"""
    out: dict[str, PreviewStop] = {}

    def put(stop: PreviewStop) -> None:
        keys = {
            _stop_key(stop.name),
            _stop_key(stop.stop_id),
            _stop_key(getattr(stop, "amap_poi_id", None)),
        }
        for key in keys:
            if key:
                out.setdefault(key, stop)

    for candidate in trip.spot_candidates:
        if candidate.lng is None or candidate.lat is None:
            continue
        stop = PreviewStop(
            stop_id=candidate.candidate_id,
            name=candidate.name,
            lng=float(candidate.lng),
            lat=float(candidate.lat),
            note=candidate.why,
        )
        put(stop)
        if candidate.amap_poi_id:
            out.setdefault(_stop_key(candidate.amap_poi_id), stop)

    for day, trip_stop in trip.iter_stops():
        if trip_stop.poi.lng is None or trip_stop.poi.lat is None:
            continue
        stop = PreviewStop(
            stop_id=trip_stop.stop_id,
            name=trip_stop.poi.name,
            lng=float(trip_stop.poi.lng),
            lat=float(trip_stop.poi.lat),
            day_index=day.day_index,
        )
        put(stop)
        if trip_stop.poi.amap_poi_id:
            out.setdefault(_stop_key(trip_stop.poi.amap_poi_id), stop)

    for ref in [*trip.constraints.must_go, *trip.constraints.must_avoid]:
        if ref.lng is None or ref.lat is None:
            continue
        stop = PreviewStop(name=ref.name, lng=float(ref.lng), lat=float(ref.lat))
        put(stop)

    return out


def _resolve_stop(
    trip: Trip,
    lookup: dict[str, PreviewStop],
    raw: Any,
    known_refs: set[str] | None,
) -> PreviewStop:
    if isinstance(raw, str):
        raw = {"name": raw}
    if not isinstance(raw, dict):
        raise RoutePreviewError("stops 里每一项必须是字符串或 {name, lng, lat} 对象。")
    ident = raw.get("stop_id") or raw.get("candidate_id")
    lng = _as_float(raw.get("lng"))
    lat = _as_float(raw.get("lat"))
    source_ref = raw.get("source_ref")

    # 没给坐标时，先按 stop_id / candidate_id 回查 Trip 内已知坐标
    if lng is None or lat is None:
        key = _stop_key(ident)
        if key and key in lookup:
            found = lookup[key]
            return PreviewStop(
                stop_id=found.stop_id,
                name=found.name,
                lng=found.lng,
                lat=found.lat,
                day_index=found.day_index,
                note=found.note,
            )

    name = str(raw.get("name") or raw.get("label") or "").strip()
    if not name:
        raise RoutePreviewError("stops 里每一项都必须有 name 或 candidate_id/stop_id。")

    if lng is not None and lat is not None:
        # 候选外地点必须带 search_poi 来源；不能凭空给坐标
        if known_refs is not None:
            if not isinstance(source_ref, str) or not source_ref:
                raise RoutePreviewError(
                    f"候选外地点「{name}」有坐标但缺少 source_ref：先 search_poi，"
                    "把返回的 source_ref 一起传给 preview_routes。"
                )
            if source_ref not in known_refs:
                raise RoutePreviewError(
                    f"候选外地点「{name}」的 source_ref 不在本趟来源登记簿里：先 search_poi 再重试。"
                )
        return PreviewStop(name=name, lng=float(lng), lat=float(lat))

    for key in (_stop_key(ident), _stop_key(name)):
        if key and key in lookup:
            found = lookup[key]
            return PreviewStop(
                stop_id=found.stop_id,
                name=found.name or name,
                lng=found.lng,
                lat=found.lat,
                day_index=found.day_index,
                note=found.note,
            )
    raise RoutePreviewError(
        f"找不到「{name}」的坐标：先把它放进候选景点（propose_spots），"
        "或 search_poi 后把 lng/lat/source_ref 一起传进来。"
    )


def _fmt_minutes(minutes: int | None) -> str:
    if minutes is None:
        return "待核实"
    hours, mins = divmod(max(0, int(minutes)), 60)
    if hours and mins:
        return f"{hours}h{mins:02d}min"
    if hours:
        return f"{hours}h"
    return f"{mins}min"


def _parse_options(args: dict[str, Any]) -> list[dict[str, Any]]:
    raw = args.get("options")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except Exception as exc:  # noqa: BLE001
            raise RoutePreviewError(f"options 不是合法 JSON：{exc}") from exc
    if isinstance(raw, dict):
        raw = raw.get("options") or raw.get("routes") or []
    if not isinstance(raw, list) or not raw:
        raise RoutePreviewError("preview_routes.options 必须是非空数组（1–4 个方案）。")
    if len(raw) > MAX_OPTIONS:
        raise RoutePreviewError(f"最多对比 {MAX_OPTIONS} 个方案；先合并/删减再传。")
    options: list[dict[str, Any]] = []
    for index, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            raise RoutePreviewError(f"第 {index} 个方案必须是对象。")
        label = str(item.get("label") or item.get("title") or "").strip()
        if not label:
            raise RoutePreviewError(f"第 {index} 个方案缺少 label。")
        stops = item.get("stops")
        if not isinstance(stops, list) or len(stops) < 2:
            raise RoutePreviewError(f"方案「{label}」至少要有 2 个途经点。")
        if len(stops) > MAX_STOPS:
            raise RoutePreviewError(
                f"方案「{label}」有 {len(stops)} 个点，单个方案最多 {MAX_STOPS} 个；"
                "请按天拆成两个方案，或只保留主要停靠点。"
            )
        options.append(
            {
                "option_id": str(item.get("option_id") or f"opt_{index}"),
                "label": label,
                "subtitle": item.get("subtitle") if isinstance(item.get("subtitle"), str) else None,
                "recommended": bool(item.get("recommended")),
                "mode": str(item.get("mode") or "drive").lower(),
                "stops": stops,
                "warnings": [
                    str(value).strip()
                    for value in (item.get("warnings") or [])
                    if str(value).strip()
                ][:6],
            }
        )
    total_legs = sum(len(item["stops"]) - 1 for item in options)
    if total_legs > MAX_TOTAL_LEGS:
        raise RoutePreviewError(
            f"这次预览一共要算 {total_legs} 段路线，超过上限 {MAX_TOTAL_LEGS}；"
            "减少方案数或每个方案的点数。"
        )
    return options


async def build_route_preview(
    trip: Trip,
    args: dict[str, Any],
    route_fn: RouteFn,
    *,
    known_refs: set[str] | None = None,
    timeout_seconds: float | None = None,
) -> RoutePreview:
    lookup = _trip_stop_lookup(trip)
    raw_options = _parse_options(args)
    title = str(args.get("title") or "路线预览").strip()[:80] or "路线预览"
    intro = args.get("intro") if isinstance(args.get("intro"), str) else None
    note = args.get("note") if isinstance(args.get("note"), str) else None
    semaphore = asyncio.Semaphore(2)
    loop = asyncio.get_running_loop()
    deadline = (
        loop.time() + float(timeout_seconds)
        if timeout_seconds is not None and timeout_seconds > 0
        else None
    )

    async def route_one(left: PreviewStop, right: PreviewStop, mode: str) -> dict[str, Any] | None:
        async with semaphore:
            try:
                return await route_fn(left, right, mode)
            except Exception:  # noqa: BLE001 - 单段失败退化为直线示意，不拖垮整张图
                return None

    preview_options: list[RoutePreviewOption] = []
    for raw_option in raw_options:
        stop_list = [
            _resolve_stop(trip, lookup, raw, known_refs)
            for raw in raw_option["stops"]
        ]
        mode = raw_option["mode"]
        if mode not in {"drive", "walk", "transit"}:
            mode = "drive"
        pairs = list(zip(stop_list, stop_list[1:]))
        tasks = [
            asyncio.create_task(route_one(left, right, mode))
            for left, right in pairs
        ]
        timed_out = False
        if deadline is None:
            route_results = await asyncio.gather(*tasks)
        else:
            remaining = max(0.0, deadline - loop.time())
            if remaining <= 0:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                route_results = [None] * len(tasks)
                timed_out = bool(tasks)
            else:
                done, pending = await asyncio.wait(tasks, timeout=remaining)
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                route_results = []
                for task in tasks:
                    if task in done and not task.cancelled():
                        try:
                            route_results.append(task.result())
                        except Exception:  # noqa: BLE001
                            route_results.append(None)
                    else:
                        route_results.append(None)
                timed_out = bool(pending)
        legs: list[PreviewLeg] = []
        warnings = list(raw_option["warnings"])
        if timed_out:
            warnings.append(
                f"预览在 {int(timeout_seconds or 0)}s 内没算完，已用完成段；"
                "其余段用直线示意，里程/时长不计入合计。"
            )
        total_minutes = 0
        total_distance = 0.0
        have_route = False
        failed = 0
        for index, ((left, right), result) in enumerate(zip(pairs, route_results), start=1):
            minutes = _as_float((result or {}).get("minutes"))
            distance = _as_float((result or {}).get("distance_km"))
            polyline = _downsample((result or {}).get("polyline"))
            if result is not None and minutes is not None:
                polyline = _snap_polyline(polyline, left, right)
            if result is None or minutes is None:
                failed += 1
                polyline = [[left.lng, left.lat], [right.lng, right.lat]]
                leg_note = "未取到真实路线，直线示意；该段不计入合计"
            else:
                have_route = True
                total_minutes += int(minutes)
                if distance is not None:
                    total_distance += distance
                leg_note = None
            legs.append(
                PreviewLeg(
                    from_name=left.name,
                    to_name=right.name,
                    mode=mode,  # type: ignore[arg-type]
                    minutes=int(minutes) if minutes is not None else None,
                    distance_km=round(distance, 1) if distance is not None else None,
                    polyline=polyline,
                    source_ref=(result or {}).get("source_ref"),
                    note=leg_note,
                )
            )
        if failed:
            warnings.append(
                f"{failed}/{len(pairs)} 段没取到真实路线，地图上用直线示意；合计只算已核实段。"
            )
        preview_options.append(
            RoutePreviewOption(
                option_id=raw_option["option_id"],
                label=raw_option["label"],
                subtitle=raw_option["subtitle"],
                recommended=raw_option["recommended"],
                stops=stop_list,
                legs=legs,
                total_minutes=total_minutes if have_route else None,
                total_distance_km=round(total_distance, 1) if have_route else None,
                warnings=warnings,
            )
        )

    return RoutePreview(
        preview_id="rp_" + uuid.uuid4().hex[:10],
        title=title,
        intro=intro,
        note=note,
        options=preview_options,
        created_at=datetime.now(timezone.utc).isoformat(),
    )


def preview_summary(preview: RoutePreview) -> str:
    bits = []
    for option in preview.options:
        km = (
            f"{option.total_distance_km:g}km"
            if option.total_distance_km is not None
            else "里程待核实"
        )
        bits.append(
            f"{option.label}（{len(option.stops)} 个点，{km}/{_fmt_minutes(option.total_minutes)}）"
        )
    return "已生成路线预览：" + "；".join(bits)


__all__ = [
    "MAX_OPTIONS",
    "MAX_STOPS",
    "MAX_TOTAL_LEGS",
    "RoutePreviewError",
    "build_route_preview",
    "preview_summary",
]
