"""Transport-agnostic MCP JSON-RPC 2.0 Legal Intelligence Server for Smart Judge.

Exposes four deterministic, fail-closed tools for internal and external AI agents:
  1. search_bitemporal_laws     - Persian-normalised, point-in-time retrieval with AKN 3.1 / ELI URNs.
  2. verify_ai_legal_citations  - Deterministic post-answer citation & repealed-law guard.
  3. parse_canonical_legal_urn  - AKN 3.1 / ELI URN parser & builder with digit normalisation.
  4. get_ai_gateway_capabilities - Bifrost/OpenAI-compatible contract & privacy policy metadata.

Pure Python stdlib + existing FastAPI/Pydantic + Smart Judge domain modules.
Zero network/DB calls at import time; zero secrets or internal IPs ever emitted.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from datetime import date
from typing import Any, Dict, List, Literal, Mapping, Optional, Protocol, Sequence, runtime_checkable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from output_apps.generated_modules.smartjudge import llm_gateway, model_registry
from output_apps.generated_modules.smartjudge.abstention_gate import (
    deterministic_citation_check,
    filter_by_as_of,
    jalali_to_gregorian,
    norm as norm_legal_text,
)
from output_apps.generated_modules.smartjudge.authority_tiers import (
    STATUS_REPEALED,
    classify_authority_tier,
    resolve_chunk_authority_tier,
    resolve_chunk_status,
)
from output_apps.generated_modules.smartjudge.legal_graph.akn_eli_bitemporal import (
    _normalise_digits,
    build_akn_urn,
    parse_unit_urn,
)
from output_apps.generated_modules.smartjudge.persian_norm import normalize_persian_search
from output_apps.generated_modules.smartjudge.post_answer_verifier import verify_post_answer
from output_apps.generated_modules.smartjudge.retrieval_contract import (
    LawHit,
    PrecedentHit,
    RetrievalRequest,
    RetrievalResponse,
)

MCP_PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "smartjudge-legal-mcp"
SERVER_VERSION = "1.0.0"

ALLOWED_POLICY_TIERS = ("free_first", "private_no_train")
DEFAULT_PACK_ID = "default-pack"

# Standard JSON-RPC 2.0 + MCP domain error codes
JSONRPC_PARSE_ERROR = -32700
JSONRPC_INVALID_REQUEST = -32600
JSONRPC_METHOD_NOT_FOUND = -32601
JSONRPC_INVALID_PARAMS = -32602
JSONRPC_INTERNAL_ERROR = -32603
MCP_ERR_UNAUTHORIZED = -32001
MCP_ERR_POLICY_DENIED = -32002
MCP_ERR_PROVIDER_UNAVAILABLE = -32003

STRUCTURED_ERROR_CODES: Dict[str, Dict[str, Any]] = {
    "PARSE_ERROR": {"code": JSONRPC_PARSE_ERROR, "http_status": 400, "retryable": False},
    "INVALID_REQUEST": {"code": JSONRPC_INVALID_REQUEST, "http_status": 400, "retryable": False},
    "METHOD_NOT_FOUND": {"code": JSONRPC_METHOD_NOT_FOUND, "http_status": 404, "retryable": False},
    "INVALID_PARAMS": {"code": JSONRPC_INVALID_PARAMS, "http_status": 422, "retryable": False},
    "INTERNAL_ERROR": {"code": JSONRPC_INTERNAL_ERROR, "http_status": 500, "retryable": True},
    "UNAUTHORIZED": {"code": MCP_ERR_UNAUTHORIZED, "http_status": 401, "retryable": False},
    "POLICY_DENIED": {"code": MCP_ERR_POLICY_DENIED, "http_status": 403, "retryable": False},
    "PROVIDER_UNAVAILABLE": {"code": MCP_ERR_PROVIDER_UNAVAILABLE, "http_status": 503, "retryable": True},
    "RATE_LIMITED": {"code": 429, "http_status": 429, "retryable": True},
    "IDEMPOTENCY_CONFLICT": {"code": 409, "http_status": 409, "retryable": False},
}

_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_SAFE_TOKEN_RE = re.compile(r"^[a-z0-9_-]+$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,128}$")


class _McpDispatchError(Exception):
    """Structured JSON-RPC 2.0 error raised during MCP dispatch."""

    def __init__(self, code: int, message: str, data: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


@runtime_checkable
class RetrievalProvider(Protocol):
    """Injected retrieval contract matching ``retrieval_contract.RetrievalBackend``."""

    async def retrieve(self, request: RetrievalRequest) -> RetrievalResponse:
        ...


class CallerContext(BaseModel):
    """Authenticated caller & tenant context (fail-closed)."""

    model_config = ConfigDict(extra="forbid")

    caller_id: str = Field(..., min_length=1, max_length=128)
    policy_tier: Literal["free_first", "private_no_train"]
    tenant_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    plan: Optional[str] = Field(default=None, min_length=1, max_length=64)

    @field_validator("caller_id")
    @classmethod
    def _validate_caller_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or not _SAFE_ID_RE.match(cleaned):
            raise ValueError("caller_id must be a safe non-empty identifier")
        return cleaned

    @field_validator("tenant_id")
    @classmethod
    def _validate_tenant_id(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned or not _SAFE_ID_RE.match(cleaned):
            raise ValueError("tenant_id must be a safe non-empty identifier")
        return cleaned


class SearchBitemporalLawsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(..., min_length=1, max_length=2000)
    as_of_date: str = Field(..., min_length=8, max_length=20)
    limit: int = Field(default=5, ge=1, le=50)
    include_repealed: bool = Field(default=False)
    include_rulings: bool = Field(default=True)
    include_regulations: bool = Field(default=True)
    pack: str = Field(default=DEFAULT_PACK_ID, min_length=1, max_length=64)


class CanonicalLegalCitation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canonical_urn: str
    title: str
    summary: str = ""
    law_name: Optional[str] = None
    article_no: Optional[str] = None
    category: str = "LAW"
    effective_from: Optional[str] = None
    effective_to: Optional[str] = None
    is_repealed: bool = False
    status: str = "enacted"
    authority_tier: int = Field(ge=1, le=3)
    non_binding: bool = False
    source_tier: str = "official"
    score: Optional[float] = None


class SearchBitemporalLawsOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    normalized_query: str
    as_of_date: str
    source: str
    total_raw: int = Field(ge=0)
    total_returned: int = Field(ge=0)
    citations: List[CanonicalLegalCitation] = Field(default_factory=list)


class VerifyAiLegalCitationsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    draft_answer: str = Field(..., min_length=1, max_length=20000)
    retrieved_chunks: List[Dict[str, Any]] = Field(default_factory=list)
    cited_items: List[Dict[str, Any]] = Field(default_factory=list)
    as_of_date: Optional[str] = Field(default=None, min_length=8, max_length=20)
    require_authoritative: bool = Field(default=True)


class VerifyAiLegalCitationsOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    verified: bool
    action: Literal["pass", "regenerate_quote_only", "abstain"]
    reasons: List[str] = Field(default_factory=list)
    blocked_ghost_citations: List[Dict[str, Any]] = Field(default_factory=list)
    blocked_repealed_citations: List[Dict[str, Any]] = Field(default_factory=list)
    safe_citations: List[Dict[str, Any]] = Field(default_factory=list)
    ungrounded_numbers: List[str] = Field(default_factory=list)
    has_authoritative_source: bool = False


class ParseCanonicalLegalUrnInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    urn: Optional[str] = Field(default=None, min_length=1, max_length=512)
    pack: Optional[str] = Field(default=None, min_length=1, max_length=64)
    doc_type: Optional[str] = Field(default=None, min_length=1, max_length=64)
    year_or_date: Optional[str] = Field(default=None, min_length=4, max_length=20)
    doc_number: Optional[str] = Field(default=None, min_length=1, max_length=64)
    version_date: Optional[str] = Field(default=None, min_length=8, max_length=20)
    article: Optional[str] = Field(default=None, min_length=1, max_length=64)
    paragraph: Optional[str] = Field(default=None, min_length=1, max_length=64)
    point: Optional[str] = Field(default=None, min_length=1, max_length=64)


class ParseCanonicalLegalUrnOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scheme: Literal["akn", "eli"]
    pack: str
    doc_type: str
    year_or_date: str
    doc_number: str
    language: Optional[str] = None
    version_date: Optional[str] = None
    article: Optional[str] = None
    paragraph: Optional[str] = None
    point: Optional[str] = None
    canonical_urn: str


class GetAiGatewayCapabilitiesInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    include_role_catalogue: bool = Field(default=True)


class GetAiGatewayCapabilitiesOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    protocol: str
    endpoint_path: str
    gateway_enabled: bool
    gateway_configured: bool
    caller_policy_tier: Literal["free_first", "private_no_train"]
    routing_policies: Dict[str, Any]
    gateway_groups: Dict[str, str]
    role_catalogue: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    call_tag_fields: List[str]
    error_codes: Dict[str, Dict[str, Any]]


def _validate_as_of_date(raw_date: str) -> str:
    """Validate and normalize Gregorian or Jalali YYYY-MM-DD / YYYY/MM/DD date strings."""
    cleaned = _normalise_digits(str(raw_date or "")).replace("/", "-")
    match = _DATE_RE.match(cleaned)
    if not match:
        raise ValueError(f"as_of_date must be YYYY-MM-DD or YYYY/MM/DD, got {raw_date!r}")
    year, month, day = int(match.group(1)), int(match.group(2)), int(match.group(3))
    if year >= 1700:
        date(year, month, day)
    else:
        if not (1 <= month <= 12):
            raise ValueError(f"Invalid Jalali month in as_of_date: {raw_date!r}")
        max_day = 31 if month <= 6 else 30
        if not (1 <= day <= max_day):
            raise ValueError(f"Invalid Jalali day in as_of_date: {raw_date!r}")
        gy, gm, gd = jalali_to_gregorian(year, month, day)
        date(gy, gm, gd)
    return f"{year:04d}-{month:02d}-{day:02d}"


def _safe_urn_token(raw: Optional[str], fallback_prefix: str = "doc") -> str:
    """Convert arbitrary text into a lowercase ASCII `[a-z0-9_-]+` URN segment."""
    normalized = _normalise_digits(str(raw or "")).lower()
    slug = re.sub(r"[^a-z0-9_-]+", "-", normalized).strip("-_")
    if slug and _SAFE_TOKEN_RE.match(slug):
        return slug[:48]
    digest = hashlib.sha256(str(raw or fallback_prefix).encode("utf-8")).hexdigest()[:12]
    return f"{fallback_prefix}-{digest}"


def _extract_year_or_date(raw: Optional[str]) -> str:
    cleaned = _normalise_digits(str(raw or "")).replace("/", "-")
    if _DATE_RE.match(cleaned):
        return cleaned
    year_match = re.search(r"\b(\d{4})\b", cleaned)
    return year_match.group(1) if year_match else "0000"


def _hit_to_dict(hit: LawHit | PrecedentHit | Mapping[str, Any]) -> Dict[str, Any]:
    if isinstance(hit, (LawHit, PrecedentHit)):
        return hit.model_dump()
    return dict(hit)


def _build_citation_from_hit(hit: LawHit | PrecedentHit | Mapping[str, Any], *, pack: str) -> CanonicalLegalCitation:
    data = _hit_to_dict(hit)
    safe_pack = _safe_urn_token(pack, DEFAULT_PACK_ID)
    raw_urn = data.get("unit_urn") or data.get("canonical_urn")
    canonical_urn: str
    if isinstance(raw_urn, str) and raw_urn.strip():
        canonical_urn = parse_unit_urn(raw_urn).canonical_urn
    else:
        category = str(data.get("category") or "LAW").upper()
        doc_type = "act" if category == "LAW" else _safe_urn_token(category.lower(), "doc")
        doc_source = data.get("law_name") or data.get("title") or data.get("number") or "statute"
        doc_number = _safe_urn_token(str(doc_source), "doc")
        year_or_date = _extract_year_or_date(data.get("valid_from"))
        article_raw = data.get("article_no") or data.get("article") or data.get("number")
        article_tok = _safe_urn_token(str(article_raw), "art") if article_raw else None
        canonical_urn = build_akn_urn(
            pack=safe_pack,
            doc_type=doc_type,
            year_or_date=year_or_date,
            doc_number=doc_number,
            article=article_tok,
        )
        # Guarantee round-trip conformance with akn_eli_bitemporal.parse_unit_urn
        canonical_urn = parse_unit_urn(canonical_urn).canonical_urn

    authority_tier = resolve_chunk_authority_tier(data)
    _, inferred_non_binding = classify_authority_tier(
        law_name=str(data.get("law_name") or data.get("title") or ""),
        text=str(data.get("text") or data.get("summary") or ""),
        source_type=str(data.get("source_type") or ""),
        scope_tags=data.get("scope_tags") or (),
    )
    non_binding = bool(data.get("non_binding", inferred_non_binding))
    status = resolve_chunk_status(data)
    repeal_flag = str(data.get("repeal_status") or "").strip().lower()
    is_repealed = status == STATUS_REPEALED or repeal_flag in ("repealed", "superseded", "obsolete")

    return CanonicalLegalCitation(
        canonical_urn=canonical_urn,
        title=str(data.get("title") or data.get("law_name") or ""),
        summary=str(data.get("summary") or ""),
        law_name=data.get("law_name"),
        article_no=str(data["article_no"]) if data.get("article_no") is not None else None,
        category=str(data.get("category") or "LAW"),
        effective_from=data.get("valid_from"),
        effective_to=data.get("valid_to"),
        is_repealed=is_repealed,
        status=status,
        authority_tier=authority_tier,
        non_binding=non_binding,
        source_tier=str(data.get("source_tier") or "official"),
        score=float(data["score"]) if data.get("score") is not None else None,
    )


def _chunk_key(item: Mapping[str, Any]) -> Optional[tuple[str, str]]:
    law = norm_legal_text(item.get("law_name") or item.get("law") or item.get("title") or "")
    art = norm_legal_text(item.get("article_no") or item.get("article") or item.get("number") or "")
    if law and art:
        return (law, art)
    return None


def _is_chunk_in_date_window(chunk: Mapping[str, Any], as_of_date: str) -> bool:
    """Check only effective_from/effective_to window (ignoring repeal status when include_repealed=True)."""
    probe = dict(chunk)
    probe["status"] = "enacted"
    return bool(filter_by_as_of([probe], as_of_date=as_of_date))


def _resolve_caller_context(
    params: Optional[Mapping[str, Any]],
    explicit_context: CallerContext | Mapping[str, Any] | None,
    *,
    required: bool,
) -> Optional[CallerContext]:
    raw_ctx: Any = explicit_context
    if raw_ctx is None and isinstance(params, Mapping):
        if "context" in params and params["context"] is not None:
            raw_ctx = params["context"]
        elif isinstance(params.get("_meta"), Mapping) and "auth" in params["_meta"]:
            raw_ctx = params["_meta"]["auth"]

    if raw_ctx is None:
        if required:
            raise _McpDispatchError(
                MCP_ERR_UNAUTHORIZED,
                "Authentication required: missing caller_id and policy_tier",
                {"required_fields": ["caller_id", "policy_tier"]},
            )
        return None

    if isinstance(raw_ctx, CallerContext):
        return raw_ctx
    if not isinstance(raw_ctx, Mapping):
        raise _McpDispatchError(
            MCP_ERR_UNAUTHORIZED,
            "Invalid authentication context: expected mapping",
        )
    try:
        return CallerContext.model_validate(dict(raw_ctx))
    except ValidationError as exc:
        raise _McpDispatchError(
            MCP_ERR_UNAUTHORIZED,
            "Authentication failed: invalid caller_id or policy_tier",
            {"errors": exc.errors(include_url=False)},
        ) from exc


def _strip_auth_keys(params: Mapping[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in params.items() if k not in ("context", "_meta")}


class LegalMcpServer:
    """Transport-agnostic MCP JSON-RPC 2.0 server dispatcher for Smart Judge."""

    def __init__(
        self,
        retrieval_provider: Optional[RetrievalProvider] = None,
        *,
        default_pack: str = DEFAULT_PACK_ID,
    ) -> None:
        self._retrieval_provider = retrieval_provider
        self._default_pack = _safe_urn_token(default_pack, DEFAULT_PACK_ID)

    def tool_definitions(self) -> List[Dict[str, Any]]:
        """Return MCP-compliant tool definitions with strict JSON Schemas."""
        return [
            {
                "name": "search_bitemporal_laws",
                "description": (
                    "Normalise Persian legal queries (ZWNJ-safe), enforce point-in-time as_of_date "
                    "filtering, and return canonical AKN 3.1 / ELI citations with validity bounds and authority tiers."
                ),
                "inputSchema": SearchBitemporalLawsInput.model_json_schema(),
                "outputSchema": SearchBitemporalLawsOutput.model_json_schema(),
            },
            {
                "name": "verify_ai_legal_citations",
                "description": (
                    "Deterministically verify an external AI draft answer against retrieved legal chunks "
                    "using Smart Judge's post-answer guard to block phantom citations, repealed laws, and ungrounded numbers."
                ),
                "inputSchema": VerifyAiLegalCitationsInput.model_json_schema(),
                "outputSchema": VerifyAiLegalCitationsOutput.model_json_schema(),
            },
            {
                "name": "parse_canonical_legal_urn",
                "description": (
                    "Parse an AKN 3.1 / ELI URI or build a canonical URN from components with Persian/Arabic digit normalisation."
                ),
                "inputSchema": ParseCanonicalLegalUrnInput.model_json_schema(),
                "outputSchema": ParseCanonicalLegalUrnOutput.model_json_schema(),
            },
            {
                "name": "get_ai_gateway_capabilities",
                "description": (
                    "Return the Bifrost/OpenAI-compatible endpoint contract, privacy routing policies "
                    "(free_first vs private_no_train), and structured error codes without exposing keys or internal IPs."
                ),
                "inputSchema": GetAiGatewayCapabilitiesInput.model_json_schema(),
                "outputSchema": GetAiGatewayCapabilitiesOutput.model_json_schema(),
            },
        ]

    def resource_definitions(self) -> List[Dict[str, Any]]:
        return [
            {
                "uri": "smartjudge://contracts/akn-eli-bitemporal",
                "name": "AKN 3.1 / ELI Bi-Temporal Schema",
                "description": "Canonical legal unit URN grammar and half-open [from, to) validity rules.",
                "mimeType": "application/json",
            },
            {
                "uri": "smartjudge://contracts/post-answer-verifier",
                "name": "Deterministic Post-Answer Verifier",
                "description": "Citation grounding, repealed-law, and authority-tier verification contract.",
                "mimeType": "application/json",
            },
            {
                "uri": "smartjudge://contracts/ai-gateway-capabilities",
                "name": "Smart Judge AI Gateway Contract",
                "description": "Bifrost OpenAI-compatible routing policy and error taxonomy.",
                "mimeType": "application/json",
            },
        ]

    async def handle_json(
        self,
        raw_payload: str | bytes,
        *,
        context: CallerContext | Mapping[str, Any] | None = None,
    ) -> Dict[str, Any]:
        """Parse raw JSON text and dispatch one JSON-RPC 2.0 request."""
        try:
            decoded = json.loads(raw_payload)
        except (TypeError, ValueError) as exc:
            return self._error_response(None, JSONRPC_PARSE_ERROR, f"Parse error: {exc}")
        return await self.handle_request(decoded, context=context)

    async def handle_request(
        self,
        payload: Any,
        *,
        context: CallerContext | Mapping[str, Any] | None = None,
    ) -> Dict[str, Any]:
        """Dispatch one decoded JSON-RPC 2.0 request dict."""
        if not isinstance(payload, Mapping):
            return self._error_response(None, JSONRPC_INVALID_REQUEST, "Invalid Request: expected JSON object")

        req_id = payload.get("id")
        if payload.get("jsonrpc") != "2.0" or not isinstance(payload.get("method"), str) or not payload["method"].strip():
            return self._error_response(req_id, JSONRPC_INVALID_REQUEST, "Invalid Request: missing jsonrpc='2.0' or method")

        method = payload["method"].strip()
        raw_params = payload.get("params")
        if raw_params is None:
            params: Dict[str, Any] = {}
        elif isinstance(raw_params, Mapping):
            params = dict(raw_params)
        else:
            return self._error_response(req_id, JSONRPC_INVALID_PARAMS, "Invalid params: expected object")

        try:
            if method == "initialize":
                _resolve_caller_context(params, context, required=False)
                result = self._handle_initialize(params)
            elif method == "tools/list":
                _resolve_caller_context(params, context, required=False)
                result = {"tools": self.tool_definitions()}
            elif method == "resources/list":
                _resolve_caller_context(params, context, required=True)
                result = {"resources": self.resource_definitions()}
            elif method == "tools/call":
                ctx = _resolve_caller_context(params, context, required=True)
                assert ctx is not None
                result = await self._handle_tools_call(params, ctx)
            else:
                raise _McpDispatchError(JSONRPC_METHOD_NOT_FOUND, f"Method not found: {method}")
        except _McpDispatchError as exc:
            return self._error_response(req_id, exc.code, exc.message, exc.data)
        except Exception as exc:  # pragma: no cover - defensive boundary
            return self._error_response(req_id, JSONRPC_INTERNAL_ERROR, f"Internal error: {exc}")

        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    def handle_request_sync(
        self,
        payload: Any,
        *,
        context: CallerContext | Mapping[str, Any] | None = None,
    ) -> Dict[str, Any]:
        """Synchronous convenience wrapper when no asyncio event loop is running."""
        return asyncio.run(self.handle_request(payload, context=context))

    @staticmethod
    def _error_response(
        req_id: Any,
        code: int,
        message: str,
        data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        err: Dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        return {"jsonrpc": "2.0", "id": req_id, "error": err}

    def _handle_initialize(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        allowed_keys = {"protocolVersion", "capabilities", "clientInfo", "context", "_meta"}
        unknown = set(params.keys()) - allowed_keys
        if unknown:
            raise _McpDispatchError(
                JSONRPC_INVALID_PARAMS,
                f"Unknown initialize parameter(s): {sorted(unknown)}",
            )
        return {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {
                "tools": {"listChanged": False},
                "resources": {"subscribe": False, "listChanged": False},
            },
            "serverInfo": {
                "name": SERVER_NAME,
                "version": SERVER_VERSION,
            },
        }

    async def _handle_tools_call(self, params: Mapping[str, Any], ctx: CallerContext) -> Dict[str, Any]:
        clean_params = _strip_auth_keys(params)
        tool_name = clean_params.get("name")
        arguments = clean_params.get("arguments")
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, "tools/call requires non-empty string 'name'")
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, Mapping):
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, "tools/call 'arguments' must be an object")

        extra_keys = set(clean_params.keys()) - {"name", "arguments"}
        if extra_keys:
            raise _McpDispatchError(
                JSONRPC_INVALID_PARAMS,
                f"Unknown tools/call parameter(s): {sorted(extra_keys)}",
            )

        handlers = {
            "search_bitemporal_laws": self._tool_search_bitemporal_laws,
            "verify_ai_legal_citations": self._tool_verify_ai_legal_citations,
            "parse_canonical_legal_urn": self._tool_parse_canonical_legal_urn,
            "get_ai_gateway_capabilities": self._tool_get_ai_gateway_capabilities,
        }
        handler = handlers.get(tool_name.strip())
        if handler is None:
            raise _McpDispatchError(JSONRPC_METHOD_NOT_FOUND, f"Unknown tool: {tool_name}")

        structured = await handler(dict(arguments), ctx)
        return {
            "content": [{"type": "text", "text": json.dumps(structured, ensure_ascii=False)}],
            "structuredContent": structured,
            "isError": False,
        }

    async def _tool_search_bitemporal_laws(
        self,
        arguments: Dict[str, Any],
        ctx: CallerContext,
    ) -> Dict[str, Any]:
        try:
            inp = SearchBitemporalLawsInput.model_validate(arguments)
            normalized_as_of = _validate_as_of_date(inp.as_of_date)
        except (ValidationError, ValueError) as exc:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, f"Invalid search_bitemporal_laws params: {exc}") from exc

        normalized_query = normalize_persian_search(inp.query)
        if not normalized_query:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, "Query must contain searchable text after normalisation")

        if self._retrieval_provider is None:
            raise _McpDispatchError(
                MCP_ERR_PROVIDER_UNAVAILABLE,
                "No RetrievalProvider configured on LegalMcpServer",
            )

        req = RetrievalRequest(
            query=normalized_query,
            limit=inp.limit,
            as_of=normalized_as_of,
            include_rulings=inp.include_rulings,
            include_regulations=inp.include_regulations,
            trace_id=ctx.caller_id,
        )
        resp = await self._retrieval_provider.retrieve(req)

        raw_rows: List[Dict[str, Any]] = []
        for law in resp.laws:
            raw_rows.append(_hit_to_dict(law))
        for prec in resp.precedents:
            raw_rows.append(_hit_to_dict(prec))

        pack = _safe_urn_token(inp.pack, self._default_pack)
        citations: List[CanonicalLegalCitation] = []
        for row in raw_rows:
            cit = _build_citation_from_hit(row, pack=pack)
            if inp.include_repealed:
                if not _is_chunk_in_date_window(row, normalized_as_of):
                    continue
            else:
                if cit.is_repealed or not filter_by_as_of([row], as_of_date=normalized_as_of):
                    continue
            citations.append(cit)

        out = SearchBitemporalLawsOutput(
            normalized_query=normalized_query,
            as_of_date=normalized_as_of,
            source=resp.source,
            total_raw=len(raw_rows),
            total_returned=len(citations),
            citations=citations,
        )
        return out.model_dump()

    async def _tool_verify_ai_legal_citations(
        self,
        arguments: Dict[str, Any],
        ctx: CallerContext,
    ) -> Dict[str, Any]:
        del ctx  # context verified prior to tool dispatch
        try:
            inp = VerifyAiLegalCitationsInput.model_validate(arguments)
            norm_as_of = _validate_as_of_date(inp.as_of_date) if inp.as_of_date is not None else None
        except (ValidationError, ValueError) as exc:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, f"Invalid verify_ai_legal_citations params: {exc}") from exc

        res = verify_post_answer(
            answer_text=inp.draft_answer,
            retrieved_chunks=inp.retrieved_chunks,
            cited_items=inp.cited_items or None,
            as_of_date=norm_as_of,
            require_authoritative=inp.require_authoritative,
        )

        # Separate non-repealed in-date chunks from repealed/out-of-date ones.
        date_valid_chunks = filter_by_as_of(inp.retrieved_chunks, as_of_date=norm_as_of)
        active_chunks = [
            c for c in date_valid_chunks
            if isinstance(c, dict) and resolve_chunk_status(c) != STATUS_REPEALED
        ]

        repealed_keys = {
            k for k in (_chunk_key(c) for c in res.repealed_or_out_of_date) if k is not None
        }
        blocked_ghost: List[Dict[str, Any]] = []
        blocked_repealed: List[Dict[str, Any]] = [dict(c) for c in res.repealed_or_out_of_date]
        safe_citations: List[Dict[str, Any]] = []

        if inp.cited_items:
            valid_cits, dropped_cits, unofficial_alone = deterministic_citation_check(
                inp.cited_items,
                active_chunks,
            )
            for dropped in dropped_cits:
                key = _chunk_key(dropped)
                if key is not None and key in repealed_keys:
                    blocked_repealed.append({**dropped, "block_reason": "repealed_or_out_of_date"})
                else:
                    blocked_ghost.append({**dropped, "block_reason": "ghost_citation"})
            if not (inp.require_authoritative and unofficial_alone):
                safe_citations = valid_cits

        out = VerifyAiLegalCitationsOutput(
            verified=res.passed,
            action=res.action,  # type: ignore[arg-type]
            reasons=list(res.reasons),
            blocked_ghost_citations=blocked_ghost,
            blocked_repealed_citations=blocked_repealed,
            safe_citations=safe_citations,
            ungrounded_numbers=list(res.ungrounded_numbers),
            has_authoritative_source=res.has_authoritative_source,
        )
        return out.model_dump()

    async def _tool_parse_canonical_legal_urn(
        self,
        arguments: Dict[str, Any],
        ctx: CallerContext,
    ) -> Dict[str, Any]:
        del ctx
        try:
            inp = ParseCanonicalLegalUrnInput.model_validate(arguments)
        except ValidationError as exc:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, f"Invalid parse_canonical_legal_urn params: {exc}") from exc

        try:
            if inp.urn is not None:
                parsed = parse_unit_urn(inp.urn)
            else:
                if not (inp.pack and inp.doc_type and inp.year_or_date and inp.doc_number):
                    raise ValueError("Provide either 'urn' or all of ('pack', 'doc_type', 'year_or_date', 'doc_number')")
                built = build_akn_urn(
                    pack=inp.pack,
                    doc_type=inp.doc_type,
                    year_or_date=inp.year_or_date,
                    doc_number=inp.doc_number,
                    version_date=inp.version_date,
                    article=inp.article,
                    paragraph=inp.paragraph,
                    point=inp.point,
                )
                parsed = parse_unit_urn(built)
        except ValueError as exc:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, f"Invalid legal URN: {exc}") from exc

        out = ParseCanonicalLegalUrnOutput(
            scheme=parsed.scheme,
            pack=parsed.pack,
            doc_type=parsed.doc_type,
            year_or_date=parsed.year_or_date,
            doc_number=parsed.doc_number,
            language=parsed.language,
            version_date=parsed.version_date,
            article=parsed.article,
            paragraph=parsed.paragraph,
            point=parsed.point,
            canonical_urn=parsed.canonical_urn,
        )
        return out.model_dump()

    async def _tool_get_ai_gateway_capabilities(
        self,
        arguments: Dict[str, Any],
        ctx: CallerContext,
    ) -> Dict[str, Any]:
        try:
            inp = GetAiGatewayCapabilitiesInput.model_validate(arguments)
        except ValidationError as exc:
            raise _McpDispatchError(JSONRPC_INVALID_PARAMS, f"Invalid get_ai_gateway_capabilities params: {exc}") from exc

        role_catalogue: Dict[str, Dict[str, Any]] = {}
        if inp.include_role_catalogue:
            try:
                all_roles = model_registry.roles()
                for role_name in sorted(all_roles.keys()):
                    role_catalogue[role_name] = {
                        "data_policy": model_registry.data_policy(role_name),
                        "free_first_models": model_registry.models_for(role_name, sensitive=False),
                        "private_no_train_models": model_registry.models_for(role_name, sensitive=True),
                    }
            except model_registry.ModelRegistryError:
                role_catalogue = {}

        routing_policies = {
            "free_first": {
                "sensitive": False,
                "may_use_free_tiers": True,
                "free_paid_fallback_allowed": llm_gateway.free_paid_fallback_allowed(),
                "gateway_group": llm_gateway.model_for("free"),
            },
            "private_no_train": {
                "sensitive": True,
                "may_use_free_tiers": False,
                "denies_data_collection": True,
                "gateway_group": llm_gateway.model_for("vip"),
            },
        }

        gateway_groups = {
            "free": llm_gateway.model_for("free"),
            "vip": llm_gateway.model_for("vip"),
            "basic": llm_gateway.model_for("basic"),
            "pro": llm_gateway.model_for("pro"),
            "premium": llm_gateway.model_for("premium"),
            "team": llm_gateway.model_for("team"),
        }

        out = GetAiGatewayCapabilitiesOutput(
            protocol="bifrost_openai_compatible",
            endpoint_path="/v1/chat/completions",
            gateway_enabled=llm_gateway.enabled(),
            gateway_configured=llm_gateway.configured(),
            caller_policy_tier=ctx.policy_tier,
            routing_policies=routing_policies,
            gateway_groups=gateway_groups,
            role_catalogue=role_catalogue,
            call_tag_fields=list(llm_gateway.TAG_FIELDS),
            error_codes=STRUCTURED_ERROR_CODES,
        )
        return out.model_dump()


def build_mcp_router(server: Optional[LegalMcpServer] = None) -> APIRouter:
    """Create a FastAPI APIRouter exposing the fail-closed JSON-RPC 2.0 MCP endpoint."""
    mcp_router = APIRouter(prefix="/mcp", tags=["SmartJudge Legal MCP"])
    active_server = server or LegalMcpServer()

    @mcp_router.post("/rpc")
    async def mcp_rpc_endpoint(request: Request) -> JSONResponse:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                status_code=400,
                content=LegalMcpServer._error_response(None, JSONRPC_PARSE_ERROR, "Parse error: invalid JSON body"),
            )

        caller_id = request.headers.get("x-caller-id", "").strip()
        policy_tier = request.headers.get("x-policy-tier", "").strip()
        tenant_id = request.headers.get("x-tenant-id", "").strip() or None
        header_ctx: Optional[Dict[str, Any]] = None
        if caller_id or policy_tier or tenant_id:
            header_ctx = {
                "caller_id": caller_id,
                "policy_tier": policy_tier,
                **({"tenant_id": tenant_id} if tenant_id else {}),
            }

        resp = await active_server.handle_request(body, context=header_ctx)
        status_code = 200
        if "error" in resp:
            err_code = resp["error"].get("code")
            if err_code == MCP_ERR_UNAUTHORIZED:
                status_code = 401
            elif err_code == MCP_ERR_POLICY_DENIED:
                status_code = 403
            elif err_code == JSONRPC_INVALID_PARAMS:
                status_code = 422
            elif err_code == JSONRPC_METHOD_NOT_FOUND:
                status_code = 404
            elif err_code in (JSONRPC_PARSE_ERROR, JSONRPC_INVALID_REQUEST):
                status_code = 400
            elif err_code == MCP_ERR_PROVIDER_UNAVAILABLE:
                status_code = 503
        return JSONResponse(status_code=status_code, content=resp)

    return mcp_router


router = build_mcp_router()
