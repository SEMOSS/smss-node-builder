/**
 * SEMOSS build service.
 *
 * SEMOSS publishes a project's React or JavaScript app by zipping the project's
 * assets/client folder and posting it to POST /build. This service unpacks the
 * zip into its own temporary folder, runs the build command (by default
 * `pnpm install --no-frozen-lockfile && pnpm build`), zips the folder the build
 * wrote (by default portals/) and sends that zip back in the same response.
 *
 * Each request is one build from start to finish: there are no jobs to poll and
 * nothing is kept once the response is sent. A pod runs at most
 * MAX_CONCURRENT_BUILDS builds at once. GET /ready reports when it is full, so
 * Kubernetes sends new builds to another pod.
 *
 * A build runs the uploaded project's own scripts, so the service limits what
 * one build can do to the others: each build has its own folder, home folder
 * and caches, runs in its own process group, and is stopped when it runs too
 * long or when the container is about to run out of memory.
 */
import express from 'express';
import multer from 'multer';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { constants, createWriteStream } from 'fs';
import { mkdir, rm, access, readdir, readFile, writeFile } from 'fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { pipeline } from 'stream/promises';
import { crc32 } from 'zlib';
import yauzl from 'yauzl';
import archiver from 'archiver';

// Settings, read from environment variables with these defaults
const PORT = parseInt(process.env.PORT || '3000', 10);
// Builds one pod runs at once; more requests get HTTP 503
const MAX_CONCURRENT_BUILDS = parseInt(process.env.MAX_CONCURRENT_BUILDS || '3', 10);
// Heap cap, in MB, for each Node process a build starts (pnpm, tsc, vite...)
const BUILD_MEMORY_LIMIT_MB = parseInt(process.env.BUILD_MEMORY_LIMIT_MB || '1024', 10);
// A build still running after this many milliseconds is killed
const BUILD_TIMEOUT_MS = parseInt(process.env.BUILD_TIMEOUT_MS || '300000', 10);
// Largest accepted upload, in MB
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '100', 10);
// Each build gets its own folder under WORK_DIR, deleted when the build ends
const WORK_DIR = process.env.WORK_DIR || '/tmp/builds';
// Uploaded zips wait here until they are extracted
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/tmp/uploads';
// When the container's memory use passes this share of its memory limit, in
// percent, the build using the most memory is stopped. 0 turns the check off.
const MEMORY_GUARD_PERCENT = parseInt(process.env.MEMORY_GUARD_PERCENT || '90', 10);

// Most output kept from one command, in bytes. Older output is dropped first,
// so the end of the output, where a failed build reports its error, is kept.
const MAX_LOG_BYTES = 2 * 1024 * 1024;
// How often memory use is checked, in milliseconds
const MEMORY_CHECK_INTERVAL_MS = 250;
// After a build is stopped for memory, the next check waits this long, in
// milliseconds, for the kernel to free what the build held
const MEMORY_SETTLE_MS = 2000;
// Where Linux reports the container's memory limit and use (cgroup v2)
const CGROUP_DIR = '/sys/fs/cgroup';
// The names this service gives its build folders and uploaded zips
const OWN_FILE_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.zip)?$/;

// Builds running right now. /health and /ready report this number.
let activeBuilds = 0;
// Commands running right now, by process group id. The memory check picks the
// one to stop from this map.
const runningCommands = new Map();
// Time, in milliseconds since the epoch, before which the memory check stops
// no further build
let memoryCheckPausedUntil = 0;
// True while a memory check is reading, so two checks never overlap
let memoryCheckRunning = false;

const app = express();

// Every response names the pod that served it, which shows where a build ran
// when several pods sit behind one Service
app.use((req, res, next) => {
  res.setHeader('X-Pod', process.env.HOSTNAME || 'unknown');
  next();
});

