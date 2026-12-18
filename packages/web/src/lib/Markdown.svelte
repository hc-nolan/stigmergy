<script lang="ts">
// Markdown as Svelte markup. No `{@html}` anywhere: every piece of an agent's answer becomes a text
// node or an element this file writes, so the only thing that can be "executed" is text.
import { type Block, type Inline, parse } from "./markdown.ts";

let { text }: { text: string } = $props();

const blocks = $derived(parse(text));
</script>

{#snippet inlines(nodes: Inline[])}
  {#each nodes as node}{#if node.t === "text"}{node.text}{:else if node.t === "code"}<code
        >{node.text}</code
      >{:else if node.t === "link"}<a href={node.href} target="_blank" rel="noopener noreferrer"
        >{@render inlines(node.children)}</a
      >{:else if node.t === "strong"}<strong>{@render inlines(node.children)}</strong>{:else if node.t === "em"}<em
        >{@render inlines(node.children)}</em
      >{:else}<del>{@render inlines(node.children)}</del>{/if}{/each}
{/snippet}

{#snippet body(list: Block[])}
  {#each list as block}
    {#if block.type === "p"}
      <p>{@render inlines(block.inlines)}</p>
    {:else if block.type === "h"}
      <p class="h" data-level={block.level}>{@render inlines(block.inlines)}</p>
    {:else if block.type === "code"}
      <pre data-lang={block.lang === "" ? undefined : block.lang}><code>{block.text}</code></pre>
    {:else if block.type === "hr"}
      <hr />
    {:else if block.type === "quote"}
      <blockquote>{@render body(block.blocks)}</blockquote>
    {:else if block.type === "ul"}
      <ul>
        {#each block.items as item}
          <li>{@render inlines(item)}</li>
        {/each}
      </ul>
    {:else if block.type === "ol"}
      <ol>
        {#each block.items as item}
          <li>{@render inlines(item)}</li>
        {/each}
      </ol>
    {:else if block.type === "table"}
      <table>
        <thead>
          <tr>
            {#each block.head as cell}
              <th>{@render inlines(cell)}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each block.rows as row}
            <tr>
              {#each row as cell}
                <td>{@render inlines(cell)}</td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  {/each}
{/snippet}

<div class="markdown" data-testid="markdown">{@render body(blocks)}</div>

<style>
  .markdown {
    display: block;
    font-family: var(--sans);
    font-size: 14.5px;
    line-height: 1.6;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .markdown :global(p) {
    margin: 0 0 0.5rem;
    white-space: pre-wrap;
  }

  .markdown :global(p:last-child) {
    margin-bottom: 0;
  }

  .markdown :global(.h) {
    font-weight: 600;
    white-space: normal;
  }

  .markdown :global(pre) {
    margin: 0.4rem 0;
    padding: 0.5rem 0.6rem;
    background: var(--code);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow-x: auto;
    font-family: var(--mono);
    font-size: 0.82rem;
    white-space: pre;
  }

  .markdown :global(code) {
    font-family: var(--mono);
    font-size: 0.85em;
    background: var(--code);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 0.05rem 0.2rem;
  }

  .markdown :global(pre code) {
    background: none;
    border: 0;
    padding: 0;
    font-size: inherit;
  }

  .markdown :global(ul),
  .markdown :global(ol) {
    margin: 0.3rem 0;
    padding-left: 1.2rem;
  }

  .markdown :global(blockquote) {
    margin: 0.4rem 0;
    padding-left: 0.6rem;
    border-left: 2px solid var(--line);
    color: var(--quiet);
  }

  .markdown :global(hr) {
    border: 0;
    border-top: 1px solid var(--line);
    margin: 0.6rem 0;
  }

  .markdown :global(table) {
    border-collapse: collapse;
    margin: 0.4rem 0;
    font-size: 0.85rem;
    display: block;
    overflow-x: auto;
  }

  .markdown :global(th),
  .markdown :global(td) {
    border: 1px solid var(--line);
    padding: 0.2rem 0.4rem;
    text-align: left;
  }

  .markdown :global(a) {
    color: var(--bright);
    text-decoration-color: var(--dim);
    text-underline-offset: 3px;
  }
</style>
