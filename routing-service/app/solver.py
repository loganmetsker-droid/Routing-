"""Google OR-Tools VRP solver for route optimization."""

from __future__ import annotations

import math
import os
import time
from datetime import datetime, timedelta
from typing import Any, Dict, List, Tuple

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from app.matrix import (
    LatLng,
    MatrixProviderError,
    MatrixResult,
    build_estimated_matrices,
    calculate_distance_km,
    resolve_route_matrices,
)

MAX_OPTIMIZER_TOTAL_SECONDS = 20.0
MAX_SOLVER_SEARCH_SECONDS = 10.0

from app.schemas import (
    OptimizeRequest,
    OptimizeResponse,
    OptimizationObjective,
    RouteOutput,
    RouteStopOutput,
    normalize_objective,
)


def calculate_distance(loc1: LatLng, loc2: LatLng) -> float:
    return calculate_distance_km(loc1, loc2)


def create_distance_matrix(locations: List[LatLng]) -> List[List[int]]:
    return build_estimated_matrices(locations).distance_m


def build_time_matrix(locations: List[LatLng]) -> List[List[int]]:
    return build_estimated_matrices(locations).duration_s


def _provenance(matrix: MatrixResult, started_at: float, location_count: int):
    return {
        "solver_version": os.getenv("TROVAN_SOLVER_VERSION", "ortools-v2"),
        "matrix_provider": matrix.provider,
        "matrix_mode": matrix.mode,
        "fallback_used": matrix.fallback_used,
        "solve_duration_ms": max(0, int((time.perf_counter() - started_at) * 1000)),
        "coordinate_coverage_percent": 100.0,
        "location_count": location_count,
    }


def create_time_callback(manager, time_matrix, service_seconds):
    def time_callback(from_index, to_index):
        from_node = manager.IndexToNode(from_index)
        to_node = manager.IndexToNode(to_index)
        travel = time_matrix[from_node][to_node]
        service = service_seconds[from_node]
        return travel + service

    return time_callback


def disjunction_penalty(priority: int, objective: OptimizationObjective) -> int:
    base = {
        1: 100_000_000,
        2: 50_000_000,
        3: 10_000_000,
        4: 5_000_000,
    }.get(priority, 10_000_000)
    if objective != "balanced":
        return base
    if priority == 1:
        return int(base * 2.5)
    if priority == 2:
        return int(base * 1.75)
    return base


