const fsp = require("fs").promises
const path = require("path")
const child_process = require("child_process")
const { promisify } = require("util")

const execFile = promisify(child_process.execFile)

// Marker written into the generated launcher so it can always be recognised
// and restored, even after an update overwrites it.
const SHIM_MARK = "pinokio-storage-manager-webui-shim"
const SHIM_BACKUP = "pinokio.relocated-original.js"

// Rewrites only the app's own pinokio.js, keeping the original next to it.
// ---------------------------------------------------------------------------
// Relocation-safe launcher
//
// Node resolves a directory junction or symlink when it loads a module, so a
// launcher living behind the link reports its *physical* folder. Pinokio
// records running scripts and local variables under the *logical*
// PINOKIO_HOME/api path instead, so `info.running()` / `info.local()` miss for
// relocated apps and the "Open Web UI" entry never appears even though the app
// is running and its URL is registered. The wrapper below resolves the same
// state through the logical path, without changing the app's own launcher.
// ---------------------------------------------------------------------------
function shimSource(rel) {
  return `// ${SHIM_MARK}
// Installed by Pinokio Storage Manager because this app lives on another drive
// behind a directory link. Node resolves that link, so this launcher reports
// its physical folder while Pinokio records running scripts and local
// variables under the app's PINOKIO_HOME/api (logical) path. Wrapping \`info\`
// with the logical path keeps the Web UI entry working after a move.
//
// Reversible: restore ${SHIM_BACKUP} over this file to undo.
const path = require("path")
const original = require("./${SHIM_BACKUP}")
const REL = ${JSON.stringify(rel)}

function scopedInfo(kernel, info) {
  const base = info || {}
  if (!kernel || typeof kernel.path !== "function" || typeof kernel.status !== "function") {
    return base
  }
  const root = path.resolve(kernel.path("api"), REL)
  const scoped = Object.create(base)
  scoped.running = function (...args) {
    try {
      return kernel.status(path.resolve(root, ...args))
    } catch (error) {
      return base.running ? base.running(...args) : false
    }
  }
  scoped.local = function (...args) {
    const target = path.resolve(root, ...args)
    if (typeof kernel.local === "function") {
      try {
        const local = kernel.local(target)
        if (local && Object.keys(local).length) return local
      } catch (error) {}
    }
    return typeof base.local === "function" ? base.local(...args) : {}
  }
  if (typeof kernel.global === "function") {
    scoped.global = function (...args) {
      try {
        return kernel.global(path.resolve(root, ...args)) || {}
      } catch (error) {
        return base.global ? base.global(...args) : {}
      }
    }
  }
  return scoped
}

if (!original || typeof original !== "object") {
  module.exports = original
} else if (typeof original.menu !== "function") {
  module.exports = original
} else {
  module.exports = Object.assign({}, original, {
    // Must stay async: Pinokio only awaits a menu whose constructor is
    // AsyncFunction, otherwise it would store this Promise as the menu.
    menu: async function (kernel, info) {
      return original.menu(kernel, scopedInfo(kernel, info))
    },
  })
}
`
}

async function exists(file) {
  try {
    await fsp.lstat(file)
    return true
  } catch (error) {
    return false
  }
}

async function launcherInfo(appPath) {
  const direct = path.join(appPath, "pinokio.js")
  if (await exists(direct)) return { file: direct, rel: path.basename(appPath) }
  const nested = path.join(appPath, "pinokio", "pinokio.js")
  if (await exists(nested)) return { file: nested, rel: path.join(path.basename(appPath), "pinokio") }
  return null
}

async function inspectLauncher(file) {
  const probe = "const m = require(process.argv[1]);" +
    "process.stdout.write(JSON.stringify({ type: typeof m, menu: m && typeof m.menu, version: m && m.version ? String(m.version) : '' }))"
  try {
    const { stdout } = await execFile(process.execPath, ["-e", probe, file],
      { timeout: 20000, windowsHide: true, cwd: path.dirname(file) })
    const parsed = JSON.parse((stdout || "").trim() || "{}")
    return { ok: true, type: parsed.type, menu: parsed.menu, version: parsed.version }
  } catch (error) {
    const detail = String((error && error.stderr) || (error && error.message) || error).trim().split("\n")[0]
    return { ok: false, detail: detail || "the launcher could not be loaded" }
  }
}

