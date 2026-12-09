"""Bound optimizer input before JSON parsing, including chunked request bodies."""

import asyncio
import logging
import os
from threading import Lock

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.internal_auth import (
    AUTH_REQUIRED_DETAIL,
    AUTH_UNCONFIGURED_DETAIL,
    scope_internal_auth_status,
)

DEFAULT_MAX_BODY_BYTES = 1_048_576
MAX_BUFFERED_REQUESTS = 8
BODY_READ_TIMEOUT_SECONDS = 10.0
OPTIMIZER_PATHS = {"/optimize"}
logger = logging.getLogger(__name__)


def optimizer_body_limit() -> int:
    try:
        return max(1, int(os.getenv("ROUTING_SERVICE_MAX_BODY_BYTES", str(DEFAULT_MAX_BODY_BYTES))))
    except ValueError:
        logger.error("Invalid ROUTING_SERVICE_MAX_BODY_BYTES; using the safe default")
        return DEFAULT_MAX_BODY_BYTES


class OptimizerBodyLimitMiddleware:
    def __init__(
        self, app: ASGIApp, max_buffered_requests: int = MAX_BUFFERED_REQUESTS,
        body_read_timeout_seconds: float = BODY_READ_TIMEOUT_SECONDS,
    ):
        if max_buffered_requests < 1 or body_read_timeout_seconds <= 0:
            raise ValueError("optimizer body admission limits must be positive")
        self.app = app
        self.max_buffered_requests = max_buffered_requests
        self.body_read_timeout_seconds = body_read_timeout_seconds
        self._admission_lock = Lock()
        self._active_buffers = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] != "POST" or scope["path"] not in OPTIMIZER_PATHS:
            await self.app(scope, receive, send)
            return

        async def reject(status: int, detail: str):
            await JSONResponse(status_code=status, content={"detail": detail})(scope, receive, send)

        headers = scope.get("headers", [])
        auth_status = scope_internal_auth_status(headers)
        if auth_status is not None:
            if auth_status == 401:
                logger.warning("Rejected unauthorized routing-service optimizer request")
            await reject(auth_status, AUTH_REQUIRED_DETAIL if auth_status == 401 else AUTH_UNCONFIGURED_DETAIL)
            return

        maximum = optimizer_body_limit()
        lengths = [value for name, value in headers if name.lower() == b"content-length"]
        if lengths:
            if len(lengths) != 1 or not lengths[0].strip().isdigit():
                await reject(400, "invalid content-length header")
                return
            try:
                declared = int(lengths[0])
            except ValueError:
                await reject(400, "invalid content-length header")
                return
            if declared > maximum:
                await reject(413, "routing service request body is too large")
                return

        with self._admission_lock:
            if self._active_buffers >= self.max_buffered_requests:
                admitted = False
            else:
                self._active_buffers += 1
                admitted = True
        if not admitted:
            await reject(429, "routing service body buffer capacity is busy")
            return

        try:
            # Retain at most the configured per-request bound. The slot remains
            # held while the downstream parser uses the buffered body.
            body = bytearray()
            try:
                async with asyncio.timeout(self.body_read_timeout_seconds):
                    while True:
                        message = await receive()
                        if message["type"] == "http.disconnect":
                            return
                        chunk = message.get("body", b"")
                        if len(body) + len(chunk) > maximum:
                            await reject(413, "routing service request body is too large")
                            return
                        body.extend(chunk)
                        if not message.get("more_body", False):
                            break
            except TimeoutError:
                await reject(408, "routing service request body timed out")
                return

            delivered = False

            async def replay_body():
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": bytes(body), "more_body": False}
                return await receive()

            await self.app(scope, replay_body, send)
        finally:
            with self._admission_lock:
                self._active_buffers -= 1
