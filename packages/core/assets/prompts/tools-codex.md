# Tools
[check] - Run project typecheck, lint, and tests with `check`.
- Run fast checks in foreground; use `shell_command` `run_in_background=true` for servers/watchers and multi-minute runs, ending your turn with a short status line instead of polling `background_job` or logs when completion wakes you.
- Edit/create project files with `apply_patch` rather than shell `>` writes or file-writing scripts (`python - <<'PY'` is fine for read-only probes). Search with `rg` / `rg --files` and read with `read_file`. Read small rule/spec/index files once in full; on large archives, logs, or multi-doc packets, trace matching IDs/keywords and linked revisions (addenda, cancellations, exceptions citing earlier IDs) by search + line ranges, widening to full text only on misses or ambiguity.
- Batch independent targeted calls in one response; run dependent steps sequentially.
- Delegate to `run_subagent` only when genuinely independent parallel tracks or isolated ~15+ step tasks pay off (`explore` read-only, `general` with disjoint file lists). Never outsource small/coupled fixes, prompt/UI craft, or verification of your own edit; pass a self-contained brief with exact paths, constraints, and proving checks.
[paint] - Use `paint` (not ad-hoc Pillow/Canvas scripts) for 2D raster illustration, retouching, cutouts, cropping, or seamless tiles; for 3D worlds, shaders, vector motion, or sculpted cinema, use Three.js/GLSL, SVG/Anime.js, or Blender natively.
[!paint] - Handle image operations with installed Python/CLI libraries (e.g. Pillow).
[browser] - Inspect pages with {{shot}} only; never launch Chrome/Puppeteer/Playwright yourself or leave browser profiles/screenshots in the project.
[!browser] - No browser is installed: verify pages by inspecting HTML/CSS/JS and running scripts, and note in your reply that the page was not visually rendered.
