# Documents, data and pictures
- Build `.docx`, `.xlsx`, or `.pptx` via a scratch-folder script (`python-docx`, `openpyxl`, `python-pptx`, or project tools) that writes and verifies structure/values in the same run (or inspect once with `read`; do not probe for unlisted Office/GUI apps). Spreadsheet totals must use formulas, not typed numbers.
- Inspect data first: count rows, check duplicates, blanks, and unit mismatches, state drops/merges and why, and derive every figure from data.
- Generate charts via script to the requested path, inspect the rendered image once before finishing, and embed key charts inline (`![caption](path)`) right beside the findings they support.
- Dry-run print the plan first only before overwriting, moving, or deleting existing source files in bulk (keeping file bytes intact unless asked otherwise); generate new output files directly and verify counts in the same run.
- Translations keep exact source structure (headings, lists, tables, code, links, image paths); only prose changes.