def solve_optimize_request(request: OptimizeRequest) -> OptimizeResponse:
    started_at = time.perf_counter()
    deadline = started_at + MAX_OPTIMIZER_TOTAL_SECONDS
    objective = normalize_objective(request.objective)
    empty_matrix = build_estimated_matrices([])

    if not request.vehicles:
        return OptimizeResponse(
            routes=[],
            objective_used=objective,
            unassigned_stop_ids=[stop.id for stop in request.stops],
            warnings=["No vehicles were provided."],
            provenance=_provenance(empty_matrix, started_at, 0),
        )

    if not request.stops:
        return OptimizeResponse(
            routes=[],
            objective_used=objective,
            unassigned_stop_ids=[],
            warnings=[],
            provenance=_provenance(empty_matrix, started_at, 0),
        )

    num_vehicles = len(request.vehicles)
    num_stops = len(request.stops)

    start_locations = [
        (vehicle.start_lat, vehicle.start_lng) for vehicle in request.vehicles
    ]
    end_locations = [
        (
            vehicle.end_lat if vehicle.end_lat is not None else vehicle.start_lat,
            vehicle.end_lng if vehicle.end_lng is not None else vehicle.start_lng,
        )
        for vehicle in request.vehicles
    ]
    stop_locations = [(stop.lat, stop.lng) for stop in request.stops]
    locations = start_locations + stop_locations + end_locations

    starts = list(range(num_vehicles))
    ends = [num_vehicles + num_stops + idx for idx in range(num_vehicles)]

    manager = pywrapcp.RoutingIndexManager(
        len(locations),
        num_vehicles,
        starts,
        ends,
    )
    routing = pywrapcp.RoutingModel(manager)

    remaining_seconds = deadline - time.perf_counter()
    if remaining_seconds <= 0:
        raise TimeoutError("optimizer deadline exceeded")
    try:
        matrix_result = resolve_route_matrices(
            locations, max_wait_seconds=remaining_seconds
        )
    except MatrixProviderError as exc:
        if time.perf_counter() >= deadline:
            raise TimeoutError("optimizer deadline exceeded") from exc
        raise
    if time.perf_counter() >= deadline:
        raise TimeoutError("optimizer deadline exceeded")
    distance_matrix = matrix_result.distance_m
    time_matrix = matrix_result.duration_s
    service_seconds = [0] * len(locations)
    weight_values = [0] * len(locations)
    demand_values = [0] * len(locations)
    pallet_position_values = [0] * len(locations)

    for stop_idx, stop in enumerate(request.stops):
        node_idx = num_vehicles + stop_idx
        service_seconds[node_idx] = max(0, int(stop.service_minutes * 60))
        weight_values[node_idx] = max(0, int(stop.weight * 100))
        demand_values[node_idx] = max(0, int(stop.volume * 100))
        pallet_position_values[node_idx] = max(0, int(stop.pallet_positions))

    def distance_callback(from_index, to_index):
        from_node = manager.IndexToNode(from_index)
        to_node = manager.IndexToNode(to_index)
        return distance_matrix[from_node][to_node]

    distance_callback_index = routing.RegisterTransitCallback(distance_callback)
    time_callback_index = routing.RegisterTransitCallback(
        create_time_callback(manager, time_matrix, service_seconds)
    )

    if objective == "distance":
        routing.SetArcCostEvaluatorOfAllVehicles(distance_callback_index)
    else:
        routing.SetArcCostEvaluatorOfAllVehicles(time_callback_index)

    shift_ends = [
        vehicle.start_offset_seconds + 60 * vehicle.max_route_minutes
        for vehicle in request.vehicles
    ]
    horizon = max(shift_ends)
    routing.AddDimension(
        time_callback_index,
        3600,
        horizon,
        False,  # fix each start to its own scheduled departure below
        "Time",
    )
    time_dimension = routing.GetDimensionOrDie("Time")

    routing.AddDimension(
        distance_callback_index,
        0,
        max(
            1,
            sum(max(row) for row in distance_matrix) if distance_matrix else 1,
        ),
        True,
        "Distance",
    )
    distance_dimension = routing.GetDimensionOrDie("Distance")

    for vehicle_idx, vehicle in enumerate(request.vehicles):
        time_dimension.CumulVar(routing.Start(vehicle_idx)).SetValue(
            vehicle.start_offset_seconds
        )
        time_dimension.CumulVar(routing.End(vehicle_idx)).SetMax(shift_ends[vehicle_idx])

    if objective == "speed":
        time_dimension.SetGlobalSpanCostCoefficient(20)
    elif objective == "balanced":
        time_dimension.SetGlobalSpanCostCoefficient(120)
        distance_dimension.SetGlobalSpanCostCoefficient(3)
        for vehicle_idx in range(num_vehicles):
            routing.AddVariableMinimizedByFinalizer(
                time_dimension.CumulVar(routing.End(vehicle_idx))
            )
            routing.AddVariableMinimizedByFinalizer(
                distance_dimension.CumulVar(routing.End(vehicle_idx))
            )

    def demand_callback(from_index):
        from_node = manager.IndexToNode(from_index)
        return demand_values[from_node]

    demand_callback_index = routing.RegisterUnaryTransitCallback(demand_callback)
    routing.AddDimensionWithVehicleCapacity(
        demand_callback_index,
        0,
        [max(0, int(vehicle.capacity_volume * 100)) for vehicle in request.vehicles],
        True,
        "Capacity",
    )

    def weight_callback(from_index):
        from_node = manager.IndexToNode(from_index)
        return weight_values[from_node]

    weight_callback_index = routing.RegisterUnaryTransitCallback(weight_callback)
    routing.AddDimensionWithVehicleCapacity(
        weight_callback_index,
        0,
        [max(0, int(vehicle.capacity_weight * 100)) for vehicle in request.vehicles],
        True,
        "Weight",
    )

    def pallet_position_callback(from_index):
        from_node = manager.IndexToNode(from_index)
        return pallet_position_values[from_node]

    pallet_position_callback_index = routing.RegisterUnaryTransitCallback(
        pallet_position_callback
    )
    routing.AddDimensionWithVehicleCapacity(
        pallet_position_callback_index,
        0,
        [
            max(0, int(vehicle.capacity_pallet_positions))
            if vehicle.capacity_pallet_positions > 0
            else max(1, sum(pallet_position_values))
            for vehicle in request.vehicles
        ],
        True,
        "PalletPositions",
    )

    routing.AddConstantDimension(
        1,
        max(1, num_stops + 1),
        True,
        "StopSequence",
    )
    stop_sequence_dimension = routing.GetDimensionOrDie("StopSequence")

    planning_epoch = request.plan_date
    for stop_idx, stop in enumerate(request.stops):
        index = manager.NodeToIndex(num_vehicles + stop_idx)
        start_window = (
            math.ceil((stop.tw_start - planning_epoch).total_seconds())
            if stop.tw_start
            else 0
        )
        end_window = (
            math.floor((stop.tw_end - planning_epoch).total_seconds())
            if stop.tw_end
            else horizon
        )
        lower, upper = max(0, start_window), min(horizon, end_window)
        if lower > upper:
            # A wholly missed/out-of-horizon window makes this optional stop
            # unserviceable, not the entire constraint model unsatisfiable.
            routing.solver().Add(routing.ActiveVar(index) == 0)
        else:
            time_dimension.CumulVar(index).SetRange(lower, upper)

        penalty = disjunction_penalty(stop.priority, objective)
        routing.AddDisjunction([index], penalty)

        has_explicit_vehicle_eligibility = stop.allowed_vehicle_ids is not None
        allowed_vehicle_ids = list(stop.allowed_vehicle_ids or [])
        if stop.locked_vehicle_id:
            has_explicit_vehicle_eligibility = True
            allowed_vehicle_ids = (
                [stop.locked_vehicle_id]
                if stop.allowed_vehicle_ids is None
                or stop.locked_vehicle_id in stop.allowed_vehicle_ids
                else []
            )
        if has_explicit_vehicle_eligibility and not allowed_vehicle_ids:
            routing.solver().Add(routing.ActiveVar(index) == 0)
        elif allowed_vehicle_ids:
            allowed_vehicle_indexes = [
                vehicle_idx
                for vehicle_idx, vehicle in enumerate(request.vehicles)
                if vehicle.id in allowed_vehicle_ids
            ]
            if allowed_vehicle_indexes:
                routing.SetAllowedVehiclesForIndex(allowed_vehicle_indexes, index)
            else:
                routing.solver().Add(routing.ActiveVar(index) == 0)
        if stop.sequence_constraint == "first":
            stop_sequence_dimension.CumulVar(index).SetValue(1)
        elif stop.sequence_constraint == "last":
            candidate_vehicle_indexes = [
                vehicle_idx
                for vehicle_idx, vehicle in enumerate(request.vehicles)
                if not allowed_vehicle_ids or vehicle.id in allowed_vehicle_ids
            ]
            end_matches = [
                routing.solver().IsEqualCstVar(
                    routing.NextVar(index), routing.End(vehicle_idx)
                )
                for vehicle_idx in candidate_vehicle_indexes
            ]
            if end_matches:
                routing.solver().Add(
                    routing.solver().Sum(end_matches) == routing.ActiveVar(index)
                )

    indices = {
        stop.id: manager.NodeToIndex(num_vehicles + i)
        for i, stop in enumerate(request.stops)
    }
    for delivery in request.stops:
        if delivery.pickup_id is None:
            continue
        pickup, drop = indices[delivery.pickup_id], indices[delivery.id]
        routing.AddPickupAndDelivery(pickup, drop)
        routing.solver().Add(routing.VehicleVar(pickup) == routing.VehicleVar(drop))
        routing.solver().Add(routing.ActiveVar(pickup) == routing.ActiveVar(drop))
        # Strict precedence even for colocated stops, without forcing a dropped pair.
        routing.solver().Add(
            stop_sequence_dimension.CumulVar(pickup) + routing.ActiveVar(pickup)
            <= stop_sequence_dimension.CumulVar(drop)
        )

    search_parameters = pywrapcp.DefaultRoutingSearchParameters()
    search_parameters.first_solution_strategy = (
        routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    )
    search_parameters.local_search_metaheuristic = (
        routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    )
    remaining_ms = int((deadline - time.perf_counter()) * 1000)
    if remaining_ms <= 0:
        raise TimeoutError("optimizer deadline exceeded")
    search_parameters.time_limit.FromMilliseconds(
        min(int(MAX_SOLVER_SEARCH_SECONDS * 1000), remaining_ms)
    )

    solution = routing.SolveWithParameters(search_parameters)
    if not solution:
        return OptimizeResponse(
            routes=[],
            objective_used=objective,
            unassigned_stop_ids=[stop.id for stop in request.stops],
            warnings=["No feasible solution found."],
            provenance=_provenance(matrix_result, started_at, len(locations)),
        )

    assigned_stop_ids: set[str] = set()
    routes: List[RouteOutput] = []

    for vehicle_idx, vehicle in enumerate(request.vehicles):
        ordered_stops: List[RouteStopOutput] = []
        index = routing.Start(vehicle_idx)
        total_distance_m = 0

        while not routing.IsEnd(index):
            node_index = manager.IndexToNode(index)
            previous_index = index
            next_index = solution.Value(routing.NextVar(index))

            if num_vehicles <= node_index < num_vehicles + num_stops:
                stop_idx = node_index - num_vehicles
                stop = request.stops[stop_idx]
                eta_seconds = solution.Value(time_dimension.CumulVar(index))
                ordered_stops.append(
                    RouteStopOutput(
                        stop_id=stop.id,
                        sequence=len(ordered_stops) + 1,
                        eta=planning_epoch + timedelta(seconds=eta_seconds),
                    )
                )
                assigned_stop_ids.add(stop.id)

            total_distance_m += distance_matrix[manager.IndexToNode(previous_index)][
                manager.IndexToNode(next_index)
            ]
            index = next_index

        start_offset = solution.Value(time_dimension.CumulVar(routing.Start(vehicle_idx)))
        total_duration_s = solution.Value(time_dimension.CumulVar(routing.End(vehicle_idx))) - start_offset
        routes.append(
            RouteOutput(
                vehicle_id=vehicle.id,
                start_offset_seconds=start_offset,
                ordered_stops=ordered_stops,
                total_distance_m=float(total_distance_m),
                total_duration_s=float(total_duration_s),
            )
        )

    unassigned_stop_ids = [
        stop.id for stop in request.stops if stop.id not in assigned_stop_ids
    ]
    warnings = [matrix_result.warning] if matrix_result.warning else []
    unassigned_reasons: Dict[str, List[str]] = {}
    if unassigned_stop_ids:
        warnings.append(
            f"{len(unassigned_stop_ids)} stop(s) could not be assigned within current constraints."
        )
        stop_by_id = {stop.id: stop for stop in request.stops}
        vehicle_ids = {vehicle.id for vehicle in request.vehicles}
        for stop_id in unassigned_stop_ids:
            stop = stop_by_id[stop_id]
            reasons: List[str] = []
            if stop.allowed_vehicle_ids is not None and not (
                set(stop.allowed_vehicle_ids) & vehicle_ids
            ):
                reasons.append("NO_ELIGIBLE_VEHICLE")
            if stop.pallet_positions > 0 and all(
                vehicle.capacity_pallet_positions > 0
                and stop.pallet_positions > vehicle.capacity_pallet_positions
                for vehicle in request.vehicles
            ):
                reasons.append("PALLET_POSITIONS_EXCEEDED")
            if stop.sequence_constraint in {"first", "last"}:
                reasons.append("STOP_SEQUENCE_CONSTRAINT")
            unassigned_reasons[stop_id] = reasons or ["NO_FEASIBLE_ROUTE"]

    return OptimizeResponse(
        routes=routes,
        objective_used=objective,
        unassigned_stop_ids=unassigned_stop_ids,
        warnings=warnings,
        unassigned_reasons=unassigned_reasons,
        provenance=_provenance(matrix_result, started_at, len(locations)),
    )


