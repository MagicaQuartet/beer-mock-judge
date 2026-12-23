// What the CI smoke drivers (desktop/smoke/*.mjs) load from build/smoke-lib.js,
// so they fork the entry exactly as the app does, and judge what they check
// as the unit-tested helpers do (smoke-checks.ts).
export { appPaths, prepareFolders, userDataFolder } from "./paths";
export { buildServerEnv, serverExecArgv, serverForkOptions } from "./server-env";
export { createLineSplitter, parseReadyLine } from "./ready";
export { KILL_AFTER_MS } from "./constants";
export { SMOKE_DIR_REFUSED_EXIT } from "./smoke-dir";
export {
  copyFolderProblems,
  daclProblems,
  fileSystemName,
  scratchRemovalProblem,
  SMOKE_PLAN_FILE,
  spellcheckControlProblem,
  wofCheckFolder,
  wofFileProblems,
} from "./smoke-checks";
