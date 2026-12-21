"""
Read-only validation for model-generated SQL.

The text-to-SQL flow executes SQL written by a language model. The model can be
steered by the user's question or by data it reads, so the SQL is checked here
before it reaches the database. Run the application with a database account
that only has read access as well; this check is a second layer, not a
replacement for database permissions (see the README).
"""
import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError

# sqlglot dialect used to parse the generated SQL
DIALECT = "databricks"

# A single statement must be a query: SELECT, a set operation (UNION and so on),
# or a parenthesised query. WITH is part of the SELECT node in the parse tree.
_ALLOWED_ROOTS = (exp.Select, exp.SetOperation)

# Nodes that must not appear anywhere in the tree, including inside CTEs and
# subqueries. exp.Command is how sqlglot represents statements it does not model
# (for example UNLOAD, EXPORT, CALL, GRANT), so rejecting it fails closed.
_DISALLOWED_NODES = (
    exp.Insert,
    exp.Update,
    exp.Delete,
    exp.Merge,
    exp.Create,
    exp.Drop,
    exp.Alter,
    exp.TruncateTable,
    exp.Copy,
    exp.Into,
    exp.Command,
    exp.Set,
    exp.Use,
    exp.Grant,
    exp.Revoke,
    exp.LoadData,
    exp.Transaction,
    exp.Commit,
    exp.Rollback,
)


class UnsafeSQLError(ValueError):
    """Raised when generated SQL is not a single read-only query."""


def validate_readonly_sql(sql: str, dialect: str = DIALECT) -> str:
    """
    Check that ``sql`` is exactly one read-only query and return the SQL to run.

    The returned text is regenerated from the parsed statement with comments
    removed, so the database executes what was validated and nothing a comment
    could hide.

    Raises:
        UnsafeSQLError: the input is empty, cannot be parsed, holds more than one
            statement, or is anything other than a SELECT / WITH query.
    """
    if not isinstance(sql, str) or not sql.strip():
        raise UnsafeSQLError("Empty SQL statement")

    try:
        statements = [s for s in sqlglot.parse(sql, read=dialect) if s is not None]
    except SqlglotError as exc:
        raise UnsafeSQLError("SQL could not be parsed") from exc

    if len(statements) != 1:
        raise UnsafeSQLError("Exactly one SQL statement is allowed")

    statement = statements[0]
    root = statement.unnest() if isinstance(statement, exp.Subquery) else statement
    if not isinstance(root, _ALLOWED_ROOTS):
        raise UnsafeSQLError("Only SELECT queries are allowed")

    for node in statement.walk():
        if isinstance(node, _DISALLOWED_NODES):
            raise UnsafeSQLError(f"{type(node).__name__} is not allowed in a read-only query")

    return statement.sql(dialect=dialect, comments=False)
