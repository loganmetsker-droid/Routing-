"""Shared internal-token check for ASGI admission and FastAPI dependencies."""

import os
from hmac import compare_digest
from typing import Iterable

INTERNAL_AUTH_HEADER = "x-routing-service-token"
AUTH_REQUIRED_DETAIL = "routing service authentication required"
AUTH_UNCONFIGURED_DETAIL = "routing service auth is not configured"


def get_internal_token() -> str:
    return os.getenv("ROUTING_SERVICE_INTERNAL_TOKEN", "").strip()


def internal_auth_status(
    presented_token: str | None, authorization: str | None,
    *, expected: str | None = None,
) -> int | None:
    """Return None for authorized, otherwise the fail-closed HTTP status."""
    expected = get_internal_token() if expected is None else expected
    if not expected:
        return 503

    presented = (presented_token or "").strip()
    if not presented and authorization:
        bearer = authorization.strip()
        if bearer.lower().startswith("bearer "):
            presented = bearer[7:].strip()

    if not presented or not compare_digest(presented.encode("utf-8"), expected.encode("utf-8")):
        return 401
    return None


def scope_internal_auth_status(headers: Iterable[tuple[bytes, bytes]]) -> int | None:
    """Check raw ASGI headers before reading an optimizer request body."""
    expected = get_internal_token()
    if not expected:
        return 503

    tokens = []
    authorizations = []
    for name, value in headers:
        if name.lower() == b"x-routing-service-token":
            tokens.append(value)
        elif name.lower() == b"authorization":
            authorizations.append(value)
    if len(tokens) > 1 or len(authorizations) > 1:
        return 401

    token = tokens[0].decode("latin-1") if tokens else None
    authorization = authorizations[0].decode("latin-1") if authorizations else None
    return internal_auth_status(token, authorization, expected=expected)
