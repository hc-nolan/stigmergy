// The claude harness: the hub's half here, the companion in `./host` (ADR 0032).
export { CLAUDE_CAPABILITIES, claudeHarness } from "./hub/harness.ts";
export {
  initialTranslateState,
  type TranslatedEvent,
  type TranslateState,
  type Translation,
  translate,
  translateEnd,
} from "./hub/translate.ts";
