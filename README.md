# dsh-free-model-check

免费模型可用性检测插件（DeepSeek Harness / DSH）。

> **English** — A free-model availability checker for DeepSeek Harness (DSH). Instead of trusting a model list, it real-calls every free and channel model once, records the actual status code and failure reason, ranks the usable ones (overall / vision / text), and lets you switch the current session to a model with one click. Results are cached locally, so you can review the last ranking without re-testing.

## 预览

![免费模型可用性检测面板](docs/preview.png)

## 它做什么

在网页右下角放一个「免费模型检测」按钮。点开后：

1. 从 `/api/our-free-model/summary` 读取当前免费模型清单；
2. 逐个模型走同源 `POST /api/our-free-model/bench`（插件宿主真实调用一次）；
3. 返回 `200` 且 `ok===true` = 真的能用；失败记录状态码和原因；
4. 检测完按强度排名，面板只用**一个榜单 + 顶部切换按钮**（🏆 综合 / 👁 视觉 / 📝 文字），面板高度固定、榜单区独立滚动、底部按钮固定；
   - 悬停任一模型行，会在面板**左侧**弹出完整信息卡（名称/ID/渠道/状态/上下文/分数等），不遮挡面板；
   - 点模型行可把当前 DSH 会话直接切到该模型。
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

- **0.6.1**（2026-12-26）：适配 our-free-model 3.2.7 并优化检测准确性（当前版本）——①账号渠道模型（qoder/qodercn/trae/loomy/raccoon/minimax/gemini 等）如果没有 `effortDefault`，`/bench` 会用默认 `balanced` 被上游以「does not support reasoning effort」拒绝造成假阴性；这类模型改走宿主半 `/channel-probe`（relay 的 `/v1/chat/completions`，不带 effort），relay 不可用或没收录（404）时退回 `/bench`；②排序改为「免费车道 → kilo → 账号渠道」，最先出结果的是最关心的免费模型；③账号渠道行带上 `provider` 标签；④3.2.7 新增的 raccoon 渠道等自动纳入，无需改筛选。
- **0.6.0**（2026-12-25）：适配 dsh-our-free-model 3.x 与 DSH 0.3.0（当前版本）——①宿主半 `ctx.inject` 改为 `['webServer','connection','connection.authentication']`，修掉 0.3.0 Cordis 收紧导致的 `503 admission unavailable`（`/channel-models`、`/channel-probe` 恢复可用）；②模型筛选改为按 `route==='our-free-model'` 取全部可测条目：免费车道 + kilo + 账号渠道（qoder/qodercn/trae/loomy/minimax/minimaxintl/gemini），跳过 combo 与任何隐藏标记；③`/bench` 带上条目的 `effortDefault`（账号渠道模型对 effort 校验严格）；④渠道包清单过滤掉已由 `/bench` 覆盖的渠道和 DSH 原生 provider（deepseek-official/deepseek-account/local-qwen/tabbit），不再重复/误测；⑤3.x 的 `availability` 全是 `unknown`，排序退化为按名称，检测结果以真实调用为准。
- **0.5.5**（2026-12-20）：修复「点模型行切换会话模型没反应」（当前版本）——①`selectModel` 成功实际返回 `{selected:{...}}` 而非 `{ok:true}`，原来误判为失败；②`dsh.sessions.current` 这个 localStorage key 在当前 DSH 里不存在，改为多 key 探测 + 回退 `remote.session.list({})` 取最近会话；③切换失败时把诊断（remote 有无、会话来源）显示到状态行。
- **0.5.4**（2026-12-19）：鼠标悬停榜单里的模型行，在**面板左侧**弹出完整信息卡（名称、ID、渠道、状态、HTTP、响应、能力、上下文/输出、分数、失败原因），不遮挡面板；左侧空间不够时自动放右侧。信息卡挂在 body 上，跟随行垂直对齐；移开消失。
- **0.5.3**（2026-12-19）：面板高度固定（`height:min(76vh,720px)`），改成 flex 纵向布局：标题/阶段/汇总固定在头部，三个按钮固定在底部，中间「榜单+渠道状态+日志」包进 `.ofmc-scroll` 独立上下滚动；收起时高度自动。排名再多也不撑高面板，底部按钮始终可见可点。
- **0.5.2**（2026-12-19）：三个榜单竖排太长，改成「一个榜单 + 顶部切换按钮」（🏆 综合 / 👁 视觉 / 📝 文字），当前榜高亮，切换不重跑检测；面板更短。
- **0.5.1**（2026-12-19）：修复评分失衡——原来 `contextWindow/10000` 让百万上下文独占 100 分，渠道模型元数据缺失算 0 分全垫底（截图里全是 5 分）。改成分档评分（上下文/输出按档位计分，不再是线性除法），未知元数据按中位档（128k/32k）估算，并解析名称里的成本倍率 `x0.03` 给便宜模型加分；参数缺失的模型标灰色「参数未知」标签。现在免费模型与渠道模型同一量级（实测 Kilo 13 分、workbuddy 7.85~10.31 分）。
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

## 相关补丁

仓库里还有 [PATCHES.md](PATCHES.md)，记录对 `dsh-our-free-model@2.1.0` 插件本体做的两个本地补丁（上下文带图自动卸载重试、Provider returned error 让 combo 自动降级）。这些补丁不在本插件代码里，改在 our-free-model 的 `node_modules` 中，升级会被覆盖。

## 安装（本地）

放在 `~/.dsh/plugins/dsh-free-model-check`，然后在 profile 里登记：

1. `~/.dsh/profiles/desktop/package.json`
   - `dsh.profile.bundles` 追加 `"dsh-free-model-check"`
   - `dependencies` 追加 `"dsh-free-model-check": "file:~/.dsh/plugins/dsh-free-model-check"`
2. `pnpm install`（在 profile 目录）
3. 重启 DSH / 刷新网页

或者直接用插件管理器安装本地包。
