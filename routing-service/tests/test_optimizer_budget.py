"""Bound optimizer work before it can consume the shared solver or road matrix."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import socket
import threading
import time

import pytest
import requests
import uvicorn
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app import main
from app import matrix, solver
from app.schemas import OptimizeRequest


ORG_A = "11111111-1111-4111-8111-111111111111"
ORG_B = "22222222-2222-4222-8222-222222222222"


def payload(vehicle_count=1, stop_count=1, stop_id="stop"):
    return {
        "plan_date": "2026-05-10T12:00:00Z",
        "vehicles": [
            {"id": f"vehicle-{index}", "start_lat": 41.0, "start_lng": -87.0}
            for index in range(vehicle_count)
        ],
        "stops": [
            {"id": f"{stop_id}-{index}", "lat": 41.1, "lng": -87.1}
            for index in range(stop_count)
        ],
    }


def optimizer_result():
    return {
        "routes": [],
        "objective_used": "distance",
        "unassigned_stop_ids": [],
        "provenance": {
            "solver_version": "test",
            "matrix_provider": "test",
            "matrix_mode": "road_network",
            "fallback_used": False,
            "solve_duration_ms": 1,
            "coordinate_coverage_percent": 100,
            "location_count": 3,
        },
    }


@pytest.mark.parametrize("vehicles,stops", [(1, 101), (21, 1), (20, 61)])
def test_schema_rejects_oversized_solver_problems(vehicles, stops):
    with pytest.raises(ValidationError):
        OptimizeRequest.model_validate(payload(vehicles, stops))


def test_schema_accepts_matrix_coordinate_budget_boundary():
    request = OptimizeRequest.model_validate(payload(20, 60))
    assert len(request.stops) + 2 * len(request.vehicles) == 100


def test_nested_vehicle_eligibility_cannot_amplify_work():
    request = payload()
    request["stops"][0]["allowed_vehicle_ids"] = [f"vehicle-{index}" for index in range(21)]
    with pytest.raises(ValidationError):
        OptimizeRequest.model_validate(request)


def test_public_optimizer_rejects_oversize_before_solver(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    monkeypatch.setattr(main, "solve_optimize_request", lambda _: pytest.fail("solver was called"))
    response = TestClient(main.app).post(
        "/optimize", json=payload(1, 101),
        headers={"x-routing-service-token": "synthetic-token"},
    )
    assert response.status_code == 422


def test_hosted_optimizer_requires_organization_identity(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    monkeypatch.setattr(main, "solve_optimize_request", lambda _: pytest.fail("solver was called"))
    response = TestClient(main.app).post(
        "/optimize", json=payload(),
        headers={"x-routing-service-token": "synthetic-token"},
    )
    assert response.status_code == 400


def test_invalid_organization_identity_is_rejected_before_solver(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    monkeypatch.setattr(main, "solve_optimize_request", lambda _: pytest.fail("solver was called"))
    response = TestClient(main.app).post(
        "/optimize", json=payload(),
        headers={
            "x-routing-service-token": "synthetic-token",
            "x-trovan-organization-id": "not-a-tenant-id",
        },
    )
    assert response.status_code == 400


def test_provider_timeout_cannot_exceed_remaining_optimizer_budget(monkeypatch):
    monkeypatch.setenv("ROUTING_MATRIX_BASE_URL", "https://matrix.trytrovan.test")

    class Provider:
        timeout = None

        def get(self, _url, **kwargs):
            self.timeout = kwargs["timeout"]

            class Result:
                def raise_for_status(self):
                    return None

                def json(self):
                    return {
                        "code": "Ok", "distances": [[0, 100], [100, 0]],
                        "durations": [[0, 10], [10, 0]],
                    }

            return Result()

    provider = Provider()
    matrix.fetch_osrm_matrix(
        [(41.0, -87.0), (41.1, -87.1)],
        session=provider, max_wait_seconds=0.25,
    )
    assert 0 < provider.timeout <= 0.25


def test_solver_does_not_start_search_after_total_budget_expires(monkeypatch):
    monkeypatch.setattr(solver, "MAX_OPTIMIZER_TOTAL_SECONDS", 0.01, raising=False)

    def slow_matrix(locations, **_kwargs):
        time.sleep(0.02)
        return matrix.build_estimated_matrices(locations)

    monkeypatch.setattr(solver, "resolve_route_matrices", slow_matrix)
    with pytest.raises(TimeoutError, match="deadline"):
        solver.solve_optimize_request(OptimizeRequest.model_validate(payload()))


def test_admission_is_released_after_solver_failure(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    calls = 0

    def fail_once(_request):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("provider detail must not escape")
        return optimizer_result()

    monkeypatch.setattr(main, "solve_optimize_request", fail_once)
    client = TestClient(main.app)
    headers = {
        "x-routing-service-token": "synthetic-token",
        "x-trovan-organization-id": ORG_A,
    }
    first = client.post("/optimize", json=payload(), headers=headers)
    second = client.post("/optimize", json=payload(), headers=headers)
    assert first.status_code == 500
    assert first.json() == {"detail": "route optimization failed"}
    assert second.status_code == 200


def test_deadline_response_is_bounded_and_releases_admission(monkeypatch):
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    monkeypatch.setattr(main, "solve_optimize_request", lambda _: (_ for _ in ()).throw(TimeoutError("internal detail")))
    response = TestClient(main.app).post(
        "/optimize", json=payload(),
        headers={
            "x-routing-service-token": "synthetic-token",
            "x-trovan-organization-id": ORG_A,
        },
    )
    assert response.status_code == 504
    assert response.json() == {"detail": "route optimization timed out"}


def test_global_capacity_rejects_third_tenant_and_releases_slots():
    first = main.optimizer_admission(ORG_A)
    second = main.optimizer_admission(ORG_B)
    third_id = "33333333-3333-4333-8333-333333333333"
    third = main.optimizer_admission(third_id)
    try:
        next(first)
        next(second)
        with pytest.raises(HTTPException) as exc_info:
            next(third)
        assert exc_info.value.status_code == 429
        first.close()
        replacement = main.optimizer_admission(third_id)
        try:
            next(replacement)
        finally:
            replacement.close()
    finally:
        first.close()
        second.close()


def test_one_tenant_cannot_block_health_or_another_tenant(monkeypatch):
    """Exercise one real Uvicorn event loop with concurrent HTTP connections."""
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-token")
    entered = threading.Event()
    release = threading.Event()

    def controlled_solver(request):
        if request.stops[0].id == "hold-0":
            entered.set()
            assert release.wait(4), "held optimizer did not receive test release"
        return optimizer_result()

    monkeypatch.setattr(main, "solve_optimize_request", controlled_solver)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    server = uvicorn.Server(uvicorn.Config(
        main.app, lifespan="off", access_log=False, log_level="critical",
    ))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    port = listener.getsockname()[1]
    thread.start()

    def post(org_id, stop_id):
        return requests.post(
            f"http://127.0.0.1:{port}/optimize", json=payload(stop_id=stop_id),
            headers={"x-routing-service-token": "synthetic-token", "x-trovan-organization-id": org_id},
            timeout=2,
        )

    try:
        deadline = time.monotonic() + 3
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert server.started
        with ThreadPoolExecutor(max_workers=2) as pool:
            held = pool.submit(post, ORG_A, "hold")
            assert entered.wait(1), "first solver did not start"
            health = requests.get(f"http://127.0.0.1:{port}/health", timeout=1)
            assert health.status_code == 200
            assert requests.post(
                f"http://127.0.0.1:{port}/optimize", json=payload(),
                headers={"x-trovan-organization-id": ORG_A}, timeout=1,
            ).status_code == 401
            assert post(ORG_A, "second").status_code == 429
            assert post(ORG_B, "other").status_code == 200
            release.set()
            assert held.result(timeout=3).status_code == 200
    finally:
        release.set()
        server.should_exit = True
        thread.join(timeout=5)
        listener.close()
        assert not thread.is_alive()
