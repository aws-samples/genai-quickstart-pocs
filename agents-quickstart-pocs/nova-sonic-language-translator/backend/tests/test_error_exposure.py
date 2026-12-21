"""Client-facing error messages from the translator servers must not contain exception text."""

import asyncio
import os
import sys
import types
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

SECRET = "secret-internal-detail /srv/app/internal.py line 42"


def _import_server(name):
    stub = types.ModuleType("nova_sonic_client")
    stub.NovaSonicTranslator = object
    with mock.patch.dict(sys.modules, {"nova_sonic_client": stub}):
        sys.modules.pop(name, None)
        return __import__(name)


def test_server_client_error_is_generic():
    server = _import_server("server")
    msg = server._client_error(RuntimeError(SECRET))
    assert SECRET not in msg


def test_two_party_call_full_message_is_intentional():
    mod = _import_server("two_party_server_fastapi")
    call = mod.TwoPartyCall("c1")
    call.participants = {"a": {}, "b": {}}
    try:
        asyncio.run(call.add_participant(object(), "u", "es"))
    except mod.CallFullError as e:
        assert str(e) == "Call already has 2 participants"
    else:
        raise AssertionError("expected CallFullError")
