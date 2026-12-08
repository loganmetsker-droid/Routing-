# Reviewed Linux/amd64 manifest for Project OSRM v6.0.0. Build the graph
# before provisioning the small serving instance. Do not use live fleet data.
FROM ghcr.io/project-osrm/osrm-backend@sha256:5116c66d814485be70bc7b239be890e4d36f62b1025a2f1c8139c20fa2697309 AS prepare
ARG OSM_EXTRACT_SHA256
WORKDIR /graph
COPY graph.osm.pbf /graph/graph.osm.pbf
RUN printf '%s' "$OSM_EXTRACT_SHA256" | grep -Eq '^[0-9a-f]{64}$' \
    && printf '%s  graph.osm.pbf\n' "$OSM_EXTRACT_SHA256" | sha256sum -c \
    && osrm-extract --threads 2 --profile /opt/car.lua graph.osm.pbf \
    && osrm-contract --threads 2 graph.osrm

FROM ghcr.io/project-osrm/osrm-backend@sha256:5116c66d814485be70bc7b239be890e4d36f62b1025a2f1c8139c20fa2697309
ARG OSM_EXTRACT_SHA256
LABEL com.trovan.testing.role="staging-road-fixture" \
      com.trovan.osm.extract-sha256="$OSM_EXTRACT_SHA256" \
      com.trovan.osm.attribution="OpenStreetMap contributors — https://www.openstreetmap.org/copyright"
COPY --from=prepare --chown=65532:65532 /graph/graph.osrm* /graph/
USER 65532:65532
EXPOSE 5000
ENTRYPOINT ["osrm-routed"]
CMD ["--algorithm", "ch", "--threads", "1", "--ip", "0.0.0.0", "--port", "5000", "--max-table-size", "100", "--verbosity", "WARNING", "/graph/graph.osrm"]
