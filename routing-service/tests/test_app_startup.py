"""Application startup smoke tests."""


def test_fastapi_app_imports():
    from app.main import app

    assert app.title == "Routing Optimization Service"


def test_health_reports_release_sha(monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app

    monkeypatch.setenv("GIT_SHA", "a" * 40)
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "synthetic-startup-token")
    with TestClient(app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json()["releaseSha"] == "a" * 40


def test_authenticated_readiness_requires_a_live_road_matrix(monkeypatch):
    import importlib
    import requests
    from fastapi.testclient import TestClient

    main = importlib.import_module("app.main")
    matrix = importlib.import_module("app.matrix")
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("ROUTING_SERVICE_INTERNAL_TOKEN", "test-only-token")
    monkeypatch.setenv("ROUTING_MATRIX_PROVIDER", "osrm")
    monkeypatch.setenv("ROUTING_MATRIX_BASE_URL", "https://matrix.trytrovan.test")
    monkeypatch.setenv("ROUTING_MATRIX_PROBE_COORDINATES", "39.10,-94.50;39.20,-94.60")
    called_urls = []

    class MatrixResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return {"code": "Ok", "distances": [[0, 1420], [1390, 0]],
                    "durations": [[0, 210], [205, 0]]}

    def available(url, **_kwargs):
        called_urls.append(url)
        return MatrixResponse()

    monkeypatch.setattr(matrix.requests, "get", available)

    with TestClient(main.app) as client:
        assert client.get("/health/readiness").status_code == 401
        headers = {"x-routing-service-token": "test-only-token"}
        ready = client.get("/health/readiness", headers=headers)
        assert ready.status_code == 200
        assert ready.json()["matrixMode"] == "road_network"
        assert called_urls[0].startswith("https://matrix.trytrovan.test/table/v1/driving/")

        def unavailable(_url, **_kwargs):
            raise requests.ConnectionError("synthetic provider outage")
        monkeypatch.setattr(matrix.requests, "get", unavailable)
        down = client.get("/health/readiness", headers=headers)
        assert down.status_code == 503
        assert "synthetic provider outage" not in down.text
