"""
Unit tests for validate_readonly_partiql.
Run from the POC directory: python -m pytest tests
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from src.utils.partiql_validation import UnsafePartiQLError, validate_readonly_partiql  # noqa: E402


@pytest.mark.parametrize("statement", [
    "DELETE FROM t WHERE a = 1",
    "UPDATE t SET a = 1 WHERE b = 2",
    "INSERT INTO t VALUE {'a': 1}",
    "SELECT * FROM t; DELETE FROM t WHERE a = 1",
    "SELECT * FROM t -- x",
    "SELECT * FROM t /* x */",
    "SELECT * FROM t WHERE a = 'x",
    "SELECT * FROM t WHERE a = 1 AND DELETE = 2",
    "EXEC x",
    "",
])
def test_rejected(statement):
    with pytest.raises(UnsafePartiQLError):
        validate_readonly_partiql(statement)


@pytest.mark.parametrize("statement", [
    "SELECT * FROM t",
    "  select a, b from \"t\".\"idx\" where a = 'x;y' and b = 'it''s'  ",
])
def test_accepted(statement):
    assert validate_readonly_partiql(statement) == statement.strip()
