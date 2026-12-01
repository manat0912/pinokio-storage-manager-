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
let scanActive = false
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

  const toScan = apps.filter((a) => !a.relocated && a.sizeBytes == null).map((a) => a.name)
  if (!toScan.length) { state.scanning = false; return }
  state.scanning = true
  if (scanActive) return

  scanActive = true
  const child = child_process.spawn(process.execPath, [WORKER, API_DIR, JSON.stringify(toScan)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout.on("data", (chunk) => {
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
  child.on("close", () => { scanActive = false; state.scanning = state.apps.some((a) => a.scanning) })
  child.on("error", () => { scanActive = false; state.apps.forEach((a) => (a.scanning = false)); state.scanning = false })
}

// ---------------------------------------------------------------------------
// Migration engine
// ---------------------------------------------------------------------------
function runProcess(cmd, args, onLine) {
  return new Promise((resolve) => {
    const child = child_process.spawn(cmd, args, { windowsHide: true })
    let stdout = "", stderr = ""
    child.stdout.on("data", (d) => {
      const s = d.toString()
      stdout += s
      if (onLine) {
        for (const line of s.split("\n")) if (line) onLine(line)
      }
    })
    child.stderr.on("data", (d) => { const s = d.toString(); stderr += s; if (onLine) for (const line of s.split("\n")) if (line) onLine(line) })
    child.on("close", (code) => resolve({ code, stdout, stderr }))
    child.on("error", (err) => resolve({ code: -1, stdout, stderr: String(err) }))
  })
}

function startMigration(appName, drive) {
  const id = "job-" + (++jobCounter)
  const job = {
    id,
    app: appName,
    drive,
    status: "queued",
    phase: "preparing",
    progress: 0,
    copiedFiles: 0,
    totalFiles: null,
    bytesCopied: 0,
    totalBytes: 0,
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
  })
  return job
}

async function runMigration(job) {
  const appName = job.app
  const drive = job.drive
  const log = job.log
  job.status = "running"

  const src = path.join(API_DIR, appName)
  const app = state.apps.find((a) => a.name === appName)

  if (!fs.existsSync(src)) throw new Error("App folder not found: " + src)
  if (isLink(src)) throw new Error("This app is already relocated via a junction.")

  const srcRoot = path.parse(src).root
  const destRoot = path.join(drive + path.sep, "PinokioApps")
  const dest = path.join(destRoot, appName)

  if (drive.toUpperCase() === srcRoot.replace(/[\\/]$/, "").toUpperCase()) {
    throw new Error("Target drive is the same as the app's current drive.")
  }
  if (fs.existsSync(dest)) throw new Error("Destination already exists: " + dest)

  // total size from scan, fall back to a fresh compute
  let totalBytes = app && app.sizeBytes != null ? app.sizeBytes : 0
  let totalFiles = app && app.fileCount != null ? app.fileCount : null
  if (!totalBytes) {
    totalBytes = await dirSize(src)
  }
  job.totalBytes = totalBytes
  job.totalFiles = totalFiles

  // 1. ensure destination root
  job.phase = "preparing"
  log.push("Creating " + destRoot)
  await fsp.mkdir(destRoot, { recursive: true })

  // 2. copy
  job.phase = "copying"
  log.push("Copying files (robocopy)...")
  const robocopy = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "robocopy.exe")
  const rcArgs = [src, dest, "/E", "/COPY:DAT", "/DCOPY:DAT", "/R:1", "/W:1", "/XJ", "/MT:16"]
  const rc = await runProcess(robocopy, rcArgs, (line) => {
    if (/New File|New Dir/.test(line)) {
      job.copiedFiles++
      if (totalFiles) job.progress = Math.min(100, Math.round((job.copiedFiles / totalFiles) * 100))
      if (totalBytes) job.bytesCopied = Math.min(totalBytes, Math.round((totalBytes * job.progress) / 100))
    } else {
      const m = line.match(/^\s*(\d+(?:\.\d+)?)\s*%/)
      if (m && totalFiles == null) {
        const pct = parseFloat(m[1])
        job.progress = Math.min(100, Math.round(pct))
        if (totalBytes) job.bytesCopied = Math.min(totalBytes, Math.round((totalBytes * pct) / 100))
      }
    }
    job.updatedAt = Date.now()
  })

  // robocopy exit codes < 8 are success
  if (rc.code < 0 || rc.code >= 8) {
    throw new Error("Copy failed (robocopy exit " + rc.code + "). " + (rc.stderr || "").slice(0, 500))
  }
  job.progress = 100
  job.bytesCopied = totalBytes

  // 3. back up the original folder (rename)
  job.phase = "linking"
  let backupPath = src + ".pinokio-backup"
  let i = 1
  while (fs.existsSync(backupPath)) backupPath = src + ".pinokio-backup-" + (i++)
  log.push("Renaming original to " + path.basename(backupPath))
  await fsp.rename(src, backupPath)
  job.backupPath = backupPath

  // 4. create the junction at the original path
  log.push("Creating directory junction: " + src + " => " + dest)
  const mk = await runProcess("cmd.exe", ["/c", "mklink", "/J", src, dest])
  if (mk.code !== 0) {
    // rollback
    log.push("Junction failed (exit " + mk.code + "). Rolling back...")
    try { if (fs.existsSync(src)) await fsp.rm(src, { recursive: true, force: true }) } catch (e) {}
    await fsp.rename(backupPath, src)
    throw new Error("Failed to create junction: " + (mk.stderr || "").slice(0, 500))
  }

  // 5. verify
  if (!isLink(src)) {
    throw new Error("Junction was not created (verification failed).")
  }

  job.phase = "done"
  job.status = "success"
  job.updatedAt = Date.now()
  log.push("Migration complete.")
  refreshApps()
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

async function dirSize(dir) {
  let total = 0
  const stack = [dir]
  while (stack.length) {
    const p = stack.pop()
    let entries
    try { entries = await fsp.readdir(p, { withFileTypes: true }) } catch (e) { continue }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const full = path.join(p, ent.name)
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) { try { total += (await fsp.lstat(full)).size } catch (e) {} }
    }
  }
  return total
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
        const appName = payload.app
        const drive = payload.drive
        if (!appName || !drive) return json(res, 400, { error: "app and drive are required" })
        if (appName.includes("/") || appName.includes("\\") || appName.includes("..")) {
          return json(res, 400, { error: "Invalid app name" })
        }
        const src = path.join(API_DIR, appName)
        if (!fs.existsSync(src)) return json(res, 404, { error: "App not found: " + src })
        if (isLink(src)) return json(res, 400, { error: "App is already relocated via a junction" })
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
