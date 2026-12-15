# dsh-channel-doctor

DeepSeek Harness **账号渠道自检工具**：一键遍历 Channel Pack 插件接入的全部账号，每个账号向代表模型发一次真实推理请求，汇总「通过 / 失败」并归类失败原因。

## 它能回答什么

> 「我的这些账号，现在到底哪个还能用？」

- 遍历全部 provider 的全部**启用**账号（自动发现，无需手填）
- 每个账号只向**一个代表模型**发 1 次真实推理（prompt 固定 `只回答两个字:收到`）
- 汇总通过数，并把失败按原因归类：付费墙 / 额度耗尽 / 风控停用 / 模型 ID 不被接受 / 限流 / 凭证失效
- 支持 `--json` 机器可读输出、`--dry-run` 只列不测、`--provider` 过滤

## 原理

复用 DeepSeek Harness 自带的 `account.test` RPC。该 RPC 的语义是「**无条件发一次真实请求、不写任何存储、不污染账号状态**」（见插件 `@ebony-vinyl/dsh-our-free-model` 的 `pack.js` 中 `case "account.test"` 注释）。

访问方式：通过浏览器会话签名 cookie 直连 `POST /api/channel-pack`。签名密钥来自 `~/.dsh/.credentials.yaml` 里持久化的 `browser-session` secret（与 harness 内置 browser-auth 同一套算法），因此**无需 launch token、无需 GUI 交互**。

> ⚠️ 本工具是**只读探活**，不会改变账号状态、不会清限流标记、不会写回任何数据。但每个账号都会真实地打一次上游请求（消耗极少量额度）。

## 前置条件

- 本机已安装并运行 DeepSeek Harness Desktop（默认监听 `http://127.0.0.1:60349`）
- 已安装 `@ebony-vinyl/dsh-our-free-model` 插件并登录了至少一个账号
- `~/.dsh/.credentials.yaml` 存在且含浏览器会话 secret（正常运行过 GUI 即会生成）
- Node.js ≥ 18（脚本仅用 `node:` 内置模块，无第三方依赖）

## 用法

```bash
node dsh-channel-doctor.mjs                 # 全部 provider 全部启用账号
node dsh-channel-doctor.mjs --dry-run       # 只列账号与代表模型，不发请求
node dsh-channel-doctor.mjs --provider qoder --provider trae   # 只测指定 provider
node dsh-channel-doctor.mjs --json          # 输出 JSON
node dsh-channel-doctor.mjs --base http://127.0.0.1:60349      # 自定义地址
node dsh-channel-doctor.mjs --timeout 60000 # 单账号 RPC 超时（默认 30s）
```

退出码：`0` = 全部通过；`1` = 存在失败；`2` = 无法连接 / 未授权 / 无账号。

## 输出示例

```
共发现 2 个启用账号（minimax, loomy）

  ✅ minimax/minimax-b72861ad  MiniMax-M3  2383ms
  ✅ loomy/白泽   GLM-5.3-Flash  4335ms

===== 汇总 =====
通过 2/2
```

失败时（示例）：

```
  ❌ lobsterai/137******28  deepseek-v4-flash  80ms — 账号被上游风控暂时停用…
  ❌ trae/137******28  glm-5.4  265ms — 免费额度用尽（1005 exceed quota limit）

===== 汇总 =====
通过 1/3

失败分类:
  免费额度用尽: 1
  账号被上游风控停用: 1
```

## 各 provider 的代表模型

每个账号只测一个「代表模型」，选的是该 provider 里**免费 / 低消耗 / 最稳定**的官方模型，避免把「某个高倍率模型不可用」误判成「账号坏了」。

| provider | 代表模型 | 说明 |
|---|---|---|
| qoder | `ultimate` | 账号 modelRateLimits 内模型 |
| qodercn | `gmodel` | 账号 modelRateLimits 内模型 |
| minimax | `MiniMax-M3` | 官方 fallback，可开关思考 |
| lobsterai | `deepseek-v4-flash` | 官方 fallback 首项 |
| loomy | `GLM-5.3-Flash` | 倍率最低（x0.8） |
| trae | `glm-5.4` | 官方内置模型（非 custom） |
| cline | `cline-free/mimo-v2.6-flash` | 免费模型 |
| raccoon | `sn-sensenova-6-8-flash` | 免费模型 |
| zcode | `GLM-5.3-Flash` | 官方 builtin |
| opencode | `deepseek-v4.1-flash-free` | 匿名免费模型 |
| gemini | `gemini-3.8-flash` | 官方 flash |

> 模型 ID 随插件版本更新可能变化。若某 provider 报「模型 ID 不被上游接受」，请对照插件 `vendor/channel-pack/pack.js` 中对应 `<PROVIDER>_FALLBACK_MODELS` 表更新 `REPRESENTATIVE_MODEL`。

## 失败原因说明（诚实版）

「❌」不一定等于「通道坏了」，常见原因：

- **付费墙 / 额度耗尽**：账号免费额度归零，上游直接回付费定价页，换任何模型都一样
- **风控停用**：账号被上游风控临时/永久停用（多因经第三方代理转接）
- **免费额度用尽**（如 trae `1005`）：该账号在某模型上的免费额度耗尽，等重置或换号
- **模型 ID 不被接受**：代表模型过期 / 变 custom，需更新 `REPRESENTATIVE_MODEL`
- **限流 / 凭证失效**：短暂限流或 token 过期

## 安全

- 签名密钥（`browser-session` secret）只在内存中用于签名，**不写盘、不打印、不上传**
- 本工具不读取、不回显任何账号 token / secret / API key
- 推荐 fork 后自用；勿把本机 `~/.dsh/.credentials.yaml` 提交到任何仓库

## License

MIT
