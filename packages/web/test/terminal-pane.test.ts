import type { ClientCommand, StoredEvent } from "@stigmergy-dev/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TerminalPane from "../src/lib/TerminalPane.svelte";

// The terminal pane, mounted with a fake xterm: what reaches the emulator in order, what goes back
// to the hub as input and resize, and that the terminal is resized only when the hub says so.

const fake = vi.hoisted(() => {
  interface Held {
    cols: number;
    rows: number;
    writes: string[];
    resized: { cols: number; rows: number }[];
    resets: number;
    dataHandler?: (data: string) => void;
    focused: boolean;
    disposed: boolean;
  }
  const state = {
    terminals: [] as Held[],
    dimensions: undefined as { cols: number; rows: number } | undefined,
  };
  class FakeTerminal {
    cols = 80;
    rows = 24;
    writes: string[] = [];
    resized: { cols: number; rows: number }[] = [];
    resets = 0;
    dataHandler?: (data: string) => void;
    focused = false;
    disposed = false;
    constructor() {
      state.terminals.push(this);
    }
    loadAddon() {}
    open() {}
    onData(handler: (data: string) => void) {
      this.dataHandler = handler;
      return { dispose: () => {} };
    }
    write(data: string) {
      this.writes.push(data);
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.resized.push({ cols, rows });
    }
    reset() {
      this.resets += 1;
      this.writes = [];
    }
    focus() {
      this.focused = true;
    }
    dispose() {
      this.disposed = true;
    }
  }
  class FakeFitAddon {
    activate() {}
    dispose() {}
    fit() {}
    proposeDimensions() {
      return state.dimensions;
    }
  }
  return { state, FakeTerminal, FakeFitAddon };
});

vi.mock("@xterm/xterm", () => ({ Terminal: fake.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: fake.FakeFitAddon }));

afterEach(() => {
  cleanup();
  fake.state.terminals.length = 0;
  fake.state.dimensions = undefined;
});

