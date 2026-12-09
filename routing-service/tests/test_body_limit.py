"""Exercise actual ASGI receive frames rather than trusting HTTP client lengths."""

import asyncio
import http.client
import json
import socket
import threading
import time

import pytest
import uvicorn
from fastapi.testclient import TestClient

from app import main
from app.body_limit import OptimizerBodyLimitMiddleware, optimizer_body_limit


@pytest.fixture(autouse=True)
def configured_internal_token(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")


def asgi_request(path, chunks, headers=(), application=None, method="POST", token=b"synthetic-token"):
    async def execute():
        frames = list(chunks)
        sent = []
        reads = 0

        async def receive():
            nonlocal reads
            if not frames:
                await asyncio.Event().wait()
            reads += 1
            frame = frames.pop(0)
            if isinstance(frame, dict):
                return frame
            return {"type": "http.request", "body": frame, "more_body": bool(frames)}

        async def send(message):
            sent.append(message)

        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
            "method": method, "scheme": "http", "path": path,
            "raw_path": path.encode(), "query_string": b"", "root_path": "",
            "headers": [(b"content-type", b"application/json"),
                        *([] if token is None else [(b"x-routing-service-token", token)]), *headers],
            "client": ("127.0.0.1", 32100), "server": ("testserver", 80),
        }
        await asyncio.wait_for((application or main.app)(scope, receive, send), timeout=3)
        statuses = [frame["status"] for frame in sent if frame["type"] == "http.response.start"]
        body = b"".join(frame.get("body", b"") for frame in sent if frame["type"] == "http.response.body")
        return statuses, body, reads

    return asyncio.run(execute())


@pytest.mark.parametrize("length", [None, b"1"])
def test_actual_bytes_reject_missing_or_understated_length(monkeypatch, length):
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    headers = [] if length is None else [(b"content-length", length)]
    statuses, body, _ = asgi_request("/optimize", [b"123456", b"78901"], headers)
    assert statuses == [413]
    assert json.loads(body) == {"detail": "routing service request body is too large"}


@pytest.mark.parametrize("token", [None, b"wrong-token"])
def test_unauthorized_optimizer_request_rejects_before_body_read(token):
    statuses, body, reads = asgi_request("/optimize", [b"unread"], token=token)
    assert statuses == [401]
    assert json.loads(body) == {"detail": "routing service authentication required"}
    assert reads == 0


def test_unconfigured_optimizer_auth_rejects_before_body_read(monkeypatch):
    monkeypatch.delenv("ROUTING_SERVICE_INTERNAL_TOKEN")
    statuses, body, reads = asgi_request("/optimize", [b"unread"])
    assert statuses == [503]
    assert json.loads(body) == {"detail": "routing service auth is not configured"}
    assert reads == 0


def test_duplicate_internal_tokens_are_rejected_before_body_read():
    statuses, body, reads = asgi_request(
        "/optimize", [b"unread"], [(b"x-routing-service-token", b"wrong-token")],
    )
    assert statuses == [401]
    assert json.loads(body) == {"detail": "routing service authentication required"}
    assert reads == 0


def test_bearer_auth_preserves_optimizer_validation():
    statuses, body, reads = asgi_request(
        "/optimize", [b"{}"], [(b"authorization", b"Bearer synthetic-token")], token=None,
    )
    assert statuses == [422]
    assert {tuple(error["loc"]) for error in json.loads(body)["detail"]} == {
        ("body", "plan_date"), ("body", "vehicles"), ("body", "stops"),
    }
    assert reads == 1


class BodyConsumer:
    """Record exactly what a downstream parser would receive, without a solver."""

    def __init__(self):
        self.calls = 0
        self.bodies = []

    async def __call__(self, scope, receive, send):
        self.calls += 1
        body = bytearray()
        while True:
            message = await receive()
            body.extend(message.get("body", b""))
            if not message.get("more_body", False):
                break
        self.bodies.append(bytes(body))
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": bytes(body)})


