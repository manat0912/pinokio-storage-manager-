const http = require("http")
const fs = require("fs")
const fsp = require("fs").promises
const path = require("path")
const child_process = require("child_process")

const APP_DIR = path.resolve(__dirname, "..")
const HOME = path.resolve(APP_DIR, "..", "..")
const API_DIR = path.join(HOME, "api")
const PUBLIC_DIR = path.join(__dirname, "public")
const SELF_NAME = path.basename(APP_DIR)
const WORKER = path.join(__dirname, "scan-worker.js")

function parseArgs() {
  const r = {}
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1]) r.port = parseInt(argv[i + 1], 10)
  }
  return r
}
const PORT = parseArgs().port || 42091

const state = {
  platform: process.platform,
  home: HOME,
  apiDir: API_DIR,
  drives: [],
  apps: [],
  scanning: false,
}

const jobs = new Map()
let jobCounter = 0
let scanProcess = null
let drivesCache = { data: [], at: 0 }

function fmtBytes(n) {
  if (n == null || isNaN(n)) return ""
  const units = ["B", "KB", "MB", "GB", "TB"]
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i]
}

// ---------------------------------------------------------------------------
// Drive discovery (Windows PowerShell / CIM)
// ---------------------------------------------------------------------------
const DISCOVER_PS = [
  "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3' | ForEach-Object {",
  "  [pscustomobject]@{",
  "    device = $_.DeviceID;",
  "    volume = $_.VolumeName;",
  "    fs = $_.FileSystem;",
  "    size = [double]$_.Size;",
  "    free = [double]$_.FreeSpace;",
  "    type = [int]$_.DriveType",
  "  }",
  "} | ConvertTo-Json -Compress"
].join("\n")

function discoverDrives() {
  return new Promise((resolve) => {
    const child = child_process.spawn("powershell.exe", ["-NoProfile", "-Command", DISCOVER_PS], { windowsHide: true })
    let out = "", err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("close", () => {
      try {
        let arr = JSON.parse((out || "").trim() || "[]")
        if (!Array.isArray(arr)) arr = [arr]
        resolve(arr)
      } catch (e) { resolve([]) }
    })
    child.on("error", () => resolve([]))
  })
}

// ---------------------------------------------------------------------------
// App enumeration + size scan (delegated to a worker process)
// ---------------------------------------------------------------------------
function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink() } catch (e) { return false }
}

function listApps() {
  let names = []
  try {
    names = fs.readdirSync(API_DIR)
  } catch (e) { return [] }
  const apps = []
  for (const name of names) {
    if (name === SELF_NAME) continue
    if (name.startsWith(".")) continue
    const full = path.join(API_DIR, name)
    if (!fs.existsSync(full)) continue
    let st
    try { st = fs.lstatSync(full) } catch (e) { continue }
    if (!st.isDirectory() && !st.isSymbolicLink()) continue
    const relocated = st.isSymbolicLink()
    let target = null
    let targetExists = true
    if (relocated) {
      try {
        target = fs.readlinkSync(full)
        targetExists = fs.existsSync(target)
      } catch (e) { targetExists = false }
    }
    apps.push({
      name,
      path: full,
      relocated,
      target,
      targetExists,
      sizeBytes: null,
      sizeText: "",
      fileCount: null,
      scanning: !relocated,
    })
  }
  return apps
}

