"""F3 / V2：停止事件与 token 事件协议的最小回归。"""

from __future__ import annotations

import pytest

from app.config import Settings


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'stop.db'}",
        demo_mode=True,
        seed_demo=True,
        mock_latency_ms=0,
        runtime_settings_path=str(tmp_path / "runtime_settings.json"),
    )


def test_partial_event_is_token():
    from app.agent.loop import AgentLoop

    event = AgentLoop._partial_event(None, "trip", "turn", "你好", "m1")  # type: ignore[arg-type]
    assert event.type.value == "token"
    assert event.seq == 0
    assert event.turn_id == "turn"
    assert event.payload["text"] == "你好"


def test_stop_turn_writes_replayable_system_event(settings):
    from fastapi.testclient import TestClient

    import app.main as main_module
    from app.config import get_settings

    get_settings.cache_clear()
    main_module.get_settings = lambda: settings
    with TestClient(main_module.app) as client:
        trip_id = "xj-2026-wuyi"
        first = client.post(
            f"/api/trips/{trip_id}/turns/turn-stopped/stop", json={"segments": 3}
        )
        assert first.status_code == 200
        event = first.json()["event"]
        assert event["type"] == "system_message"
        assert event["payload"]["text"] == "已停止 · 保留已生成的 3 段"
        assert event["payload"]["kind"] == "stopped"
        assert event["payload"]["stoppedTurnId"] == "turn-stopped"

        # 幂等：重复点停止不会重复写事件
        again = client.post(
            f"/api/trips/{trip_id}/turns/turn-stopped/stop", json={"segments": 3}
        )
        assert again.status_code == 200
        assert again.json()["event"]["seq"] == event["seq"]

        # 回放接口能读到（刷新/断线重连不丢）
        replay = client.get(f"/api/trips/{trip_id}/events?after_seq=0").json()["events"]
        assert any(
            item["type"] == "system_message"
            and item["payload"].get("stoppedTurnId") == "turn-stopped"
            for item in replay
        )
    get_settings.cache_clear()
