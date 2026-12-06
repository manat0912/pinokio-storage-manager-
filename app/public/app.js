let state = null
let selectedApp = null
let selectedDrive = null
let webuiApp = null
const retrying = new Set()

const $ = (sel) => document.querySelector(/^[#.]/.test(sel) ? sel : "#" + sel)

function fmtBytes(n) {
  if (n == null || isNaN(n)) return ""
  const units = ["B", "KB", "MB", "GB", "TB"]
  let i = 0, v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i]
}

function fmtRate(bytesPerSecond) {
  const rate = bytesPerSecond / (1024 ** 2)
  return rate.toFixed(rate < 10 ? 1 : 0) + " MiB/s"
}

function toast(msg, kind) {
  const t = $("toast")
  t.textContent = msg
  t.className = "toast show" + (kind ? " " + kind : "")
  clearTimeout(t._t)
  t._t = setTimeout(() => (t.className = "toast"), 4000)
}

async function api(url, opts) {
  const res = await fetch(url, opts)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
  return data
}

function renderDrives(drives) {
  const el = $("drives")
  $("driveCount").textContent = drives.length + " drives"
  if (!drives.length) { el.innerHTML = '<div class="muted">No drives detected.</div>'; return }
  el.innerHTML = drives.map((d) => {
    const used = Math.max(0, (d.size || 0) - (d.free || 0))
    const pct = d.size ? (used / d.size) * 100 : 0
    const cls = pct > 90 ? "danger" : pct > 75 ? "warn" : "ok"
    const speed = d.speed
    let speedText = "Speed unmeasured"
    if (speed?.status === "ready") {
      speedText = `Read ${fmtRate(speed.read)} · Write ${fmtRate(speed.write)}`
    } else if (speed?.status === "scanning") {
      speedText = "Measuring read and write speeds…"
    } else if (speed?.error) {
      speedText = speed.error
    }
    return `
      <div class="drive">
        <div class="drive-row">
          <div class="drive-meta">
            <div class="drive-title">${escapeHtml(d.device || "")} ${escapeHtml(d.volume || "")}</div>
            <div class="drive-sub">${escapeHtml(d.fs || "")}${d.isHome ? " · Pinokio home" : ""}</div>
          </div>
          <div class="drive-free">${fmtBytes(d.free)} free</div>
        </div>
        <div class="bar"><div class="bar-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="drive-stats">
          <span>${fmtBytes(used)} used</span>
          <span>${fmtBytes(d.size)} total</span>
        </div>
        <div class="drive-sub drive-speed">${escapeHtml(speedText)}</div>
      </div>`
  }).join("")
}

function renderTargetDrives(drives) {
  const el = $("targetDrives")
  const candidates = drives.filter(d => d.device && !d.isHome && d.writable !== false)
  if (!candidates.some(d => d.device === selectedDrive)) selectedDrive = null
  if (!candidates.length) {
    el.innerHTML = '<div class="muted">No other writable volumes available.</div>'
    return
  }
  el.innerHTML = candidates.map((d) => {
    const free = d.free || 0
    return `
      <label class="radio-item ${selectedDrive === d.device ? "selected" : ""}">
        <input type="radio" name="target" value="${escapeHtml(d.device)}" ${selectedDrive === d.device ? "checked" : ""}>
        <span class="radio-dot"></span>
        <span class="radio-meta">
          <div class="radio-title">${escapeHtml(d.device)} — ${escapeHtml(d.volume || "")}</div>
          <div class="radio-sub">${fmtBytes(free)} free · ${escapeHtml(d.fs || "")}</div>
        </span>
      </label>`
  }).join("")
  el.querySelectorAll("input[name=target]").forEach((r) => {
    r.addEventListener("change", () => {
      selectedDrive = r.value
      renderTargetDrives(state.drives)
      updateMoveButton()
    })
  })
}

function renderApps(apps) {
  const el = $("apps")
  if (!apps.length) { el.innerHTML = '<div class="muted">No installed apps found.</div>'; return }
  el.innerHTML = apps.map((a) => {
    const cls = ["app"]
    if (a.name === selectedApp) cls.push("selected")
    if (a.relocated) cls.push("relocated")
    let loc, badge = ""
    if (a.relocated) {
      loc = a.target ? ("→ " + a.target) : "Relocated"
      badge = a.targetExists ? '<span class="badge relocated">linked</span>' : '<span class="badge disconnected">drive disconnected</span>'
    } else {
      loc = state?.homeDevice ? "Local · " + state.homeDevice : "Local"
    }
    const sizeHtml = a.scanning
      ? '<span class="app-size-val"><span class="spinner"></span></span>'
      : `<span class="app-size-val">${a.sizeText || "—"}</span>`
    return `
      <label class="${cls.join(" ")}">
        <input type="radio" name="app" value="${escapeHtml(a.name)}" ${a.name === selectedApp ? "checked" : ""} ${a.relocated ? "disabled" : ""}>
        <span class="app-check"></span>
        <span class="app-main">
          <span class="app-name">${escapeHtml(a.name)}${badge}</span>
          <span class="app-loc">${escapeHtml(loc)}</span>
        </span>
        <span class="app-size">${sizeHtml}</span>
        ${a.relocated && a.targetExists ? `<span class="app-actions">
          <button class="app-fw" data-webui="${escapeHtml(a.name)}" title="Restore this moved app's Web UI entry and open it inside Pinokio">Repair Web UI Activation</button>
          <button class="app-fw" data-firewall="${escapeHtml(a.name)}" title="Add firewall rules and scan exclusions only where they are missing">Allow firewall</button>
        </span>` : ""}
      </label>`
  }).join("")
  el.querySelectorAll("input[name=app]").forEach((r) => {
    r.addEventListener("change", () => {
      selectedApp = r.value
      renderApps(state.apps)
      updateMoveButton()
    })
  })
  $("appCount").textContent = apps.length + " apps"
}

function renderJobs(jobs) {
  const el = $("jobs")
  if (!jobs.length) { el.innerHTML = ""; return }
  const busy = state?.driveScanActive || jobs.some(job => job.status === "running")
  el.innerHTML = jobs.map((j) => {
    const done = j.status === "success" || j.status === "error"
    const percent = Math.max(0, Math.min(100, j.progress || 0))
    const phases = {
      preparing: "Preparing destination", checking: "Checking for running apps", measuring: "Checking drive speeds",
      sizing: "Measuring app size",
      copying: "Copying files", verifying: "Verifying copy", linking: "Creating Pinokio link",
      cleanup: "Removing original backup", firewall: "Allowing firewall and scan exclusions",
      webui: "Preparing the Web UI entry",
    }
    const phase = j.status === "success" ? "Complete" : j.status === "error" ? "Failed" : phases[j.phase]
    let detail = ""
    if (j.status === "success") {
      detail = "Copy verified and original backup removed."
    } else if (j.status === "error") {
      detail = j.error
    } else if (j.phase === "copying") {
      const size = j.totalBytes == null ? "" : `${fmtBytes(j.bytesCopied || 0)} / ${fmtBytes(j.totalBytes)}`
      const target = j.transferLimit ? `Target ${fmtRate(j.transferLimit)}` : "Full-speed NVMe"
      detail = [size, target].filter(Boolean).join(" · ")
    }
    return `
      <div class="job">
        <div class="job-head">
          <span class="job-title">${escapeHtml(j.app)} → ${escapeHtml(j.drive)}</span>
          <span class="job-phase">${done ? "" : '<span class="spinner"></span> '}${escapeHtml(phase)}</span>
        </div>
        <div class="job-progress">
          <progress max="100" value="${percent}" aria-label="${escapeHtml(j.app)} transfer progress"></progress>
          <span>${percent}%</span>
        </div>
        ${detail ? `<div class="${j.status === "error" ? "job-error" : "job-detail"}">${escapeHtml(detail)}</div>` : ""}
        ${j.status === "error" && j.retryable ? `
          <button class="btn btn-ghost job-retry" data-retry="${escapeHtml(j.id)}"
            ${busy || retrying.has(j.id) ? "disabled" : ""}>${j.phase === "cleanup" ? "Retry cleanup" : "Retry transfer"}</button>` : ""}
      </div>`
  }).join("")
}

function updateMoveButton() {
  const btn = $("moveBtn")
  btn.disabled = !(selectedApp && selectedDrive) || Boolean(state?.moving || state?.driveScanActive)
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

async function loadState() {
  try {
    state = await api("/api/state")
    if (!state.home) state.home = state.home || ""
    $("homePath").textContent = state.home || ""
    $("linkTarget").placeholder = state.platform === "win32"
      ? "E:\\PinokioApps\\ComfyUI" : state.platform === "darwin" ? "/Volumes/Apps/PinokioApps/ComfyUI" : "/mnt/apps/PinokioApps/ComfyUI"
    renderDrives(state.drives)
    renderApps(state.apps)
    renderTargetDrives(state.drives)
    updateMoveButton()
    const scanBtn = $("scanSpeedsBtn")
    scanBtn.disabled = !state.drives.length || state.driveScanActive || state.moving
    scanBtn.textContent = state.driveScanActive ? "Scanning…" : "Scan speeds"
    const scanError = $("driveScanError")
    scanError.textContent = state.driveScanError || ""
    scanError.hidden = !state.driveScanError
  } catch (e) {
    toast("Failed to load state: " + e.message, "error")
  }
}

async function loadJobs() {
  try {
    const jobs = await api("/api/jobs")
    renderJobs(jobs)
  } catch (e) {}
}

async function retryJob(button) {
  const id = button.dataset.retry
  if (retrying.has(id)) return
  retrying.add(id)
  button.disabled = true
  try {
    await api("/api/jobs/" + encodeURIComponent(id) + "/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    })
  } catch (error) {
    toast(error.message, "error")
  } finally {
    retrying.delete(id)
    await loadJobs()
  }
}

async function scanSpeeds() {
  $("scanSpeedsBtn").disabled = true
  try {
    await api("/api/drive-scan", { method: "POST", headers: { "Content-Type": "application/json" } })
  } catch (error) {
    toast(error.message, "error")
  }
  await loadState()
}

async function doMigrate() {
  if (!selectedApp || !selectedDrive) return
  const btn = $("moveBtn")
  btn.disabled = true
  btn.textContent = "Moving…"
  try {
    await api("/api/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: selectedApp, drive: selectedDrive }),
    })
    selectedApp = null
    toast("Migration started.", "success")
    loadJobs()
    loadState()
  } catch (e) {
    toast("Migration failed to start: " + e.message, "error")
  } finally {
    btn.textContent = "Move selected app"
    updateMoveButton()
  }
}

function updateLinkButton() {
  $("linkBtn").disabled = !($("linkTarget").value.trim() && $("linkName").value.trim())
}

async function doLink() {
  const target = $("linkTarget").value.trim().replace(/^["']+|["']+$/g, "").trim()
  const name = $("linkName").value.trim()
  if (!target || !name) return
  const btn = $("linkBtn")
  btn.disabled = true
  btn.textContent = "Linking…"
  try {
    const result = await api("/api/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, target }),
    })
    toast("Link created: " + name + (result.firewall ? " · " + result.firewall : "") +
      (result.webui ? " · " + result.webui : ""), "success")
    $("linkTarget").value = ""
    $("linkName").value = ""
    loadState()
  } catch (e) {
    toast("Link failed: " + e.message, "error")
  } finally {
    btn.textContent = "Create link"
    updateLinkButton()
  }
}

// Suggest the app name from the last folder segment of the pasted path
$("linkTarget").addEventListener("input", () => {
  const nameEl = $("linkName")
  if (!nameEl.dataset.edited) {
    const seg = $("linkTarget").value.trim().replace(/["']/g, "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || ""
    nameEl.value = seg
  }
  updateLinkButton()
})
$("linkName").addEventListener("input", () => {
  $("linkName").dataset.edited = $("linkName").value ? "1" : ""
  updateLinkButton()
})
$("linkBtn").addEventListener("click", doLink)

$("refreshBtn").addEventListener("click", loadState)
$("scanSpeedsBtn").addEventListener("click", scanSpeeds)
$("moveBtn").addEventListener("click", doMigrate)
$("jobs").addEventListener("click", event => {
  const button = event.target.closest("button[data-retry]")
  if (button) retryJob(button)
})

const WEBUI_ICON = { ok: "✓", fixed: "✓", warn: "!", fail: "✕", skip: "–" }

function renderWebui(result) {
  const panel = $("webuiPanel")
  panel.hidden = false
  $("webuiTitle").textContent = "Repair Web UI activation · " + result.app
  const message = $("webuiMessage")
  message.textContent = result.message || ""
  message.className = "webui-message " + (result.status === "failed" ? "fail" : result.ok ? "ok" : "warn")
  $("webuiSteps").innerHTML = (result.steps || []).map((step) => `
    <div class="webui-step ${escapeHtml(step.status)}">
      <span class="webui-icon">${WEBUI_ICON[step.status] || "•"}</span>
      <span class="webui-label">${escapeHtml(step.label)}</span>
      <span class="webui-detail">${escapeHtml(step.detail)}</span>
    </div>`).join("")
  const launcher = (result.steps || []).find((step) => step.id === "launcher")
  $("webuiRestore").hidden = result.action === "restore" ||
    !(launcher && (launcher.status === "fixed" || launcher.status === "ok"))
  webuiApp = result.app
}

async function repairWebui(button) {
  const name = button.dataset.webui
  button.disabled = true
  button.textContent = "Checking…"
  $("webuiPanel").hidden = false
  $("webuiTitle").textContent = "Repair Web UI activation · " + name
  $("webuiMessage").textContent = "Checking the link, the running app and Pinokio's runtime state…"
  $("webuiMessage").className = "webui-message"
  $("webuiSteps").innerHTML = ""
  $("webuiRestore").hidden = true
  webuiApp = name
  try {
    const result = await api("/api/webui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: name, action: "repair" }),
    })
    renderWebui(result)
    toast(name + " · " + result.message, result.ok ? "success" : "error")
  } catch (error) {
    $("webuiMessage").textContent = "Repair failed: " + error.message
    $("webuiMessage").className = "webui-message fail"
    toast("Web UI repair failed: " + error.message, "error")
  } finally {
    button.disabled = false
    button.textContent = "Repair Web UI Activation"
  }
}

async function restoreLauncher() {
  if (!webuiApp) return
  const button = $("webuiRestore")
  button.disabled = true
  try {
    const result = await api("/api/webui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: webuiApp, action: "restore" }),
    })
    renderWebui(result)
    toast(webuiApp + " · " + result.message, "success")
  } catch (error) {
    toast("Restore failed: " + error.message, "error")
  } finally {
    button.disabled = false
  }
}

$("webuiClose").addEventListener("click", () => { $("webuiPanel").hidden = true })
$("webuiRestore").addEventListener("click", restoreLauncher)

// A relocated app keeps working once its new paths are allowed, so this is the
// manual way in when the administrator prompt was skipped during the move.
$("apps").addEventListener("click", (event) => {
  const webuiButton = event.target.closest("button[data-webui]")
  if (webuiButton) {
    event.preventDefault()
    repairWebui(webuiButton)
  }
})

$("apps").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-firewall]")
  if (!button) return
  event.preventDefault()
  const name = button.dataset.firewall
  button.disabled = true
  button.textContent = "Waiting…"
  try {
    const result = await api("/api/firewall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: name }),
    })
    toast(name + " · " + result.message, "success")
  } catch (error) {
    toast("Firewall update failed: " + error.message, "error")
  } finally {
    button.disabled = false
    button.textContent = "Allow firewall"
  }
})

loadState()
setInterval(loadState, 3000)
setInterval(loadJobs, 1000)
