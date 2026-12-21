"""
Read-only validation for generated PartiQL statements.

The statement sent to DynamoDB is built from the user's question, so it is
checked before it is executed. Only a single SELECT is allowed. Also run the
application with an IAM identity that can only read (dynamodb:PartiQLSelect,
see the README); this check is a second layer, not a replacement for IAM.

shortcut: this is a small scanner, not a full PartiQL parser (sqlglot has no
PartiQL dialect). It fails closed on anything it does not recognise; replace it
with a real parser if the statements the app builds become more complex.
"""
import re

# Statements DynamoDB PartiQL can run besides SELECT, plus SQL words that never
# belong in a read-only SELECT. Matched as whole words outside string literals
# and quoted identifiers.
_FORBIDDEN_WORDS = {
    "INSERT", "UPDATE", "DELETE", "UPSERT", "MERGE", "DROP", "CREATE", "ALTER",
    "TRUNCATE", "EXEC", "EXECUTE", "CALL", "COPY", "UNLOAD", "GRANT", "REVOKE", "INTO",
}

# 'string' (with '' escape) or "quoted identifier" (with "" escape)
_LITERAL = re.compile(r"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"")


class UnsafePartiQLError(ValueError):
    """Raised when a PartiQL statement is not a single read-only SELECT."""


def validate_readonly_partiql(statement: str) -> str:
    """
    Check that ``statement`` is exactly one SELECT and return it unchanged.

    Raises:
        UnsafePartiQLError: the statement is empty, is not a SELECT, contains a
            second statement (``;``), a comment, an unterminated quote, or a
            write keyword.
    """
    if not isinstance(statement, str) or not statement.strip():
        raise UnsafePartiQLError("Empty PartiQL statement")

    # Remove quoted text so that keywords or ';' inside values are not misread.
    bare = _LITERAL.sub(" ", statement)
    if "'" in bare or '"' in bare:
        raise UnsafePartiQLError("Unterminated quote in PartiQL statement")

    if ";" in bare:
        raise UnsafePartiQLError("Only one PartiQL statement is allowed")
    if "--" in bare or "/*" in bare or "*/" in bare:
        raise UnsafePartiQLError("Comments are not allowed in PartiQL statements")

    words = re.findall(r"[A-Za-z_]+", bare.upper())
    if not words or words[0] != "SELECT":
        raise UnsafePartiQLError("Only SELECT statements are allowed")
    forbidden = _FORBIDDEN_WORDS.intersection(words)
    if forbidden:
        raise UnsafePartiQLError(f"{sorted(forbidden)[0]} is not allowed in a read-only statement")

    return statement.strip()
