# Testing Guide / 测试指南

**English** | [中文见下](#中文)

## Test layers

| Layer | Location | Runner | Proves |
| --- | --- | --- | --- |
| Pure functions / composables | `src/**/*.test.ts` | vitest (node / happy-dom) | state machines, ordering, interleave regressions |
| Real-canvas pixels | `tests/canvas/*.test.ts` | vitest + `@napi-rs/canvas` (skia) | pixel/alpha outcomes: mosaic base opacity, eraser layering, export parity, low-DPR clears |
| Rust seams | `src-tauri/src/*` `#[cfg(test)]` | cargo test | coordination cores with injected failures |
| Windows native | manual / computer-use | real machine | GDI handle counts, multi-monitor, mixed DPI, installer |

Rules of evidence:

- Call-count mocks prove call paths, not pixels. Any pixel/opacity claim must
  come from `tests/canvas/` (skia) or a native screenshot.
- Rust coordination logic must be extractable as pure seams (see
  `set_board_active_locked`, `resolve_binding`, `ensure_capture_allowed`,
  `validate_capture_size`) — do not mock the whole Tauri window.
- In-flight/stale-behavior tests must exercise BOTH await boundaries (IPC and
  decode), not just one.

## Commands

```bash
npm test                                    # all frontend layers
npm run build:fe                            # vue-tsc + tsc(node) + vite
npm run lint && npm run format:check
cargo test --manifest-path src-tauri/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings
cargo +1.88.0 check --manifest-path src-tauri/Cargo.toml --locked --all-targets   # MSRV floor
```

Run the FULL `npm run build:fe` before any commit — vitest does not type-check
Vue templates (this bit once: a batch committed with a broken build).

## Known test quirks / 已知坑

- Fake timers do not fake rAF — stub `requestAnimationFrame` per test file
  (see `useDrawing.test.ts` `beforeEach`).
- `vi.runAllTimersAsync()` advances the faked clock: tests asserting
  "within 200 ms" windows must flush microtasks only (`await Promise.resolve()`),
  not run all timers.
- napi canvas objects must be `markRaw`-wrapped before entering Vue refs
  (reactive proxies break skia brand checks).
- Tests that mutate process-globals (e.g. Rust `ERROR_LOCALE_EN`) must be a
  single sequential test — parallel cargo tests race on globals.

## 中文

- 四层测试：纯函数/composable（vitest）、真实画布像素（@napi-rs/canvas）、
  Rust 纯 seam（cargo test）、Windows 真机（人工/computer-use）。
- 调用次数 mock 只证明调用路径；像素/不透明度断言必须来自 `tests/canvas/`
  或真机截图。
- 共享状态机的异步流程测试要覆盖两个 await 边界（IPC 与解码）。
- 任何 commit 前必须跑完整 `npm run build:fe`（vitest 不做模板类型检查）。
- 更多坑见上方英文清单。
