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
_snowflake = types.ModuleType("snowflake")
_snowflake.connector = types.ModuleType("snowflake.connector")
sys.modules.setdefault("snowflake", _snowflake)
sys.modules.setdefault("snowflake.connector", _snowflake.connector)

from src.utils import snowflake_connector  # noqa: E402

MALICIOUS = [
    "DROP TABLE NORTHWIND.ORDERS",
    "UPDATE NORTHWIND.ORDERS SET FREIGHT = 0",
    "DELETE FROM NORTHWIND.ORDERS",
    "INSERT INTO NORTHWIND.ORDERS (ORDER_ID) VALUES (1)",
    "SELECT 1; DROP TABLE NORTHWIND.ORDERS",
    "SELECT 1;DELETE FROM NORTHWIND.ORDERS;",
    "SELECT 1 /* harmless */; DROP TABLE NORTHWIND.ORDERS",
    "SELECT 1 -- harmless\n; DROP TABLE NORTHWIND.ORDERS",
    "SELECT 1 // harmless\n; DROP TABLE NORTHWIND.ORDERS",
    "/* leading comment */ DROP TABLE NORTHWIND.ORDERS",
    "-- leading comment\nDELETE FROM NORTHWIND.ORDERS",
    "COPY INTO @my_stage FROM NORTHWIND.ORDERS",
    "COPY INTO NORTHWIND.ORDERS FROM @my_stage",
    "CREATE TABLE NORTHWIND.COPY AS SELECT * FROM NORTHWIND.ORDERS",
    "SELECT * INTO NORTHWIND.COPY FROM NORTHWIND.ORDERS",
    "WITH O AS (SELECT 1) DELETE FROM NORTHWIND.ORDERS",
    "TRUNCATE TABLE NORTHWIND.ORDERS",
    "GRANT ALL ON TABLE NORTHWIND.ORDERS TO ROLE PUBLIC",
    "",
    "SELEC ((",
]

VALID = [
    "SELECT COUNT(*) FROM NORTHWIND.CUSTOMERS",
    "SELECT COUNT(*) FROM NORTHWIND.CUSTOMERS;",
    "WITH T AS (SELECT CUSTOMER_ID FROM NORTHWIND.ORDERS) SELECT COUNT(*) FROM T",
    "SELECT A FROM NORTHWIND.T1 UNION ALL SELECT A FROM NORTHWIND.T2",
    "SELECT * FROM NORTHWIND.CUSTOMERS WHERE COMPANY_NAME = 'a;b--c'",
]


@pytest.fixture
def cursor():
    cur = mock.MagicMock()
    cur.description = [("N",)]
    cur.fetchall.return_value = [(1,)]
    conn = mock.MagicMock()
    conn.cursor.return_value = cur
    with mock.patch.object(snowflake_connector, "get_snowflake_connection", return_value=conn):
        yield cur


@pytest.mark.parametrize("query", MALICIOUS)
def test_malicious_sql_is_not_executed(cursor, query):
    with pytest.raises(Exception):
        snowflake_connector.execute_query(query)
    cursor.execute.assert_not_called()


@pytest.mark.parametrize("query", VALID)
def test_read_only_sql_runs_once(cursor, query):
    assert snowflake_connector.execute_query(query) == [{"N": 1}]
    assert cursor.execute.call_count == 1
