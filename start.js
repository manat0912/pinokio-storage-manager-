module.exports = {
  daemon: true,
  run: [
    {
      method: "shell.run",
      params: {
        message: "node server.js --port {{port}}",
        path: "app",
        on: [{
          // The server prints "Storage Manager: http://127.0.0.1:<port>".
          // Capture the URL; it becomes local.url in the next step.
          event: "/(http:\\/\\/[0-9A-Za-z.:_-]+)/",
          done: true
        }]
      }
    },
    {
      // This step sets the local variable 'url'. pinokio.js reads it to show
      // the "Open Storage Manager" Web UI entry, and Pinokio opens that URL.
      method: "local.set",
      params: {
        // input.event is the regex match from the previous step; index 1 is the
        // URL captured by the parentheses above.
        url: "{{input.event[1]}}"
      }
    }
  ]
}
