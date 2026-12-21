"""
Unit tests for validate_readonly_sql.
Run from the POC directory: python -m pytest tests
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from src.utils.sql_validation import UnsafeSQLError, validate_readonly_sql  # noqa: E402

REJECTED = [
    "DROP TABLE t",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "INSERT INTO t VALUES (1)",
    "SELECT 1; DROP TABLE t",
    "SELECT 1 /* x */; DROP TABLE t",
    "SELECT 1 -- x\n; DROP TABLE t",
    "/* x */ DROP TABLE t",
    "-- x\nDROP TABLE t",
    "UNLOAD ('SELECT 1') TO 's3://bucket/prefix'",
    "COPY t FROM 's3://bucket/prefix'",
    "COPY INTO t FROM @stage",
    "CREATE TABLE x AS SELECT 1",
    "SELECT * INTO x FROM t",
    "WITH a AS (SELECT 1) DELETE FROM t",
    "WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a",
    "GRANT ALL ON t TO u",
    "TRUNCATE TABLE t",
    "ALTER TABLE t ADD COLUMN c INT",
    "SELECT 1 UNION SELECT 2; SELECT 3",
    "",
    "   ",
    "SELEC FROM WHERE ((",
]

ACCEPTED = [
    "SELECT 1",
    "SELECT a, COUNT(*) FROM t GROUP BY a ORDER BY 2 DESC LIMIT 5;",
    "WITH a AS (SELECT 1 AS x) SELECT * FROM a",
    "SELECT a FROM t UNION ALL SELECT a FROM u",
    "SELECT * FROM t WHERE n = 'a;b' AND m = 'x--y'",
]


@pytest.mark.parametrize("sql", REJECTED)
def test_rejected(sql):
    with pytest.raises(UnsafeSQLError):
        validate_readonly_sql(sql)


@pytest.mark.parametrize("sql", ACCEPTED)
def test_accepted(sql):
    assert validate_readonly_sql(sql).upper().startswith(("SELECT", "WITH"))


def test_comments_are_removed_from_the_sql_that_runs():
    assert "x" not in validate_readonly_sql("SELECT 1 /* x */ -- x")
    assert ";" not in validate_readonly_sql("SELECT 1;")


def test_semicolon_inside_string_is_kept():
    assert "'a;b'" in validate_readonly_sql("SELECT 'a;b'")
