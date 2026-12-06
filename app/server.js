const http = require("http")
const fs = require("fs")
const fsp = require("fs").promises
const path = require("path")
const child_process = require("child_process")
const { createInterface } = require("readline")
const { setTimeout: delay } = require("timers/promises")
const { promisify } = require("util")
const { probeDrive, transferProfile, watchCopy } = require("./drive-speeds")
const { verifyCopy } = require("./verify-copy")
const { posixStorage, checkForMounts, copyWithTar } = require("./posix-storage")
const webui = require("./webui")

const WINDOWS = process.platform === "win32"
const APP_DIR = path.resolve(__dirname, "..")
const HOME = path.resolve(APP_DIR, "..", "..")
const API_DIR = path.join(HOME, "api")
const PUBLIC_DIR = path.join(__dirname, "public")
const SELF_NAME = path.basename(APP_DIR)
const WORKER = path.join(__dirname, "scan-worker.js")
const FIREWALL_PS = path.join(__dirname, "firewall.ps1")
const execFile = promisify(child_process.execFile)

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
const pendingBackupCleanup = new WeakMap()
let jobCounter = 0
let scanProcess = null
let firewallBusy = false
const webuiBusy = new Set()
let drivesCache = { data: [], at: 0 }
let driveDiscovery = null
let driveScanActive = false
let driveScanError = null
const driveSpeeds = new Map()
const speedLifetime = 30 * 60 * 1000

function activeMigration() {
  return [...jobs.values()].some(job => job.status === "running")
}

function pauseAppScan() {
  if (scanProcess && !scanProcess.killed) scanProcess.kill()
}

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
  "$busByDisk = @{}",
  "Get-Disk -ErrorAction SilentlyContinue | ForEach-Object { $busByDisk[[int]$_.Number] = [string]$_.BusType }",
  "$busByLetter = @{}",
  "Get-Partition -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter -match '^[A-Z]$' } | ForEach-Object {",
  "  $busByLetter[[string]$_.DriveLetter] = $busByDisk[[int]$_.DiskNumber]",
  "}",
  "$volumes = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3' -ErrorAction SilentlyContinue",
  "if (!$volumes) {",
  "  [IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -in 'Fixed','Removable' } | ForEach-Object {",
  "    [pscustomobject]@{ device=$_.Name.Substring(0,2); volume=$_.VolumeLabel; fs=$_.DriveFormat; size=$_.TotalSize;",
  "      free=$_.AvailableFreeSpace; type=[int]$_.DriveType; bus=$busByLetter[$_.Name.Substring(0,1)] }",
  "  } | ConvertTo-Json -Compress",
  "  return",
  "}",
  "@($volumes | Where-Object { $_.DeviceID -and $_.FileSystem } | ForEach-Object {",
  "  [pscustomobject]@{",
  "    device = $_.DeviceID",
  "    volume = $_.VolumeName",
  "    fs = $_.FileSystem",
  "    size = [double]$_.Size",
  "    free = [double]$_.FreeSpace",
  "    type = [int]$_.DriveType",
  "    serial = $_.VolumeSerialNumber",
  "    bus = $busByLetter[$_.DeviceID.Substring(0,1)]",
  "  }",
  "}) | ConvertTo-Json -Compress"
].join("\n")

async function discoverDrives() {
  try {
    if (!WINDOWS) return await posixStorage("discover")
    const { stdout } = await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", DISCOVER_PS],
      { windowsHide: true, timeout: 12000 })
    const volumes = JSON.parse(stdout.trim() || "[]")
    return (Array.isArray(volumes) ? volumes : [volumes])
  } catch {
    return []
  }
}

async function getDrives() {
  if (Date.now() - drivesCache.at <= 10000) return drivesCache.data
  if (!driveDiscovery) {
    driveDiscovery = discoverDrives().then(data => {
      const connected = new Set(data.map(driveKey))
      for (const key of driveSpeeds.keys()) {
        if (!connected.has(key)) driveSpeeds.delete(key)
      }
      drivesCache = { data, at: Date.now() }
      driveDiscovery = null
      return data
    })
  }
  return driveDiscovery
}

function driveKey(drive) {
  return [drive.device, drive.serial, drive.volumeId, drive.fs, drive.size, drive.bus].join("|")
}

function windowsDrive(directory) {
  return path.parse(directory).root.slice(0, 2).toUpperCase()
}

