"""`fetch_guide`：用户发来的攻略链接 → 正文/首屏评论 → 分块 → 知识库。

实现约束（docs/progressive-plan 03 §7 / 06）：

- 只读用户主动提供的 URL：不做站内搜索、不维护登录态、不批量抓取；
- 单批默认 30 个 URL（`GUIDE_MAX_URLS` 可调），超出进 `skipped` 并明确提示
  再发一次；单篇正文截断 20k 字；总抓取超时默认 180s；
- 抓取引擎是 `PageFetcher`（无状态 HTTP；小红书用移动端 UA 读 SSR），
  **不再依赖 DeepSeek Fetch / Crawl4AI / API Key**；
- 抓不到就进入失败清单并给「重新分享 / 粘贴正文」，绝不静默跳过、绝不编造；
- 抓取失败不阻塞主流程。
"""

from __future__ import annotations

import asyncio
import re
import time

from pydantic import BaseModel, ConfigDict, Field

from app.config import Settings
from app.db import Database
from app.schemas.knowledge import KnowledgeChunk
from app.schemas.plan import Trip
from app.schemas.sources import EvidenceStatus
from app.services.knowledge_base import KnowledgeBase
from app.services.page_fetcher import (
    PageFetchError,
    PageFetcher,
    ssrf_reason,
)
from app.services.source_registry import SourceRegistry

#: 链接里常见的中文标点不能吞进 URL（`...xsec_token=XYZ=，这篇很好`）。
URL_RE = re.compile(
    r"https?://[^\s<>\"'）)\]】》，。；：！？、]+",
    re.I,
)

#: 单条消息最多扫描多少个链接（硬安全上限；实际读取量由 settings.guide_max_urls 决定）
MAX_SCAN_URLS = 200
MAX_BODY_CHARS = 20_000


class GuideFetchedItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str
    title: str | None = None
    published_at: str | None = None
    author: str | None = None
    #: 正文开头一小段，给主 Agent 在 S0 开场卡前判断「攻略到底写了什么」
    snippet: str | None = None
    chunk_count: int = 0
    comment_count: int = 0
    comment_total: int | None = None
    parent_ref: str | None = None
    status: str = "ok"


