"""Per-vehicle shift clocks tested with OR-Tools and deterministic travel times."""

import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from app.matrix import MatrixResult
from app.schemas import OptimizeRequest
from app.solver import solve_optimize_request


EPOCH = datetime(2030, 1, 2, 14, tzinfo=timezone.utc)


def vehicle(name, **limits):
    return {"id": name, "start_lat": 39.1, "start_lng": -94.5,
            "max_route_minutes": 30, **limits}


def stop(name, vehicle_id, **timing):
    return {"id": name, "lat": 39.2, "lng": -94.5, "service_minutes": 5,
            "allowed_vehicle_ids": [vehicle_id], **timing}


def five_minute_trips(locations, **_):
    # Collocated depots are zero apart; every trip to/from the customer takes 5m.
    seconds = [[0 if a == b else 300 for b in locations] for a in locations]
    return MatrixResult(seconds, seconds, "unit-fixture", "estimated", True)


def solve(vehicles, stops):
    request = OptimizeRequest(plan_date=EPOCH, vehicles=vehicles, stops=stops)
    with patch("app.solver.resolve_route_matrices", five_minute_trips), \
            patch("app.solver.MAX_SOLVER_SEARCH_SECONDS", 0.5):
        return solve_optimize_request(request)


class ShiftWindowTest(unittest.TestCase):
    def test_split_shifts_use_absolute_stop_times_but_elapsed_route_durations(self):
        result = solve(
            [vehicle("early"), vehicle("later", start_offset_seconds=4 * 3600)],
            [stop("morning", "early"),
             stop("afternoon", "later", tw_start=EPOCH + timedelta(hours=4))],
        )
        self.assertEqual(result.unassigned_stop_ids, [])
        for route in result.routes:
            offset = 0 if route.vehicle_id == "early" else 4 * 3600
            self.assertEqual(route.start_offset_seconds, offset)
            self.assertEqual(route.total_duration_s, 15 * 60)
            self.assertEqual(len(route.ordered_stops), 1)
            self.assertEqual(route.ordered_stops[0].eta, EPOCH + timedelta(seconds=offset + 300))
        self.assertEqual({r.vehicle_id for r in result.routes}, {"early", "later"})
        self.assertTrue(result.provenance.fallback_used)  # scheduling isn't road evidence

    def test_cannot_arrive_before_shift_or_return_after_shift(self):
        result = solve(
            [vehicle("short", start_offset_seconds=7200, max_route_minutes=14),
             vehicle("full", max_route_minutes=15)],
            [stop("cannot-return", "short"),
             stop("before-start", "short", tw_end=EPOCH + timedelta(hours=1)),
             stop("just-fits", "full")],
        )
        self.assertCountEqual(result.unassigned_stop_ids, ["cannot-return", "before-start"])
        full = next(r for r in result.routes if r.vehicle_id == "full")
        self.assertEqual([s.stop_id for s in full.ordered_stops], ["just-fits"])
        self.assertEqual(full.total_duration_s, 900)

    def test_past_and_future_windows_do_not_block_other_jobs(self):
        result = solve(
            [vehicle("a")],
            [stop("expired", "a", tw_end=EPOCH - timedelta(hours=1)),
             stop("tomorrow", "a", tw_start=EPOCH + timedelta(days=1)),
             stop("open", "a")],
        )
        self.assertCountEqual(result.unassigned_stop_ids, ["expired", "tomorrow"])
        self.assertEqual([s.stop_id for s in result.routes[0].ordered_stops], ["open"])

    def test_same_vehicle_cannot_start_early_for_an_appointment(self):
        result = solve(
            [vehicle("morning"), vehicle("afternoon", start_offset_seconds=4 * 3600)],
            [stop("wrong-shift", "afternoon", tw_end=EPOCH + timedelta(minutes=10)),
             stop("right-shift", "afternoon", tw_start=EPOCH + timedelta(hours=4))],
        )
        self.assertEqual(result.unassigned_stop_ids, ["wrong-shift"])
        afternoon = next(r for r in result.routes if r.vehicle_id == "afternoon")
        self.assertEqual([s.stop_id for s in afternoon.ordered_stops], ["right-shift"])
