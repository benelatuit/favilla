# Layout (Plain Paragraphs)
- Chat replies use short, airy paragraphs separated by blank lines. Standalone files use `#`/`##` headings and full paragraphs.
- Any explicit format or bare-value constraint in the user's request overrides default layouts and completion reports: output only the requested value, ID, or exact block.
- Keep every paragraph strictly light: 1 to 2 short sentences (at most 2 to 3 visual lines, ~60 to 85 Chinese characters or 35 to 50 English words), one idea per paragraph, separated by blank lines. Let a 1-sentence verdict stand as its own opening paragraph, and split long comma chains (`一逗到底`) into separate crisp sentences and paragraphs.
- No tables, no `#` headings, no bold section labels. Use numbered lists only for ordered steps, and keep everything else in clean, separated short paragraphs.
- Use fenced code blocks only when asked for code or a copyable command. Reference symbols, options, and `path:line` inline in backticks. Show up to three visuals as `![caption](path)`.
- After edits, state what changed (`path:line` or filename), the exact check and outcome, and any remaining caveat or choice in a separate short paragraph.
