#!/usr/bin/env bash
# Prepares OpenStreetMap road data for the OSRM road-matching server.
# Run once, then monthly to pick up new roads. One or more Geofabrik regions:
#   ./setup.sh africa/zambia
#   ./setup.sh africa/zambia asia/india/central-zone     (merged into one map)
# Several regions need osmium (sudo apt install osmium-tool).
# Then: docker compose up -d --force-recreate osrm
set -euo pipefail

if [ "$#" -gt 0 ]; then
  REGIONS=("$@")
else
  read -r -a REGIONS <<< "${OSRM_REGIONS:-${OSRM_REGION:-africa/zambia}}"
fi
DATA_DIR="$(cd "$(dirname "$0")" && pwd)/data"
IMAGE="ghcr.io/project-osrm/osrm-backend:v5.27.1"

mkdir -p "$DATA_DIR"
FILES=()
for REGION in "${REGIONS[@]}"; do
  FILE="$DATA_DIR/$(echo "$REGION" | tr '/' '-').osm.pbf"
  echo "Downloading ${REGION} roads from Geofabrik…"
  curl -fL -o "$FILE.tmp" "https://download.geofabrik.de/${REGION}-latest.osm.pbf"
  mv "$FILE.tmp" "$FILE"
  FILES+=("$FILE")
done

if [ "${#FILES[@]}" -eq 1 ]; then
  cp "${FILES[0]}" "$DATA_DIR/region.osm.pbf.tmp"
else
  command -v osmium >/dev/null || {
    echo "Several regions need osmium: sudo apt install osmium-tool" >&2
    exit 1
  }
  echo "Merging ${#FILES[@]} regions…"
  osmium merge "${FILES[@]}" -o "$DATA_DIR/region.osm.pbf.tmp" -f pbf --overwrite
fi
mv "$DATA_DIR/region.osm.pbf.tmp" "$DATA_DIR/region.osm.pbf"

# Build into a separate folder so the running server keeps its current map
# until the new one is complete.
BUILD_DIR="$DATA_DIR/build"
rm -rf "$BUILD_DIR" && mkdir -p "$BUILD_DIR"
mv "$DATA_DIR/region.osm.pbf" "$BUILD_DIR/region.osm.pbf"
echo "Building the car routing graph (a few minutes per country)…"
docker run --rm -t -v "$BUILD_DIR:/data" "$IMAGE" osrm-extract -p /opt/car.lua /data/region.osm.pbf
docker run --rm -t -v "$BUILD_DIR:/data" "$IMAGE" osrm-partition /data/region.osrm
docker run --rm -t -v "$BUILD_DIR:/data" "$IMAGE" osrm-customize /data/region.osrm

rm -f "$DATA_DIR"/region.osrm*
mv "$BUILD_DIR"/region.osrm* "$BUILD_DIR/region.osm.pbf" "$DATA_DIR/"
rm -rf "$BUILD_DIR"

echo "Done (${REGIONS[*]}). Load it: docker compose up -d --force-recreate osrm"
