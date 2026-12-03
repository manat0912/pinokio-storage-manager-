const fs = require("fs").promises
const path = require("path")
const { execFile, spawn } = require("child_process")
const { pipeline } = require("stream/promises")
const { setTimeout: delay } = require("timers/promises")
const { performance } = require("perf_hooks")
const { promisify } = require("util")

const execFileAsync = promisify(execFile)
const helper = path.join(__dirname, "posix-storage.py")

async function posixStorage(operation, ...args) {
  const { stdout } = await execFileAsync("python3", [helper, operation, ...args], { timeout: 12000 })
  return JSON.parse(stdout)
}

async function checkForMounts(directory) {
  const root = await fs.realpath(directory)
  const mounts = await posixStorage("mounts")
  for (const mount of mounts) {
    const relative = path.relative(root, mount)
    if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
      throw new Error("A filesystem is mounted at " + mount + ". Unmount it before moving or removing this folder.")
    }
  }
}

function tarProcess(command, args, stdio, env) {
  const child = spawn(command, args, { stdio, env })
  let diagnostics = ""
  child.stderr.setEncoding("utf8").on("data", chunk => {
    diagnostics = (diagnostics + chunk).slice(-4096)
  })
  const result = new Promise(resolve => {
    child.once("error", error => resolve(error.message))
    child.once("close", (code, signal) => {
      resolve(diagnostics.trim() || (code === 0 ? "" : "tar ended with " + (signal || "exit " + code)))
    })
  })
  return { child, result }
}

async function copyWithTar(source, destination, bytesPerSecond, onBytes) {
  await fs.mkdir(destination)
  const mac = process.platform === "darwin"
  const command = mac ? "/usr/bin/tar" : "tar"
  const metadata = mac ? ["--mac-metadata", "--xattrs"] : ["--acls", "--xattrs"]
  const env = { ...process.env }
  delete env.TAR_OPTIONS
  delete env.COPYFILE_DISABLE
  const archive = tarProcess(command,
    ["-c", "--format=pax", "--one-file-system", ...metadata, ...(mac ? [] : ["--sparse"]),
      "-f", "-", "-C", source, "."],
    ["ignore", "pipe", "pipe"], env)
  const extract = tarProcess(command,
    ["-xp", "--no-same-owner", ...metadata, ...(mac ? [] : ["--xattrs-include=*"]),
      "-f", "-", "-C", destination],
    ["pipe", "ignore", "pipe"], env)

  let streamed = 0
  let nextWrite = performance.now()
  let lastReport = nextWrite
  async function* meter(chunks) {
    for await (const chunk of chunks) {
      if (bytesPerSecond) {
        const now = performance.now()
        nextWrite = Math.max(nextWrite, now - 8) + 1000 * chunk.length / bytesPerSecond
        if (nextWrite - now > 8) await delay(nextWrite - now)
      }
      yield chunk
      streamed += chunk.length
      if (performance.now() - lastReport >= 250) {
        onBytes(streamed)
        lastReport = performance.now()
      }
    }
  }

  let pipeError
  try {
    await pipeline(archive.child.stdout, meter, extract.child.stdin)
  } catch (error) {
    pipeError = error
    archive.child.kill()
    extract.child.kill()
  }
  const errors = (await Promise.all([archive.result, extract.result])).filter(Boolean)
  if (errors.length || pipeError) {
    throw new Error("Copy failed. " + (errors.join("\n") || pipeError.message))
  }
}

module.exports = { posixStorage, checkForMounts, copyWithTar }
