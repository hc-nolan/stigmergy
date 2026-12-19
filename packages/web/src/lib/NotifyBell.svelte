<script lang="ts">
// The device's notification switch. Asking permission is the only gesture that may prompt, because
// a prompt on page load gets "block", which is permanent for the site.
import { onMount } from "svelte";
import type { HubClient } from "./hub.svelte.ts";
import {
  disablePush,
  enablePush,
  notificationsOn,
  notificationsSupported,
  notifyPreference,
  setNotifyPreference,
} from "./notifications.ts";

let { hub }: { hub: HubClient } = $props();

let supported = $state(false);
let enabled = $state(false);
let busy = $state(false);
let problem = $state<string | undefined>(undefined);

onMount(() => {
  supported = notificationsSupported();
  enabled = notifyPreference() && notificationsOn();
  // A device that asked to be told re-registers its subscription when the console opens: the
  // browser may have rotated it or the hub may have lost it while the page was closed.
  if (enabled) {
    void enablePush(hub).catch((error: unknown) => {
      enabled = false;
      problem = error instanceof Error ? error.message : String(error);
    });
  }
});

async function toggle(): Promise<void> {
  if (!supported || busy) return;
  problem = undefined;
  if (enabled) {
    enabled = false;
    setNotifyPreference(false);
    await disablePush(hub);
    return;
  }
  if (window.Notification.permission === "denied") {
    problem = "notifications are blocked for this site in the browser's own settings";
    return;
  }
  busy = true;
  try {
    const verdict =
      window.Notification.permission === "granted"
        ? "granted"
        : await window.Notification.requestPermission();
    if (verdict !== "granted") {
      problem = "notifications were not allowed";
      return;
    }
    try {
      await enablePush(hub);
      enabled = true;
      setNotifyPreference(true);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  } finally {
    busy = false;
  }
}
</script>

{#if supported}
  <button
    type="button"
    class="bell"
    data-testid="notify"
    data-on={enabled}
    aria-pressed={enabled}
    aria-label={enabled ? "Notifications on for this device" : "Notify me on this device"}
    title={enabled
      ? "Notifications are on for this device — tap to turn them off"
      : "Notify me here when a turn ends or a session needs an answer"}
    disabled={busy}
    onclick={() => void toggle()}>
    {enabled ? "🔔" : "🔕"}
  </button>
  {#if problem !== undefined}
    <p class="problem" data-testid="notify-problem">{problem}</p>
  {/if}
{/if}

<style>
  .bell {
    font: inherit;
    font-size: 1rem;
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: inherit;
  }

  .problem {
    margin: 0.25rem 0 0;
    font-size: 0.75rem;
    color: var(--error);
    overflow-wrap: anywhere;
  }
</style>
