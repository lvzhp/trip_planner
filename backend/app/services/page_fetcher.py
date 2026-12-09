"""读取用户主动发来的网页链接（替换 DeepSeek Fetch / Crawl4AI 抓取栈）。

设计边界（docs/progressive-plan 03 §7 / 06）：

- **只读用户提供的 URL**：不做站内搜索、不维护登录态、不批量抓取；
- 无状态：每次请求独立，不带用户 cookie、不带账号凭据；
- 明确的失败原因（`missing_token` / `expired_token` / `login_required` /
  `anti_crawl` / `timeout` / `not_found` / `blocked` / `unsupported`），
  上层据此给「重新分享 / 粘贴正文」，绝不静默跳过；
- 小红书笔记页：用移动端 Web UA 读取 SSR 里的
  `window.__INITIAL_STATE__.noteData`（正文 + 首屏评论）；
  桌面端状态 `note.noteDetailMap` 作为兼容分支；
- 其他站点：通用 HTML → 文本兜底，不承诺渲染 JS / SPA。
"""

from __future__ import annotations

import asyncio
import html
import ipaddress
import json
import re
import socket
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, urljoin, urlparse

import httpx

from app.config import Settings

MAX_RESPONSE_BYTES = 5_000_000
MAX_REDIRECTS = 5
MAX_BODY_CHARS = 20_000
MAX_COMMENT_CHARS = 4_000
MAX_TOP_COMMENTS = 20
MAX_SUB_COMMENTS = 2

#: 小红书网页版对桌面 UA 要求登录；移动端 Web UA 能直接拿到笔记 SSR。
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)

XHS_HOSTS = ("xiaohongshu.com", "xhslink.com", "xhslink.cn")
XHS_SHORT_HOSTS = ("xhslink.com", "xhslink.cn")
XHS_NOTE_PATH_RE = re.compile(r"/(?:explore|discovery/item)/([0-9a-f]{12,32})", re.I)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)
META_RE = re.compile(r"<meta\b[^>]*>", re.I)
ATTR_RE = re.compile(r"([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(\"[^\"]*\"|'[^']*'|[^\s>]+)")
LD_RE = re.compile(
    r"<script[^>]*type=[\"']application/ld\+json[\"'][^>]*>(.*?)</script>",
    re.S | re.I,
)
STATE_RE = re.compile(r"window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*</script>", re.S)
SCRIPT_RE = re.compile(r"(?is)<(script|style|noscript|svg|template)[^>]*>.*?</\1>")
TAG_RE = re.compile(r"(?s)<[^>]+>")
WS_RE = re.compile(r"[ \t\r\f\v]+")


class PageFetchError(Exception):
    """抓取失败的稳定原因码，`code` 直接进 `fetch_guide.failed[].reason`。"""

    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message
        super().__init__(message)


@dataclass
class PageDocument:
    """归一化后的网页正文，供知识库分块消费。"""

    url: str
    final_url: str
    title: str
    body: str
    published_at: str | None = None
    author: str | None = None
    tags: list[str] = field(default_factory=list)
    comment_count: int = 0
    comment_total: int | None = None
    engine: str = "html"
    note_id: str | None = None


# --------------------------------------------------------------------------
# SSRF（从 guide_fetcher 迁来；guide_fetcher 继续 re-export 兼容旧测试）
# --------------------------------------------------------------------------


