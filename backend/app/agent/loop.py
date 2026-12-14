"""Hand-written agent loop.

No LangGraph / Agents SDK: the loop is "call model -> execute tools -> feed
results back" plus the boundary rules from docs §4 (read concurrency, write
serialization, validator result folded into tool_result, SSE emission, context
trimming, ask_user parsing).
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import time
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any, AsyncIterator

from pydantic import ValidationError

from app.agent.prompts import SYSTEM_PROMPT, scope_hint
from app.agent.routing import Intent, RoutingDecision, ToolRouter
from app.config import Settings
from app.core.validator import validate_and_derive
from app.db import Database
from app.llm.providers import ProviderError, ProviderResponse, build_provider
from app.schemas.api import ChatRequest, ModelSelection
from app.schemas.events import EventType, SseEvent
from app.schemas.plan import AskUser, DayStatus, PlanFlow, Trip, TripStatus
from app.schemas.preview import PreviewStop, RoutePreview
from app.schemas.tools import DraftItineraryArgs, ToolCall, ToolError, ToolName, ToolOutcome
from app.services.fact_enrichment import FactEnricher
from app.services.guide_fetcher import extract_urls
from app.services.route_preview import (
    RoutePreviewError,
    build_route_preview,
    preview_summary,
)
from app.services.source_registry import collect_trip_refs
from app.services.system_events import system_message
from app.services.pending_patch import destructive_reason, touched_day_indexes
from app.services.plan_service import PlanService, PlanWriteResult
from app.services.route_enricher import changed_legs, derive_legs
from app.services.user_profile import UserProfileStore
from app.tools.registry import ToolRegistry, WRITE

#: 生成对话内 UI（不写 Trip）的工具：由 loop 统一执行并补发专用 SSE 事件。
PREVIEW_TOOLS = {ToolName.PREVIEW_ROUTES}

logger = logging.getLogger("trace.agent")

ASK_RE = re.compile(r"<ask_user>\s*(\{.*?\})\s*</ask_user>", re.S)
#: 模型偶尔忘写 </ask_user>：从开标签开始抓，再用平衡括号解析
ASK_OPEN_RE = re.compile(r"<ask_user>\s*(\{.*)", re.S)
#: 把整块（完整块或残缺块）从正文里摘掉，避免把 JSON 漏给用户
ASK_STRIP_RE = re.compile(r"<ask_user>.*?(?:</ask_user>|$)", re.S)

#: 中断续写（F4-v2）：同一回合从最后一条消息继续，不重复已完成步骤
_CONTINUATION_PROMPT = (
    "继续上次被中断的内容，从断点接着写。已经完成的检索、已经写过的段落不要重复；"
    "如果上次停在一句话中间，从那里接上。"
)

#: 模型可能用的字段别名（实测 DeepSeek 会写 q / chips / text / type）
_QUESTION_KEYS = ("question", "q", "title", "text", "label", "prompt")
_OPTION_LIST_KEYS = ("options", "chips", "choices", "items", "answers")
_OPTION_LABEL_KEYS = ("label", "text", "name", "value", "title")
_OPTION_ID_KEYS = ("id", "key", "value")
_OPTION_HINT_KEYS = ("note_hint", "hint", "placeholder", "note")
_MULTI_KEYS = ("multi", "multiple", "allow_multi", "multi_select")
_MULTI_TYPE_VALUES = {"multi", "multiple", "multi_select", "checkbox"}

#: 选择器推断：模型没写 input 时，按题面判断该用城市/日期选择器
_INPUT_VALUES = {"chips", "city", "date"}
_CITY_HINTS = ("城市", "出发地", "出发城市", "从哪里出发", "从哪出发", "哪座城市")
_DATE_HINTS = ("什么时候", "日期", "哪几天", "几号", "时间段", "出发日", "返程日")


def _now_hm() -> str:
    return datetime.now().strftime("%H:%M")


_BRIEF_URL_RE = re.compile(r"https?://[^\s<>\"'）)\]】》，。；：！？、]+", re.I)
_BRIEF_MARKERS = (
    re.compile(r"\d{1,2}\s*[月号日]|[一二三四五六七八九十]{1,2}\s*月|五一|十一|国庆|春节|元旦|端午|中秋|周末|假期|\d{1,2}[./-]\d{1,2}"),
    re.compile(r"\d+\s*个?\s*[人位]|[一二三四五六七八九十两]\s*个?\s*[人位]|一家|两口|带(?:爸|妈|孩子|老人)|情侣|朋友|同事"),
    re.compile(r"\d+\s*天|\d+\s*晚|[一二三四五六七八九十]\s*[天日]|几日|几天"),
    re.compile(r"从[^，。；\s]{1,12}(?:出发|走)|出发地|出发城市"),
    re.compile(r"自驾|包车|高铁|动车|火车|飞机|跟团|公共交通|拼车|租车"),
    re.compile(r"不吃|忌口|素食|清真|忌[^，。；\s]{1,6}"),
)


def has_detailed_brief(text: str) -> bool:
    """用户首条消息是否已经给出较完整的需求（日期/人数/天数/出发地/交通/忌口）。

    只发链接、只写一句「帮我规划」不算；至少命中 4 类具体信息才跳过开场卡，
    直接让 agent 进入调研。这样「需求 + 链接一起发」不会被一张 7 项卡重问一遍。
    """
    raw = text or ""
    has_link = bool(_BRIEF_URL_RE.search(raw))
    clean = _BRIEF_URL_RE.sub(" ", raw)
    clean = re.sub(r"\s+", "", clean)
    if len(clean) < 8:
        return False
    hits = sum(1 for pattern in _BRIEF_MARKERS if pattern.search(clean))
    # 只有「链接 + 至少 4 类具体需求」才跳过开场卡：链接提供目的地/玩法，
    # 4 类需求足够开始调研；没链接或信息太少时仍走自适应开场卡（只问缺失项）。
    return has_link and hits >= 4


def default_opening_ask(ask_id: str | None = None) -> AskUser:
    """S0 开场提问卡（模型没给卡 / 卡格式坏掉时的服务端兜底）。

    同样是 7 项卡：用户首句已经说过的项可以在卡里改成确认题，但这张兜底卡
    保证「新建行程第一轮一定有卡」，不会直接掉进工具调用。
    """
    return AskUser(
        ask_id=ask_id or "ask_opening_" + uuid.uuid4().hex[:8],
        intro="为了排出合适的路线，先确认这几件事（都可以跳过）",
        purpose="opening",
        questions=[
            {
                "question": "几个人去？",
                "multi": False,
                "options": [
                    {"id": "p1", "label": "1 人"},
                    {"id": "p2", "label": "2 人", "note_hint": "默认按 2 人估算"},
                    {"id": "p3", "label": "3–4 人"},
                    {"id": "p5", "label": "5 人以上", "note_hint": "例如：两家人一起，4 大 2 小"},
                ],
                "note_hint": "影响门票、包车与自驾座位",
            },
            {
                "question": "什么时候去？",
                "multi": False,
                "input": "date",
                "options": [
                    {"id": "fixed", "label": "已定日期"},
                    {"id": "tbd", "label": "还没定", "note_hint": "先按淡季估算"},
                ],
                "note_hint": "影响季节性开放、机票与节假日加价",
            },
            {
                "question": "想去哪里？",
                "multi": True,
                "options": [
                    {"id": "sichuan", "label": "四川"},
                    {"id": "xinjiang", "label": "新疆"},
                    {"id": "xizang", "label": "西藏"},
                    {"id": "yunnan", "label": "云南"},
                    {"id": "qinghai", "label": "青海"},
                    {"id": "other", "label": "其他地方", "note_hint": "写城市或区域，例如：甘南"},
                ],
                "note_hint": "目的地必须拿到，其余项可以跳过",
            },
            {
                "question": "去几天？",
                "multi": False,
                "options": [
                    {"id": "d2", "label": "2 天"},
                    {"id": "d3", "label": "3 天"},
                    {"id": "d5", "label": "5 天"},
                    {"id": "d8", "label": "8 天"},
                    {"id": "other", "label": "其他天数", "note_hint": "例如：6 天"},
                ],
                "note_hint": "决定 days 的长度",
            },
            {
                "question": "从哪个城市出发？",
                "multi": False,
                "input": "city",
                "options": [
                    {"id": "cd", "label": "成都"},
                    {"id": "sh", "label": "上海"},
                    {"id": "bj", "label": "北京"},
                    {"id": "gz", "label": "广州"},
                ],
                "note_hint": "影响机票与首末日安排",
            },
            {
                "question": "主要交通形态？",
                "multi": False,
                "options": [
                    {"id": "drive", "label": "全程自驾"},
                    {"id": "flight_drive", "label": "飞机 + 当地租车"},
                    {"id": "charter", "label": "包车"},
                ],
                "note_hint": "决定路线结构与全程导航方式",
            },
            {
                "question": "同行人有什么忌口？",
                "multi": True,
                "options": [
                    {"id": "none", "label": "没有"},
                    {"id": "halal", "label": "清真"},
                    {"id": "veg", "label": "素食"},
                ],
                "note_hint": "只影响本趟，不会写进长期口味档案",
            },
        ],
        allow_note=True,
        allow_skip=True,
    )


def _ensure_tool_message_pairs(messages: list[dict[str, Any]]) -> bool:
    """保证每个 assistant.tool_calls 后面都有对应的 tool 消息。

    OpenAI 兼容接口（DeepSeek 等）在缺 tool 消息时直接 400：
    `An assistant message with 'tool_calls' must be followed by tool messages
    responding to each 'tool_call_id'`。这里做一次防御性修补：真缺了就把该
    call 视为失败补一条占位，绝不让整轮因为消息协议问题崩掉。
    """
    repaired = False
    index = 0
    while index < len(messages):
        message = messages[index]
        calls = message.get("tool_calls") if message.get("role") == "assistant" else None
        if not calls:
            index += 1
            continue
        call_ids = [str(call.get("id")) for call in calls if call.get("id")]
        cursor = index + 1
        seen: set[str] = set()
        while cursor < len(messages) and messages[cursor].get("role") == "tool":
            seen.add(str(messages[cursor].get("tool_call_id")))
            cursor += 1
        missing = [call_id for call_id in call_ids if call_id not in seen]
        if missing:
            repaired = True
            logger.warning("assistant tool_calls 缺少 tool 消息，已补失败占位：%s", missing)
            placeholders = [
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": json.dumps(
                        {
                            "ok": False,
                            "error": "tool_result_missing",
                            "message": "工具结果缺失，按失败处理；不要假设该工具已成功。",
                        },
                        ensure_ascii=False,
                    ),
                }
                for call_id in missing
            ]
            messages[cursor:cursor] = placeholders
            cursor += len(placeholders)
        index = cursor
    return repaired


# --------------------------------------------------------------------------
# ask_user 解析（模型输出不可靠，这里做归一化而不是严格拒绝）
# --------------------------------------------------------------------------


def _first_value(source: dict[str, Any], keys: tuple[str, ...], *, text_only: bool = False):
    for key in keys:
        value = source.get(key)
        if text_only:
            if isinstance(value, str) and value.strip():
                return value.strip()
        elif value not in (None, "", [], {}):
            return value
    return None


def parse_ask_block(text: str) -> tuple[AskUser | None, str | None, bool]:
    """返回 `(提问卡, 失败原因, 是否出现过 <ask_user> 块)`。

    模型实测会写 `q` / `chips` / 字符串选项，直接 `model_validate` 会整块失败。
    这里先归一化成 AskUser 的字段，再交给 Pydantic 校验。
    """
    raw_text = text or ""
    match = ASK_RE.search(raw_text) or ASK_OPEN_RE.search(raw_text)
    if not match:
        return None, None, False
    raw = match.group(1)
    data = _parse_json_block(raw)
    if data is None:
        return None, "json", True
    payload = _normalize_ask_payload(data)
    if payload is None:
        return None, "schema", True
    if not payload.get("ask_id"):
        # 每次解析都生成新 ID：同一段 ask 块重发时不能被旧答案误标「已回答」
        payload["ask_id"] = "ask_" + uuid.uuid4().hex[:8]
    try:
        return AskUser.model_validate(payload), None, True
    except ValidationError as exc:
        return None, f"validate: {exc.errors()[0] if exc.errors() else exc}", True


def _normalize_ask_payload(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    for wrapper in ("ask_user", "card", "ask"):
        if isinstance(data.get(wrapper), dict):
            data = data[wrapper]
            break
    questions_raw = data.get("questions")
    if isinstance(questions_raw, dict):
        questions_raw = [v for v in questions_raw.values() if isinstance(v, dict)]
    if not isinstance(questions_raw, list) or not questions_raw:
        return None

    questions: list[dict[str, Any]] = []
    for raw in questions_raw:
        if isinstance(raw, str):
            raw = {"question": raw}
        if not isinstance(raw, dict):
            continue
        title = _first_value(raw, _QUESTION_KEYS, text_only=True)
        if not title:
            continue
        multi = bool(_first_value(raw, _MULTI_KEYS))
        qtype = _first_value(raw, ("type",), text_only=True)
        if qtype and qtype.strip().lower() in _MULTI_TYPE_VALUES:
            multi = True
        raw_input = (
            _first_value(raw, ("input", "input_type", "widget", "control"), text_only=True) or ""
        ).lower()
        input_type = raw_input if raw_input in _INPUT_VALUES else _infer_input(title)
        questions.append(
            {
                "question": title[:120],
                "multi": multi,
                "options": _normalize_options(_first_value(raw, _OPTION_LIST_KEYS)),
                "note_hint": (_first_value(raw, _OPTION_HINT_KEYS, text_only=True) or None),
                "input": input_type,
            }
        )
    if not questions:
        return None

    def _flag(key: str, default: bool) -> bool:
        if key not in data:
            return default
        return bool(data.get(key))

    intro = _first_value(data, ("intro", "description", "summary"), text_only=True)
    purpose = (_first_value(data, ("purpose", "kind"), text_only=True) or "").lower()
    if purpose not in {
        "opening",
        "outline",
        "conflict",
        "skeleton",
        "spots",
        "spots_lock",
        "other",
    }:
        purpose = _infer_purpose(intro or "", questions)
    return {
        "ask_id": _first_value(data, ("ask_id", "id"), text_only=True),
        "intro": intro[:300] if intro else None,
        "purpose": purpose,
        "questions": questions,
        "allow_note": _flag("allow_note", True),
        "allow_skip": _flag("allow_skip", True),
    }


def _infer_purpose(intro: str, questions: list[dict[str, Any]]) -> str:
    """模型没写 purpose 时按内容推断，保证「方案确认卡」的门禁不会被绕过。

    注意开场卡的 intro 往往也写着「为了排出合适的路线」，所以先按题目数量与题面
    判断开场卡，再看是不是「一条单选题 + 方案名选项」的方案确认卡。
    """
    titles = " ".join(str(question.get("question") or "") for question in questions)
    if len(questions) >= 3 or any(
        key in titles for key in ("几个人", "什么时候", "城市", "交通", "忌口", "几天")
    ):
        return "opening"
    labels = " ".join(
        str(option.get("label") or "")
        for question in questions
        for option in question.get("options") or []
    )
    haystack = f"{intro} {labels}"
    if "conflict" in haystack:
        return "conflict"
    if any(word in haystack for word in ("锁定", "景点清单", "同意这份清单")):
        return "spots_lock"
    if any(word in haystack for word in ("候选景点", "想去哪些", "景点选择", "勾选")):
        return "spots"
    if any(word in haystack for word in ("骨架", "分天", "过夜地", "锚点")):
        return "skeleton"
    if any(word in haystack for word in ("方案", "路线", "哪条", "怎么走", "慢线", "环线")):
        return "outline"
    return "opening"


def _infer_input(title: str) -> str:
    """城市/日期题给选择器，其余题保持 chips。

    这是兜底：模型没写 `input` 时（老提示词、别名输出）也能得到正确的控件。
    """
    text = title or ""
    if any(hint in text for hint in _CITY_HINTS):
        return "city"
    if any(hint in text for hint in _DATE_HINTS):
        return "date"
    return "chips"


def _normalize_options(raw: Any) -> list[dict[str, Any]]:
    items = raw
    if isinstance(items, dict):
        # 字典形态：key 当选项名，value 当说明（dict 则合并进选项）
        items = [
            (
                {"label": label, "note_hint": value}
                if isinstance(value, str)
                else {"label": label, **(value if isinstance(value, dict) else {})}
            )
            for label, value in items.items()
        ]
    if not isinstance(items, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(items):
        if isinstance(item, str):
            option: dict[str, Any] = {"label": item}
        elif isinstance(item, dict):
            option = item
        else:
            continue
        label = _first_value(option, _OPTION_LABEL_KEYS, text_only=True)
        if not label:
            continue
        option_id = _first_value(option, _OPTION_ID_KEYS, text_only=True) or f"o{index + 1}"
        option_id = re.sub(r"[^0-9A-Za-z_\-]", "", option_id)[:32] or f"o{index + 1}"
        while option_id in seen:
            option_id += "_"
        seen.add(option_id)
        hint = _first_value(option, _OPTION_HINT_KEYS, text_only=True)
        out.append(
            {
                "id": option_id,
                "label": label[:40],
                "note_hint": hint[:60] if hint else None,
            }
        )
    return out[:10]


def _repair_unescaped_quotes(raw: str) -> str:
    """修模型把中文引号写成 ASCII 双引号、又没转义的情况。

    线上实例：``"intro":"...先只排到"每天住哪、看哪几个点"，细节..."``。
    JSON 里这个内层 ``"`` 没转义，直接整块解析失败。启发式：
    如果字符串里的 ``"`` 后面（跳过空白）是 ``, : } ]`` 或结尾，视为收尾引号；
    否则视为正文里的引号，补上 ``\\``。
    """
    out: list[str] = []
    in_string = False
    escaped = False
    index = 0
    length = len(raw)
    while index < length:
        char = raw[index]
        if in_string:
            if escaped:
                out.append(char)
                escaped = False
            elif char == "\\":
                out.append(char)
                escaped = True
            elif char == '"':
                look = index + 1
                while look < length and raw[look] in " \t\r\n":
                    look += 1
                next_char = raw[look] if look < length else ""
                if next_char in {"", ",", ":", "}", "]", '"'}:
                    out.append('"')
                    in_string = False
                else:
                    # 正文里的引号：当成字面量，转义后继续字符串
                    out.append('\\"')
            else:
                out.append(char)
        else:
            if char == '"':
                in_string = True
            out.append(char)
        index += 1
    return "".join(out)


def _escape_newlines_and_trailing_commas(raw: str) -> str:
    """字符串里的裸换行/制表符 → 转义；对象/数组末尾多余逗号 → 去掉。"""
    out: list[str] = []
    in_string = False
    escaped = False
    for char in raw:
        if in_string:
            if escaped:
                out.append(char)
                escaped = False
            elif char == "\\":
                out.append(char)
                escaped = True
            elif char == '"':
                out.append(char)
                in_string = False
            elif char == "\n":
                out.append("\\n")
            elif char == "\r":
                out.append("\\r")
            elif char == "\t":
                out.append("\\t")
            else:
                out.append(char)
        else:
            if char == '"':
                in_string = True
            out.append(char)
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def _repair_json_text(raw: str) -> str:
    """低风险修复模型常见的非法 JSON：内层未转义引号、裸换行、尾逗号。"""
    return _escape_newlines_and_trailing_commas(_repair_unescaped_quotes(raw))


def _parse_json_block(raw: str) -> dict[str, Any] | None:
    """优先严格解析，失败再用平衡括号/围栏容错 + 低风险修复。"""
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else None
    except json.JSONDecodeError:
        pass
    from app.llm.structured import parse_json_block

    value = parse_json_block(raw)
    if value is not None:
        return value
    return parse_json_block(_repair_json_text(raw))


async def say_mock(
    agent: "AgentLoop",
    trip_id: str,
    turn_id: str,
    text: str,
    recorder: "TurnRecorder",
    empty_ok: bool = False,
) -> SseEvent:
    """Mock 回合里发一条 assistant 消息（同时记进 messages）。"""
    if not text and not empty_ok:
        raise ValueError("mock message 不能为空")
    payload: dict[str, Any] = {
        "role": "assistant",
        "text": text,
        "at": _now_hm(),
        "model": "Mock · Trace Planner",
    }
    event = await agent._emit(trip_id, turn_id, EventType.MESSAGE, payload)
    recorder.messages.append({"role": "assistant", "content": text})
    return event


class TurnRecorder:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []
        self.tool_calls: list[dict[str, Any]] = []
        self.tool_results: list[dict[str, Any]] = []
        self.final_trip: Trip | None = None


class AgentLoop:
    def __init__(self, settings: Settings, db: Database, registry: ToolRegistry):
        self.settings = settings
        self.db = db
        self.registry = registry
        # 写作管线和工具共用同一份来源登记簿（01 §9.1、02 §5）
        self.sources = registry.sources
        self.plans = PlanService(settings, db, self.sources)
        self.router = ToolRouter(settings, registry)
        # 字段级事实由代码并行补齐（02 §2.6 第 3 步）
        self.enricher = FactEnricher(settings, registry)
        # 长期口味档案（docs/07 §7）：无状态、每次读文件，注入 system 让模型不必再问
        self.profile = UserProfileStore(settings)
        # trip 级知识库与攻略抓取（03 §2/§7）：主 Agent 与子 Agent 共用一份
        self.knowledge = registry.knowledge
        self.guide_fetcher = registry.guide_fetcher
        self._locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)

    # ------------------------------------------------------------------
    # public streaming entry
    # ------------------------------------------------------------------
    async def stream(self, trip: Trip, request: ChatRequest) -> AsyncIterator[SseEvent]:
        lock = self._locks[trip.trip_id]
        if lock.locked():
            # A second write turn on the same trip would race the plan document.
            yield SseEvent(
                seq=0,
                type=EventType.MESSAGE,
                payload={
                    "role": "assistant",
                    "text": "上一条消息还在处理中，请等它完成再发送。",
                    "at": _now_hm(),
                    "error": True,
                },
                trip_id=trip.trip_id,
            )
            return
        async with lock:
            async for event in self._stream(trip, request):
                yield event

    async def resume(self, trip: Trip, turn: dict[str, Any]) -> AsyncIterator[SseEvent]:
        """续写一个被中断的回合（F4-v2）：沿用同一 turn_id 与已记录消息。"""
        lock = self._locks[trip.trip_id]
        if lock.locked():
            yield SseEvent(
                seq=0,
                type=EventType.MESSAGE,
                payload={
                    "role": "assistant",
                    "text": "上一条消息还在处理中，请等它完成再继续。",
                    "at": _now_hm(),
                    "error": True,
                },
                trip_id=trip.trip_id,
            )
            return
        async with lock:
            model: ModelSelection | None = None
            label = str(turn.get("model") or "")
            if "/" in label:
                provider, name = label.split("/", 1)
                if provider and name:
                    model = ModelSelection(provider=provider, model=name)
            request = ChatRequest(
                content=_CONTINUATION_PROMPT,
                model=model,
                origin="system",
            )
            async for event in self._stream(trip, request, resume_turn=turn):
                yield event

    # ------------------------------------------------------------------
    # event emitter
    # ------------------------------------------------------------------
    def _partial_event(
        self, trip_id: str, turn_id: str, text: str, message_id: str
    ) -> SseEvent:
        """V2：流式 token 事件（EventType.TOKEN），不落库（seq=0）。

        带 turn_id + message_id；完整 message 到达后替换流式气泡。
        前端 applyEvent 把 payload.text 累加到当前流式缓冲。
        """
        return SseEvent(
            seq=0,
            type=EventType.TOKEN,
            payload={
                "role": "assistant",
                "text": text,
                "partial": True,
                "message_id": message_id,
            },
            trip_id=trip_id,
            turn_id=turn_id,
        )

    async def _emit(
        self, trip_id: str, turn_id: str, etype: EventType, payload: dict[str, Any]
    ) -> SseEvent:
        seq = await self.db.reserve_seq(trip_id)
        event = SseEvent(
            seq=seq,
            type=etype,
            payload=payload,
            trip_id=trip_id,
            turn_id=turn_id,
        )
        await self.db.append_event(turn_id, event)
        return event

    # ------------------------------------------------------------------
    # core stream
    # ------------------------------------------------------------------
    async def _stream(
        self,
        trip: Trip,
        request: ChatRequest,
        resume_turn: dict[str, Any] | None = None,
    ) -> AsyncIterator[SseEvent]:
        turns = await self.db.list_turns(trip.trip_id)
        resuming = resume_turn is not None
        if resuming:
            # 续写沿用原 turn_id 与已记录消息；不新建回合、不重复用户事件
            turn_id = str(resume_turn["turn_id"])
            turn_no = int(resume_turn.get("seq") or len(turns) + 1)
            model_sel = request.model or ModelSelection(
                provider=self.settings.default_provider,
                model=self.settings.default_model,
            )
            model_label = str(resume_turn.get("model") or f"{model_sel.provider}/{model_sel.model}")
            recorder = TurnRecorder()
            recorder.messages = list(resume_turn.get("messages") or [])
        else:
            turn_no = len(turns) + 1
            model_sel = request.model or ModelSelection(
                provider=self.settings.default_provider,
                model=self.settings.default_model,
            )
            model_label = f"{model_sel.provider}/{model_sel.model}"
            turn_id = await self.db.create_turn(trip.trip_id, model_label)
            recorder = TurnRecorder()
        current_trip = trip
        status = "done"
        error_text: str | None = None

        try:
            if resuming:
                # 续写：不重复用户事件，也不重跑已经完成的状态迁移
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.THINKING,
                    {"text": "继续上次被中断的生成…", "done": False},
                )
            else:
                # user event (hidden when it is just the answer to an ask_user card)
                ctx = [t.model_dump() for t in request.context_tags]
                user_payload: dict[str, Any] = {
                    "role": "user",
                    "text": request.content,
                    "at": _now_hm(),
                    "context_tags": ctx,
                }
                if request.origin == "system":
                    user_payload["origin"] = "system"
                if request.ask_answers or request.ask_id:
                    user_payload.update(
                        {
                            "hidden": True,
                            "answer_to": request.ask_id,
                            "answers": [a.model_dump() for a in request.ask_answers],
                        }
                    )
                yield await self._emit(trip.trip_id, turn_id, EventType.MESSAGE, user_payload)
                recorder.messages.append({"role": "user", "content": request.content})

                # S1.5 景点确认（progressive-plan 06）：先记录用户在候选卡上的结构化选择，
                # 再识别「锁定清单」卡。两步都是纯服务端状态迁移，不经过模型。
                selected_trip, spot_events = await self._maybe_record_spot_selection(
                    current_trip, turn_id, request
                )
                if selected_trip is not current_trip:
                    current_trip = selected_trip
                    recorder.final_trip = selected_trip
                    for spot_event in spot_events:
                        yield spot_event
                locked_trip, lock_events = await self._maybe_confirm_spots(
                    current_trip, turn_id, request
                )
                if locked_trip is not current_trip:
                    current_trip = locked_trip
                    recorder.final_trip = locked_trip
                    for lock_event in lock_events:
                        yield lock_event

                # S3 骨架确认（01 §3.2）：用户点「可以，开始细化」= 服务端置
                # skeleton_confirmed，不经过模型。放在最前面，保证同一回合就能开始细化。
                confirmed_trip, skeleton_events = await self._maybe_confirm_skeleton(
                    current_trip, turn_id, request
                )
                if confirmed_trip is not current_trip:
                    current_trip = confirmed_trip
                    recorder.final_trip = confirmed_trip
                    for skeleton_event in skeleton_events:
                        yield skeleton_event

            # 攻略链接预扫描（03 §7）：进 agent loop 前识别 URL，异步抓取，不阻塞回合
            guide_note = ""
            if request.origin == "user":
                urls = extract_urls(request.content)
                if urls:
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.GUIDE_FETCHED,
                        {"status": "started", "urls": urls, "count": len(urls)},
                    )
                    guide_note, guide_events = await self._run_guide_fetch(
                        trip,
                        turn_id,
                        urls,
                        wait_seconds=(
                            self.settings.guide_first_turn_wait_seconds
                            if turn_no == 1 and model_sel.provider != "mock"
                            else None
                        ),
                    )
                    for guide_event in guide_events:
                        yield guide_event
                elif len(request.content) > 500:
                    guide_note, guide_events = await self._ingest_paste(
                        trip, turn_id, request.content
                    )
                    for guide_event in guide_events:
                        yield guide_event

            if model_sel.provider == "mock":
                async for event in self._stream_mock(
                    current_trip, request, turn_id, turn_no, recorder, guide_note=guide_note
                ):
                    yield event
                current_trip = recorder.final_trip or current_trip
            else:
                async for event in self._stream_llm(
                    current_trip, request, turn_id, turn_no, model_sel, recorder,
                    guide_note=guide_note,
                    resume_messages=recorder.messages if resuming else None,
                ):
                    yield event
                current_trip = recorder.final_trip or current_trip

        except asyncio.CancelledError:
            status = "cancelled"
            raise
        except Exception as exc:  # keep the stream alive with an explicit error
            status = "error"
            error_text = str(exc)
            try:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.MESSAGE,
                    {
                        "role": "assistant",
                        "text": f"本轮执行失败：{exc}",
                        "at": _now_hm(),
                        "error": True,
                    },
                )
            except Exception:
                pass
        finally:
            try:
                # qa 回合不存 plan_snapshot（docs/07 §8）：问答不写 Trip JSON，
                # 其快照必然与上一回合完全相同，是纯冗余。只有写过 plan 的回合
                # （recorder.final_trip 被设置）才存快照。
                # find_snapshot 已过滤 IS NOT NULL，版本历史天然安全。
                wrote_plan_this_turn = recorder.final_trip is not None
                await self.db.finish_turn(
                    turn_id,
                    messages=recorder.messages,
                    tool_calls=recorder.tool_calls,
                    tool_results=recorder.tool_results,
                    plan_snapshot=(
                        current_trip.model_dump(mode="json")
                        if wrote_plan_this_turn and current_trip
                        else None
                    ),
                    status=status,
                    error=error_text,
                )
            except Exception:
                pass

    # ==================================================================
    # real LLM loop
    # ==================================================================
    async def _stream_llm(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        model_sel: ModelSelection,
        recorder: TurnRecorder,
        guide_note: str = "",
        resume_messages: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator[SseEvent]:
        provider = build_provider(self.settings, model_sel.provider)
        # 子 Agent 跟随本回合选择（否则「演示默认 + 手动选真实模型」时派不出调研）
        self.registry.research_provider = model_sel.provider if model_sel.provider != "mock" else None
        self.registry.research_model = model_sel.model if model_sel.provider != "mock" else None
        model = model_sel.model
        # S0 新行程第一轮：先发开场提问卡，本轮工具全部关闭。
        # 否则模型很容易「先派调研再问」，用户要等几十秒还看不到卡；调研超时后
        # 还会把消息协议问题放大成整轮 400。
        opening_turn = await self._needs_opening_card(trip, request)
        history = await self._history_messages(trip.trip_id, exclude_turn=turn_id)
        messages = await self._build_messages(
            trip,
            request,
            history,
            guide_note=guide_note,
            opening_turn=opening_turn,
        )
        recorder.messages = [m for m in messages if m.get("role") != "system"]
        if resume_messages:
            # 续写：保留 system prompt，用中断回合已记录的消息作为上下文，
            # 再追加一条「从断点继续」的 user 指令（不重复原始用户消息）。
            system_messages = [m for m in messages if m.get("role") == "system"]
            tail = [m for m in resume_messages if m.get("role") != "system"]
            messages = [
                *system_messages,
                *tail,
                {"role": "user", "content": request.content},
            ]
            _ensure_tool_message_pairs(messages)
            recorder.messages = [m for m in messages if m.get("role") != "system"]
        conflict_attempts: dict[str, int] = defaultdict(int)
        current_trip = trip
        wrote_plan = False
        pending_spots_card = False
        #: S1.5 拦截 outline 卡后只拉回一次，避免模型反复违规导致死循环
        stage_correction_sent = False
        enriched = False
        degraded_noted = False
        if opening_turn:
            # 开场回合不跑 Jev（省 2.5s 延迟），也不放行任何工具。
            decision = RoutingDecision(
                intent=Intent.CLARIFY,
                allowed=set(),
                reason="新建行程的第一轮：先发 S0 开场卡，本轮不调用工具",
            )
            recorder.tool_results.append(
                {
                    "call_id": "routing_0",
                    "tool": "tool_router",
                    "ok": True,
                    "summary": "开场提问：本轮不调用工具",
                    "routing": _routing_payload(decision),
                }
            )
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.THINKING,
                {"text": "新建行程：先确认基本信息，再开始检索与规划。", "done": True},
            )
        else:
            # 调用前的工具路由（01 §2）：意图每轮一次，工具清单每步重算
            decision = await self.router.decide(
                trip=trip,
                text=request.content,
                has_answers=bool(request.ask_answers or request.ask_id),
                has_research=await self.sources.has_tool(trip.trip_id, "dispatch_research"),
            )
            recorder.tool_results.append(
                {
                    "call_id": "routing_0",
                    "tool": "tool_router",
                    "ok": True,
                    "summary": decision.describe(),
                    # 供后续标定阈值：问题文本、各工具概率、所走分支、模型版本（01 §2.3）
                    "routing": _routing_payload(decision),
                }
            )
            if decision.degraded:
                degraded_noted = True
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.THINKING,
                    {"text": decision.describe(), "done": True, "routing": _routing_payload(decision)},
                )

        async for event in self._emit_guarded(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {"text": f"使用 {provider.display_name} · {model} 规划中…", "done": False},
        ):
            yield event

        for step in range(self.settings.agent_max_steps):
            if step > 0 and not opening_turn:
                decision = await self.router.decide(
                    trip=current_trip,
                    text=request.content,
                    has_answers=bool(request.ask_answers or request.ask_id),
                    has_research=await self.sources.has_tool(current_trip.trip_id, "dispatch_research"),
                    intent_override=decision.intent,
                    tool_summary=self._tool_summary(recorder),
                )
                recorder.tool_results.append(
                    {
                        "call_id": f"routing_{step}",
                        "tool": "tool_router",
                        "ok": True,
                        "summary": decision.describe(),
                        "routing": _routing_payload(decision),
                    }
                )
                # 路由降级要在时间线里留痕（01 §2.4），只记第一次
                if decision.degraded and not degraded_noted:
                    degraded_noted = True
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.THINKING,
                        {
                            "text": decision.describe(),
                            "done": True,
                            "routing": _routing_payload(decision),
                        },
                    )
            tools = [] if opening_turn else self.registry.openai_tools(decision.allowed)
            # 协议保护：assistant.tool_calls 后必须跟齐 tool 消息，否则 DeepSeek 直接 400。
            _ensure_tool_message_pairs(messages)
            # 真流式（H19）：provider 边收边推 delta，loop 以临时 message 事件转出。
            # 不落库，最终仍以完整 message 收口；断线重放不会拿到半截 token。
            queue: asyncio.Queue[str | None] = asyncio.Queue()
            message_id = f"stream-{turn_id}-{step}"

            async def push_delta(chunk_text: str) -> None:
                if chunk_text:
                    await queue.put(chunk_text)

            # 测试替身 / 旧 provider 可能没有 on_delta：探测签名，保持向后兼容
            supports_delta = "on_delta" in inspect.signature(provider.chat).parameters

            async def run_provider() -> ProviderResponse:
                try:
                    if supports_delta:
                        return await provider.chat(
                            messages, tools, model, on_delta=push_delta
                        )
                    return await provider.chat(messages, tools, model)
                finally:
                    await queue.put(None)

            provider_task = asyncio.create_task(run_provider())
            response: ProviderResponse | None = None
            try:
                while True:
                    chunk = await queue.get()
                    if chunk is None:
                        break
                    yield self._partial_event(
                        trip.trip_id, turn_id, chunk, message_id
                    )
                response = await provider_task
            except ProviderError as exc:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.MESSAGE,
                    {
                        "role": "assistant",
                        "text": f"模型调用失败：{exc.message}",
                        "at": _now_hm(),
                        "error": True,
                    },
                )
                return
            finally:
                # 客户端断开 / 生成器提前关闭时不要留下后台 provider 任务
                if not provider_task.done():
                    provider_task.cancel()

            if response.reasoning:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.THINKING,
                    {"text": response.reasoning[:4000], "done": True},
                )

            if opening_turn and response.tool_calls:
                # 本轮工具已关闭；个别模型仍会硬吐 tool_calls，忽略它们，走兜底卡。
                logger.warning(
                    "开场回合仍返回工具调用，已忽略：%s",
                    [call.name for call in response.tool_calls],
                )
                response = ProviderResponse(
                    content=response.content or "",
                    reasoning=response.reasoning,
                    finish_reason="stop",
                )

            text = response.content or ""
            ask, ask_error, ask_found = parse_ask_block(text)
            clean_text = ASK_STRIP_RE.sub("", text).strip()
            overrode_opening_card = opening_turn and ask is not None and ask.purpose != "opening"
            if overrode_opening_card:
                # 新行程第一轮必须是 S0 信息卡；模型抢跑 outline / conflict 一律兜底。
                logger.warning("开场回合返回 %s 卡，改用开场信息卡", ask.purpose)
                ask = None
            if ask_found and ask is None and not overrode_opening_card:
                # 以前这种块会被静默吞掉：用户在界面上只看到一句「先确认几件事：」。
                # 现在记日志并给一条可操作的提示，绝不让本轮悄悄结束。
                logger.warning(
                    "ask_user 块解析失败（%s）：%s", ask_error, text[:2000]
                )
            if clean_text:
                payload = {"role": "assistant", "text": clean_text, "at": _now_hm(), "model": model}
                # progressive 流程的确认物是「当天行程卡」，不再复用老的「行程就绪」大卡
                legacy_ready = wrote_plan and trip.plan_flow != PlanFlow.PROGRESSIVE
                if legacy_ready and not response.tool_calls and ask is None:
                    payload["kind"] = "ready"
                yield await self._emit(trip.trip_id, turn_id, EventType.MESSAGE, payload)
                recorder.messages.append({"role": "assistant", "content": clean_text})

            if ask is not None:
                # S1.5 服务端硬门禁：景点清单没锁定之前，outline 卡一律不发给用户。
                # 只靠 prompt 不够（真实模型实测会跳过）；这里把模型拉回景点确认。
                blocked_outline = (
                    ask.purpose == "outline"
                    and current_trip.plan_flow == PlanFlow.PROGRESSIVE
                    and not current_trip.days
                    and not current_trip.spots_confirmed
                )
                if blocked_outline:
                    if not stage_correction_sent:
                        stage_correction_sent = True
                        logger.warning("S1.5 阶段拦截 outline 卡：先把模型拉回景点确认")
                        yield await self._emit(
                            trip.trip_id,
                            turn_id,
                            EventType.SYSTEM_MESSAGE,
                            {
                                "role": "system",
                                "origin": "system",
                                "text": (
                                    "先暂停路线方案：当前还在 S1.5 景点确认阶段，"
                                    "先把候选景点确认了再选路线。"
                                ),
                                "at": _now_hm(),
                                "kind": "stage_guard",
                            },
                        )
                        messages.append(
                            {
                                "role": "assistant",
                                "content": clean_text or "（先不展开路线方案）",
                            }
                        )
                        if current_trip.spot_candidates:
                            correction = (
                                "服务端拦截：你刚才发出了 outline 卡，但当前景点清单还没锁定。"
                                "本轮禁止再给路线方案/outline 卡。现在必须：先处理用户的景点选择与补充"
                                "（补充景点用 search_poi → propose_spots 更新完整清单），"
                                "对已选景点用 plan_route 核实关键路段，正文只讲整体取舍/顺路/时间，"
                                "最后发 ask_user(purpose=\"spots_lock\")。"
                            )
                        else:
                            correction = (
                                "服务端拦截：你刚才发出了 outline 卡，但当前还没有候选景点清单。"
                                "本轮禁止再给路线方案/outline 卡。如果还没有 dispatch_research "
                                "调研记录，先完成调研；然后调用 search_poi 拿候选景点的坐标/来源，"
                                "再调用 propose_spots 提交尽可能完整的候选（所有值得去的；按区域分组，每个带 why + "
                                "source_refs），提交后只写一两句说明并停止；服务端会自动发多选卡。"
                            )
                        messages.append({"role": "system", "content": correction})
                        continue
                    # 第二次还违规：不再空转，直接给服务端兜底卡/提示
                    spots_ask = self._build_spots_ask(current_trip)
                    if spots_ask is not None:
                        yield await self._emit_ask(trip.trip_id, turn_id, spots_ask)
                        return
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.MESSAGE,
                        {
                            "role": "assistant",
                            "text": (
                                "我需要先按片区列出候选景点，再和你确认清单；"
                                "请发一句「继续」或直接告诉我想去哪几个地方。"
                            ),
                            "at": _now_hm(),
                        },
                    )
                    return

                # 景点多选卡由服务端从结构化候选池生成：模型只写正文，
                # 不要在 tool_call 之后再抄一遍 10+ 个选项（抄错/漏项都不可控）。
                if ask.purpose == "spots":
                    spots_ask = self._build_spots_ask(current_trip)
                    if spots_ask is not None:
                        yield await self._emit_ask(trip.trip_id, turn_id, spots_ask)
                        return
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.MESSAGE,
                        {
                            "role": "assistant",
                            "text": "景点候选清单还没准备好（服务端没有候选池）。先用 propose_spots 提交候选，再让用户勾选。",
                            "at": _now_hm(),
                            "error": True,
                        },
                    )
                    return
                if ask.questions:
                    yield await self._emit_ask(trip.trip_id, turn_id, ask)
                else:
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.MESSAGE,
                        {
                            "role": "assistant",
                            "text": "提问卡生成失败（没有有效问题），请直接告诉我：几个人、什么时候去、想去哪里、去几天、从哪个城市出发、什么交通、同行人忌口。",
                            "at": _now_hm(),
                            "error": True,
                        },
                    )
                return

            if opening_turn:
                # 模型没给卡 / 给的是坏卡：服务端兜底发 7 项开场卡。
                # 新建行程的第一轮绝不能既没有卡、又直接进工具调用。
                logger.warning("开场回合没有可用提问卡，使用服务端兜底卡")
                yield await self._emit_ask(trip.trip_id, turn_id, default_opening_ask())
                return

            if ask_found and ask is None:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.MESSAGE,
                    {
                        "role": "assistant",
                        "text": self._ask_parse_fallback(current_trip),
                        "at": _now_hm(),
                        "error": True,
                    },
                )
                return

            if not response.tool_calls:
                # propose_spots 成功后由服务端补一张多选卡：模型只负责正文，
                # 选项来自当前 Trip.spot_candidates，不会漏项/错别字。
                if pending_spots_card:
                    spots_ask = self._build_spots_ask(current_trip)
                    if spots_ask is not None:
                        yield await self._emit_ask(trip.trip_id, turn_id, spots_ask)
                        return
                if not clean_text:
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.MESSAGE,
                        {
                            "role": "assistant",
                            "text": "我已经完成本轮检查，没有需要继续调用的工具。",
                            "at": _now_hm(),
                            **(
                                {"kind": "ready"}
                                if wrote_plan and trip.plan_flow != PlanFlow.PROGRESSIVE
                                else {}
                            ),
                        },
                    )
                return

            # assistant tool-call message for the next model round
            messages.append(
                {
                    "role": "assistant",
                    "content": response.content or None,
                    "tool_calls": [
                        {
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": json.dumps(call.arguments, ensure_ascii=False),
                            },
                        }
                        for call in response.tool_calls
                    ],
                }
            )

            # Emit every tool_call before dispatch. Read-only calls run
            # concurrently; writes run strictly one at a time.
            for call in response.tool_calls:
                recorder.tool_calls.append(
                    {"id": call.id, "name": call.name, "arguments": call.arguments}
                )
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.TOOL_CALL,
                    {
                        "call_id": call.id,
                        "tool": call.name,
                        "args": call.arguments,
                        "summary": self._describe_call(call.name, call.arguments),
                        "verbose": self._verbose_call(call.name, call.arguments),
                    },
                )

            reads = [
                c
                for c in response.tool_calls
                if c.name not in {w.value for w in WRITE}
                and c.name not in PREVIEW_TOOLS
            ]
            previews = [c for c in response.tool_calls if c.name in PREVIEW_TOOLS]
            writes = [c for c in response.tool_calls if c.name in {w.value for w in WRITE}]

            read_results: dict[str, ToolOutcome] = {}
            emitted_reads: set[str] = set()
            if reads:
                # 只读工具并发执行；谁先返回就先发 tool_result（不要让用户对着
                # 「正在调用工具…5 项」干等到最慢的那个复合工具结束）。
                async for stream_item in self._stream_reads(
                    reads, trip, turn_id, decision, read_results
                ):
                    kind = stream_item[0]
                    if kind == "subagent":
                        yield await self._emit(
                            trip.trip_id, turn_id, EventType.SUBAGENT, stream_item[1]
                        )
                    else:
                        call, outcome = stream_item[1], stream_item[2]
                        emitted_reads.add(call.id)
                        yield await self._emit(
                            trip.trip_id,
                            turn_id,
                            EventType.TOOL_RESULT,
                            {
                                "call_id": call.id,
                                "tool": call.name,
                                "ok": outcome.ok,
                                "summary": outcome.summary,
                                "data": outcome.data if outcome.ok else None,
                                "error": outcome.error.model_dump() if outcome.error else None,
                                "duration_ms": outcome.duration_ms,
                                "cached": outcome.cached,
                            },
                        )

            preview_results: dict[str, tuple[ToolOutcome, RoutePreview | None]] = {}
            for call in previews:
                # preview_routes 由 loop 执行：逐段 plan_route 取真实里程/几何，
                # 再把整张 route_preview 事件发到对话流（不写 Trip）。
                outcome, preview = await self._apply_preview(
                    current_trip, call, turn_id, data_source="real"
                )
                preview_results[call.id] = (outcome, preview)
                if preview is not None:
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.ROUTE_PREVIEW,
                        preview.model_dump(mode="json"),
                    )
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.TOOL_RESULT,
                    {
                        "call_id": call.id,
                        "tool": call.name,
                        "ok": outcome.ok,
                        "summary": outcome.summary,
                        "data": outcome.data,
                        "error": outcome.error.model_dump() if outcome.error else None,
                        "duration_ms": outcome.duration_ms,
                    },
                )

            write_results: dict[str, tuple[ToolOutcome, PlanWriteResult | None]] = {}
            if writes:
                if len(writes) > 1:
                    for extra in writes[1:]:
                        write_results[extra.id] = (
                            ToolOutcome(
                                ok=False,
                                tool=extra.name,
                                error=None,
                                summary="写工具必须单发串行：同一轮只允许一个写工具",
                                data={"ok": False, "error": "write_concurrency"},
                            ),
                            None,
                        )
                call = writes[0]
                pending_reason = (
                    destructive_reason(current_trip, call.arguments.get("ops") or [])
                    if call.name == ToolName.UPDATE_ITINERARY
                    else None
                )
                if pending_reason:
                    # F6-v2：破坏性变更不直接落盘，挂起等用户点「确认执行」。
                    # 普通增量编辑不走这里，保持低摩擦。
                    pending_id = "pp_" + uuid.uuid4().hex[:10]
                    ops = call.arguments.get("ops") or []
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.PENDING_PATCH,
                        {
                            "pending_id": pending_id,
                            "ops": ops,
                            "summary": call.arguments.get("summary"),
                            "reason": pending_reason,
                            "base_version": current_trip.version,
                            "day_indexes": touched_day_indexes(ops),
                            "turn_id": turn_id,
                        },
                    )
                    write_results[call.id] = (
                        ToolOutcome(
                            ok=True,
                            tool=call.name,
                            summary=f"破坏性变更已挂起：{pending_reason}，等待用户确认",
                            data={
                                "ok": True,
                                "pending": True,
                                "pending_id": pending_id,
                                "message": (
                                    "变更已挂起，尚未写入行程。用户在确认卡上点「确认执行」后"
                                    "服务端才会落盘。不要重复调用 update_itinerary，"
                                    "直接向用户说明将要发生什么、影响哪几天。"
                                ),
                            },
                        ),
                        None,
                    )
                else:
                    result = await self._apply_write(current_trip, call, request, turn_no, trigger="llm")
                    write_results[call.id] = (result.outcome, result)

            for call in response.tool_calls:
                if call.id in preview_results:
                    outcome, _preview = preview_results[call.id]
                    # tool_result 已经在处理 preview 时流式发过；这里只补协议消息
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call.id,
                            "content": json.dumps(
                                outcome.data or {}, ensure_ascii=False, default=str
                            ),
                        }
                    )
                    recorder.tool_results.append(
                        {
                            "call_id": call.id,
                            "tool": call.name,
                            "ok": outcome.ok,
                            "summary": outcome.summary,
                        }
                    )
                    continue
                if call.id in read_results:
                    outcome = read_results[call.id]
                    result_model = self.registry.slim_for_model(call.name, outcome)
                    if call.id not in emitted_reads:
                        emitted_reads.add(call.id)
                        yield await self._emit(
                            trip.trip_id,
                            turn_id,
                            EventType.TOOL_RESULT,
                            {
                                "call_id": call.id,
                                "tool": call.name,
                                "ok": outcome.ok,
                                "summary": outcome.summary,
                                "data": outcome.data if outcome.ok else None,
                                "error": outcome.error.model_dump() if outcome.error else None,
                                "duration_ms": outcome.duration_ms,
                                "cached": outcome.cached,
                            },
                        )
                    # 关键：tool_result 是否已经流式发过，只影响 UI；
                    # 下一轮 messages 里每个 tool_call_id 都必须有 tool 消息，
                    # 否则 DeepSeek 会报 insufficient tool messages 并整轮 400。
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call.id,
                            "content": json.dumps(result_model, ensure_ascii=False, default=str),
                        }
                    )
                    recorder.tool_results.append(
                        {
                            "call_id": call.id,
                            "tool": call.name,
                            "ok": outcome.ok,
                            "summary": outcome.summary,
                        }
                    )
                    continue

                outcome, plan_result = write_results.get(
                    call.id,
                    (
                        ToolOutcome(
                            ok=False,
                            tool=call.name,
                            summary="写工具未执行",
                            data={"ok": False},
                        ),
                        None,
                    ),
                )
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.TOOL_RESULT,
                    {
                        "call_id": call.id,
                        "tool": call.name,
                        "ok": outcome.ok,
                        "summary": outcome.summary,
                        "data": outcome.data,
                        "error": outcome.error.model_dump() if outcome.error else None,
                    },
                )
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call.id,
                        "content": json.dumps(outcome.data or {}, ensure_ascii=False, default=str),
                    }
                )
                recorder.tool_results.append(
                    {
                        "call_id": call.id,
                        "tool": call.name,
                        "ok": outcome.ok,
                        "summary": outcome.summary,
                    }
                )
                if plan_result is not None and plan_result.ok:
                    previous_status = current_trip.status
                    current_trip = plan_result.trip or current_trip
                    recorder.final_trip = current_trip
                    wrote_plan = True
                    if (
                        call.name == ToolName.PROPOSE_SPOTS
                        and current_trip.spot_candidates
                        and not current_trip.spots_confirmed
                    ):
                        # 候选池更新后，服务端负责补发多选卡（见下方 no tool_calls 分支）
                        pending_spots_card = True
                    if (
                        previous_status != TripStatus.COMPLETE
                        and current_trip.status == TripStatus.COMPLETE
                    ):
                        # S5 定稿（01 §7）：终验通过时留一条系统消息，前端渲染定稿卡
                        yield await system_message(
                            self.db,
                            trip.trip_id,
                            "行程定稿 ✓ 全部天已确认，终验通过",
                            kind="trip_complete",
                        )
                    patch_payload = self.plans.patch_payload(
                        plan_result,
                        self._ops_from_call(call),
                        summary_from_call(call),
                    )
                    yield await self._emit(
                        trip.trip_id, turn_id, EventType.PLAN_PATCH, patch_payload
                    )
                    async for route_event in self._emit_route_events(
                        current_trip, turn_id, patch_payload.get("changed") or {}
                    ):
                        yield route_event
                    for conflict in (plan_result.derived.conflicts if plan_result.derived else []):
                        key = f"{conflict.type}:{conflict.day_index}:{conflict.activity_id}"
                        conflict_attempts[key] += 1
                    hard = [
                        c
                        for c in (plan_result.derived.conflicts if plan_result.derived else [])
                        if c.severity.value == "error"
                    ]
                    if hard and max(conflict_attempts.values()) > 3:
                        messages.append(
                            {
                                "role": "system",
                                "content": "同一冲突已自动修 3 轮仍未通过。停止硬改，必须用 ask_user 把决定权交还用户。",
                            }
                        )

                    # 02 §2.6 第 3 步：字段级事实由代码并行补齐，不交给 LLM 猜
                    if not enriched:
                        enriched = True
                        enrichment = await self.enricher.plan_ops(
                            current_trip, trip_id=trip.trip_id, turn_id=turn_id
                        )
                        if enrichment.ok:
                            applied = await self.plans.update(
                                current_trip,
                                enrichment.ops,
                                summary="代码并行补齐字段级事实（营业时间/票务/封路）",
                                turn_seq=turn_no,
                                policy="legacy",
                            )
                            if applied.ok and applied.trip is not None:
                                current_trip = applied.trip
                                recorder.final_trip = current_trip
                                enriched_patch = self.plans.patch_payload(
                                    applied, enrichment.ops, "代码补齐字段级事实"
                                )
                                yield await self._emit(
                                    trip.trip_id,
                                    turn_id,
                                    EventType.PLAN_PATCH,
                                    enriched_patch,
                                )
                                async for route_event in self._emit_route_events(
                                    current_trip,
                                    turn_id,
                                    enriched_patch.get("changed") or {},
                                ):
                                    yield route_event
                                note = "；".join(enrichment.notes[:6])
                                yield await self._emit(
                                    trip.trip_id,
                                    turn_id,
                                    EventType.THINKING,
                                    {"text": f"字段级事实已由代码补齐：{note}", "done": True},
                                )
                                messages.append(
                                    {
                                        "role": "system",
                                        "content": (
                                            "服务端已并行调用复合工具补齐字段级事实："
                                            + note
                                            + "。这些字段已带来源，你不需要再自己写；"
                                            "未核实（clue/unverified）的字段不要在正文里当事实陈述。"
                                        ),
                                    }
                                )

            if step >= self.settings.agent_max_steps - 1:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.MESSAGE,
                    {
                        "role": "assistant",
                        "text": "本轮工具调用步数达到上限，先停在这里。你可以继续让我调整。",
                        "at": _now_hm(),
                        **(
                            {"kind": "ready"}
                            if wrote_plan and trip.plan_flow != PlanFlow.PROGRESSIVE
                            else {}
                        ),
                    },
                )

    # ------------------------------------------------------------------
    # 景点确认（progressive-plan 06 S1.5）
    # ------------------------------------------------------------------
    async def _maybe_record_spot_selection(
        self, trip: Trip, turn_id: str, request: ChatRequest
    ) -> tuple[Trip, list[SseEvent]]:
        """用户回答景点多选卡 → 服务端直接落库，不靠模型转述。"""
        if trip.spots_confirmed or not trip.spot_candidates or not request.ask_id:
            return trip, []
        asks = await self._recent_asks(trip.trip_id)
        payload = next(
            (ask for ask in reversed(asks) if ask.get("ask_id") == request.ask_id), None
        )
        if not payload or payload.get("purpose") != "spots":
            return trip, []

        selected_ids: list[str] = []
        requirements: list[str] = []
        for answer in request.ask_answers or []:
            selected_ids.extend(str(option_id) for option_id in answer.option_ids)
            for text in (answer.free_text, answer.note, answer.value):
                if text and str(text).strip():
                    requirements.append(str(text).strip())
        # 没有结构化答案时（用户直接点「跳过」并在自由输入里写）用正文兜底
        if not selected_ids and not requirements:
            text = (request.content or "").strip()
            if text.startswith("（回答提问）"):
                text = text[len("（回答提问）") :].strip()
            if text:
                requirements.append(text)
        if not selected_ids and not requirements:
            return trip, []

        result = await self.plans.record_spot_selection(
            trip, selected_ids, requirements, turn_id=request.ask_id
        )
        if not result.ok or result.trip is None or result.trip.version == trip.version:
            return trip, []
        working = result.trip
        names = [item.name for item in working.selected_spot_candidates]
        summary = f"已记录你的景点选择（{len(names)} 个）"
        if names:
            summary += "：" + "、".join(names)
        extra = working.spot_selection.requirements[-3:]
        if extra:
            summary += "；补充要求：" + "；".join(extra)
        events = [
            await self._emit(
                trip.trip_id,
                turn_id,
                EventType.PLAN_PATCH,
                self.plans.patch_payload(
                    result, [{"op": "select_spots"}], "记录景点选择"
                ),
            ),
            await self._emit(
                trip.trip_id,
                turn_id,
                EventType.SYSTEM_MESSAGE,
                {
                    "role": "system",
                    "origin": "system",
                    "text": summary,
                    "at": _now_hm(),
                    "kind": "spots_selected",
                },
            ),
        ]
        return working, events

    async def _maybe_confirm_spots(
        self, trip: Trip, turn_id: str, request: ChatRequest
    ) -> tuple[Trip, list[SseEvent]]:
        """用户点「同意，锁定清单」→ 服务端写 spots_confirmed + must_go。"""
        if trip.spots_confirmed or not trip.spot_candidates or not request.ask_id:
            return trip, []
        asks = await self._recent_asks(trip.trip_id)
        payload = next(
            (ask for ask in reversed(asks) if ask.get("ask_id") == request.ask_id), None
        )
        if not payload or payload.get("purpose") != "spots_lock":
            return trip, []

        options = {
            str(option.get("id")): str(option.get("label") or "")
            for question in payload.get("questions") or []
            for option in question.get("options") or []
        }
        labels: list[str] = []
        for answer in request.ask_answers or []:
            labels.extend(options.get(str(option_id), "") for option_id in answer.option_ids)
        if any(("调整" in label or "再改" in label or "重选" in label) for label in labels):
            return trip, []
        explicit_yes = any(
            ("同意" in label or "锁定" in label or "可以" in label)
            for label in labels
        )
        blob = " ".join(
            [request.content, *labels]
            + [answer.note or "" for answer in request.ask_answers or []]
            + [answer.free_text or "" for answer in request.ask_answers or []]
        )
        negative = any(
            word in blob
            for word in (
                "调整",
                "改清单",
                "重选",
                "换一批",
                "不同意",
                "不满意",
                "再看",
                "去掉",
                "删",
                "换成",
                "不要",
                "不想",
                "别去",
            )
        )
        positive = explicit_yes or any(
            word in blob
            for word in ("同意", "锁定", "可以", "没问题", "确认", "都行", "按你说的", "ok", "yes")
        )
        if negative or not positive:
            return trip, []

        result = await self.plans.lock_spots(trip, turn_id=request.ask_id)
        if not result.ok or result.trip is None:
            return trip, []
        working = result.trip
        names = [item.name for item in working.locked_spot_candidates]
        text = (
            f"景点清单已锁定 ✓ {len(names)} 个：{'、'.join(names)}。"
            "接下来给你 2–3 条基于这份清单的路线方案。"
        )
        if result.outcome.data and result.outcome.data.get("unverified"):
            text += "（其中 " + "、".join(result.outcome.data["unverified"]) + " 还需核实坐标）"
        events = [
            await self._emit(
                trip.trip_id,
                turn_id,
                EventType.PLAN_PATCH,
                self.plans.patch_payload(
                    result, [{"op": "lock_spots"}], "锁定景点清单"
                ),
            ),
            await self._emit(
                trip.trip_id,
                turn_id,
                EventType.SYSTEM_MESSAGE,
                {
                    "role": "system",
                    "origin": "system",
                    "text": text,
                    "at": _now_hm(),
                    "kind": "spots_locked",
                },
            ),
        ]
        return working, events

    @staticmethod
    def _build_spots_ask(trip: Trip) -> AskUser | None:
        """由服务端从候选池生成多选卡，避免模型抄写 10+ 个选项出错。"""
        if trip.spots_confirmed or not trip.spot_candidates:
            return None
        options = []
        for candidate in trip.spot_candidates:
            bits: list[str] = []
            if candidate.region:
                bits.append(candidate.region)
            if candidate.suggested_hours:
                bits.append(f"约 {candidate.suggested_hours:g}h")
            label = candidate.name + (f" · {' / '.join(bits)}" if bits else "")
            options.append(
                {
                    "id": candidate.candidate_id,
                    "label": label,
                    "note_hint": candidate.why or "来自本趟调研",
                }
            )
        return AskUser(
            ask_id="ask_spots_" + uuid.uuid4().hex[:8],
            intro="基于调研结果，先圈定想去的景点；可多选，也可以只选 1 个。",
            purpose="spots",
            questions=[
                {
                    "question": f"想去哪些景点？（{len(options)} 个候选）",
                    "multi": True,
                    "options": options,
                    "note_hint": (
                        "补充候选里没有的景点，或写下特殊要求"
                        "（如不想爬山、带老人、只看日出）"
                    ),
                }
            ],
            allow_note=True,
            allow_skip=True,
        )

    # ------------------------------------------------------------------
    # 骨架确认（progressive-plan 01 §3.2）
    # ------------------------------------------------------------------
    async def _maybe_confirm_skeleton(
        self, trip: Trip, turn_id: str, request: ChatRequest
    ) -> tuple[Trip, list[SseEvent]]:
        if trip.skeleton_confirmed or not trip.days or not request.ask_id:
            return trip, []
        asks = await self._recent_asks(trip.trip_id)
        payload = next(
            (ask for ask in reversed(asks) if ask.get("ask_id") == request.ask_id), None
        )
        if not payload or payload.get("purpose") != "skeleton":
            return trip, []
        labels: list[str] = []
        options = {
            str(option.get("id")): str(option.get("label") or "")
            for question in payload.get("questions") or []
            for option in question.get("options") or []
        }
        for answer in request.ask_answers or []:
            for option_id in answer.option_ids:
                labels.append(options.get(str(option_id), ""))
        blob = " ".join(
            [request.content, *labels]
            + [answer.note or "" for answer in request.ask_answers or []]
            + [answer.free_text or "" for answer in request.ask_answers or []]
        )
        negative = any(
            word in blob for word in ("调整", "改分天", "不对", "重排", "换住宿", "改一下")
        )
        positive = any(
            word in blob
            for word in ("可以", "开始", "确认", "没问题", "同意", "ok", "yes", "好", "行")
        )
        if negative or not (positive or labels):
            return trip, []
        working = trip.model_copy(deep=True)
        working.skeleton_confirmed = True
        working.updated_at = datetime.now(timezone.utc).isoformat()
        await self.db.upsert_trip(working)
        next_day = working.next_skeleton_day() or 1
        event = await system_message(
            self.db,
            trip.trip_id,
            f"骨架已确认 ✓ 从 Day {next_day} 开始逐天细化（确定一天再下一天）",
            kind="skeleton_confirmed",
        )
        return working, [event]

    # ------------------------------------------------------------------
    # 攻略抓取（progressive-plan 03 §7 / 01 §9）
    # ------------------------------------------------------------------
    async def _run_guide_fetch(
        self,
        trip: Trip,
        turn_id: str,
        urls: list[str],
        *,
        wait_seconds: float | None = None,
    ) -> tuple[str, list[SseEvent]]:
        """异步抓取 + 入库。返回（给 system prompt 的说明, 要补发的事件）。

        「不阻塞回合」：最多等 `wait_seconds`（缺省 `guide_fetch_wait_seconds`）；
        首轮只发链接时会等更久，确保开场卡基于真实攻略内容；超时就先把回合跑起来，
        抓完后把 `guide_fetched` 事件补进事件流（前端 sync/replay 可见）。
        """
        task = asyncio.create_task(self.guide_fetcher.fetch_and_store(trip, urls))
        wait = (
            self.settings.guide_fetch_wait_seconds
            if wait_seconds is None
            else wait_seconds
        )
        try:
            report = await asyncio.wait_for(asyncio.shield(task), timeout=wait)
        except asyncio.TimeoutError:
            asyncio.create_task(self._finish_guide_later(trip.trip_id, turn_id, task))
            active = urls[: max(1, int(self.settings.guide_max_urls))]
            extra = len(urls) - len(active)
            note = (
                f"已收到 {len(active)} 篇攻略，正在后台解析，**本轮还没有读到正文**。"
                "不要在正文或提问卡里猜目的地、天数、日期；如果发开场卡，只问用户首句里"
                "明确说过的信息，其余用开放题，等下一轮攻略读完再确认。"
            )
            if extra > 0:
                note += f"另有 {extra} 条超过单批上限，完成后提醒用户再发一次。"
            return (note, [])
        except Exception as exc:  # noqa: BLE001 - 抓取失败不影响回合
            event = await self._emit(
                trip.trip_id,
                turn_id,
                EventType.GUIDE_FETCHED,
                {"status": "failed", "error": str(exc), "fetched": [], "failed": []},
            )
            return (
                f"攻略抓取失败：{exc}。把失败原因告诉用户，并给「粘贴正文」的入口。",
                [event],
            )

        event = await self._emit(
            trip.trip_id,
            turn_id,
            EventType.GUIDE_FETCHED,
            {"status": "done", **report.model_dump(mode="json"), "summary": report.summary()},
        )
        return (self._guide_note_text(report), [event])

    def _guide_note_text(self, report) -> str:
        lines = [report.summary() + "。"]
        for item in report.fetched:
            comments = (
                f" · 首屏 {item.comment_count} 条评论"
                if item.comment_count
                else ""
            )
            lines.append(
                f"- 成功：{item.title or item.url} · {item.chunk_count} 块素材{comments}"
            )
            if item.snippet:
                lines.append(f"  摘要：{item.snippet[:240]}")
        for item in report.failed:
            lines.append(
                f"- 失败：{item.url}（{item.reason}：{item.message}）。"
                "明确告知用户，并给三个选择：重新分享带 xsec_token 的链接 / 粘贴正文 / 忽略。"
            )
        if report.skipped:
            lines.append(
                f"- 未读：{len(report.skipped)} 条超过单批上限。"
                "明确告诉用户「还有 N 条没读，再发一次即可」，不要声称全部读完了。"
            )
        if report.fetched:
            lines.append("在正文里用一两句话转述攻略要点，让用户确认你真的读到了。")
        return "\n".join(lines)

    async def _finish_guide_later(self, trip_id: str, turn_id: str, task) -> None:
        try:
            report = await task
        except Exception as exc:  # noqa: BLE001
            await self._emit(
                trip_id,
                turn_id,
                EventType.GUIDE_FETCHED,
                {"status": "failed", "error": str(exc), "fetched": [], "failed": []},
            )
            return
        await self._emit(
            trip_id,
            turn_id,
            EventType.GUIDE_FETCHED,
            {"status": "done", **report.model_dump(mode="json"), "summary": report.summary()},
        )

    async def _ingest_paste(
        self, trip: Trip, turn_id: str, text: str
    ) -> tuple[str, list[SseEvent]]:
        """用户粘贴正文（抓取失败的一等公民兜底，03 §8）。"""
        if not await self._recent_guide_failure(trip.trip_id):
            return ("", [])
        try:
            chunks = await self.guide_fetcher.ingest_paste(trip, text)
        except Exception as exc:  # noqa: BLE001
            return (f"用户粘贴的正文入库失败：{exc}", [])
        if not chunks:
            return ("", [])
        event = await self._emit(
            trip.trip_id,
            turn_id,
            EventType.GUIDE_FETCHED,
            {
                "status": "pasted",
                "fetched": [
                    {
                        "url": "",
                        "title": chunks[0].title,
                        "chunk_count": len(chunks),
                        "parent_ref": chunks[0].parent_ref,
                        "status": "ok",
                    }
                ],
                "failed": [],
                "summary": f"已把粘贴的正文分块入库（{len(chunks)} 块）",
            },
        )
        return (
            f"用户粘贴的正文已入库（parent_ref={chunks[0].parent_ref}，{len(chunks)} 块）。"
            "接下来用 recall_research 引用它，不要当官方事实。",
            [event],
        )

    async def _recent_guide_failure(self, trip_id: str) -> bool:
        try:
            events = await self.db.get_events_after(trip_id, 0)
        except Exception:  # noqa: BLE001
            return False
        for event in reversed(events):
            if event.type != EventType.GUIDE_FETCHED:
                continue
            payload = event.payload or {}
            return bool(payload.get("failed"))
        return False

    async def _stream_reads(
        self,
        reads: list[ToolCall],
        trip: Trip,
        turn_id: str,
        decision: Any,
        results: dict[str, ToolOutcome],
    ) -> AsyncIterator[tuple]:
        """并发执行只读工具，逐个产出：``("subagent", payload)`` / ``("result", call, outcome)``。

        关键体验：复合工具（营业时间/票务）可能串联多次检索，不能等整批都结束
        才更新界面——哪个先回来就先发哪个的 tool_result。
        """
        queue: asyncio.Queue[tuple] = asyncio.Queue()

        async def sink(payload: dict[str, Any]) -> None:
            await queue.put(("subagent", payload))

        async def run_one(call: ToolCall) -> None:
            try:
                outcome = await self.registry.execute(
                    call.name,
                    call.arguments,
                    "real",
                    trip_id=trip.trip_id,
                    turn_id=turn_id,
                    agent="main",
                    allowed=decision.allowed,
                    event_sink=sink if call.name == ToolName.DISPATCH_RESEARCH else None,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - 单个工具失败不能拖垮整批
                outcome = ToolOutcome(
                    ok=False,
                    tool=call.name,
                    summary=f"工具执行异常：{exc}",
                    data={"ok": False, "error": "internal_error"},
                )
            results[call.id] = outcome
            await queue.put(("result", call, outcome))

        tasks = [asyncio.create_task(run_one(call)) for call in reads]
        pending = set(tasks)
        try:
            while pending or not queue.empty():
                item = await queue.get()
                yield item
                pending = {task for task in pending if not task.done()}
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _emit_guarded(self, trip_id, turn_id, etype, payload):
        yield await self._emit(trip_id, turn_id, etype, payload)

    async def _emit_route_events(self, trip: Trip, turn_id: str, changed: dict[str, Any]):
        """距离行事件（mindtrip/06 §13.2）：只在改动邻近的 leg 上发，旧客户端跳过。"""
        legs = derive_legs(trip)
        touched = changed_legs(
            legs,
            list(changed.get("stop_ids") or []),
            list(changed.get("day_indexes") or []),
        )
        for leg in touched[:24]:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.ROUTE,
                {
                    "leg_id": leg.leg_id,
                    "from_stop_id": leg.from_stop_id,
                    "to_stop_id": leg.to_stop_id,
                    "mode": leg.mode,
                    "distance_m": leg.distance_m,
                    "duration_min": leg.duration_min,
                    "polyline_ref": None,
                    "source": leg.source,
                },
            )

    # ==================================================================
    # mock / demo agent (acceptance flow, no keys needed)
    # ==================================================================
    # ==================================================================
    # progressive mock：3 天新流程快乐路径 +「我起晚了」降级演示
    # ==================================================================
    async def _stream_mock(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
        guide_note: str = "",
    ) -> AsyncIterator[SseEvent]:
        if trip.plan_flow != "progressive":
            async for event in self._stream_mock_legacy(
                trip, request, turn_id, turn_no, recorder, guide_note=guide_note
            ):
                yield event
            return
        async for event in self._stream_mock_progressive(
            trip, request, turn_id, turn_no, recorder, guide_note=guide_note
        ):
            yield event

    async def _stream_mock_progressive(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
        guide_note: str = "",
    ) -> AsyncIterator[SseEvent]:
        delay = max(0, self.settings.mock_latency_ms) / 1000
        text = (request.content or "").strip()
        asks = await self._recent_asks(trip.trip_id)
        last_ask = asks[-1] if asks else None
        # ask_id 指向最近一张卡；历史事件里的 key 是 snake_case，值相同即可
        purpose = (last_ask or {}).get("purpose") if request.ask_id else None
        model_label = "Mock · Trace Planner"

        async def say(payload_text: str, *, kind: str | None = None, error: bool = False) -> SseEvent:
            payload = {
                "role": "assistant",
                "text": payload_text,
                "at": _now_hm(),
                "model": model_label,
                **({"kind": kind} if kind else {}),
                **({"error": True} if error else {}),
            }
            event = await self._emit(trip.trip_id, turn_id, EventType.MESSAGE, payload)
            recorder.messages.append({"role": "assistant", "content": payload_text})
            return event

        if guide_note:
            yield await say(guide_note)

        # ---- 0. 还没有行程 ------------------------------------------------
        if not trip.days:
            if purpose == "spots":
                async for event in self._mock_spots_review(
                    trip, request, turn_id, turn_no, recorder
                ):
                    yield event
                return
            if purpose == "spots_lock":
                if trip.spots_confirmed:
                    async for event in self._mock_outline_after_lock(
                        trip, request, turn_id, turn_no, recorder
                    ):
                        yield event
                else:
                    async for event in self._mock_spots_adjust(
                        trip, request, turn_id, turn_no, recorder
                    ):
                        yield event
                return
            if purpose == "outline" or (asks and self._looks_like_plan_choice(text)):
                async for event in self._mock_progressive_skeleton(
                    trip, request, turn_id, turn_no, recorder
                ):
                    yield event
                return
            if purpose == "opening" or request.ask_answers:
                async for event in self._mock_progressive_plans(
                    trip, request, turn_id, turn_no, recorder
                ):
                    yield event
                return
            async for event in self._mock_stage_opening(trip, turn_id, recorder):
                yield event
            return

        # ---- 1. 骨架已写入、还没确认 ---------------------------------------
        if not trip.skeleton_confirmed:
            if self._looks_like_skeleton_adjust(text):
                async for event in self._mock_adjust_skeleton(
                    trip, request, turn_id, turn_no, recorder
                ):
                    yield event
                return
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.THINKING,
                {"text": "骨架还在等用户确认，先不细化任何一天。", "done": True},
            )
            async for event in self._mock_skeleton_card(trip, turn_id):
                yield event
            return

        # ---- 2. 终验错误修复 ----------------------------------------------
        if "终验" in text or "错误" in text:
            async for event in self._mock_final_fix(
                trip, request, turn_id, turn_no, recorder
            ):
                yield event
            return

        # ---- 3. 冲突卡回答 -------------------------------------------------
        if purpose == "conflict":
            async for event in self._mock_conflict_answer(
                trip, request, turn_id, turn_no, recorder
            ):
                yield event
            return

        # ---- 4. 用户要改某一天（@Day N / 起晚了） ---------------------------
        if self._looks_like_mock_replan(text, request):
            async for event in self._mock_impact_conflict(
                trip, request, turn_id, turn_no, recorder
            ):
                yield event
            return

        # ---- 5. 逐天填充 ---------------------------------------------------
        next_day = trip.next_skeleton_day()
        if next_day is not None:
            async for event in self._mock_fill_day(
                trip, next_day, turn_id, turn_no, recorder, origin=request.origin
            ):
                yield event
            return

        next_pending = trip.next_unconfirmed_day()
        if next_pending is not None:
            day = trip.find_day(next_pending)
            yield await say(
                f"Day {next_pending} 的草案已经在行程卡上了（{day.theme if day else ''}）。"
                "点「✓ 确定」我就继续；想改就点「继续修改」，或者直接告诉我怎么改。"
            )
            return

        async for event in self._mock_closing_summary(trip, turn_id, recorder):
            yield event

    # ---- 阶段脚本 -------------------------------------------------------
    async def _mock_stage_opening(
        self, trip: Trip, turn_id: str, recorder: TurnRecorder
    ) -> AsyncIterator[SseEvent]:
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {
                "text": "先确认 7 件事，再开始检索；跳过的项会写进 assumptions，而不是凭空假设。",
                "done": True,
            },
        )
        ask = AskUser(
            ask_id="ask_trip_basics",
            intro="为了排出合适的路线，先确认这几件事（都可以跳过）",
            purpose="opening",
            questions=[
                {
                    "question": "几个人去？",
                    "multi": False,
                    "options": [
                        {"id": "p1", "label": "1 人"},
                        {"id": "p2", "label": "2 人", "note_hint": "默认按 2 人估算"},
                        {"id": "p3", "label": "3–4 人"},
                    ],
                    "note_hint": "影响门票、包车与自驾座位",
                },
                {
                    "question": "什么时候去？",
                    "multi": False,
                    "input": "date",
                    "options": [
                        {"id": "wuyi", "label": "五一"},
                        {"id": "duanwu", "label": "端午"},
                        {"id": "other", "label": "其他日期", "note_hint": "例如：6.6–6.13"},
                    ],
                    "note_hint": "影响季节性开放、机票与节假日加价",
                },
                {
                    "question": "想去哪里？",
                    "multi": True,
                    "options": [
                        {"id": "xinjiang", "label": "新疆"},
                        {"id": "xizang", "label": "西藏"},
                        {"id": "yunnan", "label": "云南"},
                        {"id": "other", "label": "其他地方", "note_hint": "写城市或区域，例如：川西"},
                    ],
                    "note_hint": "目的地必须拿到，其余项可以跳过",
                },
                {
                    "question": "去几天？",
                    "multi": False,
                    "options": [
                        {"id": "d3", "label": "3 天", "note_hint": "Demo 用 3 天"},
                        {"id": "d5", "label": "5 天"},
                        {"id": "d8", "label": "8 天"},
                    ],
                    "note_hint": "决定 days 的长度",
                },
                {
                    "question": "从哪个城市出发？",
                    "multi": False,
                    "input": "city",
                    "options": [
                        {"id": "sh", "label": "上海"},
                        {"id": "bj", "label": "北京"},
                        {"id": "cd", "label": "成都"},
                    ],
                    "note_hint": "影响机票与首末日安排",
                },
                {
                    "question": "主要交通形态？",
                    "multi": False,
                    "options": [
                        {"id": "drive", "label": "全程自驾"},
                        {"id": "flight_drive", "label": "飞机 + 当地租车"},
                        {"id": "charter", "label": "包车"},
                    ],
                    "note_hint": "决定路线结构与全程导航方式",
                },
                {
                    "question": "同行人有什么忌口？",
                    "multi": True,
                    "options": [
                        {"id": "none", "label": "没有"},
                        {"id": "halal", "label": "清真"},
                        {"id": "veg", "label": "素食"},
                    ],
                    "note_hint": "只影响本趟，不会写进长期口味档案",
                },
            ],
            allow_note=True,
            allow_skip=True,
        )
        yield await self._emit_ask(trip.trip_id, turn_id, ask)

    async def _mock_progressive_plans(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """S1 调研入库 + S1.5 候选景点 + 服务端多选卡（不再直接给路线）。"""
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {"text": "信息齐了：3 天、上海出发、自驾。先派子 Agent 为整趟建素材库。", "done": True},
        )
        # 子 Agent 进度（时间线）
        for state in ("started", "finished"):
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.SUBAGENT,
                {
                    "task_id": "d-route",
                    "role": "route",
                    "state": state,
                    **(
                        {
                            "status": "ok",
                            "summary": "北疆 3 天可走「乌市—可可托海—禾木」小环线，单日转场可控。",
                            "findings_count": 2,
                            "gaps": ["禾木观景台日出机位未核实"],
                        }
                        if state == "finished"
                        else {"goal": "3 天北疆路线与分天建议"}
                    ),
                },
            )
        async for event in self._mock_tool(
            trip.trip_id,
            turn_id,
            "dispatch_research",
            {"tasks": [{"task_id": "d-route", "role": "route", "goal": "3 天北疆路线"}]},
        ):
            yield event
        # 子 Agent 结论落知识库（fixture）
        await self._mock_seed_knowledge(trip)
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {"text": "2 条调研结论已沉淀进 trip 级知识库（禾木日出 / 五彩滩光线）。", "done": True},
        )

        # ---- S1.5：先给候选景点，不给完整路线 ---------------------------
        specs = [
            ("天山天池", "北疆 · 乌鲁木齐", "乌市周边最稳的一站，半天可回", 4.0, ["经典", "湖泊"]),
            ("新疆国际大巴扎", "北疆 · 乌鲁木齐", "老城烟火气，傍晚逛最舒服", 2.5, ["城市", "人文"]),
            ("可可托海景区", "北疆 · 可可托海", "额尔齐斯大峡谷与神钟山，徒步约 3h", 4.5, ["峡谷", "徒步"]),
            ("阿勒泰市克兰河", "北疆 · 阿勒泰", "傍晚散步点，顺路不绕行", 1.5, ["城市", "散步"]),
            ("布尔津五彩滩", "北疆 · 布尔津", "上午顺光；去禾木路上的顺带点", 2.0, ["雅丹", "摄影"]),
            ("喀纳斯湖", "北疆 · 布尔津", "北疆招牌，景区内换乘多，至少留半天", 6.0, ["湖泊", "必去"]),
            ("禾木村", "北疆 · 布尔津", "日出/日落机位；村里住一晚更值", 5.0, ["村落", "日出"]),
            ("乌尔禾世界魔鬼城", "北疆 · 克拉玛依", "雅丹地貌，从乌市北上会多绕一段", 3.0, ["雅丹", "绕路"]),
        ]
        candidates: list[dict] = []
        for keyword, region, why, hours, tags in specs:
            outcomes: list = []
            async for event in self._mock_tool(
                trip.trip_id,
                turn_id,
                "search_poi",
                {"keyword": keyword},
                outcomes=outcomes,
            ):
                yield event
            if not outcomes or not outcomes[0].ok:
                continue
            results = outcomes[0].data.get("results") or []
            item = results[0] if results else None
            if not item or not item.get("source_ref"):
                continue
            candidates.append(
                {
                    "name": item.get("name") or keyword,
                    "region": region,
                    "city": item.get("city"),
                    "amap_poi_id": item.get("amap_poi_id"),
                    "lng": item.get("lng"),
                    "lat": item.get("lat"),
                    "why": why,
                    "suggested_hours": hours,
                    "tags": tags,
                    "source_refs": [item["source_ref"]],
                    "origin": "research",
                }
            )
        proposed = await self.plans.propose_spots(
            trip,
            candidates,
            summary="按片区提交 3 天北疆候选景点",
            user_request=request.content,
            turn_seq=turn_no,
        )
        if not proposed.ok or proposed.trip is None:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {
                    "role": "assistant",
                    "text": f"候选景点提交失败：{proposed.outcome.summary}",
                    "at": _now_hm(),
                    "error": True,
                },
            )
            return
        # Demo 默认勾选与后文骨架一致的 4 个点；用户仍可改选
        recommended = {"天山天池", "可可托海景区", "布尔津五彩滩", "禾木村"}
        recommended_ids = [
            item.candidate_id
            for item in proposed.trip.spot_candidates
            if item.name in recommended
        ]
        result = proposed
        if recommended_ids:
            selected = await self.plans.record_spot_selection(
                proposed.trip, recommended_ids, [], turn_id=None
            )
            if selected.ok and selected.trip is not None:
                result = selected
        recorder.final_trip = result.trip
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.PLAN_PATCH,
            self.plans.patch_payload(
                result, [{"op": "propose_spots"}], "候选景点清单"
            ),
        )
        text = (
            "调研做完了，先别急着定路线——先把要去哪几个景点说清楚。\n\n"
            "我按片区把候选景点列成了多选卡（共 "
            + str(len(result.trip.spot_candidates))
            + " 个）：\n"
            "- 乌鲁木齐片区：天山天池、大巴扎\n"
            "- 可可托海/阿勒泰：可可托海景区、克兰河\n"
            "- 布尔津/喀纳斯：五彩滩、喀纳斯湖、禾木村\n"
            "- 克拉玛依：魔鬼城（从乌市北上会绕一段）\n\n"
            "我先按 3 天节奏预选了 4 个：天池、可可托海、五彩滩、禾木村。"
            "你可以多选/少选，也可以在卡片下方补充候选外的景点或写特殊要求。"
        )
        yield await say_mock(self, trip.trip_id, turn_id, text, recorder)
        card = self._build_spots_ask(result.trip)
        if card is not None:
            yield await self._emit_ask(trip.trip_id, turn_id, card)

    async def _mock_spots_review(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """用户勾选后：核实关键路段 → 整体思路 → spots_lock 卡。"""
        selected = trip.selected_spot_candidates
        if not selected:
            yield await say_mock(
                self,
                trip.trip_id,
                turn_id,
                "你还没勾选具体景点。先在卡片里选 1 个以上（也可以补充候选外的景点），我再帮你判断顺不顺路。",
                recorder,
            )
            card = self._build_spots_ask(trip)
            if card is not None:
                yield await self._emit_ask(trip.trip_id, turn_id, card)
            return

        legs: list[tuple[str, str, int | None, float | None]] = []
        for left, right in list(zip(selected, selected[1:]))[:3]:
            outcomes: list = []
            async for event in self._mock_tool(
                trip.trip_id,
                turn_id,
                "plan_route",
                {
                    "from": left.name,
                    "to": right.name,
                    "mode": "drive",
                    "from_lng": left.lng,
                    "from_lat": left.lat,
                    "to_lng": right.lng,
                    "to_lat": right.lat,
                },
                outcomes=outcomes,
            ):
                yield event
            if outcomes and outcomes[0].ok:
                data = outcomes[0].data
                legs.append(
                    (
                        left.name,
                        right.name,
                        data.get("minutes"),
                        data.get("distance_km"),
                    )
                )
        names = "、".join(item.name for item in selected)
        lines = [f"你选了 {len(selected)} 个景点：{names}。", ""]
        for left_name, right_name, minutes, distance in legs:
            if minutes:
                lines.append(
                    f"- {left_name} → {right_name}：约 {minutes} 分钟 / {distance} 公里（路径规划核实）。"
                )
        longest = max((minutes for _, _, minutes, _ in legs if minutes), default=0)
        if longest >= 240:
            lines.append(
                "- 整体看：跨区段偏长，3 天塞下这些点会紧；建议先砍一个最远的点，"
                "或接受每天早出晚归。"
            )
        else:
            lines.append(
                "- 整体看：相邻点大多同区，路线基本顺；但仍要按每天 1–2 个主景点控制节奏。"
            )
        requirements = trip.spot_selection.requirements[-3:]
        if requirements:
            lines.append(
                "- 你补充的要求："
                + "；".join(requirements)
                + "。候选外的景点在真实链路会先 search_poi 核实再更新清单。"
            )
        lines.extend(
            [
                "",
                "先不排到具体哪一天；如果这份清单和取舍你同意，我再给 2–3 条路线方案。",
            ]
        )
        selected_with_coords = [
            item for item in selected if item.lng is not None and item.lat is not None
        ]
        if len(selected_with_coords) >= 2:
            preview_outcome, preview = await self._apply_preview(
                trip,
                ToolCall(
                    id=f"mock_preview_{uuid.uuid4().hex[:6]}",
                    name=ToolName.PREVIEW_ROUTES,
                    arguments={
                        "title": "你选的路线（示意）",
                        "intro": "按你选的顺序算的全程；点 tab 看地图。",
                        "options": [
                            {
                                "option_id": "selected",
                                "label": f"你选的 {len(selected_with_coords)} 个点",
                                "recommended": True,
                                "stops": [{"name": item.name} for item in selected_with_coords],
                                "warnings": (
                                    ["跨区段偏长：先看地图上最远的那几段，再决定砍哪个"]
                                    if longest >= 240
                                    else []
                                ),
                            }
                        ],
                    },
                ),
                turn_id,
                data_source="mock",
            )
            if preview is not None:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.ROUTE_PREVIEW,
                    preview.model_dump(mode="json"),
                )
        yield await say_mock(self, trip.trip_id, turn_id, "\n".join(lines), recorder)
        ask = AskUser(
            ask_id=f"ask_spots_lock_{uuid.uuid4().hex[:6]}",
            intro="按这些景点和取舍，整体安排可行吗？",
            purpose="spots_lock",
            questions=[
                {
                    "question": "确认锁定这份景点清单？",
                    "multi": False,
                    "options": [
                        {"id": "lock", "label": "同意，锁定清单"},
                        {
                            "id": "adjust",
                            "label": "还要调整",
                            "note_hint": "说明想加/减哪个点，或更看重什么",
                        },
                    ],
                }
            ],
            allow_note=True,
        )
        yield await self._emit_ask(trip.trip_id, turn_id, ask)

    async def _mock_spots_adjust(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        yield await say_mock(
            self,
            trip.trip_id,
            turn_id,
            "好，先把候选清单重新打开。你可以重新勾选，或直接说想加/减哪个点；"
            "候选外的景点我会先核实坐标再更新清单。",
            recorder,
        )
        card = self._build_spots_ask(trip)
        if card is not None:
            yield await self._emit_ask(trip.trip_id, turn_id, card)

    async def _mock_outline_after_lock(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """S2：清单锁定后给 2–3 条路线方案 + outline 卡。"""
        locked = "、".join(item.name for item in trip.locked_spot_candidates)
        text = (
            f"景点清单锁定：{locked}。\n\n"
            "给你两条 3 天路线方案（都从上海出发、乌市取车还车）：\n\n"
            "**方案 A · 北疆小环线（推荐）**\n"
            "- Day 1 上海→乌鲁木齐 · 天山天池/大巴扎，宿乌市\n"
            "- Day 2 乌市→可可托海 · 额尔齐斯大峡谷，宿可可托海\n"
            "- Day 3 可可托海→禾木 · 途经五彩滩，宿禾木\n"
            "- 覆盖锁定清单；代价是转场多、第 3 天要傍晚才到禾木。\n\n"
            "**方案 B · 城市慢线**\n"
            "- Day 1 乌市老城，Day 2 吐鲁番，Day 3 天山天池返程\n"
            "- 转场最短，但会放弃北疆北部方向；如果选它，我们得先重开景点清单。"
        )
        yield await say_mock(self, trip.trip_id, turn_id, text, recorder)
        ask = AskUser(
            ask_id="ask_outline_mock",
            intro="两条路线，选一条我来出骨架",
            purpose="outline",
            questions=[
                {
                    "question": "走哪条？",
                    "multi": False,
                    "options": [
                        {"id": "a", "label": "A · 北疆小环线", "note_hint": "覆盖锁定清单，转场多"},
                        {"id": "b", "label": "B · 城市慢线", "note_hint": "转场短，需重开清单"},
                    ],
                }
            ],
        )
        yield await self._emit_ask(trip.trip_id, turn_id, ask)

    async def _mock_seed_knowledge(self, trip: Trip) -> None:
        from app.schemas.research import (
            Confidence,
            Finding,
            FindingKind,
            Findings,
            FindingsStatus,
            ResearchRole,
            ResearchTask,
        )

        findings = Findings(
            task_id="d-route",
            role=ResearchRole.EXPERIENCE,
            status=FindingsStatus.OK,
            summary="禾木日出要早占机位；五彩滩上午顺光。",
            findings=[
                Finding(
                    kind=FindingKind.EXPERIENCE,
                    claim="禾木观景台日出 7 点前要到，旺季 6:30 就有人占机位。",
                    confidence=Confidence.HIGH,
                ),
                Finding(
                    kind=FindingKind.EXPERIENCE,
                    claim="五彩滩上午顺光最好看，下午逆光；从可可托海过去约 3.5 小时。",
                    confidence=Confidence.MEDIUM,
                ),
            ],
            gaps=["禾木观景台具体开放时间未核实"],
        )
        task = ResearchTask(
            task_id="d-route",
            role=ResearchRole.EXPERIENCE,
            goal="3 天北疆路线：禾木日出与五彩滩光线",
            context={"places": ["禾木", "布尔津五彩滩"], "day_index": 3},
        )
        try:
            await self.knowledge.add_findings(trip, findings, task)
        except Exception:  # noqa: BLE001 - 知识库失败不该中断演示
            pass

    async def _mock_progressive_skeleton(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """S3 只写骨架：主题 + 过夜地 + 锚点，没有时间窗。"""
        refs: dict[str, dict] = {}
        for index, keyword in enumerate(
            ["天山天池", "新疆国际大巴扎", "可可托海景区", "阿勒泰市克兰河", "布尔津五彩滩", "禾木村"]
        ):
            outcomes: list = []
            async for event in self._mock_tool(
                trip.trip_id,
                turn_id,
                "search_poi",
                {"keyword": keyword, "city": "乌鲁木齐" if index == 0 else None},
                outcomes=outcomes,
            ):
                yield event
            if outcomes and outcomes[0].ok:
                results = outcomes[0].data.get("results") or []
                if results:
                    refs[keyword] = results[0]
        async for event in self._mock_tool(
            trip.trip_id, turn_id, "recall_research", {"day_index": 3, "places": ["禾木"]}
        ):
            yield event

        def stop(name: str) -> dict:
            item = refs.get(name) or {}
            return {
                "poi": {
                    "name": item.get("name") or name,
                    "lng": item.get("lng"),
                    "lat": item.get("lat"),
                    "amap_poi_id": item.get("amap_poi_id"),
                    "city": item.get("city"),
                    "source_ref": item.get("source_ref") or "poi:seed:skeleton",
                },
                "activities": [],
            }

        payload = {
            "title": "北疆 3 日小环线 · 五一自驾",
            "constraints": {
                "origin": "上海",
                "destination": "新疆",
                "date_range": {"start": "2026-05-01", "end": "2026-05-03"},
                "travelers": 2,
                "budget": {"total": 12000, "level": "mid"},
                "transport_mode": "self_drive",
                "pace": "relaxed",
                "diet": [],
                "must_go": [
                    {
                        "name": "独库公路",
                        "season_closure": {
                            "open_from": "06-01",
                            "open_to": "10-15",
                            "note": "往年 6 月上旬才通车，五一大概率仍在管制",
                        },
                    }
                ],
                "assumptions": ["按 2 人、中等预算估算", "5.1–5.3 三天，乌市取还车"],
            },
            "days": [
                {"day_index": 1, "date": "2026-05-01", "theme": "上海→乌鲁木齐 · 天山天池", "overnight": "乌鲁木齐", "stops": [stop("天山天池")]},
                {"day_index": 2, "date": "2026-05-02", "theme": "乌市→可可托海 · 额尔齐斯大峡谷", "overnight": "可可托海", "stops": [stop("可可托海景区")]},
                {"day_index": 3, "date": "2026-05-03", "theme": "可可托海→禾木 · 长途日", "overnight": "禾木", "stops": [stop("布尔津五彩滩")]},
            ],
        }
        result = await self.plans.draft(
            trip,
            payload,
            summary="生成 3 天骨架：乌市—可可托海—禾木",
            user_request=request.content,
            turn_seq=turn_no,
            policy="agent",
        )
        if not result.ok:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": f"骨架写入失败：{result.outcome.summary}", "at": _now_hm(), "error": True},
            )
            return
        recorder.final_trip = result.trip
        patch = self.plans.patch_payload(result, [{"op": "draft_itinerary"}], "骨架")
        yield await self._emit(trip.trip_id, turn_id, EventType.PLAN_PATCH, patch)
        summary = "骨架排好了：\n\n" + "\n".join(
            f"Day {day.day_index}  {day.theme}（{len(day.stops)} 个锚点）"
            for day in (result.trip.days if result.trip else [])
        )
        yield await say_mock(self, trip.trip_id, turn_id, summary, recorder)
        async for event in self._mock_skeleton_card(result.trip, turn_id):
            yield event

    async def _mock_skeleton_card(self, trip: Trip, turn_id: str) -> AsyncIterator[SseEvent]:
        rows = "\n".join(
            f"Day {day.day_index}  {day.theme} · {'/'.join(stop.poi.name.split(' · ')[-1] for stop in day.stops)}"
            for day in trip.days
        )
        ask = AskUser(
            ask_id="ask_skeleton_mock",
            intro="这样分行可以吗？确认后我们从 Day 1 开始逐天细化。",
            purpose="skeleton",
            questions=[
                {
                    "question": "骨架分天",
                    "multi": False,
                    "options": [
                        {"id": "ok", "label": "可以，开始细化"},
                        {"id": "adjust", "label": "调整分天", "note_hint": "说明想怎么调，例如 Day 2 换住宿地"},
                    ],
                    "note_hint": rows,
                }
            ],
            allow_note=True,
        )
        yield await self._emit_ask(trip.trip_id, turn_id, ask)

    async def _mock_adjust_skeleton(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        day2 = trip.find_day(2)
        if day2 is not None:
            day2.theme = "乌市→可可托海 · 额尔齐斯大峡谷（已调整）"
        result = await self.plans.update(
            trip,
            [{"op": "set_day_rhythm", "day_index": 2, "rhythm": {"wake": "08:30", "sleep": "21:30"}}],
            summary="按用户备注调整骨架分天",
            user_request=request.content,
            turn_seq=turn_no,
            policy="agent",
            decision_note="骨架修正：按用户备注调整 Day 2 作息与主题",
        )
        if result.ok and result.trip is not None:
            recorder.final_trip = result.trip
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.PLAN_PATCH,
                self.plans.patch_payload(result, [], "骨架调整"),
            )
            yield await say_mock(
                self,
                trip.trip_id,
                turn_id,
                "按你的备注调整了 Day 2。骨架再确认一次：",
                recorder,
            )
            async for event in self._mock_skeleton_card(result.trip, turn_id):
                yield event
        else:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": f"骨架调整失败：{result.outcome.summary}", "at": _now_hm(), "error": True},
            )

    async def _mock_fill_day(
        self,
        trip: Trip,
        day_index: int,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
        *,
        origin: str = "user",
    ) -> AsyncIterator[SseEvent]:
        """S4：recall → 工具核实 → update_itinerary(proposed + memo) → 行程卡。"""
        day = trip.find_day(day_index)
        if day is None:
            return
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {
                "text": f"{'系统自动推进：' if origin == 'system' else ''}开始填充 Day {day_index}：先检索知识库，再核实坐标与车程。",
                "done": True,
            },
        )
        async for event in self._mock_tool(
            trip.trip_id, turn_id, "recall_research", {"day_index": day_index, "limit": 5}
        ):
            yield event
        outcomes: list = []
        needed = {
            1: ["天山天池", "新疆国际大巴扎"],
            2: ["可可托海景区", "阿勒泰市克兰河"],
            3: ["布尔津五彩滩", "禾木村"],
        }.get(day_index, [])
        for keyword in needed:
            async for event in self._mock_tool(
                trip.trip_id,
                turn_id,
                "search_poi",
                {"keyword": keyword},
                outcomes=outcomes,
            ):
                yield event
        async for event in self._mock_tool(
            trip.trip_id,
            turn_id,
            "plan_route",
            {"from": "乌鲁木齐", "to": "天山天池", "mode": "drive"},
            outcomes=outcomes,
        ):
            yield event

        stops, memo, summary_text = self._mock_day_payload(trip, day, day_index, outcomes)
        ops = self._mock_rebuild_day_ops(day, stops)
        result = await self.plans.update(
            trip,
            ops,
            summary=f"填充 Day {day_index}：{day.theme}",
            user_request=f"继续规划 Day {day_index}" if origin == "system" else None,
            turn_seq=turn_no,
            policy="agent",
            scope_days={day_index},
            confirm_memo=memo,
            memo_day=day_index,
        )
        if not result.ok or result.trip is None:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {
                    "role": "assistant",
                    "text": f"Day {day_index} 写入失败：{result.outcome.summary}",
                    "at": _now_hm(),
                    "error": True,
                },
            )
            return
        recorder.final_trip = result.trip
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.PLAN_PATCH,
            self.plans.patch_payload(result, ops, f"Day {day_index} 草案"),
        )
        yield await say_mock(self, trip.trip_id, turn_id, summary_text, recorder)

    async def _mock_impact_conflict(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """R：级联影响分析 → conflict 卡（不擅自改）。"""
        tagged = next(
            (tag.day_index for tag in request.context_tags if tag.day_index),
            None,
        )
        day_index = tagged or 2
        day = trip.find_day(day_index)
        text = (
            f"先说影响面（Day {day_index}）：\n"
            "- 当天内部：起床推到 11:30 后，五彩滩（需 3.5h 车程）会挤掉禾木日落；\n"
            "- 跨天：Day " + str(day_index + 1) + " 的起点不变，过夜地也不需要改；\n"
            "- 预算/体力：少一个景点省门票，但连续长途的疲劳没有增加。\n\n"
            "这确实是取舍，我不替你选："
        )
        yield await say_mock(self, trip.trip_id, turn_id, text, recorder)
        ask = AskUser(
            ask_id=f"ask_conflict_d{day_index}",
            intro=f"Day {day_index} 晚起，两个方案二选一",
            purpose="conflict",
            questions=[
                {
                    "question": "怎么处理？",
                    "multi": False,
                    "options": [
                        {"id": "a", "label": "A · 删五彩滩，保禾木日落", "note_hint": "少一个景点，日落完整"},
                        {"id": "b", "label": "B · 五彩滩车览，赶日落", "note_hint": "两个都到，但落日只能远看"},
                    ],
                }
            ],
        )
        yield await self._emit_ask(trip.trip_id, turn_id, ask)

    async def _mock_conflict_answer(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        answers = request.ask_answers or []
        picked = ""
        if answers:
            picked = (answers[0].option_ids or [""])[0]
        if not picked:
            picked = "a" if "A" in (request.content or "") else "b"
        day_index = 2
        for token in re.findall(r"Day\s*(\d+)|第\s*(\d+)\s*天", request.content or ""):
            day_index = int(token[0] or token[1])
        day = trip.find_day(day_index)
        if day is None:
            return
        ops: list[dict] = [
            {"op": "set_day_rhythm", "day_index": day_index, "rhythm": {"wake": "11:30", "sleep": "23:30"}},
        ]
        # 删掉当天第一个 visit（五彩滩/上午景点），把最后的日落后移
        visits = [
            (stop, act)
            for stop in day.stops
            for act in stop.activities
            if act.type == "visit"
        ]
        if picked != "a" and visits:
            stop, act = visits[0]
            ops.append(
                {
                    "op": "update_activity",
                    "activity_id": act.activity_id,
                    "patch": {
                        "title": f"{act.title}（车览）",
                        "time_window": {"start": "16:20", "end": "16:50"},
                        "note": "晚起后改为车览，只停观景台",
                    },
                }
            )
        elif visits:
            stop, act = visits[0]
            ops.append({"op": "remove_activity", "activity_id": act.activity_id})
        if len(visits) > 1:
            stop, last = visits[-1]
            ops.append(
                {
                    "op": "update_activity",
                    "activity_id": last.activity_id,
                    "patch": {"time_window": {"start": "17:40", "end": "19:00"}},
                }
            )
        # 晚起后把晚餐与住宿顺延，避免时间窗重叠
        for stop in day.stops:
            for activity in stop.activities:
                if activity.type == "meal" and activity.time_window.start.hour >= 18:
                    ops.append(
                        {
                            "op": "update_activity",
                            "activity_id": activity.activity_id,
                            "patch": {"time_window": {"start": "19:10", "end": "20:10"}},
                        }
                    )
                elif activity.type == "stay":
                    ops.append(
                        {
                            "op": "update_activity",
                            "activity_id": activity.activity_id,
                            "patch": {"time_window": {"start": "21:20", "end": "22:20"}},
                        }
                    )
        memo = (
            "Day 2 · 用户起晚了，选了 A：删五彩滩保禾木日落，出发时间 11:30"
            if picked == "a"
            else "Day 2 · 用户起晚了，选了 B：五彩滩改车览，保住日落"
        )
        result = await self.plans.update(
            trip,
            ops,
            summary="处理「我起晚了」的取舍",
            user_request=request.content,
            turn_seq=turn_no,
            policy="agent",
            scope_days={day_index},
            confirm_memo=memo,
            memo_day=day_index,
        )
        if not result.ok or result.trip is None:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": f"修改失败：{result.outcome.summary}", "at": _now_hm(), "error": True},
            )
            return
        recorder.final_trip = result.trip
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.PLAN_PATCH,
            self.plans.patch_payload(result, ops, "Day 2 取舍已确认"),
        )
        yield await say_mock(
            self,
            trip.trip_id,
            turn_id,
            f"按你选的方案改好了 Day {day_index}，行程卡已刷新。确认没问题就点「✓ 确定，继续下一天」。",
            recorder,
        )

    async def _mock_final_fix(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        """S5：终验 error（独库封路）→ 机械可修 → 自动修一轮 → 定稿。"""
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.THINKING,
            {"text": "终验：把独库公路从必去清单移出，改记到「下次再来」。", "done": True},
        )
        ops = [
            {"op": "set_constraints", "patch": {"must_go": [], "must_avoid": [{"name": "独库公路（五一未通车）"}]}},
        ]
        result = await self.plans.update(
            trip,
            ops,
            summary="终验修正：独库公路五一未通车，移出必去清单",
            user_request=request.content,
            turn_seq=turn_no,
            policy="agent",
            decision_note="终验修正：独库公路 5 月初未通车，移入下次再来",
        )
        if not result.ok or result.trip is None:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": f"终验修正失败：{result.outcome.summary}", "at": _now_hm(), "error": True},
            )
            return
        recorder.final_trip = result.trip
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.PLAN_PATCH,
            self.plans.patch_payload(result, ops, "终验修正"),
        )
        # 重新落一次 complete（error 清零）
        from app.core.lifecycle import finalize_completion

        final = result.trip.model_copy(deep=True)
        finalize_completion(final)
        await self.db.upsert_trip(final)
        recorder.final_trip = final
        yield await system_message(
            self.db, trip.trip_id, "行程定稿 ✓ 全部天已确认，终验通过", kind="trip_complete"
        )
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.MESSAGE,
            {
                "role": "assistant",
                "text": "终验通过，行程定稿 ✓",
                "at": _now_hm(),
                "kind": "final",
                "model": "Mock · Trace Planner",
            },
        )
        recorder.messages.append({"role": "assistant", "content": "终验通过，行程定稿"})

    async def _mock_closing_summary(
        self, trip: Trip, turn_id: str, recorder: TurnRecorder
    ) -> AsyncIterator[SseEvent]:
        text = (
            f"这份 {len(trip.days)} 天的行程已经全部确认。"
            "你可以继续 @ 某一天修改；改动会让那天重新回到「待确认」。"
        )
        yield await say_mock(self, trip.trip_id, turn_id, text, recorder)

    # ---- mock 数据构造 --------------------------------------------------
    def _mock_day_payload(
        self, trip: Trip, day, day_index: int, outcomes: list
    ) -> tuple[list[dict], str, str]:
        poi_by_name: dict[str, dict] = {}
        for stop in day.stops:
            poi_by_name[stop.poi.name] = {
                "name": stop.poi.name,
                "lng": stop.poi.lng,
                "lat": stop.poi.lat,
                "amap_poi_id": stop.poi.amap_poi_id,
                "city": stop.poi.city,
                "source_ref": stop.poi.source_ref,
            }
        for outcome in outcomes:
            if not outcome.ok:
                continue
            for item in outcome.data.get("results") or []:
                if isinstance(item, dict) and item.get("name"):
                    poi_by_name.setdefault(item["name"], item)

        def poi(name: str) -> dict:
            item = poi_by_name.get(name) or {}
            return {
                "name": item.get("name") or name,
                "lng": item.get("lng"),
                "lat": item.get("lat"),
                "amap_poi_id": item.get("amap_poi_id"),
                "city": item.get("city"),
                "source_ref": item.get("source_ref") or f"poi:user:{abs(hash(name)) % 100000:05d}",
            }

        def act(kind: str, title: str, start: str, end: str, note: str | None = None):
            return {
                "type": kind,
                "title": title,
                "time_window": {"start": start, "end": end},
                **({"note": note} if note else {}),
                **(
                    {
                        "transit_detail": {
                            "mode": "self_drive",
                            "distance_km": 320,
                            "drive_minutes": 330,
                            "source_ref": "route:seed:mock-day3",
                        }
                    }
                    if kind == "long_transit"
                    else {}
                ),
            }

        def make_stops(plan: list[tuple[str, list[dict]]]) -> list[dict]:
            return [{"poi": poi(name), "activities": acts} for name, acts in plan]

        overnight = day.overnight or "目的地"
        if day_index == 1:
            stops = make_stops(
                [
                    ("天山天池", [act("visit", "天山天池 · 半日环湖", "09:00", "12:30", "上午光线好，下午逆光")]),
                    (
                        "新疆国际大巴扎",
                        [
                            act("meal", "午餐 · 自行安排", "13:30", "14:30"),
                            act("visit", "新疆国际大巴扎 · 老城闲逛", "15:00", "17:30"),
                            act("meal", "晚餐 · 自行安排", "18:00", "19:00"),
                            act("stay", f"住宿 · {overnight}（自行安排）", "20:00", "21:00"),
                        ],
                    ),
                ]
            )
            memo = "Day 1 · 天池放上午（光线+人少），大巴扎留傍晚；拒绝了「天池+南山」的双景点方案（太赶）"
            summary = (
                "**Day 1 草案**（上海→乌鲁木齐）\n"
                "- 天山天池放上午：光线好、人少；替代方案是下午去，但逆光且回程堵。\n"
                "- 大巴扎留傍晚：离住处近，逛完直接吃饭。\n"
                "- 取舍：没有排南山牧场——一天两个郊县景点车程会多 2 小时。"
            )
        elif day_index == 2:
            stops = make_stops(
                [
                    (
                        "可可托海景区",
                        [
                            act("visit", "可可托海景区 · 额尔齐斯大峡谷", "09:30", "13:00", "核心是神钟山与额河峡谷"),
                            act("meal", "午餐 · 自行安排", "13:00", "14:00"),
                            act("stay", f"住宿 · {overnight}（自行安排）", "21:10", "22:10"),
                        ],
                    ),
                    (
                        "阿勒泰市克兰河",
                        [
                            act("visit", "阿勒泰克兰河 · 傍晚散步", "17:00", "18:30"),
                            act("meal", "晚餐 · 自行安排", "18:45", "19:45"),
                        ],
                    ),
                ]
            )
            memo = "Day 2 · 可可托海为主，加阿勒泰傍晚散步；拒绝了「一天赶到禾木」的方案（车程 6h+）"
            summary = (
                "**Day 2 草案**（乌市→可可托海）\n"
                "- 可可托海放上午到中午：峡谷徒步要 3 小时，下午人多。\n"
                "- 傍晚去阿勒泰克兰河：顺路，不额外绕行。\n"
                "- 取舍：没有今天直接赶到禾木——那样全程 6 小时以上，会毁掉 Day 3 的日落。"
            )
        else:
            stops = make_stops(
                [
                    ("布尔津五彩滩", [act("long_transit", f"可可托海 → {overnight} · 自驾转场", "09:00", "14:30", "中途在布尔津补给")]),
                    (
                        "禾木村",
                        [
                            act("visit", "禾木村 · 日落观景台", "19:40", "21:20", "村里步行 30 分钟上山，19:40 前到位"),
                            act("meal", "晚餐 · 自行安排", "21:30", "22:15"),
                            act("stay", f"住宿 · {overnight}（自行安排）", "22:20", "22:50"),
                        ],
                    ),
                ]
            )
            memo = "Day 3 · 长途日：上午转场，傍晚禾木日落；五彩滩只做车览，保日落"
            summary = (
                "**Day 3 草案**（可可托海→禾木）\n"
                "- 上午转场 5.5 小时：中途布尔津补给，司机轮换。\n"
                "- 五彩滩只车览：进景区会错过禾木日落（这是取舍）。\n"
                "- 禾木日落 19:40–21:20：19:40 前到观景台，村里步行 30 分钟。"
            )
        return stops, memo, summary

    def _mock_rebuild_day_ops(self, day, stops: list[dict]) -> list[dict]:
        rhythms = {
            1: {"wake": "09:00", "sleep": "22:00"},
            2: {"wake": "09:00", "sleep": "23:00"},
            3: {"wake": "08:30", "sleep": "23:30"},
        }
        ops: list[dict] = [{"op": "remove_stop", "stop_id": stop.stop_id} for stop in day.stops]
        rhythm = rhythms.get(day.day_index)
        if rhythm:
            ops.append({"op": "set_day_rhythm", "day_index": day.day_index, "rhythm": rhythm})
        for index, stop in enumerate(stops, start=1):
            payload = {**stop}
            payload.pop("stop_id", None)
            ops.append(
                {"op": "insert_stop", "day_index": day.day_index, "at_seq": index, "stop": payload}
            )
        return ops

    @staticmethod
    def _looks_like_plan_choice(text: str) -> bool:
        return bool(re.search(r"方案\s*[ABab]|选\s*[ABab]|照攻略|走\s*[ABab]", text or ""))

    @staticmethod
    def _looks_like_skeleton_adjust(text: str) -> bool:
        return bool(re.search(r"调整|改分天|换住宿|重排", text or ""))

    @staticmethod
    def _looks_like_mock_replan(text: str, request: ChatRequest) -> bool:
        has_day = any(tag.day_index for tag in request.context_tags) or bool(
            re.search(r"Day\s*\d|第\s*\d\s*天", text or "")
        )
        wants = bool(re.search(r"起晚|晚起|下午|改一下|重排|多呆|删|加", text or ""))
        return has_day and wants

    async def _stream_mock_legacy(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
        guide_note: str = "",
    ) -> AsyncIterator[SseEvent]:
        """存量 trip（plan_flow=legacy）的脚本化交互：保持验收 case 可用。"""
        delay = max(0, self.settings.mock_latency_ms) / 1000
        current_trip = trip

        # 1. no plan yet -------------------------------------------------
        if not current_trip.days:
            if request.ask_answers or request.ask_id:
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.THINKING,
                    {"text": "信息齐了：8 天、上海出发、自驾。先检索路线与关键 POI，再写初版行程。", "done": True},
                )
                async for event in self._mock_tool(
                    trip.trip_id,
                    turn_id,
                    "search_poi",
                    {"keyword": "北疆 五一 自驾 环线", "city": "乌鲁木齐"},
                ):
                    yield event
                await asyncio.sleep(delay)
                async for event in self._mock_tool(
                    trip.trip_id,
                    turn_id,
                    "plan_route",
                    {"from": "乌鲁木齐", "to": "可可托海", "mode": "drive"},
                ):
                    yield event
                async for event in self._mock_tool(
                    trip.trip_id,
                    turn_id,
                    "web_search",
                    {"query": "独库公路 开放时间 2026"},
                ):
                    yield event
                async for event in self._mock_tool(
                    trip.trip_id,
                    turn_id,
                    "get_weather",
                    {"city": "阿勒泰", "date": "2026-05-01"},
                ):
                    yield event

                from app.seed.loader import load_template_trip

                template = load_template_trip()
                payload = template.model_dump(mode="json")
                payload["title"] = "新疆环线 · 五一自驾"
                result = await self.plans.draft(
                    current_trip,
                    payload,
                    summary="生成初版北疆 8 日环线：乌鲁木齐—可可托海—喀纳斯/禾木—赛里木湖—伊宁",
                    user_request=request.content,
                    turn_seq=turn_no,
                )
                if not result.ok:
                    yield await self._emit(
                        trip.trip_id,
                        turn_id,
                        EventType.MESSAGE,
                        {
                            "role": "assistant",
                            "text": f"行程写入失败：{result.outcome.summary}",
                            "at": _now_hm(),
                            "error": True,
                        },
                    )
                    return
                recorder.final_trip = result.trip
                current_trip = result.trip or current_trip
                patch_payload = self.plans.patch_payload(
                    result, [{"op": "draft_itinerary"}], "初版行程"
                )
                yield await self._emit(
                    trip.trip_id, turn_id, EventType.PLAN_PATCH, patch_payload
                )
                async for route_event in self._emit_route_events(
                    current_trip, turn_id, patch_payload.get("changed") or {}
                ):
                    yield route_event
                summary_text = (
                    "已经排好初版 **8 天北疆环线**：\n\n"
                    "#### 整体思路\n"
                    "- **顺时针大环线**：乌鲁木齐 → 可可托海 → 喀纳斯/禾木 → 魔鬼城 → 赛里木湖 → 伊宁 → 特克斯，不走回头路\n"
                    "- 上海往返飞机，**乌鲁木齐取车、伊宁还车**（异地还车费约 ¥600）\n"
                    "- 按 relaxed 节奏，每天驾驶尽量控制在 5 小时内\n\n"
                    "有一个问题需要你知道：**独库公路 5 月初大概率还没开放**（往年 6 月上旬通车）。"
                    "我先按「特克斯+琼库什台」排了 D7 替代，你可以随时让我改。"
                )
                place_line = self._spotlight_line(current_trip, limit=6)
                summary_text = summary_text + ("\n\n" + place_line if place_line else "")
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.MESSAGE,
                    {
                        "role": "assistant",
                        "text": summary_text,
                        "at": _now_hm(),
                        "kind": "ready",
                        "model": "Mock · Trace Planner",
                    },
                )
                recorder.messages.append({"role": "assistant", "content": summary_text})
                return

            # first user message: 一张卡问全 7 项，每项都是 chips 且可跳过（02 §4.1）
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.THINKING,
                {
                    "text": "先确认 7 件事，再开始检索；跳过的项会写进 assumptions，而不是凭空假设。",
                    "done": True,
                },
            )
            ask = AskUser(
                ask_id="ask_trip_basics",
                intro="为了排出合适的路线，先确认这几件事（都可以跳过）",
                purpose="opening",
                questions=[
                    {
                        "question": "几个人去？",
                        "multi": False,
                        "options": [
                            {"id": "p1", "label": "1 人"},
                            {"id": "p2", "label": "2 人", "note_hint": "默认按 2 人估算"},
                            {"id": "p3", "label": "3–4 人"},
                            {"id": "p5", "label": "5 人以上", "note_hint": "例如：两家人一起，4 大 2 小"},
                        ],
                        "note_hint": "影响门票、包车与自驾座位",
                    },
                    {
                        "question": "什么时候去？",
                        "multi": False,
                        "options": [
                            {"id": "wuyi", "label": "五一"},
                            {"id": "duanwu", "label": "端午"},
                            {"id": "shuqi", "label": "暑期"},
                            {"id": "other", "label": "其他日期", "note_hint": "例如：6.6–6.13"},
                        ],
                        "note_hint": "影响季节性开放、机票与节假日加价",
                    },
                    {
                        "question": "想去哪里？",
                        "multi": True,
                        "options": [
                            {"id": "xinjiang", "label": "新疆"},
                            {"id": "xizang", "label": "西藏"},
                            {"id": "yunnan", "label": "云南"},
                            {"id": "qinghai", "label": "青海"},
                            {"id": "other", "label": "其他地方", "note_hint": "写城市或区域，例如：川西"},
                        ],
                        "note_hint": "目的地必须拿到，其余项可以跳过",
                    },
                    {
                        "question": "去几天？",
                        "multi": False,
                        "options": [
                            {"id": "d4", "label": "4 天"},
                            {"id": "d6", "label": "6 天"},
                            {"id": "d8", "label": "8 天"},
                            {"id": "other", "label": "其他天数", "note_hint": "例如：10 天"},
                        ],
                        "note_hint": "决定 days 的长度",
                    },
                    {
                        "question": "从哪个城市出发？",
                        "multi": False,
                        "options": [
                            {"id": "sh", "label": "上海"},
                            {"id": "bj", "label": "北京"},
                            {"id": "gz", "label": "广州"},
                            {"id": "cd", "label": "成都"},
                            {"id": "other", "label": "其他城市", "note_hint": "例如：杭州"},
                        ],
                        "note_hint": "影响机票与首末日安排",
                    },
                    {
                        "question": "主要交通形态？",
                        "multi": False,
                        "options": [
                            {"id": "drive", "label": "全程自驾"},
                            {"id": "flight_drive", "label": "飞机 + 当地租车"},
                            {"id": "charter", "label": "包车"},
                            {"id": "train", "label": "高铁 + 公共交通"},
                        ],
                        "note_hint": "决定路线结构与全程导航方式",
                    },
                    {
                        "question": "同行人有什么忌口？",
                        "multi": True,
                        "options": [
                            {"id": "none", "label": "没有"},
                            {"id": "kid", "label": "带小孩"},
                            {"id": "elder", "label": "带老人"},
                            {"id": "halal", "label": "清真"},
                            {"id": "veg", "label": "素食"},
                        ],
                        "note_hint": "只影响本趟，不会写进长期口味档案",
                    },
                ],
                allow_note=True,
                allow_skip=True,
            )
            yield await self._emit_ask_event(trip.trip_id, turn_id, ask)
            return

        # 2. plan exists --------------------------------------------------
        text = request.content
        ctx = request.context_tags

        if self._looks_like_replan(text, ctx):
            async for event in self._mock_replan(current_trip, request, turn_id, turn_no, recorder):
                yield event
            return

        if self._looks_like_conflict_choice(text):
            async for event in self._mock_conflict_choice(current_trip, request, turn_id, turn_no, recorder):
                yield event
            return

        if "预算" in text or "多少钱" in text:
            derived = self.plans.derive(current_trip)
            b = derived.budget_summary
            md = (
                f"当前预算概览（{current_trip.constraints.travelers} 人，不含住宿）：\n"
                f"- 门票 ¥{b.tickets_total:,.0f}\n"
                f"- 餐饮预估 ¥{b.food_est_total:,.0f} · 交通（机票+租车+油费+过路费）¥{b.transit_est_total:,.0f}\n"
                f"- **合计 ¥{b.grand_total:,.0f}**"
                + (f"，预算 ¥{b.budget_total:,.0f} 内，余量 ¥{b.budget_total - b.grand_total:,.0f}" if b.budget_total else "")
            )
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": md, "at": _now_hm()},
            )
            recorder.messages.append({"role": "assistant", "content": md})
            return

        if "预订" in text or "买票" in text or "门票" in text:
            derived = self.plans.derive(current_trip)
            lines = ["预订提醒（按最迟下单日期倒排）："]
            for item in derived.booking_timeline[:8]:
                lines.append(
                    f"- {item.order_by or '—'} · {item.title}"
                    + (f" · {item.channel_hint}" if item.channel_hint else "")
                )
            lines.append("\n完整清单在顶栏「预订提醒」里，可以逐项勾选已订。")
            md = "\n".join(lines)
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": md, "at": _now_hm()},
            )
            recorder.messages.append({"role": "assistant", "content": md})
            return

        # generic contextual reply
        day = None
        if ctx:
            tag = next((t for t in ctx if t.day_index), None)
            if tag:
                day = next((d for d in current_trip.days if d.day_index == tag.day_index), None)
        if "酒店" in text or "住宿" in text:
            md = (
                "住宿我只排「住在哪个地点」，不写酒店名、价格和渠道。"
                "告诉我你更想住景区内还是县城，我会用补丁把当晚的 stay 活动换到对应地点，其余天不动。"
            )
        elif day:
            md = (
                f"收到。我现在定位在 **Day {day.day_index} · {day.theme}**。"
                "你希望只改当天，还是后面几天也一起调整？直接说「只改今天」或「后面都往后推」即可。"
            )
        else:
            md = (
                "收到。我会结合当前行程上下文处理。你可以：\n"
                "- 点任意卡片上的「改这里」，针对该节点提出变更\n"
                "- 问「预算」查看当前估算\n"
                "- 在冲突面板里处理独库公路的季节性问题\n\n"
                "当前行程是 v{}，{} 天 / {} 个地点。".format(
                    current_trip.version,
                    len(current_trip.days),
                    sum(len(d.stops) for d in current_trip.days),
                )
            )
            day_ctx = day or (current_trip.days[0] if current_trip.days else None)
            if day_ctx is not None:
                names = "、".join(
                    f"[[poi:{stop.stop_id}]]" for stop in day_ctx.stops[:4]
                )
                if names:
                    md += f"\n\n今天这几个点你可以直接在地图上点：{names}"
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.MESSAGE,
            {"role": "assistant", "text": md, "at": _now_hm()},
        )
        recorder.messages.append({"role": "assistant", "content": md})

    # ------------------------------------------------------------------
    # mock helpers
    # ------------------------------------------------------------------
    @staticmethod
    def _spotlight_line(trip: Trip, limit: int = 6) -> str:
        """给 mock 回复注入地点占位符：让 P0 的 chip / 候选 / 高亮有数据可验。"""
        stops = [stop for _day, stop in trip.iter_stops()][:limit]
        if not stops:
            return ""
        chips = " · ".join(f"[[poi:{stop.stop_id}]]" for stop in stops)
        return f"本轮重点：{chips}"

    async def _mock_tool(
        self,
        trip_id: str,
        turn_id: str,
        name: str,
        args: dict[str, Any],
        outcomes: list | None = None,
    ) -> AsyncIterator[SseEvent]:
        call_id = f"mock_{name}_{int(time.time() * 1000) % 100000}"
        yield await self._emit(
            trip_id,
            turn_id,
            EventType.TOOL_CALL,
            {
                "call_id": call_id,
                "tool": name,
                "args": args,
                "summary": self._describe_call(name, args),
                "verbose": self._verbose_call(name, args),
            },
        )
        outcome = await self.registry.execute(
            name, args, "mock", trip_id=trip_id, turn_id=turn_id, agent="main"
        )
        if outcomes is not None:
            outcomes.append(outcome)
        await asyncio.sleep(max(0, self.settings.mock_latency_ms) / 1000)
        yield await self._emit(
            trip_id,
            turn_id,
            EventType.TOOL_RESULT,
            {
                "call_id": call_id,
                "tool": name,
                "ok": outcome.ok,
                "summary": outcome.summary,
                "data": outcome.data,
                "error": outcome.error.model_dump() if outcome.error else None,
                "duration_ms": outcome.duration_ms,
            },
        )

    async def _mock_replan(
        self,
        trip: Trip,
        request: ChatRequest,
        turn_id: str,
        turn_no: int,
        recorder: TurnRecorder,
    ) -> AsyncIterator[SseEvent]:
        day3 = next((d for d in trip.days if d.day_index == 3), None)
        stop_ids = {s.stop_id for d in trip.days for s in d.stops}
        if day3 is None or not {"d3s1", "d3s4"}.issubset(stop_ids):
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {
                    "role": "assistant",
                    "text": "我定位到了这个节点，但当前行程不是演示用的北疆案例，暂时没有可套用的重规划脚本。"
                    "你可以直接描述要改的时间或地点，我会用补丁修改。",
                    "at": _now_hm(),
                },
            )
            return

        explanation = (
            "我会把 **Day 3** 起床时间改到 `13:00`，并后移当天活动：\n"
            "- **删除** 五彩滩（时间不够）\n"
            "- **取消** 三湾徒步，改为喀纳斯湖边车览（顺带解决与禾木日落的时间重叠警告）\n"
            "- **保留** 禾木日落观景，住宿不变\n\n"
            "只改 Day 3，其余 7 天不动。"
        )
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.MESSAGE,
            {"role": "assistant", "text": explanation, "at": _now_hm()},
        )
        recorder.messages.append({"role": "assistant", "content": explanation})

        async for event in self._mock_tool(
            trip.trip_id,
            turn_id,
            "plan_route",
            {"from": "阿勒泰", "to": "禾木", "mode": "drive"},
        ):
            yield event
        async for event in self._mock_tool(
            trip.trip_id,
            turn_id,
            "web_search",
            {"query": "禾木 5月3日 日落时间"},
        ):
            yield event

        ops = [
            {
                "op": "set_day_rhythm",
                "day_index": 3,
                "rhythm": {"wake": "13:00", "sleep": "23:30"},
            },
            {
                "op": "remove_activity",
                "activity_id": "d3s1a2",
            },
            {
                "op": "remove_activity",
                "activity_id": "d3s1a3",
            },
            {
                "op": "update_activity",
                "activity_id": "d3s1a1",
                "patch": {
                    "title": "可可托海 → 阿勒泰 → 布尔津 · 自驾转场",
                    "time_window": {"start": "13:00", "end": "17:30"},
                    "note": "下午出发，路上简餐",
                },
            },
            {"op": "remove_stop", "stop_id": "d3s2"},
            {
                "op": "update_activity",
                "activity_id": "d3s3a1",
                "patch": {
                    "title": "喀纳斯湖 · 三湾车览（不徒步）",
                    "time_window": {"start": "17:30", "end": "18:10"},
                    "note": "时间不够，取消徒步，改为湖边车览远眺",
                    "tips": ["只停观景台，不下栈道", "19:40 前必须到禾木观景台"],
                },
            },
            {
                "op": "update_activity",
                "activity_id": "d3s4a1",
                "patch": {"time_window": {"start": "19:40", "end": "21:30"}},
            },
        ]
        result = await self.plans.update(
            trip,
            ops,
            summary="Day3 作息 09:00→13:00，删除五彩滩，三湾徒步改车览，禾木日落保留",
            user_request=request.content,
            turn_seq=turn_no,
        )
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.TOOL_RESULT,
            {
                "call_id": "mock_update_itinerary",
                "tool": "update_itinerary",
                "ok": result.ok,
                "summary": result.outcome.summary,
                "data": result.outcome.data,
                "error": result.outcome.error.model_dump() if result.outcome.error else None,
            },
        )
        if not result.ok or result.trip is None:
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {
                    "role": "assistant",
                    "text": f"补丁没有落地：{result.outcome.summary}",
                    "at": _now_hm(),
                    "error": True,
                },
            )
            return
        recorder.final_trip = result.trip
        patch_payload = self.plans.patch_payload(result, ops, "Day 3 局部重规划")
        yield await self._emit(
            trip.trip_id, turn_id, EventType.PLAN_PATCH, patch_payload
        )
        async for route_event in self._emit_route_events(
            result.trip, turn_id, patch_payload.get("changed") or {}
        ):
            yield route_event
        summary_md = (
            "**Day 3 已重排完成**（v{}）：\n"
            "- 作息 `09:00` → `13:00`，删除五彩滩；三湾徒步改为车览\n"
            "- 阿勒泰简餐取消，直接进山；转场 `13:00–17:30`\n"
            "- 喀纳斯湖保留 **三湾车览**（不徒步），禾木日落完整保留 `19:40–21:30`\n"
            "- 顺带消除了「三湾徒步 × 禾木日落」的时间重叠警告\n\n"
            "改动只涉及 Day 3 的 2 个 stop 与 3 条连线。"
        ).format(result.trip.version)
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.MESSAGE,
            {"role": "assistant", "text": summary_md, "at": _now_hm(), "kind": "summary"},
        )
        recorder.messages.append({"role": "assistant", "content": summary_md})

    async def _mock_conflict_choice(
        self, trip: Trip, request: ChatRequest, turn_id: str, turn_no: int, recorder: TurnRecorder
    ) -> AsyncIterator[SseEvent]:
        text = request.content
        must_go = trip.constraints.must_go
        is_keep = any(k in text for k in ("保持", "保留", "下次", "keep"))
        is_replace = any(k in text for k in ("赛里木湖", "替换", "换"))
        if is_keep or is_replace:
            remaining = [m.model_dump(mode="json") for m in must_go if "独库" not in m.name]
            if is_replace:
                remaining.append({"name": "赛里木湖", "amap_poi_id": "B03E700I9K", "lng": 81.1671, "lat": 44.6083, "city": "博乐", "source_ref": "poi:seed:sayram"})
            result = await self.plans.update(
                trip,
                [{"op": "set_constraints", "patch": {"must_go": remaining}}],
                summary="独库公路移出必去清单，保留现有 D7 替代方案",
                user_request=text,
                turn_seq=turn_no,
            )
            if result.ok and result.trip:
                recorder.final_trip = result.trip
                yield await self._emit(
                    trip.trip_id,
                    turn_id,
                    EventType.PLAN_PATCH,
                    self.plans.patch_payload(
                        result,
                        [{"op": "set_constraints", "patch": {"must_go": remaining}}],
                        "处理季节封路冲突",
                    ),
                )
                md = (
                    "已记录你的决定：**保持现方案**。\n"
                    "- 「独库公路」从必去清单移到「下次再来」\n"
                    "- D7 继续走特克斯 + 琼库什台\n"
                    "- 季节性封路冲突已解除\n\n"
                    "其余行程不变。"
                )
            else:
                md = f"处理失败：{result.outcome.summary}"
            yield await self._emit(
                trip.trip_id,
                turn_id,
                EventType.MESSAGE,
                {"role": "assistant", "text": md, "at": _now_hm()},
            )
            recorder.messages.append({"role": "assistant", "content": md})
            return

        md = (
            "改到 6 月会牵动机票日期与全程住宿，我先把影响说清楚：\n"
            "- 日期整体后移，Day 1–8 的机票/酒店都需要重查\n"
            "- 独库公路 6 月上旬通常刚通车，仍需确认当年公告\n\n"
            "告诉我具体日期（如 6.6–6.13），我会按新日期生成一版并给出 diff。"
        )
        yield await self._emit(
            trip.trip_id,
            turn_id,
            EventType.MESSAGE,
            {"role": "assistant", "text": md, "at": _now_hm()},
        )
        recorder.messages.append({"role": "assistant", "content": md})

    async def _emit_ask(self, trip_id: str, turn_id: str, ask: AskUser) -> SseEvent:
        return await self._emit(
            trip_id,
            turn_id,
            EventType.ASK_USER,
            ask.model_dump(mode="json"),
        )

    async def _emit_ask_event(self, trip_id: str, turn_id: str, ask: AskUser) -> SseEvent:
        return await self._emit_ask(trip_id, turn_id, ask)

    # ==================================================================
    # tool / message helpers
    # ==================================================================
    async def _apply_preview(
        self,
        trip: Trip,
        call: ToolCall,
        turn_id: str,
        *,
        data_source: str = "real",
    ) -> tuple[ToolOutcome, RoutePreview | None]:
        """执行 `preview_routes`：解析点 → 逐段 plan_route → 路线预览结构。

        不写 Trip；返回的 RoutePreview 由调用方发 `route_preview` SSE 事件。
        """
        known_refs: set[str] | None = None
        try:
            known_refs = set(collect_trip_refs(trip))
            known_refs |= await self.sources.known(trip.trip_id)
        except Exception:  # noqa: BLE001 - 登记簿不可用时只依赖 Trip 内已知坐标
            known_refs = None

        async def route_fn(
            left: PreviewStop, right: PreviewStop, mode: str
        ) -> dict[str, Any] | None:
            outcome = await self.registry.execute(
                ToolName.PLAN_ROUTE,
                {
                    "from": left.name,
                    "to": right.name,
                    "mode": mode,
                    "from_lng": left.lng,
                    "from_lat": left.lat,
                    "to_lng": right.lng,
                    "to_lat": right.lat,
                },
                data_source,
                trip_id=trip.trip_id,
                turn_id=turn_id,
                agent="main",
            )
            if not outcome.ok or not isinstance(outcome.data, dict):
                return None
            data = outcome.data
            return {
                "minutes": data.get("minutes"),
                "distance_km": data.get("distance_km"),
                "polyline": data.get("polyline"),
                "source_ref": data.get("source_ref"),
            }

        try:
            preview = await build_route_preview(
                trip,
                call.arguments or {},
                route_fn,
                known_refs=known_refs,
                # 用户设置里的单次工具超时（默认 120s）：超时后用已完成段出图，
                # 其余段直线示意；不要整张卡丢掉。
                timeout_seconds=self.settings.tool_timeout_seconds,
            )
        except RoutePreviewError as exc:
            return (
                ToolOutcome(
                    ok=False,
                    tool=ToolName.PREVIEW_ROUTES,
                    error=ToolError(
                        tool=ToolName.PREVIEW_ROUTES,
                        code="validation_error",
                        message=exc.message,
                    ),
                    summary=f"路线预览生成失败：{exc.message}",
                    data={"ok": False, "error": exc.message},
                ),
                None,
            )
        except Exception as exc:  # noqa: BLE001
            logger.exception("preview_routes failed")
            return (
                ToolOutcome(
                    ok=False,
                    tool=ToolName.PREVIEW_ROUTES,
                    error=ToolError(
                        tool=ToolName.PREVIEW_ROUTES,
                        code="internal_error",
                        message=str(exc),
                    ),
                    summary=f"路线预览生成失败：{exc}",
                    data={"ok": False, "error": str(exc)},
                ),
                None,
            )

        summary = preview_summary(preview)
        data = {
            "ok": True,
            "preview_id": preview.preview_id,
            "title": preview.title,
            "summary": summary,
            "options": [
                {
                    "option_id": option.option_id,
                    "label": option.label,
                    "stops": len(option.stops),
                    "total_distance_km": option.total_distance_km,
                    "total_minutes": option.total_minutes,
                    "warnings": option.warnings,
                }
                for option in preview.options
            ],
            "next": "路线预览卡已发到对话流；正文用一两句话说明推荐哪条、代价是什么。",
        }
        return (
            ToolOutcome(
                ok=True,
                tool=ToolName.PREVIEW_ROUTES,
                summary=summary,
                data=data,
                source_refs=[
                    leg.source_ref
                    for option in preview.options
                    for leg in option.legs
                    if leg.source_ref
                ],
            ),
            preview,
        )

    async def _apply_write(
        self, trip: Trip, call: ToolCall, request: ChatRequest, turn_no: int, trigger: str
    ) -> PlanWriteResult:
        tool = call.name
        args = call.arguments
        if tool == ToolName.PROPOSE_SPOTS:
            # 前置调研不能跳过（与 draft_itinerary 同一道门禁）：候选必须基于知识库/检索。
            if not await self._research_evidence(trip):
                return self._write_error(
                    tool,
                    "还没有任何目的地级调研记录。先调用 dispatch_research 派子 Agent "
                    "查攻略/玩法/交通/天候，拿到结构化摘要后再提交候选景点。"
                    "search_poi 只给坐标，不能代替调研。",
                )
            candidates, summary, error = self._normalize_spots_args(args)
            if error:
                return self._write_error(tool, error)
            return await self.plans.propose_spots(
                trip,
                candidates,
                summary=summary,
                user_request=request.content,
                turn_seq=turn_no,
            )
        if tool == ToolName.DRAFT_ITINERARY:
            # 初版行程前有两道硬门禁（用户明确说「直接排」时一并放行）：
            #   1. 先派子 Agent 调研，拿回结构化摘要；
            #   2. 先给用户 2–3 条路线方案并确认。
            # 这两步都是产品流程的一部分，不能靠模型自觉。
            if not trip.days and not self._draft_bypass(request):
                if not await self._research_evidence(trip):
                    return self._write_error(
                        tool,
                        "还没有任何目的地级调研记录。禁止直接写初版行程："
                        "先调用 dispatch_research 派子 Agent 查攻略/玩法/交通/天候，"
                        "拿到结构化摘要后再写。search_poi 只给坐标，不能代替调研。",
                    )
                if not await self._draft_gate_open(trip, request):
                    return self._write_error(
                        tool,
                        "还没有和用户确认路线方案。禁止直接写初版行程："
                        "先用正文给出 2–3 条路线方案（主题 / 核心节点 / 天数分配 / 适合谁 / 代价），"
                        "再用 ask_user(purpose=\"outline\") 让用户选一条；用户选定后再调用 draft_itinerary。",
                    )
            payload, summary, error = self._normalize_draft_args(args)
            if error:
                return self._write_error(tool, error)
            try:
                parsed = DraftItineraryArgs.model_validate({"trip": payload, "summary": summary})
            except ValidationError as exc:
                first = exc.errors()[0] if exc.errors() else {}
                loc = ".".join(str(x) for x in first.get("loc", []))
                detail = f"{loc}: {first.get('msg', '参数不合法')}".strip(": ")
                return self._write_error(tool, f"draft_itinerary 参数不合法：{detail}")
            if not parsed.trip.get("days"):
                return self._write_error(
                    tool,
                    "draft_itinerary 必须包含至少一天（trip.days 非空）；空行程会被拒绝。"
                    "请重新写全量，不要用 Raw 字符串。",
                )
            return await self.plans.draft(
                trip,
                parsed.trip,
                summary=parsed.summary,
                user_request=request.content,
                turn_seq=turn_no,
                policy="agent",
            )
        if tool == ToolName.UPDATE_ITINERARY:
            scope = await self._scope_days(trip, request)
            return await self.plans.update(
                trip,
                args.get("ops") or [],
                summary=args.get("summary"),
                user_request=request.content,
                turn_seq=turn_no,
                policy="agent",
                scope_days=scope,
                confirm_memo=args.get("confirm_memo"),
                memo_day=args.get("day_index"),
                decision_note=args.get("decision_note"),
                turn_id=request.ask_id,
            )
        if tool == ToolName.NOTE_PREFERENCE:
            return await self.plans.note_preference(
                trip,
                str(args.get("text") or ""),
                day_index=args.get("day_index"),
            )
        return PlanWriteResult(
            ok=False,
            outcome=ToolOutcome(
                ok=False,
                tool=tool,
                summary=f"未知写工具：{tool}",
                data={"ok": False, "error": "unknown_write_tool"},
            ),
        )

    @staticmethod
    def _normalize_draft_args(
        args: dict[str, Any],
    ) -> tuple[dict[str, Any] | None, str | None, str | None]:
        """Normalize the draft tool args.

        Some providers/models return the whole plan as a single JSON string under
        a wrapper key (observed: `{"Raw": "<json>"}`). That would otherwise make
        `_apply_write` pass `{}` to `draft_trip`, silently writing an empty trip.
        This helper unwraps known wrapper keys and returns a clear error instead
        of letting a malformed payload become a valid empty version.
        """
        summary = args.get("summary") if isinstance(args.get("summary"), str) else None
        trip = args.get("trip")
        if isinstance(trip, str):
            try:
                trip = json.loads(trip)
            except Exception:
                trip = None
        if isinstance(trip, dict):
            return trip, summary, None

        for key in ("Raw", "raw", "input", "arguments", "payload"):
            value = args.get(key)
            if isinstance(value, str):
                try:
                    parsed = json.loads(value)
                except Exception as exc:
                    return None, summary, (
                        f"draft_itinerary 的 {key} 不是合法 JSON（{exc}）。"
                        "请直接传结构化的 {trip: {...}, summary: \"...\"}，"
                        "trip.days 至少一天，不要用 Raw 字符串。"
                    )
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("trip"), dict):
                        nested_summary = parsed.get("summary")
                        return (
                            parsed["trip"],
                            summary or (nested_summary if isinstance(nested_summary, str) else None),
                            None,
                        )
                    return parsed, summary, None
            elif isinstance(value, dict):
                if isinstance(value.get("trip"), dict):
                    nested_summary = value.get("summary")
                    return (
                        value["trip"],
                        summary or (nested_summary if isinstance(nested_summary, str) else None),
                        None,
                    )
                return value, summary, None

        return None, summary, (
            "draft_itinerary 缺少 trip 对象。请直接传结构化的 {trip: {...}, summary: \"...\"}，"
            "trip.days 至少一天；不要用 Raw 字符串。"
        )

    @staticmethod
    def _normalize_spots_args(
        args: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], str | None, str | None]:
        """把模型可能给出的几种候选形状统一成 list[dict]。

        兼容：``{"candidates": [...]}`` / ``{"spots": [...]}`` / 裸数组 /
        JSON 字符串 / 纯名字数组。真正的字段级校验在 PlanService。
        """
        summary = args.get("summary") if isinstance(args.get("summary"), str) else None
        raw: Any = args.get("candidates")
        if raw is None:
            raw = args.get("spots") or args.get("shortlist") or args.get("items")
        if isinstance(raw, str):
            text = raw.strip()
            parsed: Any = None
            try:
                parsed = json.loads(text)
            except Exception:
                parsed = None
            if isinstance(parsed, (list, dict)):
                raw = parsed
            else:
                raw = [text]
        if isinstance(raw, dict):
            raw = raw.get("candidates") or raw.get("spots") or raw.get("items") or []
        if not isinstance(raw, list):
            return [], summary, (
                "propose_spots 需要 candidates 数组：每项至少 {name, why, source_refs}，"
                "坐标/amap_poi_id 必须来自 search_poi。"
            )
        out: list[dict[str, Any]] = []
        for item in raw:
            if isinstance(item, str):
                name = item.strip()
                if name:
                    out.append({"name": name})
                continue
            if isinstance(item, dict):
                out.append(dict(item))
                continue
            return [], summary, "candidates 里每一项必须是对象或名字字符串。"
        return out, summary, None

    async def _scope_days(self, trip: Trip, request: ChatRequest) -> set[int] | None:
        """单天作用域（progressive-plan 02 §5 第 4 条）。

        允许触碰：当前填充天（最小未确认天）+ 本回合 context_tags 指名的天；
        用户刚回答了一张征求卡（conflict/skeleton）时视为已批准，放开到全部天
        （批准记录就是这个 ask 回答本身）。存量 trip 不做作用域限制。
        """
        if trip.plan_flow != "progressive" or not trip.days:
            return None
        scope: set[int] = set()
        current = trip.next_unconfirmed_day()
        if current is not None:
            scope.add(current)
        for tag in request.context_tags or []:
            if tag.day_index:
                scope.add(int(tag.day_index))
        if request.ask_id and await self._answer_is_approval(trip, request):
            scope = {day.day_index for day in trip.days}
        return scope or None

    async def _answer_is_approval(self, trip: Trip, request: ChatRequest) -> bool:
        """本回合是不是在回答一张「骨架/冲突」征求卡。"""
        try:
            asks = await self._recent_asks(trip.trip_id)
        except Exception:  # noqa: BLE001
            return False
        for payload in reversed(asks):
            if payload.get("ask_id") != request.ask_id:
                continue
            return payload.get("purpose") in {"conflict", "skeleton", "spots_lock"}
        return False

    #: 用户明确授权「直接排」时的放行词，避免门禁把人卡死
    DRAFT_BYPASS_WORDS = (
        "直接排",
        "就按这个",
        "按这个来",
        "不用确认",
        "开始排",
        "就按你说的",
        "你决定",
    )

    def _draft_bypass(self, request: ChatRequest) -> bool:
        text = request.content or ""
        return any(word in text for word in self.DRAFT_BYPASS_WORDS)

    async def _needs_opening_card(self, trip: Trip, request: ChatRequest) -> bool:
        """新建 progressive 行程的第一轮：先发 S0 开场卡，本轮禁止抢跑工具。

        触发条件（全部满足）：
        - 渐进式流程、还没有任何一天；
        - 用户主动发起的普通消息（不是回答卡片、不是服务端 system 推进）；
        - 用户没有说「直接排」这类显式授权；
        - 本趟还没有发过任何提问卡。

        这张卡发过之后就不再拦截：用户无论是点卡回答还是直接打字，下一轮都
        照常进调研与方案流程。
        """
        if trip.plan_flow != PlanFlow.PROGRESSIVE or trip.days:
            return False
        if request.origin != "user" or request.ask_id or request.ask_answers:
            return False
        if self._draft_bypass(request):
            return False
        # 用户首条已经给出较完整需求（例如「11 月 2 人 3 天成都出发 + 链接」）：
        # 不再强塞 7 项卡，直接放行工具，让 agent 用需求 + 攻略开始调研。
        if has_detailed_brief(request.content):
            return False
        return not await self._recent_asks(trip.trip_id)

    async def _research_evidence(self, trip: Trip) -> bool:
        """本趟是否真的跑过子 Agent 调研（登记簿里有 dispatch_research 记录）。"""
        try:
            return await self.sources.has_tool(trip.trip_id, "dispatch_research")
        except Exception:  # noqa: BLE001 - 登记簿不可用时按未调研处理
            return False

    async def _recent_asks(self, trip_id: str) -> list[dict[str, Any]]:
        try:
            events = await self.db.get_events_after(trip_id, 0)
        except Exception:  # noqa: BLE001 - 读事件失败时按未确认处理
            return []
        return [event.payload or {} for event in events if event.type == EventType.ASK_USER]

    async def _draft_gate_open(self, trip: Trip, request: ChatRequest) -> bool:
        """用户是否已经确认过路线方案（purpose=outline 的提问卡）。

        三种放行方式：
        1. 这轮是对 `purpose="outline"` 提问卡的回答（点卡片提交）；
        2. 用户明确说「直接排 / 就按这个」；
        3. 用户用自由文本回答了上一条方案卡，例如直接打 `C` / 「选 C」。
        第 3 种很重要：用户不一定点卡片，不能让流程卡在门禁上。
        """
        text = request.content or ""
        asks = await self._recent_asks(trip.trip_id)

        if request.ask_id:
            for payload in asks:
                if payload.get("ask_id") == request.ask_id:
                    return payload.get("purpose") == "outline"

        if any(word in text for word in self.DRAFT_BYPASS_WORDS):
            return True

        # 自由文本回答方案卡：匹配上一个问题卡里的选项 id / 方案名
        if asks:
            last = asks[-1]
            if last.get("purpose") == "outline":
                tokens = {token.lower() for token in re.findall(r"[0-9A-Za-z]+", text)}
                for question in last.get("questions") or []:
                    for option in question.get("options") or []:
                        option_id = str(option.get("id") or "").strip()
                        label = str(option.get("label") or "")
                        if option_id and option_id.lower() in tokens:
                            return True
                        if option_id and f"方案{option_id}".lower() in text.lower():
                            return True
                        if label and label[:6] in text:
                            return True
        return False

    @staticmethod
    def _write_error(tool: str, message: str) -> PlanWriteResult:
        return PlanWriteResult(
            ok=False,
            outcome=ToolOutcome(
                ok=False,
                tool=tool,
                error=ToolError(tool=tool, code="validation_error", message=message),
                summary=f"行程写入被拒绝：{message}",
                data={"ok": False, "error": message},
            ),
        )

    @staticmethod
    def _ops_from_call(call: ToolCall) -> list[dict[str, Any]]:
        if call.name == ToolName.DRAFT_ITINERARY:
            return [{"op": "draft_itinerary"}]
        return call.arguments.get("ops") or []

    @staticmethod
    def _tool_summary(recorder: TurnRecorder) -> str:
        """给 Jev 的「已有工具结果摘要」（01 §2.3）：只要名字与成败，不放正文。"""
        rows = [
            f"{item.get('tool')}:{'ok' if item.get('ok') else 'fail'}"
            for item in recorder.tool_results
            if item.get("tool") and item.get("tool") != "tool_router"
        ]
        return "、".join(rows[-10:])

    @staticmethod
    def _describe_call(name: str, args: dict[str, Any]) -> str:
        if name == ToolName.SEARCH_POI:
            return f"正在搜索「{args.get('keyword', '')}」…"
        if name == ToolName.PLAN_ROUTE:
            return f"正在计算 {args.get('from', '')} → {args.get('to', '')} 路程…"
        if name == ToolName.WEB_SEARCH:
            return f"正在检索「{args.get('query', '')}」…"
        if name == ToolName.GET_WEATHER:
            return f"正在查询 {args.get('city', '')} 天气…"
        if name == ToolName.DRAFT_ITINERARY:
            return "正在写入初版行程…"
        if name == ToolName.PROPOSE_SPOTS:
            count = len(args.get("candidates") or args.get("spots") or [])
            return f"正在提交 {count} 个候选景点…"
        if name == ToolName.UPDATE_ITINERARY:
            return f"正在应用 {len(args.get('ops') or [])} 处行程补丁…"
        if name == ToolName.TICKET_CHANNEL_LOOKUP:
            return f"正在查「{args.get('poi', '')}」的门票与购票渠道…"
        if name == ToolName.OPENING_HOURS_LOOKUP:
            return f"正在查「{args.get('poi', '')}」的营业时间…"
        if name == ToolName.CLOSURE_NOTICE_LOOKUP:
            return f"正在查「{args.get('target', '')}」的封路与季节开放公告…"
        if name == ToolName.PERMIT_POLICY_LOOKUP:
            return f"正在查「{args.get('region', '')}」的准入政策…"
        if name == ToolName.TRANSPORT_INFO_LOOKUP:
            return f"正在查 {args.get('from', '')} → {args.get('to', '')} 的购票渠道…"
        if name == ToolName.CLIMATE_REFERENCE:
            return f"正在查 {args.get('city', '')} 的气候参考…"
        if name == ToolName.SUN_TIMES:
            return "正在计算日出日落…"
        if name == ToolName.HOLIDAY_CALENDAR:
            return "正在查节假日与调休…"
        if name == ToolName.SEARCH_AROUND:
            return "正在搜索周边地点…"
        if name == ToolName.PLACE_DETAIL:
            return "正在读取地点详情…"
        if name == ToolName.SOCIAL_DIGEST:
            return f"正在抓「{args.get('keyword', '')}」的公开攻略…"
        if name == ToolName.DISPATCH_RESEARCH:
            tasks = args.get("tasks") or []
            return f"正在派 {len(tasks)} 个子 Agent 并行调研…"
        if name == ToolName.SUBMIT_FINDINGS:
            return "正在提交调研结论…"
        if name == ToolName.FETCH_PAGE:
            return f"正在抓取 {args.get('url', '')}…"
        if name == ToolName.PREVIEW_ROUTES:
            points = args.get("stops") or args.get("waypoints") or []
            return f"正在预览 {len(points)} 个地点的路线…"
        if name == ToolName.RECALL_RESEARCH:
            day = args.get("day_index")
            return f"正在检索知识库{'（Day ' + str(day) + '）' if day else ''}…"
        if name == ToolName.FETCH_GUIDE:
            urls = args.get("urls") or []
            return f"正在抓取 {len(urls)} 篇攻略…"
        if name == ToolName.NOTE_PREFERENCE:
            return "正在记录这趟的偏好…"
        return f"正在调用 {name}…"

    @staticmethod
    def _verbose_call(name: str, args: dict[str, Any]) -> str:
        try:
            return json.dumps(args, ensure_ascii=False)[:800]
        except Exception:
            return str(args)[:800]

    @staticmethod
    def _ask_parse_fallback(trip: Trip) -> str:
        """提问卡格式异常时，按当前阶段给一句能继续操作的提示。

        旧文案是 S0 的 7 项开场卡，用户在 S1.5/S2 看到会完全错位。
        """
        prefix = "这一轮的提问卡没发出来（格式异常），但上面的内容仍然有效。"
        if trip.plan_flow == PlanFlow.PROGRESSIVE and not trip.days:
            if trip.spots_confirmed:
                return (
                    prefix
                    + "你可以直接回「走 A / B / C」，或告诉我保留/砍掉哪些点，"
                    "我按你的回复继续出骨架。"
                )
            if trip.spot_candidates:
                return (
                    prefix
                    + "你可以直接说保留/删掉哪些景点，或说「重新发候选卡」，"
                    "我重新生成多选卡。"
                )
            return (
                prefix
                + "你可以直接说想去哪里、几天、从哪出发，或说「按默认来」，"
                "我先按片区列候选景点。"
            )
        return prefix + "你可以直接用一句话告诉我你想怎么改，我按你的回复继续。"

    @staticmethod
    def _extract_ask(text: str) -> AskUser | None:
        """解析 `<ask_user>` 块；解析失败返回 None（调用方负责提示用户，不能静默）。"""
        ask, _error, _found = parse_ask_block(text)
        return ask

    @staticmethod
    def _looks_like_replan(text: str, tags: list) -> bool:
        has_day3 = any(getattr(t, "day_index", None) == 3 for t in tags) or bool(
            re.search(r"阿勒泰|Day\s*3|第\s*3\s*天", text)
        )
        wants = bool(re.search(r"起晚|下午|重规划|重排|重新排|后移|改一下", text))
        return has_day3 and wants

    @staticmethod
    def _looks_like_conflict_choice(text: str) -> bool:
        return bool(re.search(r"独库|保持现方案|改到\s*6\s*月|换成赛里木湖", text))

    # ==================================================================
    # context building
    # ==================================================================
    async def _history_messages(self, trip_id: str, exclude_turn: str | None = None) -> list[dict[str, str]]:
        events = await self.db.get_events_after(trip_id, 0)
        out: list[dict[str, str]] = []
        for event in events:
            if event.turn_id == exclude_turn:
                continue
            if event.type != EventType.MESSAGE:
                continue
            payload = event.payload
            role = payload.get("role")
            if role not in {"user", "assistant"}:
                continue
            if payload.get("hidden"):
                continue
            # 失败提示是给用户看的，不要当作模型的上一轮发言再喂回去：
            # 否则用户重试时模型会看到自己「模型调用失败：HTTP 400...」，上下文被污染。
            if payload.get("error"):
                continue
            text = (payload.get("text") or "").strip()
            if not text:
                continue
            out.append({"role": role, "content": text})
        return out[-12:]

    def _profile_hint(self) -> str:
        """把长期口味档案渲染成 system 提示（docs/07 §7）。

        忌口在前（硬约束）、偏好在后。未设置时如实说明，让模型知道"可以问"，
        而不是假装用户没有偏好。同行人忌口不在此列——那是每趟 ask_user 的事。
        """
        try:
            profile = self.profile.load()
        except Exception:
            return "（未设置；如影响用餐安排可在提问卡里询问忌口）"
        if not profile.diet and not profile.taste:
            return "（未设置；如影响用餐安排可在提问卡里询问忌口）"
        parts = []
        if profile.diet:
            parts.append("忌口（硬约束，必须避开）：" + "、".join(profile.diet))
        if profile.taste:
            parts.append("口味偏好：" + "、".join(profile.taste))
        return "；".join(parts)

    async def _evidence_hint(self, trip_id: str) -> str:
        """本趟已发出的 source_ref 清单（01 §9.1 / 03 §6）。

        从「最近 30 条」升级为「按新近度取 40 条」，并把知识库 chunk ref 一起列出；
        与当前天相关的 top chunks 单独在 `_knowledge_hint` 里给 quote 摘要。
        """
        try:
            rows = await self.sources.entries(trip_id)
        except Exception:  # noqa: BLE001
            rows = []
        lines: list[str] = []
        seen: set[str] = set()
        for row in rows:
            ref = str(row.get("source_ref") or "")
            if not ref or ref in seen:
                continue
            seen.add(ref)
            lines.append(
                f"- {row.get('tool')} · {row.get('origin')} · ref={ref}"
                + (f" · {row.get('url')}" if row.get("url") else "")
                + (f" · agent={row.get('agent')}" if row.get("agent") not in (None, "main") else "")
            )
        if not lines:
            return "（本趟还没有工具证据；写事实字段前先调用对应工具）"
        return "\n".join(lines[-40:])

    @staticmethod
    def _decision_hint(trip: Trip) -> str:
        """decision_log 全量注入（02 §4）：一行一条，替代扩 history 窗口。"""
        if not trip.decision_log:
            return "（还没有决策记录）"
        lines = []
        for entry in trip.decision_log[-60:]:
            where = f"Day {entry.day_index}" if entry.day_index else "全程"
            lines.append(f"- [{entry.kind}] {where} · {entry.text}")
        return "\n".join(lines)

    async def _knowledge_hint(self, trip: Trip) -> str:
        """知识库统计 + 当前天相关 top 5（只注入 quote/claim，不注入全文，03 §6）。"""
        try:
            stats = await self.knowledge.stats(trip.trip_id)
        except Exception:  # noqa: BLE001
            return "（知识库不可用）"
        if not stats.chunk_count:
            return "（知识库还是空的：用户贴攻略链接或派子 Agent 调研后会自动入库）"
        current = trip.next_unconfirmed_day()
        hits = await self.knowledge.query(
            trip.trip_id, day_index=current, limit=5
        )
        head = (
            f"- 已入库素材：{stats.chunk_count} chunks / {stats.document_count} 篇"
            f"（{ ' · '.join(f'{k} {v}' for k, v in stats.by_origin.items()) }）"
        )
        rows = []
        for chunk in hits:
            tag_bits = []
            if chunk.tags.places:
                tag_bits.append("/".join(chunk.tags.places[:3]))
            if chunk.tags.days:
                tag_bits.append("Day " + ",".join(str(d) for d in chunk.tags.days))
            if chunk.tags.topics:
                tag_bits.append("/".join(chunk.tags.topics[:3]))
            tags = "{" + "、".join(tag_bits) + "}" if tag_bits else "{}"
            body = chunk.claim or chunk.quote or chunk.text[:120]
            rows.append(
                f"  - ref={chunk.source_ref} · 《{chunk.title or '素材'}》 · tags:{tags}"
                f" · status:{chunk.status}\n    「{body[:160]}」"
            )
        return "\n".join([head, "- 与当前天相关的 top chunks："] + rows)

    def _render_plan_context(self, trip: Trip, request: ChatRequest) -> str:
        """trip JSON 分级注入（02 §6）：骨架/待确认全量，已确认压缩，@天展开。"""
        focus: set[int] = set()
        for tag in request.context_tags or []:
            if tag.day_index:
                focus.add(int(tag.day_index))
        current = trip.next_unconfirmed_day()
        if current is not None:
            focus.add(current)
        confirmed = [d for d in trip.days if d.status == DayStatus.CONFIRMED]
        last_confirmed = max((d.day_index for d in confirmed), default=None)
        if last_confirmed is not None:
            focus.add(last_confirmed)
        full_days = [
            d for d in trip.days
            if d.status != DayStatus.CONFIRMED or d.day_index in focus
        ]
        compact = [d for d in trip.days if d not in full_days]

        parts: list[str] = [
            f"行程状态：{trip.status.value} · 已确认 {trip.confirmed_count}/{len(trip.days)} 天"
            f" · 骨架确认={trip.skeleton_confirmed} · 景点确认={trip.spots_confirmed}"
            f" · flow={trip.plan_flow.value}"
        ]
        if trip.spot_candidates:
            parts.append("## 景点确认（S1.5，服务端持有）")
            selected = set(trip.spot_selection.selected_ids)
            if len(trip.spot_candidates) <= 12:
                for candidate in trip.spot_candidates:
                    bits = [
                        f"{candidate.candidate_id} · {candidate.name}",
                        f"区域：{candidate.region or '未填'}",
                        f"建议：{candidate.suggested_hours:g}h"
                        if candidate.suggested_hours
                        else "建议：未填",
                        "已选" if candidate.candidate_id in selected else "未选",
                    ]
                    if candidate.needs_verification:
                        bits.append("待定位")
                    if candidate.origin == "user":
                        bits.append("用户补充")
                    if candidate.why:
                        bits.append(f"理由：{candidate.why}")
                    parts.append(" · ".join(bits))
            else:
                chosen = [
                    item.name
                    for item in trip.spot_candidates
                    if item.candidate_id in selected
                ]
                parts.append(
                    f"候选池共 {len(trip.spot_candidates)} 个（完整 ID/坐标/理由见下方全量 JSON；"
                    "不要人为截断）。已选 "
                    + (f"{len(selected)} 个：{'、'.join(chosen)}" if chosen else "0 个")
                )
            if trip.spot_selection.requirements:
                parts.append(
                    "用户补充要求："
                    + "；".join(trip.spot_selection.requirements[-5:])
                )
            if trip.spots_confirmed:
                parts.append(
                    "锁定清单："
                    + "、".join(
                        item.name for item in trip.locked_spot_candidates
                    )
                )
        if trip.plan_flow == PlanFlow.PROGRESSIVE and not trip.days:
            if not trip.spot_candidates:
                parts.append(
                    "## 当前阶段：S1.5 景点确认（还没有候选）\n"
                    "下一步必须 call propose_spots 提交尽可能完整的候选景点（所有值得去的，不要人为卡数量），"
                    "不要给路线方案；候选坐标/来源只能来自 search_poi / recall_research。"
                )
            elif not trip.spots_confirmed:
                selected_count = len(trip.spot_selection.selected_ids)
                if selected_count:
                    parts.append(
                        "## 当前阶段：S1.5 景点确认（用户已选 "
                        + str(selected_count)
                        + " 个）\n"
                        "先处理用户补充的景点/要求（search_poi → propose_spots 更新完整清单），"
                        "再对关键路段调用 plan_route 核实车程；然后只在正文说明整体取舍、顺路程度、"
                        "时间是否紧张（不排到天），最后发 ask_user(purpose=\"spots_lock\") 问是否同意。"
                    )
                else:
                    parts.append(
                        "## 当前阶段：S1.5 景点确认（等用户勾选）\n"
                        "服务端已经发出景点多选卡；不要重复发卡，也不要给路线方案。"
                    )
            else:
                parts.append(
                    "## 当前阶段：S1.5 已完成，进入 S2 路线方案\n"
                    "景点清单已锁定（写进 constraints.must_go，排不进行程会报错）。"
                    "下一步：基于锁定清单给 2–3 条路线方案，说明每条怎么覆盖清单/代价，"
                    "再用 ask_user(purpose=\"outline\") 让用户选。不要改锁定清单。"
                )
        pending = [d for d in trip.days if d.status != DayStatus.CONFIRMED]
        if pending:
            parts.append("## 骨架/待确认（全量注入）")
            for day in pending:
                parts.append(self._one_day_line(day))
        if compact:
            parts.append("## 已确认（细节从略；需要时用 @Day N 让我展开）")
            for day in compact:
                names = "/".join(
                    stop.poi.name.split(" · ")[-1] for stop in day.stops
                )
                parts.append(
                    f"Day {day.day_index} · confirmed · {day.theme or ''} · "
                    f"stops：{names or '（无）'}"
                )
        payload = {
            "trip_id": trip.trip_id,
            "title": trip.title,
            "version": trip.version,
            "status": trip.status.value,
            "skeleton_confirmed": trip.skeleton_confirmed,
            "spots_confirmed": trip.spots_confirmed,
            "spot_candidates": [
                item.model_dump(mode="json") for item in trip.spot_candidates
            ],
            "spot_selection": trip.spot_selection.model_dump(mode="json"),
            "locked_spot_ids": list(trip.locked_spot_ids),
            "constraints": trip.constraints.model_dump(mode="json"),
            "days": [day.model_dump(mode="json") for day in full_days],
            "decision_log": [e.model_dump(mode="json") for e in trip.decision_log[-20:]],
            "revision_log": [r.model_dump(mode="json") for r in trip.revision_log[-3:]],
        }
        parts.append("## 全量 JSON（只含上面列出的天）")
        parts.append("```json\n" + json.dumps(payload, ensure_ascii=False, default=str) + "\n```")
        return "\n".join(parts)

    @staticmethod
    def _one_day_line(day) -> str:
        anchors = "/".join(stop.poi.name.split(" · ")[-1] for stop in day.stops) or "（未定）"
        stay = next(
            (
                stop.poi.name.split(" · ")[-1]
                for stop in day.stops
                if any(act.type == "stay" for act in stop.activities)
            ),
            None,
        ) or getattr(day, "overnight", None)
        bits = [f"Day {day.day_index} · {day.status.value}", f"主题：{day.theme or '未定'}"]
        if stay:
            bits.append(f"过夜：{stay}")
        bits.append(f"锚点：{anchors}")
        return " · ".join(bits)

    async def _build_messages(
        self,
        trip: Trip,
        request: ChatRequest,
        history: list[dict[str, str]],
        guide_note: str = "",
        opening_turn: bool = False,
    ) -> list[dict[str, Any]]:
        plan = trip.model_copy(deep=True)
        plan.revision_log = plan.revision_log[-5:]
        derived = validate_and_derive(plan, self.settings.demo_today if self.settings.demo_mode else None)
        conflicts = [
            {
                "type": c.type.value,
                "severity": c.severity.value,
                "day_index": c.day_index,
                "stop_id": c.stop_id,
                "activity_id": c.activity_id,
                "message": c.message,
                "suggested_fix": c.suggested_fix,
            }
            for c in derived.conflicts
        ]
        scope = scope_hint(
            [t.model_dump() for t in request.context_tags],
            [a.model_dump() for a in request.ask_answers] if request.ask_answers else None,
        )
        user_text = request.content
        if scope:
            user_text = f"{scope}\n\n{user_text}"
        # S1.5 阶段硬约束（最高优先级）：只靠长 prompt 里的顺序说明，真实模型会
        # 在调研后直接给路线/outline 卡（实测 2026-11-04）。这里把当前阶段写成
        # 本轮顶部硬规则，和 S0 开场卡同级；服务端还会在 emit 前拦 outline 卡。
        stage_hint = ""
        if not opening_turn and plan.plan_flow == PlanFlow.PROGRESSIVE and not plan.days:
            if not plan.spot_candidates:
                stage_hint = (
                    "\n\n# 本轮硬约束：S1.5 景点确认（还没有候选清单，最高优先级）\n"
                    "**本轮禁止给 2–3 条路线方案，禁止输出 `<ask_user purpose=\"outline\">`。**\n"
                    "如果本趟还没有 `dispatch_research` 调研记录：先完成 S1 调研。"
                    "调研完成后，先 `search_poi` 拿候选景点的坐标/来源，再调用 "
                    "`propose_spots` 提交尽可能完整的候选景点（所有值得去的，不要人为卡数量；按区域分组，每个带 why + source_refs）。\n"
                    "提交后只在正文用一两句话说明候选范围，然后停止；服务端会自动发多选卡。\n"
                    "即使上一轮已经做了调研、即使正文已经写了路线思路，也不要发 outline 卡。\n"
                )
            elif not plan.spots_confirmed:
                stage_hint = (
                    "\n\n# 本轮硬约束：S1.5 景点确认（清单未锁定，最高优先级）\n"
                    "**禁止给 2–3 条路线方案，禁止输出 `<ask_user purpose=\"outline\">`。**\n"
                    "先处理用户补充的景点/要求（search_poi → propose_spots 更新完整清单），"
                    "对已选景点用 `plan_route` 核实关键路段，正文只讲整体取舍/顺路/时间，"
                    "最后发 `ask_user(purpose=\"spots_lock\")` 问是否同意。\n"
                )
        system = (
            SYSTEM_PROMPT
            + (
                "\n\n# 本轮硬约束：S0 开场（新建行程第一轮）\n"
                "工具已关闭，本轮禁止调用任何工具。只用正文简短回应，并在最后输出且只输出"
                "一张 `<ask_user purpose=\"opening\">` 提问卡：最多 7 项，但**只问缺失项**；"
                "用户首句已经说过的只在正文一句话确认，不要重问；7 项都齐了就不发卡。"
                "攻略还在解析/只看到标题时，不要猜地名/天数，保持开放题。"
                "输出卡后立即停止，等用户回答。\n"
                if opening_turn
                else ""
            )
            + stage_hint
            + "\n\n# 今天\n"
            + (self.settings.demo_today.isoformat() if self.settings.demo_mode else datetime.now().date().isoformat())
            + "\n\n# 用户长期口味档案（服务端记忆，不要重复问）\n"
            + self._profile_hint()
            + "\n\n# 本趟决策记录（decision_log，服务端持有）\n"
            + self._decision_hint(plan)
            + "\n\n# 知识库（recall_research 可检索；引用只能用这里或本趟工具返回的 ref）\n"
            + await self._knowledge_hint(plan)
            + "\n\n# 本趟已获得的工具证据（source_ref 只能引用这里出现过的）\n"
            + await self._evidence_hint(trip.trip_id)
            + ("\n\n# 攻略抓取状态\n" + guide_note if guide_note else "")
            + "\n\n# 当前行程（权威文档，服务端持有）\n"
            + self._render_plan_context(plan, request)
            + "\n\n# 最近一次校验结果\n```json\n"
            + json.dumps(
                {
                    "conflicts": conflicts,
                    "budget": derived.budget_summary.model_dump(mode="json"),
                    "booking_count": len(derived.booking_timeline),
                    "ok": derived.ok,
                },
                ensure_ascii=False,
                default=str,
            )
            + "\n```\n"
        )
        messages: list[dict[str, Any]] = [{"role": "system", "content": system}]
        messages.extend(history)
        messages.append({"role": "user", "content": user_text})
        return messages


def _routing_payload(decision) -> dict[str, Any]:
    """路由记录：问题文本、各工具概率、所走分支、模型版本，供后续标定阈值（01 §2.3）。"""
    return {
        "intent": decision.intent.value,
        "degraded": decision.degraded,
        "reason": decision.reason,
        "forced": decision.forced,
        "released": decision.released,
        "gaps": decision.gaps.labels(),
        "model_version": decision.model_version,
        "records": decision.records[:12],
    }


def summary_from_call(call: ToolCall) -> str:
    if call.name == ToolName.DRAFT_ITINERARY:
        return "生成初版行程"
    if call.name == ToolName.PROPOSE_SPOTS:
        return call.arguments.get("summary") or "提交候选景点"
    if call.name == ToolName.UPDATE_ITINERARY:
        return call.arguments.get("summary") or "应用行程补丁"
    if call.name == ToolName.NOTE_PREFERENCE:
        return "记录偏好"
    return call.name