// Both folders start empty of this service's files. A container stopped in
// the middle of a build leaves its folders behind, and in Kubernetes the
// volume outlives the container. Only names this service creates are removed.
for (const dir of [WORK_DIR, UPLOADS_DIR]) {
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (OWN_FILE_PATTERN.test(name)) {
      await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

// Uploads are saved under a random name, never the name the client sent
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => cb(null, `${randomUUID()}.zip`),
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

/**
 * Tells whether a file or folder exists.
 *
 * @param {string} p path to check
 * @returns {Promise<boolean>} true when the path exists
 */
async function pathExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unpacks an uploaded zip into a new, empty folder.
 *
 * Only files and folders are written. A symbolic link is refused: it could
 * point outside the build's folder, and a later entry of the zip would then be
 * written through it. yauzl refuses names that lead out of the folder, such as
 * "../x" and "/etc/x", and entries larger than the size the zip states.
 *
 * @param {string} zipPath the uploaded zip
 * @param {string} destDir folder to unpack into
 * @returns {Promise<void>}
 * @throws {Error} when the zip is damaged or holds something other than files
 *   and folders. An error that has `syscall` set comes from the disk instead.
 */
async function extractUpload(zipPath, destDir) {
  const zip = await yauzl.openPromise(zipPath);
  // Leaving the loop, also through an error, closes the zip
  for await (const entry of zip.eachEntry()) {
    // Finder on macOS adds this folder with its own notes about each file
    if (entry.fileName.startsWith('__MACOSX/')) continue;

    // The upper 16 bits are the Unix file type and permissions. They are 0 in
    // zips made without them, such as the ones SEMOSS sends.
    const mode = entry.externalFileAttributes >>> 16;
    const type = mode & constants.S_IFMT;
    // A folder's name ends with "/". Some Windows tools set only the DOS
    // folder flag, 0x10.
    const isFolder =
      entry.fileName.endsWith('/') ||
      type === constants.S_IFDIR ||
      (type === 0 && (entry.externalFileAttributes & 0x10) !== 0);
    if (!isFolder && type !== 0 && type !== constants.S_IFREG) {
      throw new Error(`"${entry.fileName}" is a symbolic link or special file; only files and folders are accepted`);
    }

    const path = join(destDir, entry.fileName);
    try {
      // A zip does not have to list a folder before the files in it
      await mkdir(isFolder ? path : dirname(path), { recursive: true });
      if (isFolder) continue;
      let checksum = 0;
      await pipeline(
        await zip.openReadStreamPromise(entry),
        // Passes the data on unchanged and adds it to the checksum
        async function* (chunks) {
          for await (const chunk of chunks) {
            checksum = crc32(chunk, checksum);
            yield chunk;
          }
        },
        createWriteStream(path, {
          // Fails when the path exists, so no entry replaces another
          flags: 'wx',
          // Scripts stay executable; no other permission is taken over
          mode: mode & 0o111 ? 0o755 : 0o644,
        })
      );
      if (checksum !== entry.crc32) {
        throw new Error(`"${entry.fileName}" is damaged: its checksum does not match`);
      }
    } catch (err) {
      if (err.code === 'EEXIST' || err.code === 'ENOTDIR') {
        throw new Error(`"${entry.fileName}" is in the zip twice, or is both a file and a folder`);
      }
      throw err;
    }
  }
}

/**
 * Finds the folder pnpm reads its settings from. pnpm walks up from the folder
 * it runs in to the nearest pnpm-workspace.yaml, so this does the same,
 * stopping at the top of the extracted upload.
 *
 * @param {string} buildDir folder the build command runs in
 * @param {string} uploadRoot top folder of the extracted upload
 * @returns {Promise<string>} the nearest folder at or above buildDir that holds
 *   pnpm-workspace.yaml, otherwise buildDir itself
 */
async function findPnpmRoot(buildDir, uploadRoot) {
  for (let dir = buildDir; ; dir = dirname(dir)) {
    if (await pathExists(join(dir, 'pnpm-workspace.yaml'))) return dir;
    // Stop at the upload's top folder; the second check only ends the loop at
    // the filesystem root
    if (dir === uploadRoot || dir === dirname(dir)) return buildDir;
  }
}

/**
 * Copies the overrides in the root package.json's "pnpm" field into
 * pnpm-workspace.yaml. pnpm 11 reads overrides only from pnpm-workspace.yaml,
 * so without the copy a project's minimum versions would be ignored. A
 * pnpm-workspace.yaml that sets overrides of its own is left unchanged.
 *
 * Example: a package.json holding
 *   "pnpm": { "overrides": { "open@<11": "^11.0.4" } }
 * gives a pnpm-workspace.yaml ending in
 *   overrides:
 *     "open@<11": "^11.0.4"
 *
 * @param {string} buildDir folder the build command runs in
 * @param {string} uploadRoot top folder of the extracted upload
 * @returns {Promise<{file: string, count: number} | null>} the file written,
 *   relative to the upload, and the number of overrides copied; null when
 *   nothing was copied
 */
async function copyPackageJsonOverrides(buildDir, uploadRoot) {
  const root = await findPnpmRoot(buildDir, uploadRoot);
  let overrides;
  try {
    overrides = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))?.pnpm?.overrides;
  } catch {
    // A missing or unreadable package.json is left for pnpm to report
    return null;
  }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null;
  // pnpm override values are version strings; anything else is skipped
  const entries = Object.entries(overrides).filter(([, version]) => typeof version === 'string');
  if (entries.length === 0) return null;

  const workspaceFile = join(root, 'pnpm-workspace.yaml');
  const existing = (await pathExists(workspaceFile)) ? await readFile(workspaceFile, 'utf8') : '';
  // A top-level "overrides:" key, quoted or not, means the project already
  // set them where pnpm reads them
  if (/^["']?overrides["']?\s*:/m.test(existing)) return null;

  // JSON strings are valid YAML double-quoted strings, so selectors such as
  // "postcss-selector-parser@>=7 <7.1.8" need no other escaping
  const lines = entries.map(([selector, version]) => `  ${JSON.stringify(selector)}: ${JSON.stringify(version)}`);
  // The overrides block goes at the end of the file, on a line of its own
  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  await writeFile(workspaceFile, `${existing}${separator}overrides:\n${lines.join('\n')}\n`);
  return { file: relative(uploadRoot, workspaceFile), count: entries.length };
}

/**
 * Hides registry credentials in text that goes to the service log: the
 * user:password part of a URL is replaced with ***.
 *
 * Example: "https://ci:s3cret@registry.example.com/" becomes
 * "https://***@registry.example.com/".
 *
 * @param {string} text text to print
 * @returns {string} the text without URL credentials
 */
function maskCredentials(text) {
  return text.replace(/(:\/\/)[^/\s"'@]+@/g, '$1***@');
}

/**
 * Reads the container's memory limit and how much of it is in use, from the
 * cgroup v2 files Linux provides inside a container.
 *
 * File cache and reclaimable kernel memory are left out of the use: the kernel
 * frees them before it runs out, so they never cause an out-of-memory kill.
 *
 * @returns {Promise<{limit: number, used: number} | null>} both in bytes; null
 *   when the container has no memory limit or the files are not there, such as
 *   when the service runs outside a container
 */
async function readContainerMemory() {
  try {
    const limit = (await readFile(join(CGROUP_DIR, 'memory.max'), 'utf8')).trim();
    // "max" means no limit is set
    if (limit === 'max') return null;
    const current = Number(await readFile(join(CGROUP_DIR, 'memory.current'), 'utf8'));
    const stat = await readFile(join(CGROUP_DIR, 'memory.stat'), 'utf8');
    const field = (name) => Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0);
    // shmem is counted as file memory but cannot be freed, so it stays in
    const used = current - (field('file') - field('shmem')) - field('slab_reclaimable');
    return { limit: Number(limit), used };
  } catch {
    return null;
  }
}

/**
 * Adds up the memory of every running process by process group. Each build
 * runs in its own process group, so a group's total is that build's memory.
 *
 * @returns {Promise<Map<number, number>>} process group id to resident memory
 *   in bytes
 */
async function readProcessGroupMemory() {
  const usage = new Map();
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      // /proc/<pid>/stat reads "pid (command) state parent-pid group-id ...".
      // The command may hold spaces and brackets, so parse after the last ")".
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const groupId = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      const rss = /^VmRSS:\s+(\d+) kB$/m.exec(await readFile(`/proc/${pid}/status`, 'utf8'));
      if (rss) usage.set(groupId, (usage.get(groupId) ?? 0) + Number(rss[1]) * 1024);
    } catch {
      // The process ended while it was being read
    }
  }
  return usage;
}

/**
 * Stops the build using the most memory when the container's memory use is at
 * or above MEMORY_GUARD_PERCENT of its limit.
 *
 * Without this, the kernel ends processes once the limit is reached, and
 * Kubernetes then restarts the whole container, failing every build in it.
 * Stopping one build keeps the service and the other builds running. The
 * stopped build's response says why.
 *
 * Example: with a 4096 MB limit and the default 90, builds using 1200, 600 and
 * 1900 MB together pass 3686 MB, so the 1900 MB build is stopped.
 */
async function checkMemory() {
  if (memoryCheckRunning || runningCommands.size === 0 || Date.now() < memoryCheckPausedUntil) return;
  memoryCheckRunning = true;
  try {
    const memory = await readContainerMemory();
    if (!memory || memory.used < (memory.limit * MEMORY_GUARD_PERCENT) / 100) return;

    const usage = await readProcessGroupMemory();
    let heaviest = null;
    for (const [groupId, command] of runningCommands) {
      const bytes = usage.get(groupId) ?? 0;
      if (!heaviest || bytes > heaviest.bytes) heaviest = { command, bytes };
    }
    if (!heaviest) return;

    const toMb = (bytes) => Math.round(bytes / (1024 * 1024));
    console.log(
      `[memory] ${toMb(memory.used)} MB of ${toMb(memory.limit)} MB in use; stopping the build using ${toMb(heaviest.bytes)} MB`
    );
    memoryCheckPausedUntil = Date.now() + MEMORY_SETTLE_MS;
    heaviest.command.stopForMemory(toMb(heaviest.bytes));
  } finally {
    memoryCheckRunning = false;
  }
}

/**
 * Runs a shell command and collects what it prints, up to MAX_LOG_BYTES.
 *
 * The command runs in its own process group. Every process in the group is
 * stopped when the command ends, runs past BUILD_TIMEOUT_MS or is picked by
 * the memory check, so nothing a build starts keeps running, or holding
 * memory, after the build.
 *
 * @param {string} cmd command line, run with sh -c
 * @param {string} cwd folder to run it in
 * @param {object} env environment variables for the command
 * @returns {Promise<string>} stdout and stderr together, in the order printed.
 *   Rejects with an Error carrying the same output in err.logs when the
 *   command exits non-zero, is stopped by a signal or by the memory check,
 *   cannot start, or runs past BUILD_TIMEOUT_MS.
 */
function runCommand(cmd, cwd, env) {
  return new Promise((resolve, reject) => {
    // detached makes the shell the leader of a new process group
    const proc = spawn('sh', ['-c', cmd], { cwd, env, detached: true });
    const chunks = [];
    let size = 0;
    let dropped = false;

    // Keeps the newest MAX_LOG_BYTES of output, so a build that prints without
    // end cannot use up the service's memory
    const collect = (d) => {
      chunks.push(d);
      size += d.length;
      while (size > MAX_LOG_BYTES && chunks.length > 1) {
        size -= chunks.shift().length;
        dropped = true;
      }
    };
    const output = () => (dropped ? '[earlier output dropped]\n' : '') + Buffer.concat(chunks).toString();

    // A negative pid addresses the whole process group: the shell and every
    // process it started that is still running
    const stopProcessGroup = () => {
      try {
        if (proc.pid) process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // No process of the group is left
      }
    };

    // Set when the memory check stops this command; becomes the error message
    let memoryStopMessage = null;
    // The shell's pid is also its process group id. The memory check finds
    // the command under that id.
    if (proc.pid) {
      runningCommands.set(proc.pid, {
        stopForMemory: (usedMb) => {
          memoryStopMessage =
            `Build stopped: the build service was low on memory and this build was using the most (${usedMb} MB). ` +
            'Run the build again, or give the build service a higher memory limit.';
          stopProcessGroup();
        },
      });
    }

    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);

    // A build still running at the timeout is killed outright
    const timer = setTimeout(() => {
      stopProcessGroup();
      const err = new Error(`Build timed out after ${BUILD_TIMEOUT_MS}ms`);
      err.logs = output();
      reject(err);
    }, BUILD_TIMEOUT_MS);

    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      runningCommands.delete(proc.pid);
      // Stops anything the command left running in the background
      stopProcessGroup();
      const logs = output();
      if (code === 0 && !memoryStopMessage) {
        resolve(logs);
      } else {
        // code is null when a signal ended the command, such as SIGABRT from
        // Node at its heap cap or SIGKILL from the kernel when memory runs out
        const err = new Error(
          memoryStopMessage ??
            (code === null ? `Build was stopped by signal ${signal}` : `Build exited with code ${code}`)
        );
        err.logs = logs;
        reject(err);
      }
    });

    // The shell itself could not start
    proc.on('error', (err) => {
      clearTimeout(timer);
      runningCommands.delete(proc.pid);
      err.logs = output();
      reject(err);
    });
  });
}

