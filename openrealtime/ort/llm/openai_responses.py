"""OpenAI (api.openai.com) text models over the Responses API.

GPT-6 text models only allow function calling on ``/v1/responses`` (Chat Completions
rejects tools unless the model happens to accept ``reasoning_effort: none``), so this
client translates the harness's chat-completions request into a Responses request and the
Responses event stream back into the same ``Raw`` events the OpenRouter client yields.
Everything above the client (tool-call harness, verbatim guard, timeouts) is shared.

Env: OPENAI_API_KEY (required), ORT_LLM_MODEL (default gpt-6.1-terra),
ORT_OPENAI_REASONING (default 'none': a voice turn cannot wait for hidden reasoning),
ORT_OPENAI_BASE_URL, ORT_LLM_FALLBACK ('openrouter' (default when an OpenRouter key is
present) | 'off').
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import time
from typing import Any, AsyncIterator

from . import LLMEvent
from .openrouter import (OpenRouterClient, OpenRouterLLM, Raw, SSEParser, _error_stream,
                         load_api_key)
from .providers import ProviderError

log = logging.getLogger("ort.llm")

BASE_URL = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-6.1-terra"


# --------------------------------------------------------------------------- request


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(p.get("text", "") for p in content
                       if isinstance(p, dict) and isinstance(p.get("text"), str))
    return "" if content is None else str(content)


def to_input(messages: list[dict]) -> list[dict]:
    """Chat-completions messages -> Responses input items.  Tool results without a matching
    call are dropped and calls without a result get an empty one (the API rejects both)."""
    items: list[dict] = []
    open_calls: dict[str, int] = {}  # call_id -> index of its function_call item
    n = 0
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role == "tool":
            cid = m.get("tool_call_id")
            if cid in open_calls:
                open_calls.pop(cid)
                items.append({"type": "function_call_output", "call_id": cid,
                              "output": _text_of(m.get("content"))})
            continue
        if open_calls:  # a new turn began before these calls were answered
            for cid in list(open_calls):
                items.append({"type": "function_call_output", "call_id": cid, "output": ""})
            open_calls.clear()
        text = _text_of(m.get("content"))
        if role == "assistant":
            if text.strip():
                items.append({"role": "assistant", "content": text})
            for tc in m.get("tool_calls") or []:
                fn = tc.get("function") if isinstance(tc, dict) else None
                if not isinstance(fn, dict) or not fn.get("name"):
                    continue
                n += 1
                cid = tc.get("id") or f"call_ort{n}"
                args = fn.get("arguments")
                if not isinstance(args, str):
                    args = json.dumps(args if args is not None else {}, ensure_ascii=False)
                open_calls[cid] = len(items)
                items.append({"type": "function_call", "call_id": cid, "name": fn["name"],
                              "arguments": args or "{}"})
        elif role in ("system", "developer"):
            if text.strip():
                items.append({"role": "developer", "content": text})
        elif text.strip():
            items.append({"role": "user", "content": text})
    for cid in open_calls:
        items.append({"type": "function_call_output", "call_id": cid, "output": ""})
    return items


def to_tools(tools: list[dict] | None) -> list[dict]:
    out = []
    for t in tools or []:
        fn = t.get("function") if isinstance(t, dict) and isinstance(t.get("function"), dict) else t
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        out.append({"type": "function", "name": fn["name"],
                    "description": fn.get("description") or "",
                    "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
                    "strict": False})
    return out


def to_request(body: dict, reasoning: str = "none") -> dict:
    """Chat-completions body (as built by OpenRouterLLM._body) -> Responses body."""
    req: dict[str, Any] = {"model": body["model"], "input": to_input(body.get("messages") or []),
                           "stream": True, "store": False}
    tools = to_tools(body.get("tools"))
    if tools:
        req["tools"] = tools
        tc = body.get("tool_choice")
        if isinstance(tc, dict):
            name = (tc.get("function") or {}).get("name") or tc.get("name")
            if name:
                req["tool_choice"] = {"type": "function", "name": name}
        elif tc in ("auto", "none", "required"):
            req["tool_choice"] = tc
    mt = body.get("max_tokens")
    if mt:
        req["max_output_tokens"] = max(16, int(mt))
    if reasoning:
        req["reasoning"] = {"effort": reasoning}
    return req


# --------------------------------------------------------------------------- stream


def _usage(u: dict) -> dict:
    cached = (u.get("input_tokens_details") or {}).get("cached_tokens")
    out = {"prompt_tokens": u.get("input_tokens") or 0,
           "completion_tokens": u.get("output_tokens") or 0,
           "total_tokens": u.get("total_tokens") or 0}
    if cached is not None:
        out["prompt_tokens_details"] = {"cached_tokens": cached}
    return out


class ResponsesParser:
    """Responses stream events -> Raw events (one instance per response)."""

    def __init__(self) -> None:
        self._tool_index: dict[int, int] = {}  # output_index -> tool-call index
        self._streamed_args: set[int] = set()
        self.saw_tool = False

    def feed(self, ev: dict) -> list[Raw]:
        if not isinstance(ev, dict):
            return []
        t = ev.get("type")
        if t == "response.output_text.delta":
            d = ev.get("delta")
            return [Raw("text", text=d)] if isinstance(d, str) and d else []
        if t == "response.output_item.added":
            item = ev.get("item") or {}
            if item.get("type") == "function_call":
                oi = ev.get("output_index")
                idx = self._tool_index.setdefault(oi, len(self._tool_index))
                self.saw_tool = True
                return [Raw("tool", index=idx, id=item.get("call_id") or item.get("id"),
                            name=item.get("name"), args=item.get("arguments") or None)]
            return []
        if t == "response.function_call_arguments.delta":
            oi = ev.get("output_index")
            idx = self._tool_index.setdefault(oi, len(self._tool_index))
            self._streamed_args.add(idx)
            d = ev.get("delta")
            return [Raw("tool", index=idx, args=d)] if isinstance(d, str) and d else []
        if t == "response.output_item.done":
            # Arguments normally arrive as deltas; take them from the finished item only when
            # none were streamed.
            item = ev.get("item") or {}
            if item.get("type") == "function_call":
                oi = ev.get("output_index")
                known = oi in self._tool_index
                idx = self._tool_index.setdefault(oi, len(self._tool_index))
                if idx not in self._streamed_args and item.get("arguments"):
                    self.saw_tool = True
                    return [Raw("tool", index=idx,
                                id=None if known else item.get("call_id") or item.get("id"),
                                name=None if known else item.get("name"), args=item["arguments"])]
            return []
        if t == "response.created":
            model = (ev.get("response") or {}).get("model")
            return [Raw("meta", data={"provider": "OpenAI", "provider_slug": "openai",
                                      **({"model": model} if model else {})})]
        if t in ("response.completed", "response.incomplete"):
            resp = ev.get("response") or {}
            out: list[Raw] = []
            if isinstance(resp.get("usage"), dict):
                out.append(Raw("usage", data=_usage(resp["usage"])))
            if t == "response.incomplete":
                reason = (resp.get("incomplete_details") or {}).get("reason")
                out.append(Raw("finish", text="length" if reason == "max_output_tokens" else "stop",
                               data={"native": reason}))
            else:
                out.append(Raw("finish", text="tool_calls" if self.saw_tool else "stop",
                               data={"native": resp.get("status")}))
            return out
        if t in ("response.failed", "error"):
            err = (ev.get("response") or {}).get("error") if t == "response.failed" else ev
            err = err if isinstance(err, dict) else {}
            return [Raw("error", text=str(err.get("message") or "response failed"),
                        data={"code": err.get("code"), "error": err})]
        return []


class OpenAIResponsesClient(OpenRouterClient):
    def __init__(self, api_key: str | None, base_url: str = BASE_URL, *, reasoning: str = "none",
                 **kw: Any):
        super().__init__(api_key, base_url, **kw)
        self.reasoning = reasoning
        # OpenRouter attribution headers have no meaning here
        self._client.headers.pop("HTTP-Referer", None)
        self._client.headers.pop("X-Title", None)

    def _headers(self) -> dict:
        if not self.api_key:
            raise ProviderError("OPENAI_API_KEY not configured", status=401)
        return {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}

    async def warmup(self) -> float | None:
        """Open + TLS-handshake the connection with a free endpoint (no tokens)."""
        t0 = time.perf_counter()
        try:
            r = await self._client.get(f"{self.base_url}/models?limit=1", headers=self._headers(),
                                       timeout=8.0)
            await r.aread()
            self._last_use = time.monotonic()
            ms = (time.perf_counter() - t0) * 1000
            if r.status_code == 401:
                log.warning("openai rejected the API key (HTTP 401)")
            else:
                log.info("openai warm in %.0f ms (%s)", ms, r.http_version)
            return ms
        except Exception as e:  # warmup must never crash startup
            log.warning("openai warmup failed: %s", type(e).__name__)
            return None

    async def stream_raw(self, body: dict, provider: str | None = None) -> AsyncIterator[Raw]:
        """POST /responses (stream); yields Raw events.  Raises ProviderError for HTTP errors
        and for stream errors before any token."""
        req_body = to_request(body, self.reasoning)
        self._last_use = time.monotonic()
        t0 = time.perf_counter()
        req = self._client.build_request("POST", f"{self.base_url}/responses",
                                         headers=self._headers(), json=req_body)
        resp = await self._client.send(req, stream=True)
        try:
            if resp.status_code != 200:
                raw = (await resp.aread())[:2000]
                try:
                    j = json.loads(raw)
                    err = j.get("error") or j
                    msg = err.get("message") if isinstance(err, dict) else str(err)
                except Exception:
                    msg, j = raw.decode("utf-8", "replace"), None
                ra = resp.headers.get("retry-after")
                e = ProviderError(f"OpenAI HTTP {resp.status_code}: {msg}", status=resp.status_code,
                                  provider="openai",
                                  retry_after=float(ra) if ra and ra.replace('.', '', 1).isdigit() else None,
                                  body=j)
                code = (j.get("error") or {}).get("code") if isinstance(j, dict) and isinstance(j.get("error"), dict) else None
                if code == "context_length_exceeded":
                    e.context_length = True  # type: ignore[attr-defined]
                if code == "insufficient_quota":
                    e.status = 402
                raise e
            sse, parser = SSEParser(), ResponsesParser()
            got_token = False
            parsed = 0
            lines = resp.aiter_lines()
            async with contextlib.aclosing(lines):
                async for line in lines:
                    data = sse.feed(line)
                    if data is None or data.strip() == "[DONE]":
                        continue
                    try:
                        obj = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    parsed += 1
                    for r in parser.feed(obj):
                        if r.kind == "error" and not got_token:
                            raise ProviderError(f"stream error: {r.text}", status=502, provider="openai")
                        if r.is_token and not got_token:
                            got_token = True
                            yield Raw("meta", data={"ttft_ms": round((time.perf_counter() - t0) * 1000, 1)})
                        yield r
            if not parsed:
                raise ProviderError("empty or malformed stream (no SSE events)", status=502,
                                    provider="openai")
        finally:
            await resp.aclose()
            self._last_use = time.monotonic()


# --------------------------------------------------------------------------- LLM


class OpenAILLM(OpenRouterLLM):
    """An OpenAI text model with the shared tool-call harness.  One endpoint: no provider
    hedging and no provider scoreboard."""

    def __init__(self, cfg: dict | None = None, *, client: OpenAIResponsesClient | None = None):
        c = dict(cfg or {})
        c["providers"] = []
        model = os.environ.get("ORT_LLM_MODEL") or c.get("model") or DEFAULT_MODEL
        if "/" in model:  # an OpenRouter slug left over in the environment
            model = model.split("/", 1)[1] if model.startswith("openai/") else DEFAULT_MODEL
        reasoning = (os.environ.get("ORT_OPENAI_REASONING") or c.get("reasoning_effort") or "none").lower()
        key = c.get("api_key") or (os.environ.get("OPENAI_API_KEY") or "").strip() or None
        client = client or OpenAIResponsesClient(
            key, os.environ.get("ORT_OPENAI_BASE_URL") or c.get("base_url") or BASE_URL,
            reasoning="" if reasoning in ("default", "off") else reasoning)
        super().__init__({**c, "model": model, "cache_path": False}, client=client)
        self.model = model
        self.providers = []
        self.sticky = False

    def stream(self, messages, tools, tool_choice="auto", temperature=None, max_tokens=None,
               **opts: Any) -> AsyncIterator[LLMEvent]:
        if not self.client.api_key:
            return _error_stream("OPENAI_API_KEY is not configured")
        # GPT-6 models reject sampling parameters; the model's default is used.
        return super().stream(messages, tools, tool_choice, None, max_tokens, **opts)

    async def aclose(self) -> None:
        await self.client.aclose()


class FallbackLLM:
    """Use ``primary``; when it fails before producing anything, answer the same turn from
    ``fallback`` so the participant hears no gap beyond the failed attempt."""

    def __init__(self, primary: Any, fallback: Any):
        self.primary, self.fallback = primary, fallback
        self.model = getattr(primary, "model", None)
        self.fallbacks = 0

    async def warmup(self) -> None:
        for llm in (self.primary, self.fallback):
            w = getattr(llm, "warmup", None)
            if w:
                with contextlib.suppress(Exception):
                    await w()

    async def aclose(self) -> None:
        for llm in (self.primary, self.fallback):
            c = getattr(llm, "aclose", None)
            if c:
                with contextlib.suppress(Exception):
                    await c()

    async def stream(self, messages, tools, tool_choice="auto", temperature=None, max_tokens=None,
                     **opts: Any) -> AsyncIterator[LLMEvent]:
        produced = False
        failed: LLMEvent | None = None
        async with contextlib.aclosing(self.primary.stream(messages, tools, tool_choice, temperature,
                                                           max_tokens, **opts)) as s:
            async for ev in s:
                if ev.type == "error" and not produced:
                    failed = ev
                    break
                produced = True
                yield ev
        if failed is None:
            return
        self.fallbacks += 1
        log.warning("primary LLM failed (%s); answering this turn from the fallback",
                    (failed.error or "")[:200])
        async with contextlib.aclosing(self.fallback.stream(messages, tools, tool_choice, temperature,
                                                            max_tokens, **opts)) as s:
            async for ev in s:
                if ev.type == "done" and ev.meta is not None:
                    ev.meta["fallback"] = True
                yield ev


def make_openai_llm(cfg: dict | None = None) -> Any:
    primary = OpenAILLM(cfg)
    mode = (os.environ.get("ORT_LLM_FALLBACK") or (cfg or {}).get("fallback") or "openrouter").lower()
    if mode in ("off", "none", "0", "false") or not load_api_key():
        return primary
    c = {k: v for k, v in (cfg or {}).items() if k not in ("model", "api_key", "base_url")}
    saved = os.environ.pop("ORT_LLM_MODEL", None)  # names the OpenAI model, not the fallback's
    try:
        fb_model = os.environ.get("ORT_LLM_FALLBACK_MODEL")
        fallback = OpenRouterLLM({**c, **({"model": fb_model} if fb_model else {})})
    finally:
        if saved is not None:
            os.environ["ORT_LLM_MODEL"] = saved
    return FallbackLLM(primary, fallback)