function refreshApps() {
  const previous = state.apps || []
  const prevMap = {}
  for (const a of previous) prevMap[a.name] = a

  const apps = listApps()
  for (const a of apps) {
    const p = prevMap[a.name]
    if (p && !a.relocated && p.sizeBytes != null && !p.scanning) {
      a.sizeBytes = p.sizeBytes
      a.sizeText = p.sizeText
      a.fileCount = p.fileCount
      a.scanning = false
    }
  }
  state.apps = apps

  // Size estimates can wait while the drives are busy copying an app.
  if ([...jobs.values()].some((job) => job.status === "running")) {
    for (const app of apps) app.scanning = false
    state.scanning = false
    return
  }

  const toScan = apps.filter((a) => !a.relocated && a.sizeBytes == null).map((a) => a.name)
  if (!toScan.length) { state.scanning = false; return }
  state.scanning = true
  if (scanProcess) return

  const child = child_process.spawn(process.execPath, [WORKER, API_DIR, JSON.stringify(toScan)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  scanProcess = child
  child.stdout.on("data", (chunk) => {
    if (child.killed) return
    for (const line of chunk.toString().split("\n")) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch (e) { continue }
      const app = state.apps.find((a) => a.name === row.name)
      if (!app) continue
      app.scanning = false
      if (row.error == null) {
        app.sizeBytes = row.size
        app.sizeText = fmtBytes(row.size)
        app.fileCount = row.fileCount
      }
    }
  })
  child.on("close", () => { scanProcess = null; state.scanning = state.apps.some((a) => a.scanning) })
  child.on("error", () => { state.apps.forEach((a) => (a.scanning = false)); state.scanning = false })
}

// ---------------------------------------------------------------------------
// Migration engine
// ---------------------------------------------------------------------------
function copyApp(source, destination) {
  const robocopy = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "robocopy.exe")
  // Copy links themselves and suppress file listings and per-file progress.
  const args = [source, destination, "/E", "/COPY:DAT", "/DCOPY:DAT", "/SL", "/SJ",
    "/MT:16", "/R:1", "/W:1", "/NFL", "/NDL", "/NP", "/NJH"]
  return new Promise((resolve, reject) => {
    const child = child_process.spawn(robocopy, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const collectOutput = (chunk) => { output = (output + chunk).slice(-8192) }
    child.stdout.setEncoding("utf8").on("data", collectOutput)
    child.stderr.setEncoding("utf8").on("data", collectOutput)
    child.on("error", reject)
    child.on("close", (code, signal) => {
      // An untouched staging folder should have no extras or mismatches.
      if (code === 0 || code === 1) return resolve()
      reject(new Error("Copy failed (Robocopy " + (signal || "exit " + code) + ").\n" + output.trim()))
    })
  })
}

async function entryExists(file) {
  try {
    await fsp.lstat(file)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
}

function startMigration(appName, drive) {
  const id = "job-" + (++jobCounter)
  const job = {
    id,
    app: appName,
    drive,
    status: "queued",
    phase: "preparing",
    progress: null,
    copiedFiles: null,
    totalFiles: null,
    bytesCopied: null,
    totalBytes: null,
    backupPath: "",
    error: null,
    log: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  jobs.set(id, job)
  runMigration(job).catch((e) => {
    job.status = "error"
    job.error = String(e && e.message ? e.message : e)
    job.updatedAt = Date.now()
  }).finally(refreshApps)
  return job
}

async function runMigration(job) {
  const appName = job.app
  const drive = job.drive
  const log = job.log
  job.status = "running"

  const src = path.join(API_DIR, appName)
  const app = state.apps.find((a) => a.name === appName)
  const srcRoot = path.parse(src).root
  const destRoot = path.join(drive + path.sep, "PinokioApps")
  const dest = path.join(destRoot, appName)

  if (drive.toUpperCase() === srcRoot.replace(/[\\/]$/, "").toUpperCase()) {
    throw new Error("Target drive is the same as the app's current drive.")
  }
  if (await entryExists(dest)) throw new Error("Destination already exists: " + dest)
  job.totalBytes = app?.sizeBytes ?? null
  job.totalFiles = app?.fileCount ?? null
  if (scanProcess && !scanProcess.killed) scanProcess.kill()

  log.push("Creating " + destRoot)
  await fsp.mkdir(destRoot, { recursive: true })
  const relative = path.relative(await fsp.realpath(src), await fsp.realpath(destRoot))
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
    throw new Error("Destination resolves inside the app folder: " + destRoot)
  }
  const stagingRoot = await fsp.mkdtemp(path.join(destRoot, ".pinokio-transfer-"))
  const stagedApp = path.join(stagingRoot, appName)

  try {
    job.phase = "copying"
    job.updatedAt = Date.now()
    log.push("Copying files with Robocopy...")
    await copyApp(src, stagedApp)
    if (await entryExists(dest)) throw new Error("Destination already exists: " + dest)

    job.phase = "linking"
    job.progress = 100
    job.copiedFiles = job.totalFiles
    job.bytesCopied = job.totalBytes
    job.updatedAt = Date.now()
    let backupPath = src + ".pinokio-backup"
    let i = 1
    while (await entryExists(backupPath)) backupPath = src + ".pinokio-backup-" + (i++)
    log.push("Renaming original to " + path.basename(backupPath))
    await fsp.rename(src, backupPath)
    job.backupPath = backupPath

    let published = false
    try {
      await fsp.rename(stagedApp, dest)
      published = true
      log.push("Creating directory junction: " + src + " => " + dest)
      await fsp.symlink(dest, src, "junction")
    } catch (error) {
      const copyLocation = published ? " The completed copy is at " + dest + "." : ""
      try {
        await fsp.rename(backupPath, src)
        job.backupPath = ""
      } catch (rollbackError) {
        throw new Error("Could not restore the original path. The original app is at " + backupPath +
          ". " + rollbackError.message + copyLocation)
      }
      throw new Error("Could not finish the move. The original path was restored. " + error.message + copyLocation)
    }
  } finally {
    try {
      await fsp.rm(stagingRoot, { recursive: true, force: true })
    } catch (error) {
      log.push("Could not remove temporary copy at " + stagingRoot + ": " + error.message)
    }
  }

  job.phase = "done"
  job.status = "success"
  job.updatedAt = Date.now()
  log.push("Migration complete.")
}

// Link an app folder that was already moved by hand: creates
// PINOKIO_HOME/api/<name> as a directory junction pointing at `target`.
// The app files stay where they are; nothing is copied.
async function linkExisting(name, target) {
  const linkPath = path.join(API_DIR, name)
  if (fs.existsSync(linkPath) || isLink(linkPath)) {
    throw new Error("Something already exists at " + linkPath)
  }
  await fsp.symlink(target, linkPath, "junction")
  if (!isLink(linkPath)) throw new Error("Junction was not created (verification failed).")
  refreshApps()
  return linkPath
}

function isInsideApiDir(p) {
  const rel = path.relative(API_DIR, p)
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..")
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
}

function serveStatic(req, res, pathname) {
  let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const file = path.join(PUBLIC_DIR, rel)
  const resolved = path.resolve(file)
  if (!resolved.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end("Forbidden"); return }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end("Not found"); return }
    const ext = path.extname(file).toLowerCase()
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" })
    res.end(data)
  })
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(obj))
}

