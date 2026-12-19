# our-free-model 本地补丁说明

本文件记录对 `dsh-our-free-model@2.1.0` 插件本体做的本地补丁。这些补丁**不在本仓库的插件代码里**，而是直接改在
`~/.dsh/profiles/desktop/node_modules/dsh-our-free-model/src/`，插件升级会被覆盖，升级后需重新打上。

每个补丁都有 `.bak-<日期>` 备份，回滚 = 备份覆盖回去 + 调插件 `/reload`。

---

## 补丁 1：上下文带图时自动卸载图片重试（2026-12-19）

**问题**：用 `nvidia/nemotron-3.5-super-vl:free` 等模型，上下文带图片时报 `Provider returned error` / `图片保存失败：Unsupported or malformed image data`（`unsupported_content`），整个回合失败。

**根因**：DSH 自带 `compaction-image-offload`（dsh-base 已挂载），监听 `agent/request-error`，但只认 `failure.code === 'IMAGE_OFFLOAD_REQUIRED'` 且带 `offloadImages > 0` 才把最老的图片替换为占位符再重试。our-free-model 返回的是普通 `unsupported_content`，不会触发。

**改动文件**：`src/adapter.js`（备份 `adapter.js.bak-20261219-2344`）

1. `toFailure()` 透传 `error.offloadImages`；
2. 新增 `isImageRefusal(message)` —— 匹配 `图片保存失败` / `unsupported or malformed image` / `unsupported image` / `invalid image` / `image too large` / `unsupported_content` 等；
3. 新增 `countRetainedImages(messages)` —— 数 `block.type === 'image'` 且 `offloaded !== true` 的个数；
4. `runSingle()` 的 catch 里：非 aborted / recovering / expired 且 `isImageRefusal(failure.message)` 且 `retained > 0` 时，把失败改写为
   `failure.code = 'IMAGE_OFFLOAD_REQUIRED'`、`failure.offloadImages = retained`。

**链路**：adapter 的 finish failure → `dsh-agent-loop` 把 `finish.failure` 原样传给 `agent/request-error` 瀑布 → image-offload 识别并 offload → 重试。

---

## 补丁 2：Provider returned error 让 combo 自动降级（2026-12-20）

**问题**：`nvidia/nemotron-3-ultra-550b-a55b:free` 等上游坏模型返回 400 `{"message":"Provider returned error","type":"server_error","code":"CLIENT_ERROR"}`，combo 不降级，直接失败。

**根因**：our-free-model `src/route/classify.js` 里 `CLIENT_ERROR` → `client_error`（`retryable:false`）→ `shouldAdvance=false` → combo 不换下一个模型。而文本规则 `textRuleVerdict` 在 code 规则之前执行。

**改动文件**：`src/route/classify.js`（备份 `classify.js.bak-20261220-0015`）

在 `ERROR_RULES` 里加一条（排在 codeVerdict 之前）：
```js
Object.freeze({ text: 'provider returned error', cooldownMs: COOLDOWN_SHORT_MS,
  kind: FAILURE_KIND.UNAVAILABLE, scope: FAILURE_SCOPE.PROVIDER, retryable: true }),
```

**验证**：`classifyFailure({status:400, code:'CLIENT_ERROR', message:'Provider returned error'})` → `unavailable/provider/retryable=true`，`shouldAdvance=true`；普通 `bad request` 仍 `advance=false`。

---

## 让补丁生效 / 回滚

```powershell
# 生效（改完 src 后调插件热重载，用带 cookie 的 API）
# POST http://127.0.0.1:<GUI端口>/api/our-free-model/reload

# 回滚
cd ~/.dsh/profiles/desktop/node_modules/dsh-our-free-model/src
Copy-Item adapter.bak-20261219-2344 adapter.js -Force
Copy-Item route/classify.js.bak-20261220-0015 route/classify.js -Force
Copy-Item adapter.js.bak-20261220-0040 adapter.js -Force
# 再调一次 /reload
```

---

## 补丁 3：单模型失败时自动换备用模型（2026-12-20）

**问题**：在模型选择器里单独选一个坏模型（如 `nvidia/nemotron-3-ultra-550b-a55b:free` 返回 `Provider returned error`），单模型不走 combo 链，没有"下一个"可换，直接失败。

**改动文件**：`src/adapter.js`（备份 `adapter.js.bak-20261220-0040`，此备份已含补丁 1）

1. `runStream()`：单模型（非 combo）不再直接 `runSingle`，而是先构造一条临时 combo 链交给 `runCombo`；
2. 新增 `fallbackChainFor(entry, snapshot)`：链首 = 用户选的模型（行为不变），尾部接 3 个已验证稳定的备用（`kilo-auto/free`、`nvidia/nemotron-3.5-lightning:free`、`upstage/solar-mini-4-5-free`），只取本 egress  membership 里实际存在的；combo 不被重复包装；备用不足 1 个则不启用；
3. 可用 `settings.singleModelFallback === false` 局部关闭。

**原理**：复用 `runCombo` 的 commit 规则——在任一候选产出首个答案前，所有 chunk（含 reasoning）都缓冲不吐出，失败可降级的候选被整个丢弃，用户看不到切换痕迹；一旦有答案就固定下来。配合补丁 2（Provider returned error → retryable），坏模型会被自动跳过。

**验证**：`node --check` 通过；分派逻辑单测（坏模型链首正确、combo 不重复包装、opt-out 生效）；热重载 `/reload`（reloadCount 5）。

> 注意：插件升级（如 2.1.0 → 3.1.2）会覆盖 `node_modules`，三个补丁都需要重新打。
