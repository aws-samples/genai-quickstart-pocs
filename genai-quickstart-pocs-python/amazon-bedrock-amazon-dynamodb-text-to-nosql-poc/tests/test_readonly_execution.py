"""
Tests that only a single read-only PartiQL SELECT is sent to DynamoDB.
The DynamoDB client is replaced with a mock, so no AWS call is made.
Run from the POC directory: python -m pytest tests
"""
import os
import sys
from unittest import mock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from src.utils import dynamodb_connector  # noqa: E402

MALICIOUS = [
    "DELETE FROM sales_transactions WHERE transaction_id = '1'",
    "UPDATE sales_transactions SET total = 0 WHERE transaction_id = '1'",
    "INSERT INTO sales_transactions VALUE {'transaction_id': '1'}",
    "DROP TABLE sales_transactions",
    "SELECT * FROM sales_transactions; DELETE FROM sales_transactions WHERE a = 1",
    "SELECT * FROM sales_transactions;DROP TABLE sales_transactions",
    "SELECT * FROM sales_transactions /* x */; DELETE FROM sales_transactions WHERE a = 1",
    "SELECT * FROM sales_transactions -- x\n; DELETE FROM sales_transactions WHERE a = 1",
    "/* leading comment */ DELETE FROM sales_transactions WHERE a = 1",
    "-- leading comment\nDELETE FROM sales_transactions WHERE a = 1",
    "SELECT * FROM sales_transactions WHERE a = 1 -- trailing comment",
    "SELECT * FROM sales_transactions WHERE a = 'unterminated",
    "EXEC sp_who",
    "CREATE TABLE x (a int)",
    "UNLOAD SELECT * FROM sales_transactions",
    "COPY sales_transactions FROM 's3://bucket/prefix'",
    "   ",
]

VALID = [
    "SELECT * FROM sales_transactions",
    "SELECT * FROM sales_transactions WHERE customer_id = 'ALFKI'",
    "select * from \"northwind_orders\" where order_id = 10248",
    "SELECT * FROM sales_transactions WHERE product_name = 'Delete; drop -- /* table'",
    "SELECT * FROM sales_transactions WHERE begins_with(product_name, 'C') AND total > 10",
]


@pytest.fixture
def client():
    cli = mock.MagicMock()
    cli.execute_statement.return_value = {"Items": [{"a": {"S": "1"}}]}
    with mock.patch.object(dynamodb_connector, "get_dynamodb_client", return_value=cli):
        yield cli


@pytest.mark.parametrize("statement", MALICIOUS)
def test_malicious_partiql_is_not_executed(client, statement):
    query = {"operation": "partiql", "partiql_statement": statement}
    result = dynamodb_connector.execute_query(query)
    assert result["error"] is True
    assert result["results"] == []
    assert "read-only" in result["error_message"]
    client.execute_statement.assert_not_called()


@pytest.mark.parametrize("statement", VALID)
def test_select_is_executed_once(client, statement):
    query = {"operation": "partiql", "partiql_statement": statement}
    assert dynamodb_connector.execute_query(query)
    assert client.execute_statement.call_count == 1
    assert client.execute_statement.call_args.kwargs["Statement"] == statement


def test_refused_statement_is_shown_to_the_user(client):
    from src.graph.simple_workflow import SimpleAnalysisWorkflow  # noqa: E402

    query = {"operation": "partiql", "partiql_statement": "DELETE FROM sales_transactions"}
    with mock.patch("src.graph.simple_workflow.route_query_smart", return_value=query):
        result = SimpleAnalysisWorkflow(None, None).execute("remove everything", dynamodb_connector.execute_query)
    assert "read-only" in result["error"]
    assert "query_results" not in result
    client.execute_statement.assert_not_called()


def test_missing_statement_is_not_executed(client):
    query = {"operation": "partiql", "partiql_statement": ""}
    assert dynamodb_connector.execute_query(query) == []
    client.execute_statement.assert_not_called()
