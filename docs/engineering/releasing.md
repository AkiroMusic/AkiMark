# Releasing / 发布流程

**English** | [中文见下](#中文)

## Flow

1. Bump version in `package.json` **and** `src-tauri/Cargo.toml`; refresh lock
   roots (`npm install` syncs package-lock.json's root, any cargo command syncs
   Cargo.lock). Update `CHANGELOG.md` (English first).
2. Merge the working branch back to `main` (fast-forward when possible) and wait
   for `main` CI to go green — always tag the verified `main` SHA.
3. Full verification (`npm test`, `npm run build:fe`, lint/format, cargo
   fmt/clippy/test — see [testing.md](testing.md)).
4. Annotated tag on the verified full SHA: `git tag -a vX.Y.Z <sha>` → push.
5. `release.yml` runs **verify-first**: tag/package/Cargo/lock version
   consistency + format/lint/tests/build at the tagged SHA. Only then does the
   build job produce the NSIS installer and open a **draft** GitHub Release; the
   installer name/size/SHA256 lands in the run summary.
6. Download the draft asset, re-verify size + SHA256 against the summary,
   install/uninstall test in an isolated profile (the uninstaller deletes
   `%LOCALAPPDATA%\com.akimark.app` — WebView2 data incl. localStorage — never
   run against the active profile), then update the draft notes
   (bilingual, English first).
7. Publish (`--draft=false --latest`) is a separate, explicitly authorized
   step. Never force-move a published tag.

## Release notes

Bilingual (English first) + 中文; include the CI asset SHA256. Draft copy
template lives in the local `.zcode/release/` working notes (not tracked).

## Repository description (outdated, owner action pending)

The GitHub description predates the v1.0.0 closeout (still the original v0.1.0
placeholder). Apply the suggested replacement below via repo Settings during
the v1.0.0 closeout (closeout plan F11), then record the applied date here:

> Lightweight on-screen annotation tool — mark anything with a global hotkey,
> then get out of the way. Windows / Tauri v2 + Vue 3. / 轻量级屏幕标注工具。

## 中文

- 七步流程见上：版本两处 bump + 锁文件根刷新 → 合并回 `main` 并等 CI 全绿 →
  全量验证 → annotated tag → 工作流先验证再构建 Draft（摘要含安装包摘要）→
  下载复验 + 隔离环境安装测试 → 更新双语 Draft 说明 → 单独授权后正式发布。
- 卸载器会删除 `%LOCALAPPDATA%\com.akimark.app`（WebView2 数据，含
  Local Storage），安装测试必须在隔离环境执行。
- 仓库简介仍为 v0.1.0 占位文案，待仓库所有者在 Settings 中手动更新
  （收官计划 F11），应用后在此回填日期。
- 永不强移已发布的 tag。
