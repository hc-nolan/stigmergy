// The hub commands for one session, with its id bound. A session pane hands these to its composer,
// transcript and queue so each child takes only the callbacks it needs.
import type { ClientCommand, ImageAttachment, SessionId } from "@stigmergy-dev/protocol";
import type { HubClient } from "./hub.svelte.ts";

export interface SessionCommands {
  command: (command: ClientCommand) => Promise<void>;
  prompt: (text: string, images?: ImageAttachment[]) => Promise<boolean>;
  steer: (text: string) => Promise<boolean>;
  editQueued: (id: string, text: string) => Promise<boolean>;
  removeQueued: (id: string) => Promise<boolean>;
  steerQueued: (id: string) => Promise<boolean>;
}

export function sessionCommands(hub: HubClient, sessionId: SessionId): SessionCommands {
  return {
    command: async (command) => {
      await hub.command(sessionId, command);
    },
    prompt: (text, images = []) =>
      hub.command(sessionId, { type: "prompt", text, ...(images.length === 0 ? {} : { images }) }),
    steer: (text) => hub.command(sessionId, { type: "steer", text }),
    editQueued: (id, text) => hub.queueCommand(sessionId, { type: "queueEdit", id, text }),
    removeQueued: (id) => hub.queueCommand(sessionId, { type: "queueRemove", id }),
    steerQueued: (id) => hub.queueCommand(sessionId, { type: "queueSteer", id }),
  };
}
