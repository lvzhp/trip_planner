"""Agent 消息协议与新行程开场卡（回归 2026-11-02 DeepSeek 400）。

线上现象：新建行程第一句就派 dispatch_research，75s 超时后下一轮模型调用
报 `insufficient tool messages following tool_calls message`。根因是只读工具
提前流式发了 tool_result 后，下一轮 messages 里漏掉了对应的 tool 消息。
这里同时锁住「新行程第一轮先发开场卡、不开工具」的行为。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
import pytest_asyncio

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402
from app.db import Database, set_db  # noqa: E402


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'protocol.db'}",
        demo_mode=False,
        seed_demo=False,
        mock_latency_ms=0,
        runtime_settings_path=str(tmp_path / "runtime.json"),
    )


@pytest_asyncio.fixture
async def db(settings):
    database = Database(settings)
    await database.connect()
    set_db(database)
    yield database
    await database.close()


def test_has_detailed_brief_detects_requirements():
    from app.agent.loop import has_detailed_brief

    assert has_detailed_brief(
        "11 月去九寨沟，2 人，3 天，从成都出发 https://xhslink.cn/o/example"
    )
    assert has_detailed_brief(
        "我想 11 月中旬去九寨沟，2 个人，玩 3 天，从成都出发，高铁 "
        "https://xhslink.cn/o/example"
    )
    assert not has_detailed_brief(
        "https://xhslink.cn/o/a\nhttps://xhslink.cn/o/b"
    )
    assert not has_detailed_brief("我想去新疆旅游，给个推荐路线")
    assert has_detailed_brief(
        "两个人，三天，十一月，从成都出发，高铁 https://xhslink.cn/o/example"
    )
    assert not has_detailed_brief("九寨沟 3 天")
    # 没链接、没目的地：即使有日期/人数/天数/出发地/交通，也不能跳过开场卡
    assert not has_detailed_brief("2 人，3 天，11 月，从成都出发，高铁")


OPENING_CARD = """先确认几件事：

<ask_user>
{"purpose":"opening","intro":"为了排出合适的路线，先确认这几件事",
 "questions":[
  {"question":"去几天？","multi":false,
   "options":[{"id":"d3","label":"3 天"},{"id":"d8","label":"8 天"}]},
  {"question":"从哪个城市出发？","multi":false,"input":"city",
   "options":[{"id":"sh","label":"上海"},{"id":"bj","label":"北京"}]}
 ]}
</ask_user>"""

OUTLINE_CARD = """给你两条路线：

<ask_user>
{"purpose":"outline","intro":"选一条我来细化",
 "questions":[
  {"question":"走哪条？","multi":false,
   "options":[{"id":"a","label":"A · 北疆雪景线"},{"id":"b","label":"B · 南疆人文线"}]}
 ]}
