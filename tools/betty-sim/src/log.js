/** Minimal logger. Callers never pass token material; ids and speaker names only. */
export function createLogger({ debug = false } = {}) {
  const emit = (level, message) => {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}`;
    if (level === "ERROR") {
      console.error(line);
    } else if (level !== "DEBUG" || debug) {
      console.log(line);
    }
  };
  return {
    info: (message) => emit("INFO", message),
    warn: (message) => emit("WARN", message),
    error: (message) => emit("ERROR", message),
    debug: (message) => emit("DEBUG", message),
  };
}
