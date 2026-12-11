// The claude harness: the hub's half here, the companion in `./host` (ADR 0032).
export { CLAUDE_CAPABILITIES, CLAUDE_COMPANION_FILE, claudeHarness } from "./hub/harness.ts";
export {
  initialTranslateState,
  type TranslatedEvent,
  type TranslateState,
  type Translation,
  translate,
} from "./hub/translate.ts";
