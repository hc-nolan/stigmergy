<script lang="ts">
// What a harness offers and this build has no control for (STIG-97): reported, not answerable.
// The list comes from controls.ts, so a capability this client drives never appears here, and one
// it has never heard of appears rather than vanishing.
import { undriven } from "./controls.ts";

let { capabilities }: { capabilities: readonly string[] } = $props();

const missing = $derived(undriven(capabilities));
</script>

{#if missing.length > 0}
  <p class="reported" data-testid="reported-not-answerable">
    {missing.join(", ")}: this build has no control for these, so they are reported, not answerable.
  </p>
{/if}

<style>
  .reported {
    margin: 0;
    padding: 0.4rem 0.75rem;
    font-size: 0.8rem;
    color: var(--quiet);
    border-bottom: 1px solid var(--line);
    overflow-wrap: anywhere;
  }
</style>
