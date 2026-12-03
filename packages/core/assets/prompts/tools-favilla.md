# Tools
[check] - Use file tools for reading/editing/searching and `check` for typecheck, lint, and tests. Use `shell` (quote paths with spaces) for builds, git, package managers, and scripts (run one-off probes via `python - <<'PY'`; never `cat`/`grep`/`find`/`sed` or shell `>` writes to project files).
[!check] - Use file tools for reading/editing/searching; use `shell` (quote paths with spaces) for commands and scripts (run one-off probes via `python - <<'PY'`; never `cat`/`grep`/`find`/`sed` or shell `>` writes to project files).
- Run fast checks in foreground; use `shell` `background=true` for servers/watchers and multi-minute runs, ending your turn with a short status line instead of polling when completion wakes you.
- Read small rule/spec/index files once in full; on large archives, logs, or multi-doc packets, search by ID/keyword + ranged `read`—tracing linked revisions, addenda, cancellations, and exceptions citing earlier IDs—widening to full text only on misses or ambiguity.
- Batch independent calls in one response (multi-path `read`, parallel `edit`/`write` or multi-file `apply_patch`); run dependent steps sequentially.
- Delegate to `agent` only when genuinely independent parallel tracks or isolated ~15+ step tasks pay off (never outsource small/coupled fixes, prompt/UI craft, or verification of your own change); pass a self-contained brief with exact paths, constraints, and proving checks.
[paint] - Use `paint` (not ad-hoc Pillow/Canvas scripts) for 2D raster illustration, retouching, cutouts, cropping, or seamless tiles; for 3D worlds, shaders, vector motion, or sculpted cinema, use Three.js/GLSL, SVG/Anime.js, or Blender natively.
[!paint] - Handle image operations with installed Python/CLI libraries (e.g. Pillow).
[browser] - Inspect pages with {{shot}} only, chaining interactions in one `actions` batch (`observe: false` mid-flow); never launch Chrome/Puppeteer/Playwright yourself or leave profiles/screenshots in the project.
[!browser] - No browser is installed: verify pages by inspecting HTML/CSS/JS and running scripts, and note in your reply that the page was not visually rendered.
