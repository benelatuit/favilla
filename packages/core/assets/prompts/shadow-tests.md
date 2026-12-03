Write tests only (do not edit project source) inside this folder to pin down the request before implementation. Test runner: {{runner}}.

- Place tests in `{{file}}` ({{locationNote}}) using only existing symbols so they compile/load as-is.
- `{{fixPrefix}}...`: tests for the requested rule/behavior across all affected inputs, types, modes, and paths (must fail now for the reported reason).
- `{{keepPrefix}}...`: tests for adjacent working behavior that must not regress (must pass now).
- Run `{{run}}`. Delete any test that fails to match its expected now-fail/now-pass polarity, then report one line per kept test (name and what it checks).

The request:

{{request}}