def test_body_read_deadline_rejects_stalled_stream_and_releases_capacity():
    consumer = BodyConsumer()
    middleware = OptimizerBodyLimitMiddleware(
        consumer, max_buffered_requests=1, body_read_timeout_seconds=0.05,
    )
    statuses, body, reads = asgi_request(
        "/optimize", [{"type": "http.request", "body": b"partial", "more_body": True}],
        application=middleware,
    )
    assert statuses == [408]
    assert json.loads(body) == {"detail": "routing service request body timed out"}
    assert reads == 1
    assert consumer.calls == 0
    assert asgi_request("/optimize", [b"{}"], application=middleware)[:2] == ([200], b"{}")


def test_concurrent_body_limit_rejects_without_reading_and_recovers():
    entered = threading.Event()
    release = threading.Event()
    first_result = []

    async def slow_consumer(scope, receive, send):
        await receive()
        entered.set()
        await asyncio.to_thread(release.wait)
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = OptimizerBodyLimitMiddleware(slow_consumer, max_buffered_requests=1)
    first = threading.Thread(target=lambda: first_result.append(
        asgi_request("/optimize", [b"{}"], application=middleware)), daemon=True)
    first.start()
    try:
        assert entered.wait(2), "First request did not enter the downstream app"
        statuses, body, reads = asgi_request("/optimize", [b"unread"], application=middleware)
        assert statuses == [429]
        assert json.loads(body) == {"detail": "routing service body buffer capacity is busy"}
        assert reads == 0
    finally:
        release.set()
        first.join(timeout=3)
    assert not first.is_alive()
    assert first_result[0][:2] == ([200], b"ok")
    assert asgi_request("/optimize", [b"{}"], application=middleware)[0] == [200]


@pytest.mark.parametrize("declared", [False, True])
def test_exact_limit_preserves_split_utf8_body(monkeypatch, declared):
    payload = '{"id":"café"}'.encode()
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", str(len(payload)))
    consumer = BodyConsumer()
    headers = [(b"content-length", str(len(payload)).encode())] if declared else []
    statuses, body, reads = asgi_request(
        "/optimize", [payload[:10], b"", payload[10:11], payload[11:]], headers,
        application=OptimizerBodyLimitMiddleware(consumer),
    )
    assert statuses == [200]
    assert body == payload
    assert consumer.bodies == [payload]
    assert reads == 4


def test_limit_counts_bytes_not_characters(monkeypatch):
    payload = '{"id":"café"}'
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", str(len(payload)))
    consumer = BodyConsumer()
    statuses, _, reads = asgi_request(
        "/optimize", [payload.encode()], application=OptimizerBodyLimitMiddleware(consumer),
    )
    assert statuses == [413]
    assert consumer.calls == 0
    assert reads == 1


@pytest.mark.parametrize("chunks,expected_reads", [
    ([b"01234567890", b"unread"], 1),
    ([b"012345", b"67890", b"unread"], 2),
    ([b"1"] * 11 + [b"unread"], 11),
])
def test_overflow_stops_receiving_before_downstream(monkeypatch, chunks, expected_reads):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    consumer = BodyConsumer()
    statuses, _, reads = asgi_request(
        "/optimize", chunks, application=OptimizerBodyLimitMiddleware(consumer),
    )
    assert statuses == [413]
    assert reads == expected_reads
    assert consumer.calls == 0


@pytest.mark.parametrize("lengths,status", [
    ([b"11"], 413),
    ([b"-1"], 400),
    ([b"abc"], 400),
    ([b"1.0"], 400),
    ([b""], 400),
    ([b"1", b"1"], 400),
    ([b"1", b"999"], 400),
    ([b"9" * 5000], 400),
])
def test_invalid_or_oversized_declared_length_rejected_before_receive(monkeypatch, lengths, status):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    consumer = BodyConsumer()
    statuses, _, reads = asgi_request(
        "/optimize", [b"unread"], [(b"content-length", value) for value in lengths],
        application=OptimizerBodyLimitMiddleware(consumer),
    )
    assert statuses == [status]
    assert reads == 0
    assert consumer.calls == 0


