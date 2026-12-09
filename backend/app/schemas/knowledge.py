"""Trip 级调研知识库的 schema（progressive-plan 03 §2.1）。

一个 chunk = 一段可引用的原文（200–500 字）或一条结构化 finding。
`source_ref` 与 chunk_id 相同，所以「写事实字段只能引用登记簿里的 ref」这条
现有硬校验零改动即可覆盖 chunk 级引用。
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

ChunkOrigin = Literal[
    "fetch_guide",
    "user_paste",
    "subagent_findings",
    "social_digest",
    "web_search",
]

#: 受控主题词表（03 §5）。打标失败时留空，检索仍能按 places/day 工作。
TOPICS = (
    "玩法",
    "避坑",
    "交通",
    "住宿区域",
    "餐饮",
    "门票线索",
    "天候",
    "拍照机位",
    "动线",
)


class ChunkTags(BaseModel):
    """入库时一次性的标签（规则匹配 + 一次 LLM 兜底）。"""

    model_config = ConfigDict(extra="forbid")

    places: list[str] = Field(default_factory=list)
    #: 命中的骨架天（命中多天 → 全打）
    days: list[int] = Field(default_factory=list)
    topics: list[str] = Field(default_factory=list)


class KnowledgeChunk(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chunk_id: str
    trip_id: str
    parent_ref: str
    source_ref: str
    origin: ChunkOrigin = "fetch_guide"
    url: str | None = None
    title: str | None = None
    published_at: str | None = None
    chunk_index: int
    text: str
    quote: str | None = None
    kind: Literal["passage", "finding"] = "passage"
    claim: str | None = None
    finding_kind: str | None = None
    confidence: str | None = None
    status: str = "clue"
    tags: ChunkTags = Field(default_factory=ChunkTags)
    created_at: str

    def header(self) -> str:
        """块首上下文头（存储时不进 text，检索返回时拼装，保证 quote 单独可读）。"""
        bits = [f"《{self.title}》" if self.title else "《未命名素材》"]
        if self.published_at:
            bits.append(str(self.published_at)[:10])
        bits.append(f"第{self.chunk_index}块")
        return "[" + " · ".join(bits) + "]"

    def excerpt(self, limit: int = 200) -> str:
        if self.kind == "finding" and self.claim:
            return self.claim[:limit]
        return (self.quote or self.text)[:limit]


class KnowledgeStats(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chunk_count: int = 0
    document_count: int = 0
    by_origin: dict[str, int] = Field(default_factory=dict)