</ask_user>"""


class FakeProvider:
    id = "fake"
    display_name = "Fake"

    def __init__(self, responses):
        self.responses = responses
        self.requests: list[list[dict]] = []
        self.offered_tools: list[list[dict]] = []

    async def chat(self, messages, tools, model):
        self.requests.append([dict(message) for message in messages])
        self.offered_tools.append(list(tools))
        return self.responses[min(len(self.requests) - 1, len(self.responses) - 1)]


@pytest.mark.asyncio
async def test_new_progressive_trip_disables_tools_and_asks_opening(settings, db, monkeypatch):
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.tools.registry import ToolRegistry

    fake = FakeProvider([ProviderResponse(content=OPENING_CARD, finish_reason="stop")])
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))
    trip = Trip(
        trip_id="new-opening",
        title="新行程",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    events = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="马上12月1号了，我想去新疆旅游，给个推荐路线",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    # 第一轮完全不给工具：模型没有被诱导去 dispatch_research 的机会
    assert fake.offered_tools == [[]]
    assert "本轮硬约束：S0 开场" in fake.requests[0][0]["content"]
    asks = [event for event in events if event.type.value == "ask_user"]
    assert asks and asks[0].payload["purpose"] == "opening"
    assert not any(event.type.value in {"tool_call", "subagent"} for event in events)


@pytest.mark.asyncio
async def test_after_opening_card_tools_are_available_again(settings, db, monkeypatch):
    """开场卡发过之后不能一直拦着：用户回答的下一轮要恢复正常工具路由。"""

    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.agent.routing import Intent, RoutingDecision
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.tools.registry import ToolRegistry

    fake = FakeProvider(
        [
            ProviderResponse(content=OPENING_CARD, finish_reason="stop"),
            ProviderResponse(content="收到，我开始调研。", finish_reason="stop"),
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))

    async def fake_decide(**kwargs):
        return RoutingDecision(intent=Intent.CLARIFY, allowed={"web_search"})

    monkeypatch.setattr(loop.router, "decide", fake_decide)
    trip = Trip(
        trip_id="new-opening-answer",
        title="新行程",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    first = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="马上12月1号了，我想去新疆旅游，给个推荐路线",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]
    ask_id = next(event.payload["ask_id"] for event in first if event.type.value == "ask_user")

    second = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="（回答提问）去几天：8 天；从哪个城市出发：上海",
                ask_id=ask_id,
                ask_answers=[{"question_index": 0, "option_ids": ["d8"]}],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    assert fake.offered_tools[0] == []
    assert fake.offered_tools[1], "回答开场卡后应恢复正常工具清单"
    assert not any(event.type.value == "ask_user" for event in second)


@pytest.mark.asyncio
async def test_new_progressive_trip_falls_back_to_default_opening_card(settings, db, monkeypatch):
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.tools.registry import ToolRegistry

    fake = FakeProvider([ProviderResponse(content="好的，我先了解一下你的偏好。", finish_reason="stop")])
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))
    trip = Trip(
        trip_id="new-opening-fallback",
        title="新行程",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    events = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="我想去新疆但不知道怎么排",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    asks = [event for event in events if event.type.value == "ask_user"]
    assert asks, "新行程第一轮没拿到有效卡时必须由服务端兜底发卡"
    assert len(asks[0].payload["questions"]) == 7
    assert asks[0].payload["purpose"] == "opening"


@pytest.mark.asyncio
async def test_new_progressive_trip_replaces_outline_card_with_opening(settings, db, monkeypatch):
    """第一轮模型抢跑「路线方案卡」也不行：S0 必须先收集基本信息。"""

    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.tools.registry import ToolRegistry

    fake = FakeProvider([ProviderResponse(content=OUTLINE_CARD, finish_reason="stop")])
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))
    trip = Trip(
        trip_id="new-opening-outline",
        title="新行程",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    events = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="马上12月1号了，我想去新疆旅游，给个推荐路线",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    asks = [event for event in events if event.type.value == "ask_user"]
    assert asks and asks[0].payload["purpose"] == "opening"
    assert len(asks[0].payload["questions"]) == 7


@pytest.mark.asyncio
async def test_new_progressive_trip_ignores_tool_call_and_emits_opening(settings, db, monkeypatch):
    """复刻线上：模型第一轮就想 dispatch_research，也必须先给用户开场卡。"""

    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.schemas.tools import ToolCall
    from app.tools.registry import ToolRegistry

    fake = FakeProvider(
        [
            ProviderResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="call_research",
                        name="dispatch_research",
                        arguments={"tasks": [{"task_id": "t1", "role": "route", "goal": "新疆冬季路线"}]},
                    )
                ],
                finish_reason="tool_calls",
            )
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))
    trip = Trip(
        trip_id="new-opening-toolcall",
        title="新行程",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    events = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="马上12月1号了，我想去新疆旅游，给个推荐路线",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    assert fake.offered_tools == [[]]
    assert not any(event.type.value in {"tool_call", "subagent"} for event in events)
    asks = [event for event in events if event.type.value == "ask_user"]
    assert asks and asks[0].payload["purpose"] == "opening"
    assert len(asks[0].payload["questions"]) == 7


@pytest.mark.asyncio
async def test_read_tool_result_is_echoed_back_to_model(settings, db, monkeypatch):
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.agent.routing import Intent, RoutingDecision
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import Trip
    from app.schemas.tools import ToolCall, ToolOutcome
    from app.tools.registry import ToolRegistry

    fake = FakeProvider(
        [
            ProviderResponse(
                content="",
                tool_calls=[
                    ToolCall(
                        id="call_read",
                        name="web_search",
                        arguments={"query": "新疆 12 月 冬季 路线"},
                    )
                ],
                finish_reason="tool_calls",
            ),
            ProviderResponse(content="查完了，给你两条冬季路线。", finish_reason="stop"),
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)

    registry = ToolRegistry(settings, db)

    async def fake_execute(name, args, *a, **kw):
        return ToolOutcome(
            ok=True,
            tool=name,
            summary="ok",
            data={"conclusion": "冬季可去", "results": []},
        )

    monkeypatch.setattr(registry, "execute", fake_execute)

    loop = AgentLoop(settings, db, registry)

    async def fake_decide(**kwargs):
        return RoutingDecision(intent=Intent.QA, allowed={"web_search"})

    monkeypatch.setattr(loop.router, "decide", fake_decide)
    trip = Trip(trip_id="tool-protocol", title="t", version=0)
    await db.upsert_trip(trip, 0)

    events = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(
                content="查一下新疆冬天怎么玩",
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    assert len(fake.requests) == 2
    second = fake.requests[1]
    assert any(
        message.get("role") == "assistant" and message.get("tool_calls")
        for message in second
    ), second
    tool_messages = [message for message in second if message.get("role") == "tool"]
    call_read = [message for message in tool_messages if message.get("tool_call_id") == "call_read"]
    assert call_read, f"assistant.tool_calls 后缺 tool 消息：{second}"
    assert "tool_result_missing" not in call_read[-1]["content"]
    assert "冬季可去" in call_read[-1]["content"]
    assert any(event.type.value == "tool_result" for event in events)


@pytest.mark.asyncio
async def test_dispatch_research_ignores_generic_tool_timeout(settings, db, monkeypatch):
    """dispatch_research 不能套 75s 通用工具超时：那会 cancel 整批子 Agent。"""

    import asyncio

    from app.schemas.tools import ToolOutcome
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    # 只测超时分支，不让 _source_for 因为缺 key 提前返回 not_configured
    monkeypatch.setattr(registry, "_configured", lambda name: True)

    async def slow_dispatch(*args, **kwargs):
        await asyncio.sleep(0.15)
        return ToolOutcome(
            ok=True,
            tool="dispatch_research",
            summary="慢但成功",
            data={"source": "subagents", "results": []},
        )

    monkeypatch.setattr(registry, "_dispatch", slow_dispatch)
    registry.settings.tool_timeout_seconds = 0.05

    outcome = await registry.execute(
        "dispatch_research",
        {"tasks": [{"task_id": "t1", "role": "route", "goal": "查冬季路况"}]},
        "real",
        trip_id="timeout-regression",
        turn_id="turn-1",
    )

    assert outcome.ok is True
    assert outcome.summary == "慢但成功"


@pytest.mark.asyncio
async def test_router_keeps_dispatch_research_after_first_research(settings, db):
    """首次调研之后，渐进式流程的补查也不能被路由剔掉。"""

    from app.agent.routing import Intent, ToolRouter
    from app.schemas.plan import PlanFlow, Trip, TripStatus
    from app.tools.registry import ToolRegistry

    router = ToolRouter(settings, ToolRegistry(settings, db))
    router.jev.key = ""  # 强制降级，测试不发 Jev 网络请求

    trip = Trip(
        trip_id="router-research",
        title="t",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    decision = await router.decide(
        trip=trip,
        text="补查一下禾木冬季路况和摆渡车",
        has_research=True,
        intent_override=Intent.REPLAN,
    )
    assert "dispatch_research" in decision.allowed

    trip.status = TripStatus.COMPLETE
    decision = await router.decide(
        trip=trip,
        text="定稿后再补查一下",
        has_research=True,
        intent_override=Intent.REPLAN,
    )
    assert "dispatch_research" not in decision.allowed


@pytest.mark.asyncio
async def test_history_does_not_feed_model_errors_back(settings, db):
    """失败那一轮的错误提示只该给用户看，重试时不能再喂回模型。"""

    from app.agent.loop import AgentLoop
    from app.schemas.events import EventType
    from app.schemas.plan import Trip
    from app.tools.registry import ToolRegistry

    loop = AgentLoop(settings, db, ToolRegistry(settings, db))
    trip = Trip(trip_id="history-errors", title="t", version=0)
    await db.upsert_trip(trip, 0)
    turn_id = await db.create_turn(trip.trip_id, "fake")
    await loop._emit(
        trip.trip_id,
        turn_id,
        EventType.MESSAGE,
        {"role": "user", "text": "马上12月1号了，我想去新疆", "at": "10:00"},
    )
    await loop._emit(
        trip.trip_id,
        turn_id,
        EventType.MESSAGE,
        {
            "role": "assistant",
            "text": "模型调用失败：deepseek HTTP 400: insufficient tool messages",
            "at": "10:00",
            "error": True,
        },
    )

    history = await loop._history_messages(trip.trip_id)
    assert [message["content"] for message in history] == ["马上12月1号了，我想去新疆"]


def test_ensure_tool_message_pairs_repairs_missing_tool_messages():
    from app.agent.loop import _ensure_tool_message_pairs

    messages = [
        {"role": "user", "content": "x"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "a", "type": "function", "function": {"name": "x", "arguments": "{}"}},
                {"id": "b", "type": "function", "function": {"name": "y", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": "a", "content": "{}"},
        {"role": "user", "content": "y"},
    ]

    assert _ensure_tool_message_pairs(messages) is True
    assert [message["role"] for message in messages] == ["user", "assistant", "tool", "tool", "user"]
    assert messages[3]["tool_call_id"] == "b"
    assert "tool_result_missing" in messages[3]["content"]
    # 已经配对的消息不重复修补
    assert _ensure_tool_message_pairs(messages) is False


@pytest.mark.asyncio
async def test_llm_propose_spots_emits_server_generated_card(settings, db, monkeypatch):
    """真实 LLM 路径：propose_spots 写候选池 → 服务端补发多选卡。

    这条链路 Mock 不走 _apply_write，必须单独锁住：模型只写正文，选项由
    服务端从 Trip.spot_candidates 生成，避免模型抄 10+ 个选项时漏项/错别字。
    """
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.schemas.tools import ToolCall, ToolOutcome
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    # 前置调研证据（propose_spots 的硬门禁）
    await registry.sources.record_outcome(
        ToolOutcome(
            ok=True,
            tool="dispatch_research",
            summary="mock 调研",
            source_refs=["tool:dispatch_research:test"],
            data={"ok": True},
        ),
        trip_id="llm-spots",
    )
    evidence = await registry.execute(
        "search_poi", {"keyword": "天山天池"}, "mock", trip_id="llm-spots"
    )
    assert evidence.ok
    hit = evidence.data["results"][0]
    ref = evidence.source_refs[0]
    fake = FakeProvider(
        [
            ProviderResponse(content=OPENING_CARD, finish_reason="stop"),
            ProviderResponse(
                content="",
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCall(
                        id="propose-1",
                        name="propose_spots",
                        arguments={
                            "summary": "按片区提交候选",
                            "candidates": [
                                {
                                    "name": hit["name"],
                                    "region": "北疆 · 乌鲁木齐",
                                    "why": "乌市周边最稳的一站",
                                    "suggested_hours": 4,
                                    "lng": hit["lng"],
                                    "lat": hit["lat"],
                                    "amap_poi_id": hit.get("amap_poi_id"),
                                    "source_refs": [ref],
                                }
                            ],
                        },
                    )
                ],
            ),
            ProviderResponse(content="候选按片区列好了，先勾选。", finish_reason="stop"),
            ProviderResponse(
                content="",
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCall(
                        id="route-1",
                        name="plan_route",
                        arguments={
                            "from": hit["name"],
                            "to": "布尔津五彩滩",
                            "mode": "drive",
                        },
                    )
                ],
            ),
            ProviderResponse(
                content=(
                    "整体看：天山天池和乌市同区，后面北上的点跨区；"
                    "3 天把这两个都塞进去会偏紧。\n"
                    "<ask_user>\n"
                    '{"purpose":"spots_lock","intro":"按这些景点和取舍，整体安排可行吗？",'
                    '"questions":[{"question":"确认锁定这份景点清单？","multi":false,'
                    '"options":[{"id":"lock","label":"同意，锁定清单"},'
                    '{"id":"adjust","label":"还要调整"}]}]}\n'
                    "</ask_user>"
                ),
                finish_reason="stop",
            ),
            ProviderResponse(
                content=(
                    "清单已锁定。给你两条路线：\n"
                    "<ask_user>\n"
                    '{"purpose":"outline","intro":"选一条我来出骨架",'
                    '"questions":[{"question":"走哪条？","multi":false,'
                    '"options":[{"id":"a","label":"A · 北疆小环线"},'
                    '{"id":"b","label":"B · 城市慢线"}]}]}\n'
                    "</ask_user>"
                ),
                finish_reason="stop",
            ),
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, registry)
    trip = Trip(
        trip_id="llm-spots",
        title="LLM 景点确认",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    first = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(content="五一去新疆", model={"provider": "deepseek", "model": "deepseek-flash"}),
        )
    ]
    opening = [event for event in first if event.type.value == "ask_user"]
    assert opening and opening[0].payload["purpose"] == "opening"

    current = await db.get_trip("llm-spots")
    second = [
        event
        async for event in loop.stream(
            current,
            ChatRequest(
                content="（回答提问）",
                ask_answers=[{"question_index": 0, "option_ids": ["d3"]}],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]
    asks = [event for event in second if event.type.value == "ask_user"]
    assert asks and asks[-1].payload["purpose"] == "spots"
    options = asks[-1].payload["questions"][0]["options"]
    assert len(options) == 1
    assert options[0]["id"].startswith("sc_")

    current = await db.get_trip("llm-spots")
    assert len(current.spot_candidates) == 1
    assert current.spot_candidates[0].name == hit["name"]
    assert current.spots_confirmed is False
    assert any(
        "propose_spots" in {tool.get("function", {}).get("name") for tool in offered}
        for offered in fake.offered_tools
    )

    # ---- 用户提交多选 → 服务端落选择 → 模型 plan_route + spots_lock ----
    spots_ask = asks[-1].payload
    candidate_id = options[0]["id"]
    third = [
        event
        async for event in loop.stream(
            current,
            ChatRequest(
                content="（回答提问）",
                ask_id=spots_ask["ask_id"],
                ask_answers=[
                    {
                        "question_index": 0,
                        "option_ids": [candidate_id],
                        "note": "",
                        "free_text": "不想爬山",
                    }
                ],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]
    asks3 = [event for event in third if event.type.value == "ask_user"]
    assert asks3 and asks3[-1].payload["purpose"] == "spots_lock"
    current = await db.get_trip("llm-spots")
    assert current.spot_selection.selected_ids == [candidate_id]
    assert "不想爬山" in current.spot_selection.requirements
    assert any(event.type.value == "tool_result" for event in third)

    # ---- 用户点同意 → 服务端锁定（写 must_go）→ 才进入 S2 路线方案 ----
    lock_ask = asks3[-1].payload
    fourth = [
        event
        async for event in loop.stream(
            current,
            ChatRequest(
                content="（回答提问）",
                ask_id=lock_ask["ask_id"],
                ask_answers=[{"question_index": 0, "option_ids": ["lock"]}],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]
    asks4 = [event for event in fourth if event.type.value == "ask_user"]
    assert asks4 and asks4[-1].payload["purpose"] == "outline"
    current = await db.get_trip("llm-spots")
    assert current.spots_confirmed is True
    assert [ref.name for ref in current.constraints.must_go] == [hit["name"]]
    assert any(
        entry.kind == "confirm" and "景点清单锁定" in entry.text
        for entry in current.decision_log
    )


@pytest.mark.asyncio
async def test_outline_card_is_blocked_before_spots_confirmed(settings, db, monkeypatch):
    """回归：模型调研后直接给路线 + outline 卡，必须被服务端拉回 S1.5。

    真实链路实测（2026-11-04）：模型会忽略 prompt 里的阶段顺序，调研后直接发
    outline 卡。服务端必须拦下这张卡，注入纠正并从同一个回合继续，让模型
    调用 propose_spots 发候选多选卡，而不是把用户带进老的 S2。
    """
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.schemas.tools import ToolCall, ToolOutcome
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    await registry.sources.record_outcome(
        ToolOutcome(
            ok=True,
            tool="dispatch_research",
            summary="mock 调研",
            source_refs=["tool:dispatch_research:test"],
            data={"ok": True},
        ),
        trip_id="stage-guard",
    )
    evidence = await registry.execute(
        "search_poi", {"keyword": "天山天池"}, "mock", trip_id="stage-guard"
    )
    hit = evidence.data["results"][0]
    ref = evidence.source_refs[0]

    route_with_outline = (
        "调研回来了，给你三条路线：\n"
        "A · 全景环线\nB · 河谷慢线\nC · 跨城线\n"
        "<ask_user>\n"
        '{"purpose":"outline","intro":"选一条我来出骨架",'
        '"questions":[{"question":"走哪条？","multi":false,'
        '"options":[{"id":"a","label":"A · 全景环线"},'
        '{"id":"b","label":"B · 河谷慢线"}]}]}\n'
        "</ask_user>"
    )
    fake = FakeProvider(
        [
            ProviderResponse(content=OPENING_CARD, finish_reason="stop"),
            ProviderResponse(content=route_with_outline, finish_reason="stop"),
            ProviderResponse(
                content="",
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCall(
                        id="spots-1",
                        name="propose_spots",
                        arguments={
                            "summary": "被拉回后提交候选",
                            "candidates": [
                                {
                                    "name": hit["name"],
                                    "region": "北疆 · 乌鲁木齐",
                                    "why": "乌市周边最稳的一站",
                                    "suggested_hours": 4,
                                    "lng": hit["lng"],
                                    "lat": hit["lat"],
                                    "amap_poi_id": hit.get("amap_poi_id"),
                                    "source_refs": [ref],
                                }
                            ],
                        },
                    )
                ],
            ),
            ProviderResponse(content="先按片区列候选，勾选想去的。", finish_reason="stop"),
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, registry)
    trip = Trip(
        trip_id="stage-guard",
        title="阶段门禁",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    first = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(content="五一去新疆", model={"provider": "deepseek", "model": "deepseek-flash"}),
        )
    ]
    opening = [event for event in first if event.type.value == "ask_user"]
    assert opening and opening[0].payload["purpose"] == "opening"

    current = await db.get_trip("stage-guard")
    second = [
        event
        async for event in loop.stream(
            current,
            ChatRequest(
                content="（回答提问）",
                ask_answers=[{"question_index": 0, "option_ids": ["d3"]}],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    asks = [event.payload for event in second if event.type.value == "ask_user"]
    assert asks, "拉回后必须给出景点多选卡"
    assert all(item.get("purpose") != "outline" for item in asks), "outline 卡必须被拦下"
    assert asks[-1]["purpose"] == "spots"
    assert any(
        event.type.value == "system_message"
        and "先暂停路线方案" in (event.payload.get("text") or "")
        for event in second
    )
    current = await db.get_trip("stage-guard")
    assert len(current.spot_candidates) == 1
    assert current.spots_confirmed is False


@pytest.mark.asyncio
async def test_llm_preview_routes_emits_route_preview_card(settings, db, monkeypatch):
    """preview_routes → loop 逐段 plan_route → route_preview 事件（对话内地图卡）。

    没有外呼 key 时逐段路线取不到，服务端应退化成两点直线 + warning，而不是失败。
    """
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.llm.providers import ProviderResponse
    from app.schemas.api import ChatRequest
    from app.schemas.plan import PlanFlow, Trip
    from app.schemas.tools import ToolCall
    from app.tools.registry import ToolRegistry

    fake = FakeProvider(
        [
            ProviderResponse(content=OPENING_CARD, finish_reason="stop"),
            ProviderResponse(
                content="",
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCall(
                        id="preview-1",
                        name="preview_routes",
                        arguments={
                            "title": "两条走法",
                            "intro": "点 tab 看实际里程",
                            "options": [
                                {
                                    "option_id": "a",
                                    "label": "A · 正向",
                                    "recommended": True,
                                    "stops": [{"name": "天山天池"}, {"name": "可可托海景区"}],
                                }
                            ],
                        },
                    )
                ],
            ),
            ProviderResponse(content="图已生成，点 tab 看两条走法。", finish_reason="stop"),
        ]
    )
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    registry = ToolRegistry(settings, db)
    loop = AgentLoop(settings, db, registry)
    trip = Trip.model_validate(
        {
            "trip_id": "preview-loop",
            "title": "预览卡",
            "version": 0,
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
    await db.upsert_trip(trip, 0)

    first = [
        event
        async for event in loop.stream(
            trip,
            ChatRequest(content="五一去新疆", model={"provider": "deepseek", "model": "deepseek-flash"}),
        )
    ]
    assert any(event.type.value == "ask_user" for event in first)
    current = await db.get_trip("preview-loop")
    second = [
        event
        async for event in loop.stream(
            current,
            ChatRequest(
                content="（回答提问）",
                ask_answers=[{"question_index": 0, "option_ids": ["d3"]}],
                model={"provider": "deepseek", "model": "deepseek-flash"},
            ),
        )
    ]

    previews = [event for event in second if event.type.value == "route_preview"]
    assert previews, "preview_routes 必须发 route_preview 事件"
    payload = previews[0].payload
    assert payload["title"] == "两条走法"
    assert payload["options"][0]["label"] == "A · 正向"
    assert len(payload["options"][0]["stops"]) == 2
    leg = payload["options"][0]["legs"][0]
    assert leg["polyline"] == [[88.1247, 43.8842], [89.7204, 47.1912]]
    assert leg["minutes"] is None
    assert payload["options"][0]["warnings"], "没取到真实路线时必须给出 warning"
    assert any(
        "preview_routes" in {tool.get("function", {}).get("name") for tool in offered}
        for offered in fake.offered_tools
    )
