// The pty harness: a terminal session. The hub's half is here, the companion in `./host`.
export {
  KEY_SEQUENCES,
  PTY_CAPABILITIES,
  PTY_COMPANION_FILE,
  ptyHarness,
  scriptVersion,
} from "./hub/harness.ts";
export {
  incompleteTail,
  initialPtyState,
  type PtyState,
  ptyTranslator,
  translatePty,
} from "./hub/translate.ts";
