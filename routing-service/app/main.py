"""FastAPI application for route optimization service."""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from threading import Lock
from typing import List
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from app.body_limit import OptimizerBodyLimitMiddleware
from app.internal_auth import (
    AUTH_REQUIRED_DETAIL,
    AUTH_UNCONFIGURED_DETAIL,
    INTERNAL_AUTH_HEADER,
    get_internal_token,
    internal_auth_status,
)
from app.matrix import MatrixProviderError, probe_road_matrix, validate_matrix_config
from app.schemas import OptimizeRequest, OptimizeResponse
from app.solver import solve_optimize_request

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
logger = logging.getLogger(__name__)

ORGANIZATION_HEADER = "x-trovan-organization-id"
HOSTED_ENVIRONMENTS = {"staging", "production", "prod"}
MAX_ACTIVE_OPTIMIZATIONS = 2
_admission_lock = Lock()
_active_optimizations = 0
_active_by_organization: dict[str, int] = {}


def is_hosted_environment() -> bool:
    return (os.getenv("ROUTING_SERVICE_ENV") or os.getenv("NODE_ENV") or os.getenv("ENV") or "").lower() in HOSTED_ENVIRONMENTS


def validate_security_config() -> None:
    if not get_internal_token():
        raise RuntimeError(
            "ROUTING_SERVICE_INTERNAL_TOKEN is required for the routing service"
        )
    try:
        validate_matrix_config()
    except MatrixProviderError as exc:
        raise RuntimeError(str(exc)) from exc


@asynccontextmanager
async def lifespan(_: FastAPI):
    validate_security_config()
    yield


app = FastAPI(
    title="Routing Optimization Service",
    description="Google OR-Tools based route optimization microservice",
    version="2.0.0",
    lifespan=lifespan,
)


async def require_internal_auth(
    authorization: str | None = Header(default=None),
    x_routing_service_token: str | None = Header(default=None),
) -> None:
    status = internal_auth_status(x_routing_service_token, authorization)
    if status is not None:
        if status == 401:
            logger.warning("Rejected unauthorized routing-service request")
        raise HTTPException(
            status_code=status,
            detail=AUTH_REQUIRED_DETAIL if status == 401 else AUTH_UNCONFIGURED_DETAIL,
        )


def optimizer_admission(
    x_trovan_organization_id: str | None = Header(default=None),
):
    """Admit bounded synchronous work without making the event loop wait."""
    global _active_optimizations
    if x_trovan_organization_id:
        try:
            organization_id = str(UUID(x_trovan_organization_id))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="invalid organization identity") from exc
    elif is_hosted_environment():
        raise HTTPException(status_code=400, detail="organization identity required")
    else:
        organization_id = "local-unscoped"

    with _admission_lock:
        if (
            _active_optimizations >= MAX_ACTIVE_OPTIMIZATIONS
            or _active_by_organization.get(organization_id, 0) >= 1
        ):
            raise HTTPException(
                status_code=429,
                detail="optimizer capacity is busy",
                headers={"Retry-After": "2"},
            )
        _active_optimizations += 1
        _active_by_organization[organization_id] = (
            _active_by_organization.get(organization_id, 0) + 1
        )
    try:
        yield
    finally:
        with _admission_lock:
            _active_optimizations -= 1
            remaining = _active_by_organization[organization_id] - 1
            if remaining:
                _active_by_organization[organization_id] = remaining
            else:
                del _active_by_organization[organization_id]


app.add_middleware(OptimizerBodyLimitMiddleware)


def get_allowed_origins() -> List[str]:
    configured = os.getenv("CORS_ORIGINS", "")
    if configured.strip():
        return [origin.strip() for origin in configured.split(",") if origin.strip()]
    return ["http://localhost:3000", "http://localhost:5173"]


app.add_middleware(
    CORSMiddleware,
    allow_origins=get_allowed_origins(),
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Request-ID", INTERNAL_AUTH_HEADER, ORGANIZATION_HEADER],
)


@app.get("/")
async def root():
    return {
        "service": "Routing Optimization Service",
        "version": "2.0.0",
        "status": "running",
    }


@app.get("/health")
async def health_check():
    matrix_provider = os.getenv("ROUTING_MATRIX_PROVIDER", "estimated").strip().lower()
    return {
        "status": "healthy",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "releaseSha": os.getenv("RENDER_GIT_COMMIT") or os.getenv("GIT_SHA") or "unknown",
        "matrixProvider": matrix_provider,
        "matrixMode": "road_network" if matrix_provider == "osrm" else "estimated",
    }


@app.get("/health/readiness", dependencies=[Depends(require_internal_auth)])
def readiness_check():
    try:
        matrix = probe_road_matrix()
    except MatrixProviderError as exc:
        logger.warning("Road-matrix readiness probe failed: %s", exc)
        raise HTTPException(status_code=503, detail="road matrix unavailable") from exc
    return {"status": "ready", "matrixMode": matrix.mode}


@app.post("/optimize", response_model=OptimizeResponse, dependencies=[Depends(require_internal_auth), Depends(optimizer_admission)])
def optimize(request: OptimizeRequest):
    logger.info(
        "Optimizing %s stops across %s vehicles using %s objective",
        len(request.stops),
        len(request.vehicles),
        request.objective,
    )
    try:
        return solve_optimize_request(request)
    except TimeoutError as exc:
        logger.warning("Optimizer deadline exceeded")
        raise HTTPException(status_code=504, detail="route optimization timed out") from exc
    except Exception as exc:  # pragma: no cover - defensive
        logger.error("Optimizer failure: %s", exc, exc_info=True)
        raise HTTPException(status_code=500, detail="route optimization failed") from exc
