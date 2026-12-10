"""中断续写（F4-v2）：续写必须复用原 turn_id，而不是新开一回合。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
import pytest_asyncio

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402
from app.db import Database, set_db  # noqa: E402
from app.seed.loader import load_template_trip  # noqa: E402


class FakeProvider:
    display_name = "Fake"

    def __init__(self, responses):
        self.responses = responses
        self.requests: list[list[dict]] = []

    async def chat(self, messages, tools, model, on_delta=None):
        self.requests.append([dict(message) for message in messages])
        return self.responses[min(len(self.requests) - 1, len(self.responses) - 1)]


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'resume.db'}",
        demo_mode=True,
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


@pytest.mark.asyncio
async def test_resume_reuses_turn_and_keeps_recorded_context(settings, db, monkeypatch):
    from app.agent import loop as loop_module
    from app.agent.loop import AgentLoop
    from app.agent.routing import Intent, RoutingDecision
    from app.llm.providers import ProviderResponse
    from app.tools.registry import ToolRegistry

    fake = FakeProvider([ProviderResponse(content="继续完成第 2 天。", finish_reason="stop")])
    monkeypatch.setattr(loop_module, "build_provider", lambda *_: fake)
    loop = AgentLoop(settings, db, ToolRegistry(settings, db))

    async def fake_decide(**kwargs):
        return RoutingDecision(intent=Intent.CLARIFY, allowed=set())

    monkeypatch.setattr(loop.router, "decide", fake_decide)

    trip = load_template_trip()
    await db.upsert_trip(trip, 0)
    turn_id = await db.create_turn(trip.trip_id, "deepseek/deepseek-flash")
    recorded = [
        {"role": "user", "content": "把第 2 天改轻松一点"},
        {"role": "assistant", "content": "好的，我先把上午的行程"},
    ]
    await db.finish_turn(turn_id, messages=recorded, status="cancelled")

    turn = await db.get_turn(trip.trip_id, turn_id)
    assert turn is not None

    events = [event async for event in loop.resume(trip, turn)]

    # 同一 turn_id，事件继续追加
    assert events
    assert all(event.turn_id == turn_id for event in events)
    # 续写不重复发用户消息
    assert not any(
        event.type.value == "message" and (event.payload or {}).get("role") == "user"
        for event in events
    )
    # 模型拿到的是「已记录上下文 + 续写指令」
    first_request = fake.requests[0]
    assert any(
        message.get("role") == "assistant" and "上午的行程" in (message.get("content") or "")
        for message in first_request
    )
    assert "继续上次被中断" in (first_request[-1].get("content") or "")

    # 没有新建 turn；原 turn 从 cancelled 收口为 done
    turns = await db.list_turns(trip.trip_id)
    assert len(turns) == 1
    saved = await db.get_turn(trip.trip_id, turn_id)
    assert saved is not None
    assert saved["status"] == "done"
    assert any(
        str(message.get("content") or "").startswith("继续上次被中断")
        for message in saved["messages"]
    )
