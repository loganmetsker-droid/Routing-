import unittest
from datetime import datetime

from app.schemas import OptimizeRequest
from app.solver import solve_optimize_request


class VehicleEligibilityRegressionTest(unittest.TestCase):
    def test_ineligible_or_missing_locked_vehicle_never_becomes_unrestricted(self):
        for restriction in [
            {"allowed_vehicle_ids": ["missing"]},
            {"locked_vehicle_id": "missing"},
            {"locked_vehicle_id": "available", "allowed_vehicle_ids": []},
            {"locked_vehicle_id": "available", "allowed_vehicle_ids": ["other"]},
        ]:
            with self.subTest(restriction=restriction):
                request = OptimizeRequest(
                    plan_date=datetime(2026, 9, 5, 8),
                    vehicles=[{"id": "available", "start_lat": 39.1, "start_lng": -94.5,
                               "capacity_volume": 10, "capacity_weight": 1000}],
                    stops=[{"id": "restricted", "lat": 39.1, "lng": -94.5,
                            "volume": 1, "weight": 1, **restriction}],
                )
                result = solve_optimize_request(request)
                self.assertEqual(result.unassigned_stop_ids, ["restricted"])
                self.assertFalse(any(route.ordered_stops for route in result.routes))

    def test_valid_lock_and_allowlist_intersection_preserves_assignment(self):
        request = OptimizeRequest(
            plan_date=datetime(2026, 9, 5, 8),
            vehicles=[{"id": "available", "start_lat": 39.1, "start_lng": -94.5,
                       "capacity_volume": 10, "capacity_weight": 1000}],
            stops=[{"id": "allowed", "lat": 39.1, "lng": -94.5, "volume": 1,
                    "locked_vehicle_id": "available", "allowed_vehicle_ids": ["available"]}],
        )
        result = solve_optimize_request(request)
        self.assertEqual(result.unassigned_stop_ids, [])
        self.assertEqual(result.routes[0].ordered_stops[0].stop_id, "allowed")
