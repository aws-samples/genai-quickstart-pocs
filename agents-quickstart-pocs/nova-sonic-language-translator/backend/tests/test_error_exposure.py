"""Errors sent to WebSocket clients by the translator servers must not contain exception text.

The tests drive the real WebSocket endpoints of server.py and
two_party_server_fastapi.py through FastAPI's TestClient. Only the Nova Sonic
client is replaced by a stub whose methods raise (or report) an exception
carrying a secret-looking string. No AWS call is made.
"""

import asyncio
import logging
import os
import sys
import types
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient  # noqa: E402

SECRET = "secret-internal-detail /srv/app/internal.py line 42"


class FailingTranslator:
    """start_session raises, as when Bedrock rejects the request."""

    def __init__(self, **kwargs):
        self.on_error = kwargs.get("on_error")

    async def start_session(self):
        raise RuntimeError(SECRET)

    async def start_audio_input(self):
        pass


class ReportingTranslator(FailingTranslator):
    """Starts fine, then reports an error through the on_error callback."""

    async def start_session(self):
        pass

    async def start_audio_input(self):
        self.on_error(RuntimeError(SECRET))
        await asyncio.sleep(0.05)  # let the send_error task run

    async def close(self):
        pass


def _load(name, translator_cls):
    stub = types.ModuleType("nova_sonic_client")
    stub.NovaSonicTranslator = translator_cls
    with mock.patch.dict(sys.modules, {"nova_sonic_client": stub}):
        sys.modules.pop(name, None)
        return __import__(name)


@pytest.fixture(autouse=True)
def _cleanup():
    yield
    sys.modules.pop("server", None)
    sys.modules.pop("two_party_server_fastapi", None)


def test_server_session_start_failure_is_generic(capsys):
    mod = _load("server", FailingTranslator)
    with TestClient(mod.app).websocket_connect("/ws") as ws:
        ws.send_json({"type": "session:start", "customerLanguage": "es"})
        msg = ws.receive_json()
    assert msg["type"] == "error"
    assert SECRET not in str(msg)
    assert SECRET in capsys.readouterr().out


def test_server_translator_on_error_callback_is_generic(capsys):
    mod = _load("server", ReportingTranslator)
    received = []
    with TestClient(mod.app).websocket_connect("/ws") as ws:
        ws.send_json({"type": "session:start", "customerLanguage": "es"})
        while not any(m["type"] == "session:started" for m in received):
            received.append(ws.receive_json())
    errors = [m for m in received if m["type"] == "error"]
    assert errors, "expected an error message from the on_error callback"
    assert SECRET not in str(received)
    assert SECRET in capsys.readouterr().out


def test_two_party_join_failure_is_generic(caplog):
    mod = _load("two_party_server_fastapi", FailingTranslator)
    with caplog.at_level(logging.ERROR), TestClient(mod.app).websocket_connect("/ws") as ws:
        ws.send_json({"type": "join", "callId": "c1", "userId": "u", "targetLanguage": "es"})
        msg = ws.receive_json()
    assert msg["type"] == "error"
    assert SECRET not in str(msg)
    assert SECRET in caplog.text


def test_two_party_call_full_message_is_intentional():
    mod = _load("two_party_server_fastapi", ReportingTranslator)
    call = mod.TwoPartyCall("c1")
    call.participants = {"a": {}, "b": {}}
    with pytest.raises(mod.CallFullError, match="Call already has 2 participants"):
        asyncio.run(call.add_participant(object(), "u", "es"))
