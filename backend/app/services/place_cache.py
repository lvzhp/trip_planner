"""地点身份缓存（places / place_aliases）。

目的不是再存一份 POI 结果，而是把「赛里木湖」「赛里木湖国家级风景名胜区」
「赛里木湖景区」认成同一个地点：以高德 POI ID 为主键，名称/别名归一化，
供 search_poi、plan_route、propose_spots 复用，避免同一地点反复外呼。
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from app.config import Settings
from app.db import Database
from app.schemas.tools import PoiResult

#: 只剥“景区类型后缀”；不剥“大桥/机场/观景台”，避免把不同实体并在一起。
SUFFIXES = sorted(
    {
        "国家级风景名胜区",
        "国家森林公园",
        "国家湿地公园",
        "国家地质公园",
        "旅游风景区",
        "风景名胜区",
        "风景区",
        "民俗旅游区",
        "旅游景区",
        "湿地公园",
        "森林公园",
        "百里画廊",
        "大草原",
        "草原",
        "古城",
        "景区",
        "旅游区",
        "村落",
        "村",
    },
    key=len,
    reverse=True,
)

#: 城市/州别名：查询里写“博乐”，AMap 返回“博尔塔拉”，应视为同一地区。
CITY_ALIASES = {
    "博乐": "博尔塔拉",
    "博尔塔拉": "博尔塔拉",
    "博尔塔拉蒙古": "博尔塔拉",
    "伊宁": "伊犁",
    "伊犁": "伊犁",
    "伊犁哈萨克": "伊犁",
    "特克斯": "特克斯",
    "昭苏": "昭苏",
    "巩留": "巩留",
    "新源": "新源",
    "尼勒克": "尼勒克",
    "霍城": "霍城",
    "察布查尔": "察布查尔",
    "和静": "巴音郭楞",
    "巴音郭楞": "巴音郭楞",
    "巴音郭楞蒙古": "巴音郭楞",
}

_PAREN_RE = re.compile(r"\s*[（(][^）)]*[）)]\s*$")
_PUNCT_RE = re.compile(r"[\s·•,，.。、;；:：!！?？'\"“”‘’\[\]【】]+")


def normalize_text(value: str | None) -> str:
    """NFKC + 小写 + 去空格/常见标点；用于缓存 key 和别名。"""
    if not value:
        return ""
    text = unicodedata.normalize("NFKC", str(value)).strip().lower()
    return _PUNCT_RE.sub("", text)


def normalize_city(value: str | None) -> str:
    text = normalize_text(value)
    for suffix in ("自治州", "地区", "盟", "市", "县", "区"):
        if text.endswith(suffix) and len(text) > len(suffix):
            text = text[: -len(suffix)]
            break
    return CITY_ALIASES.get(text, text)


def name_variants(name: str) -> list[str]:
    """返回规范名 + 去掉“国家级风景名胜区/大草原/村…”等后缀的别名。"""
    raw = unicodedata.normalize("NFKC", str(name or "")).strip()
    if not raw:
        return []
    variants: list[str] = [raw]
    no_paren = _PAREN_RE.sub("", raw).strip()
    if no_paren and no_paren not in variants:
        variants.append(no_paren)
    index = 0
    while index < len(variants):
        base = variants[index]
        index += 1
        # 每轮只剥最长的一个后缀，避免「赛里木湖国家级」「那拉提风」这类误别名
        suffix = next(
            (
                item
                for item in SUFFIXES
                if base.endswith(item) and len(base) >= len(item) + 2
            ),
            None,
        )
        if suffix:
            stripped = base[: -len(suffix)].strip()
            if stripped and stripped not in variants:
                variants.append(stripped)
    return list(dict.fromkeys(normalize_text(item) for item in variants if normalize_text(item)))


CATEGORY_HINTS = {
    "景点": ("景点", "风景", "公园", "寺", "博物馆", "遗址", "草原", "湖"),
    "美食": ("美食", "餐饮", "餐厅", "小吃", "饭店"),
    "酒店": ("酒店", "宾馆", "民宿", "住宿", "客栈"),
    "交通": ("交通", "机场", "车站", "港口", "码头"),
}


def category_matches(query: str | None, place_category: str | None) -> bool:
    """search_poi 的 category 要和地点分类匹配，避免拿“景点”去满足“酒店”查询。"""
    if not query:
        return True
    if not place_category:
        # 没有分类的地点（例如候选坐标兜底）不拒绝；只靠名称唯一性
        return True
    hints = CATEGORY_HINTS.get(query)
    if not hints:
        return True
    return any(hint in place_category for hint in hints)


def _city_key(value: str | None) -> str:
    return normalize_city(value)


PREFECTURE_COUNTIES = {
    "伊犁": {
        "伊宁",
        "奎屯",
        "霍尔果斯",
        "察布查尔",
        "霍城",
        "巩留",
        "新源",
        "昭苏",
        "特克斯",
        "尼勒克",
    },
    "巴音郭楞": {"和静", "焉耆", "和硕", "博湖", "轮台", "尉犁", "若羌", "且末", "库尔勒"},
    "博尔塔拉": {"博乐", "阿拉山口", "精河", "温泉"},
}


def _city_matches(place_city: str | None, query_city: str | None) -> bool:
    if not query_city:
        return True
    place = _city_key(place_city)
    query = _city_key(query_city)
    if not place:
        # 没有城市信息的地点只能在“唯一”时使用；调用方已经处理多义
        return True
    if place == query:
        return True
    # AMap 常把县城 POI 的 city 填成州/地区名；用州→县做一层兼容
    if query in PREFECTURE_COUNTIES.get(place, set()):
        return True
    if place in PREFECTURE_COUNTIES.get(query, set()):
        return True
    return False


def _sha(value: str) -> str:
    return hashlib.sha1(value.encode("utf-8")).hexdigest()[:16]


def _parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


@dataclass
class Place:
    place_id: str
    amap_poi_id: str | None
    name: str
    norm_name: str
    city: str | None
    city_norm: str | None
    lng: float
    lat: float
    address: str | None
    category: str | None
    source_ref: str | None
    fetched_at: str | None
    raw: dict[str, Any] | None = None
    #: 本次查询是否精确命中规范名；matched_alias 记录命中的别名词
    exact: bool = False
    matched_alias: str | None = None
    aliases: set[str] = field(default_factory=set)

    def as_poi(self) -> PoiResult | None:
        """只有带高德 POI ID + 真实来源的 place 才能当 search_poi 结果复用。"""
        if not self.amap_poi_id or not self.source_ref:
            return None
        if self.amap_poi_id.startswith("mock") or self.source_ref.startswith(
            ("poi:mock", "tool:mock")
        ):
            return None
        return PoiResult(
            name=self.name,
            amap_poi_id=self.amap_poi_id,
            lng=self.lng,
            lat=self.lat,
            city=self.city,
            address=self.address,
            category=self.category,
            source_ref=self.source_ref,
        )


class PlaceCacheService:
    def __init__(self, db: Database, settings: Settings):
        self.db = db
        self.settings = settings

    # ------------------------------------------------------------------
    # write
    # ------------------------------------------------------------------
    async def upsert_pois(
        self,
        pois: list[PoiResult | dict[str, Any]],
        *,
        query: str | None = None,
    ) -> list[Place]:
        rows: list[dict[str, Any]] = []
        aliases: list[tuple[str, str]] = []
        places: list[Place] = []
        fetched = datetime.now(timezone.utc).isoformat()
        # 不把「搜索词 → 首个结果」写成别名：不同 trip 的搜索首条可能是酒店/停车场，
        # 会把地名绑错。只保留名称本身的规范名 + 去景区后缀的变体。
        for raw in pois:
            poi = raw if isinstance(raw, PoiResult) else PoiResult.model_validate(raw)
            amap_id = (poi.amap_poi_id or "").strip() or None
            norm_name = normalize_text(poi.name)
            if not norm_name:
                continue
            city_norm = normalize_city(poi.city)
            place_id = (
                f"amap:{amap_id}"
                if amap_id
                else f"name:{_sha(norm_name + '|' + city_norm)}"
            )
            aliases_for = set(name_variants(poi.name))
            place = Place(
                place_id=place_id,
                amap_poi_id=amap_id,
                name=poi.name,
                norm_name=norm_name,
                city=poi.city,
                city_norm=city_norm or None,
                lng=float(poi.lng),
                lat=float(poi.lat),
                address=poi.address,
                category=poi.category,
                source_ref=poi.source_ref,
                fetched_at=fetched,
                raw=poi.model_dump(mode="json"),
            )
            places.append(place)
            rows.append(
                {
                    "place_id": place.place_id,
                    "amap_poi_id": place.amap_poi_id,
                    "name": place.name,
                    "norm_name": place.norm_name,
                    "city": place.city,
                    "city_norm": place.city_norm,
                    "lng": place.lng,
                    "lat": place.lat,
                    "address": place.address,
                    "category": place.category,
                    "source_ref": place.source_ref,
                    "raw": json.dumps(place.raw, ensure_ascii=False),
                    "fetched_at": fetched,
                }
            )
            for alias in aliases_for:
                if alias:
                    aliases.append((alias, place.place_id))
        await self.db.upsert_places(rows, list(dict.fromkeys(aliases)))
        return places

    async def upsert_coord(
        self,
        name: str,
        lng: float,
        lat: float,
        *,
        city: str | None = None,
        amap_poi_id: str | None = None,
        source_ref: str | None = None,
    ) -> Place | None:
        """路线端点/候选坐标兜底：没有 POI 搜索结果时也能按名字复用坐标。"""
        norm_name = normalize_text(name)
        if not norm_name:
            return None
        city_norm = normalize_city(city)
        amap_id = (amap_poi_id or "").strip() or None
        if amap_id and amap_id.startswith("mock"):
            return None
        existing = await self.resolve(name, city)
        if existing is not None and existing.amap_poi_id:
            return existing
        place_id = (
            f"amap:{amap_id}"
            if amap_id
            else f"name:{_sha(norm_name + '|' + city_norm)}"
        )
        fetched = datetime.now(timezone.utc).isoformat()
        place = Place(
            place_id=place_id,
            amap_poi_id=amap_id,
            name=name,
            norm_name=norm_name,
            city=city,
            city_norm=city_norm or None,
            lng=float(lng),
            lat=float(lat),
            address=None,
            category=None,
            source_ref=source_ref,
            fetched_at=fetched,
            raw={"name": name, "lng": lng, "lat": lat, "city": city},
        )
        aliases = [(alias, place_id) for alias in name_variants(name) if alias]
        await self.db.upsert_places(
            [
                {
                    "place_id": place.place_id,
                    "amap_poi_id": place.amap_poi_id,
                    "name": place.name,
                    "norm_name": place.norm_name,
                    "city": place.city,
                    "city_norm": place.city_norm,
                    "lng": place.lng,
                    "lat": place.lat,
                    "address": None,
                    "category": None,
                    "source_ref": place.source_ref,
                    "raw": json.dumps(place.raw, ensure_ascii=False),
                    "fetched_at": fetched,
                }
            ],
            list(dict.fromkeys(aliases)),
        )
        return place

    # ------------------------------------------------------------------
    # read
    # ------------------------------------------------------------------
    async def resolve(
        self,
        name: str | None,
        city: str | None = None,
        *,
        require_amap: bool = False,
    ) -> Place | None:
        if not name:
            return None
        rows = await self.db.find_places(name_variants(name))
        if not rows:
            return None
        full_norm = normalize_text(name)
        max_age = getattr(self.settings, "place_max_age_days", 90)
        cutoff = datetime.now(timezone.utc) - timedelta(days=max(max_age, 1))
        grouped: dict[str, dict[str, Any]] = {}
        for row in rows:
            place_id = str(row.get("place_id") or "")
            if not place_id:
                continue
            current = grouped.get(place_id)
            if current is None:
                current = dict(row)
                current["_aliases"] = set()
                current["_exact"] = False
                grouped[place_id] = current
            if row.get("exact"):
                current["_exact"] = True
            alias = row.get("matched_alias")
            if alias:
                current["_aliases"].add(str(alias))
        fresh: list[Place] = []
        for row in grouped.values():
            if require_amap and not row.get("amap_poi_id"):
                continue
            fetched = _parse_time(row.get("fetched_at"))
            if fetched is not None and fetched < cutoff:
                continue
            try:
                aliases = set(row.get("_aliases") or set())
                norm_name = str(row.get("norm_name") or "")
                if norm_name:
                    aliases.add(norm_name)
                fresh.append(
                    Place(
                        place_id=str(row["place_id"]),
                        amap_poi_id=row.get("amap_poi_id"),
                        name=str(row.get("name") or name),
                        norm_name=norm_name,
                        city=row.get("city"),
                        city_norm=row.get("city_norm"),
                        lng=float(row["lng"]),
                        lat=float(row["lat"]),
                        address=row.get("address"),
                        category=row.get("category"),
                        source_ref=row.get("source_ref"),
                        fetched_at=row.get("fetched_at"),
                        raw=None,
                        exact=bool(row.get("_exact")),
                        matched_alias=next(iter(aliases), None),
                        aliases=aliases,
                    )
                )
            except (KeyError, TypeError, ValueError):
                continue
        if not fresh:
            return None

        def pick(places: list[Place]) -> Place | None:
            if len(places) == 1:
                return places[0]
            matched_places = [
                place for place in places if _city_matches(place.city, city)
            ]
            if len(matched_places) == 1:
                return matched_places[0]
            amap_ids = {
                place.amap_poi_id
                for place in matched_places
                if place.amap_poi_id
            }
            if len(matched_places) > 1 and len(amap_ids) == 1:
                return matched_places[0]
            return None

        # 按查询变体的“具体程度”排序：完整名 > 去括号名 > 去景区后缀名。
        # 例如「那拉提风景区（空中草原）」：那拉提风景区（rank 1）优先于裸「那拉提」（rank 2），
        # 这样不会被国家森林公园的泛化别名抢走。
        query_variants = name_variants(name)
        rank_of = {value: index for index, value in enumerate(query_variants)}
        ranked: list[tuple[int, Place]] = []
        for place in fresh:
            aliases = set(place.aliases)
            if place.norm_name:
                aliases.add(place.norm_name)
            ranks = [rank_of[item] for item in aliases if item in rank_of]
            if ranks:
                ranked.append((min(ranks), place))
        if not ranked:
            return None
        best_rank = min(rank for rank, _ in ranked)
        best = [place for rank, place in ranked if rank == best_rank]
        # 同一 rank 下规范名仍然优先于别名
        exact_best = [place for place in best if place.norm_name == full_norm]
        if exact_best:
            best = exact_best
        return pick(best)

    # ------------------------------------------------------------------
    # backfill
    # ------------------------------------------------------------------
    async def backfill(self) -> dict[str, int]:
        """从已有 tool_cache 的 search_poi 结果 + 所有 trip 的候选池回填 places。

        幂等；启动时可调用。返回 {cache, trips, places} 计数，便于日志。
        """
        cache_count = 0
        try:
            cached = await self.db.list_tool_cache("search_poi")
        except Exception:  # noqa: BLE001 - 回填失败不该阻塞启动
            cached = []
        for outcome in cached:
            data = outcome.get("data") if isinstance(outcome, dict) else None
            if not isinstance(data, dict):
                continue
            if data.get("source") != "amap":
                continue
            results = data.get("results")
            if not isinstance(results, list) or not results:
                continue
            try:
                await self.upsert_pois(
                    [PoiResult.model_validate(item) for item in results]
                )
                cache_count += 1
            except Exception:  # noqa: BLE001
                continue

        trip_count = 0
        places_written = 0
        try:
            trips = await self.db.list_trips()
        except Exception:  # noqa: BLE001
            trips = []
        for row in trips:
            plan = row.get("plan") if isinstance(row, dict) else None
            if not isinstance(plan, dict):
                continue
            candidates = plan.get("spot_candidates") or []
            if not isinstance(candidates, list):
                continue
            trip_added = False
            for item in candidates:
                if not isinstance(item, dict):
                    continue
                lng, lat = item.get("lng"), item.get("lat")
                if lng is None or lat is None:
                    continue
                if str(item.get("amap_poi_id") or "").startswith("mock"):
                    continue
                try:
                    await self.upsert_coord(
                        str(item.get("name") or ""),
                        float(lng),
                        float(lat),
                        city=item.get("city") or item.get("region"),
                        amap_poi_id=item.get("amap_poi_id"),
                        source_ref=(item.get("source_refs") or [None])[0],
                    )
                    places_written += 1
                    trip_added = True
                except (TypeError, ValueError):
                    continue
            if trip_added:
                trip_count += 1
        return {"cache": cache_count, "trips": trip_count, "places": places_written}
