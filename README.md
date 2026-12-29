# Nutstore MCP

单用户 Cloudflare Worker，使用 GitHub OAuth 验证身份，向支持 Streamable HTTP 的 MCP 客户端提供坚果云文件管理。访问根目录由部署配置 `NUTSTORE_ROOT` 指定，路径与目录限制不写死在代码中。认证流程沿用 [Codeup File Adapter](https://github.com/keeyangyy/codeup-file-adapter)，保留原 MIT 许可。

## 使用

连接地址为 Worker 的 /mcp，选择 OAuth 动态注册和 PKCE S256，权限为 files:manage。核对回调地址后再同意授权。所有路径相对于部署配置的坚果云根目录 `NUTSTORE_ROOT`，例如配置为 `/notes/` 时，`/rules/` 对应坚果云 `/notes/rules/`。使用原始中文路径，不能传 URL 或百分号编码。

|工具|行为|
|---|---|
|list_files(path="/")|列举直接子项。达到 750 条时标记 possiblyTruncated，暂不自动翻页|
|read_file(path)|返回 {file_text, etag}，UTF-8 正文最多 1 MiB。正文键用 file_text，避开客户端保留的 content 字段|
|write_file(path,content,etag?)|省略 etag 只允许新建。更新须原样传回含引号的强 ETag，遇到 ETAG_CONFLICT / CONFLICT 重新读取并核对差异。成功返回 saved:true 与 etag；坚果云 PUT 不返回 ETag 时自动回读一次获取最新值|
|create_folder(path)|在已有父目录下创建一级目录（已存在时坚果云按成功返回）|
|move_file(path,to)|移动或重命名文件或目录；源不存在返回 NOT_FOUND，目标已存在（文件或目录）返回 CONFLICT，不合并、不覆盖|

## 安全边界

- 上游固定为坚果云 WebDAV，访问根目录由 `NUTSTORE_ROOT` 指定。所有路径逐段校验和编码，移动两端均检查，禁止重定向、根目录变更和删除。目录响应仅返回允许的直接子项。
- 移动前先检查目标路径是否存在（文件或目录），存在即返回 CONFLICT，不发送 MOVE；坚果云会把源目录合并进已存在的目标目录，必须由 Worker 拦截。
- 过滤常见敏感名称，如 .env、.env.*、.dev.vars、.ssh、.git 和部分密钥扩展名。名称过滤无法识别任意命名的密钥。部署前将敏感文件移出同步范围。移动目录会连同其内容一起移动。
- 主账号应用密码可能拥有更大权限。隔离由 Worker 实施，持有密码或能修改 Worker 的人仍可能访问其他目录。不要将凭证放进同步目录。规则和技能会影响后续 Agent 行为，建议在客户端保留写入确认。
- 不保存文件正文。OAuth 客户端、授权和令牌使用专用 KV。撤销坚果云应用密码可切断上游访问。

## 错误返回

工具失败时返回 isError 和文本错误码。路径校验失败为 INVALID_OR_PRIVATE_PATH 或 INVALID_PATH；文件超过 1 MiB 为 TOO_LARGE，非文本为 NOT_TEXT，列表非法为 INVALID_LIST，ETag 格式非法为 INVALID_ETAG。上游状态映射：404 为 NOT_FOUND；write 与 create_folder 的 409、move 目标父目录不存在为 PARENT_NOT_FOUND；新建目标或移动目标已存在（文件或目录）、move 的 409、非 write 的 412 为 CONFLICT；write 的 412 为 ETAG_CONFLICT；401、403、423、429 分别为 AUTH_FAILED、PERMISSION_DENIED、LOCKED、RATE_LIMITED；3xx 为 UPSTREAM_REDIRECT_BLOCKED（禁止跟随重定向）；5xx 为 UPSTREAM_ERROR。

ChatGPT 网页端会把任意 MCP 工具的 isError 结果外层统一显示为 INVALID_ARGUMENT（Error code: INVALID_ARGUMENT; ... Error calling MCP tool: [TextContent(text='...')]），具体错误码以 TextContent 内的文本为准；不要改用 isError:false 规避。

## 验证与部署

1. Node.js 24 下运行 npm ci、npm test、npm run check、npm run integration。最后一项执行 Wrangler 试打包和本地 Worker 测试，WebDAV 使用模拟上游。
2. 创建独立 Cloudflare KV 和 GitHub OAuth App：
   - 运行 `npx wrangler kv namespace create nutstore-mcp-oauth`，记下返回的 KV ID。
   - 在 GitHub OAuth Apps 创建应用：主页填 `ORIGIN`，回调填 `ORIGIN` 加 `/callback`，无需仓库权限；记下 Client ID 与 Client Secret。
3. 复制 `wrangler.jsonc` 为 `wrangler.local.jsonc`，填写 vars 与 KV 绑定（`kv_namespaces[0].id`，binding 保持 `OAUTH_KV`）：

| 字段 | 填写内容 |
| --- | --- |
| `kv_namespaces[0].id` | 第 2 步创建的专用 KV ID |
| `ORIGIN` | Worker 源地址，仅 HTTPS、无末尾斜杠 |
| `NUTSTORE_ROOT` | 坚果云访问根目录，以 `/` 开头和结尾，如 `/notes/`；`/` 表示整个坚果云，建议按最小权限配置子目录 |
| `GITHUB_CLIENT_ID` | 第 2 步创建的 GitHub OAuth App Client ID |
| `ALLOWED_GITHUB_USER_ID` | 允许登录的 GitHub 数字 ID 字符串，可用 `gh api user --jq .id` 查询 |

4. 部署并写入三个 Secret。配置或密钥缺失、`NUTSTORE_ROOT` 非法时服务返回 503。分别运行以下命令，按提示输入对应值：

```sh
npx wrangler deploy --config wrangler.local.jsonc
npx wrangler secret put GITHUB_CLIENT_SECRET --config wrangler.local.jsonc   # GitHub OAuth App Secret
npx wrangler secret put NUTSTORE_USER --config wrangler.local.jsonc          # 坚果云账号
npx wrangler secret put NUTSTORE_PASSWORD --config wrangler.local.jsonc      # 坚果云专用应用密码
```

5. 验证匿名访问 /mcp 返回 401，再授权并在专用临时目录验证列出、读写、旧版本冲突和移动。通过坚果云客户端清理测试目录。不要复用曾在聊天中发送的测试密码。
