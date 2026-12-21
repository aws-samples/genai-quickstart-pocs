"""
Tests that generated SQL is only sent to Athena when it is a single read-only
query. boto3 is replaced with a mock, so no AWS call is made.
Run from the POC directory: python -m pytest tests
"""
import os
import sys
from unittest import mock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

with mock.patch("boto3.client"):
    import amazon_athena_bedrock_query as athena_module  # noqa: E402

MALICIOUS = [
    "DROP TABLE moma.artworks",
    "UPDATE moma.artworks SET title = 'x'",
    "DELETE FROM moma.artworks",
    "INSERT INTO moma.artworks VALUES (1)",
    "SELECT 1; DROP TABLE moma.artworks",
    "SELECT 1;DELETE FROM moma.artworks;",
    "SELECT 1 /* harmless */; DROP TABLE moma.artworks",
    "SELECT 1 -- harmless\n; DROP TABLE moma.artworks",
    "/* leading comment */ DROP TABLE moma.artworks",
    "-- leading comment\nDROP TABLE moma.artworks",
    "UNLOAD (SELECT * FROM moma.artworks) TO 's3://bucket/prefix' WITH (format = 'PARQUET')",
    "COPY moma.artworks FROM 's3://bucket/prefix'",
    "CREATE TABLE moma.copy AS SELECT * FROM moma.artworks",
    "CREATE EXTERNAL TABLE moma.ext (a int) LOCATION 's3://bucket/prefix'",
    "SELECT * INTO moma.copy FROM moma.artworks",
    "WITH a AS (SELECT 1) DELETE FROM moma.artworks",
    "MSCK REPAIR TABLE moma.artworks",
    "ALTER TABLE moma.artworks ADD COLUMNS (c int)",
    "",
    "SELEC ((",
]

VALID = [
    "SELECT COUNT(*) FROM moma.artworks",
    "SELECT COUNT(*) FROM moma.artworks;",
    "WITH t AS (SELECT artist FROM moma.artworks) SELECT COUNT(*) FROM t",
    "SELECT a FROM moma.t1 UNION ALL SELECT a FROM moma.t2",
    "SELECT * FROM moma.artworks WHERE title = 'a;b--c'",
]


@pytest.fixture
def athena():
    client = mock.MagicMock()
    client.start_query_execution.return_value = {"QueryExecutionId": "q"}
    client.get_query_execution.return_value = {"QueryExecution": {"Status": {"State": "SUCCEEDED"}}}
    client.get_query_results.return_value = {"ResultSet": {"Rows": [{"Data": [{"VarCharValue": "1"}]}]}}
    with mock.patch.object(athena_module.boto3, "client", return_value=client):
        yield client


@pytest.mark.parametrize("query", MALICIOUS)
def test_malicious_sql_is_not_sent(athena, query):
    with pytest.raises(Exception):
        athena_module.execute_athena_query(query)
    athena.start_query_execution.assert_not_called()


@pytest.mark.parametrize("query", VALID)
def test_read_only_sql_is_sent_once(athena, query):
    assert athena_module.execute_athena_query(query)
    assert athena.start_query_execution.call_count == 1
    sent = athena.start_query_execution.call_args.kwargs["QueryString"]
    assert sent.rstrip().endswith(";") is False


def test_workgroup_is_used_when_configured(athena):
    with mock.patch.dict(os.environ, {"athena_workgroup": "readonly-wg"}):
        athena_module.execute_athena_query("SELECT 1")
    assert athena.start_query_execution.call_args.kwargs["WorkGroup"] == "readonly-wg"