def _host_of(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except ValueError:
        return ""


def _unsafe_ip(address: ipaddress._BaseAddress) -> bool:
    return (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_multicast
        or address.is_unspecified
    )


def ssrf_reason(url: str) -> str | None:
    """SSRF 防护：非 http(s)、环回、私网、链路本地、元数据地址一律拒绝。"""
    try:
        parsed = urlparse(url)
    except ValueError:
        return "blocked"
    if parsed.scheme not in {"http", "https"}:
        return "blocked"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return "blocked"
    if host in {"localhost", "metadata.google.internal", "metadata"}:
        return "blocked"
    literal = host.strip("[]")
    try:
        address = ipaddress.ip_address(literal)
    except ValueError:
        address = None
    if address is not None:
        return "blocked" if _unsafe_ip(address) else None
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return "not_found"
    for info in infos:
        try:
            resolved = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        if _unsafe_ip(resolved):
            return "blocked"
    return None


# --------------------------------------------------------------------------
# 小工具
# --------------------------------------------------------------------------


def is_xhs(url: str) -> bool:
    host = _host_of(url)
    return any(host == item or host.endswith("." + item) for item in XHS_HOSTS)


def xhs_note_id(url: str) -> str | None:
    match = XHS_NOTE_PATH_RE.search(urlparse(url).path or "")
    return match.group(1).lower() if match else None


def xhs_link_issue(url: str) -> str | None:
    """小红书链接的确定性前置检查：裸链缺 xsec_token 时不必发请求。"""
    if not is_xhs(url):
        return None
    if any(_host_of(url).endswith(item) for item in XHS_SHORT_HOSTS):
        return None
    if not xhs_note_id(url):
        return None
    if parse_qs(urlparse(url).query or "").get("xsec_token"):
        return None
    return "missing_token"


def _clean(text: Any, *, keep_newlines: bool = True) -> str:
    value = html.unescape(str(text or ""))
    value = value.replace("\u00a0", " ").replace("\u200b", "")
    value = WS_RE.sub(" ", value)
    if keep_newlines:
        lines = [line.strip() for line in value.splitlines()]
        value = "\n".join(line for line in lines if line)
    else:
        value = value.replace("\n", " ")
        value = re.sub(r" {2,}", " ", value)
    return value.strip()


def _ms_to_date(value: Any) -> str | None:
    try:
        ms = int(value)
    except (TypeError, ValueError):
        return None
    if ms <= 0:
        return None
    try:
        return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return None


def _meta_map(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for tag in META_RE.findall(raw):
        attrs = {
            key.lower(): value.strip("\"'")
            for key, value in ATTR_RE.findall(tag)
        }
        key = attrs.get("property") or attrs.get("name")
        if key and "content" in attrs:
            out[key.lower()] = html.unescape(attrs["content"])
    return out


def _json_ld(raw: str) -> dict[str, Any]:
    for match in LD_RE.finditer(raw):
        try:
            data = json.loads(match.group(1))
        except (json.JSONDecodeError, TypeError):
            continue
        items = data if isinstance(data, list) else [data]
        for item in items:
            if isinstance(item, dict):
                return item
    return {}


def _initial_state(raw: str) -> dict[str, Any] | None:
    match = STATE_RE.search(raw)
    if not match:
        return None
    text = re.sub(r"\bundefined\b", "null", match.group(1))
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        try:
            value, _ = json.JSONDecoder().raw_decode(text)
        except json.JSONDecodeError:
            return None
    return value if isinstance(value, dict) else None


def _title(raw: str) -> str:
    match = TITLE_RE.search(raw)
    return _clean(match.group(1)) if match else ""


def _strip_xhs_suffix(title: str) -> str:
    return re.sub(r"\s*-\s*小红书\s*$", "", title or "").strip()


def _html_to_text(raw: str) -> str:
    cleaned = SCRIPT_RE.sub(" ", raw or "")
    article = re.search(r"(?is)<article\b[^>]*>(.*?)</article>", cleaned)
    main = re.search(r"(?is)<main\b[^>]*>(.*?)</main>", cleaned)
    body = re.search(r"(?is)<body\b[^>]*>(.*?)</body>", cleaned)
    chunk = article or main or body
    text = TAG_RE.sub("\n", chunk.group(1) if chunk else cleaned)
    text = html.unescape(text)
    lines = [_clean(line, keep_newlines=False) for line in text.splitlines()]
    return "\n".join(line for line in lines if line)


#: 评论区里明显没有信息量的占位文本。
NOISE_COMMENTS = {"ai回复已生成", "已生成", "回复已生成", "。"}


def _format_comments(comments: Any) -> list[str]:
    if isinstance(comments, dict):
        comments = comments.get("list") or comments.get("comments") or []
    if not isinstance(comments, list):
        return []
    lines: list[str] = []
    used = 0
    for comment in comments[:MAX_TOP_COMMENTS]:
        if not isinstance(comment, dict):
            continue
        content = _clean(comment.get("content"), keep_newlines=False)
        if not content or content in NOISE_COMMENTS:
            continue
        like = comment.get("likeCount")
        location = _clean(comment.get("ipLocation"), keep_newlines=False)
        meta = "（" + " · ".join(
            part
            for part in (
                f"赞 {like}" if like not in (None, "", 0, "0") else "",
                location,
            )
            if part
        ) + "）"
        line = f"- {content}{meta if meta != '（）' else ''}"
        if used + len(line) > MAX_COMMENT_CHARS:
            break
        lines.append(line)
        used += len(line)
        subs = comment.get("subComments")
        if isinstance(subs, list):
            for sub in subs[:MAX_SUB_COMMENTS]:
                if not isinstance(sub, dict):
                    continue
                sub_content = _clean(sub.get("content"), keep_newlines=False)
                if not sub_content or sub_content in NOISE_COMMENTS:
                    continue
                sub_line = f"  - 回复：{sub_content}"
                if used + len(sub_line) > MAX_COMMENT_CHARS:
                    break
                lines.append(sub_line)
                used += len(sub_line)
    return lines


def _xhs_from_state(
    state: dict[str, Any], note_id: str | None
) -> tuple[dict[str, Any], list[Any], str] | None:
    """从 SSR 里取（笔记, 评论, 引擎）。移动端与桌面端两种结构都认。"""
    note_store = state.get("noteData")
    if isinstance(note_store, dict):
        data = note_store.get("data")
        if isinstance(data, dict):
            note = data.get("noteData")
            if isinstance(note, dict) and (note.get("title") or note.get("desc")):
                comment_data = data.get("commentData")
                comments = (
                    comment_data.get("comments")
                    if isinstance(comment_data, dict)
                    else []
                )
                return note, comments if isinstance(comments, list) else [], "xhs_mobile"

    note_store = state.get("note")
    if isinstance(note_store, dict):
        note_map = note_store.get("noteDetailMap")
        if isinstance(note_map, dict):
            entry = note_map.get(note_id or "") if note_id else None
            if not isinstance(entry, dict):
                entry = next(
                    (item for item in note_map.values() if isinstance(item, dict)),
                    None,
                )
            if isinstance(entry, dict):
                note = entry.get("note")
                if isinstance(note, dict) and (note.get("title") or note.get("desc")):
                    comments = entry.get("comments")
                    if isinstance(comments, dict):
                        comments = (
                            comments.get("list")
                            or comments.get("comments")
                            or []
                        )
                    return note, comments if isinstance(comments, list) else [], "xhs_desktop"
    return None


def _xhs_document(
    raw: str, url: str, final_url: str, note_id: str | None
) -> PageDocument:
    meta = _meta_map(raw)
    ld = _json_ld(raw)
    state = _initial_state(raw)
    parsed = _xhs_from_state(state, note_id) if state else None

    if parsed is None:
        title = _strip_xhs_suffix(meta.get("og:title") or _title(raw))
        desc = _clean(meta.get("description") or meta.get("og:description") or ld.get("description"))
        if "你访问的页面不见了" in raw or "当前笔记暂时无法浏览" in raw:
            raise PageFetchError(
                "expired_token",
                "小红书返回「笔记暂时无法浏览」：分享链接可能已过期，请重新分享或粘贴正文",
            )
        generic_title = title in {
            "",
            "小红书",
            "小红书 - 你的生活兴趣社区",
            "小红书 - 你的生活指南",
        }
        generic_desc = any(
            marker in desc
            for marker in ("你的生活兴趣社区", "你的生活指南", "3 亿人", "小红书是一个")
        )
        if generic_title or generic_desc or ("登录" in raw and not desc):
            raise PageFetchError(
                "login_required",
                "小红书要求登录：请用 App/网页的「分享 → 复制链接」重新发一条带 xsec_token 的链接",
            )
        if not desc or len(desc) < 20:
            raise PageFetchError(
                "not_found",
                "没在页面里找到小红书笔记正文：链接可能失效或页面结构已变化，请粘贴正文",
            )
        # SSR 结构变了但 meta 有正文：降级用 meta，仍然可用。
        tags = [
            item.strip()
            for item in (meta.get("keywords") or "").split(",")
            if item.strip()
        ]
        body = desc
        if tags:
            body += "\n\n标签：" + "、".join(tags[:12])
        return PageDocument(
            url=url,
            final_url=final_url,
            title=title or "小红书笔记",
            body=body,
            author=(ld.get("author") or {}).get("name") if isinstance(ld.get("author"), dict) else None,
            tags=tags,
            engine="xhs_meta",
            note_id=note_id,
        )

    note, comments, engine = parsed
    title = _clean(note.get("title") or meta.get("og:title") or _title(raw))
    title = _strip_xhs_suffix(title) or "小红书笔记"
    desc = _clean(note.get("desc") or meta.get("description") or "")
    if not desc and not title:
        raise PageFetchError("not_found", "小红书笔记没有可读正文")

    tags: list[str] = []
    tag_list = note.get("tagList")
    if isinstance(tag_list, list):
        for item in tag_list:
            if isinstance(item, dict) and item.get("name"):
                tags.append(_clean(item.get("name"), keep_newlines=False))
    if not tags:
        tags = [
            item.strip()
            for item in (meta.get("keywords") or "").split(",")
            if item.strip()
        ]

    author = None
    user = note.get("user")
    if isinstance(user, dict):
        author = _clean(user.get("nickname") or user.get("nickName"), keep_newlines=False) or None
    if not author and isinstance(ld.get("author"), dict):
        author = _clean(ld["author"].get("name"), keep_newlines=False) or None

    published_at = _ms_to_date(note.get("time"))
    if not published_at:
        published = ld.get("datePublished") or meta.get("article:published_time")
        if isinstance(published, str) and len(published) >= 10:
            published_at = published[:10]

    comment_lines = _format_comments(comments)
    top_level = [
        item
        for item in (comments if isinstance(comments, list) else [])
        if isinstance(item, dict) and _clean(item.get("content"), keep_newlines=False)
    ]
    comment_count = min(len(top_level), MAX_TOP_COMMENTS)
    comment_total = None
    interact = note.get("interactInfo")
    if isinstance(interact, dict):
        try:
            comment_total = int(interact.get("commentCount"))
        except (TypeError, ValueError):
            comment_total = None
    body = desc or title
    if tags and not any(f"#{tag}" in desc for tag in tags[:5] if tag):
        body += "\n\n标签：" + "、".join(tags[:12])
    if comment_lines:
        total_note = f"，共 {comment_total} 条" if comment_total else ""
        body += (
            f"\n\n## 评论区（首屏 {comment_count} 条{total_note}，含回复）\n"
            + "\n".join(comment_lines)
        )

    return PageDocument(
        url=url,
        final_url=final_url,
        title=title[:200],
        body=body[:MAX_BODY_CHARS],
        published_at=published_at,
        author=author,
        tags=tags[:12],
        comment_count=comment_count,
        comment_total=comment_total,
        engine=engine,
        note_id=note_id,
    )


def _generic_document(raw: str, url: str, final_url: str) -> PageDocument:
    meta = _meta_map(raw)
    ld = _json_ld(raw)
    title = _clean(meta.get("og:title") or meta.get("title") or _title(raw))
    body = _html_to_text(raw)
    description = _clean(meta.get("description") or meta.get("og:description") or "")
    if description and description not in body:
        body = f"{description}\n\n{body}"
    if len(body) < 20:
        raise PageFetchError("not_found", "页面没有可读正文（可能需要登录或由 JS 渲染）")
    published = ld.get("datePublished") or meta.get("article:published_time")
    published_at = published[:10] if isinstance(published, str) and len(published) >= 10 else None
    author = None
    if isinstance(ld.get("author"), dict):
        author = _clean(ld["author"].get("name"), keep_newlines=False) or None
    return PageDocument(
        url=url,
        final_url=final_url,
        title=(title or final_url)[:200],
        body=body[:MAX_BODY_CHARS],
        published_at=published_at,
        author=author,
        engine="html",
    )


def parse_page(original_url: str, final_url: str, raw: str) -> PageDocument:
    """纯函数入口：把已抓到的 HTML 归一化成 PageDocument（测试直接复用）。"""
    path = (urlparse(final_url).path or "").lower()
    if "/login" in path:
        raise PageFetchError(
            "login_required",
            "页面跳到了登录页：链接可能已过期或需要登录，请重新分享（带 xsec_token）或粘贴正文",
        )
    if is_xhs(original_url) or is_xhs(final_url):
        if "/404" in path or "error_code=300031" in final_url:
            raise PageFetchError(
                "expired_token",
                "小红书返回 404：分享链接可能已过期，请重新分享或粘贴正文",
            )
        return _xhs_document(raw, original_url, final_url, xhs_note_id(final_url) or xhs_note_id(original_url))
    return _generic_document(raw, original_url, final_url)


class PageFetcher:
    """无状态页面读取器。单实例可并发；同域名请求串行并留间隔。"""

    def __init__(self, settings: Settings):
        self.settings = settings
        self._host_locks: dict[str, asyncio.Lock] = {}
        self._last_request: dict[str, float] = {}

    async def fetch(self, url: str) -> PageDocument:
        reason = ssrf_reason(url)
        if reason == "blocked":
            raise PageFetchError(
                "blocked", "链接指向内网/环回/元数据地址，出于安全策略拒绝抓取"
            )
        if reason == "not_found":
            raise PageFetchError("not_found", "链接域名无法解析")
        issue = xhs_link_issue(url)
        if issue == "missing_token":
            raise PageFetchError(
                "missing_token",
                "这条小红书链接缺少 xsec_token：请在 App 里「分享 → 复制链接」后重新发送",
            )

        current = url
        timeout = httpx.Timeout(
            self.settings.guide_fetch_per_url_timeout_seconds, connect=10.0
        )
        async with httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            trust_env=self.settings.http_trust_env,
        ) as client:
            for _ in range(MAX_REDIRECTS + 1):
                await self._throttle(current)
                try:
                    async with client.stream(
                        "GET", current, headers=self._headers(current)
                    ) as response:
                        if response.status_code in {301, 302, 303, 307, 308}:
                            location = response.headers.get("location")
                            if not location:
                                raise PageFetchError(
                                    "http_error",
                                    f"HTTP {response.status_code} 缺少 Location 头",
                                )
                            nxt = urljoin(current, location)
                            hop_reason = ssrf_reason(nxt)
                            if hop_reason == "blocked":
                                raise PageFetchError(
                                    "blocked",
                                    "重定向目标指向内网/环回地址，已拒绝",
                                )
                            if hop_reason == "not_found":
                                raise PageFetchError("not_found", "重定向目标域名无法解析")
                            if xhs_link_issue(nxt) == "missing_token":
                                raise PageFetchError(
                                    "missing_token",
                                    "跳转后的链接缺少 xsec_token，请重新分享链接",
                                )
                            current = nxt
                            continue
                        if response.status_code >= 400:
                            code = (
                                "not_found"
                                if response.status_code in {404, 410}
                                else "http_error"
                            )
                            raise PageFetchError(
                                code, f"HTTP {response.status_code}"
                            )
                        content_type = (
                            response.headers.get("content-type") or ""
                        ).split(";")[0].strip().lower()
                        if content_type and not (
                            content_type.startswith("text/")
                            or content_type
                            in {"application/xhtml+xml", "application/json", "application/xml"}
                        ):
                            raise PageFetchError(
                                "unsupported", f"不支持的内容类型：{content_type}"
                            )
                        raw_bytes = await self._read_capped(response)
                        raw = raw_bytes.decode(
                            response.encoding or "utf-8", errors="replace"
                        )
                        return parse_page(url, str(response.url), raw)
                except httpx.TimeoutException as exc:
                    raise PageFetchError("timeout", "抓取超时") from exc
                except httpx.HTTPError as exc:
                    raise PageFetchError("http_error", f"请求失败：{exc}") from exc
        raise PageFetchError("redirect_loop", "重定向次数过多")

    def _headers(self, url: str) -> dict[str, str]:
        xhs = is_xhs(url)
        headers = {
            "User-Agent": MOBILE_UA if xhs else DESKTOP_UA,
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.8,text/plain;q=0.7",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
        }
        if xhs:
            headers["Referer"] = "https://www.xiaohongshu.com/"
        return headers

    async def _throttle(self, url: str) -> None:
        host = _host_of(url) or "unknown"
        lock = self._host_locks.setdefault(host, asyncio.Lock())
        interval = 1.2 if is_xhs(url) else 0.4
        async with lock:
            last = self._last_request.get(host, 0.0)
            wait = interval - (time.monotonic() - last)
            if wait > 0:
                await asyncio.sleep(wait)
            self._last_request[host] = time.monotonic()

    async def _read_capped(self, response: httpx.Response) -> bytes:
        buffer = bytearray()
        async for chunk in response.aiter_bytes():
            buffer.extend(chunk)
            if len(buffer) > MAX_RESPONSE_BYTES:
                raise PageFetchError("too_large", "页面超过 5MB，已停止读取")
        return bytes(buffer)


__all__ = [
    "PageDocument",
    "PageFetchError",
    "PageFetcher",
    "is_xhs",
    "parse_page",
    "ssrf_reason",
    "xhs_link_issue",
    "xhs_note_id",
]
