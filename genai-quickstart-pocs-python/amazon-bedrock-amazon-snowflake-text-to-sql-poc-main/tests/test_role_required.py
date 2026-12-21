"""
Tests that the Snowflake role must be set explicitly (no administrative default).

The database driver is replaced with a mock, so no connection is made.
Run from the POC directory: python -m pytest tests
"""
import os
import sys
import types
from unittest import mock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

_snowflake = types.ModuleType("snowflake")
_snowflake.connector = types.ModuleType("snowflake.connector")
_snowflake.connector.connect = mock.MagicMock()
sys.modules.setdefault("snowflake", _snowflake)
sys.modules.setdefault("snowflake.connector", _snowflake.connector)

from src.utils import snowflake_connector  # noqa: E402


def test_missing_role_is_refused(monkeypatch):
    monkeypatch.delenv("SNOWFLAKE_ROLE", raising=False)
    with mock.patch.object(snowflake_connector.snowflake.connector, "connect", create=True) as connect:
        with pytest.raises(ValueError, match="SNOWFLAKE_ROLE"):
            snowflake_connector.get_snowflake_connection()
    connect.assert_not_called()


def test_configured_role_is_used(monkeypatch):
    monkeypatch.setenv("SNOWFLAKE_ROLE", "SALES_ANALYST_RO")
    with mock.patch.object(snowflake_connector.snowflake.connector, "connect", create=True) as connect:
        snowflake_connector.get_snowflake_connection()
    assert connect.call_args.kwargs["role"] == "SALES_ANALYST_RO"
