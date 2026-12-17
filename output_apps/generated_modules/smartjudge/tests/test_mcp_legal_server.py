"""Offline unit tests for Smart Judge MCP Legal Intelligence Server (Wave 50 Lane 3).

Zero import-time side effects (Lesson 33): all module imports happen inside test helpers/fixtures.
Zero network, database, or LLM calls.
"""

from __future__ import annotations

import asyncio


def _load_mcp():
    from output_apps.generated_modules.smartjudge.agentic_core import mcp_legal_server
    from output_apps.generated_modules.smartjudge import retrieval_contract

    return mcp_legal_server, retrieval_contract


def _auth_ctx(caller_id: str = "agent-voice-1", policy_tier: str = "free_first", tenant_id: str = "tenant-a"):
    return {
        "caller_id": caller_id,
        "policy_tier": policy_tier,
        "tenant_id": tenant_id,
    }


def test_initialize_and_tools_list_json_schema_validity():
    mcp, _ = _load_mcp()
    server = mcp.LegalMcpServer()

    init_resp = asyncio.run(
        server.handle_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    )
    assert init_resp["jsonrpc"] == "2.0"
    assert init_resp["id"] == 1
    assert init_resp["result"]["protocolVersion"] == mcp.MCP_PROTOCOL_VERSION
    assert init_resp["result"]["serverInfo"]["name"] == "smartjudge-legal-mcp"

    list_resp = asyncio.run(
        server.handle_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    )
    tools = list_resp["result"]["tools"]
    names = {t["name"] for t in tools}
    assert names == {
        "search_bitemporal_laws",
        "verify_ai_legal_citations",
        "parse_canonical_legal_urn",
        "get_ai_gateway_capabilities",
    }
    for tool in tools:
        assert isinstance(tool["description"], str) and tool["description"]
        assert tool["inputSchema"]["type"] == "object"
        assert "properties" in tool["inputSchema"]
        assert tool["outputSchema"]["type"] == "object"
        assert "properties" in tool["outputSchema"]


def test_fail_closed_auth_denial_when_caller_id_or_policy_missing():
    mcp, _ = _load_mcp()
    server = mcp.LegalMcpServer()

    # Missing context entirely on tools/call -> -32001 Unauthorized
    no_ctx = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": "auth-1",
                "method": "tools/call",
                "params": {"name": "parse_canonical_legal_urn", "arguments": {"urn": "urn:lex:default-pack:act:1399:1"}},
            }
        )
    )
    assert no_ctx["error"]["code"] == mcp.MCP_ERR_UNAUTHORIZED

    # Empty caller_id -> -32001 Unauthorized
    empty_caller = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": "auth-2",
                "method": "tools/call",
                "params": {
                    "name": "parse_canonical_legal_urn",
                    "arguments": {"urn": "urn:lex:default-pack:act:1399:1"},
                },
            },
            context={"caller_id": "   ", "policy_tier": "free_first"},
        )
    )
    assert empty_caller["error"]["code"] == mcp.MCP_ERR_UNAUTHORIZED

    # Unknown policy_tier -> -32001 Unauthorized
    bad_tier = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": "auth-3",
                "method": "resources/list",
            },
            context={"caller_id": "agent-1", "policy_tier": "unrestricted"},
        )
    )
    assert bad_tier["error"]["code"] == mcp.MCP_ERR_UNAUTHORIZED

    # Valid context unlocks resources/list
    ok_res = asyncio.run(
        server.handle_request(
            {"jsonrpc": "2.0", "id": "auth-4", "method": "resources/list"},
            context=_auth_ctx(),
        )
    )
    assert len(ok_res["result"]["resources"]) == 3


