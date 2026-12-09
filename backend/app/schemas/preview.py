"""对话内路线预览卡的数据契约（非 Trip 文档）。

模型在推荐 2–3 条路线、解释「选点太多/太远/时间不够」时调用 `preview_routes`；
服务端对每个方案的相邻点调用 `plan_route` 取真实里程/驾车时长/路径几何，
再把这份结构作为 `route_preview` SSE 事件发到对话流。前端只负责画 tab + 地图，
不把它写回 Trip（预览不是行程事实）。
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class PreviewStop(BaseModel):
    model_config = ConfigDict(extra="forbid")

    stop_id: str | None = None
    name: str
    lng: float
    lat: float
    day_index: int | None = None
    selected: bool = True
    note: str | None = None


class PreviewLeg(BaseModel):
    model_config = ConfigDict(extra="forbid")

    from_name: str
    to_name: str
    mode: Literal["drive", "walk", "transit"] = "drive"
    minutes: int | None = None
    distance_km: float | None = None
    #: 真实道路几何 [[lng, lat], ...]；取不到真实路线时退化为两点直线示意。
    polyline: list[list[float]] | None = None
    source_ref: str | None = None
    note: str | None = None


class RoutePreviewOption(BaseModel):
    model_config = ConfigDict(extra="forbid")

    option_id: str
    label: str
    subtitle: str | None = None
    recommended: bool = False
    stops: list[PreviewStop] = Field(default_factory=list)
    legs: list[PreviewLeg] = Field(default_factory=list)
    total_minutes: int | None = None
    total_distance_km: float | None = None
    warnings: list[str] = Field(default_factory=list)


class RoutePreview(BaseModel):
    model_config = ConfigDict(extra="forbid")

    preview_id: str
    title: str
    intro: str | None = None
    note: str | None = None
    options: list[RoutePreviewOption] = Field(default_factory=list)
    created_at: str | None = None


class RoutePreviewResult(BaseModel):
    """工具返回给模型的摘要（不含 polyline，避免 token 膨胀）。"""

    model_config = ConfigDict(extra="forbid")

    preview_id: str
    title: str
    options: list[dict]
    summary: str
