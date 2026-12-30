# smss-node-builder

A lightweight Node.js build service for [SEMOSS](https://github.com/SEMOSS/template)
projects. Send a zipped `client/` folder, get back a zipped `portals/` folder — in
a single synchronous HTTP call.

## How it works

```
curl -F "source=@client.zip" http://build-service/build --output portals.zip
```

1. Upload a zip containing the SEMOSS `client/` folder
2. The service copies any `pnpm.overrides` from the project's root `package.json`
   into its `pnpm-workspace.yaml`, the file pnpm 11 reads them from, unless that
   file sets `overrides` of its own
3. The service runs `pnpm install --no-frozen-lockfile && pnpm build` inside it
4. Vite outputs the compiled app to `portals/` (configured in the SEMOSS template)
5. The `portals/` directory is zipped and returned in the same response

The project's root is the nearest folder at or above the build folder that holds
`pnpm-workspace.yaml`, or the build folder itself when there is none.

## Quick start

### Run locally

```bash
pnpm install
node server.js
```

### Run with Docker

```bash
docker build -t smss-node-builder .
docker run -p 3000:3000 smss-node-builder
```

The published multi-architecture image is available at:

```bash
docker pull quay.io/semoss/smss-node-builder:latest
```

### Send a build

```bash
# Using the helper script
./build-client.sh ./client http://localhost:3000

# Or directly with curl
zip -r client.zip client/ --exclude "client/node_modules/*"
curl -F "source=@client.zip" http://localhost:3000/build --output portals.zip
unzip portals.zip -d dist-output/
```

## API

### `POST /build`

Runs a SEMOSS client build synchronously and returns the compiled output as a zip.

| | |
|---|---|
| Content-Type | `multipart/form-data` |
| Field | `source` — zip file containing the `client/` folder |
| Response | `application/zip` (`portals.zip`) |

**Query parameters**

| Param | Default | Description |
|---|---|---|
| `buildCmd` | `pnpm install --no-frozen-lockfile && pnpm build` | Shell command to run inside `client/` |
| `outDir` | `portals` | Output folder to zip and return, looked for beside the folder the build runs in |

**Error response**

```json
{
  "error": "Build exited with code 1",
  "logs": "... build output ..."
}
```

`logs` holds the newest 2 MB of the build's output. `error` names how the build
ended:

| `error` | Meaning |
|---|---|
| `Build exited with code N` | The build command failed |
| `Build timed out after Nms` | The build ran past `BUILD_TIMEOUT_MS` |
| `Build was stopped by signal SIGABRT` | A Node process reached its heap cap (`BUILD_MEMORY_LIMIT_MB`) |
| `Build stopped: the build service was low on memory ...` | The memory check stopped this build (see [Limits and isolation](#limits-and-isolation)) |

A bad upload or `outDir` gets HTTP 400, a pod at capacity HTTP 503, and a failed
build HTTP 500.

### `GET /health`

Liveness probe. Always returns 200 while the process is running.

```json
{ "status": "ok", "activeBuilds": 1, "maxConcurrent": 3 }
```

### `GET /ready`

Readiness probe. Returns 200 when the pod has capacity, 503 when saturated.

## Zip layout

The service accepts two layouts and detects which one it got:

**Layout A - the `client/` folder**
```
client/
  package.json
  vite.config.ts
  src/
```

**Layout B - the contents of the `client/` folder (what SEMOSS sends)**
```
package.json
vite.config.ts
src/
```

The zip may hold files and folders only. The service refuses a zip with a
symbolic link in it with HTTP 400, because a link can point outside the build's
folder. `zip -r` stores the file a link points to, so its zips are accepted.

In both, the build writes `portals/` beside the folder it runs in, as the SEMOSS
template's Vite config does (`outDir: "../portals"`), and the service returns
that folder.

## Configuration

Set via environment variables.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |
| `MAX_CONCURRENT_BUILDS` | `3` | Concurrent builds per pod (503 above this) |
| `BUILD_MEMORY_LIMIT_MB` | `1024` | Heap cap for each Node process in a build (`NODE_OPTIONS=--max-old-space-size`) |
| `BUILD_TIMEOUT_MS` | `300000` | Kill build after 5 minutes |
| `MEMORY_GUARD_PERCENT` | `90` | Share of the container's memory limit at which the build using the most memory is stopped; `0` turns the check off |
| `MAX_UPLOAD_MB` | `100` | Max upload size |
| `WORK_DIR` | `/tmp/builds` | Temp directory for builds |
| `UPLOADS_DIR` | `/tmp/uploads` | Where uploaded zips wait until they are extracted |

## Limits and isolation

A build runs the uploaded project's own scripts, so the service keeps each build
to itself and bounds what it can use:

- **Own folders.** Each build gets its own folder under `WORK_DIR` holding the
  sources, the pnpm store, the pnpm and npm caches and the build's home folder
  (`HOME`). The folder is deleted when the build ends, so nothing a build
  downloads or saves reaches another build. At startup the service clears any
  build folders and uploads a stopped container left behind.
- **Time.** A build still running after `BUILD_TIMEOUT_MS` is stopped. Each build
  runs in its own process group, and the whole group is stopped when the build
  ends or times out, so nothing a build starts keeps running after it.
- **Memory.** `BUILD_MEMORY_LIMIT_MB` caps the heap of each Node process. The
  memory check covers the build as a whole: when the container's memory use
  reaches `MEMORY_GUARD_PERCENT` of its memory limit, the service stops the build
  using the most memory and says so in that build's error. The service and the
  other builds keep running. The check reads the limit and the use from cgroup
  v2 and is active whenever the container has a memory limit.
- **Output.** The newest 2 MB of a build's output are kept for the error
  response.
- **Image.** The service runs as the non-root user `builder` (uid `1001`, group
  `0`). The service's own code in `/app` is owned by root, so builds can read it
  but not change it. No program in the image has a setuid or setgid bit. `tini`
  runs as process 1, passes stop signals to the service and clears finished
  processes. On `SIGTERM` the service takes no new requests and lets running
  builds finish.
- **Logs.** The diagnostics the service prints before each build list `.npmrc`
  settings by name only and mask credentials inside registry URLs.

## Kubernetes deployment

The Kubernetes manifests live in
[SEMOSS-deployment](https://github.com/SEMOSS/SEMOSS-deployment), under
`optional-services/semoss-maintained/node-builder/`.

The image runs as the non-root user `builder`, uid `1001` in group `0`, the
same ids as the SEMOSS images. Each pod
runs up to `MAX_CONCURRENT_BUILDS` builds. `/ready` answers 503 while a pod is
at capacity, so a readiness probe on it takes a saturated pod out of rotation
instead of queueing requests behind a slow build. The service writes only to
`WORK_DIR` and `UPLOADS_DIR`, so those two volumes are all the writable storage
a pod needs.

## `build-client.sh`

Helper script for calling the service from a shell.

```
Usage: ./build-client.sh <source-dir> <build-service-url> [outDir] [buildCmd]
```

```bash
# Basic usage
./build-client.sh ./client http://build-service

# Override output dir and build command
./build-client.sh ./client http://build-service portals "pnpm install --no-frozen-lockfile && pnpm build --mode production"
```

Output is extracted to `./dist-output/`.

## Tech stack

- **Runtime**: Node.js 24 on Alpine 3.25, ESM
- **Framework**: Express 4
- **Upload handling**: multer
- **Zip extraction**: yauzl reads the zip, `extractUpload` in `server.js` writes the files
- **Zip creation**: archiver
- **Package manager (client builds)**: pnpm 11.29.0, installed directly in the Docker image

The image uses pnpm for client builds and retains npm 11.21.3 and npx for scripts
inside uploaded apps. npm's flagged bundled modules are replaced with versions
locked in `npm-security/`, and the installed toolchain is checked during image
builds. Corepack is removed. Uploaded projects use the image's pnpm version even
when their `packageManager` field pins a different version.

The image is rebuilt every week and on every push to `main`, which brings in the
newest Node.js 24 and Alpine 3.25 fixes. A running pod gets a new image when it
restarts.