def test_search_bitemporal_laws_normalizes_persian_zwnj_and_filters_as_of():
    mcp, rc = _load_mcp()
    captured = {}

    class StubProvider:
        async def retrieve(self, request):
            captured["request"] = request
            return rc.RetrievalResponse(
                source="stub_qdrant",
                laws=[
                    rc.LawHit(
                        title="ماده ۱۰ قانون مدنی",
                        summary="قراردادهای خصوصی نسبت به کسانی که آن را منعقد نموده‌اند نافذ است.",
                        law_name="قانون مدنی",
                        article_no="10",
                        source_tier="official",
                        valid_from="1307-02-18",
                        valid_to=None,
                        score=0.94,
                    ),
                    rc.LawHit(
                        title="ماده ۲ قانون منسوخ",
                        summary="این ماده منسوخ شده است.",
                        law_name="قانون قدیم",
                        article_no="2",
                        source_tier="official",
                        repeal_status="repealed",
                        valid_from="1350-01-01",
                        valid_to="1390-01-01",
                        score=0.80,
                    ),
                ],
            )

    server = mcp.LegalMcpServer(retrieval_provider=StubProvider())
    resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "search_bitemporal_laws",
                    "arguments": {
                        "query": "ماده\u200c\u200c ۱۰ قانون مدني چگونه اجرا می\u200cشود",
                        "as_of_date": "۱۴۰۵/۰۹/۰۴",
                        "limit": 5,
                    },
                },
            },
            context=_auth_ctx(caller_id="voice-bot-42"),
        )
    )

    assert resp["result"]["isError"] is False
    # Arabic ي/ك -> Persian ی/ک, Persian digits -> 10, boundary ZWNJ stripped, intra-word ZWNJ preserved
    assert captured["request"].query == "ماده 10 قانون مدنی چگونه اجرا می\u200cشود"
    assert "\u200c\u200c" not in captured["request"].query
    assert "10" in captured["request"].query
    assert "مدنی" in captured["request"].query
    assert captured["request"].as_of == "1405-09-04"
    assert captured["request"].trace_id == "voice-bot-42"

    sc = resp["result"]["structuredContent"]
    assert sc["as_of_date"] == "1405-09-04"
    assert sc["total_raw"] == 2
    assert sc["total_returned"] == 1
    cit = sc["citations"][0]
    assert cit["article_no"] == "10"
    assert cit["effective_from"] == "1307-02-18"
    assert cit["effective_to"] is None
    assert cit["is_repealed"] is False
    assert cit["authority_tier"] == 1
    assert cit["canonical_urn"].startswith("urn:lex:default-pack:act:")


def test_verify_ai_legal_citations_blocks_ghost_and_repealed_citations():
    mcp, _ = _load_mcp()
    server = mcp.LegalMcpServer()

    chunks = [
        {
            "law_name": "قانون مدنی",
            "article_no": "10",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "enacted",
            "valid_from": "1307-02-18",
            "summary": "قراردادهای خصوصی نافذ است و مهلت ۲۰ روز است.",
        },
        {
            "law_name": "قانون مالیات قدیم",
            "article_no": "5",
            "authority_tier": 1,
            "source_tier": "official",
            "status": "repealed",
            "valid_from": "1366-01-01",
            "valid_to": "1394-01-01",
            "summary": "حکم منسوخ.",
        },
    ]

    # Case 1: Mixed valid + ghost + repealed citations -> blocked cleanly
    bad_resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": {
                    "name": "verify_ai_legal_citations",
                    "arguments": {
                        "draft_answer": "طبق ماده ۱۰ قانون مدنی مهلت ۲۰ روز است.",
                        "retrieved_chunks": chunks,
                        "cited_items": [
                            {"law_name": "قانون مدنی", "article_no": "10"},
                            {"law_name": "قانون مدنی", "article_no": "999"},
                            {"law_name": "قانون مالیات قدیم", "article_no": "5"},
                        ],
                        "as_of_date": "1405-09-04",
                    },
                },
            },
            context=_auth_ctx(),
        )
    )
    sc = bad_resp["result"]["structuredContent"]
    assert sc["verified"] is False
    assert "phantom_citation" in sc["reasons"]
    assert len(sc["blocked_ghost_citations"]) == 1
    assert sc["blocked_ghost_citations"][0]["article_no"] == "999"
    assert len(sc["blocked_repealed_citations"]) >= 1
    assert len(sc["safe_citations"]) == 1
    assert sc["safe_citations"][0]["article_no"] == "10"

    # Case 2: Only valid active authoritative citation -> verified True
    good_resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": {
                    "name": "verify_ai_legal_citations",
                    "arguments": {
                        "draft_answer": "طبق ماده ۱۰ قانون مدنی مهلت ۲۰ روز است.",
                        "retrieved_chunks": [chunks[0]],
                        "cited_items": [{"law_name": "قانون مدنی", "article_no": "10"}],
                        "as_of_date": "1405-09-04",
                    },
                },
            },
            context=_auth_ctx(),
        )
    )
    good_sc = good_resp["result"]["structuredContent"]
    assert good_sc["verified"] is True
    assert good_sc["action"] == "pass"
    assert good_sc["blocked_ghost_citations"] == []
    assert good_sc["blocked_repealed_citations"] == []
    assert len(good_sc["safe_citations"]) == 1


def test_parse_canonical_legal_urn_round_trip_and_persian_digits():
    mcp, _ = _load_mcp()
    server = mcp.LegalMcpServer()

    built_resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {
                    "name": "parse_canonical_legal_urn",
                    "arguments": {
                        "pack": "default-pack",
                        "doc_type": "act",
                        "year_or_date": "۱۳۹۹/۰۳/۰۴",
                        "doc_number": "۱۲۳۴",
                        "article": "۵",
                        "paragraph": "۲",
                        "point": "a",
                    },
                },
            },
            context=_auth_ctx(),
        )
    )
    built = built_resp["result"]["structuredContent"]
    assert built["canonical_urn"] == "urn:lex:default-pack:act:1399-03-04:1234!art_5__para_2__point_a"
    assert built["article"] == "5"
    assert built["paragraph"] == "2"

    # Parse ELI URI back to identical canonical URN
    parsed_resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": {
                    "name": "parse_canonical_legal_urn",
                    "arguments": {
                        "urn": "eli/default-pack/act/1399/03/04/1234/art_5/para_2/point_a/fa",
                    },
                },
            },
            context=_auth_ctx(),
        )
    )
    parsed = parsed_resp["result"]["structuredContent"]
    assert parsed["scheme"] == "eli"
    assert parsed["canonical_urn"] == built["canonical_urn"]