def test_disconnect_drops_incomplete_body_without_calling_downstream(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    consumer = BodyConsumer()
    statuses, body, reads = asgi_request(
        "/optimize", [b"partial", {"type": "http.disconnect"}],
        application=OptimizerBodyLimitMiddleware(consumer),
    )
    assert (statuses, body, reads) == ([], b"", 2)
    assert consumer.calls == 0


def test_empty_body_is_forwarded_to_downstream_validation(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    statuses, body, _ = asgi_request("/optimize", [b""], [(b"content-length", b"0")])
    assert statuses == [422]
    assert json.loads(body)["detail"][0]["loc"] == ["body"]


def test_same_middleware_recovers_after_rejection_and_disconnect(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    consumer = BodyConsumer()
    middleware = OptimizerBodyLimitMiddleware(consumer)
    assert asgi_request("/optimize", [b"01234567890"], application=middleware)[0] == [413]
    assert asgi_request("/optimize", [{"type": "http.disconnect"}], application=middleware)[0] == []
    assert asgi_request("/optimize", [b'{"ok":', b"1}"], application=middleware)[:2] == ([200], b'{"ok":1}')
    assert consumer.calls == 1
    assert consumer.bodies == [b'{"ok":1}']


def test_downstream_can_observe_disconnect_after_replayed_body():
    observed = []

    async def downstream(scope, receive, send):
        observed.append(await receive())
        observed.append(await receive())

    statuses, _, reads = asgi_request(
        "/optimize",
        [{"type": "http.request", "body": b"{}", "more_body": False}, {"type": "http.disconnect"}],
        application=OptimizerBodyLimitMiddleware(downstream),
    )
    assert statuses == []
    assert reads == 2
    assert observed == [
        {"type": "http.request", "body": b"{}", "more_body": False},
        {"type": "http.disconnect"},
    ]


@pytest.mark.parametrize("method,path", [("GET", "/health"), ("OPTIONS", "/optimize"), ("POST", "/other")])
def test_unaffected_methods_and_paths_pass_through(monkeypatch, method, path):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "1")
    consumer = BodyConsumer()
    statuses, body, _ = asgi_request(
        path, [b"unchanged"], application=OptimizerBodyLimitMiddleware(consumer), method=method,
    )
    assert statuses == [200]
    assert body == b"unchanged"


def test_lifespan_passes_through_without_reading_http_fields():
    seen = []

    async def downstream(scope, receive, send):
        seen.append(scope)

    asyncio.run(OptimizerBodyLimitMiddleware(downstream)({"type": "lifespan"}, None, None))
    assert seen == [{"type": "lifespan"}]


def test_body_rejection_retains_cors_and_health_still_works(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "1")
    client = TestClient(main.app)
    response = client.post("/optimize", content=b"{}", headers={
        "origin": "http://localhost:5173", "x-routing-service-token": "synthetic-token",
    })
    assert response.status_code == 413
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert client.get("/health").status_code == 200


@pytest.mark.parametrize("value,expected", [("bad", 1_048_576), ("0", 1), ("-1", 1), ("17", 17)])
def test_existing_limit_configuration_semantics(monkeypatch, value, expected):
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", value)
    assert optimizer_body_limit() == expected


def test_real_chunked_http_rejection_then_authenticated_recovery(monkeypatch):
    """Use a real loopback HTTP parser, not TestClient's generated lengths."""
    monkeypatch.setenv("ROUTING_SERVICE_MAX_BODY_BYTES", "10")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    server = uvicorn.Server(uvicorn.Config(
        main.app, lifespan="off", access_log=False, log_level="critical",
    ))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    port = listener.getsockname()[1]
    thread.start()

    def post(body, token):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            connection.request("POST", "/optimize", body=iter(body), headers={
                "content-type": "application/json", "x-routing-service-token": token,
            }, encode_chunked=True)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    try:
        deadline = time.monotonic() + 3
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert server.started, "Loopback ASGI server failed to start"
        assert post([b"123456", b"78901"], "synthetic-token") == (
            413, {"detail": "routing service request body is too large"},
        )
        # A rejected stream must not poison subsequent requests or bypass auth.
        assert post([b"{}"], "wrong-token")[0] == 401
        status, result = post([b"{", b"}"], "synthetic-token")
        assert status == 422
        assert {tuple(error["loc"]) for error in result["detail"]} == {
            ("body", "plan_date"), ("body", "vehicles"), ("body", "stops"),
        }
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        listener.close()
        assert not thread.is_alive(), "Loopback ASGI server did not stop"