class GuideFetchFailure(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str
    reason: str
    message: str
    suggestion: str = "paste_text"


class GuideFetchReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: str = "done"  # started / done
    fetched: list[GuideFetchedItem] = Field(default_factory=list)
    failed: list[GuideFetchFailure] = Field(default_factory=list)
    #: 超过单批上限、本轮没读的链接；明确告知用户「再发一次」，绝不静默丢弃
    skipped: list[str] = Field(default_factory=list)
    duration_ms: int = 0

    @property
    def ok_count(self) -> int:
        return len([item for item in self.fetched if item.status == "ok"])

    def summary(self) -> str:
        if not self.fetched and not self.failed and not self.skipped:
            return "没有可解析的攻略链接"
        comments = sum(item.comment_count for item in self.fetched if item.status == "ok")
        suffix = f"（含 {comments} 条首屏评论）" if comments else ""
        text = f"已读完 {self.ok_count} 篇{suffix}" + (
            f"（{len(self.failed)} 篇失败）" if self.failed else ""
        )
        if self.skipped:
            text += f"；还有 {len(self.skipped)} 条未读（单批上限），再发一次即可"
        return text


def extract_urls(text: str, limit: int = MAX_SCAN_URLS) -> list[str]:
    """从用户消息里提取链接（去重、保留顺序；硬上限 200，读取量另由配置决定）。"""
    out: list[str] = []
    for match in URL_RE.finditer(text or ""):
        url = match.group(0).rstrip(".,;:!?")
        if url and url not in out:
            out.append(url)
        if len(out) >= limit:
            break
    return out


class GuideFetcher:
    """抓取 + 入库的门面。主 Agent 的 `fetch_guide` 与 URL 预扫描共用。"""

    def __init__(
        self,
        settings: Settings,
        db: Database,
        kb: KnowledgeBase,
        sources: SourceRegistry | None = None,
    ):
        self.settings = settings
        self.db = db
        self.kb = kb
        self.sources = sources
        self.page_fetcher = PageFetcher(settings)
        self._tag_semaphore = asyncio.Semaphore(
            max(1, int(settings.guide_tag_concurrency))
        )

    @property
    def configured(self) -> bool:
        """读取用户链接不需要任何 API Key；保留属性兼容旧调用方。"""
        return True

    async def fetch_and_store(
        self, trip: Trip, urls: list[str], *, origin: str = "fetch_guide"
    ) -> GuideFetchReport:
        started = time.perf_counter()
        report = GuideFetchReport(status="done")
        all_urls = [url for url in urls if url]
        limit = max(1, int(self.settings.guide_max_urls))
        targets = all_urls[:limit]
        report.skipped = all_urls[limit:]
        if not targets:
            report.duration_ms = int((time.perf_counter() - started) * 1000)
            return report

        pending: list[str] = []
        for url in targets:
            reason = ssrf_reason(url)
            if reason == "blocked":
                report.failed.append(
                    GuideFetchFailure(
                        url=url,
                        reason="blocked",
                        message="链接指向内网/环回/元数据地址，出于安全策略拒绝抓取",
                        suggestion="paste_text",
                    )
                )
            elif reason == "not_found":
                report.failed.append(
                    GuideFetchFailure(
                        url=url,
                        reason="not_found",
                        message="链接域名无法解析",
                        suggestion="paste_text",
                    )
                )
            else:
                pending.append(url)
        if not pending:
            report.duration_ms = int((time.perf_counter() - started) * 1000)
            return report
        targets = pending

        tasks = [self._fetch_one(trip, url, origin) for url in targets]
        # 同域请求有 1.2s 间隔；批量越大总时长越长，给足余量，避免整批被判超时
        total_timeout = max(
            float(self.settings.guide_fetch_timeout_seconds), len(targets) * 2.0
        )
        try:
            results = await asyncio.wait_for(
                asyncio.gather(*tasks, return_exceptions=True),
                timeout=total_timeout,
            )
        except asyncio.TimeoutError:
            report.duration_ms = int((time.perf_counter() - started) * 1000)
            for url in targets:
                report.failed.append(
                    GuideFetchFailure(
                        url=url,
                        reason="timeout",
                        message="抓取超时（总时长超过上限）",
                        suggestion="paste_text",
                    )
                )
            return report

        for url, result in zip(targets, results):
            if isinstance(result, BaseException):
                report.failed.append(
                    GuideFetchFailure(
                        url=url,
                        reason="http_error",
                        message=f"抓取异常：{result}",
                        suggestion="paste_text",
                    )
                )
            elif isinstance(result, GuideFetchFailure):
                report.failed.append(result)
            elif result is not None:
                report.fetched.append(result)
        report.duration_ms = int((time.perf_counter() - started) * 1000)
        return report

    async def _fetch_one(
        self, trip: Trip, url: str, origin: str
    ) -> GuideFetchedItem | GuideFetchFailure | None:
        reason = ssrf_reason(url)
        if reason == "blocked":
            return GuideFetchFailure(
                url=url,
                reason="blocked",
                message="链接指向内网/环回/元数据地址，出于安全策略拒绝抓取",
                suggestion="paste_text",
            )
        if reason == "not_found":
            return GuideFetchFailure(
                url=url,
                reason="not_found",
                message="链接域名无法解析",
                suggestion="paste_text",
            )
        try:
            document = await asyncio.wait_for(
                self.page_fetcher.fetch(url),
                timeout=self.settings.guide_fetch_per_url_timeout_seconds,
            )
        except asyncio.TimeoutError:
            return GuideFetchFailure(
                url=url, reason="timeout", message="单篇抓取超时", suggestion="paste_text"
            )
        except PageFetchError as exc:
            return GuideFetchFailure(
                url=url, reason=exc.code, message=exc.message, suggestion="paste_text"
            )
        except Exception as exc:  # noqa: BLE001 - 单篇失败不影响其他篇
            return GuideFetchFailure(
                url=url,
                reason="http_error",
                message=f"抓取失败：{exc}",
                suggestion="paste_text",
            )

        body = (document.body or "")[:MAX_BODY_CHARS]
        # 批量导入时限制 LLM 打标并发，避免几十篇同时打一个账号触发 429
        async with self._tag_semaphore:
            chunks = await self.kb.add_document(
                trip,
                # 存用户发来的原始链接（短链），不把跳转后的 xsec_token 长链写进知识库
                url=document.url or url,
                title=(document.title or url)[:200],
                published_at=document.published_at,
                body=body,
                origin=origin,
                status=EvidenceStatus.CLUE.value,
            )
        if not chunks:
            return GuideFetchFailure(
                url=url,
                reason="empty",
                message="抓到了页面但没有正文内容",
                suggestion="paste_text",
            )
        snippet = " ".join((body or "").split())[:300] or None
        return GuideFetchedItem(
            url=url,
            title=chunks[0].title,
            published_at=chunks[0].published_at,
            author=document.author,
            snippet=snippet,
            chunk_count=len(chunks),
            comment_count=document.comment_count,
            comment_total=document.comment_total,
            parent_ref=chunks[0].parent_ref,
            status="ok",
        )

    async def ingest_paste(self, trip: Trip, text: str) -> list[KnowledgeChunk]:
        """用户粘贴正文（抓取失败的一等公民兜底，03 §8）。"""
        return await self.kb.add_document(
            trip,
            url=None,
            title=f"用户粘贴的攻略（{len(text)} 字）",
            published_at=None,
            body=text,
            origin="user_paste",
            status=EvidenceStatus.CLUE.value,
        )


__all__ = [
    "GuideFetchedItem",
    "GuideFetchFailure",
    "GuideFetchReport",
    "GuideFetcher",
    "extract_urls",
    "ssrf_reason",
]
