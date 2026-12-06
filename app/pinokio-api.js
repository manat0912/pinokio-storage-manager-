const http = require("http")
const https = require("https")
const fs = require("fs")
const path = require("path")
const os = require("os")
const crypto = require("crypto")

const TIMEOUT = 4000

// ---------------------------------------------------------------------------
// Small HTTP helpers. Everything talks to Pinokio's own loopback server, so
// the app never needs to know where Pinokio keeps its files.
// ---------------------------------------------------------------------------
function request(method, url, options) {
  const opts = options || {}
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(url)
    } catch (error) {
      resolve({ error: "Invalid URL: " + url })
      return
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      resolve({ error: "Only http and https URLs are supported" })
      return
    }
    const lib = target.protocol === "https:" ? https : http
    const headers = { Accept: "application/json, text/html;q=0.9, */*;q=0.8" }
    let payload = null
    if (opts.json) {
      payload = Buffer.from(JSON.stringify(opts.json))
      headers["Content-Type"] = "application/json"
      headers["Content-Length"] = payload.length
    }
    const req = lib.request({
      method,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: target.pathname + target.search,
      headers,
      timeout: opts.timeout || TIMEOUT,
    }, (res) => {
      if (opts.headersOnly) {
        resolve({ status: res.statusCode, headers: res.headers })
        res.destroy()
        return
      }
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        if (body.length < 4 * 1024 * 1024) body += chunk
      })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("timeout", () => req.destroy(new Error("Timed out after " + (opts.timeout || TIMEOUT) + " ms")))
    req.on("error", (error) => resolve({ error: error.message || String(error) }))
    if (payload) req.write(payload)
    req.end()
  })
}

async function getJson(url, timeout) {
  const res = await request("GET", url, { timeout })
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch (error) { json = null }
  }
  return { ...res, json }
}

// Any HTTP response means the server is up; only a transport error is a failure.
// Streamed bodies are dropped as soon as the headers arrive.
function ping(url, timeout) {
  return request("GET", url, { timeout: timeout || 2500, headersOnly: true })
}

// The Web UI talks to Pinokio over ws://<host>/; probe the same upgrade so a
// dead session is reported instead of being guessed at.
function probeSocket(origin) {
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(origin)
    } catch (error) {
      resolve({ ok: false, detail: "Invalid Pinokio URL" })
      return
    }
    const req = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: "/",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
      },
      timeout: 2500,
    })
    req.on("upgrade", (res) => {
      resolve({ ok: true, detail: "Pinokio accepted a WebSocket upgrade (" + res.statusCode + ")." })
      req.destroy()
    })
    req.on("response", (res) => {
      resolve({ ok: false, detail: "The WebSocket upgrade was refused with HTTP " + res.statusCode + "." })
      req.destroy()
    })
    req.on("timeout", () => req.destroy(new Error("Timed out")))
    req.on("error", (error) => resolve({ ok: false, detail: error.message || String(error) }))
    req.end()
  })
}

// ---------------------------------------------------------------------------
// Pinokio discovery
// ---------------------------------------------------------------------------
function pinokioPorts() {
  const ports = []
  try {
    const file = path.join(os.homedir(), ".pinokio", "config.json")
    const config = JSON.parse(fs.readFileSync(file, "utf8"))
    const port = Number(config && config.access && config.access.port)
    if (Number.isInteger(port) && port > 0) ports.push(port)
  } catch (error) {}
  if (!ports.includes(42000)) ports.push(42000)
  return ports
}

async function findPinokio() {
  for (const port of pinokioPorts()) {
    const origin = "http://127.0.0.1:" + port
    const res = await getJson(origin + "/pinokio/info", 2500)
    if (res.status === 200 && res.json) {
      const version = res.json.version || {}
      return {
        origin,
        port,
        info: res.json,
        version: version.pinokio || version.pinokiod || "",
      }
    }
  }
  return null
}

function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value)
}

// Registered values come from third-party launchers, so never assume a string
// that looks like a URL can actually be parsed.
function parseHttpUrl(value) {
  if (!isHttpUrl(value)) return null
  try {
    return new URL(value)
  } catch (error) {
    return null
  }
}

async function memoryUrl(server, scriptPath) {
  const res = await getJson(server.origin + "/pinokio/memory?filepath=" + encodeURIComponent(scriptPath), 2500)
  const rows = Array.isArray(res.json) ? res.json : []
  const row = rows.find((entry) => entry && entry.type === "local" && entry.key === "url")
  return row && parseHttpUrl(row.val) ? row.val : null
}

// ---------------------------------------------------------------------------
// The menu Pinokio renders, and its open request
// ---------------------------------------------------------------------------
function findMenuUrl(html, url) {
  if (!html || !url) return false
  const body = String(html)
  // :7860 and :7860/ are the same entry, so compare without a trailing slash.
  const target = String(url).replace(/\/+$/, "")
  for (const candidate of [String(url), target, target + "/"]) {
    if (body.includes(candidate)) return true
    const escaped = candidate.replace(/&/g, "&amp;")
    if (escaped !== candidate && body.includes(escaped)) return true
  }
  return false
}

async function readMenu(server, appName, url) {
  const res = await request("GET", server.origin + "/pinokio/sidebar/" + encodeURIComponent(appName), { timeout: 6000 })
  const html = res.body || ""
  return {
    items: (html.match(/<a\s/gi) || []).length,
    hasUrl: findMenuUrl(html, url),
  }
}

async function openNative(server, url) {
  const res = await request("POST", server.origin + "/pinokio/open",
    { json: { url, surface: "browser" }, timeout: 8000 })
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch (error) {}
  }
  if (res.status === 200 && json && json.success) {
    return {
      ok: true,
      detail: "Pinokio accepted the request to open " + url + " in its " + (json.surface_used || "browser") + " surface.",
    }
  }
  const detail = (json && json.error) || res.error || ("HTTP " + res.status)
  return { ok: false, detail: "Pinokio did not open the URL: " + detail }
}

module.exports = {
  findPinokio,
  memoryUrl,
  readMenu,
  openNative,
  ping,
  probeSocket,
  parseHttpUrl,
}
