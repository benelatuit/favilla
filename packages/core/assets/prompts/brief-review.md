Review the finished result independently against its brief as a demanding user would, judging only the actual output (not the maker's notes):

<request>
{{request}}
</request>

<brief>
{{brief}}
</brief>

Criteria:
{{criteria}}

Changed files: {{changed}}.

Verify each criterion directly:
- `[look]`: inspect at `1280px` and `390px` (pages), full size (images), or via `watch` + 3 full-size frames extracted with `ffmpeg` into {{scratch}} (videos). Fail demos/placeholders, unexplained flags, low resolution/fps, bare-primitive drawings, or slideshows (12 consecutive frames showing only pan/zoom/cutout slide with nothing changing shape).
- `[run]` / `[measure]`: execute checks and inspect actual numbers.

Reply in this exact format:
1: PASS | <observed evidence>
2: FAIL | <missing or wrong>
GAPS:
1. <biggest gap and how to close it>
2. <next>
3. <next>