async function buildState() {
  refreshApps()
  if (Date.now() - drivesCache.at > 5000) {
    drivesCache.data = await discoverDrives()
    drivesCache.at = Date.now()
  }
  const apps = state.apps.map((a) => ({ ...a }))
  return {
    platform: state.platform,
    home: state.home,
    apiDir: state.apiDir,
    scanning: state.scanning,
    drives: drivesCache.data,
    apps,
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1")
  const pathname = url.pathname

  try {
    if (pathname === "/api/state") {
      return json(res, 200, await buildState())
    }
    if (pathname === "/api/jobs") {
      return json(res, 200, [...jobs.values()].map((j) => ({ ...j })))
    }
    if (pathname === "/api/migrate" && req.method === "POST") {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        let payload
        try { payload = JSON.parse(body || "{}") } catch (e) { return json(res, 400, { error: "Invalid JSON" }) }
        const appName = payload?.app
        if (typeof appName !== "string" || !appName || appName.startsWith(".") ||
            /[\\/:*?"<>|\x00-\x1f]/.test(appName) || /[. ]$/.test(appName) ||
            appName.toLowerCase() === SELF_NAME.toLowerCase()) {
          return json(res, 400, { error: "Invalid app name" })
        }
        if (typeof payload.drive !== "string" || !/^[a-z]:$/i.test(payload.drive)) {
          return json(res, 400, { error: "Select a destination drive letter" })
        }
        const drive = payload.drive.toUpperCase()
        const alreadyMoving = [...jobs.values()].some((job) =>
          job.status === "running" && job.app.toLowerCase() === appName.toLowerCase())
        if (alreadyMoving) return json(res, 409, { error: "This app is already being moved" })
        const src = path.join(API_DIR, appName)
        let source
        try {
          source = fs.lstatSync(src, { throwIfNoEntry: false })
        } catch (error) {
          return json(res, 500, { error: error.message })
        }
        if (source?.isSymbolicLink()) return json(res, 400, { error: "App is already relocated via a junction" })
        if (!source?.isDirectory()) return json(res, 404, { error: "App folder not found: " + src })
        const job = startMigration(appName, drive)
        return json(res, 200, { jobId: job.id, job })
      })
      return
    }
    if (pathname === "/api/link" && req.method === "POST") {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", async () => {
        let payload
        try { payload = JSON.parse(body || "{}") } catch (e) { return json(res, 400, { error: "Invalid JSON" }) }
        const name = String(payload.name || "").trim()
        // Accept paths pasted with surrounding quotes (Windows "Copy as path")
        const target = String(payload.target || "").trim().replace(/^["']+|["']+$/g, "").trim()
        if (!name || !target) return json(res, 400, { error: "name and target are required" })
        if (/[\\/:*?"<>|]/.test(name) || name === "." || name === ".." || name.startsWith(".")) {
          return json(res, 400, { error: "Invalid name" })
        }
        if (name === SELF_NAME) return json(res, 400, { error: "That name is reserved for Storage Manager" })
        if (!path.isAbsolute(target)) return json(res, 400, { error: "Target must be an absolute path" })
        const resolved = path.resolve(target)
        let st
        try { st = fs.statSync(resolved) } catch (e) { return json(res, 404, { error: "Target folder not found: " + resolved }) }
        if (!st.isDirectory()) return json(res, 400, { error: "Target is not a folder" })
        if (isInsideApiDir(resolved)) return json(res, 400, { error: "Target is already inside the Pinokio api folder" })
        try {
          const linkPath = await linkExisting(name, resolved)
          return json(res, 200, { ok: true, path: linkPath, target: resolved })
        } catch (e) {
          return json(res, 400, { error: String(e && e.message ? e.message : e) })
        }
      })
      return
    }
    serveStatic(req, res, pathname)
  } catch (e) {
    json(res, 500, { error: String(e) })
  }
})

server.listen(PORT, "127.0.0.1", () => {
  console.log("Storage Manager: http://127.0.0.1:" + PORT)
  refreshApps()
})