/**
 * POST /build
 *
 * Request: multipart/form-data with the zip in the `source` field. Optional
 * query parameters:
 *   buildCmd - shell command to run (SEMOSS sends
 *              `pnpm install --no-frozen-lockfile && pnpm run build`)
 *   outDir   - folder the build writes, zipped into the response (default
 *              portals). It is looked for beside the folder the build runs in,
 *              where the SEMOSS template's Vite config (outDir "../portals")
 *              writes it.
 *
 * The zip holds either a project root with client/package.json, or the client
 * folder's contents with package.json at the top. It may hold files and
 * folders only, no symbolic links.
 *
 * Response: application/zip (portals.zip) on success. On failure, JSON
 *   { "error": "Build exited with code 1", "logs": "...full build output..." }
 * with HTTP 400 for a bad upload, 503 when the pod is at capacity and 500 when
 * the build fails.
 */
app.post(
  '/build',
  // Turn the request away before reading the upload when the pod is full
  (req, res, next) => {
    if (activeBuilds >= MAX_CONCURRENT_BUILDS) {
      return res.status(503).json({ error: 'Pod at capacity' });
    }
    next();
  },
  upload.single('source'),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Missing required field: source (zip file)' });
    }

    // Checked again: other builds may have started while this upload arrived
    if (activeBuilds >= MAX_CONCURRENT_BUILDS) {
      await rm(req.file.path, { force: true }).catch(() => {});
      return res.status(503).json({ error: 'Pod at capacity' });
    }

    activeBuilds++;
    const workDir = join(WORK_DIR, randomUUID());

    try {
      // The zip is extracted one level below workDir, because the build
      // writes its output beside the folder it runs in: for a zip of the
      // client folder's contents that is workDir/portals, still inside workDir.
      const subDir = join(workDir, `${randomUUID()}-wrap`);
      await mkdir(subDir, { recursive: true });
      // The build's home folder. Tools that save settings for the user, such
      // as `npm config set`, write here, so they never reach another build.
      const homeDir = join(workDir, '.home');
      await mkdir(homeDir, { recursive: true });

      // -- 1. Extract the zip ----------------------------------------------
      try {
        await extractUpload(req.file.path, subDir);
      } catch (err) {
        // A disk error, such as a full disk, is not the upload's fault: it is
        // answered with HTTP 500 below
        if (err.syscall) throw err;
        console.error('Upload refused:', err.message);
        return res.status(400).json({ error: `The uploaded zip could not be unpacked: ${err.message}` });
      } finally {
        await rm(req.file.path, { force: true }).catch(() => {});
      }

      // -- 2. Find the folder to build in ----------------------------------
      // A project root zip holds client/package.json; a zip of the client
      // folder's contents holds package.json at the top
      let buildDir;

      if (await pathExists(join(subDir, 'client', 'package.json'))) {
        buildDir = join(subDir, 'client');
      } else if (await pathExists(join(subDir, 'package.json'))) {
        buildDir = subDir;
      } else {
        return res.status(400).json({ error: 'No package.json found in uploaded zip' });
      }

      // pnpm 11 ignores overrides in package.json; copy them where it reads them
      const copied = await copyPackageJsonOverrides(buildDir, subDir);
      if (copied) {
        console.log(`[build] copied ${copied.count} package.json pnpm.overrides into ${copied.file}`);
      }

      // -- 3. Run the build ------------------------------------------------
      const buildCmd = req.query.buildCmd || 'pnpm install --no-frozen-lockfile && pnpm build';
      const shellCmd = buildCmd;
      const buildEnv = {
        ...process.env,
        // CI=true keeps pnpm from prompting. pnpm also installs with
        // --frozen-lockfile by default under CI, which is why SEMOSS passes
        // --no-frozen-lockfile.
        CI: 'true',
        // A cap on the heap of each Node process, not on the whole build. A
        // project script can set its own value; the memory check covers that.
        NODE_OPTIONS: `--max-old-space-size=${BUILD_MEMORY_LIMIT_MB}`,
        // pnpm keeps its package store under PNPM_HOME, and pnpm, npm and
        // other tools keep their caches in the folders below. All of them sit
        // in workDir, like HOME, so everything a build downloads or saves is
        // deleted with it and no build reads another build's cache.
        HOME: homeDir,
        PNPM_HOME: join(workDir, '.pnpm-store'),
        PNPM_CONFIG_CACHE_DIR: join(workDir, '.cache', 'pnpm'),
        npm_config_cache: join(workDir, '.cache', 'npm'),
        XDG_CACHE_HOME: join(workDir, '.cache'),
        PATH: process.env.PATH,
      };

      // Build diagnostics: the request, the folder and the command, then the
      // pnpm version, pnpm config, .npmrc files, lockfile and workspace file
      // the build will see. Printed to the service log only, never returned.
      // .npmrc files are listed by setting name without the values, and
      // credentials inside URLs are masked, so no registry password or token
      // reaches the log.
      console.log('========== BUILD DEBUG START ==========');
      console.log('[build] query:', JSON.stringify(req.query));
      console.log('[build] cwd:', buildDir);
      console.log('[build] cmd:', shellCmd);

      await runCommand(
        'echo "--- pnpm version ---"; pnpm -v; ' +
        'echo "--- pnpm config list ---"; pnpm config list; ' +
        'echo "--- env CI ---"; echo "CI=$CI"; ' +
        'echo "--- .npmrc files ---"; ' +
        'for f in .npmrc ../.npmrc ~/.npmrc /etc/npmrc; do ' +
        '  if [ -f "$f" ]; then echo "FOUND: $f"; sed "s/=.*/=<set>/" "$f"; else echo "not found: $f"; fi; ' +
        'done; ' +
        'echo "--- pnpm-lock.yaml ---"; ' +
        'if [ -f pnpm-lock.yaml ]; then ls -la pnpm-lock.yaml; head -5 pnpm-lock.yaml; else echo "no lockfile"; fi; ' +
        'echo "--- pnpm-workspace.yaml ---"; ' +
        'ls -la pnpm-workspace.yaml ../pnpm-workspace.yaml 2>/dev/null || echo "no workspace yaml"; ' +
        'echo "--- parent dir ---"; ls -la ..',
        buildDir,
        buildEnv
      ).then(logs => {
        console.log('[debug probe output]');
        console.log(maskCredentials(logs));
      }).catch(err => {
        // The diagnostics never stop a build
        console.log('[debug probe failed]', err.message, maskCredentials(err.logs ?? ''));
      });

      console.log('========== BUILD DEBUG END ==========');

      await runCommand(shellCmd, buildDir, buildEnv);

      // -- 4. Find the build output ----------------------------------------
      // The output folder sits beside the build folder: workDir/portals for a
      // zip of the client folder's contents, <extracted zip>/portals for a
      // project root zip
      const outDirName = req.query.outDir || 'portals';
      const portalsDir = join(dirname(buildDir), outDirName);

      // Only a folder inside this build's own workDir is ever sent back, so
      // an outDir such as ../../other-build is refused
      const fromWorkDir = relative(workDir, portalsDir);
      if (fromWorkDir === '' || fromWorkDir === '..' || fromWorkDir.startsWith(`..${sep}`) || isAbsolute(fromWorkDir)) {
        return res.status(400).json({ error: 'outDir must name a folder inside the build' });
      }

      if (!(await pathExists(portalsDir))) {
        return res.status(500).json({
          error: `Build succeeded but output directory '${outDirName}' was not found`,
        });
      }

      // -- 5. Stream portals.zip back --------------------------------------
      // The zip is written straight into the response as it is built, so it
      // is never held whole in memory or on disk
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="portals.zip"');

      const archive = archiver('zip', { zlib: { level: 6 } });

      archive.on('error', (err) => {
        console.error('Archiver error:', err);
        // Once bytes of the zip are sent, the status can no longer change
        if (!res.headersSent) res.status(500).json({ error: err.message });
      });

      archive.pipe(res);
      // false puts the output folder's contents at the top of the zip
      archive.directory(portalsDir, false);
      await archive.finalize();

    } catch (err) {
      await rm(req.file.path, { force: true }).catch(() => {});
      console.error('Build error:', err.message);
      console.error('Build error logs:', err.logs);
      if (!res.headersSent) {
        res.status(500).json({
          error: err.message,
          ...(err.logs ? { logs: err.logs } : {}),
        });
      }
    } finally {
      activeBuilds--;
      // workDir is deleted here, on every path out of the handler, rather than
      // on the response's 'close' event, which can fire before a listener is
      // attached and leave the folder behind
      rm(workDir, { recursive: true, force: true }).catch(() => {});
      console.log(`Cleaned up workDir: ${workDir}`);
    }
  }
);

