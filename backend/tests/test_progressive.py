"""progressive-plan 01–05 的行为测试（P1–P4）。

覆盖 05 §4 的测试矩阵：schema 迁移 / 状态迁移边 / validator 分档 /
服务端硬约束 / confirm 端点 / 知识库 / fetch_guide / 注入 / Mock 全脚本。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
import pytest_asyncio

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402
from app.core.lifecycle import (  # noqa: E402
    ConfirmConflict,
    DayTransitionError,
    apply_day_status_transition,
    confirm_day,
)
from app.core.plan_engine import PlanValidationError, apply_ops, draft_trip  # noqa: E402
from app.core.validator import hard_errors, validate_and_derive  # noqa: E402
from app.db import Database, set_db  # noqa: E402
from app.schemas.plan import (  # noqa: E402
    DayStatus,
    PlanFlow,
    PoiRef,
    Trip,
    TripStatus,
)
from app.schemas.research import (  # noqa: E402
    Confidence,
    Finding,
    FindingKind,
    Findings,
    FindingsStatus,
    ResearchRole,
    ResearchTask,
)
from app.schemas.sources import Evidence, SourceType  # noqa: E402
from app.services.guide_fetcher import (  # noqa: E402
    GuideFetcher,
    extract_urls,
    ssrf_reason,
)
from app.services.knowledge_base import KnowledgeBase, split_into_chunks  # noqa: E402
from app.services.page_fetcher import (  # noqa: E402
    PageDocument,
    PageFetchError,
    parse_page,
    xhs_link_issue,
)
from app.services.source_registry import SourceRegistry  # noqa: E402


@pytest.fixture
def settings(tmp_path) -> Settings:
    return Settings(
        _env_file=None,
        database_url=f"sqlite:///{tmp_path / 'progressive.db'}",
        demo_mode=False,
        seed_demo=False,
        mock_latency_ms=0,
        runtime_settings_path=str(tmp_path / "runtime_settings.json"),
        **{"deepseek_api_key": "", "tavily_api_key": "", "amap_web_key": ""},
    )


@pytest_asyncio.fixture
async def db(settings):
    database = Database(settings)
    await database.connect()
    set_db(database)
    yield database
    await database.close()


# --------------------------------------------------------------------------
# 构造小行程
# --------------------------------------------------------------------------


def _stop(name: str, *, ref: str, lng: float | None = 87.0, lat: float | None = 48.0) -> dict:
    return {
        "stop_id": f"s_{name}",
        "poi": {"name": name, "lng": lng, "lat": lat, "source_ref": ref},
        "activities": [],
    }


def _day(index: int, status: DayStatus, *, names=("甲", "乙")) -> dict:
    return {
        "day_index": index,
        "date": f"2026-05-0{index}",
        "theme": f"主题 {index}",
        "status": status.value,
        "stops": [_stop(f"{name}{index}", ref=f"poi:seed:{name}{index}") for name in names],
    }


def _progressive_trip(*statuses: DayStatus) -> Trip:
    return Trip.model_validate(
        {
            "trip_id": "prog-test",
            "title": "渐进式测试",
            "version": 1,
            "plan_flow": "progressive",
            "skeleton_confirmed": True,
            "constraints": {
                "destination": "新疆",
                "date_range": {"start": "2026-05-01", "end": "2026-05-03"},
                "travelers": 2,
            },
            "days": [_day(i + 1, status) for i, status in enumerate(statuses)],
        }
    )


def _fill_day(trip: Trip, day_index: int) -> list[dict]:
    day = trip.find_day(day_index)
    assert day is not None
    return [
        {
            "op": "insert_activity",
            "stop_id": day.stops[0].stop_id,
            "activity": {
                "type": "visit",
                "title": "进景区",
                "time_window": {"start": "10:00", "end": "12:00"},
            },
        }
    ]


# --------------------------------------------------------------------------
# P1 · schema 与迁移语义
# --------------------------------------------------------------------------


def test_legacy_trip_reads_as_complete():
    legacy = Trip.model_validate(
        {
            "trip_id": "old",
            "version": 7,
            "days": [
                {"day_index": 1, "stops": [_stop("甲", ref="poi:seed:a")]},
                {"day_index": 2, "stops": [_stop("乙", ref="poi:seed:b")]},
            ],
        }
    )
    assert legacy.plan_flow == PlanFlow.LEGACY
    assert all(day.status == DayStatus.CONFIRMED for day in legacy.days)
    assert legacy.skeleton_confirmed is True
    assert legacy.status == TripStatus.COMPLETE


def test_progressive_trip_does_not_auto_complete():
    trip = _progressive_trip(DayStatus.CONFIRMED, DayStatus.PROPOSED)
    assert trip.status == TripStatus.PLANNING
    assert trip.progress == {"confirmed": 1, "total": 2}
    assert trip.next_unconfirmed_day() == 2


def test_decision_log_is_capped_keeping_confirms():
    trip = _progressive_trip(DayStatus.SKELETON)
    from app.schemas.plan import DECISION_LOG_LIMIT, DecisionEntry

    trip.decision_log = [
        DecisionEntry(
            seq=i,
            day_index=None,
            kind="preference",
            text=f"偏好 {i}",
            created_at="2026-01-01T00:00:00+00:00",
        )
        for i in range(DECISION_LOG_LIMIT + 10)
    ]
    trip.decision_log[-1] = DecisionEntry(
        seq=9999, day_index=None, kind="confirm", text="确认一条", created_at="2026-01-01T00:00:00+00:00"
    )
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    assert len(trip.decision_log) <= DECISION_LOG_LIMIT
    assert any(entry.kind == "confirm" for entry in trip.decision_log)


def test_illegal_transition_is_rejected():
    trip = _progressive_trip(DayStatus.SKELETON)
    with pytest.raises(DayTransitionError):
        apply_day_status_transition(trip, 1, DayStatus.CONFIRMED, source="agent")
    with pytest.raises(ConfirmConflict):
        confirm_day(trip, 1)


def test_transition_edges():
    trip = _progressive_trip(DayStatus.SKELETON)
    apply_day_status_transition(trip, 1, DayStatus.PROPOSED, source="agent")
    assert trip.find_day(1).status == DayStatus.PROPOSED
    apply_day_status_transition(trip, 1, DayStatus.CONFIRMED, source="confirm")
    assert trip.find_day(1).status == DayStatus.CONFIRMED
    apply_day_status_transition(trip, 1, DayStatus.PROPOSED, source="agent")
    assert trip.find_day(1).status == DayStatus.PROPOSED
    apply_day_status_transition(trip, 1, DayStatus.SKELETON, source="agent")
    assert trip.find_day(1).status == DayStatus.SKELETON


# --------------------------------------------------------------------------
# P2 · 服务端硬约束
# --------------------------------------------------------------------------


def test_skeleton_draft_rejects_activities():
    trip = _progressive_trip()
    payload = {
        "trip_id": "prog-test",
        "days": [
            {
                "day_index": 1,
                "theme": "骨架",
                "stops": [
                    {
                        **_stop("甲", ref="poi:seed:a"),
                        "activities": [
                            {
                                "type": "visit",
                                "title": "进景区",
                                "time_window": {"start": "09:00", "end": "10:00"},
                            }
                        ],
                    }
                ],
            }
        ],
    }
    with pytest.raises(PlanValidationError):
        draft_trip(trip, payload, policy="agent", flow="progressive")


def test_skeleton_draft_marks_skeleton_days():
    trip = _progressive_trip()
    payload = {
        "trip_id": "prog-test",
        "days": [
            {"day_index": 1, "theme": "D1", "stops": [_stop("甲", ref="poi:seed:a")]},
            {"day_index": 2, "theme": "D2", "stops": [_stop("乙", ref="poi:seed:b")]},
        ],
    }
    new, _diff = draft_trip(trip, payload, policy="agent", flow="progressive")
    assert all(day.status == DayStatus.SKELETON for day in new.days)
    assert new.skeleton_confirmed is False
    assert new.status == TripStatus.PLANNING


def test_skeleton_without_confirmation_cannot_fill():
    trip = _progressive_trip(DayStatus.SKELETON)
    trip.skeleton_confirmed = False
    with pytest.raises(PlanValidationError) as exc:
        apply_ops(trip, _fill_day(trip, 1), policy="agent", scope_days={1})
    assert "骨架还没有经过用户确认" in str(exc.value)

    trip.skeleton_confirmed = True
    new, _diff, _changed = apply_ops(trip, _fill_day(trip, 1), policy="agent", scope_days={1})
    assert new.find_day(1).status == DayStatus.PROPOSED


def test_scope_rejects_other_days():
    trip = _progressive_trip(DayStatus.SKELETON, DayStatus.SKELETON)
    with pytest.raises(PlanValidationError) as exc:
        apply_ops(trip, _fill_day(trip, 2), policy="agent", scope_days={1})
    assert "作用域校验拒绝" in str(exc.value)


def test_confirmed_day_change_downgrades():
    trip = _progressive_trip(DayStatus.CONFIRMED, DayStatus.CONFIRMED)
    trip.find_day(1).stops[0].activities = []
    ops = [
        {
            "op": "insert_activity",
            "stop_id": trip.find_day(1).stops[0].stop_id,
            "activity": {
                "type": "visit",
                "title": "新增",
                "time_window": {"start": "10:00", "end": "11:00"},
            },
        }
    ]
    new, _diff, changed = apply_ops(trip, ops, policy="agent", scope_days={1, 2})
    assert new.find_day(1).status == DayStatus.PROPOSED
    assert changed["downgraded_days"] == [1]
    assert new.status == TripStatus.PLANNING


def test_rest_direct_clean_edit_keeps_confirmed():
    trip = _progressive_trip(DayStatus.CONFIRMED)
    day = trip.find_day(1)
    day.stops[0].activities = []
    ops = [
        {
            "op": "insert_activity",
            "stop_id": day.stops[0].stop_id,
            "activity": {
                "type": "visit",
                "title": "新增",
                "time_window": {"start": "10:00", "end": "12:00"},
            },
        }
    ]
    new, _diff, changed = apply_ops(trip, ops, policy="agent", rest_direct=True)
    assert new.find_day(1).status == DayStatus.CONFIRMED
    assert changed["downgraded_days"] == []


def test_confirm_requires_proposed_and_writes_decision_log():
    trip = _progressive_trip(DayStatus.PROPOSED)
    day = trip.find_day(1)
    day.confirm_memo = "Day 1 · 选了 A 方案"
    trip, result = confirm_day(trip, 1, note="")
    assert result["day_status"] == "confirmed"
    assert result["progress"] == {"confirmed": 1, "total": 1}
    assert result["trip_status"] == "complete"
    assert day.confirm_memo is None
    assert any(entry.kind == "confirm" and "选了 A 方案" in entry.text for entry in trip.decision_log)


def test_confirm_blocked_by_day_error():
    trip = _progressive_trip(DayStatus.PROPOSED)
    day = trip.find_day(1)
    day.stops[0].poi.lng = 87.0
    day.stops[0].poi.lat = 48.0
    # 时间窗重叠（error? 这里用坐标缺来源制造硬错误）
    day.stops[0].poi.source_ref = None
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    derived = validate_and_derive(trip)
    assert any(c.type.value == "missing_coord_source" for c in derived.conflicts)
    with pytest.raises(ConfirmConflict) as exc:
        confirm_day(trip, 1)
    assert exc.value.reason == "validation"


def test_confirm_ignores_trip_level_errors_until_final():
    """逐天确认只看单天 + 相邻衔接；trip 级错误留到 S5 终验（01 §7.1）。"""
    trip = _progressive_trip(DayStatus.PROPOSED)
    trip.constraints.must_go = [
        {"name": "独库公路", "season_closure": {"open_from": "06-01", "open_to": "10-15"}}
    ]
    trip.find_day(1).date = None
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    updated, result = confirm_day(trip, 1)
    assert result["day_status"] == "confirmed"
    # 终验把 trip 级错误暴露出来，status 不置 complete
    assert result["final_check"]["ok"] is False


# --------------------------------------------------------------------------
# P1 · validator 分档
# --------------------------------------------------------------------------


def test_skeleton_validator_gating():
    trip = _progressive_trip(DayStatus.SKELETON)
    day = trip.find_day(1)
    # 骨架锚点：允许没有坐标，但必须有来源
    day.stops[0].poi.lng = None
    day.stops[0].poi.lat = None
    assert hard_errors(trip) == []
    derived = validate_and_derive(trip)
    assert [c.type.value for c in derived.conflicts] == []
    # 骨架天不查时间窗/节奏/餐饮；BUDGET 不计骨架天
    assert derived.budget_summary.food_est_total == 0.0
    assert derived.per_day_status[1] == DayStatus.SKELETON

    day.stops[0].poi.source_ref = None
    errors = hard_errors(trip)
    assert any("source_ref" in error for error in errors)


def test_skeleton_still_checks_season_closure():
    trip = _progressive_trip(DayStatus.SKELETON)
    trip.constraints.must_go = [
        {"name": "独库公路", "season_closure": {"open_from": "06-01", "open_to": "10-15"}}
    ]
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    derived = validate_and_derive(trip)
    assert any(c.type.value == "season_closed" for c in derived.conflicts)


def test_proposed_day_checks_full_matrix():
    trip = _progressive_trip(DayStatus.PROPOSED)
    day = trip.find_day(1)
    day.stops[0].activities = [
        {
            "activity_id": "a1",
            "type": "visit",
            "title": "甲",
            "time_window": {"start": "10:00", "end": "12:00"},
        },
        {
            "activity_id": "a2",
            "type": "visit",
            "title": "乙",
            "time_window": {"start": "11:00", "end": "13:00"},
        },
    ]
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    derived = validate_and_derive(trip)
    types = {c.type.value for c in derived.conflicts}
    assert "time_overlap" in types


# --------------------------------------------------------------------------
# P2 · confirm 端点（REST）
# --------------------------------------------------------------------------


def _client(settings):
    from fastapi.testclient import TestClient

    import app.main as main_module
    from app.config import get_settings

    get_settings.cache_clear()
    main_module.get_settings = lambda: settings
    return TestClient(main_module.app)


@pytest.mark.asyncio
async def test_confirm_endpoint_flow(settings, db):
    trip = Trip.model_validate(
        {
            "trip_id": "api-prog",
            "title": "API 渐进式",
            "version": 2,
            "plan_flow": "progressive",
            "skeleton_confirmed": True,
            "constraints": {"date_range": {"start": "2026-05-01", "end": "2026-05-02"}},
            "days": [
                {
                    "day_index": 1,
                    "date": "2026-05-01",
                    "status": "proposed",
                    "confirm_memo": "Day 1 · API 确认",
                    "stops": [
                        {
                            **_stop("甲", ref="poi:seed:a"),
                            "activities": [
                                {
                                    "activity_id": "a1",
                                    "type": "visit",
                                    "title": "甲",
                                    "time_window": {"start": "10:00", "end": "12:00"},
                                }
                            ],
                        }
                    ],
                },
                {"day_index": 2, "date": "2026-05-02", "status": "skeleton", "stops": [_stop("乙", ref="poi:seed:b")]},
            ],
        }
    )
    await db.upsert_trip(trip)

    with _client(settings) as client:
        bad = client.patch("/api/trips/api-prog/days/2/confirm", json={})
        assert bad.status_code == 409
        assert bad.json()["reason"] == "not_proposed"

        ok = client.patch("/api/trips/api-prog/days/1/confirm?advance=false", json={})
        assert ok.status_code == 200, ok.text
        body = ok.json()
        assert body["dayStatus"] == "confirmed"
        assert body["progress"] == {"confirmed": 1, "total": 2}
        assert body["tripStatus"] == "planning"

        detail = client.get("/api/trips/api-prog").json()
        assert detail["trip"]["days"][0]["status"] == "confirmed"
        assert any(
            entry["kind"] == "confirm" for entry in detail["trip"]["decisionLog"]
        )
        event_types = [e["type"] for e in detail["events"]]
        assert "day_confirmed" in event_types
        assert "system_message" in event_types

        again = client.patch("/api/trips/api-prog/days/1/confirm", json={})
        assert again.status_code == 409
        assert again.json()["reason"] == "not_proposed"


# --------------------------------------------------------------------------
# P3 · 知识库
# --------------------------------------------------------------------------


def _guide_body() -> str:
    return (
        "北疆 8 天环线怎么走\n\n"
        + "很多人第一晚就住在乌鲁木齐，第二天一早出发去可可托海。"
        + "可可托海的核心是神钟山和额尔齐斯大峡谷，徒步一圈大约三小时。"
        + "午饭建议在景区门口解决，下午再开去阿勒泰。" * 2
        + "\n\n"
        + "禾木观景台日出 7 点前要到，旺季 6 点半就有人占机位。村里的木屋五一余量紧张，"
        "建议提前两周订。" * 4
        + "\n\n五彩滩上午顺光最好看，下午逆光；从布尔津过去约 30 分钟。\n\n"
        + "区间车末班 19:00，错过只能包车回。\n\n"
        + "布尔津河堤夜市晚上八点后最热闹，烤鱼和格瓦斯可以试试。"
        + "五一期间人多，建议先去占座再点菜。" * 3
    )


def test_chunking_is_bounded_and_stable():
    chunks = split_into_chunks(_guide_body())
    assert len(chunks) >= 2
    assert all(len(chunk) <= 800 for chunk in chunks)
    assert chunks == split_into_chunks(_guide_body())


def test_chunking_splits_long_paragraph():
    long_text = "这是一句话。" * 400
    chunks = split_into_chunks(long_text)
    assert all(len(chunk) <= 800 for chunk in chunks)
    assert "".join(chunks).replace("\n", "") == long_text


@pytest.mark.asyncio
async def test_knowledge_add_query_and_registry(settings, db):
    sources = SourceRegistry(db)
    kb = KnowledgeBase(settings, db, sources)
    trip = Trip.model_validate(
        {
            "trip_id": "prog-test",
            "version": 1,
            "plan_flow": "progressive",
            "constraints": {"destination": "新疆"},
            "days": [
                {"day_index": 1, "stops": [_stop("禾木村", ref="poi:seed:hemu")]},
                {"day_index": 2, "stops": [_stop("布尔津五彩滩", ref="poi:seed:buerjin")]},
            ],
        }
    )
    chunks = await kb.add_document(
        trip,
        url="https://example.com/guide",
        title="北疆攻略",
        published_at="2026-04-01",
        body=_guide_body(),
        origin="fetch_guide",
        tag_with_llm=False,
    )
    assert chunks
    assert all(chunk.status == "clue" for chunk in chunks)
    assert any("禾木" in chunk.tags.places for chunk in chunks)
    # chunk ref 进了登记簿（写字段可以直接引用）
    known = await sources.known(trip.trip_id)
    assert chunks[0].source_ref in known
    assert chunks[0].parent_ref in known

    hits = await kb.query(trip.trip_id, day_index=None, places=["禾木"], limit=5)
    assert hits and "禾木" in hits[0].tags.places
    stats = await kb.stats(trip.trip_id)
    assert stats.chunk_count == len(chunks)
    assert stats.document_count == 1


@pytest.mark.asyncio
async def test_finding_quote_must_be_substring(settings, db):
    sources = SourceRegistry(db)
    kb = KnowledgeBase(settings, db, sources)
    trip = _progressive_trip(DayStatus.SKELETON)
    await kb.add_document(
        trip,
        url="https://example.com/guide",
        title="北疆攻略",
        published_at=None,
        body=_guide_body(),
        origin="fetch_guide",
        tag_with_llm=False,
    )
    findings = Findings(
        task_id="t1",
        role=ResearchRole.EXPERIENCE,
        status=FindingsStatus.OK,
        summary="",
        findings=[
            Finding(
                kind=FindingKind.EXPERIENCE,
                claim="真实引文",
                evidence=[Evidence(quote="禾木观景台日出 7 点前要到")],
                confidence=Confidence.HIGH,
            ),
            Finding(
                kind=FindingKind.EXPERIENCE,
                claim="转述型引文",
                evidence=[Evidence(quote="这句话原文里根本没有出现过")],
                confidence=Confidence.MEDIUM,
            ),
        ],
    )
    task = ResearchTask(
        task_id="t1", role=ResearchRole.EXPERIENCE, goal="禾木日出"
    )
    count = await kb.add_findings(trip, findings, task)
    assert count == 2
    rows = await kb.chunks(trip.trip_id)
    kept = [row for row in rows if row.claim == "真实引文"][0]
    dropped = [row for row in rows if row.claim == "转述型引文"][0]
    assert kept.quote and kept.quote in kept.text
    assert dropped.quote is None


# --------------------------------------------------------------------------
# P4 · fetch_guide / SSRF / 粘贴
# --------------------------------------------------------------------------


def test_extract_urls_dedupes_and_limits():
    text = "看这几篇 https://a.com/1 https://a.com/1 https://b.com/2 https://c.com/3"
    urls = extract_urls(text, limit=2)
    assert urls == ["https://a.com/1", "https://b.com/2"]


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8000/x",
        "http://127.0.0.1/x",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/x",
        "file:///etc/passwd",
        "ftp://example.com/x",
    ],
)
def test_ssrf_blocks_unsafe_targets(url):
    assert ssrf_reason(url) == "blocked"


def test_ssrf_allows_public_host():
    # example.com 解析到公网地址；没有网络时可能 not_found，允许这两种结果
    assert ssrf_reason("https://example.com/guide") in (None, "not_found")


@pytest.mark.asyncio
async def test_social_digest_rejects_xhs_keyword(settings):
    from app.tools.social import SocialDigestError, social_digest

    enabled = settings.model_copy(update={"social_digest_enabled": True})
    with pytest.raises(SocialDigestError) as exc:
        await social_digest(
            enabled, None, keyword="九寨沟攻略", platforms=["xiaohongshu"]  # type: ignore[arg-type]
        )
    assert exc.value.code == "link_only"
    assert "分享链接" in exc.value.message


def test_extract_urls_stops_at_chinese_punctuation():
    text = "看这篇 https://www.xiaohongshu.com/explore/abc?xsec_token=XYZ=，这篇很好。"
    assert extract_urls(text) == [
        "https://www.xiaohongshu.com/explore/abc?xsec_token=XYZ="
    ]


def test_xhs_link_issue_requires_share_token():
    bare = "https://www.xiaohongshu.com/explore/67cad526000000000900f667"
    shared = bare + "?xsec_token=FAKE-TOKEN-123%3D"
    short = "https://xhslink.cn/o/example"
    assert xhs_link_issue(bare) == "missing_token"
    assert xhs_link_issue(shared) is None
    assert xhs_link_issue(short) is None


def _xhs_mobile_html() -> str:
    state = {
        "noteData": {
            "data": {
                "noteData": {
                    "title": "九寨沟2天1晚",
                    "desc": "Day1 成都→九寨沟\nDay2 五花海→长海",
                    "time": 1793361781000,
                    "user": {"nickName": "测试作者"},
                    "tagList": [{"name": "九寨沟"}],
                    "interactInfo": {"commentCount": "23"},
                },
                "commentData": {
                    "comments": [
                        {
                            "content": "建议早点入园",
                            "likeCount": 12,
                            "ipLocation": "广东",
                            "subComments": [{"content": "对的，走路很多"}],
                        }
                    ]
                },
            }
        }
    }
    return (
        "<html><head><title>九寨沟2天1晚 - 小红书</title></head><body>"
        "<script>window.__INITIAL_STATE__ = "
        + json.dumps(state, ensure_ascii=False)
        + "</script></body></html>"
    )


def test_parse_xhs_mobile_state():
    note_id = "0123456789abcdef01234567"
    url = f"https://www.xiaohongshu.com/explore/{note_id}?xsec_token=x"
    doc = parse_page(url, url, _xhs_mobile_html())
    assert doc.engine == "xhs_mobile"
    assert doc.title == "九寨沟2天1晚"
    assert "Day1" in doc.body and "Day2" in doc.body
    assert "评论区（首屏 1 条，共 23 条，含回复）" in doc.body
    assert "建议早点入园" in doc.body and "回复：对的，走路很多" in doc.body
    assert doc.comment_count == 1
    assert doc.comment_total == 23
    assert doc.author == "测试作者"
    assert doc.published_at == "2026-10-30"


def test_parse_xhs_desktop_state():
    note_id = "67cad526000000000900f667"
    state = {
        "note": {
            "noteDetailMap": {
                note_id: {
                    "note": {
                        "title": "禾木攻略",
                        "desc": "观景台日出要 7 点前到",
                        "interactInfo": {"commentCount": "2"},
                    },
                    "comments": {
                        "list": [{"content": "确实要早到", "likeCount": 3}]
                    },
                }
            }
        }
    }
    raw = (
        "<html><body><script>window.__INITIAL_STATE__ = "
        + json.dumps(state, ensure_ascii=False)
        + "</script></body></html>"
    )
    url = f"https://www.xiaohongshu.com/explore/{note_id}?xsec_token=x"
    doc = parse_page(url, url, raw)
    assert doc.engine == "xhs_desktop"
    assert doc.title == "禾木攻略"
    assert doc.comment_count == 1
    assert "确实要早到" in doc.body


def test_parse_generic_html_extracts_body():
    raw = (
        "<html><head><title>马蜂窝 · 九寨沟攻略</title>"
        "<meta name=\"description\" content=\"九寨沟两日路线摘要\">"
        "</head><body><article><h1>九寨沟</h1>"
        "<p>第一天去五花海，第二天去长海。</p></article></body></html>"
    )
    doc = parse_page("https://example.com/guide", "https://example.com/guide", raw)
    assert doc.engine == "html"
    assert "五花海" in doc.body
    assert doc.title == "马蜂窝 · 九寨沟攻略"


def test_parse_xhs_generic_meta_requires_login():
    raw = (
        "<html><head><title>小红书 - 你的生活兴趣社区</title>"
        "<meta name=\"description\" content=\"小红书是一个生活方式平台\">"
        "</head><body></body></html>"
    )
    url = "https://www.xiaohongshu.com/explore/abc?xsec_token=x"
    with pytest.raises(PageFetchError) as exc:
        parse_page(url, url, raw)
    assert exc.value.code == "login_required"


def test_parse_login_page_requires_login():
    with pytest.raises(PageFetchError) as exc:
        parse_page(
            "https://www.xiaohongshu.com/explore/abc",
            "https://www.xiaohongshu.com/login?redirectPath=x",
            "<html></html>",
        )
    assert exc.value.code == "login_required"


def test_parse_xhs_404_is_expired_token():
    raw = "<html><head><title>小红书 - 你访问的页面不见了</title></head><body></body></html>"
    with pytest.raises(PageFetchError) as exc:
        parse_page(
            "https://www.xiaohongshu.com/explore/abc?xsec_token=x",
            "https://www.xiaohongshu.com/404?source=x",
            raw,
        )
    assert exc.value.code == "expired_token"


@pytest.mark.asyncio
async def test_guide_fetcher_missing_token_and_paste(settings, db, monkeypatch):
    import app.services.guide_fetcher as guide_module

    sources = SourceRegistry(db)
    kb = KnowledgeBase(settings, db, sources)
    fetcher = GuideFetcher(settings, db, kb, sources)
    trip = _progressive_trip(DayStatus.SKELETON)

    async def missing_token(_url: str):
        raise PageFetchError("missing_token", "缺少 xsec_token")

    monkeypatch.setattr(guide_module, "ssrf_reason", lambda _url: None)
    monkeypatch.setattr(fetcher.page_fetcher, "fetch", missing_token)
    report = await fetcher.fetch_and_store(
        trip, ["https://www.xiaohongshu.com/explore/67cad526000000000900f667"]
    )
    assert report.failed and report.failed[0].reason == "missing_token"
    assert report.failed[0].suggestion == "paste_text"

    chunks = await fetcher.ingest_paste(trip, _guide_body())
    assert chunks and chunks[0].origin == "user_paste"
    rows = await kb.chunks(trip.trip_id)
    assert rows and all(row.status == "clue" for row in rows)


@pytest.mark.asyncio
async def test_guide_fetcher_stores_fetched_document(settings, db, monkeypatch):
    import app.services.guide_fetcher as guide_module

    sources = SourceRegistry(db)
    kb = KnowledgeBase(settings, db, sources)
    fetcher = GuideFetcher(settings, db, kb, sources)
    trip = _progressive_trip(DayStatus.SKELETON)

    async def fake_fetch(url: str):
        return PageDocument(
            url=url,
            final_url=url,
            title="禾木攻略",
            body=_guide_body(),
            published_at="2026-04-02",
            author="测试作者",
            comment_count=3,
            comment_total=12,
        )

    monkeypatch.setattr(guide_module, "ssrf_reason", lambda _url: None)
    monkeypatch.setattr(fetcher.page_fetcher, "fetch", fake_fetch)
    report = await fetcher.fetch_and_store(trip, ["https://example.com/hemu"])
    assert report.fetched and report.fetched[0].chunk_count >= 1
    assert report.fetched[0].comment_count == 3
    assert report.fetched[0].author == "测试作者"
    assert report.fetched[0].snippet and "北疆" in report.fetched[0].snippet
    assert "含 3 条首屏评论" in report.summary()
    rows = await kb.chunks(trip.trip_id)
    assert rows and rows[0].origin == "fetch_guide"


@pytest.mark.asyncio
async def test_guide_fetcher_reports_skipped_over_batch_limit(settings, db, monkeypatch):
    import app.services.guide_fetcher as guide_module

    sources = SourceRegistry(db)
    kb = KnowledgeBase(settings, db, sources)
    limited = settings.model_copy(update={"guide_max_urls": 1})
    fetcher = GuideFetcher(limited, db, kb, sources)
    trip = _progressive_trip(DayStatus.SKELETON)

    async def fake_fetch(url: str):
        return PageDocument(
            url=url,
            final_url=url,
            title="禾木攻略",
            body=_guide_body(),
            comment_count=2,
        )

    monkeypatch.setattr(guide_module, "ssrf_reason", lambda _url: None)
    monkeypatch.setattr(fetcher.page_fetcher, "fetch", fake_fetch)
    report = await fetcher.fetch_and_store(
        trip, ["https://example.com/one", "https://example.com/two"]
    )
    assert len(report.fetched) == 1
    assert report.skipped == ["https://example.com/two"]
    assert "还有 1 条未读" in report.summary()


# --------------------------------------------------------------------------
# P3 · 上下文注入
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_build_messages_graded_injection(settings, db):
    from app.agent.loop import AgentLoop
    from app.schemas.api import ChatRequest
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    loop = AgentLoop(settings, db, registry)
    trip = _progressive_trip(
        DayStatus.CONFIRMED, DayStatus.PROPOSED, DayStatus.SKELETON
    )
    for index, day in enumerate(trip.days, start=1):
        day.theme = f"第 {index} 天主题"
        for stop in day.stops:
            stop.poi.name = f"地点{index}"
    trip.decision_log = []
    from app.core.lifecycle import add_decision

    add_decision(trip, "preference", "用户不吃羊肉")
    trip = Trip.model_validate(trip.model_dump(mode="json"))

    messages = await loop._build_messages(
        trip, ChatRequest(content="@Day 2 改一下", context_tags=[{"kind": "day", "label": "Day 2", "day_index": 2}]), []
    )
    system = messages[0]["content"]
    assert "已确认" in system and "地点1" in system
    assert "用户不吃羊肉" in system
    assert "知识库" in system
    # proposed / skeleton 全量注入；confirmed 压缩成一行
    assert '"status": "proposed"' in system
    assert '"status": "skeleton"' in system
    assert "第 2 天主题" in system


# --------------------------------------------------------------------------
# P6 · Mock 全脚本（无 key 也能跑）
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mock_progressive_script(settings, db):
    from app.agent.loop import AgentLoop
    from app.schemas.api import ChatRequest
    from app.tools.registry import ToolRegistry

    registry = ToolRegistry(settings, db)
    loop = AgentLoop(settings, db, registry)
    trip = Trip(
        trip_id="mock-prog",
        title="Mock 渐进式",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    await db.upsert_trip(trip, 0)

    async def collect(request):
        current = await db.get_trip("mock-prog")
        return [event async for event in loop.stream(current, request)]

    first = await collect(ChatRequest(content="马上五一了，我想去新疆，给个路线"))
    assert any(event.type.value == "ask_user" for event in first)

    second = await collect(
        ChatRequest(
            content="（回答提问）",
            ask_id="ask_trip_basics",
            ask_answers=[
                {"question_index": 3, "option_ids": ["d3"]},
                {"question_index": 4, "option_ids": ["sh"]},
                {"question_index": 5, "option_ids": ["drive"]},
            ],
        )
    )
    ask = [event for event in second if event.type.value == "ask_user"][-1].payload
    assert ask["purpose"] == "spots"
    trip = await db.get_trip("mock-prog")
    assert len(trip.spot_candidates) >= 6
    assert len(trip.spot_selection.selected_ids) >= 4
    assert trip.spots_confirmed is False

    # S1.5：确认候选选择（默认预选四个与后文骨架一致的点）
    selected_ids = list(trip.spot_selection.selected_ids[:4])
    third = await collect(
        ChatRequest(
            content="（回答提问）",
            ask_id=ask["ask_id"],
            ask_answers=[{"question_index": 0, "option_ids": selected_ids}],
        )
    )
    ask = [event for event in third if event.type.value == "ask_user"][-1].payload
    assert ask["purpose"] == "spots_lock"
    trip = await db.get_trip("mock-prog")
    assert trip.spot_selection.selected_ids == selected_ids
    assert trip.spots_confirmed is False

    # 锁定清单：写 must_go，之后才允许出路线/骨架
    fourth = await collect(
        ChatRequest(
            content="（回答提问）",
            ask_id=ask["ask_id"],
            ask_answers=[{"question_index": 0, "option_ids": ["lock"]}],
        )
    )
    ask = [event for event in fourth if event.type.value == "ask_user"][-1].payload
    assert ask["purpose"] == "outline"
    trip = await db.get_trip("mock-prog")
    assert trip.spots_confirmed is True
    locked_names = {ref.name for ref in trip.constraints.must_go}
    assert {"天山天池", "可可托海景区", "布尔津五彩滩", "禾木村"} <= locked_names

    fifth = await collect(
        ChatRequest(
            content="选 A",
            ask_id=ask["ask_id"],
            ask_answers=[{"question_index": 0, "option_ids": ["a"]}],
        )
    )
    ask = [event for event in fifth if event.type.value == "ask_user"][-1].payload
    assert ask["purpose"] == "skeleton"
    trip = await db.get_trip("mock-prog")
    assert len(trip.days) == 3
    assert all(day.status == DayStatus.SKELETON for day in trip.days)

    sixth = await collect(
        ChatRequest(
            content="可以，开始细化",
            ask_id=ask["ask_id"],
            ask_answers=[{"question_index": 0, "option_ids": ["ok"]}],
        )
    )
    assert any(event.type.value == "system_message" for event in sixth)
    trip = await db.get_trip("mock-prog")
    assert trip.skeleton_confirmed is True
    assert trip.days[0].status == DayStatus.PROPOSED
    assert trip.days[0].confirm_memo


# --------------------------------------------------------------------------
# 补充：骨架回退的连带回退 / confirm 快照 / 知识库端点 / note_preference
# --------------------------------------------------------------------------


def test_skeleton_amendment_reverts_later_unconfirmed_days():
    trip = _progressive_trip(DayStatus.CONFIRMED, DayStatus.PROPOSED, DayStatus.PROPOSED)
    ops = [{"op": "set_day_status", "day_index": 2, "status": "skeleton"}]
    new, _diff, changed = apply_ops(trip, ops, policy="agent", scope_days={2, 3})
    assert new.find_day(1).status == DayStatus.CONFIRMED  # confirmed 绝不动
    assert new.find_day(2).status == DayStatus.SKELETON
    assert new.find_day(3).status == DayStatus.SKELETON
    assert 3 in changed["day_indexes"]


@pytest.mark.asyncio
async def test_confirm_success_saves_snapshot(settings, db):
    trip = Trip.model_validate(
        {
            "trip_id": "snap-prog",
            "version": 3,
            "plan_flow": "progressive",
            "skeleton_confirmed": True,
            "days": [
                {
                    "day_index": 1,
                    "status": "proposed",
                    "stops": [dict(_stop("甲1", ref="poi:seed:a"), activities=[
                        {
                            "activity_id": "a1",
                            "type": "visit",
                            "title": "甲",
                            "time_window": {"start": "10:00", "end": "12:00"},
                        }
                    ])],
                }
            ],
        }
    )
    await db.upsert_trip(trip)
    with _client(settings) as client:
        resp = client.patch("/api/trips/snap-prog/days/1/confirm?advance=false", json={})
        assert resp.status_code == 200, resp.text
        snapshot = await db.find_snapshot("snap-prog", trip.version)
        assert snapshot is not None
        assert snapshot["days"][0]["status"] == "confirmed"


@pytest.mark.asyncio
async def test_knowledge_endpoint(settings, db):
    from app.services.knowledge_base import KnowledgeBase
    from app.services.source_registry import SourceRegistry

    trip = _progressive_trip(DayStatus.SKELETON)
    await db.upsert_trip(trip)
    kb = KnowledgeBase(settings, db, SourceRegistry(db))
    await kb.add_document(
        trip,
        url="https://example.com/hemu",
        title="禾木攻略",
        published_at=None,
        body=_guide_body(),
        origin="fetch_guide",
        tag_with_llm=False,
    )
    with _client(settings) as client:
        resp = client.get("/api/trips/prog-test/knowledge?limit=3")
        assert resp.status_code == 200
        data = resp.json()
        assert data["stats"]["chunkCount"] >= 1
        assert data["chunks"] and data["chunks"][0]["sourceRef"].startswith("guide:")


@pytest.mark.asyncio
async def test_note_preference_writes_decision_log(settings, db):
    from app.services.plan_service import PlanService

    trip = _progressive_trip(DayStatus.SKELETON)
    await db.upsert_trip(trip)
    plans = PlanService(settings, db)
    result = await plans.note_preference(trip, "用户不吃羊肉（本趟）")
    assert result.ok
    stored = await db.get_trip("prog-test")
    assert any(entry.kind == "preference" and "不吃羊肉" in entry.text for entry in stored.decision_log)


def test_constraints_change_downgrades_days_with_errors():
    trip = _progressive_trip(DayStatus.CONFIRMED)
    day = trip.find_day(1)
    # 制造一个「当天」的 error（封路），且不被 hard_errors 拒绝
    day.stops[0].activities = [
        {
            "activity_id": "a1",
            "type": "long_transit",
            "title": "自驾过独库",
            "time_window": {"start": "09:00", "end": "15:00"},
            "transit_detail": {
                "mode": "self_drive",
                "drive_minutes": 360,
                "source_ref": "route:seed:duku",
                "season_closure": {"open_from": "06-01", "open_to": "10-15"},
            },
        }
    ]
    trip = Trip.model_validate(trip.model_dump(mode="json"))
    ops = [{"op": "set_constraints", "patch": {"travelers": 3}}]
    new, _diff, changed = apply_ops(trip, ops, policy="agent", rest_direct=True)
    assert new.find_day(1).status == DayStatus.PROPOSED
    assert changed["downgraded_days"] == [1]


# --------------------------------------------------------------------------
# 骨架编辑器：拖动 / 删除 / 新增 / 每天要求（PUT /trips/{id}/skeleton）
# --------------------------------------------------------------------------


def _skeleton_trip() -> Trip:
    return Trip.model_validate(
        {
            "trip_id": "skel-edit",
            "version": 2,
            "plan_flow": "progressive",
            "constraints": {"date_range": {"start": "2026-05-01", "end": "2026-05-03"}},
            "days": [
                {
                    "day_index": 1,
                    "date": "2026-05-01",
                    "theme": "上海→乌鲁木齐",
                    "overnight": "乌鲁木齐",
                    "status": "skeleton",
                    "stops": [dict(_stop("天山天池", ref="poi:seed:tianchi"), stop_id="s_tianchi")],
                },
                {
                    "day_index": 2,
                    "date": "2026-05-02",
                    "theme": "乌市→可可托海",
                    "overnight": "可可托海",
                    "status": "skeleton",
                    "stops": [dict(_stop("可可托海景区", ref="poi:seed:keketuohai"), stop_id="s_keketuohai")],
                },
                {
                    "day_index": 3,
                    "date": "2026-05-03",
                    "theme": "可可托海→禾木",
                    "overnight": "禾木",
                    "status": "skeleton",
                    "stops": [dict(_stop("布尔津五彩滩", ref="poi:seed:caishitan"), stop_id="s_caishitan")],
                },
            ],
        }
    )


@pytest.mark.asyncio
async def test_skeleton_edit_reorder_add_and_requirement(settings, db):
    await db.upsert_trip(_skeleton_trip())
    body = {
        "days": [
            {
                "day_index": 3,
                "date": "2026-05-01",
                "theme": "可可托海→禾木（提前）",
                "overnight": "禾木",
                "anchors": ["布尔津五彩滩"],
                "requirement": "想睡到自然醒",
            },
            {
                "day_index": 1,
                "date": "2026-05-02",
                "theme": "上海→乌鲁木齐",
                "overnight": "乌鲁木齐",
                "anchors": ["天山天池"],
                "requirement": "",
            },
            {
                "day_index": None,
                "date": "2026-05-03",
                "theme": "机动日",
                "overnight": "布尔津",
                "anchors": ["布尔津河堤夜市"],
                "requirement": "晚上想逛夜市",
            },
        ],
        "note": "整体不想每天开车超过 4 小时",
    }
    with _client(settings) as client:
        resp = client.put("/api/trips/skel-edit/skeleton", json=body)
        assert resp.status_code == 200, resp.text
        trip = resp.json()["trip"]
        assert len(trip["days"]) == 3
        # 拖动后顺序按提交顺序，日期连续
        assert [d["theme"] for d in trip["days"]] == ["可可托海→禾木（提前）", "上海→乌鲁木齐", "机动日"]
        assert [d["date"] for d in trip["days"]] == ["2026-05-01", "2026-05-02", "2026-05-03"]
        # 同名锚点复用原 stop id；新目的地用 poi:user: 兜底
        assert trip["days"][0]["stops"][0]["stopId"] == "s_caishitan"
        new_stop = trip["days"][2]["stops"][0]
        assert new_stop["poi"]["name"] == "布尔津河堤夜市"
        assert new_stop["poi"]["sourceRef"].startswith("poi:user:")
        # 每天要求 → decision_log（按新 day_index）
        texts = [e["text"] for e in trip["decisionLog"]]
        assert any("骨架 Day 1 用户要求：想睡到自然醒" in t for t in texts)
        assert any("骨架 Day 3 用户要求：晚上想逛夜市" in t for t in texts)
        assert any("整体不想每天开车超过 4 小时" in t for t in texts)
        # 骨架仍未被确认
        assert trip["skeletonConfirmed"] is False
        assert all(d["status"] == "skeleton" for d in trip["days"])
        # 留了一条系统消息
        assert any(e["type"] == "system_message" for e in resp.json()["events"])


@pytest.mark.asyncio
async def test_skeleton_edit_can_delete_day(settings, db):
    await db.upsert_trip(_skeleton_trip())
    body = {
        "days": [
            {"day_index": 1, "theme": "只留一天", "overnight": "乌鲁木齐", "anchors": ["天山天池"]},
        ]
    }
    with _client(settings) as client:
        resp = client.put("/api/trips/skel-edit/skeleton", json=body)
        assert resp.status_code == 200, resp.text
        trip = resp.json()["trip"]
        assert len(trip["days"]) == 1
        assert trip["days"][0]["theme"] == "只留一天"


@pytest.mark.asyncio
async def test_skeleton_edit_locked_after_refinement_started(settings, db):
    trip = _skeleton_trip()
    trip.skeleton_confirmed = True
    trip.days[0].status = DayStatus.PROPOSED
    await db.upsert_trip(trip)
    body = {"days": [{"day_index": 1, "theme": "x", "anchors": []}]}
    with _client(settings) as client:
        resp = client.put("/api/trips/skel-edit/skeleton", json=body)
        assert resp.status_code == 409
        assert "进入细化" in resp.json()["detail"]


@pytest.mark.asyncio
async def test_skeleton_edit_after_confirm_resets_and_reasks(settings, db):
    """骨架确认后第一天填充失败也要能回到确认卡：改分天 → 重置确认 → 重新发卡。"""
    trip = _skeleton_trip()
    trip.skeleton_confirmed = True
    await db.upsert_trip(trip)
    body = {
        "days": [
            {"day_index": 1, "theme": "改过的第一天", "overnight": "乌鲁木齐", "anchors": ["天山天池"]},
        ]
    }
    with _client(settings) as client:
        resp = client.put("/api/trips/skel-edit/skeleton", json=body)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["trip"]["skeletonConfirmed"] is False
        asks = [e for e in data["events"] if e["type"] == "ask_user"]
        assert asks and asks[-1]["payload"]["purpose"] == "skeleton"


@pytest.mark.asyncio
async def test_scope_days_with_ask_approval_does_not_break(settings, db):
    """回归：_scope_days 里漏 await 会把 coroutine 喂给 reversed()。"""
    from app.agent.loop import AgentLoop
    from app.schemas.api import ChatRequest
    from app.tools.registry import ToolRegistry

    trip = _progressive_trip(DayStatus.SKELETON, DayStatus.SKELETON)
    registry = ToolRegistry(settings, db)
    loop = AgentLoop(settings, db, registry)
    scope = await loop._scope_days(
        trip,
        ChatRequest(
            content="（回答提问）可以，开始细化",
            ask_id="ask_x",
            ask_answers=[{"question_index": 0, "option_ids": ["ok"]}],
        ),
    )
    assert scope is not None and 1 in scope


def test_hydrate_opening_hours_ignores_registry_extras():
    """回归：登记簿 payload 带 amap_business_time 时不能把 OpeningHours 校验炸掉。"""
    from app.core.opening_hours import hydrate_opening_hours
    from app.schemas.opening_hours import OpeningHours

    trip = _progressive_trip(DayStatus.PROPOSED)
    stop = trip.find_day(1).stops[0]
    stop.opening_hours = OpeningHours.model_validate(
        {
            "status": "verified",
            "regular": [
                {"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "open": "09:00", "close": "18:00"}
            ],
            "source_refs": ["hours:1"],
        }
    )
    payloads = {
        "hours:1": {
            "status": "verified",
            "regular": [{"days": ["mon"], "open": "09:00", "close": "18:00"}],
            "amap_business_time": "周一至周日 09:00-18:00",
            "evidence": [],
            "authority": 3,
        }
    }
    missing = hydrate_opening_hours(trip, payloads)
    assert missing == []
    assert stop.opening_hours is not None
    assert stop.opening_hours.status.value == "verified"


@pytest.mark.asyncio
async def test_tool_timeout_is_explicit(settings, db, monkeypatch):
    """复合工具串联多个慢源时必须有硬超时，否则整回合会卡死。"""
    import asyncio

    from app.tools.registry import ToolRegistry

    fast = settings.model_copy(update={"tool_timeout_seconds": 0.05})
    registry = ToolRegistry(fast, db)

    async def slow(*args, **kwargs):
        await asyncio.sleep(0.2)
        raise AssertionError("should not finish")

    monkeypatch.setattr(registry, "_dispatch", slow)
    outcome = await registry.execute("search_poi", {"keyword": "喀纳斯"}, "mock")
    assert outcome.ok is False
    assert outcome.error is not None and outcome.error.code == "timeout"


# --------------------------------------------------------------------------
# 卡片/地图顺序：增量写入后必须按 time_window 排
# --------------------------------------------------------------------------


def test_sort_day_chronologically_reorders_wrong_stop_order():
    from app.core.plan_engine import _sort_day_chronologically
    from app.schemas.plan import Day

    day = Day.model_validate(
        {
            "day_index": 2,
            "status": "proposed",
            "stops": [
                {
                    "stop_id": "s_karamay",
                    "seq": 1,
                    "poi": {"name": "克拉玛依"},
                    "activities": [
                        {
                            "activity_id": "a_free",
                            "type": "free",
                            "title": "自由活动",
                            "time_window": {"start": "16:20", "end": "19:00"},
                        }
                    ],
                },
                {
                    "stop_id": "s_blackoil",
                    "seq": 2,
                    "poi": {"name": "黑油山"},
                    "activities": [
                        {
                            "activity_id": "a_visit",
                            "type": "visit",
                            "title": "黑油山",
                            "time_window": {"start": "14:15", "end": "15:50"},
                        }
                    ],
                },
                {
                    "stop_id": "s_dep",
                    "seq": 3,
                    "poi": {"name": "乌鲁木齐"},
                    "activities": [
                        {
                            "activity_id": "a_drive",
                            "type": "long_transit",
                            "title": "自驾 乌鲁木齐 → 克拉玛依",
                            "time_window": {"start": "09:30", "end": "13:07"},
                        },
                        {
                            "activity_id": "a_breakfast",
                            "type": "meal",
                            "title": "早餐",
                            "time_window": {"start": "08:40", "end": "09:20"},
                        },
                    ],
                },
            ],
        }
    )

    _sort_day_chronologically(day)
    assert [stop.stop_id for stop in day.stops] == ["s_dep", "s_blackoil", "s_karamay"]
    assert [act.activity_id for act in day.stops[0].activities] == ["a_breakfast", "a_drive"]
    assert [stop.seq for stop in day.stops] == [1, 2, 3]
    assert [act.seq for act in day.stops[0].activities] == [1, 2]


def test_insert_stop_at_seq_is_positional_on_skeleton_day():
    """骨架天没有时间窗，at_seq 必须按位置插入，不能按 stop_id 抢位。"""

    trip = _progressive_trip(DayStatus.SKELETON)
    updated, _diff, _changed = apply_ops(
        trip,
        [
            {
                "op": "insert_stop",
                "day_index": 1,
                "at_seq": 1,
                "stop": _stop("丙1", ref="poi:seed:丙1"),
            }
        ],
        policy="legacy",
    )
    day = updated.find_day(1)
    assert day is not None
    assert [stop.poi.name for stop in day.stops] == ["丙1", "甲1", "乙1"]


def test_apply_ops_sorts_touched_day_by_time():
    trip = Trip.model_validate(
        {
            "trip_id": "order-test",
            "title": "顺序测试",
            "version": 1,
            "plan_flow": "progressive",
            "skeleton_confirmed": True,
            "constraints": {
                "destination": "新疆",
                "date_range": {"start": "2026-05-01", "end": "2026-05-01"},
                "travelers": 1,
            },
            "days": [
                {
                    "day_index": 1,
                    "date": "2026-05-01",
                    "status": "proposed",
                    "stops": [
                        {
                            "stop_id": "s_karamay",
                            "poi": {"name": "克拉玛依", "source_ref": "poi:seed:k"},
                            "activities": [
                                {
                                    "activity_id": "a_dinner",
                                    "type": "meal",
                                    "title": "晚餐",
                                    "time_window": {"start": "19:00", "end": "20:15"},
                                }
                            ],
                        },
                        {
                            "stop_id": "s_blackoil",
                            "poi": {"name": "黑油山", "source_ref": "poi:seed:b"},
                            "activities": [
                                {
                                    "activity_id": "a_visit",
                                    "type": "visit",
                                    "title": "黑油山",
                                    "time_window": {"start": "14:15", "end": "15:50"},
                                }
                            ],
                        },
                        {
                            "stop_id": "s_dep",
                            "poi": {"name": "乌鲁木齐", "source_ref": "poi:seed:d"},
                            "activities": [
                                {
                                    "activity_id": "a_drive",
                                    "type": "long_transit",
                                    "title": "自驾 乌鲁木齐 → 克拉玛依",
                                    "time_window": {"start": "09:30", "end": "13:07"},
                                    "transit_detail": {
                                        "mode": "self_drive",
                                        "road_refs": ["G30 连霍高速"],
                                    },
                                },
                                {
                                    "activity_id": "a_breakfast",
                                    "type": "meal",
                                    "title": "早餐",
                                    "time_window": {"start": "08:40", "end": "09:20"},
                                },
                            ],
                        },
                    ],
                }
            ],
        }
    )

    updated, _diff, _changed = apply_ops(
        trip,
        [
            {
                "op": "update_activity",
                "activity_id": "a_visit",
                "patch": {"note": "改了备注，不应改变时间顺序"},
            }
        ],
        policy="legacy",
    )
    day = updated.find_day(1)
    assert day is not None
    assert [stop.stop_id for stop in day.stops] == ["s_dep", "s_blackoil", "s_karamay"]
    assert [act.activity_id for act in day.stops[0].activities] == ["a_breakfast", "a_drive"]


# --------------------------------------------------------------------------
# S1.5 景点确认（progressive-plan 09）
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_propose_spots_requires_known_source(settings, db):
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db, SourceRegistry(db))
    trip = Trip(
        trip_id="spots-src", title="景点来源", version=0, plan_flow=PlanFlow.PROGRESSIVE
    )
    result = await plans.propose_spots(
        trip,
        [
            {
                "name": "天山天池",
                "why": "经典",
                "source_refs": ["poi:nope"],
            }
        ],
    )
    assert not result.ok
    assert "来源" in result.outcome.summary


@pytest.mark.asyncio
async def test_draft_blocked_before_spots_locked(settings, db):
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db)
    trip = Trip(
        trip_id="spots-gate", title="景点门禁", version=0, plan_flow=PlanFlow.PROGRESSIVE
    )
    payload = {
        "trip_id": "spots-gate",
        "title": "景点门禁",
        "days": [
            {"day_index": 1, "theme": "D1", "stops": [_stop("甲", ref="poi:seed:a")]}
        ],
    }
    result = await plans.draft(trip, payload, policy="agent")
    assert not result.ok
    assert "景点" in result.outcome.summary


@pytest.mark.asyncio
async def test_spot_stage_lock_and_draft_preserves_pool(settings, db):
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db)
    trip = Trip(
        trip_id="spots-draft", title="景点确认", version=0, plan_flow=PlanFlow.PROGRESSIVE
    )
    await db.upsert_trip(trip, 0)
    known = {"poi:seed:candidate"}
    proposed = await plans.propose_spots(
        trip,
        [
            {
                "name": "天山天池",
                "region": "乌鲁木齐",
                "why": "乌市周边最稳的一站",
                "suggested_hours": 4,
                "lng": 88.1247,
                "lat": 43.8842,
                "amap_poi_id": "B0FFH2N3C1",
                "source_refs": ["poi:seed:candidate"],
            }
        ],
        known_refs=known,
    )
    assert proposed.ok, proposed.outcome.summary
    candidate = proposed.trip.spot_candidates[0]
    selected = await plans.record_spot_selection(
        proposed.trip, [candidate.candidate_id], ["不想爬山"], turn_id="ask-1"
    )
    assert selected.ok
    locked = await plans.lock_spots(selected.trip, turn_id="ask-1")
    assert locked.ok, locked.outcome.summary
    assert locked.trip.spots_confirmed is True
    assert [ref.name for ref in locked.trip.constraints.must_go] == ["天山天池"]
    assert any(
        entry.kind == "confirm" and "景点清单锁定" in entry.text
        for entry in locked.trip.decision_log
    )

    payload = {
        "trip_id": "spots-draft",
        "title": "景点确认",
        "days": [
            {"day_index": 1, "theme": "D1", "stops": [_stop("甲", ref="poi:seed:a")]}
        ],
    }
    drafted = await plans.draft(locked.trip, payload, policy="agent")
    assert drafted.ok, drafted.outcome.summary
    assert drafted.trip.spots_confirmed is True
    assert [item.candidate_id for item in drafted.trip.spot_candidates] == [
        candidate.candidate_id
    ]
    assert drafted.trip.spot_selection.selected_ids == [candidate.candidate_id]
    assert [ref.name for ref in drafted.trip.constraints.must_go] == ["天山天池"]
    assert all(day.status == DayStatus.SKELETON for day in drafted.trip.days)


@pytest.mark.asyncio
async def test_user_candidate_is_auto_selected(settings, db):
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db)
    trip = Trip(
        trip_id="spots-user", title="用户补充", version=0, plan_flow=PlanFlow.PROGRESSIVE
    )
    known = {"poi:seed:a", "poi:seed:b"}
    first = await plans.propose_spots(
        trip,
        [
            {
                "name": "天山天池",
                "why": "经典",
                "source_refs": ["poi:seed:a"],
            }
        ],
        known_refs=known,
    )
    assert first.ok
    original_id = first.trip.spot_candidates[0].candidate_id
    second = await plans.propose_spots(
        first.trip,
        [
            {
                "candidate_id": original_id,
                "name": "天山天池",
                "why": "经典",
                "source_refs": ["poi:seed:a"],
            },
            {
                "name": "赛里木湖",
                "region": "博乐",
                "why": "用户补充",
                "origin": "user",
                "lng": 81.1671,
                "lat": 44.6083,
                "amap_poi_id": "B03E700I9K",
                "source_refs": ["poi:seed:b"],
            },
        ],
        known_refs=known,
    )
    assert second.ok, second.outcome.summary
    assert any(
        item.candidate_id == original_id for item in second.trip.spot_candidates
    )
    added = next(
        item for item in second.trip.spot_candidates if item.name == "赛里木湖"
    )
    assert added.origin == "user"
    assert added.candidate_id in second.trip.spot_selection.selected_ids


def test_locked_spot_missing_is_error():
    trip = _progressive_trip(DayStatus.PROPOSED)
    trip.spots_confirmed = True
    trip.constraints.must_go = [PoiRef(name="天山天池")]
    derived = validate_and_derive(trip)
    assert any(
        conflict.type.value == "must_go_missing" for conflict in derived.conflicts
    )


@pytest.mark.asyncio
async def test_user_candidate_requires_search_poi(settings, db):
    """用户补充的候选必须先核实坐标/POI，不能只写名字（progressive-plan 06 §3.2）。"""
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db)
    trip = Trip(
        trip_id="spots-user-unverified",
        title="用户补充未核实",
        version=0,
        plan_flow=PlanFlow.PROGRESSIVE,
    )
    result = await plans.propose_spots(
        trip,
        [
            {
                "name": "赛里木湖",
                "region": "博乐",
                "why": "用户补充",
                "origin": "user",
                "source_refs": ["poi:seed:b"],
            }
        ],
        known_refs={"poi:seed:b"},
    )
    assert not result.ok
    assert "定位" in result.outcome.summary or "search_poi" in result.outcome.summary


def test_locked_spots_before_days_are_not_errors():
    """锁定清单但还没有 days 时，不能误报「必去点没排进行程」。"""
    trip = Trip(
        trip_id="spots-empty",
        title="只有景点",
        version=1,
        plan_flow=PlanFlow.PROGRESSIVE,
        spots_confirmed=True,
        locked_spot_ids=["sc_1"],
    )
    trip.constraints.must_go = [PoiRef(name="天山天池")]
    derived = validate_and_derive(trip)
    assert not any(
        conflict.type.value == "must_go_missing" for conflict in derived.conflicts
    )


@pytest.mark.asyncio
async def test_remove_spot_reopens_locked_list(settings, db):
    """移动端点 ×：删除候选 → 清单重新打开、旧候选 must_go 清掉、可重新确认。"""
    from app.services.plan_service import PlanService

    plans = PlanService(settings, db)
    trip = Trip.model_validate(
        {
            "trip_id": "remove-spot",
            "title": "删除景点",
            "version": 1,
            "plan_flow": "progressive",
            "constraints": {
                "must_go": [
                    {"name": "天山天池"},
                    {"name": "可可托海景区"},
                ]
            },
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
            "spots_confirmed": True,
            "locked_spot_ids": ["sc_1", "sc_2"],
        }
    )
    await db.upsert_trip(trip, 0)

    result = await plans.remove_spot_selection(trip, "sc_1", turn_id="ask-remove")
    assert result.ok, result.outcome.summary
    updated = result.trip
    assert updated.spot_selection.selected_ids == ["sc_2"]
    assert updated.spots_confirmed is False
    assert updated.locked_spot_ids == []
    assert updated.constraints.must_go == []
    assert any(
        entry.kind == "replan" and "删除" in entry.text
        for entry in updated.decision_log
    )
