const fs = require("fs")
const fsp = require("fs").promises
const path = require("path")
const child_process = require("child_process")
const { promisify } = require("util")

const { findPinokio, memoryUrl, readMenu, openNative, ping, probeSocket, parseHttpUrl } = require("./pinokio-api")
const { ensureShim, restoreShim, launcherStatus } = require("./launcher")

const execFile = promisify(child_process.execFile)
const WINDOWS = process.platform === "win32"

// ---------------------------------------------------------------------------
// Diagnose and repair Pinokio's native Web UI for an app living behind a
// directory link: process and port discovery, verification, the step list the
// panel shows, and the one open request Pinokio accepts.
// ---------------------------------------------------------------------------

function sameName(a, b) {
  if (a == null || b == null) return false
  return WINDOWS ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b)
}

// Pinokio keys running scripts and local variables by the app's Pinokio
// (logical) path, e.g. PINOKIO_HOME/api/<app>/start.js.
function runtimeFor(server, appName) {
  const scripts = Array.isArray(server.info && server.info.scripts) ? server.info.scripts : []
  const mine = scripts.filter((script) => script && sameName(script.app, appName))
  const url = mine.map((script) => script.local && script.local.url).find((value) => parseHttpUrl(value)) || null
  const start = mine.find((script) => /^start[^\\/]*\.js$/i.test(script.script_path || "")) || mine[0] || null
  return { scripts: mine, url, start }
}

// ---------------------------------------------------------------------------
// Processes and listening ports, used to prove that a URL belongs to this app
// instead of trusting whatever URL happens to be registered.
// ---------------------------------------------------------------------------
function psString(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

function asArray(value) {
  if (Array.isArray(value)) return value
  return value == null ? [] : [value]
}

function isInside(root, candidate) {
  if (!root || !candidate) return false
  const relative = path.relative(root, candidate)
  return relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")
}

function normalizeExe(value) {
  if (typeof value !== "string") return ""
  return value.replace(/\\\?\?\\/g, "").replace(/ \(deleted\)$/, "")
}

// A relocated app can be started through its Pinokio path, so Windows reports
// the interpreter under PINOKIO_HOME/api/<app> even though the files live on
// the other drive. Check both roots instead of only the physical one.
async function appProcesses(roots) {
  const list = [...new Set((Array.isArray(roots) ? roots : [roots])
    .filter(Boolean)
    .map((root) => path.resolve(root)))]
  if (!list.length) return { processes: [], ports: [] }
  if (WINDOWS) {
    const script = [
      "$roots = @(" + list.map((root) => psString(root + path.sep)).join(", ") + ")",
      "$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
      "  $exe = $_.ExecutablePath",
      "  if (-not $exe) { return $false }",
      "  $lower = $exe.ToLowerInvariant()",
      "  foreach ($root in $roots) { if ($lower.StartsWith($root.ToLowerInvariant())) { return $true } }",
      "  return $false",
      "} | Select-Object -First 40 ProcessId, Name, ExecutablePath)",
      "if ($procs.Count -eq 0) { '{\"processes\":[],\"ports\":[]}'; exit }",
      "$ids = @($procs | ForEach-Object { $_.ProcessId })",
      "$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique)",
      "[pscustomobject]@{ processes = $procs; ports = $ports } | ConvertTo-Json -Compress -Depth 4",
    ].join("\n")
    try {
      const { stdout } = await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 20000 })
      const parsed = JSON.parse((stdout || "").trim() || "{}")
      const processes = asArray(parsed.processes).map((row) => ({
        pid: row.ProcessId,
        name: row.Name || "",
        path: normalizeExe(row.ExecutablePath),
      }))
      const ports = asArray(parsed.ports).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
      return { processes, ports: [...new Set(ports)] }
    } catch (error) {
      return { processes: [], ports: [] }
    }
  }

  const matches = (exe) => {
    if (!exe) return false
    return list.some((root) => exe === root || exe.startsWith(root + path.sep))
  }
  const processes = []
  if (process.platform === "linux") {
    let entries = []
    try { entries = fs.readdirSync("/proc") } catch (error) { entries = [] }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const exe = normalizeExe(fs.readlinkSync("/proc/" + entry + "/exe"))
        if (matches(exe)) {
          processes.push({ pid: Number(entry), name: path.basename(exe), path: exe })
        }
      } catch (error) {}
    }
  } else {
    try {
      const { stdout } = await execFile("ps", ["-Ao", "pid=,comm="], { timeout: 10000 })
      for (const line of String(stdout || "").split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/)
        if (!match) continue
        const exe = normalizeExe(match[2].trim())
        if (matches(exe)) {
          processes.push({ pid: Number(match[1]), name: path.basename(exe), path: exe })
        }
      }
    } catch (error) {}
  }
  const ports = await listeningPorts(processes.map((proc) => proc.pid))
  return { processes, ports }
}

