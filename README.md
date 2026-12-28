# 会话隔离 · dsh-session-isolation

[中文](#会话隔离--dsh-session-isolation) · [English](#english)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的每个**新建顶层对话**一个独立工作文件夹，并让文件夹自动跟着对话标题改名。多个对话不再共用同一个项目目录，也就不会互相覆盖文件。

- **零依赖**：纯 JavaScript ESM，无构建步骤、无安装脚本。
- **本地优先**：不联网、不调用模型、不增加系统提示词，所有文件夹都在你自己的电脑上。
- **不删数据**：停用或卸载插件不会删除、移动任何会话文件。

默认隔离根目录是 `~/dsh-sessions`（Windows 上是 `%USERPROFILE%\dsh-sessions`），可用配置项 `root` 改成任意绝对路径。

## 功能

| 时机 | 行为 |
| --- | --- |
| 新开一个顶层对话 | 在隔离根目录下创建 `新会话-<会话 ID 前 8 位>`，并把该对话的工作目录切过去。文件读写、终端相对路径、模型看到的 `Current working directory` 都指向这里。 |
| 对话标题出现或被修改 | 把文件夹改成去掉非法字符后的标题；重名时使用 `标题 (2)`、`标题 (3)`…… |
| 恢复一个受管对话 | 回到它原来的文件夹；如果标题在关闭期间已变化，会补做一次改名。 |
| 停用 / 卸载插件 | 不删除、不移动任何文件夹和文件。新对话回到共享的项目目录；旧对话恢复时仍留在自己的文件夹里。 |

它不会改动会话标题本身——是文件夹跟随标题，不是标题跟随文件夹。

## 不管理哪些对话

- 子代理、旁支对话（side）、回退副本（rewind）；
- 继承历史的分叉对话（fork）；
- 启用插件之前就已存在的会话（不会搬迁旧文件）。

这些对话保留继承到或原本的目录，不创建标记文件，也不会被插件改名。

## 安装

需要 DSH `>=0.4.0-rc.1 <0.5.0-0` 和 Node.js `>=22`。插件只有 GitHub 源码分发，无需构建，安装后即可使用。仍在使用 DSH 0.3.x 的用户请安装 [v1.0.0](https://github.com/likli66/dsh-session-isolation/releases/tag/v1.0.0)。

### 命令行（Web / CLI）

```sh
dsh plugin --profile web add github:likli66/dsh-session-isolation
```

把 `web` 换成你实际使用的 profile 名。安装完成后刷新或重启 DSH 即可生效。也可以写成完整的 GitHub 地址 `https://github.com/likli66/dsh-session-isolation`。

### 桌面版

打开 **设置 → 插件 → 安装 / 添加插件**，粘贴：

```
github:likli66/dsh-session-isolation
```

### 本地开发

```sh
dsh plugin --profile web add ./dsh-session-isolation
```

## 配置

默认根目录是 `~/dsh-sessions`，无需任何配置即可使用。

要更换位置，在所用 profile 的 `cordis.patch.yml` 末尾追加（Windows 示例路径：`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`）：

```yaml
- id: session-isolation
  name: dsh-session-isolation
  config:
    root: '/absolute/path/to/sessions'
```

- `root` 必须是绝对路径，不能是文件系统根（如 `/`、`C:\`）；目录不存在时会自动创建。
- 修改后重启 DSH 或重新加载本插件生效。
- 更换根目录不会搬迁旧根目录下的会话；恢复旧会话时，因为当前目录不在新根目录下，它会被当作普通目录保留（仍可正常使用）。
- 想用回默认目录，删掉 `config` 及以下两行即可。

## 命名规则

初始占位名是 `新会话-<会话 ID 前 8 位>`。标题第一次出现或之后被修改时，按以下顺序生成文件夹名：

1. 统一成 NFC，控制字符和 `< > : " / \ | ? *` 换成空格；
2. 连续空白压成一个空格，去掉首尾空白以及结尾的点和空格；
3. 最多保留 60 个 Unicode 码点（不会把 emoji 劈成半个）；
4. 空标题回退到占位名；
5. Windows 保留名 `CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`（含带扩展名写法）前加下划线，例如 `CON` → `_CON`；
6. 目标名已被其他文件夹占用时，依次尝试 `标题 (2)`、`标题 (3)`……最多到 `(9999)`。

已经带 ` (数字)` 后缀的文件夹在这条标题不变时不会反复改名（所以恢复会话不会把 `标题 (2)` 变成 `标题 (3)`）。Windows 下比较文件名不区分大小写。

## 文件夹里的标记文件

每个受管文件夹内有一个 `.dsh-session-isolation.json`：

```json
{
  "plugin": "dsh-session-isolation",
  "version": 1,
  "sessionId": "session-…",
  "title": "当前标题",
  "createdAt": "…",
  "updatedAt": "…"
}
```

它用来确认“这个文件夹属于这个会话、由本插件管理”，也是恢复对话时判断是否接管的依据。**请不要删除或改写它**：如果删掉，插件会把这个文件夹当成用户自己的目录，不再跟随标题改名。标记文件不参与对话内容，也不会发给模型。

## 边界与限制

- 只处理**插件启用后新建的顶层会话**（DSH 会话来源为 `startup`、没有继承事件、没有 origin）；`resume` 时仅在当前工作目录是隔离根目录的直接子目录且标记匹配时才接管。`clear` / `compact` 不是新会话来源。
- 如果用户或其他插件在隔离之后又主动改了工作目录，以新的选择为准；本插件只在标题事件或恢复会话时再按标记核对，不会硬抢回来。
- 如果用户手动删除了整个会话文件夹，核心的工作目录服务会把该会话恢复回原项目目录并提示；插件不会重建已删除的文件夹（标记也一起没了）。
- Windows 上如果文件夹被占用（例如对话里的终端或后台进程正把该目录当作当前目录），改名会失败。插件保留旧文件夹和旧路径，并自动重试：1、3、8、20、45、90 秒（最多 6 次）；标题再变化或下次恢复对话时也会重新尝试，直到成功。其余文件（含标记）不受影响。
- 只在同一卷内 `rename`（隔离根目录的直接子文件夹之间），不跨盘移动数据，不复制、不删除会话文件。
- 所有数据都在本机；插件不联网，不调用模型，不新增系统提示词，不增加模型请求。唯一的会话记录改动是一条 `workspace-root/change` 事件（与核心切换工作目录用的是同一种事件），它会让模型上下文的当前工作目录跟着更新；不额外插入对话消息。
- 如果会话在 DSH 0.4+ 中已切换到非本地执行主机，标题改名只更新本机隔离目录的记录，并保留当前选中的主机，不会把工具调用切回本机。
- 仅适用于宿主端（Host），不包含网页端界面组件；在插件列表里能看到名称、说明和图标。
- 非法配置（非绝对路径或是文件系统根）会在加载时记录警告并停用插件；目录不可写或改名失败只记录警告，不会让新对话创建失败。

## 开发与测试

```sh
node --test test/isolation.test.mjs
```

测试只使用 Node 内置模块，在临时目录里用假的 Cordis 上下文驱动插件，覆盖命名、重名、恢复、忽略派生会话、失败回滚、改名重试与计时器清理等场景；不接触真实 profile、不启动浏览器、不调用模型。

仓库结构：

- `index.js` — 宿主插件（唯一运行时代码）
- `cordis.patch.yml` — 插件清单补丁
- `locale/zh.json`、`locale/en.json` — 插件管理里的名称与说明
- `icon.svg` — 原创文件夹 + 锁图标（36×36，透明底）
- `test/isolation.test.mjs` — 单元测试
- `CHANGELOG.md` — 版本更新记录
- `LICENSE` — MIT

## License

[MIT](./LICENSE) © 2026 likli66

---

## English

A dependency-free host plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that gives every **new top-level conversation** its own working folder and keeps the folder name in sync with the conversation title.

### What it does

| When | What happens |
| --- | --- |
| A new top-level conversation starts | Creates `新会话-<first 8 chars of session id>` under the isolation root and switches the conversation's working directory there (file tools, terminal relative paths and the `Current working directory` seen by the model all follow). |
| The title is generated or changed | Renames the folder to the sanitized title, using ` (2)`, ` (3)`… on collisions. |
| A managed conversation is resumed | Returns to its own folder and applies any title change that happened while it was closed. |
| The plugin is disabled or uninstalled | Nothing is deleted or moved. New conversations go back to the shared project directory; old ones stay in their folders. |

Subagents, side conversations, rewinds, forks and sessions created before the plugin was enabled are left untouched. The plugin never changes the conversation title.

### Install

Requires DSH `>=0.4.0-rc.1 <0.5.0-0` and Node.js `>=22`. If you are still on DSH 0.3.x, install [v1.0.0](https://github.com/likli66/dsh-session-isolation/releases/tag/v1.0.0).

```sh
dsh plugin --profile web add github:likli66/dsh-session-isolation
```

Replace `web` with your profile name. On DSH Desktop use **Settings → Plugins → Add plugin** and paste `github:likli66/dsh-session-isolation`.

### Configuration

The default root is `~/dsh-sessions` (`%USERPROFILE%\dsh-sessions` on Windows). To use another location, append this to your profile's `cordis.patch.yml` and restart DSH:

```yaml
- id: session-isolation
  name: dsh-session-isolation
  config:
    root: '/absolute/path/to/sessions'
```

`root` must be an absolute directory path that is not a filesystem root. Changing the root does not move existing conversations.

### Naming and safety

- Folder names are NFC-normalized; control characters and `<>:"/\|?*` become spaces, runs of whitespace collapse, trailing dots/spaces are trimmed, and at most 60 Unicode code points are kept.
- Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, including names with extensions) get a leading underscore. Empty titles fall back to the placeholder name.
- Each managed folder holds a `.dsh-session-isolation.json` marker that ties it to one session. Do not delete or edit it — without it the folder is treated as user-owned and stops following the title.
- Renames stay inside the isolation root and never copy or delete session files. If a rename is blocked (for example by a Windows file lock), the old folder and path are kept and the rename is retried after 1, 3, 8, 20, 45 and 90 seconds, and again on later title changes or when the conversation is resumed.
- No network access, no model calls, no system-prompt additions. The only session-record change is a `workspace-root/change` event, the same mechanism the core uses to switch working directories.
- If DSH 0.4+ has switched a session to a non-local execution host, title renames still update the local isolation record but preserve the selected host, so tool calls are not moved back to the local machine.
- Host-only: there is no web UI component. The plugin appears with a name, description and icon in the plugin list.

### Development

```sh
node --test test/isolation.test.mjs
```

Tests use only Node built-ins and a fake Cordis context in temporary directories. No browser, model or real profile is touched.

### License

[MIT](./LICENSE) © 2026 likli66
