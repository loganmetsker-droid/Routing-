from __future__ import annotations

from datetime import datetime
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator


OptimizationObjective = Literal["speed", "distance", "balanced"]
MAX_OPTIMIZER_VEHICLES = 20
MAX_OPTIMIZER_STOPS = 100
MAX_OPTIMIZER_MATRIX_CELLS = 10_000


def validate_problem_size(vehicle_count: int, stop_count: int) -> None:
    """Bound the quadratic matrix before provider or OR-Tools work begins."""
    if vehicle_count > MAX_OPTIMIZER_VEHICLES:
        raise ValueError(f"optimizer accepts at most {MAX_OPTIMIZER_VEHICLES} vehicles")
    if stop_count > MAX_OPTIMIZER_STOPS:
        raise ValueError(f"optimizer accepts at most {MAX_OPTIMIZER_STOPS} stops")
    location_count = stop_count + 2 * vehicle_count
    if location_count * location_count > MAX_OPTIMIZER_MATRIX_CELLS:
        raise ValueError(
            f"optimizer accepts at most {MAX_OPTIMIZER_MATRIX_CELLS} matrix cells"
        )


def normalize_objective(value: str | None) -> OptimizationObjective:
    normalized = (value or "distance").strip().lower()
    if normalized in {"speed", "time"}:
        return "speed"
    if normalized in {"balanced", "balance", "sla"}:
        return "balanced"
    if normalized == "distance":
        return "distance"
    raise ValueError("objective must be one of: speed, distance, balanced")


class VehicleInput(BaseModel):
    id: str
    start_lat: float
    start_lng: float
    end_lat: Optional[float] = None
    end_lng: Optional[float] = None
    capacity_weight: float = 0
    capacity_volume: float = 0
    capacity_pallet_positions: int = 0
    driver_id: Optional[str] = None
    # Seconds from plan_date, so simultaneous departures retain the old contract.
    start_offset_seconds: int = Field(default=0, ge=0, le=2**31 - 1)
    max_route_minutes: int = Field(default=480, ge=0, le=2**31 - 1)


class StopInput(BaseModel):
    id: str
    pickup_id: Optional[str] = None
    lat: float
    lng: float
    service_minutes: int = 10
    tw_start: Optional[datetime] = None
    tw_end: Optional[datetime] = None
    priority: int = 3
    weight: float = 0
    volume: float = 0
    locked_vehicle_id: Optional[str] = None
    allowed_vehicle_ids: Optional[List[str]] = Field(
        default=None, max_length=MAX_OPTIMIZER_VEHICLES
    )
    pallet_positions: int = 0
    sequence_constraint: Literal["any", "first", "last"] = "any"


class OptimizeRequest(BaseModel):
    plan_date: datetime
    depot_id: Optional[str] = None
    objective: OptimizationObjective = "distance"
    vehicles: List[VehicleInput] = Field(max_length=MAX_OPTIMIZER_VEHICLES)
    stops: List[StopInput] = Field(max_length=MAX_OPTIMIZER_STOPS)

    @field_validator("objective", mode="before")
    @classmethod
    def validate_objective(cls, value: str | None) -> OptimizationObjective:
        return normalize_objective(value)

    @model_validator(mode="after")
    def validate_matrix_budget(self) -> OptimizeRequest:
        validate_problem_size(len(self.vehicles), len(self.stops))
        by_id = {stop.id: stop for stop in self.stops}
        if len(by_id) != len(self.stops):
            raise ValueError("Stop IDs must be unique")
        paired = set()
        for stop in self.stops:
            if stop.pickup_id is None:
                continue
            pickup = by_id.get(stop.pickup_id)
            if pickup is None or pickup.pickup_id is not None or pickup.id in paired:
                raise ValueError("Each delivery must reference a distinct pickup")
            paired.add(pickup.id)
        return self


class RouteStopOutput(BaseModel):
    stop_id: str
    sequence: int
    eta: Optional[datetime] = None


class RouteOutput(BaseModel):
    vehicle_id: str
    start_offset_seconds: int = 0
    ordered_stops: List[RouteStopOutput]
    total_distance_m: float
    total_duration_s: float


class OptimizationProvenance(BaseModel):
    solver: str = "google-or-tools"
    solver_version: str
    matrix_provider: str
    matrix_mode: Literal["road_network", "estimated"]
    fallback_used: bool
    solve_duration_ms: int
    coordinate_coverage_percent: float
    location_count: int


class OptimizeResponse(BaseModel):
    routes: List[RouteOutput]
    objective_used: OptimizationObjective = "distance"
    unassigned_stop_ids: List[str] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)
    unassigned_reasons: dict[str, List[str]] = Field(default_factory=dict)
    provenance: OptimizationProvenance
