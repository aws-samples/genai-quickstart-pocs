"""Error events streamed by the AgentCore entrypoint (agent.py) must not contain exception text."""

import asyncio
import logging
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
def agent_module():
    stub = types.ModuleType("agent_config")
    stub.create_strands_agent = lambda **_kwargs: _FailingAgent()
    with mock.patch.dict(sys.modules, {"agent_config": stub}):
        sys.modules.pop("agent", None)
        import agent

        yield agent
    sys.modules.pop("agent", None)


def _collect(agent, payload):
    async def run():
        return [event async for event in agent.agent_invocation(payload)]

    return asyncio.run(run())


def test_local_flow_stream_failure_is_generic(agent_module, caplog):
    with caplog.at_level(logging.ERROR):
        events = _collect(agent_module, {"prompt": "hi"})
    assert [e["type"] for e in events] == ["start", "error", "done"]
    assert SECRET not in str(events)
    assert SECRET in caplog.text


def test_mcp_setup_failure_is_generic(agent_module, caplog):
    # Secrets Manager call fails with a message containing the secret string.
    boto3 = types.ModuleType("boto3")
    boto3.client = mock.Mock(side_effect=RuntimeError(SECRET))
    with mock.patch.dict(sys.modules, {"boto3": boto3}), caplog.at_level(logging.ERROR):
        events = _collect(agent_module, {"prompt": "hi", "personality": "mcp"})
    assert [e["type"] for e in events] == ["error", "done"]
    assert SECRET not in str(events)
    assert SECRET in caplog.text