function driveForLocation(drives, directory, volumeId) {
  if (WINDOWS) return drives.find(drive => drive.device === windowsDrive(directory))
  const matches = drives.filter(drive => drive.volumeId === String(volumeId))
  return matches.find(drive => {
    const relative = path.relative(drive.device, directory)
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."
  }) || matches[0]
}

function currentSpeed(drive) {
  const entry = driveSpeeds.get(driveKey(drive))
  if (entry && (entry.status === "scanning" || Date.now() - entry.at < speedLifetime)) return entry
  return null
}

async function measureSpeed(drive, directory, force = false) {
  const cached = currentSpeed(drive)
  if (!force && cached?.status === "ready") return cached
  const key = driveKey(drive)
  driveSpeeds.set(key, { status: "scanning" })
  const speed = { ...await probeDrive(directory), at: Date.now() }
  driveSpeeds.set(key, speed)
  return speed
}

async function scanDriveSpeeds() {
  driveScanActive = true
  driveScanError = null
  pauseAppScan()
  try {
    const drives = await getDrives()
    if (!drives.length) throw new Error("No local storage volumes were detected.")
    const appRoot = await fsp.realpath(APP_DIR)
    const appDrive = driveForLocation(drives, appRoot, (await fsp.stat(appRoot, { bigint: true })).dev)
    for (const drive of drives) {
      if (drive.device === appDrive?.device) {
        await measureSpeed(drive, APP_DIR, true)
      } else if (WINDOWS) {
        await measureSpeed(drive, drive.device + path.sep, true)
      } else if (drive.writable) {
        try {
          await checkVolume(drive)
          const existing = path.join(drive.device, "PinokioApps")
          const writableRoot = await fsp.access(drive.device, fs.constants.W_OK | fs.constants.X_OK)
            .then(() => true, () => false)
          const directory = writableRoot ? drive.device : existing
          if (String((await fsp.stat(directory, { bigint: true })).dev) !== drive.volumeId) {
            throw new Error("The speed test folder is on a different volume.")
          }
          await measureSpeed(drive, directory, true)
        } catch (error) {
          driveSpeeds.set(driveKey(drive), { status: "failed", error: error.message, at: Date.now() })
        }
      }
    }
  } catch (error) {
    driveScanError = error.message
  } finally {
    driveScanActive = false
    refreshApps()
  }
}

// ---------------------------------------------------------------------------
// App enumeration + size scan (delegated to a worker process)
// ---------------------------------------------------------------------------
function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink() } catch (e) { return false }
}

