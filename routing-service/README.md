# Routing Optimization Service

Python microservice using **Google OR-Tools** for vehicle routing optimization with time windows and priority constraints.

## Features

- **VRP Solver**: Traveling Salesman Problem (TSP) solver for MVP
- **Time Windows**: Respects job delivery time windows
- **Priority Handling**: Prioritizes urgent/high-priority jobs
- **Distance Calculation**: Contracted road-network matrix when hosted; Haversine estimates for local preview only
- **FastAPI**: ASGI API with blocking optimizer work isolated in bounded worker threads
- **No tenant database access**: The authenticated Nest backend supplies scoped coordinates in the request
- **Docker**: Containerized deployment

## Tech Stack

- **Python 3.11**
- **FastAPI** - Web framework
- **Google OR-Tools** - Constraint optimization solver
- **Pydantic** - Data validation
- **Uvicorn** - ASGI server

## Quick Start

### Using Docker Compose (Recommended)

```bash
# From project root
cd my-awesome-project

# Start all services (PostgreSQL, Redis, Routing Service)
docker-compose -f infrastructure/docker/docker-compose.dev.yml up -d

# Check routing service logs
docker logs routing-dispatch-routing-service-dev

# Access the API
curl http://localhost:8000/health
```

### Local Development

```bash
cd routing-service

# Create virtual environment
python -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt

# Install test dependencies
pip install -r requirements-dev.txt

# Set environment variables
# Use a separately generated secret, shared only with the backend caller.
export ROUTING_SERVICE_INTERNAL_TOKEN=your-unique-generated-secret

# Run the service
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

## API Endpoints

### Health Check
```bash
GET /health
```

`/health` is a liveness check; its `matrixMode` reflects configuration only. In hosted environments, backend readiness calls authenticated `GET /health/readiness`, which requests a two-point table from the configured OSRM provider and returns 503 if it cannot obtain a valid road matrix. Set `ROUTING_MATRIX_PROBE_COORDINATES` to two distinct, road-reachable points within the contracted provider's coverage as `lat,lng;lat,lng` (for example, `39.1000,-94.5000;39.1100,-94.5100`). These are fixed synthetic probe locations, not customer route data. Missing or invalid probe points keep hosted backend readiness red. The endpoint uses `ROUTING_SERVICE_INTERNAL_TOKEN`; do not make the token public.

### Assisted-pilot optimizer capacity

`/optimize` requires the internal service token in every environment; the service refuses startup without one. Hosted optimization also requires `X-Trovan-Organization-Id`, supplied by the backend from the scoped customer organization. The optimizer does not read customer tables: Nest supplies scoped coordinates and constraints in the request. The former database-backed `/route` and `/route/global` endpoints are removed. Authenticated health/readiness does not require an organization header.

Requests are rejected rather than truncated if they exceed 20 vehicles, 100 stops, or 10,000 matrix cells, where matrix locations are `stops + 2 × vehicles`. The documented dispatch worker batch of 50 jobs and 10 vehicles fits the budget. Python returns HTTP 422 for an oversized request; direct backend route creation returns HTTP 400. Planner draft generation may instead show a review-only fallback, which cannot be published without verified road-network evidence.

The one-process hosted service admits at most two simultaneous optimizations and one per organization. Excess work receives HTTP 429 with `Retry-After: 2`; the backend does not automatically retry it. Blocking matrix and OR-Tools calls run in FastAPI's threadpool so liveness remains responsive. Matrix and solver work share a 20-second cooperative budget, with at most 10 seconds for OR-Tools search. Provider read timeouts are inactivity timeouts, not a hard wall-clock cancellation; monitor overlong calls and validate representative workloads in hosted staging. These admission counts are process-local if the service is later scaled to multiple workers or instances.

### Optimize Route

The supported endpoint is `POST /optimize`. It accepts coordinates and constraints, not database identifiers to look up.

```bash
curl -X POST http://localhost:8000/optimize \
  -H "Content-Type: application/json" \
  -H "X-Routing-Service-Token: ${ROUTING_SERVICE_INTERNAL_TOKEN}" \
  -H "X-Trovan-Organization-Id: <customer organization UUID>" \
  -d '{
    "plan_date": "2030-01-01T09:00:00Z",
    "objective": "distance",
    "vehicles": [{
      "id": "vehicle-1",
      "start_lat": 39.7392,
      "start_lng": -104.9903,
      "capacity_weight": 100,
      "capacity_volume": 100
    }],
    "stops": [{
      "id": "stop-1",
      "lat": 39.7480,
      "lng": -104.9800,
      "service_minutes": 10
    }]
  }'
```

A successful response follows `OptimizeResponse` in `app/schemas.py` and includes route assignments, unassigned stops, and matrix/solver provenance. Estimated local results are review-only, not publishable road-network evidence.

## How It Works

### 1. Scoped Input
- The authenticated Nest API reads customer records and sends only the scoped vehicle/stop coordinates and constraints needed for optimization.
- The routing service validates coordinates, time windows and priority constraints without a customer-database connection.

### 2. OR-Tools Optimization
- Uses the configured road-network distance/time matrix when hosted; the local estimated provider uses Haversine and produces review-only evidence
- Sets up VRP model with:
  - **Distance callback**: Calculates cost between locations
  - **Time dimension**: Enforces time window constraints
  - **Priority penalties**: Soft constraints for job priority
- Runs **Guided Local Search** metaheuristic (10-second limit)

### 3. Solution Extraction
- Extracts optimized job sequence
- Calculates estimated arrival times
- Returns ordered route with timing and distance metrics

## Algorithm Details

### VRP Configuration
- **Strategy**: First Solution: PATH_CHEAPEST_ARC
- **Metaheuristic**: Guided Local Search
- **Time Limit**: 10 seconds
- **Constraints**: Hard time windows, soft priority constraints

### Distance Calculation
The local preview provider uses great-circle distance estimates, not road-network travel:
```
a = sin²(Δlat/2) + cos(lat1) × cos(lat2) × sin²(Δlon/2)
c = 2 × atan2(√a, √(1−a))
distance = R × c
```
Where R = 6371 km (Earth's radius)

### Priority Mapping
- Urgent: 1 (highest priority)
- High: 2
- Normal: 3
- Low: 4 (lowest priority)

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8000` | Service port |
| `LOG_LEVEL` | `INFO` | Logging level |

## Development

### Project Structure
```
routing-service/
├── app/
│   ├── __init__.py
│   ├── main.py          # FastAPI application
│   ├── schemas.py       # Optimizer input and response contracts
│   ├── matrix.py        # Road-network matrix provider
│   └── solver.py        # OR-Tools VRP solver
├── Dockerfile
├── requirements.txt
├── requirements-dev.txt
├── .env.example
└── README.md
```

### Running Tests
```bash
pip install -r requirements-dev.txt
pytest tests/
```

### API Documentation
Once the service is running, visit:
- **Swagger UI**: http://localhost:8000/docs
- **ReDoc**: http://localhost:8000/redoc

## Integration with NestJS Backend

The NestJS backend calls `/optimize` with a tenant-scoped vehicle/stop body, `X-Routing-Service-Token`, and `X-Trovan-Organization-Id`. Database-backed optimizer routes are not registered.

## Troubleshooting

### Common Issues

**1. "No solution found"**
- Check time windows are feasible
- Ensure vehicle location is set
- Verify job locations exist

**2. Import errors**
- Reinstall dependencies: `pip install -r requirements.txt`
- Check Python version: `python --version` (should be 3.11+)

## License

MIT
