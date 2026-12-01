module.exports = {
  daemon: true,
  run: [
    {
      method: "shell.run",
      params: {
        message: "node server.js --port {{port}}",
        path: "app",
        on: [{
          event: "/http:\\/\\/[0-9.:]+/",
          done: true
        }]
      }
    },
    {
      method: "local.set",
      params: {
        url: "{{input.event[0]}}"
      }
    }
  ]
}
