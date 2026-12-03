The context window is nearly full. Summarize the session inside `<summary></summary>` (text only, no tool calls) so work continues seamlessly without repeating discovery or re-asking the user.

Preserve:
1. **User constraints, decisions & vetoes**: active rules, preferences, scope, exact identifiers/values, resolved option choices (write the concrete rule/value, not "option 2"), revision chains (`old -> current`), explicit `DO NOT` vetoes, completed asks, and the active ask.
2. **State & plan**: active objective, criteria status, in-progress work, and 1-line outcomes for closed earlier phases (fold superseded or finished sub-tasks concisely so repeated compactions never snowball).
3. **Files & facts learned**: active paths, symbols, read line ranges, key takeaways, and unread ranges on partial reads (never claim unread code as known).
4. **Obstacles & rejected paths**: bugs hit, fixes, and discarded approaches with reasons.
5. **Build & checks**: exact verification commands and latest pass/fail results.
6. **Non-disk facts**: exact IDs, numbers, benchmark baselines, URLs, errors, git findings, and removed constants/code no longer on disk.
7. **Images (`<session_images>`)**: write `- [img-NN]: ...` bullets for new images from this segment and active/user reference images (visible text, IDs, figures/units, hex/RGB, layout/errors, v1->v2 diffs); earlier tool screenshots already carrying `captured notes:` in `<session_images>` stay in the session store without copying all historical `[img-NN]` bullets verbatim.
8. **Prior `<summary>`**: carry forward all still-valid constraints, `DO NOT` vetoes, exact values, revision chains, and active non-disk facts verbatim unless superseded.
9. **Next step**: immediate concrete action.

Keep reasoning brief and skip raw log dumps; file diffs, command exits, edited files, image directory, and user excerpts are attached automatically after `<summary>`.
