"""Error responses from agent_fastapi must not contain exception text."""

import os
import sys
import types
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

SECRET = "secret-internal-detail /srv/app/internal.py line 42"


class _FailingAgent:
    async def stream_async(self, _message):
        raise RuntimeError(SECRET)
        yield  # pragma: no cover  (makes this an async generator)


@pytest.fixture()
def client():
    from fastapi.testclient import TestClient

    stub = types.ModuleType("agent_config")
    stub.create_strands_agent = lambda: _FailingAgent()
    with mock.patch.dict(sys.modules, {"agent_config": stub}):
        sys.modules.pop("agent_fastapi", None)
        import agent_fastapi

        yield TestClient(agent_fastapi.app, raise_server_exceptions=False)
    sys.modules.pop("agent_fastapi", None)


def test_stream_failure_does_not_leak_exception_text(client):
    resp = client.post("/invocations", json={"input": {"prompt": "hi"}})
    assert SECRET not in resp.text
    assert "RuntimeError" not in resp.text


def test_internal_failure_returns_generic_500(client):
    with mock.patch("agent_fastapi.StreamingResponse", side_effect=RuntimeError(SECRET)):
        resp = client.post("/invocations", json={"input": {"prompt": "hi"}})
    assert resp.status_code == 500
    assert SECRET not in resp.text
    assert resp.json() == {"detail": "Agent processing failed"}


def test_missing_prompt_still_returns_400(client):
    resp = client.post("/invocations", json={"input": {}})
    assert resp.status_code == 400
