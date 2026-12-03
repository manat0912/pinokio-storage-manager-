const fs = require("fs")
const path = require("path")

const apiDir = process.argv[2]
let names = []
try { names = JSON.parse(process.argv[3] || "[]") } catch (e) { names = [] }

function dirSize(dir) {
  let total = 0
  let count = 0
  let largestFile = 0
  const stack = [dir]
  while (stack.length) {
    const p = stack.pop()
    let entries
    try { entries = fs.readdirSync(p, { withFileTypes: true }) } catch (e) { continue }
    for (const ent of entries) {
      const full = path.join(p, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile()) {
        try {
          const size = fs.lstatSync(full).size
          total += size
          count++
          largestFile = Math.max(largestFile, size)
        } catch (e) {}
      }
    }
  }
  return { size: total, fileCount: count, largestFile }
}

for (const name of names) {
  const full = path.join(apiDir, name)
  let size = 0
  let fileCount = 0
  let largestFile = 0
  let error = null
  try {
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) {
      error = "junction"
    } else if (st.isDirectory()) {
      const r = dirSize(full)
      size = r.size
      fileCount = r.fileCount
      largestFile = r.largestFile
    }
  } catch (e) {
    error = String(e)
  }
  process.stdout.write(JSON.stringify({ name, size, fileCount, largestFile, error }) + "\n")
}