function validAppName(name) {
  return typeof name === "string" && name.length > 0 && !name.startsWith(".") &&
    !/[\/\x00]/.test(name) && (!WINDOWS || (!/[\\:*?"<>|\x01-\x1f]/.test(name) && !/[. ]$/.test(name)))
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
    let st
    try { st = fs.lstatSync(full) } catch (e) { continue }
    if (!st.isDirectory() && !st.isSymbolicLink()) continue
    const relocated = st.isSymbolicLink()
    let target = null
    let targetExists = true
    if (relocated) {
      try {
        target = fs.readlinkSync(full)
        targetExists = fs.existsSync(path.resolve(path.dirname(full), target))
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
      largestFile: null,
      archiveBytes: null,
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
      a.largestFile = p.largestFile
      a.archiveBytes = p.archiveBytes
      a.scanning = false
    }
  }
  state.apps = apps

  // Size estimates can wait while the drives are busy copying an app.
  if (driveScanActive || activeMigration()) {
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
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    if (child.killed) return
    let row
    try { row = JSON.parse(line) } catch (e) { return }
    const app = state.apps.find((a) => a.name === row.name)
    if (!app) return
    app.scanning = false
    if (row.error == null) {
      app.sizeBytes = row.size
      app.sizeText = fmtBytes(row.size)
      app.fileCount = row.fileCount
      app.largestFile = row.largestFile
      app.archiveBytes = row.archiveBytes
    }
  })
  child.on("close", () => { scanProcess = null; state.scanning = state.apps.some((a) => a.scanning) })
  child.on("error", () => { state.apps.forEach((a) => (a.scanning = false)); state.scanning = false })
}

// ---------------------------------------------------------------------------
// Migration engine
// ---------------------------------------------------------------------------
function copyWithRobocopy(source, destination, profile, onBytes) {
  const robocopy = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "robocopy.exe")
  // Keep Robocopy's output small and sample bytes written separately.
  const args = [source, destination, "/E", "/COPY:DAT", "/DCOPY:DAT", "/SL", "/SJ",
    "/MT:" + profile.workers, "/R:1", "/W:1", "/NFL", "/NDL", "/NP", "/NJH"]
  if (profile.rateMiB != null) args.push("/IORATE:" + profile.rateMiB + "M", "/IOMAXSIZE:1M")
  return new Promise((resolve, reject) => {
    const child = child_process.spawn(robocopy, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    watchCopy(child, onBytes)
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

async function checkVolume(drive) {
  const stats = await fsp.stat(drive.device, { bigint: true })
  if (!stats.isDirectory() || String(stats.dev) !== drive.volumeId) {
    throw new Error("The target volume is no longer mounted at " + drive.device)
  }
}

function createAppLink(target, source) {
  return fsp.symlink(target, source, WINDOWS ? "junction" : "dir")
}

// Windows Firewall keys inbound allow rules by the executable's real path.
// After an app is relocated, its python.exe / node.exe live at a new path, so
// Windows treats them as brand-new programs and can silently block them (or
// prompt), which makes the app's web URL appear broken in Pinokio. Pre-adding
// allow rules for the relocated interpreters avoids the prompt entirely.
// This is best-effort: adding rules requires elevation, so the first run asks
// for administrator approval once and failures are only logged, never failing
// the migration. The junction keeps the app's Pinokio path (C:\pinokio\api\<app>)
// unchanged, so the captured web URL is not altered.
async function allowAppFirewall(appPath, appName, linkPath) {
  const result = { added: 0, existing: 0, excluded: 0, excludedExisting: 0, errors: [] }
  if (!WINDOWS) return result
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", FIREWALL_PS, "-AppName", appName, "-AppRoot", appPath,
  ]
  // The app is launched through its original Pinokio path, which is the link.
  if (linkPath) args.push("-LinkRoot", linkPath)
  try {
    // The first run asks for administrator approval once, for every rule.
    const { stdout } = await execFile("powershell.exe", args, { windowsHide: true, timeout: 300000 })
    let rows = []
    try {
      const payload = JSON.parse((stdout || "").trim() || "{}")
      rows = Array.isArray(payload) ? payload : Array.isArray(payload.rules) ? payload.rules : []
    } catch {}
    for (const row of rows) {
      if (row.kind === "defender") {
        if (row.action === "added") result.excluded++
        else if (row.action === "exists") result.excludedExisting++
        else if (row.action === "error") result.errors.push("Defender: " + (row.error || "exclusion failed"))
        else if (row.action === "skipped") result.defenderNote = row.error || "Windows Defender settings are unavailable."
        continue
      }
      if (row.action === "added") result.added++
      else if (row.action === "exists") result.existing++
      else if (row.action === "error") result.errors.push(row.error || "firewall error")
    }
  } catch (error) {
    result.errors.push(error.message || String(error))
  }
  return result
}

function logFirewall(log, firewall, appName) {
  if (!WINDOWS) return
  const firewallPart = "Firewall: " + firewall.added + " rule(s) added, " + firewall.existing + " already allowed"
  const defenderPart = "Windows Defender: " + firewall.excluded + " exclusion(s) added, " +
    firewall.excludedExisting + " already excluded" + (firewall.defenderNote ? " (" + firewall.defenderNote + ")" : "")
  if (firewall.errors.length) {
    log.push(firewallPart + ". " + defenderPart + ". " + firewall.errors.length + " failed (" +
      firewall.errors[0] + "). If " + appName + " cannot be reached, allow it in Windows Firewall.")
  } else {
    log.push(firewallPart + " for " + appName + ".")
    log.push(defenderPart + ".")
  }
}

function firewallSummary(firewall) {
  const parts = []
  if (firewall.added) parts.push(firewall.added + " firewall rule(s) added")
  if (firewall.existing) parts.push(firewall.existing + " firewall rule(s) already allowed")
  if (firewall.excluded) parts.push(firewall.excluded + " scan exclusion(s) added")
  if (firewall.excludedExisting) parts.push(firewall.excludedExisting + " scan exclusion(s) already present")
  if (firewall.defenderNote) parts.push("Windows Defender settings unavailable")
  if (firewall.errors.length) parts.push(firewall.errors.length + " failed (" + firewall.errors[0] + ")")
  return parts.join(", ") || "Nothing to change."
}

// A live app holds file locks and its Pinokio shell still points at the old
// folder, so copying it would produce a broken install. Detect processes that
// run from the app folder or name a file inside it before the copy starts.
async function runningAppProcesses(appPath) {
  if (!WINDOWS) return []
  const root = path.resolve(appPath)
  const quoted = (root.endsWith(path.sep) ? root : root + path.sep).toLowerCase().replace(/'/g, "''")
  const script = [
    "$root = '" + quoted + "'",
    "$names = @('python.exe', 'pythonw.exe', 'python3.exe', 'node.exe')",
    "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
    "  if ($_.ProcessId -eq $PID) { return $false }",
    "  $exe = $_.ExecutablePath; $cmd = $_.CommandLine",
    "  if (-not $exe) { return $false }",
    "  if ($exe.ToLowerInvariant().StartsWith($root, [StringComparison]::Ordinal)) { return $true }",
    "  ($names -contains [IO.Path]::GetFileName($exe)) -and $cmd -and $cmd.ToLowerInvariant().Contains($root)",
    "} | Select-Object -First 5 -Property ProcessId, Name | ConvertTo-Json -Compress",
  ].join("\n")
  try {
    const { stdout } = await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 20000 })
    const parsed = JSON.parse((stdout || "").trim() || "[]")
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter(Boolean)
      .map(row => (row.Name || "process") + " (" + row.ProcessId + ")")
  } catch {
    return []
  }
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

async function checkDirectory(directory, expected) {
  const stats = await fsp.lstat(directory, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink() ||
      (expected && (expected.dev !== stats.dev || expected.ino !== stats.ino))) {
    throw new Error("Folder changed at " + directory)
  }
  return stats
}

async function renameFolder(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to)
      return
    } catch (error) {
      if (attempt === 3 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error
      await delay(150 * (attempt + 1))
    }
  }
}

async function checkAppLink(src, dest, copied) {
  await checkDirectory(dest, copied)
  if (!(await fsp.lstat(src)).isSymbolicLink() ||
      path.relative(await fsp.realpath(dest), await fsp.realpath(src)) !== "") {
    throw new Error("Pinokio link does not resolve to " + dest)
  }
}

async function finishMigration(job, transfer, retry = false) {
  const { src, dest, copied, original, timeTolerance } = transfer
  const backupPath = job.backupPath
  job.phase = "cleanup"
  job.updatedAt = Date.now()
  try {
    await checkAppLink(src, dest, copied)
    if (await entryExists(backupPath)) {
      await checkDirectory(backupPath, original)
      const backupParent = path.dirname(await fsp.realpath(backupPath))
      if (path.relative(await fsp.realpath(API_DIR), backupParent) !== "") {
        throw new Error("Temporary backup is outside the Pinokio API folder")
      }
      if (retry) {
        // A failed cleanup may have deleted part of the backup already.
        await verifyCopy(backupPath, dest, timeTolerance, true)
        await checkDirectory(backupPath, original)
        await checkAppLink(src, dest, copied)
      }
      if (!WINDOWS) await checkForMounts(backupPath)
      await fsp.rm(backupPath, { recursive: true, maxRetries: 2 })
    }
  } catch (error) {
    throw new Error("Move is awaiting backup cleanup at " + backupPath + ". " + error.message)
  }
  pendingBackupCleanup.delete(job)
  job.backupPath = ""
  if (WINDOWS) {
    job.phase = "firewall"
    job.updatedAt = Date.now()
    const appName = path.basename(src)
    const firewall = await allowAppFirewall(dest, appName, src)
    logFirewall(job.log, firewall, appName)
    job.log.push("Pinokio link verified: the app keeps its original launch path, so its web URL is unchanged.")
  }
  // Node resolves the new directory link when Pinokio loads the app's
  // launcher, so the launcher reports its physical folder while Pinokio keys
  // running scripts and local variables by the Pinokio path. Adapting the
  // launcher here keeps the app's Web UI entry working after the move.
  job.phase = "webui"
  job.updatedAt = Date.now()
  // A finished transfer must not be reported as failed because of this step.
  let shim = { status: "skipped", detail: "" }
  try {
    shim = await webui.ensureShim(src)
  } catch (error) {
    shim = { status: "failed", detail: String(error && error.message ? error.message : error) }
  }
  if (shim.status === "installed") {
    job.log.push("Web UI compatibility: installed a relocation-safe launcher, so the app's Web UI entry keeps working.")
  } else if (shim.status === "present") {
    job.log.push("Web UI compatibility: the relocation-safe launcher is already installed.")
  } else if (shim.status === "failed") {
    job.log.push("Web UI compatibility was not installed (" + shim.detail + "). Use Repair Web UI Activation on the app.")
  }
  job.phase = "done"
  job.progress = 100
  job.status = "success"
  job.updatedAt = Date.now()
  job.log.push("Verified migration and removed the temporary backup.")
}

function runJob(job) {
  const cleanup = pendingBackupCleanup.get(job)
  job.status = "running"
  job.updatedAt = Date.now()
  job.error = null
  job.retryable = true
  pauseAppScan()
  if (!cleanup) {
    Object.assign(job, {
      phase: "preparing", progress: 0, copiedFiles: null, totalFiles: null,
      bytesCopied: null, totalBytes: null, transferLimit: null,
    })
  }
  const task = cleanup ? finishMigration(job, cleanup, true) : runMigration(job)
  task.catch(error => {
    job.status = "error"
    job.error = error.message || String(error)
    job.updatedAt = Date.now()
  }).finally(refreshApps)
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
  runJob(job)
  return job
}

async function runMigration(job) {
  const appName = job.app
  const drive = job.drive
  const log = job.log
  const src = path.join(API_DIR, appName)
  const original = await checkDirectory(src)
  job.phase = "checking"
  job.updatedAt = Date.now()
  const running = await runningAppProcesses(src)
  if (running.length) {
    throw new Error("Stop " + appName + " before moving it. Still running: " + running.join(", ") +
      ". Close the app and its terminal, then start the move again.")
  }
  job.phase = "preparing"
  job.updatedAt = Date.now()
  const app = state.apps.find(a => WINDOWS ? a.name.toLowerCase() === appName.toLowerCase() : a.name === appName)
  const destRoot = path.join(WINDOWS ? drive + path.sep : drive, "PinokioApps")
  const dest = path.join(destRoot, appName)

  if (WINDOWS && drive === windowsDrive(src)) {
    throw new Error("Target drive is the same as the app's current drive.")
  }
  let selected
  if (!WINDOWS) {
    selected = (await getDrives()).find(volume => volume.device === drive)
    if (!selected?.writable) throw new Error("Select a mounted, writable local volume.")
    if (selected.volumeId === String(original.dev)) throw new Error("Select a different volume from the app's current volume.")
    await checkVolume(selected)
    await checkForMounts(src)
  }
  if (await entryExists(dest)) throw new Error("Destination already exists: " + dest)
  job.totalBytes = (WINDOWS ? app?.sizeBytes : app?.archiveBytes) ?? null
  job.totalFiles = app?.fileCount ?? null
  let largestFile = app?.largestFile ?? 0

  log.push("Creating " + destRoot)
  await fsp.mkdir(destRoot, { recursive: true })
  const sourcePath = await fsp.realpath(src)
  const destinationPath = await fsp.realpath(destRoot)
  const targetDisk = (await fsp.stat(destinationPath, { bigint: true })).dev
  if (selected && (String(targetDisk) !== selected.volumeId ||
      path.relative(path.join(await fsp.realpath(drive), "PinokioApps"), destinationPath) !== "")) {
    throw new Error("The target folder must be directly inside the selected volume.")
  }
  const relative = path.relative(sourcePath, destinationPath)
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
    throw new Error("Destination resolves inside the app folder: " + destRoot)
  }
  job.phase = "measuring"
  const volumes = await getDrives()
  const sourceProbeDir = (await fsp.stat(APP_DIR, { bigint: true })).dev === original.dev ? APP_DIR : path.dirname(sourcePath)
  const sourceVolume = driveForLocation(volumes, sourcePath, original.dev)
  const destinationVolume = selected || driveForLocation(volumes, destinationPath, targetDisk)
  const profiles = []
  for (const [detected, probeDirectory] of [[sourceVolume, sourceProbeDir], [destinationVolume, destRoot]]) {
    const volume = detected || { device: probeDirectory }
    const speed = await measureSpeed(volume, probeDirectory)
    if (speed.status === "failed") throw new Error(volume.device + " speed test stopped. " + speed.error)
    profiles.push({ ...volume, speed })
  }
  if (job.totalBytes == null) {
    job.phase = "sizing"
    try {
      const { stdout } = await execFile(process.execPath, [WORKER, API_DIR, JSON.stringify([appName])], { windowsHide: true })
      const size = JSON.parse(stdout)
      if (!size.error) {
        job.totalBytes = WINDOWS ? size.size : size.archiveBytes
        job.totalFiles = size.fileCount
        largestFile = size.largestFile
      }
    } catch {}
  }

  const singleLargeFile = largestFile >= 64 * 1024 ** 2 && largestFile >= job.totalBytes / 2
  const profile = transferProfile(...profiles, singleLargeFile)
  job.transferLimit = profile.rateMiB == null ? null : profile.rateMiB * profile.workers * 1024 ** 2
  const stagingRoot = await fsp.mkdtemp(path.join(destRoot, ".pinokio-transfer-"))
  const stagedApp = path.join(stagingRoot, appName)
  let transfer

  try {
    job.phase = "copying"
    job.updatedAt = Date.now()
    log.push((WINDOWS ? profile.workers + " copy workers" : "Streaming files") +
      (job.transferLimit ? " · " + fmtBytes(job.transferLimit) + "/s requested" : ""))
    const reportBytes = bytes => {
      if (job.phase !== "copying" || job.status !== "running") return
      job.bytesCopied = job.totalBytes == null ? bytes : Math.min(bytes, job.totalBytes)
      if (job.totalBytes > 0) job.progress = Math.min(98, Math.floor(100 * job.bytesCopied / job.totalBytes))
      job.updatedAt = Date.now()
    }
    if (WINDOWS) await copyWithRobocopy(src, stagedApp, profile, reportBytes)
    else await copyWithTar(src, stagedApp, job.transferLimit, reportBytes)
    job.phase = "verifying"
    job.progress = 99
    job.copiedFiles = job.totalFiles
    job.bytesCopied = job.totalBytes
    job.updatedAt = Date.now()
    const fat = /^(?:FAT(?:32)?|exFAT|vfat|msdos)$/i.test(destinationVolume?.fs || "")
    const timeTolerance = fat ? 2000 : destinationVolume?.fs === "hfs" ? 1000 : WINDOWS ? 0 : 1
    if (!WINDOWS) await checkForMounts(src)
    await checkDirectory(stagedApp)
    await verifyCopy(src, stagedApp, timeTolerance)
    await checkDirectory(src, original)
    if (await entryExists(dest)) throw new Error("Destination already exists: " + dest)

    job.phase = "linking"
    job.updatedAt = Date.now()
    let backupPath = src + ".pinokio-backup"
    let i = 1
    while (await entryExists(backupPath)) backupPath = src + ".pinokio-backup-" + (i++)
    log.push("Renaming original to " + path.basename(backupPath))
    await renameFolder(src, backupPath)
    job.backupPath = backupPath

    let published = false
    let linked = false
    let copied
    try {
      await renameFolder(stagedApp, dest)
      published = true
      copied = await checkDirectory(dest)
      log.push("Creating Pinokio link: " + src + " => " + dest)
      await createAppLink(dest, src)
      linked = true
      await checkAppLink(src, dest, copied)
      transfer = { src, dest, copied, original, timeTolerance }
      pendingBackupCleanup.set(job, transfer)
    } catch (error) {
      try {
        if (linked) {
          const target = await fsp.readlink(src)
          if (path.relative(dest, target) !== "") throw new Error("The link at " + src + " changed.")
          await fsp.unlink(src)
        }
        await checkDirectory(backupPath, original)
        await renameFolder(backupPath, src)
        job.backupPath = ""
      } catch (rollbackError) {
        job.retryable = false
        throw new Error("Could not restore the original path. The original app is at " + backupPath +
          ". " + rollbackError.message)
      }
      if (published) {
        try {
          if (!copied) throw new Error("Could not verify the published folder. " + error.message)
          await checkDirectory(dest, copied)
          await renameFolder(dest, stagedApp)
        } catch (rollbackError) {
          throw new Error("The original path was restored. Could not clear the copy at " + dest + ". " + rollbackError.message)
        }
      }
      throw new Error("Could not finish the move. The original path was restored. " + error.message)
    }
  } finally {
    try {
      if (!WINDOWS) await checkForMounts(stagingRoot)
      await fsp.rm(stagingRoot, { recursive: true, force: true })
    } catch (error) {
      log.push("Could not remove temporary copy at " + stagingRoot + ": " + error.message)
    }
  }

  await finishMigration(job, transfer)
}

// Link an app folder that was already moved by hand.
async function linkExisting(name, target) {
  const linkPath = path.join(API_DIR, name)
  if (fs.existsSync(linkPath) || isLink(linkPath)) {
    throw new Error("Something already exists at " + linkPath)
  }
  await createAppLink(target, linkPath)
  await checkAppLink(linkPath, target)
  const firewall = await allowAppFirewall(target, name, linkPath)
  let shim = { status: "skipped", detail: "" }
  try {
    shim = await webui.ensureShim(linkPath)
  } catch (error) {
    shim = { status: "failed", detail: String(error && error.message ? error.message : error) }
  }
  refreshApps()
  return { linkPath, firewall, shim }
}

function isInsideApiDir(p, apiRoot) {
  const rel = path.relative(apiRoot, p)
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
  const drives = await getDrives()
  const apps = state.apps.map((a) => ({ ...a }))
  let homeDevice = WINDOWS ? windowsDrive(HOME) : null
  let homeVolumeId
  if (!WINDOWS) {
    const root = await fsp.realpath(API_DIR).catch(() => null)
    const info = root && await fsp.stat(root, { bigint: true }).catch(() => null)
    if (info) {
      homeVolumeId = String(info.dev)
      homeDevice = driveForLocation(drives, root, homeVolumeId)?.device || null
    }
  }
  return {
    platform: state.platform,
    home: state.home,
    apiDir: state.apiDir,
    homeDevice,
    scanning: state.scanning,
    drives: drives.map(drive => {
      const { serial, volumeId, ...visible } = drive
      return { ...visible, isHome: WINDOWS ? drive.device === homeDevice : volumeId === homeVolumeId, speed: currentSpeed(drive) }
    }),
    driveScanActive,
    driveScanError,
    moving: activeMigration(),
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
    const retry = pathname.match(/^\/api\/jobs\/(job-\d+)\/retry$/)
    if (retry && req.method === "POST") {
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
        return json(res, 415, { error: "Use application/json to retry a transfer." })
      }
      const job = jobs.get(retry[1])
      if (!job) return json(res, 404, { error: "Transfer job not found." })
      if (job.status !== "error" || !job.retryable) {
        return json(res, 409, { error: "This transfer cannot be retried." })
      }
      if (driveScanActive || activeMigration()) {
        return json(res, 409, { error: "Wait for the current drive scan or transfer to finish." })
      }
      job.log.push("Retrying " + (pendingBackupCleanup.has(job) ? "backup cleanup." : "the transfer."))
      runJob(job)
      return json(res, 202, { jobId: job.id, job })
    }
    if (pathname === "/api/drive-scan" && req.method === "POST") {
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
        return json(res, 415, { error: "Use application/json to start a drive speed scan." })
      }
      if (driveScanActive || activeMigration()) {
        return json(res, 409, { error: "Wait for the current drive scan or transfer to finish." })
      }
      scanDriveSpeeds()
      return json(res, 202, { scanning: true })
    }
    if (pathname === "/api/migrate" && req.method === "POST") {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        let payload
        try { payload = JSON.parse(body || "{}") } catch (e) { return json(res, 400, { error: "Invalid JSON" }) }
        const appName = payload?.app
        if (!validAppName(appName) || appName.toLowerCase() === SELF_NAME.toLowerCase()) {
          return json(res, 400, { error: "Invalid app name" })
        }
        if (typeof payload.drive !== "string" || !(WINDOWS ? /^[a-z]:$/i.test(payload.drive) :
            path.isAbsolute(payload.drive) && !payload.drive.includes("\0"))) {
          return json(res, 400, { error: WINDOWS ? "Select a destination drive letter" : "Select a mounted destination volume" })
        }
        const drive = WINDOWS ? payload.drive.toUpperCase() : payload.drive
        if (driveScanActive || activeMigration()) {
          return json(res, 409, { error: "Wait for the current drive scan or transfer to finish." })
        }
        const src = path.join(API_DIR, appName)
        let source
        try {
          source = fs.lstatSync(src, { throwIfNoEntry: false })
        } catch (error) {
          return json(res, 500, { error: error.message })
        }
        if (source?.isSymbolicLink()) return json(res, 400, { error: "App is already relocated via a link" })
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
        const name = String(payload?.name || "").trim()
        // Accept paths pasted with surrounding quotes (Windows "Copy as path")
        const target = String(payload?.target || "").trim().replace(/^["']+|["']+$/g, "").trim()
        if (!name || !target) return json(res, 400, { error: "name and target are required" })
        if (!validAppName(name)) {
          return json(res, 400, { error: "Invalid name" })
        }
        if (name.toLowerCase() === SELF_NAME.toLowerCase()) return json(res, 400, { error: "That name is reserved for Storage Manager" })
        if (!path.isAbsolute(target)) return json(res, 400, { error: "Target must be an absolute path" })
        let resolved
        let st
        try {
          resolved = await fsp.realpath(target)
          st = await fsp.stat(resolved)
        } catch {
          return json(res, 404, { error: "Target folder not found: " + target })
        }
        if (!st.isDirectory()) return json(res, 400, { error: "Target is not a folder" })
        const apiRoot = await fsp.realpath(API_DIR).catch(() => API_DIR)
        if (isInsideApiDir(resolved, apiRoot)) return json(res, 400, { error: "Target is already inside the Pinokio api folder" })
        try {
          const result = await linkExisting(name, resolved)
          let webuiMessage = null
          if (result.shim && result.shim.status === "installed") webuiMessage = "Web UI compatibility installed"
          else if (result.shim && result.shim.status === "failed") webuiMessage = "Web UI compatibility failed: " + result.shim.detail
          let firewallMessage = null
          if (result.firewall) {
            const fw = result.firewall
            const parts = []
            if (fw.added) parts.push(fw.added + " firewall rule(s) added")
            if (fw.existing) parts.push(fw.existing + " already allowed")
            if (fw.errors.length) parts.push(fw.errors.length + " failed (run as administrator to allow)")
            firewallMessage = parts.join(", ") || null
          }
          return json(res, 200, { ok: true, path: result.linkPath, target: resolved, firewall: firewallMessage, webui: webuiMessage })
        } catch (e) {
          return json(res, 400, { error: String(e && e.message ? e.message : e) })
        }
      })
      return
    }
    // Repairs a relocated app that still lacks firewall rules or scan
    // exclusions, for example when the administrator prompt was dismissed
    // during the move. Only missing settings are changed, so calling it again
    // asks for nothing when everything is already in place.
    if (pathname === "/api/firewall" && req.method === "POST") {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", async () => {
        let payload
        try { payload = JSON.parse(body || "{}") } catch (e) { return json(res, 400, { error: "Invalid JSON" }) }
        const name = payload?.app
        if (!validAppName(name)) return json(res, 400, { error: "Invalid app name" })
        const app = listApps().find((a) => a.name === name)
        if (!app || !app.relocated) return json(res, 400, { error: "Only a relocated app needs this." })
        if (!app.target || !path.isAbsolute(app.target)) {
          return json(res, 400, { error: "The link target for " + name + " is unavailable." })
        }
        if (!app.targetExists) return json(res, 400, { error: "Connect the drive that holds " + name + " first." })
        if (firewallBusy) return json(res, 409, { error: "A firewall update is already running." })
        firewallBusy = true
        try {
          const result = await allowAppFirewall(path.resolve(app.target), name, app.path)
          return json(res, 200, { ...result, message: firewallSummary(result) })
        } finally {
          firewallBusy = false
        }
      })
      return
    }
    // Repairs Pinokio's native Web UI for a relocated app without restarting
    // it: resolves the link, proves the URL belongs to the app, adapts the
    // launcher so Pinokio can read its runtime state, and opens the URL in
    // Pinokio's own browser surface.
    if (pathname === "/api/webui" && req.method === "POST") {
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
        return json(res, 415, { error: "Use application/json to repair the Web UI." })
      }
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", async () => {
        let payload
        try { payload = JSON.parse(body || "{}") } catch (e) { return json(res, 400, { error: "Invalid JSON" }) }
        const name = payload?.app
        if (!validAppName(name)) return json(res, 400, { error: "Invalid app name" })
        const app = listApps().find((a) => a.name === name)
        if (!app) return json(res, 404, { error: "App folder not found: " + name })
        if (!app.relocated) return json(res, 400, { error: "Only a relocated app needs this." })
        // Only an explicit request changes anything; a bare payload is read-only.
        const action = payload?.action === "repair" ? "repair" : payload?.action === "restore" ? "restore" : "diagnose"
        if (action !== "restore" && !app.targetExists) {
          return json(res, 400, { error: "Connect the drive that holds " + name + " first." })
        }
        if (webuiBusy.has(name)) return json(res, 409, { error: "A Web UI repair is already running for " + name + "." })
        webuiBusy.add(name)
        try {
          const result = await webui.repair({
            app,
            apiDir: API_DIR,
            action,
            activate: action === "repair" && payload?.activate !== false,
          })
          refreshApps()
          return json(res, 200, result)
        } catch (e) {
          return json(res, 500, { error: String(e && e.message ? e.message : e) })
        } finally {
          webuiBusy.delete(name)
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
