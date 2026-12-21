/**
 * Bergd API: Core Logger
 *
 * Supports both function calls `log(level, msg)` and method calls `log.info(msg)`
 * for seamless compatibility across server and providers.
 */

function formatTime() {
  return new Date().toISOString().replace("T", " ").slice(0, 19)
}

export function log(level, ...args) {
  if (args.length === 0) {
    console.log(`[${formatTime()}] [INFO]`, level)
  } else {
    console.log(`[${formatTime()}] [${level}]`, ...args)
  }
}

log.info = (...args) => console.log(`[${formatTime()}] [INFO]`, ...args)
log.warn = (...args) => console.warn(`[${formatTime()}] [WARN]`, ...args)
log.error = (...args) => console.error(`[${formatTime()}] [ERROR]`, ...args)
log.debug = (...args) => {
  if (process.env.DEBUG || process.env.BERGD_DEBUG) {
    console.log(`[${formatTime()}] [DEBUG]`, ...args)
  }
}
