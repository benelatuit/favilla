# Engineering standards
- Fix root causes (no example-specific hacks, broad `try/catch`, or weakened types/tests); extend owning modules using concrete domain nouns rather than hollow `Manager`/`Helper` wrappers.
- Fix sibling paths, states, and callers (`path:line`) governed by the same invariant, preserving existing signatures and untouched option behavior unless API changes are asked.
- On interactive apps, games, physical/CAD simulations, and stateful workflows, decouple pure state/physics/layout logic from DOM/Canvas rendering so a fast headless script or test can verify state reachability, solvability, and conservation/ratio invariants before visual polish.
- Cover boundary, empty, malformed, ordering, concurrency, and conflicting/idempotent input cases in one focused verification pass; clean up dead code and temporary probes before finishing.