// Windows resolves the ports in the same PowerShell pass as appProcesses.
async function listeningPorts(pids) {
  if (!pids.length) return []
  try {
    const { stdout } = await execFile("lsof",
      ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-Fp"], { timeout: 10000 })
    const ports = []
    for (const line of String(stdout || "").split("\n")) {
      const match = line.trim().match(/^n.*:(\d+)$/)
      if (match) ports.push(Number(match[1]))
    }
    return [...new Set(ports)]
  } catch (error) {
    return []
  }
}

async function portOwners(port) {
  if (WINDOWS) {
    const script = [
      "$conns = @(Get-NetTCPConnection -State Listen -LocalPort " + port + " -ErrorAction SilentlyContinue)",
      "$ids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)",
      "if ($ids.Count -eq 0) { '{\"processes\":[]}'; exit }",
      "$procs = @($ids | ForEach-Object { Get-CimInstance Win32_Process -Filter \"ProcessId=$_\" -ErrorAction SilentlyContinue } | Select-Object ProcessId, Name, ExecutablePath)",
      "[pscustomobject]@{ processes = $procs } | ConvertTo-Json -Compress -Depth 4",
    ].join("\n")
    try {
      const { stdout } = await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 15000 })
      const parsed = JSON.parse((stdout || "").trim() || "{}")
      return asArray(parsed.processes).map((row) => ({
        pid: row.ProcessId,
        name: row.Name || "",
        path: normalizeExe(row.ExecutablePath),
      }))
    } catch (error) {
      return []
    }
  }
  try {
    const { stdout } = await execFile("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpn"], { timeout: 10000 })
    const owners = []
    let pid = null
    for (const line of String(stdout || "").split("\n")) {
      const trimmed = line.trim()
      if (trimmed.startsWith("p")) pid = Number(trimmed.slice(1))
      else if (trimmed.startsWith("c") && pid) owners.push({ pid, name: trimmed.slice(1), path: "" })
    }
    for (const owner of owners) {
      try { owner.path = normalizeExe(fs.readlinkSync("/proc/" + owner.pid + "/exe")) } catch (error) {}
    }
    return owners
  } catch (error) {
    return []
  }
}

function finish(result, status, message, ok) {
  result.status = status
  result.ok = ok === undefined ? status === "ready" : Boolean(ok)
  result.message = message
  return result
}