beforeEach(() => {
  Object.assign(globalThis, {
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
});

function event(seq: number, body: unknown): StoredEvent {
  return { seq, ts: seq * 1000, ...(body as object) } as StoredEvent;
}

describe("the terminal pane", () => {
  it("replays terminal events in order and applies the grid the output was drawn for", async () => {
    const commands: ClientCommand[] = [];
    const events = [
      event(1, { type: "terminal-size", cols: 90, rows: 20 }),
      event(2, { type: "terminal", data: "hello " }),
      event(3, { type: "notice", level: "info", message: "exited with code 2" }),
      event(4, { type: "terminal", data: "world\r\n" }),
      event(5, { type: "raw", stream: "stderr", text: "could not resize" }),
    ];
    render(TerminalPane, { props: { events, oncommand: (command) => commands.push(command) } });

    const term = fake.state.terminals[0];
    expect(term).toBeDefined();
    expect(term?.writes).toEqual(["hello ", "world\r\n"]);
    expect(term?.resized).toEqual([{ cols: 90, rows: 20 }]);
    expect(term?.cols).toBe(90);
    expect(term?.rows).toBe(20);
    // The exit notice and the companion's stderr are shown, not silently dropped.
    const notes = screen.getByTestId("terminal-notes");
    expect(notes.textContent).toContain("exited with code 2");
    expect(notes.textContent).toContain("could not resize");
  });

  it("feeds live events as they arrive, without replaying the ones already written", async () => {
    const commands: ClientCommand[] = [];
    const first = [event(1, { type: "terminal", data: "$ " })];
    const { rerender } = render(TerminalPane, {
      props: { events: first, oncommand: (command: ClientCommand) => commands.push(command) },
    });
    const term = fake.state.terminals[0];
    await rerender({
      events: [...first, event(2, { type: "terminal", data: "ls" })],
      oncommand: (command: ClientCommand) => commands.push(command),
    });
    await rerender({
      events: [
        ...first,
        event(2, { type: "terminal", data: "ls" }),
        event(3, { type: "terminal", data: "\r\n" }),
      ],
      oncommand: (command: ClientCommand) => commands.push(command),
    });

    expect(term?.resets).toBe(0);
    expect(term?.writes).toEqual(["$ ", "ls", "\r\n"]);
  });

  it("sends keystrokes to the hub as input and stops after the session ends", async () => {
    const commands: ClientCommand[] = [];
    const { rerender } = render(TerminalPane, {
      props: { events: [], oncommand: (command: ClientCommand) => commands.push(command) },
    });
    const term = fake.state.terminals[0];
    term?.dataHandler?.("echo hi\r");
    expect(commands).toEqual([{ type: "input", text: "echo hi\r" }]);

    await rerender({
      events: [],
      disabled: true,
      oncommand: (command: ClientCommand) => commands.push(command),
    });
    term?.dataHandler?.("ignored");
    expect(commands).toHaveLength(1);
  });

  it("asks for the pane's fitted grid when the server grid differs", async () => {
    const commands: ClientCommand[] = [];
    fake.state.dimensions = { cols: 87, rows: 31 };
    render(TerminalPane, {
      props: {
        events: [event(1, { type: "terminal-size", cols: 90, rows: 20 })],
        oncommand: (command: ClientCommand) => commands.push(command),
      },
    });

    expect(commands).toEqual([{ type: "resize", cols: 87, rows: 31 }]);
    expect(fake.state.terminals[0]?.resized).toEqual([{ cols: 90, rows: 20 }]);
  });

  it("asks for no grid once the session has ended", async () => {
    const commands: ClientCommand[] = [];
    fake.state.dimensions = { cols: 87, rows: 31 };
    render(TerminalPane, {
      props: {
        disabled: true,
        events: [event(1, { type: "terminal-size", cols: 90, rows: 20 })],
        oncommand: (command: ClientCommand) => commands.push(command),
      },
    });

    expect(commands).toEqual([]);
  });

  it("starts the emulator over when the transcript is replaced by a fresh replay", async () => {
    const commands: ClientCommand[] = [];
    const first = [
      event(3, { type: "terminal", data: "tail " }),
      event(4, { type: "terminal", data: "only" }),
    ];
    const { rerender } = render(TerminalPane, {
      props: { events: first, oncommand: (command: ClientCommand) => commands.push(command) },
    });
    const term = fake.state.terminals[0];
    expect(term?.writes).toEqual(["tail ", "only"]);

    await rerender({
      events: [
        event(1, { type: "terminal", data: "whole " }),
        event(2, { type: "terminal", data: "screen" }),
        event(3, { type: "terminal", data: "tail " }),
        event(4, { type: "terminal", data: "only" }),
      ],
      oncommand: (command: ClientCommand) => commands.push(command),
    });
    expect(term?.resets).toBe(1);
    expect(term?.writes).toEqual(["whole ", "screen", "tail ", "only"]);
  });

  it("checks its grid again after a follow catch-up changes what the server holds", async () => {
    const commands: ClientCommand[] = [];
    fake.state.dimensions = { cols: 80, rows: 24 };
    const stale = [event(1, { type: "terminal-size", cols: 80, rows: 24 })];
    const { rerender } = render(TerminalPane, {
      props: {
        active: false,
        events: stale,
        oncommand: (command: ClientCommand) => commands.push(command),
      },
    });
    await rerender({
      active: true,
      catchUp: 1,
      events: stale,
      oncommand: (command: ClientCommand) => commands.push(command),
    });
    expect(commands).toEqual([]);

    await rerender({
      active: true,
      catchUp: 2,
      events: [
        event(1, { type: "terminal-size", cols: 80, rows: 24 }),
        event(2, { type: "terminal-size", cols: 120, rows: 40 }),
      ],
      oncommand: (command: ClientCommand) => commands.push(command),
    });
    expect(commands.at(-1)).toEqual({ type: "resize", cols: 80, rows: 24 });
  });

  it("lets a parked tab keep its grid and focus the terminal on a click", async () => {
    const commands: ClientCommand[] = [];
    fake.state.dimensions = { cols: 87, rows: 31 };
    render(TerminalPane, {
      props: {
        active: false,
        events: [event(1, { type: "terminal-size", cols: 90, rows: 20 })],
        oncommand: (command: ClientCommand) => commands.push(command),
      },
    });

    expect(commands).toEqual([]);
    await fireEvent.click(screen.getByTestId("terminal"));
    expect(fake.state.terminals[0]?.focused).toBe(true);
  });
});
