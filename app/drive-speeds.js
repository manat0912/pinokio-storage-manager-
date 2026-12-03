const fs = require("fs").promises
const path = require("path")
const { execFile, spawn } = require("child_process")
const { createInterface } = require("readline")
const { promisify } = require("util")
const { posixStorage } = require("./posix-storage")

const MiB = 1024 ** 2
const execFileAsync = promisify(execFile)
const script = path.join(__dirname, "windows-io.ps1")
const shellArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]
const options = { windowsHide: true }

async function probeDrive(directory) {
  let workDir
  let result
  try {
    const space = await fs.statfs(directory)
    if (space.bavail * space.bsize < 96 * MiB) {
      return { status: "unavailable", error: "Too little free space for a speed test." }
    }
    workDir = await fs.mkdtemp(path.join(directory, ".pinokio-speed-"))
    const samplePath = path.join(workDir, "sample.bin")
    let sample
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell.exe",
        [...shellArgs, "-Operation", "Probe", "-ProbeFile", samplePath],
        { ...options, timeout: 12000 })
      sample = JSON.parse(stdout)
    } else sample = await posixStorage("probe", samplePath)
    if (sample.read > 0 && sample.write > 0) {
      result = { status: "ready", read: sample.read, write: sample.write }
    } else {
      const unsupported = sample.unavailable || [1, 5, 50, 87].includes(sample.code)
      result = { status: unsupported ? "unavailable" : "failed", error: sample.error || "Incomplete speed test." }
    }
  } catch (error) {
    if (error.killed) result = { status: "failed", error: "The drive did not finish the speed test in time." }
    else if (error.path && !error.syscall?.startsWith("spawn") &&
        !["EACCES", "EPERM", "ENOTSUP", "ENOSYS", "ENOSPC", "EROFS"].includes(error.code)) {
      result = { status: "failed", error: "The drive could not be accessed during the speed test." }
    } else result = { status: "unavailable", error: "Windows could not run the speed test on this drive." }
  } finally {
    if (workDir) {
      try {
        await fs.unlink(path.join(workDir, "sample.bin")).catch(error => {
          if (error.code !== "ENOENT") throw error
        })
        await fs.rmdir(workDir)
      } catch {
        result = { status: "failed", error: "Could not remove the speed test folder " + workDir }
      }
    }
  }
  return result
}

function transferProfile(source, destination, singleLargeFile) {
  const read = source?.speed?.read
  const write = destination?.speed?.write
  const measured = Math.min(read || Infinity, write || Infinity)
  const unmeasured = !read || !write
  if (!unmeasured && source.bus === "NVMe" && destination.bus === "NVMe" && measured >= 128 * MiB) {
    return { workers: 16, rateMiB: null }
  }
  const buses = [source?.bus, destination?.bus]
  const external = buses.some(bus => !bus || bus === "USB" || bus === "Unknown")
  const sharedUsb = buses.every(bus => bus === "USB")
  const ceiling = unmeasured ? 16 : sharedUsb ? 64 : external ? 96 : 256
  const budget = Math.max(1, Math.min(ceiling, Math.floor(0.55 * measured / MiB)))
  let workers = 1
  if (!singleLargeFile && budget >= 32) workers = budget >= 80 ? 4 : 2
  // Robocopy can throttle each active file, so split the budget between workers.
  return { workers, rateMiB: Math.floor(budget / workers) }
}

function watchCopy(copy, onBytes) {
  if (!copy.pid) return
  const watcher = spawn("powershell.exe",
    [...shellArgs, "-Operation", "Watch", "-CopyPid", String(copy.pid), "-OwnerPid", String(process.pid)],
    { ...options, stdio: ["ignore", "pipe", "ignore"] })
  watcher.on("error", () => {})
  const lines = createInterface({ input: watcher.stdout })
  lines.on("line", (line) => {
    const bytes = Number(line)
    if (Number.isSafeInteger(bytes) && bytes > 0) onBytes(bytes)
  })
  copy.once("close", () => watcher.kill())
}

module.exports = { probeDrive, transferProfile, watchCopy }
