// The pty harness's hub half: a terminal session, which runs a command rather than a model.
//
// Its companion owns the terminal on the host (`../host/main.ts`). Everything sent to it is
// keystrokes or a grid, and none of it becomes an event, so every frame goes down unlogged: the raw
// log keeps that input happened and how long it was, and never a password typed at a prompt.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  Capability,
  ClientCommand,
  CommandFrame,
  CommandFrames,
  Harness,
  Injection,
  Inventory,
  RelaySpec,
  SpawnRequest,
} from "@stigmergy-dev/protocol";
import { ptyTranslator } from "./translate.ts";

/** A terminal, and Ctrl-C for the button that stops what is running. */
export const PTY_CAPABILITIES: readonly Capability[] = ["terminal", "abort"];

/** What a named key sends. Text is sent as it is; this is for the keys a phone has no key for. */
export const KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: "\r",
  esc: "\u001b",
  escape: "\u001b",
  tab: "\t",
  "shift-tab": "\u001b[Z",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  home: "\u001b[H",
  end: "\u001b[F",
  pageup: "\u001b[5~",
  pagedown: "\u001b[6~",
  delete: "\u001b[3~",
  backspace: "\u007f",
  "ctrl-a": "\u0001",
  "ctrl-c": "\u0003",
  "ctrl-d": "\u0004",
  "ctrl-e": "\u0005",
  "ctrl-l": "\u000c",
  "ctrl-r": "\u0012",
  "ctrl-u": "\u0015",
  "ctrl-w": "\u0017",
  "ctrl-z": "\u001a",
};

/** The bundle `pnpm build:companions` writes, read when the hub installs it. */
export const PTY_COMPANION_FILE = resolve(import.meta.dirname, "..", "..", "dist", "pty.mjs");

function companionBundle(): Uint8Array {
  try {
    return readFileSync(PTY_COMPANION_FILE);
  } catch {
    throw new Error(
      `the pty companion is not built here (${PTY_COMPANION_FILE}): run \`pnpm build:companions\``,
    );
  }
}

/** `script` from util-linux, read off its first line: `script from util-linux 2.40.2`. */
export function scriptVersion(line: string | null | undefined): string | undefined {
  if (line == null) return undefined;
  return /util-linux\s+(\S+)/.exec(line)?.[1];
}

function keys(text: string): CommandFrame[] {
  return [{ frame: { t: "in", d: text }, unlogged: true }];
}

export const ptyHarness: Harness = {
  name: "pty",
  capabilities: PTY_CAPABILITIES,
  probe: ["script", "--version"],
  companion: { name: "pty", bundle: companionBundle },

  /**
   * Linux only: the terminal comes from util-linux `script`, and a resize finds the pty through
   * /proc. Anywhere else the probe may answer, but the terminal could not be resized.
   */
  detect(inventory: Inventory): { installed: boolean; version?: string } {
    const version = scriptVersion(inventory.harnesses.pty);
    if (inventory.os !== "linux" || version === undefined) return { installed: false };
    return { installed: true, version };
  },

  spawn(req: SpawnRequest): RelaySpec {
    const argv: string[] = [];
    if (req.cols !== undefined) argv.push("--cols", String(req.cols));
    if (req.rows !== undefined) argv.push("--rows", String(req.rows));
    if (req.command !== undefined) argv.push("--command", req.command);
    return { argv, cwd: req.cwd };
  },

  translator() {
    return ptyTranslator();
  },

  command(cmd: ClientCommand): CommandFrames {
    switch (cmd.type) {
      case "input":
        return keys(cmd.text);
      case "key": {
        // Own keys only: `toString` is on every object, and is not a key on a keyboard.
        const sequence = Object.hasOwn(KEY_SEQUENCES, cmd.key) ? KEY_SEQUENCES[cmd.key] : undefined;
        return sequence === undefined ? { unsupported: true } : keys(sequence);
      }
      // The composer sends a line: on a phone it is the only keyboard with a return key. A terminal
      // has nowhere to put an image, so a line that carries one is refused rather than sent short.
      case "prompt":
      case "steer":
      case "followUp":
        if ("images" in cmd && cmd.images !== undefined && cmd.images.length > 0) {
          return { unsupported: true };
        }
        return keys(`${cmd.text}\r`);
      case "abort":
        return keys("\u0003");
      case "resize":
        return [{ frame: { t: "resize", cols: cmd.cols, rows: cmd.rows }, unlogged: true }];
      default:
        return { unsupported: true };
    }
  },

  /** A terminal has no context to put a standing instruction in. */
  memoryPrompt(): Injection {
    return { text: "" };
  },
};