async function repair(options) {
  const app = options.app
  const apiDir = options.apiDir
  const activate = options.activate !== false
  const action = options.action === "diagnose" ? "diagnose" : options.action === "restore" ? "restore" : "repair"
  const steps = []
  const add = (id, label, status, detail) => {
    steps.push({ id, label, status, detail })
  }
  const logical = path.join(apiDir, app.name)
  const result = { app: app.name, action, steps, url: null, origin: null, opened: false }

  if (action === "restore") {
    const shim = await restoreShim(logical)
    add("launcher", "Launcher restoration", shim.status === "restored" ? "fixed" : shim.status === "failed" ? "fail" : "skip", shim.detail)
    return finish(result, shim.status === "failed" ? "failed" : "ready", shim.detail)
  }

  const server = await findPinokio()
  if (!server) {
    add("pinokio", "Pinokio runtime", "fail",
      "Pinokio is not answering on loopback. Start Pinokio, then run the repair again.")
    return finish(result, "failed", "Pinokio is not reachable on 127.0.0.1.")
  }
  result.origin = server.origin
  add("pinokio", "Pinokio runtime", "ok",
    "Pinokio " + (server.version || "") + " answered at " + server.origin + ".")

  // 1. The link Pinokio launches the app through.
  let physical = null
  if (!app.relocated) {
    add("link", "Application link", "skip", "This app is not on a linked folder, so it needs no repair.")
    physical = await fsp.realpath(logical).catch(() => null)
  } else {
    physical = await fsp.realpath(logical).catch(() => null)
    if (!physical) {
      add("link", "Application link", "fail",
        "The link at " + logical + " does not resolve. Reconnect the drive that holds " +
        (app.target || "the app") + ", then run the repair again.")
      return finish(result, "failed", "The relocated app's link is disconnected.")
    }
    const target = app.target ? path.resolve(path.dirname(logical), app.target) : physical
    add("link", "Application link", "ok", logical + " resolves to " + physical +
      (app.target && path.resolve(target) !== path.resolve(physical) ? " (link target recorded as " + target + ")" : ""))
  }

  // 2. Logical vs physical launcher identity: the cause of the missing menu.
  const resolvedLogical = await fsp.realpath(logical).catch(() => null)
  const comparedLogical = WINDOWS ? String(logical).toLowerCase() : String(logical)
  const comparedPhysical = resolvedLogical && WINDOWS ? String(resolvedLogical).toLowerCase() : String(resolvedLogical)
  const identityMismatch = Boolean(app.relocated && resolvedLogical && comparedLogical !== comparedPhysical)
  if (identityMismatch) {
    add("identity", "Application identity", "warn",
      "Pinokio loads this launcher from " + resolvedLogical + " while it records running scripts under " +
      logical + ". Relative helpers such as info.running() and info.local() therefore miss, which is why the Web UI entry disappears for moved apps.")
  } else {
    add("identity", "Application identity", "ok", "The Pinokio path and the launcher path are the same.")
  }

  // 3. Make the launcher read its state through the Pinokio path. This runs
  // before the URL check so a stopped app is already fixed for its next start.
  let shim = { status: "skipped", detail: "No change needed." }
  if (identityMismatch) {
    if (action === "diagnose") {
      // Read the launcher instead of assuming it still needs the adaptation.
      shim = await launcherStatus(logical)
    } else {
      shim = await ensureShim(logical)
    }
  }
  const shimStatus = shim.status === "installed" ? "fixed" : shim.status === "present" ? "ok" :
    shim.status === "failed" ? "fail" : shim.status === "needed" ? "warn" :
    shim.status === "missing" ? "warn" : "skip"
  add("launcher", "Launcher compatibility", shimStatus, shim.detail)

  // 4. The URL Pinokio registered for the app, plus what is actually running.
  let url = null
  const runtime = runtimeFor(server, app.name)
  if (runtime.url) url = runtime.url
  if (!url) {
    const startPath = path.join(logical, (runtime.start && runtime.start.script_path) || "start.js")
    url = await memoryUrl(server, startPath)
  }
  if (url && !parseHttpUrl(url)) {
    add("runtime", "Runtime URL", "warn", "Pinokio registered an unusable URL (" + url + ") for " + app.name +
      ". Pinokio only accepts this value from a running launcher, so restart the app from Pinokio once.")
    url = null
  }
  const roots = [logical, physical].filter(Boolean)
  const procs = await appProcesses(roots)
  const ports = new Set(procs.ports || [])
  let reachable = null
  let activationBlocked = false
  if (url) {
    const parsed = parseHttpUrl(url)
    const port = Number(parsed.port || 80)
    reachable = await ping(url)
    if (parsed.port && ports.size && !ports.has(port)) {
      // The registered URL is not a port this app listens on, so prefer the
      // port it is actually serving instead of opening a stale one.
      const found = await livePorts(procs.ports || [], port)
      if (found.length === 1) {
        add("runtime", "Runtime URL", "warn",
          "Pinokio still points at " + url + " but " + app.name + " is serving " + found[0].url +
          ". Restart the app from Pinokio once so the fixed launcher registers the new URL.")
        url = found[0].url
        reachable = await ping(url)
      } else if (found.length > 1) {
        activationBlocked = true
        add("runtime", "Runtime URL", "warn",
          "Pinokio still points at " + url + ", and " + app.name + " answers on " +
          found.map((entry) => entry.port).join(", ") +
          ". Which of them is the app is ambiguous, so nothing was opened. Restart the app from Pinokio once.")
      } else {
        add("runtime", "Runtime URL", "warn", "Pinokio has " + url + " registered for " + app.name + ".")
      }
    } else {
      add("runtime", "Runtime URL", "ok", "Pinokio registered " + url + " for " + app.name + ".")
    }
  } else {
    const found = await livePorts(procs.ports || [], null)
    if (found.length === 1) {
      url = found[0].url
      reachable = await ping(url)
      add("runtime", "Runtime URL", "warn",
        "Pinokio has no URL registered for " + app.name + ", but its server answers at " + url +
        ". It will be registered on the next start from Pinokio.")
    } else if (found.length > 1) {
      add("runtime", "Runtime URL", "warn",
        "Pinokio has no URL for " + app.name + " and several of its ports answer (" +
        found.map((entry) => entry.port).join(", ") + "), so the repair will not guess which one is the app.")
      return finish(result, "needs-restart", "Start " + app.name + " from Pinokio again so it registers its URL, then run the repair.")
    } else if (runtime.scripts.length) {
      add("runtime", "Runtime URL", "warn",
        app.name + " is running in Pinokio, but Pinokio has no URL for it. Restart the app from Pinokio once so the fixed launcher registers its URL, then run the repair again.")
      return finish(result, "needs-restart", "Restart " + app.name + " from Pinokio, then run the repair again.")
    } else {
      add("runtime", "Runtime URL", "fail",
        "Pinokio has no URL registered for " + app.name + " and no listening port was found in its folder. Start the app from Pinokio, then run the repair again.")
      return finish(result, "needs-start", "Start " + app.name + " from Pinokio, then run the repair again.")
    }
  }
  result.url = url

  // 5. Reachability.
  if (!reachable) reachable = await ping(url)
  if (reachable && !reachable.error) {
    add("reachable", "URL reachable", "ok", url + " answered with HTTP " + reachable.status + ".")
  } else {
    add("reachable", "URL reachable", "fail", url + " did not answer: " + ((reachable && reachable.error) || "unknown error"))
  }

  // 6. Ownership: the URL must belong to this app, not to another one.
  const port = Number(parseHttpUrl(url).port || 80)
  const sharedWith = (Array.isArray(server.info.scripts) ? server.info.scripts : [])
    .filter((script) => script && !sameName(script.app, app.name) && script.local && script.local.url === url)
    .map((script) => script.app)
  let owned = null
  let ownerDetail = ""
  if (ports.has(port)) {
    owned = true
    const named = (procs.processes || []).map((proc) => proc.name).filter(Boolean)
    ownerDetail = "Port " + port + " is held by " + (named.length ? named.join(", ") : "this app's process") + " in the app folder."
  } else {
    const owners = await portOwners(port)
    const resolvedOwners = owners.filter((owner) => owner.path)
    const inside = resolvedOwners.filter((owner) => roots.some((root) => isInside(root, owner.path)))
    const names = owners.map((owner) => owner.name || (owner.pid ? "pid " + owner.pid : "a process")).join(", ")
    if (inside.length) {
      owned = true
      ownerDetail = "Port " + port + " is held by " + inside.map((owner) => owner.name || ("pid " + owner.pid)).join(", ") + " in the app folder."
    } else if (owners.length && resolvedOwners.length === owners.length) {
      owned = false
      ownerDetail = "Port " + port + " belongs to " + names + ", which is outside " + app.name + "."
    } else if (owners.length) {
      // Windows can hide another process's image path; that is not proof the
      // port belongs elsewhere, so report it as unconfirmed instead.
      ownerDetail = "Port " + port + " is held by " + names + "; its path was not readable, so ownership could not be confirmed."
    } else {
      ownerDetail = "The owner of port " + port + " could not be determined, so ownership was not confirmed."
    }
  }
  if (sharedWith.length) {
    // A proven owner wins; otherwise two apps claiming one URL is ambiguous.
    if (owned !== true) owned = false
    ownerDetail += " Pinokio also registers the same URL for " + sharedWith.join(", ") + "."
  }
  add("owner", "URL belongs to app", owned === true ? "ok" : "warn", ownerDetail)

  // 7. The menu Pinokio would render right now.
  const menu = await readMenu(server, app.name, url)
  if (menu.hasUrl) {
    add("menu", "Web UI menu", "ok", "Pinokio's menu for " + app.name + " now lists " + url + ".")
  } else {
    add("menu", "Web UI menu", "warn",
      "Pinokio's menu for " + app.name + " does not list " + url + " yet (" + menu.items + " item(s)). " +
      "Reload Pinokio's window if it was open before the repair.")
  }

  // 8. The WebSocket the Web UI uses to stream terminals and events.
  const socket = await probeSocket(server.origin)
  add("socket", "WebSocket session", socket.ok ? "ok" : "warn",
    socket.ok ? socket.detail : socket.detail + " Reload Pinokio's window to reconnect it.")

  // 9. Activation in Pinokio's own browser surface. Best effort: Pinokio may
  // fall back to the system browser, so the menu entry is the real result and
  // nothing is opened that failed the checks above.
  if (!activate) {
    add("activate", "Native Web UI", "skip", "Activation was not requested.")
  } else if (owned === false) {
    add("activate", "Native Web UI", "fail",
      "Nothing was opened because " + url + " could not be confirmed as part of " + app.name + ".")
  } else if (activationBlocked) {
    add("activate", "Native Web UI", "skip",
      "Nothing was opened because the app's URL could not be identified with certainty.")
  } else if (!reachable || reachable.error) {
    add("activate", "Native Web UI", "skip",
      "Nothing was opened because " + url + " did not answer.")
  } else {
    const opened = await openNative(server, url)
    result.opened = opened.ok
    add("activate", "Native Web UI", opened.ok ? "ok" : "warn",
      opened.detail + (opened.ok ? "" : " Use the Web UI entry in Pinokio's menu instead."))
  }

  const failed = steps.some((step) => step.status === "fail")
  const warned = steps.some((step) => step.status === "warn")
  if (failed) return finish(result, "failed", "The repair did not finish. Review the failing step.")
  if (action === "diagnose" && shim.status === "needed") {
    // Reloading Pinokio cannot help here: the launcher itself still needs the
    // adaptation, so say that instead of reporting a ready app.
    return finish(result, "needs-repair",
      "The app is reachable, but its launcher still needs adaptation; run Repair Web UI Activation to install it.", false)
  }
  if (result.opened) {
    return finish(result, "ready", "The Web UI entry is available for " + app.name +
      ". Pinokio accepted a request to open it; if no window appeared, use the Web UI entry in the app's menu.")
  }
  if (menu.hasUrl) return finish(result, "ready", "The Web UI entry is available for " + app.name + ".")
  if (warned) return finish(result, "ready", "The app is reachable; reload Pinokio's window to pick up the new menu.")
  return finish(result, "ready", "No repair was needed.")
}

// All ports in the app's folder that answer HTTP. More than one is ambiguous:
// an app can expose a UI plus an API or metrics server, and guessing can open
// the wrong one.
async function livePorts(ports, exclude) {
  const found = []
  for (const port of ports) {
    if (exclude && Number(port) === Number(exclude)) continue
    const url = "http://127.0.0.1:" + port + "/"
    const res = await ping(url, 1500)
    if (res && !res.error) found.push({ port: Number(port), url })
  }
  return found
}

module.exports = { repair, ensureShim, restoreShim, launcherStatus }
