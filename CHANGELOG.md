# Changelog

## 0.4.0 (2026-12-27)

### 修复（Bug & 安全）
- **发布编码修复（P0）**：修复 `lib/publish.js` 将 Base64 直接内联进 `git/trees` 导致上传文件乱码的问题。改为混合提交：≤1MB 纯 UTF-8 文本原文内联，二进制 / 0 字节空文件 / >1MB 文件走 `POST /git/blobs`，并保留 `100755` 可执行权限；`chunkByBytes` 按 `JSON.stringify` 实测 UTF-8 字节串行分批。
- **空仓库 409 安全自举（P0）**：当 `GET /git/ref/heads/{branch}` 返回 `409`（空仓库）时，先通过 Contents API 激活 Git 对象库，再无 `base_tree` 建全量树并生成单根提交（不残留占位文件）；非空仓库严禁使用 `force: true`。
- **CSRF 纵深防御（P0）**：将 `/oauth/start` 由 `GET` 改为 `POST`；写接口新增 `Sec-Fetch-Site: cross-site` → `403` 与非 `application/json` 的 `Content-Type` → `415` 拦截；Loopback `state` 升级为 32 字节随机值 + `timingSafeEqual` 校验。
- **默认私有与预览指标修复**：统一 `publish.js` / `routes.js` / `publish-tool.js` 默认新建私有仓库；`dryRun` 新增 `estimatedRequests`、`binaryFiles`、`executableFiles` 并修正耗时估算。
- **DoH 健壮性**：`dohResolve` 新增 5 秒超时（`finally` 清理定时器）、遵循响应 TTL（30s–600s）、上限 64 条缓存且绝不负缓存。

### 改进与新增（结合 `dsh-github-connect` 实践）
- **面板 Portal 与主题继承**：弹窗通过 `ReactDOM.createPortal(..., document.body)` 渲染防裁切，同时同步 `--dsw-alias-*` 主题变量快照，兼容浅色/深色模式与无 `react-dom` 降级。
- **打开静默校验**：面板打开时若距上次校验超 5 分钟自动静默验证令牌（后端 `verifyStoredToken` 单飞去重 + 前端 generation guard），断网不误登出。
- **面板可调 Scopes 与发布预览**：保持最小权限默认 `read:user repo`，面板内可按需勾选 `workflow` / `gist` / `read:org`（局部透传不污染全局配置）；「发布」页新增「预览」按钮；面板发布统一写入调用留痕。
- **跨平台一键安装与依赖**：新增 `install.sh`、`install.ps1` 与 `.gitattributes`；将 `undici` 移至 `dependencies`（保留缺包兜底提示）。

### 删减与瘦身
- **零托管负担**：移除 `lib/embedded.js` 与 `scripts/mask.mjs`（不再内置作者 OAuth App）；凭据来源透明展示并支持一键清除已记住的 `clientId`。
- **界面极简化**：砍掉「指南」独立 Tab（5 Tab → 4 Tab），全弹窗文案压缩 50%+，未配置凭据时直接呈现 OAuth / Token 表单。
- **文档收敛**：删除重复的 `说明书.md` 与 `改进点.md`，收敛为 `README.md` + `CHANGELOG.md`。

## 0.3.2 (2026-12-04)
- 修复父提交缺失退化清空远端、写接口鉴权加固、回调双路径 `/` 与 `/callback`、发布准入四件套、短命令牌自动续期、`undici` 缺包明确报错；后续 `09c7a1f` 补强 URL 校验、`Link` 翻页、原子写盘与 UI 同步。

## 0.3.1 (2026-12-04)
- 重做前端面板布局与分区，UI 代码瘦身 46%。

## 0.3.0 (2026-12-04)
- 新增「发布」页签与 `gitdeck_publish` 工具，支持整目录上传与增量提交。

## 0.2.0 (2026-12-04)
- 默认工具名改为 `gitdeck_github_api` 防撞名；新增 Loopback + PKCE、宿主侧登录会话、DoH/钉 IP。

## 0.1.0 – 0.1.1 (2026-10-24)
- 初始版本：设备流 / PAT、通用 GitHub API 工具、只读模式与调用留痕。
