# Changelog

## v1.1.0 — 2026-12-14

**Theme: planned, provenance-first exact search.** v1.0.0 remains frozen at
`421d0d2`; v1.1 is a separate branch/tag.

### Added

- `smartgrep plan [query]`: metadata-only scope planner with project markers,
  path-token matching, code-density scoring and a concrete next command.
- Incremental lexical symbol index: `index status/build/update/verify`,
  `sym --kind/--prefix/--regex/--max/--no-index`.
- Truth contract: `complete`, `partial`, `partialReason`, `coverage`,
  `observedCounts`, `displayTruncated`, `offsetFiles`, `errors`.
- `--explain` with additive `scoreParts`; CJK path tokens; deterministic ties.
- `--offset`, `--include-tests`, `--full-scan` semantics, nearest-project config.
- `smartgrep init` creates config/ignore templates without clobbering.
- NUL-delimited file/count/search transports; JSON `bytes` decoding.
- Private per-user rg cache with symlink/ownership checks and atomic writes.
- SIGINT/SIGTERM/SIGHUP handling and one absolute deadline across passes.
- 44-test suite, Ubuntu/Windows × Node 18/20/22 CI, v1.0-vs-v1.1 benchmark.

### Fixed

- Positive includes no longer re-enable denied dirs/minified/lockfiles.
- `files` reports capped/failed listings instead of silently truncating.
- Budget kills are not misreported as unreadable paths; reasons are distinct.
- No zero-match candidate from a bare heading.
- `files`/`count` JSON strips content in single-file/multiline modes.
- `index build` is reachable and never overwrites config.
- `sym` returns definitions, honours kind/max, and reports the correct verb.
- `files --glob` is delegated to ripgrep; plain excludes match files and dirs.
- Numeric headings, CRLF, invalid UTF-8 and POSIX backslashes are handled.
- Exact count limits are not mislabeled truncated; cap+1 detection.
- Ranking stats are not limited to discovery-order prefixes.
- Record budget is O(1); byte cap is enforced before buffering.
- Invalid `--type` is a typed error, not a false “no matches”.
- Ancestor names such as `build`/`tmp` no longer disable nested denies.
- Benchmark baseline stops at the model-visible 250-record head.

### Changed

- Default `files` query syntax: whitespace = AND, `|` = OR groups.
- `--thorough` raises budgets but keeps the file-size cap; `--full-scan`
  explicitly disables it.
- Token budget is documented as approximate and always admits one file.

### Deferred

Persistent daemon, sharded symbol index, AST scope expansion, result cache,
learned feedback, full-content/trigram index, semantic/vector retrieval.

## v1.0.0 — 2026-12-13

Frozen baseline. Initial public release: default noise excludes, one streamed
ripgrep pass, partial-result retention, heuristic ranking, token budget,
`search/files/sym/doctor/index`, bilingual README/SKILL, 19 tests.
