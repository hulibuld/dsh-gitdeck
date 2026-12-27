# dsh-gitdeck

在 DeepSeek Harness（DSH）里连接你的 GitHub 账号：输入框左下角点 **Git** 授权，AI 即可使用 `gitdeck_github_api`（REST / GraphQL）与 `gitdeck_publish`（整目录一键发布）帮你建仓、传项目、查 PR、看 Actions。

- **零托管负担**：不内置作者的 OAuth App；你可以用自己的 OAuth App（设备流或回环 PKCE）或直接粘贴 Fine-grained PAT。
- **凭据仅留本机**：存放在 `$DSH_HOME/.dsh-gitdeck/auth.json`（权限 `0600`），不进上下文、不进仓库、不进日志。
- **内置防护**：只读模式、调用留痕、发布前预览（`dryRun`）、不跟随软链、自动屏蔽凭据与密钥文件、打开自动静默校验令牌。

## 安装

### 桌面版（推荐）
打开 DSH **设置 → 插件 → 安装插件**，填入：
```text
github:hulibuld/dsh-gitdeck
```
装完**完全退出并重新打开** DSH。

### 命令行 / 脚本安装
```bash
# 直接通过 DSH CLI 安装（桌面版 profile 为 desktop，网页版为 web）
dsh plugin --profile desktop add github:hulibuld/dsh-gitdeck

# 或在克隆仓库后运行跨平台脚本（默认 desktop，可用 --profile web 切换）
./install.sh --profile desktop
```

```powershell
# Windows PowerShell（克隆仓库后运行）
.\install.ps1 -Profile desktop
```

## 连接 GitHub

点左下角 **Git** 按钮，二选一：
1. **OAuth（推荐）**：在 GitHub → Settings → Developer settings → OAuth Apps 新建应用（勾选 **Enable Device Flow**），填入 **Client ID** 即可走设备流；如同时填 **Client Secret** 且回调地址设为 `http://127.0.0.1/callback`，本机访问可走回环 PKCE 自动回连。面板内可直接勾选所需 scopes（默认最小权限 `read:user repo`，按需勾选 `workflow` / `gist` / `read:org`）。
2. **Token（PAT）**：直接粘贴 Fine-grained Personal Access Token。

## 工具与整目录发布

连接后直接对 AI 说话即可，模型侧暴露两个工具（默认带 `gitdeck_` 前缀，可与其它 GitHub 插件共存）：
- **`gitdeck_github_api`**：通用 REST / `POST /graphql` 调用，支持 `Link` 自动翻页（`nextPage`）与短命令牌自动续期。
- **`gitdeck_publish`**：整目录一键发布（也在面板「发布」页提供 **预览 / 发布** 按钮）：
  - 仓库不存在自动新建（**默认私有**）；分支已存在走增量提交，不覆盖远端其它文件；空仓库自动安全自举。
  - 混合编码：≤1MB 纯 UTF-8 文本原文内联进 `git/trees`，二进制 / 空文件 / >1MB 大文件自动走 `git/blobs`，并保留 `100755` 可执行权限。
  - 上限：**2000 文件 / 单文件 8MB / 总计 40MB**；不跟随符号链接；自动跳过 `.env*`、私钥、常见凭据目录、含密钥片段的文件以及 `.gitignore` 规则。

## 配置项（`cordis.patch.yml` 的 `config`）

| 键 | 作用 |
| --- | --- |
| `toolName` / `publishToolName` | 自定义工具名，默认 `gitdeck_github_api` / `gitdeck_publish` |
| `clientId` / `clientSecret` | 预设 OAuth App 凭据（也支持环境变量 `DSH_GITDECK_CLIENT_ID` / `DSH_GITDECK_CLIENT_SECRET`） |
| `scopes` | 默认 OAuth scopes，默认 `["read:user","repo"]` |
| `proxy` / `noProxy` | 代理设置；`auto` 自动跟随系统代理，`direct` 强制直连 |
| `doh` | `true` 或自定义 DoH URL（5s 超时 + 遵循 TTL 缓存，不负缓存） |
| `hosts` | 手动钉 IP，如 `{ "github.com": "140.82.x.x" }` |
| `authFile` | 自定义凭据文件路径 |
| `maxBodyChars` | 单次 API 返回体截断长度，默认 `60000` |
| `allowedHosts` | 反向代理/端口映射时登记的浏览器访问域名（切勿填公网域名或 `*`） |

## 排障与测试

- **大陆网络连不上**：开 `doh: true` 或配 `proxy` / `hosts`。
- **反向代理报 403**：将浏览器地址栏域名（不含协议与端口）加入 `allowedHosts` 后重启 DSH。
- **本地回归测试**：
  ```bash
  npm test
  ```

## 变更记录与许可

- 详细变更见 [CHANGELOG.md](./CHANGELOG.md)。
- 许可协议见 [LICENSE](./LICENSE)。
