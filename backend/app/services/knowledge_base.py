"""Trip 级调研知识库（progressive-plan 03）。

开场一次做深 → 沉淀持久化知识库 → 每天按需检索/补查。不引入 embedding：
几十~几百 chunk 的量级，用「结构化过滤 + 关键词打分 + 状态排序」。

三条纪律：
1. 每个 chunk 在 `source_registry` 同步占一行，所以现有「写字段只能引用登记簿
   ref」的硬校验零改动即可覆盖 chunk 级引用（03 §2.3）；
2. Finding 的 `quote` 必须是某个 chunk 原文的连续子串，转述型引文一律丢弃
   （03 §4「quote 保真」）；
3. 打标只做一次（入库时），检索时不跑 LLM。
"""

from __future__ import annotations

import hashlib
import re
from datetime import datetime, timezone
from typing import Any, Iterable

from pydantic import BaseModel, ConfigDict, Field

from app.config import Settings
from app.db import Database
from app.llm.structured import extract_structured, llm_available
from app.schemas.knowledge import (
    TOPICS,
    ChunkTags,
    KnowledgeChunk,
    KnowledgeStats,
)
from app.schemas.plan import Trip
from app.schemas.research import Finding, Findings, ResearchTask
from app.schemas.sources import EvidenceStatus, SourceType
from app.services.source_registry import SourceRegistry

TARGET_MIN, TARGET_MAX = 200, 500
MIN_FRAGMENT = 80
MAX_DOC_CHARS = 20_000

_STATUS_RANK = {
    EvidenceStatus.VERIFIED.value: 3,
    EvidenceStatus.CLUE.value: 2,
    EvidenceStatus.UNVERIFIED.value: 1,
    EvidenceStatus.CONFLICT.value: 0,
}

_SENTENCE_RE = re.compile(r"(?<=[。！？!?；;\n])")
_HEADING_RE = re.compile(r"^(#{1,6}\s+.+|第[一二三四五六七八九十]+[章节].*)$")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ref_id(prefix: str, payload: str) -> str:
    return f"{prefix}:{hashlib.sha1(payload.encode()).hexdigest()[:12]}"


# --------------------------------------------------------------------------
# 分块（03 §4）
# --------------------------------------------------------------------------


