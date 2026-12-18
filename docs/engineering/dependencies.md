# Dependency & Toolchain Policy / 依赖与工具链策略

**English** | [中文见下](#中文)

## Node / Rust floors

| Tool | Declared floor | Primary (pinned) | Evidence |
| --- | --- | --- | --- |
| Node | `^22.12.0 || ^24.0.0 || >=26.0.0` (package.json engines) | 24 local, 22.12+ CI via `.nvmrc` | Vite 8 requires `^20.19.0 \|\| >=22.12.0`; Vitest 5 requires `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0` |
| Rust MSRV | `1.88.0` (Cargo.toml `rust-version`) | `1.96.1` (`rust-toolchain.toml`) | Locked image 0.25.10 / time 0.3.55 / serde_with 3.21 / darling 0.23 declare 1.88; `cargo +1.88.0 check --locked --all-targets` passes |

- CI checks both: the pinned primary toolchain and the MSRV floor (backend job).
- Upgrade the floors only with a matching CI check; do not raise the MSRV to
  silence a lint — pin the lint or fix the code.

## npm advisories — disposition / 处置记录

`npm audit` findings are triaged by reachability, not by count. After the
v0.2.9 upgrade (Vitest 5.1.1, Vite 8.3.x, happy-dom 21.0.4, Vue 3.5.46,
@vue/test-utils 2.4.11, `minimatch` override `^11.0.1`):

- **Resolved**: tinypool / @vitest/mocker critical+moderate advisories (Vitest
  5 pulls patched versions); happy-dom SSRF/module-execution advisories
  (21.0.4); @vue/server-renderer XSS (3.5.42+); nested vulnerable Vite 7
  removed; minimatch globparts amplification (override to 11.0.9 —
  editorconfig/glob accept it at runtime, full suite green).
- **Accepted exceptions (2 moderate, dev-only)** — recorded 2026-11-23:
  - `glob@10.5.0` (GHSA-3g3m-2fjr-6pw4, AbortSignal cancellation bypass) via
    `@vue/test-utils → js-beautify → glob`. Call condition: adversarial
    AbortSignal usage inside the test tooling; AkiMark's test suite never feeds
    attacker-controlled glob patterns. Revisit when `js-beautify` lifts its
    `glob ^10` bound. Owner: maintainer; review each dependency-refresh.
  - Its duplicate listing through `editorconfig`. Same disposition.
- Production-side audit (`npm audit --omit=dev`) reports **0**; Vue sits in
  runtime `dependencies`. "dev-only" is still not a blanket pass — the counts
  above are the recorded state, not a security certification.
- `npm audit fix --force` is banned as a strategy; upgrades are explicit.

## Rust advisories

Run `cargo audit --file src-tauri/Cargo.lock` (RustSec) periodically. The tool
is not part of CI yet; results and any exception go here with the same fields
as npm findings above.

## 中文

- Node/Rust 下限与主工具链见上表；CI 同时检查两者。
- npm 告警按"调用条件是否可达"分诊，不按条数汇报；每条残余告警必须记录
  依赖链、advisory id、触发条件与负责人/期限。
- 禁止 `npm audit fix --force`；升级必须显式选择版本。
- RustSec 扫描（cargo audit）尚未进入 CI，需定期手动执行并在此登记结论。
