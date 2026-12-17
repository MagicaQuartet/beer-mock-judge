// What the CI smoke drivers (desktop/smoke/*.mjs) load from build/smoke-lib.js,
// so they fork the entry exactly as the app does.
export { appPaths, prepareFolders } from "./paths";
export { buildServerEnv, serverExecArgv, serverForkOptions } from "./server-env";
export { createLineSplitter, parseReadyLine } from "./ready";
export { KILL_AFTER_MS } from "./constants";
