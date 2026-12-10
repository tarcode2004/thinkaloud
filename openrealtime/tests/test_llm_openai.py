"""Offline tests for the OpenAI Responses adapter (httpx.MockTransport, no network)."""
import asyncio
import json
import os
import sys

import httpx

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from ort.llm import LLMEvent  # noqa: E402
from ort.llm.openai_responses import (FallbackLLM, OpenAILLM, OpenAIResponsesClient,  # noqa: E402
                                      ResponsesParser, to_input, to_request)

TOOLS = [{"type": "function", "function": {
    "name": "record_answer", "description": "Record an answer",
    "parameters": {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]}}}]


def sse(*events):
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)


TEXT_AND_TOOL = sse(
    {"type": "response.created", "response": {"model": "gpt-6.1-terra"}},
    {"type": "response.output_item.added", "output_index": 0, "item": {"type": "message"}},
    {"type": "response.output_text.delta", "output_index": 0, "delta": "Thanks, "},
    {"type": "response.output_text.delta", "output_index": 0, "delta": "noted."},
    {"type": "response.output_item.added", "output_index": 1,
     "item": {"type": "function_call", "call_id": "call_1", "name": "record_answer", "arguments": ""}},
    {"type": "response.function_call_arguments.delta", "output_index": 1, "delta": "{\"value\":"},
    {"type": "response.function_call_arguments.delta", "output_index": 1, "delta": "\"yes\"}"},
    {"type": "response.output_item.done", "output_index": 1,
     "item": {"type": "function_call", "call_id": "call_1", "name": "record_answer",
              "arguments": "{\"value\":\"yes\"}"}},
    {"type": "response.completed", "response": {"status": "completed", "usage": {
        "input_tokens": 900, "output_tokens": 20, "total_tokens": 920,
        "input_tokens_details": {"cached_tokens": 800}}}},
)


def make(handler, **cfg):
    seen = []

    def h(req: httpx.Request):
        if req.method == "POST":
            seen.append(json.loads(req.content))
        return handler(req)

    client = OpenAIResponsesClient("sk-test", transport=httpx.MockTransport(h))
    return OpenAILLM({"voice_prompt": False, **cfg}, client=client), seen


async def collect(llm, messages, tools=TOOLS, **kw):
    return [ev async for ev in llm.stream(messages, tools, **kw)]


def test_to_input_maps_roles_and_repairs_tool_pairs():
    items = to_input([
        {"role": "system", "content": "be brief"},
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{}"}},
            {"id": "c2", "type": "function", "function": {"name": "g", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        {"role": "tool", "tool_call_id": "zz", "content": "orphan"},
        {"role": "user", "content": "next"},
    ])
    assert items[0] == {"role": "developer", "content": "be brief"}
    kinds = [i.get("type") or i["role"] for i in items]
    assert kinds == ["developer", "user", "function_call", "function_call", "function_call_output",
                     "function_call_output", "user"]
    outs = {i["call_id"]: i["output"] for i in items if i.get("type") == "function_call_output"}
    assert outs == {"c1": "ok", "c2": ""}


def test_to_request_shape():
    req = to_request({"model": "gpt-6.1-terra", "messages": [{"role": "user", "content": "x"}],
                      "tools": TOOLS, "tool_choice": {"type": "function", "function": {"name": "record_answer"}},
                      "max_tokens": 5, "temperature": 0.3, "reasoning": {"enabled": False},
                      "stream_options": {"include_usage": True}})
    assert req["tools"][0]["name"] == "record_answer" and "function" not in req["tools"][0]
    assert req["tool_choice"] == {"type": "function", "name": "record_answer"}
    assert req["max_output_tokens"] == 16 and req["reasoning"] == {"effort": "none"}
    assert req["stream"] is True and req["store"] is False
    assert "temperature" not in req and "stream_options" not in req and "messages" not in req


def test_parser_item_done_only_arguments():
    p = ResponsesParser()
    p.feed({"type": "response.output_item.added", "output_index": 0,
            "item": {"type": "function_call", "call_id": "c", "name": "f", "arguments": ""}})
    out = p.feed({"type": "response.output_item.done", "output_index": 0,
                  "item": {"type": "function_call", "call_id": "c", "name": "f", "arguments": "{\"a\":1}"}})
    assert [(r.kind, r.args, r.name) for r in out] == [("tool", "{\"a\":1}", None)]


def test_stream_text_and_tool_call():
    llm, seen = make(lambda req: httpx.Response(200, text=TEXT_AND_TOOL,
                                                headers={"content-type": "text/event-stream"}))
    evs = asyncio.run(collect(llm, [{"role": "system", "content": "s"}, {"role": "user", "content": "yes"}],
                              preamble="allow"))
    assert "".join(e.text for e in evs if e.type == "text_delta") == "Thanks, noted."
    calls = [e.tool_call for e in evs if e.type == "tool_call"]
    assert len(calls) == 1 and calls[0].name == "record_answer"
    assert json.loads(calls[0].arguments) == {"value": "yes"}
    done = evs[-1]
    assert done.type == "done" and done.meta["finish_reason"] == "tool_calls"
    assert done.usage["prompt_tokens"] == 900 and done.meta.get("cached_tokens") == 800
    body = seen[0]
    assert body["model"] == "gpt-6.1-terra" and "provider" not in body and "temperature" not in body
    assert body["input"][0]["role"] == "developer"


def test_http_error_is_reported_with_code():
    llm, _ = make(lambda req: httpx.Response(401, json={"error": {"message": "bad key", "code": "invalid_api_key"}}))
    evs = asyncio.run(collect(llm, [{"role": "user", "content": "hi"}]))
    assert evs[-1].type == "error" and evs[-1].meta["code"] == "invalid_api_key"


class _Fake:
    def __init__(self, events):
        self.events, self.calls = events, 0

    async def stream(self, *a, **k):
        self.calls += 1
        for e in self.events:
            yield e


def test_fallback_only_when_nothing_was_produced():
    ok = [LLMEvent("text_delta", text="hello"), LLMEvent("done", meta={})]

    async def run(primary_events):
        p, f = _Fake(primary_events), _Fake(ok)
        out = [e async for e in FallbackLLM(p, f).stream([], [])]
        return out, f.calls

    out, n = asyncio.run(run([LLMEvent("error", error="boom")]))
    assert n == 1 and [e.type for e in out] == ["text_delta", "done"] and out[-1].meta["fallback"] is True
    out, n = asyncio.run(run(ok))
    assert n == 0 and [e.type for e in out] == ["text_delta", "done"]
    out, n = asyncio.run(run([LLMEvent("text_delta", text="hi"), LLMEvent("error", error="late")]))
    assert n == 0 and out[-1].type == "error"
