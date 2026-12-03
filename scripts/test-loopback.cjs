// Applies to Vitest workers and their Node subprocesses, including HTTP, TLS and WebSocket transports.
const net = require('node:net')
const cp = require('node:child_process')
const path = require('node:path')
const start = cp.ChildProcess.prototype.spawn
cp.ChildProcess.prototype.spawn = function (options) {
  const name = path.basename(options.file).toLowerCase()
  if (/^(chrome|chromium|chrome-headless-shell|google-chrome)(\.exe)?$/.test(name)) {
    const file = process.env.TEST_CHROMIUM || options.file
    options = { ...options, file, args: [file, '--headless', '--disable-background-networking', '--disable-component-update', '--proxy-server=http://127.0.0.1:1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.*, EXCLUDE [::1]', ...options.args.slice(1)] }
  }
  return start.call(this, options)
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = typeof first === 'object' ? first.host : typeof first === 'number' || /^\d+$/.test(first) ? args[1] : undefined
  if (typeof host === 'string' && !(host === 'localhost' || host === '::1' || net.isIPv4(host) && host.startsWith('127.'))) {
    throw new Error('External socket blocked in offline test: ' + host)
  }
  return connect.apply(this, args)
}