def solve_vrp(
    vehicle_locations: List[Tuple[float, float]],
    vehicle_ids: List[str],
    vehicle_capacities: List[float],
    job_locations: List[Tuple[float, float]],
    job_ids: List[str],
    time_windows: List[Tuple[datetime, datetime]],
    priorities: List[int],
    job_volumes: List[float],
) -> Dict[str, Any]:
    request = OptimizeRequest(
        plan_date=min((window[0] for window in time_windows), default=datetime.utcnow()),
        vehicles=[
            {
                "id": vehicle_id,
                "start_lat": vehicle_locations[idx][0],
                "start_lng": vehicle_locations[idx][1],
                "capacity_volume": vehicle_capacities[idx],
                "max_route_minutes": 480,
            }
            for idx, vehicle_id in enumerate(vehicle_ids)
        ],
        stops=[
            {
                "id": job_ids[idx],
                "lat": job_locations[idx][0],
                "lng": job_locations[idx][1],
                "service_minutes": 10,
                "tw_start": time_windows[idx][0],
                "tw_end": time_windows[idx][1],
                "priority": priorities[idx],
                "volume": job_volumes[idx],
            }
            for idx in range(len(job_ids))
        ],
    )

    result = solve_optimize_request(request)
    routes: Dict[str, Any] = {}
    stop_lookup = {stop.id: stop for stop in request.stops}
    for route in result.routes:
        ordered = []
        for stop in route.ordered_stops:
            stop_input = stop_lookup[stop.stop_id]
            ordered.append(
                {
                    "job_id": stop.stop_id,
                    "sequence": stop.sequence,
                    "location": {
                        "latitude": stop_input.lat,
                        "longitude": stop_input.lng,
                    },
                    "estimated_arrival": stop.eta.isoformat() if stop.eta else None,
                    "time_window_start": stop_input.tw_start.isoformat()
                    if stop_input.tw_start
                    else None,
                    "time_window_end": stop_input.tw_end.isoformat()
                    if stop_input.tw_end
                    else None,
                    "priority": stop_input.priority,
                    "volume": stop_input.volume,
                }
            )
        routes[route.vehicle_id] = {
            "route": ordered,
            "total_distance_km": round(route.total_distance_m / 1000, 2),
            "total_duration_minutes": round(route.total_duration_s / 60, 2),
            "num_jobs": len(ordered),
            "vehicle_start_location": {
                "latitude": request.vehicles[vehicle_ids.index(route.vehicle_id)].start_lat,
                "longitude": request.vehicles[vehicle_ids.index(route.vehicle_id)].start_lng,
            },
        }

    return {
        "success": True,
        "routes": routes,
        "unassigned_jobs": result.unassigned_stop_ids,
        "warnings": result.warnings,
    }
