# Local Kansas City road-network sizing

This is a **synthetic staging fixture**, not proof of coverage or capacity for a fleet. It exercises the same Kansas City coordinates already used by the release optimizer smoke, and adds a 100-point table and a 24-stop, four-vehicle solve. No nonlocal endpoint or customer coordinates are accepted by the test runner. Nothing here provisions or deploys Render.

## Pin the inputs

The two dated public extracts are from [Geofabrik](https://download.geofabrik.de/north-america/us/missouri/index.html). They contain OpenStreetMap data © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright). Preserve that attribution, the source receipt and license obligations; do not publish the graph until the distribution terms have been reviewed.

| Input | SHA-256 |
| --- | --- |
| [Missouri 261120](https://download.geofabrik.de/north-america/us/missouri/missouri-261120.osm.pbf) | `f2c3ab63ebd32a16e0d904a9f44365f685fe79549a1ef0e4c37c6b9cdfc19ef9` |
| [Kansas 261120](https://download.geofabrik.de/north-america/us/kansas/kansas-261120.osm.pbf) | `f0e2cf84260736376ef08a361e4381bcd193d0cd1dd2d0b7cb84341a87173e6b` |
| Combined metro extract | `486de5cfad2e0d20a1f5738301b4286db4a84ae7df27753ed324116d839203c6` |

Verify the input hashes before clipping. In a disposable build environment with Osmium 1.18.0, use the complete-ways strategy on both sources so the synthetic region crosses the state line. From a new local scratch directory with the verified downloads:

```sh
osmium extract --strategy complete_ways --bbox=-94.90,38.86,-94.30,39.43 \
  -o mo-kc.osm.pbf missouri-261120.osm.pbf
osmium extract --strategy complete_ways --bbox=-94.90,38.86,-94.30,39.43 \
  -o ks-kc.osm.pbf kansas-261120.osm.pbf
mkdir image-context
osmium merge mo-kc.osm.pbf ks-kc.osm.pbf -o image-context/graph.osm.pbf
shasum -a 256 image-context/graph.osm.pbf
```

Keep extraction and contraction off the serving instance. The metro clipping run needed more than 1 GiB. Use only the clipped PBF as the Docker build context and pass the independently recorded checksum. The Dockerfile checks the digest before preparing the Contraction Hierarchies graph with the reviewed Linux/amd64 OSRM v6.0.0 manifest. The small runtime runs as non-root and contains the prepared graph, not the input PBF. No graph or fixture evidence belongs in the release's tracked source.

## Reproduce the local fit check

Run from the repository root, with `ROAD_CONTEXT` pointing to the new absolute `image-context` directory:

```sh
docker build --platform linux/amd64 --network none \
  -f infrastructure/osrm-staging/Dockerfile \
  --build-arg OSM_EXTRACT_SHA256=486de5cfad2e0d20a1f5738301b4286db4a84ae7df27753ed324116d839203c6 \
  -t trovan-osrm-kc-sizing:20261121 "$ROAD_CONTEXT"
docker build --platform linux/amd64 -t trovan-optimizer-sizing:20261121 routing-service
bash scripts/run-stage-road-fit.sh trovan-osrm-kc-sizing:20261121 trovan-optimizer-sizing:20261121 "$LOCAL_NODE_24_IMAGE"
```

Set `LOCAL_NODE_24_IMAGE` to an existing, trusted Linux/amd64 image with Node 24, such as the checked local backend image. The runner does not start its app entry point. It runs only the probe in that image, sharing a private network namespace with the two disposable services. There are no published ports or external egress. Each service is constrained to half a CPU and 512 MiB with no swap. The test requires authenticated optimizer readiness, rejection of a solve with no organization, real distance and travel time for all tested distinct pairs, road-network/no-fallback provenance and exactly-once stop coverage. It checks cgroup peak memory and OOM events under these loads and requires at least 10% memory headroom. It stops only the service containers it creates and removes only their temporary network; it leaves the local images and source extracts intact.

The November 21 local AMD64 run peaked at **164.4 MiB for OSRM** and **92.9 MiB for the optimizer**, with no OOM kills. The 100-point table took 77 ms, and the 24-stop solve took 10.0 s and assigned all stops. These are single-run local measurements, not latency targets or hosted benchmarks.

### Use the already-reviewed images for the browser route-day

The final sizing receipt (November 21 2026, 17:13:20 UTC) identified **image/config IDs** in argument order. These are not registry manifest digests, tags or proof of what a different host has installed.

| Component | Reviewed local image ID |
| --- | --- |
| Prepared Kansas City OSRM | `sha256:9511aa757937f2f478c6e86a5e0ef7eb903f561ad71557561a6158408dbcc5f1` |
| Optimizer | `sha256:5322f441f7a1f68baecd84a8bf97fd7763e83f636cf41bcb05bd366d685e9c54` |

On a **local** Docker daemon with those exact existing images:

```sh
node scripts/with-first-fleet-road-fixture.mjs
```

The command is a preflight, not a fleet dispatch. The helper starts only these two images after checking their IDs, platform, road fixture role and extract-digest label. OSRM has no external network; the optimizer shares its network namespace. The host receives only ephemeral loopback access through the local Docker CLI, not published container ports. The helper exercises the authenticated readiness, real OSRM table and exact-stop road-plan tests before handing the optimizer URL and disposable token to its callback. It stops only resources owned by that invocation. Do not print or save the token.

The graph check compares the input extract digest label on the immutable image; the original PBF is not in the runtime. A missing daemon, absent image, substituted tag/ID, failed plan or missing positive proof **blocks** the route-day. Do not pull another image, rebuild from a different graph, point at a public router or use an estimated result to clear this gate. The dated sizing receipt is not evidence that the helper or today's fleet dispatch ran against the real graph.

Do not generalize the result to an actual fleet's area, larger load, live traffic or truck restrictions. Before any real route publication, verify the fleet's graph coverage and how far an input may snap to a road; the fixture's car profile and rectangular map extract do not establish either.

## Local API, queue and connector sizing

**Recovering the reviewed images without changing another service:** on the original sizing machine, inspect the two `reviewedRoad` image IDs from `scripts/with-first-fleet-road-fixture.mjs` with `docker image inspect`. If both match, the artifact owner can use `docker image save --output trovan-road-reviewed.tar <exact-road-image-id> <exact-optimizer-image-id>` and record `shasum -a 256 trovan-road-reviewed.tar`. Transfer the archive privately and verify the digest on receipt. Load it only into an explicitly selected **disposable local** Docker engine, check both image IDs again and run the full planning rehearsal with `--road`. An archive hash or successful load is not a passing route rehearsal. If the original daemon is simply stopped, first inspect its existing images when the owner can start it safely; do not boot a shared engine under a no-unrelated-restarts restriction, contact a registry, or treat a new road dataset as equivalent.

To verify the two-phase staging image rather than the standalone sizing supervisor:

~~~sh
docker build --platform linux/amd64 --build-arg TROVAN_IMAGE_MODE=staging \
  -f backend/Dockerfile.render -t trovan-stage-api:local .
bash scripts/run-stage-api-fit.sh --packaged trovan-stage-api:local \
  "$LOCAL_OSRM_IMAGE" "$LOCAL_OPTIMIZER_IMAGE" "$LOCAL_POSTGIS_IMAGE" "$LOCAL_REDIS_IMAGE"
~~~

The build verifies the pinned connector. The fixture starts the packaged default against an empty TLS database and checks the read-only receipt, private liveness, HTTP 503 readiness, no authentication routes, and no connector listener even with a synthetic token present. It verifies the packaged read-only migration plan and denial for a mismatched role, then stops bootstrap and exercises the packaged serving phase locally. The database has no app tables or new extensions afterward. This check neither applies migrations nor authorizes a hosted rollout.

The callback relay is also absent in bootstrap. In the packaged serving phase it denies general app traffic and invalid credentials at the three handler routes, and passes a valid synthetic WorkOS event of a type that the application intentionally ignores. This proves exact-byte signature verification without test schema writes. Actual Cloudflare ingress and provider deliveries remain unverified.

Use local, trusted Linux/amd64 builds of the backend and the two road services, plus local PostGIS 15 and Redis 7 images. Obtain the Linux/amd64 binary from the [cloudflared 2026.11.1 release](https://github.com/cloudflare/cloudflared/releases/tag/2026.11.1), verify the published SHA-256 and make it executable. The runner verifies the pin again. Do not provide provider keys or a remote Docker socket.

~~~sh
bash scripts/run-stage-api-fit.sh "$LOCAL_API_IMAGE" "$LOCAL_OSRM_IMAGE" \
  "$LOCAL_OPTIMIZER_IMAGE" "$LOCAL_POSTGIS_IMAGE" "$LOCAL_REDIS_IMAGE" \
  "$LOCAL_CLOUDFLARED_BINARY"
~~~

The fixture disables registry pulls, publishes no ports, and uses an internal Docker network. The real API and connector share half a CPU and 512 MiB, with no swap. The connector resolves only two fictitious regions at closed loopback endpoints; its [readiness endpoint](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/deployment-guides/kubernetes/) returns 503 with no registered connections, and Prometheus reports zero forwarded requests. The HA gauge alone is not a registration check. PostgreSQL uses certificate-verified TLS and remains empty before and after the run. The queue probe reads a fresh completed Bull job and its recorded progress while six clients make 60 health and runtime requests.

The three successful November 21 runs peaked at **291.2–293.6 MiB**, with no OOM kills. The requests and synthetic queue job completed in about 1.1 seconds per run. Actual database, Redis and optimizer dependency probes passed; readiness returned 503 with WorkOS, Postmark and proof storage unavailable. The runner removes only its disposable local resources.

This measures startup and retry overhead, not a connected Cloudflare workload, Redis durability, or actual route and webhook processing. Outbox queries can report missing tables in this intentionally unmigrated fixture. After authorized provisioning and staging migration, exercise the exact hosted release with a connected tunnel and representative synthetic workload before accepting the quoted tier.
