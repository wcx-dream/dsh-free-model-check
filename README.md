# dsh-free-model-check

免费模型可用性检测插件（DeepSeek Harness / DSH）。

## 它做什么

在网页右下角放一个「🆓 免费模型检测」按钮。点开后：

1. 从 `/api/our-free-model/summary` 读取当前免费模型清单；
2. 逐个模型走同源 `POST /api/our-free-model/bench`（插件宿主真实调用一次）；
3. 返回 `200` 且 `ok===true` = 真的能用；失败记录状态码和原因；
4. 检测完按强度生成三个榜单：
   - 🏆 **综合榜**：全部可用模型（上下文 + 输出 + 推理 + 思考可关 + 视觉加分）
   - 👁 **视觉榜**：只看支持视觉的可用模型
   - 📝 **文字榜**：只看纯文本的可用模型
5. 结果自动保存到浏览器 localStorage；下次打开面板会直接显示**上次榜单**，
   点「📋 上次榜单」按钮可随时回看，不必频繁重新检测；检测中关面板（取消）不会覆盖上次榜单；
6. 检测完成后经 DSH connection 的 channel-pack RPC 读一次 `provider.status`，
   在面板底部显示 13 个账号渠道（CodeArts / CodeBuddy / WorkBuddy / LobsterAI /
   Qoder / Qoder CN / TRAE / Cline / Loomy / Raccoon / MiniMax / ZCode / Gemini）
   的启用状态与账号数（只读，不做真实调用、不消耗账号额度；宿主没有
   connection 服务时自动跳过此块，不影响上面的检测）；
7. 还会测「接入的其他家模型」（渠道包里的 provider）：清单走宿主半
   `GET /api/free-model-check/channel-models`，逐个真实调用走
   `POST /api/free-model-check/channel-probe`（宿主在服务端调我们的 relay，
   同源、无 CORS）；**可用的**和免费模型一起进三榜，名字后面带 provider 小标签；
8. 面板打开时默认**收起**，不展开上次榜单；点「📋 上次榜单」才展开；
9. **点榜单里的模型行 → 把当前会话切到该模型**（调 DSH `remote.session.selectModel`，
   provider/model 用行里的 switchProvider / switchModel）。

和 dsh-our-free-model 的「只列清单不探测」不同，这个插件是**真实调用**，所以结果可信。

## 检测流程

1. 读 `summary`；按 `availability` 排序（`available` 在前，`throttled` / `region-blocked` 在后），combo 与隐藏项排除；
2. 3 路并发调同源 `/api/our-free-model/bench`（插件宿主真实调一次该模型），每个 30s 超时；
   网络错误 / 502-504 重试 1 次，4xx 和 500（限流/余额）不重试；
3. 结果按清单原顺序回填，三榜照旧；随后接着测「接入的其他家模型」：宿主半
   `/api/free-model-check/channel-models` 取清单（relay 里除 our-free-model 自己的
   lane 与 modlens 包装外的全部 provider 模型），`/channel-probe` 3 路并发逐个真实调用；
4. 渠道模型没有 contextWindow/maxOutput 元数据，打分时按 0 计（所以通常排在免费模型之后），
   榜单行尾会带 `provider` 小标签；最后读一次渠道状态；
5. 完成提示带总用时；检测中取消不覆盖上次保存的榜单。

> 为什么不用本地转发：our-free-model 2.1.0 的转发 JSON 响应没有 CORS 头，浏览器跨端口读不到，
> 会整批变成 `Failed to fetch`（服务端其实已经收到请求）。`/bench` 与宿主代理都同源，没有这个问题。
>
> ⚠️ 宿主半 `lib/index.js` 的改动生效需要宿主重载插件（改 `cordis.patch.yml` 触发热更新，或重启 DSH）。

## 注意

- 每个模型都会消耗一点点免费额度（8 token 级别）；
- 免费车道配额用尽时（`summary.laneAvailable=false`），非 Kilo 条目会全部报「限流」，Kilo 渠道不受那条断路器影响；
- 面板可以随时关闭，再次点按钮会重新打开（检测中关面板会停止补发新请求）。

## 更新记录

- **0.5.0**（2026-12-19）：面板默认收起（打开不自动展开上次榜单，点「📋 上次榜单」才展开）；
  榜单里的模型行可点击 → 切换 DSH 当前会话的模型（`remote.session.selectModel`，读
  `localStorage.dsh.sessions.current` 拿 sessionId）；每行带 data-provider / data-model。
- **0.4.0**（2026-12-19）：榜单加入「接入的其他家模型」（渠道包）——宿主半新增
  `/api/free-model-check/channel-models` 与 `/channel-probe`（服务端调 relay，绕过 CORS），
  可用的渠道模型一起进三榜并带 provider 小标签；界面与触感优化（渐变底色、面板弹入动画、
  按钮 hover/按压回弹/焦点环、行 hover、自绘滚动条、provider 胶囊标签、触屏 tap 高亮关掉）。
- **0.3.0**（2026-12-19）：检测改走同源 `/bench`（修掉浏览器跨端口读转发响应被 CORS 挡住 → 全部 `Failed to fetch`）；
  取消检测不再覆盖上次榜单、不再把已关掉的面板重新弹出来。
- **0.2.1**（2026-12-19）：检测流程完善——3 路并发、30s 超时、5xx/网络错误重试一次、
  按 summary 已知状态排序、try/finally 保证恢复转发、错误消息带 code 截 160 字、
  结果按原顺序回填、完成显示总用时。
- **0.2.0**（2026-12-19）：新增渠道状态区（channel-pack `provider.status`，只读）；
  检测前记录转发配置的 enabled/host/port 并在结束后完整还原（不再只还原 enabled）；
  适配 our-free-model 2.1.0 的 summary 结构。
- **0.1.0**（2026-11-21）：初版。免费模型清单 + 本地转发真实调用 + 三榜 + 本地缓存。

## 安装（本地）

放在 `~/.dsh/plugins/dsh-free-model-check`，然后在 profile 里登记：

1. `~/.dsh/profiles/desktop/package.json`
   - `dsh.profile.bundles` 追加 `"dsh-free-model-check"`
   - `dependencies` 追加 `"dsh-free-model-check": "file:~/.dsh/plugins/dsh-free-model-check"`
2. `pnpm install`（在 profile 目录）
3. 重启 DSH / 刷新网页

或者直接用插件管理器安装本地包。