def split_into_chunks(
    body: str, *, target_min: int = TARGET_MIN, target_max: int = TARGET_MAX
) -> list[str]:
    """优先按小标题/空行分段；单段超 500 字按句子边界再切；碎段向前合并。"""
    text = (body or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return []
    segments: list[str] = []
    buffer: list[str] = []
    for raw_line in text.split("\n"):
        line = raw_line.rstrip()
        if not line:
            if buffer:
                segments.append("\n".join(buffer).strip())
                buffer = []
            continue
        if _HEADING_RE.match(line.strip()):
            if buffer:
                segments.append("\n".join(buffer).strip())
                buffer = []
            buffer.append(line.strip())
            continue
        buffer.append(line)
    if buffer:
        segments.append("\n".join(buffer).strip())

    blocks: list[str] = []
    for segment in segments:
        segment = segment.strip()
        if not segment:
            continue
        if len(segment) <= target_max:
            blocks.append(segment)
            continue
        # 超长段按句子边界切；单句仍超长则硬切
        piece = ""
        for sentence in _SENTENCE_RE.split(segment):
            if not sentence:
                continue
            if len(piece) + len(sentence) > target_max and piece:
                blocks.append(piece.strip())
                piece = ""
            if len(sentence) > target_max:
                for start in range(0, len(sentence), target_max):
                    blocks.append(sentence[start : start + target_max].strip())
                continue
            piece += sentence
        if piece.strip():
            blocks.append(piece.strip())

    merged: list[str] = []
    for block in blocks:
        if merged and (len(merged[-1]) < MIN_FRAGMENT or len(block) < MIN_FRAGMENT):
            candidate = merged[-1] + "\n" + block
            if len(candidate) <= target_max:
                merged[-1] = candidate
                continue
        merged.append(block)
    # 只有一块超长时，最后再兜一次
    final: list[str] = []
    for block in merged:
        if len(block) <= target_max * 1.5:
            final.append(block)
        else:
            for start in range(0, len(block), target_max):
                part = block[start : start + target_max].strip()
                if part:
                    final.append(part)
    return final


# --------------------------------------------------------------------------
# 打标（03 §5）：规则先跑，LLM 一次兜底，失败降级
# --------------------------------------------------------------------------


class _TagItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chunk_index: int
    places: list[str] = Field(default_factory=list)
    topics: list[str] = Field(default_factory=list)
    day_hint: int | None = None


class _TagResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[_TagItem] = Field(default_factory=list)


def trip_places(trip: Trip) -> list[str]:
    """trip 已知地名集合：目的地、必去/避坑、骨架与已排 stop 名。"""
    names: set[str] = set()

    def add(value: str | None) -> None:
        if not value:
            return
        cleaned = value.strip()
        if not cleaned:
            return
        names.add(cleaned)
        for part in re.split(r"[·、/，,（）()\s]+", cleaned):
            if len(part) >= 2:
                names.add(part)
            # 攻略正文常写简称（「禾木观景台」而不是「禾木村」）：取 2 字前缀做别名
            if len(part) >= 3:
                names.add(part[:2])

    if trip.constraints.destination:
        add(trip.constraints.destination)
    if trip.constraints.origin:
        add(trip.constraints.origin)
    for ref in [*trip.constraints.must_go, *trip.constraints.must_avoid]:
        add(ref.name)
    for day in trip.days:
        for stop in day.stops:
            add(stop.poi.name)
            add(stop.poi.city)
    return sorted({n for n in names if len(n) >= 2}, key=len, reverse=True)


def _rule_tags(trip: Trip, chunk: str) -> ChunkTags:
    places = [name for name in trip_places(trip) if name in chunk][:8]
    days: list[int] = []
    for day in trip.days:
        anchors = [stop.poi.name for stop in day.stops]
        anchors += [
            part
            for name in anchors
            for part in re.split(r"[·、/（）()\s]+", name)
        ]
        if any(anchor and len(anchor) >= 2 and anchor in chunk for anchor in anchors):
            days.append(day.day_index)
    return ChunkTags(places=places, days=sorted(set(days)))


def _merge_tags(rule: ChunkTags, llm: ChunkTags | None) -> ChunkTags:
    if llm is None:
        return rule
    topics = [topic for topic in llm.topics if topic in TOPICS]
    return ChunkTags(
        places=sorted({*rule.places, *llm.places})[:8],
        days=sorted({*rule.days, *llm.days}),
        topics=sorted(set(topics)),
    )


class KnowledgeBase:
    def __init__(self, settings: Settings, db: Database, sources: SourceRegistry | None = None):
        self.settings = settings
        self.db = db
        self.sources = sources

    # ------------------------------------------------------------------
    # 写入
    # ------------------------------------------------------------------
    async def add_document(
        self,
        trip: Trip,
        *,
        url: str | None,
        title: str | None,
        published_at: str | None,
        body: str,
        origin: str,
        status: str = EvidenceStatus.CLUE.value,
        tag_with_llm: bool = True,
    ) -> list[KnowledgeChunk]:
        """攻略正文 → 分块 → 打标 → 入库（parent + 每个 chunk 各占一行登记簿）。"""
        body = (body or "")[:MAX_DOC_CHARS]
        pieces = split_into_chunks(body)
        if not pieces:
            return []
        created = now_iso()
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        parent_ref = _ref_id("guide", f"{url or title or 'paste'}|{stamp}|{hashlib.sha1(body.encode()).hexdigest()[:8]}")
        tags = [await self._tag(trip, pieces, tag_with_llm)]
        chunks: list[KnowledgeChunk] = []
        for index, text in enumerate(pieces, start=1):
            chunk_id = f"{parent_ref}#c{index}"
            chunks.append(
                KnowledgeChunk(
                    chunk_id=chunk_id,
                    trip_id=trip.trip_id,
                    parent_ref=parent_ref,
                    source_ref=chunk_id,
                    origin=origin,  # type: ignore[arg-type]
                    url=url,
                    title=title,
                    published_at=published_at,
                    chunk_index=index,
                    text=text,
                    kind="passage",
                    status=status,
                    tags=tags[0][index - 1] if tags and len(tags[0]) >= index else ChunkTags(),
                    created_at=created,
                )
            )
        await self._persist(chunks)
        await self._register_parent(parent_ref, chunks)
        return chunks

    async def add_findings(
        self, trip: Trip, findings: Findings, task: ResearchTask | None = None
    ) -> int:
        """子 Agent 收尾结论自动落库：每条 Finding 一行（kind=finding）。"""
        if not findings.findings:
            return 0
        created = now_iso()
        task_id = task.task_id if task else findings.task_id
        parent_ref = f"find_{task_id}"
        snippets = await self._ref_snippets(
            [ref for finding in findings.findings for ref in finding.source_refs]
        )
        corpus = await self._corpus_texts(trip.trip_id)
        rows: list[KnowledgeChunk] = []
        for index, finding in enumerate(findings.findings, start=1):
            claim = (finding.claim or "").strip()
            if not claim:
                continue
            quote = _first_valid_quote(finding, [*snippets, *corpus])
            chunk_id = f"{parent_ref}#c{index}"
            rows.append(
                KnowledgeChunk(
                    chunk_id=chunk_id,
                    trip_id=trip.trip_id,
                    parent_ref=parent_ref,
                    source_ref=chunk_id,
                    origin="subagent_findings",
                    url=_first_url(finding),
                    title=task.goal if task else None,
                    published_at=_first_published(finding),
                    chunk_index=index,
                    text=claim if not quote else f"{claim}\n\n> {quote}",
                    quote=quote,
                    kind="finding",
                    claim=claim,
                    finding_kind=finding.kind.value,
                    confidence=finding.confidence.value,
                    status=_finding_status(finding),
                    tags=_finding_tags(trip, claim, task),
                    created_at=created,
                )
            )
        await self._persist(rows)
        await self._register_parent(parent_ref, rows)
        return len(rows)

    async def _persist(self, chunks: list[KnowledgeChunk]) -> None:
        if not chunks:
            return
        await self.db.insert_chunks([chunk.model_dump(mode="json") for chunk in chunks])
        if self.sources is None:
            return
        entries = [
            {
                "source_ref": chunk.source_ref,
                "tool": "knowledge_base",
                "origin": chunk.origin,
                "url": chunk.url,
                "title": chunk.title,
                "published_at": chunk.published_at,
                "snippet": chunk.excerpt(400),
                "fetched_at": chunk.created_at,
                "turn_id": None,
                "agent": "main",
                "trip_id": chunk.trip_id,
                "payload": {
                    "chunk": True,
                    "parent_ref": chunk.parent_ref,
                    "chunk_index": chunk.chunk_index,
                    "status": chunk.status,
                    "tags": chunk.tags.model_dump(mode="json"),
                },
            }
            for chunk in chunks
        ]
        try:
            await self.sources.record(entries)
        except Exception:  # noqa: BLE001 - 登记失败不该丢素材
            pass

    async def _register_parent(self, parent_ref: str, chunks: list[KnowledgeChunk]) -> None:
        if self.sources is None or not chunks:
            return
        first = chunks[0]
        try:
            await self.sources.record(
                [
                    {
                        "source_ref": parent_ref,
                        "tool": "knowledge_base",
                        "origin": first.origin,
                        "url": first.url,
                        "title": first.title,
                        "published_at": first.published_at,
                        "snippet": f"{len(chunks)} 块素材",
                        "fetched_at": first.created_at,
                        "agent": "main",
                        "trip_id": first.trip_id,
                        "payload": {"parent": True, "chunk_count": len(chunks)},
                    }
                ]
            )
        except Exception:  # noqa: BLE001
            pass

    async def _tag(self, trip: Trip, pieces: list[str], use_llm: bool) -> list[ChunkTags]:
        rule = [_rule_tags(trip, piece) for piece in pieces]
        if not use_llm or not llm_available(self.settings) or not pieces:
            return rule
        listing = "\n".join(
            f"[{index}] {piece[:150]}" for index, piece in enumerate(pieces, start=1)
        )
        result = await extract_structured(
            self.settings,
            system=(
                "你是旅行素材打标器。给每块素材打上地点、主题、可能对应的行程天。"
                "topics 只能从这些值里选：" + "、".join(TOPICS) + "。"
                "只输出 JSON：{\"items\":[{\"chunk_index\":1,\"places\":[],\"topics\":[],\"day_hint\":null}]}。"
                "不要编造素材里没有的地点。"
            ),
            user=f"行程目的地：{trip.constraints.destination or '未知'}\n素材块：\n{listing}",
            schema=_TagResult,
            model=self.settings.subagent_model or self.settings.default_model,
        )
        if result is None:
            return rule
        by_index = {item.chunk_index: item for item in result.items}
        merged: list[ChunkTags] = []
        for index, base in enumerate(rule, start=1):
            item = by_index.get(index)
            if item is None:
                merged.append(base)
                continue
            llm_tags = ChunkTags(
                places=[p for p in item.places if p][:6],
                days=[item.day_hint] if item.day_hint else [],
                topics=item.topics,
            )
            merged.append(_merge_tags(base, llm_tags))
        return merged

    async def _ref_snippets(self, refs: Iterable[str]) -> list[str]:
        out: list[str] = []
        for ref in {r for r in refs if r}:
            try:
                row = await self.db.get_source(ref)
            except Exception:  # noqa: BLE001
                row = None
            if row and row.get("snippet"):
                out.append(str(row["snippet"]))
        return out

    async def _corpus_texts(self, trip_id: str) -> list[str]:
        try:
            rows = await self.db.list_chunks(trip_id)
        except Exception:  # noqa: BLE001
            return []
        return [row.get("text") or "" for row in rows]

    # ------------------------------------------------------------------
    # 检索（03 §3）
    # ------------------------------------------------------------------
    async def chunks(self, trip_id: str) -> list[KnowledgeChunk]:
        try:
            rows = await self.db.list_chunks(trip_id)
        except Exception:  # noqa: BLE001
            return []
        out: list[KnowledgeChunk] = []
        for row in rows:
            try:
                out.append(
                    KnowledgeChunk.model_validate(
                        {**row, "tags": row.get("tags") or {}}
                    )
                )
            except Exception:  # noqa: BLE001 - 单行坏了不该拖垮检索
                continue
        return out

    async def query(
        self,
        trip_id: str,
        *,
        day_index: int | None = None,
        places: list[str] | None = None,
        topics: list[str] | None = None,
        kinds: list[str] | None = None,
        limit: int = 20,
    ) -> list[KnowledgeChunk]:
        rows = await self.chunks(trip_id)
        if not rows:
            return []
        places = [p for p in (places or []) if p]
        topics = [t for t in (topics or []) if t]
        scored: list[tuple[float, KnowledgeChunk]] = []
        for chunk in rows:
            if kinds and chunk.kind not in kinds:
                continue
            score = 0.0
            if day_index is not None:
                if day_index in chunk.tags.days:
                    score += 4
                elif chunk.tags.days:
                    score -= 1
            for place in places:
                if place in chunk.tags.places:
                    score += 3
                elif place in chunk.text or place in (chunk.claim or ""):
                    score += 2
            for topic in topics:
                if topic in chunk.tags.topics:
                    score += 2
                elif topic in chunk.text:
                    score += 0.5
            score += _STATUS_RANK.get(chunk.status, 1)
            if day_index is None and not places and not topics:
                # 无过滤条件：按状态与新近度排（注入 top chunks 用）
                score += 0.1 * min(chunk.chunk_index, 10) + _recency_bonus(chunk.created_at)
            scored.append((score, chunk))
        scored.sort(key=lambda item: (-item[0], -_recency_bonus(item[1].created_at)))
        return [chunk for _, chunk in scored[: max(1, limit)]]

    async def chunk_refs(self, trip_id: str) -> list[str]:
        return [chunk.source_ref for chunk in await self.chunks(trip_id)]

    async def stats(self, trip_id: str) -> KnowledgeStats:
        rows = await self.chunks(trip_id)
        by_origin: dict[str, int] = {}
        parents: set[str] = set()
        for chunk in rows:
            by_origin[chunk.origin] = by_origin.get(chunk.origin, 0) + 1
            parents.add(chunk.parent_ref)
        return KnowledgeStats(
            chunk_count=len(rows), document_count=len(parents), by_origin=by_origin
        )


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------


def _recency_bonus(created_at: str | None) -> float:
    if not created_at:
        return 0.0
    try:
        stamp = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
    except ValueError:
        return 0.0
    delta_days = max(0.0, (datetime.now(timezone.utc) - stamp).total_seconds() / 86400)
    return max(0.0, 1.0 - delta_days / 30.0)


def _first_valid_quote(finding: Finding, sources: list[str]) -> str | None:
    """quote 必须是原文连续子串；转述型引文直接丢弃（03 §4）。"""
    for evidence in finding.evidence:
        quote = (evidence.quote or "").strip()
        if not quote:
            continue
        if any(quote in text for text in sources if text):
            return quote
    return None


def _first_url(finding: Finding) -> str | None:
    return next((e.url for e in finding.evidence if e.url), None)


def _first_published(finding: Finding) -> str | None:
    return next((e.published_at for e in finding.evidence if e.published_at), None)


def _finding_status(finding: Finding) -> str:
    if finding.kind.value != "fact":
        return EvidenceStatus.CLUE.value
    official = any(
        evidence.source_type
        in {SourceType.OFFICIAL, SourceType.ANNOUNCEMENT, SourceType.GOVERNMENT}
        for evidence in finding.evidence
    )
    return EvidenceStatus.VERIFIED.value if official else EvidenceStatus.CLUE.value


def _finding_tags(trip: Trip, claim: str, task: ResearchTask | None) -> ChunkTags:
    tags = _rule_tags(trip, claim)
    days = list(tags.days)
    if task and isinstance(task.context.get("day_index"), int):
        days = sorted({*days, int(task.context["day_index"])})
    places = list(tags.places)
    for place in (task.context.get("places") if task else None) or []:
        if isinstance(place, str) and place and place not in places:
            places.append(place)
    if task:
        topic = {
            "experience": "玩法",
            "transport": "交通",
            "conditions": "天候",
            "route": "动线",
        }.get(task.role.value)
        if topic and topic not in tags.topics:
            tags.topics = [*tags.topics, topic]
    return ChunkTags(places=places[:8], days=days, topics=tags.topics)


__all__ = [
    "KnowledgeBase",
    "split_into_chunks",
    "trip_places",
]
