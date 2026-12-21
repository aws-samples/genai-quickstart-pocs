"""
Tests that execute_query only runs a single read-only statement.

The database driver is replaced with a mock, so no connection is made.
Run from the POC directory: python -m pytest tests
"""
import os
import sys
import types
from unittest import mock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

# The driver is not needed to test statement handling.
sys.modules.setdefault("psycopg2", types.ModuleType("psycopg2"))

from src.utils import redshift_connector  # noqa: E402
from src.utils.sql_validation import UnsafeSQLError  # noqa: E402

MALICIOUS = [
    "DROP TABLE northwind.orders",
    "UPDATE northwind.orders SET freight = 0",
    "DELETE FROM northwind.orders",
    "INSERT INTO northwind.orders (order_id) VALUES (1)",
    "SELECT 1; DROP TABLE northwind.orders",
    "SELECT 1;DELETE FROM northwind.orders;",
    "SELECT 1 /* harmless */; DROP TABLE northwind.orders",
    "SELECT 1 -- harmless\n; DROP TABLE northwind.orders",
    "/* leading comment */ DROP TABLE northwind.orders",
    "-- leading comment\nDELETE FROM northwind.orders",
    "UNLOAD ('SELECT * FROM northwind.orders') TO 's3://bucket/prefix' IAM_ROLE 'arn:aws:iam::123456789012:role/r'",
    "COPY northwind.orders FROM 's3://bucket/prefix' IAM_ROLE 'arn:aws:iam::123456789012:role/r'",
    "CREATE TABLE northwind.copy AS SELECT * FROM northwind.orders",
    "SELECT * INTO northwind.copy FROM northwind.orders",
    "WITH o AS (SELECT 1) DELETE FROM northwind.orders",
    "TRUNCATE TABLE northwind.orders",
    "",
    "SELEC ((",
]

VALID = [
    "SELECT COUNT(*) FROM northwind.customers",
    "SELECT COUNT(*) FROM northwind.customers;",
    "WITH t AS (SELECT customer_id FROM northwind.orders) SELECT COUNT(*) FROM t",
    "SELECT a FROM northwind.t1 UNION ALL SELECT a FROM northwind.t2",
    "SELECT * FROM northwind.customers WHERE company_name = 'a;b--c'",
]


@pytest.fixture
def cursor():
    cur = mock.MagicMock()
    cur.description = [("n",)]
    cur.fetchall.return_value = [(1,)]
    conn = mock.MagicMock()
    conn.cursor.return_value = cur
    with mock.patch.object(redshift_connector, "get_redshift_connection", return_value=conn):
        yield cur


@pytest.mark.parametrize("query", MALICIOUS)
def test_malicious_sql_is_not_executed(cursor, query):
    with pytest.raises(UnsafeSQLError):
        redshift_connector.execute_query(query)
    cursor.execute.assert_not_called()


@pytest.mark.parametrize("query", VALID)
def test_read_only_sql_runs_once(cursor, query):
    assert redshift_connector.execute_query(query) == [{"n": 1}]
    assert cursor.execute.call_count == 1


def test_connection_requires_explicit_user(monkeypatch):
    monkeypatch.setenv("REDSHIFT_HOST", "example.invalid")
    monkeypatch.setenv("REDSHIFT_PASSWORD", "x")
    monkeypatch.delenv("REDSHIFT_USER", raising=False)
    connect = mock.MagicMock()
    monkeypatch.setattr(redshift_connector.psycopg2, "connect", connect, raising=False)
    with pytest.raises(RuntimeError, match="REDSHIFT_USER must be set"):
        redshift_connector.get_redshift_connection()
    connect.assert_not_called()
