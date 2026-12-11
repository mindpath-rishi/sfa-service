# Own road matching (OSRM)

Day routes in the portal are matched to real roads by OSRM running next to the
backend (service `osrm` in `docker-compose.yml`), using OpenStreetMap roads.
No tracking data is sent to Google; there is no per-request cost.

1. Prepare road data once (from the `sfa-service` folder). Give every region
   you track; several are merged into one map (needs `osmium-tool`):
   `./infra/osrm/setup.sh africa/zambia asia/india/central-zone`
   (region paths from https://download.geofabrik.de). The running server keeps
   its old map until the new one is built.
2. `docker compose up -d --force-recreate osrm`
3. Point the backend at it:
   - backend in Docker (same compose): `OSRM_URL=http://osrm:5000` (default)
   - backend on the host (pm2 / node): `OSRM_URL=http://127.0.0.1:5001`
     (port published on localhost only, never public)
4. Check from the server: an Indore point should return `"code":"Ok"`:
   `curl -s "http://127.0.0.1:5001/match/v1/driving/75.8930,22.7450;75.8935,22.7460"`
   `NoSegment` = that region is not in the map.

Resources: one country needs roughly 1–2 GB RAM and a few GB disk; Zambia +
central India about 3 GB (`mem_limit` in docker-compose.yml).
Refresh roads monthly: re-run `setup.sh`, then `docker compose restart osrm`.
Without data the container just waits and day routes show the cleaned GPS
path. Road matching can also be switched off in the portal
(Live Tracking → Settings).
