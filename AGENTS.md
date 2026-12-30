# AGENTS.md

## Project overview

Node.js Express service that builds SEMOSS projects on demand. Accepts a zipped
`client/` folder, runs `pnpm install --no-frozen-lockfile && pnpm build` inside
it, and returns the compiled `portals/` directory as a zip in the same HTTP
response.

## Architecture

```
POST /build  ──►  extract zip  ──►  pnpm build  ──►  zip portals/  ──►  return zip
```

- **Synchronous** — one HTTP request in, one zip out, no polling
- **Stateless** - each build gets its own temp directory, deleted when the
  build ends. The pnpm store, the pnpm, npm and `XDG_CACHE_HOME` caches and the
  build's `HOME` are inside it, so nothing a build downloads or saves outlives
  the build. At startup the service clears build folders and uploads left by a
  stopped container
- **Files and folders only** - `extractUpload` in `server.js` unpacks the
  upload. It refuses symbolic links, and the zip reader (yauzl) refuses names
  that lead out of the build's folder
- **Capacity-limited** - `MAX_CONCURRENT_BUILDS` (default 3) guards each pod
- **Bounded builds** - `runCommand` in `server.js` runs each build in its own
  process group, stops the whole group at `BUILD_TIMEOUT_MS` and when the build
  ends, and keeps the newest 2 MB of output
- **Memory check** - `checkMemory` in `server.js` reads the container's memory
  use from cgroup v2 several times a second. At `MEMORY_GUARD_PERCENT` of the
  memory limit it stops the build whose process group uses the most memory, so
  the service and the other builds keep running
- **Process 1 is tini** - it passes `SIGTERM` to the service, which then takes
  no new requests and lets running builds finish, and it clears finished
  processes that builds leave behind
- **Service code is read-only to builds** - `/app` is owned by root; the
  `builder` user (uid 1001) owns only `WORK_DIR` and `UPLOADS_DIR`
- **Overrides applied** - before the build, `copyPackageJsonOverrides` in
  `server.js` copies `pnpm.overrides` from the project's root `package.json`
  into its `pnpm-workspace.yaml` (pnpm 11 reads them only there), unless that
  file already sets `overrides`

## Key files

| File | Purpose |
|---|---|
| `server.js` | Express server — the entire service |
| `Dockerfile` | node:24-alpine3.25 image with pnpm, npm, tini + zip/unzip |
| `build-client.sh` | Shell script to call the service from the CLI |

## Environment variables

| Var | Default | Notes |
|---|---|---|
| `PORT` | `3000` | Listening port |
| `MAX_CONCURRENT_BUILDS` | `3` | Requests above this get 503 |
| `BUILD_MEMORY_LIMIT_MB` | `1024` | Heap cap for each Node process in a build, via `NODE_OPTIONS` |
| `BUILD_TIMEOUT_MS` | `300000` | 5 minutes; build killed on exceed |
| `MEMORY_GUARD_PERCENT` | `90` | Share of the container memory limit at which the largest build is stopped; `0` is off |
| `MAX_UPLOAD_MB` | `100` | Max size of uploaded zip |
| `WORK_DIR` | `/tmp/builds` | Temp dir for extractions and builds |
| `UPLOADS_DIR` | `/tmp/uploads` | Multer upload staging |

## API

### POST /build

- Body: `multipart/form-data` with field `source` (zip file)
- Query params:
  - `?buildCmd=` - shell command to run (default:
    `pnpm install --no-frozen-lockfile && pnpm build`)
  - `?outDir=` - output folder to zip and return (default: `portals`), looked
    for beside the folder the build runs in and always inside the build's own
    temp directory
- Response: `application/zip` (`portals.zip`) on success, JSON error on failure

### GET /health

Returns `{ status, activeBuilds, maxConcurrent }`. Used as liveness probe.

### GET /ready

Returns 200 when pod has capacity, 503 when saturated. Used as readiness probe.

## SEMOSS zip layout

The service handles both layouts automatically:

```
# Layout A - zip holds the client folder
client/
  package.json
  vite.config.ts
  src/
  ...

# Layout B - zip holds the client folder's contents (what SEMOSS sends)
package.json
vite.config.ts
src/
...
```

The zip is extracted one level below the build's temp directory. Vite's
`outDir: "../portals"` writes `portals/` beside the folder the build runs in,
which stays inside the temp directory for both layouts, and the service returns
that folder.

## Running locally

```bash
pnpm install
node server.js
```

Test with the helper script:

```bash
./build-client.sh /path/to/client-folder http://localhost:3000
```

Output lands in `./dist-output/`.

## Docker

```bash
docker build -t build-service .
docker run -p 3000:3000 build-service
```

## Kubernetes

The Kubernetes manifests live in
[SEMOSS-deployment](https://github.com/SEMOSS/SEMOSS-deployment), under
`optional-services/semoss-maintained/node-builder/`. They use
`quay.io/semoss/smss-node-builder:latest`.

## Common tasks for Claude

- **Change the default build command**: edit the `buildCmd` default in `server.js`
  at the `POST /build` handler
  (`req.query.buildCmd || 'pnpm install --no-frozen-lockfile && pnpm build'`)
- **Change the output folder**: edit `req.query.outDir || 'portals'` in the same handler
- **Tune resources**: edit `node-builder-deployment.yml` in SEMOSS-deployment
  (`resources.requests/limits` and the `env` values)
- **Add a new endpoint**: add a route in `server.js`; the server is a plain Express app