// Read-only: tells the report whether the shim is already installed, without
// writing anything or loading the launcher.
async function launcherStatus(appPath) {
  const launcher = await launcherInfo(appPath)
  if (!launcher) {
    return { status: "missing", detail: "No pinokio.js was found in the app folder, so there is nothing to adapt." }
  }
  let current = ""
  try {
    current = await fsp.readFile(launcher.file, "utf8")
  } catch (error) {
    return { status: "missing", detail: "The launcher at " + launcher.file + " could not be read." }
  }
  if (current.includes(SHIM_MARK)) {
    return { status: "present", detail: "A relocation-safe launcher is already installed." }
  }
  return { status: "needed", detail: "A relocation-safe launcher would make the Web UI entry appear." }
}

async function ensureShim(appPath) {
  const launcher = await launcherInfo(appPath)
  if (!launcher) return { status: "skipped", detail: "This app has no Pinokio launcher to adapt." }
  let current = ""
  try {
    current = await fsp.readFile(launcher.file, "utf8")
  } catch (error) {
    return { status: "failed", detail: "The launcher could not be read: " + (error.message || error) }
  }
  if (current.includes(SHIM_MARK)) {
    return { status: "present", detail: "The relocation-safe launcher is already installed." }
  }
  const backup = path.join(path.dirname(launcher.file), SHIM_BACKUP)
  // An app update can replace the launcher after a shim was installed, leaving
  // the backup behind. The launcher on disk is then the newer baseline, so it
  // replaces the stale backup instead of blocking every later repair.
  const staleBackup = await exists(backup)
  const inspected = await inspectLauncher(launcher.file)
  if (!inspected.ok) {
    return { status: "skipped", detail: "The launcher could not be loaded safely: " + inspected.detail }
  }
  if (inspected.type !== "object") {
    return { status: "skipped", detail: "This launcher exports a function, so it does not use Pinokio's relative path helpers." }
  }
  if (inspected.menu !== "function") {
    return { status: "skipped", detail: "This launcher has no menu function to adapt." }
  }
  try {
    await fsp.writeFile(backup, current)
  } catch (error) {
    return { status: "failed", detail: "The original launcher could not be backed up: " + (error.message || error) }
  }
  try {
    await fsp.writeFile(launcher.file, shimSource(launcher.rel))
    const check = await inspectLauncher(launcher.file)
    if (!check.ok || check.type !== "object" || check.menu !== "function") {
      throw new Error(check.detail || "the adapted launcher did not load")
    }
  } catch (error) {
    await fsp.writeFile(launcher.file, current).catch(() => {})
    await fsp.rm(backup, { force: true }).catch(() => {})
    return { status: "failed", detail: "The adaptation was rolled back: " + (error.message || error) }
  }
  // The wrapper only helps launchers that read state through info.*. Say so
  // when the source clearly does something else, instead of implying a fix.
  const readsInfo = /\binfo\s*\.\s*(running|local|global|exists|ready)\b/.test(current)
  return {
    status: "installed",
    detail: "Installed a relocation-safe launcher. Original kept as " + SHIM_BACKUP + "." +
      (staleBackup ? " A stale backup from an earlier install was replaced." : "") +
      (readsInfo ? "" : " This launcher does not read state through info.*, so its Web UI entry may still need an upstream fix."),
  }
}

async function restoreShim(appPath) {
  const launcher = await launcherInfo(appPath)
  if (!launcher) return { status: "skipped", detail: "This app has no Pinokio launcher to restore." }
  let current = ""
  try {
    current = await fsp.readFile(launcher.file, "utf8")
  } catch (error) {
    return { status: "failed", detail: "The launcher could not be read: " + (error.message || error) }
  }
  const backup = path.join(path.dirname(launcher.file), SHIM_BACKUP)
  if (!current.includes(SHIM_MARK)) {
    // The launcher on disk is authoritative; a leftover backup no longer
    // corresponds to anything and would otherwise block future installs.
    if (await exists(backup)) {
      await fsp.rm(backup, { force: true })
      return { status: "restored", detail: "Removed a stale launcher backup; the launcher on disk was already current." }
    }
    return { status: "skipped", detail: "No relocation-safe launcher is installed." }
  }
  if (!(await exists(backup))) {
    return { status: "failed", detail: "The original launcher backup is missing, so nothing was changed." }
  }
  const original = await fsp.readFile(backup, "utf8")
  await fsp.writeFile(launcher.file, original)
  await fsp.rm(backup, { force: true })
  return { status: "restored", detail: "Restored the original launcher." }
}

module.exports = { ensureShim, restoreShim, launcherStatus }