def test_get_ai_gateway_capabilities_redacts_secrets_and_reads_registry(monkeypatch):
    mcp, _ = _load_mcp()
    monkeypatch.setenv("KEYPOOL_MASTER_KEY", "sk-secret-must-never-leak")
    monkeypatch.setenv("SMARTJUDGE_LLM_GATEWAY", "http://10.99.88.77:4000/v1")

    server = mcp.LegalMcpServer()
    resp = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 40,
                "method": "tools/call",
                "params": {
                    "name": "get_ai_gateway_capabilities",
                    "arguments": {"include_role_catalogue": True},
                },
            },
            context=_auth_ctx(policy_tier="private_no_train"),
        )
    )
    sc = resp["result"]["structuredContent"]
    raw_text = resp["result"]["content"][0]["text"]
    assert "sk-secret-must-never-leak" not in raw_text
    assert "10.99.88.77" not in raw_text
    assert sc["protocol"] == "bifrost_openai_compatible"
    assert sc["endpoint_path"] == "/v1/chat/completions"
    assert sc["caller_policy_tier"] == "private_no_train"
    assert sc["routing_policies"]["free_first"]["may_use_free_tiers"] is True
    assert sc["routing_policies"]["private_no_train"]["may_use_free_tiers"] is False
    assert sc["routing_policies"]["private_no_train"]["denies_data_collection"] is True
    assert "UNAUTHORIZED" in sc["error_codes"]
    assert "free" in sc["role_catalogue"]
    # private_no_train model list must never contain :free ids
    for role_info in sc["role_catalogue"].values():
        assert all(not mid.endswith(":free") for mid in role_info["private_no_train_models"])


def test_jsonrpc_error_codes_on_malformed_requests_and_params():
    mcp, _ = _load_mcp()
    server = mcp.LegalMcpServer()

    parse_err = asyncio.run(server.handle_json("{bad json"))
    assert parse_err["error"]["code"] == mcp.JSONRPC_PARSE_ERROR

    invalid_req = asyncio.run(server.handle_request({"jsonrpc": "1.0", "id": 1, "method": "initialize"}))
    assert invalid_req["error"]["code"] == mcp.JSONRPC_INVALID_REQUEST

    missing_method = asyncio.run(server.handle_request({"jsonrpc": "2.0", "id": 2, "method": "unknown/method"}))
    assert missing_method["error"]["code"] == mcp.JSONRPC_METHOD_NOT_FOUND

    unknown_tool = asyncio.run(
        server.handle_request(
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "no_such_tool", "arguments": {}}},
            context=_auth_ctx(),
        )
    )
    assert unknown_tool["error"]["code"] == mcp.JSONRPC_METHOD_NOT_FOUND

    bad_date = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "search_bitemporal_laws",
                    "arguments": {"query": "ماده ۱۰", "as_of_date": "not-a-date"},
                },
            },
            context=_auth_ctx(),
        )
    )
    assert bad_date["error"]["code"] == mcp.JSONRPC_INVALID_PARAMS

    bad_urn = asyncio.run(
        server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "parse_canonical_legal_urn",
                    "arguments": {"urn": "../etc/passwd"},
                },
            },
            context=_auth_ctx(),
        )
    )
    assert bad_urn["error"]["code"] == mcp.JSONRPC_INVALID_PARAMS


def test_fastapi_mcp_router_fail_closed_and_dispatch():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    mcp, _ = _load_mcp()
    app = FastAPI()
    app.include_router(mcp.build_mcp_router(mcp.LegalMcpServer()))
    client = TestClient(app)

    unauth = client.post(
        "/mcp/rpc",
        json={
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": {"name": "parse_canonical_legal_urn", "arguments": {"urn": "urn:lex:default-pack:act:1399:1"}},
        },
    )
    assert unauth.status_code == 401
    assert unauth.json()["error"]["code"] == mcp.MCP_ERR_UNAUTHORIZED

    ok = client.post(
        "/mcp/rpc",
        headers={"X-Caller-Id": "voice-1", "X-Policy-Tier": "free_first"},
        json={
            "jsonrpc": "2.0",
            "id": 101,
            "method": "tools/call",
            "params": {"name": "parse_canonical_legal_urn", "arguments": {"urn": "urn:lex:default-pack:act:1399:1!art_2"}},
        },
    )
    assert ok.status_code == 200
    assert ok.json()["result"]["structuredContent"]["article"] == "2"
