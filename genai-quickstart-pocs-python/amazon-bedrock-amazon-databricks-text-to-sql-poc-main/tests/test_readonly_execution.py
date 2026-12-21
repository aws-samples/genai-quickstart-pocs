"""
Tests that generated SQL is only sent to Databricks when it is a single
read-only query. HTTP requests are replaced with a mock, so nothing connects.
Run from the POC directory: python -m pytest tests
"""
import ast
import os
import sys
from unittest import mock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from src.utils import databricks_rest_connector  # noqa: E402
from src.utils.sql_validation import UnsafeSQLError  # noqa: E402

MALICIOUS = [
    "DROP TABLE main.northwind.orders",
    "UPDATE main.northwind.orders SET freight = 0",
    "DELETE FROM main.northwind.orders",
    "INSERT INTO main.northwind.orders VALUES (1)",
    "SELECT 1; DROP TABLE main.northwind.orders",
    "SELECT 1;DELETE FROM main.northwind.orders;",
    "SELECT 1 /* harmless */; DROP TABLE main.northwind.orders",
    "SELECT 1 -- harmless\n; DROP TABLE main.northwind.orders",
    "/* leading comment */ DROP TABLE main.northwind.orders",
    "-- leading comment\nDELETE FROM main.northwind.orders",
    "COPY INTO main.northwind.orders FROM 's3://bucket/prefix'",
    "CREATE TABLE main.northwind.copy AS SELECT * FROM main.northwind.orders",
    "INSERT OVERWRITE DIRECTORY 's3://bucket/prefix' SELECT * FROM main.northwind.orders",
    "WITH o AS (SELECT 1) DELETE FROM main.northwind.orders",
    "TRUNCATE TABLE main.northwind.orders",
    "GRANT ALL PRIVILEGES ON TABLE main.northwind.orders TO `users`",
    "",
    "SELEC ((",
]

VALID = [
    "SELECT COUNT(*) FROM main.northwind.customers",
    "SELECT COUNT(*) FROM main.northwind.customers;",
    "WITH t AS (SELECT customer_id FROM main.northwind.orders) SELECT COUNT(*) FROM t",
    "SELECT a FROM main.northwind.t1 UNION ALL SELECT a FROM main.northwind.t2",
    "SELECT * FROM main.northwind.customers WHERE company_name = 'a;b--c'",
]


@pytest.fixture
def connector():
    with mock.patch.dict(os.environ, {"DATABRICKS_HOST": "https://example.invalid", "DATABRICKS_CLUSTER_ID": "wh"}):
        conn = databricks_rest_connector.DatabricksRestConnector()
    ok = mock.MagicMock(status_code=200)
    ok.json.return_value = {
        "statement_id": "s",
        "status": {"state": "SUCCEEDED"},
        "result": {"data_array": [[1]]},
        "manifest": {"schema": {"columns": [{"name": "n"}]}},
    }
    with mock.patch.object(databricks_rest_connector.requests, "post", return_value=ok) as post:
        conn.post = post
        yield conn


@pytest.mark.parametrize("query", MALICIOUS)
def test_malicious_sql_is_not_sent(connector, query):
    with pytest.raises(UnsafeSQLError):
        connector.execute_readonly_query(query)
    connector.post.assert_not_called()


@pytest.mark.parametrize("query", VALID)
def test_read_only_sql_is_sent_once(connector, query):
    assert connector.execute_readonly_query(query) == [{"n": 1}]
    assert connector.post.call_count == 1
    sent = connector.post.call_args.kwargs["json"]["statement"]
    assert ";" not in sent.replace("a;b", "")


def test_app_runs_model_sql_through_readonly_method():
    """app.py must hand the guarded method to the workflow, never execute_query."""
    app_path = os.path.join(os.path.dirname(__file__), "..", "app.py")
    with open(app_path, encoding="utf-8") as f:
        tree = ast.parse(f.read())
    executors = [
        node.args[1]
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "execute"
        and len(node.args) == 2
    ]
    assert executors, "workflow.execute(question, executor) call not found in app.py"
    for arg in executors:
        assert isinstance(arg, ast.Attribute) and arg.attr == "execute_readonly_query"
