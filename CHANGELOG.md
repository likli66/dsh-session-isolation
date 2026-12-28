# 更新日志

## 1.1.0 — 2026-12-28

- 适配 DeepSeek Harness 0.4.0-rc.1，将 DSH 版本要求更新为 `>=0.4.0-rc.1 <0.5.0-0`。
- 新增 DSH 0.4 执行主机兼容：标题改名发布新的本地目录时保留会话当前选择的主机（`workspace-root/change` 的 `host` 字段），避免已切到远程主机的会话在改名后被切回本机；没有主机 API 的旧版 DSH 仍保持原载荷。
- 受管会话恢复时合并重复的标记文件读取，只校验一次；修正测试中一处未触发的重命名替代实现，并消除自动重试测试在标记写入完成前读取的竞态。
- 对照 DSH 0.4.0-rc.1 确认其余所用宿主接口与事件（`workingDirectory.get` 与 `host`、`sessionTitle.get`、`agent/created`、`session/event`、`session/disposed`、`working-directory/access`、`workspace-root/change`、`session.inheritedEventCount`）仍然可用。
- 中英文 README 同步新版本要求，并注明 DSH 0.3.x 用户继续使用 1.0.0。
- 新增清单一致性测试（两个 `dsh` 引擎字段必须一致，README 也必须写明同一范围）、执行主机保留测试与恢复只读一次标记的回归测试，共 24 项测试通过。

## 1.0.0 — 2026-12-26

- 首个公开版本：为新建顶层会话创建独立文件夹，按标题改名；恢复受管会话、重名后缀、失败回滚与自动重试、退出清理；无第三方依赖。

## English

### 1.1.0 — 2026-12-28

- Added compatibility with DeepSeek Harness 0.4.0-rc.1 and updated the DSH requirement to `>=0.4.0-rc.1 <0.5.0-0`.
- Added DSH 0.4 execution-host compatibility: when a title rename publishes the new local directory it now preserves the session's selected host (`workspace-root/change.host`), so a session running on a remote host is not switched back to the local machine. Runtimes without the host API keep the original event payload.
- Removed a duplicate marker-file read when resuming a managed session, fixed a dormant rename stub and a timing race in the automatic-retry test.
- Verified against the DSH 0.4.0-rc.1 source that the other host APIs and events in use (`workingDirectory.get` and `host`, `sessionTitle.get`, `agent/created`, `session/event`, `session/disposed`, `working-directory/access`, `workspace-root/change`, `session.inheritedEventCount`) remain available.
- Updated the Chinese and English READMEs, noting that DSH 0.3.x users should stay on 1.0.0.
- Added a manifest consistency test (both `dsh` engine fields and the README must agree), an execution-host preservation test and a regression test for the single marker read on resume; all 24 tests pass.

### 1.0.0 — 2026-12-26

- Initial public release.