/**
 * GET /health - liveness probe. Answers HTTP 200 while the process runs:
 *   { "status": "ok", "activeBuilds": 1, "maxConcurrent": 3 }
 * Builds run in child processes, so this keeps answering during builds.
 */
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    activeBuilds,
    maxConcurrent: MAX_CONCURRENT_BUILDS,
  });
});

/**
 * GET /ready - readiness probe. HTTP 200 while the pod can take another build:
 *   { "status": "ready", "activeBuilds": 1 }
 * and HTTP 503 while it runs MAX_CONCURRENT_BUILDS builds, so Kubernetes sends
 * new builds to another pod.
 */
app.get('/ready', (req, res) => {
  if (activeBuilds < MAX_CONCURRENT_BUILDS) {
    res.status(200).json({ status: 'ready', activeBuilds });
  } else {
    res.status(503).json({ error: 'Pod at capacity' });
  }
});

const server = app.listen(PORT, async () => {
  const memory = await readContainerMemory();
  console.log(`SEMOSS build service listening on port ${PORT}`);
  console.log(`Max concurrent builds: ${MAX_CONCURRENT_BUILDS}`);
  console.log(`Build memory limit: ${BUILD_MEMORY_LIMIT_MB}MB`);
  console.log(`Build timeout: ${BUILD_TIMEOUT_MS}ms`);
  console.log(`Work dir: ${WORK_DIR}`);
  console.log(
    memory && MEMORY_GUARD_PERCENT > 0
      ? `Memory check: stops the largest build at ${MEMORY_GUARD_PERCENT}% of ${Math.round(memory.limit / (1024 * 1024))}MB`
      : 'Memory check: off (MEMORY_GUARD_PERCENT is 0, or no cgroup v2 memory limit was found)'
  );
});

// The memory check runs for the life of the service and does nothing while no
// build runs. unref keeps the timer from holding the process open at shutdown.
if (MEMORY_GUARD_PERCENT > 0) {
  setInterval(() => {
    checkMemory().catch((err) => console.error('Memory check failed:', err.message));
  }, MEMORY_CHECK_INTERVAL_MS).unref();
}

// Docker and Kubernetes stop a container by sending SIGTERM. The service then
// takes no new requests, lets running builds finish and exits. A build that
// outlasts the container's stop timeout ends with the container.
process.on('SIGTERM', () => {
  console.log('SIGTERM received; finishing running builds');
  server.close(() => process.exit(0));
});
