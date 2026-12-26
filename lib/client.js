/**
 * dsh-free-model-check —— 浏览器半侧（手写 __ModuleLoader__ bundle，无需构建工具）。
 *
 * 在页面右下角放一个「免费模型检测」按钮；点开面板后：
 *   1. 从 /api/our-free-model/summary 取清单；
 *   2. 逐个模型走同源 POST /api/our-free-model/bench（插件宿主真实调用一次）：
 *      3 路并发；30s 超时；网络错误/502-504 重试一次；按 summary 已知状态排序；
 *      （不再走本地转发的跨端口 fetch——2.1.0 转发响应没 CORS 头，浏览器会 "Failed to fetch"）
 *   3. 200 且 ok===true = 真的能用；失败记录原因（消息前 160 字）；
 *   4. 再接「接入的其他家模型」（渠道包）：GET /api/free-model-check/channel-models 取清单、
 *      POST /api/free-model-check/channel-probe 逐个真实调（宿主半代理调 relay，同源无 CORS），
 *      可用的跟免费模型一起进三榜（带 provider 小标签）；
 *   5. 按强度分生成三个榜单：综合榜、视觉榜、文字榜；
 *   6. 检测结果自动存进 localStorage，下次打开面板直接显示「上次榜单」，
 *      点「上次榜单」按钮可随时回看；检测中关掉面板（取消）不会覆盖上次榜单；
 *   7. 检测完成后经 DSH connection 的 channel-pack RPC 读一次 `provider.status`，
 *      在面板底部显示 13 个账号渠道的启用状态（只读，不做真实调用）；
 *   8. 面板打开时默认收起，不自动展开上次榜单；点「📋 上次榜单」才展开。
 *      点榜单里的模型行 → 调 DSH remote.session.selectModel 把当前会话切到该模型
 *      （provider/model 用行里的 switchProvider/switchModel）。
 *
 * 免费模型检测只走同源 HTTP；渠道状态是只读 RPC，拿不到 connection 时自动降级。
 * 修改后 `node --check lib/client.js` 验证语法（它是表达式，不是语句）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-free-model-check',
  factory: function () {
    var module = { exports: {} }

    var API = '/api/our-free-model'
    var CHECK_API = '/api/free-model-check'
    var BTN_ID = 'ofmc-launch'
    var PANEL_ID = 'ofmc-panel'
    var STYLE_ID = 'ofmc-style'
    var STORAGE_KEY = 'ofmc-last-run-v1'

    // 渠道包（our-free-model 2.x 的账号渠道）的供应商 id 与显示名。
    // 只用于检测完顺手读一次 provider.status 展示「渠道状态」，不做真实调用。
    var CHANNEL_PROVIDERS = ['codearts', 'buddy', 'workbuddy', 'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'zcode', 'gemini']
    var CHANNEL_LABEL = { codearts: 'CodeArts', buddy: 'CodeBuddy', workbuddy: 'WorkBuddy', lobsterai: 'LobsterAI', qoder: 'Qoder', qodercn: 'Qoder CN', trae: 'TRAE', cline: 'Cline', loomy: 'Loomy', raccoon: 'Raccoon', minimax: 'MiniMax', zcode: 'ZCode', gemini: 'Gemini' }

    /**
     * 取 DSH 宿主的 connection 服务并包一个 channel-pack RPC 调用器。
     * 拿不到 connection（或旧宿主）时返回 null，渠道状态就降级为「不可用」，
     * 不影响免费模型的真实检测。
     */
    function connectionRpc(ctx) {
      var connection
      try { connection = ctx && ctx.connection } catch (e) { connection = undefined }
      if (connection === undefined && ctx && typeof ctx.get === 'function') {
        try { connection = ctx.get('connection') } catch (e2) { connection = undefined }
      }
      if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') return null
      return function (method, payload, timeoutMs) {
        var ctrl = new AbortController()
        var timer = setTimeout(function () { ctrl.abort() }, timeoutMs || 60000)
        return connection.rpc.call('/api', 'channel-pack', { method: method, payload: payload }, ctrl.signal)
          .then(function (result) {
            clearTimeout(timer)
            if (result && result.ok === true) return result.value
            if (result && result.ok === false) {
              var e = result.error || {}
              throw new Error(e.message || e.code || 'rpc-failed')
            }
            return result
          }, function (err) { clearTimeout(timer); throw err })
      }
    }

    // ── 同源 HTTP ───────────────────────────────────────────────────────────

    function readJson(res) {
      return res.text().then(function (text) {
        var data = null
        try { data = text === '' ? null : JSON.parse(text) } catch (e) { data = null }
        if (!res.ok) {
          var msg = (data && data.error) ? data.error : ('HTTP ' + res.status)
          var err = new Error(msg)
          err.status = res.status
          throw err
        }
        return data
      })
    }

    function apiGet(path) {
      return fetch(API + path, { cache: 'no-store' }).then(readJson)
    }

    function apiPost(path, body) {
      return fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(readJson)
    }

    function sleep(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms) })
    }

    function esc(text) {
      return String(text == null ? '' : text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
    }

    function round2(n) {
      return Math.round(n * 100) / 100
    }

    function timeLabel(ts) {
      var d = new Date(ts)
      if (isNaN(d.getTime())) return '未知时间'
      var pad = function (x) { return x < 10 ? '0' + x : String(x) }
      return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    /** 上下文/输出分档：避免 100 万上下文用线性除法一家独大（原来 100万/10000=100 分，其它全被压扁）。 */
    function contextTier(cw) {
      if (!cw || cw <= 0) return 3            // 未知 → 中位档（128k）
      if (cw >= 1000000) return 6
      if (cw >= 500000) return 5
      if (cw >= 256000) return 4
      if (cw >= 128000) return 3
      if (cw >= 64000) return 2
      return 1
    }
    function outputTier(mo) {
      if (!mo || mo <= 0) return 3            // 未知 → 中位档（32k）
      if (mo >= 131072) return 5
      if (mo >= 65536) return 4
      if (mo >= 32768) return 3
      if (mo >= 16384) return 2
      return 1
    }
    /**
     * 基础强度分：上下文档 + 输出档 + 推理 + 思考可关 + 成本倍率 + 小模型惩罚。
     * 未知元数据按中位档估算（不再当 0），避免渠道模型分数被压到 5 分失去参考价值。
     */
    function baseScore(entry) {
      var s = 0
      s += contextTier(entry.contextWindow)
      s += outputTier(entry.maxOutput)
      s += entry.reasoning ? 3 : 0
      s += entry.canDisableThinking ? 1.5 : 0
      // 从 name 里解析成本倍率 x0.03：越便宜加分越多；x0.00（免费）最高；没有倍率不加分。
      var n = String(entry.name || entry.id || '').toLowerCase()
      var mult = n.match(/x(\d+(?:\.\d+)?)/)
      if (mult) {
        var m = parseFloat(mult[1])
        s += m === 0 ? 2 : Math.max(0, 2 - m)   // x0→+2, x0.03→+1.97, x0.69→+1.31, x1→+1
      }
      if (n.indexOf('1.7b') >= 0 || n.indexOf('nano') >= 0) s -= 1.5
      if (n.indexOf('auto') >= 0 || n.indexOf('router') >= 0) s -= 0.5
      return s
    }

    /** 把一条结果补齐成榜单需要的形状（兼容旧缓存）。 */
    function normalizeRow(r) {
      var vision = r.vision === true
      var reasoning = r.reasoning === true
      var cw = Number(r.contextWindow) || 0
      var mo = Number(r.maxOutput) || 0
      var estimated = cw <= 0 || mo <= 0   // 元数据缺失 → 评分用中位档估算，界面标注「参数未知」
      var bs = baseScore({
        contextWindow: cw,
        maxOutput: mo,
        reasoning: reasoning,
        canDisableThinking: r.canDisableThinking === true,
        name: r.name,
        id: r.id,
      })
      return {
        id: r.id,
        name: r.name,
        provider: r.provider || '',
        switchProvider: r.switchProvider || r.provider || '',
        switchModel: r.switchModel || r.id || '',
        ok: r.ok === true,
        status: r.status || 0,
        ms: r.ms || 0,
        msg: r.msg || '',
        vision: vision,
        reasoning: reasoning,
        contextWindow: cw,
        maxOutput: mo,
        estimated: estimated,
        scoreAll: round2(bs + (vision ? 1.5 : 0)),
        scoreVision: round2(bs + 1.5),
        scoreText: round2(bs),
      }
    }

    // ── 上次结果持久化 ──────────────────────────────────────────────────────

    function saveLast(results) {
      try {
        var payload = {
          at: Date.now(),
          results: results.map(function (r) {
            return {
              id: r.id, name: r.name, provider: r.provider || '',
              switchProvider: r.switchProvider || '', switchModel: r.switchModel || '',
              ok: r.ok, status: r.status, ms: r.ms, msg: r.msg,
              vision: r.vision, reasoning: r.reasoning,
              contextWindow: r.contextWindow, maxOutput: r.maxOutput, estimated: r.estimated,
            }
          }),
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
      } catch (e) { /* 存储不可用时静默跳过 */ }
    }

    function loadLast() {
      try {
        var raw = localStorage.getItem(STORAGE_KEY)
        if (!raw) return null
        var data = JSON.parse(raw)
        if (!data || !Array.isArray(data.results) || !data.at) return null
        return { at: data.at, results: data.results.map(normalizeRow) }
      } catch (e) { return null }
    }

    // ── 检测主流程 ──────────────────────────────────────────────────────────

    async function detect(ctx) {
      var state = ctx.state
      var ui = ctx.ui

      ui.setPhase('读取模型清单…')
      var summary = await apiGet('/summary')
      var catalog = (summary && summary.catalog) || []
      // our-free-model 3.x：免费车道（channel 为空）、kilo 渠道、账号渠道（qoder/qodercn/trae/loomy/minimax/gemini…）
      // 都走 route='our-free-model'，用同源 /bench 真实调用；combo 是组合路由不测；被隐藏/过滤掉的不测。
      // 2.x 的 channel 为 'free' 也继续兼容。
      var models = catalog.filter(function (entry) {
        if (!entry) return false
        if (entry.channel === 'combo') return false
        if (entry.hiddenByUser || entry.hiddenByGroup || entry.hiddenByLane || entry.hiddenByAllowlist) return false
        if (entry.route !== undefined && entry.route !== 'our-free-model') return false
        return true
      })
      if (models.length === 0) throw new Error('清单里没有可测的模型')

      // 已经由 /bench 覆盖的渠道（3.x 目录里带 channel 的账号渠道），渠道包清单里不再重复测一遍。
      var catalogChannels = {}
      for (var ci = 0; ci < catalog.length; ci++) {
        var cc = catalog[ci] && catalog[ci].channel
        if (cc && cc !== 'combo') catalogChannels[String(cc).toLowerCase()] = true
      }

      // 已知状态排序：summary 里标成 available 的排前，throttled / region-blocked 排后，
      // 这样先完成、先看到能用的模型（检测仍逐个真实调用）。
      function knownRank(m) {
        if (m.availability === 'available') return 0
        if (m.availability === 'throttled' || m.availability === 'region-blocked') return 2
        return 1
      }
      // 同一已知状态内：免费车道（channel 为空 / 'free'）先测，其次 kilo，最后账号渠道，
      // 这样最先出结果的、排在最前面的都是用户最关心的免费模型。
      function laneRank(m) {
        var c = m.channel
        if (c === undefined || c === null || c === '' || c === 'free') return 0
        if (c === 'kilo') return 1
        return 2
      }
      models.sort(function (a, b) {
        return (knownRank(a) - knownRank(b)) || (laneRank(a) - laneRank(b)) ||
          String(a.name || a.id).localeCompare(String(b.name || b.id))
      })

      if (summary.laneAvailable === false) {
        ui.setPhase('免费车道当前不可用（laneAvailable=false）· 仍逐个真实调用确认…')
      }

      var results = []
      state.results = results
      var startedAt = performance.now()

      // 单个模型探测：走同源 POST /api/our-free-model/bench（插件宿主真实调用一次），
      // 不再走本地转发的跨端口 fetch —— 2.1.0 的转发 JSON 响应不带 CORS 头，
      // 浏览器读不到，之前整批都会变成 "Failed to fetch"。同源 bench 没这个问题。
      // 30s 超时；网络错误 / 502-504 重试一次；4xx 和 500（限流/余额）不重试。
      async function probeOnce(m) {
        var t0 = performance.now()
        var last = null
        for (var attempt = 0; attempt < 2; attempt++) {
          if (state.cancelled) break
          var ctrl = new AbortController()
          var timer = setTimeout(function () { ctrl.abort() }, 30000)
          var outcome
          try {
            var r = await fetch(API + '/bench', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(m.effortDefault ? { model: m.id, effort: m.effortDefault } : { model: m.id }),
              signal: ctrl.signal,
            })
            clearTimeout(timer)
            var text = await r.text()
            var data = null
            try { data = JSON.parse(text) } catch (e2) { data = null }
            var ok = r.ok && !!(data && data.ok === true)
            var msg = ''
            if (!ok) {
              var errText = (data && (data.error || data.message)) || text || ''
              msg = String(errText).replace(/\s+/g, ' ').slice(0, 160)
            }
            outcome = {
              ok: ok,
              status: r.status,
              msg: msg,
              retryable: r.status === 502 || r.status === 503 || r.status === 504,
            }
          } catch (e3) {
            clearTimeout(timer)
            var aborted = e3 && e3.name === 'AbortError'
            outcome = {
              ok: false,
              status: 0,
              msg: aborted ? '超时(30s)' : ('网络错误：' + String((e3 && e3.message) || e3).slice(0, 120)),
              retryable: true,
            }
          }
          last = outcome
          if (outcome.ok || !outcome.retryable || state.cancelled) break
          await sleep(500)
        }
        return {
          ok: !!(last && last.ok),
          status: last ? last.status : 0,
          msg: last ? last.msg : '已取消',
          ms: Math.round(performance.now() - t0),
        }
      }

      // 账号渠道模型（3.x 的 channel=qoder/trae/loomy/raccoon…）如果没有 effortDefault，
      // /bench 会拿默认 effort=balanced 去调，被不支持 reasoning effort 的上游直接拒绝（假阴性）。
      // 这类模型改走宿主半的 /channel-probe（relay 的 /v1/chat/completions，不带 effort），
      // 和渠道包清单同一条真实调用链路；relay 不可用或没收录时再退回 /bench。
      async function probeViaRelay(m) {
        var t0 = performance.now()
        var slash = String(m.id).indexOf('/')
        var relayId = String(m.channel) + '/' + (slash >= 0 ? String(m.id).slice(slash + 1) : String(m.id))
        try {
          var r = await fetch(CHECK_API + '/channel-probe', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: relayId }),
          })
          var data = await r.json().catch(function () { return null })
          if (data && typeof data === 'object') {
            return {
              ok: data.ok === true,
              status: typeof data.status === 'number' ? data.status : r.status,
              ms: typeof data.ms === 'number' ? data.ms : Math.round(performance.now() - t0),
              msg: data.message || (data.ok === true ? '' : (data.error || '')),
              viaRelay: true,
            }
          }
          return null
        } catch (e) { return null }
      }

      try {
        // 3 路并发（原来串行 + 每次 sleep(1200) 太慢）；结果仍按原顺序回填。
        var CONCURRENCY = 3
        var slots = new Array(models.length)
        var nextIndex = 0
        var done = 0
        ui.setPhase('检测 ' + models.length + ' 个模型（并发 ' + CONCURRENCY + '）…')
        async function worker() {
          while (!state.cancelled) {
            var idx = nextIndex++
            if (idx >= models.length) return
            var m = models[idx]
            var isAccountChannel = m.channel !== undefined && m.channel !== null && m.channel !== '' &&
              m.channel !== 'kilo' && m.channel !== 'free' && m.channel !== 'combo'
            var res = null
            if (isAccountChannel && !m.effortDefault && !state.cancelled) {
              res = await probeViaRelay(m)
              // relay 没收录（404）或不可用时退回 /bench，保留它更贴近模型的报错
              if (!res || (!res.ok && res.status === 404)) res = null
            }
            if (!res) res = await probeOnce(m)
            var row = normalizeRow({
              id: m.id,
              name: m.name,
              provider: isAccountChannel ? m.channel : '',
              switchProvider: m.route || 'our-free-model',
              switchModel: m.id,
              ok: res.ok,
              status: res.status,
              ms: res.ms,
              msg: res.msg,
              vision: m.vision,
              reasoning: m.reasoning,
              canDisableThinking: m.canDisableThinking,
              contextWindow: m.contextWindow,
              maxOutput: m.maxOutput,
            })
            slots[idx] = row
            results.push(row)
            done++
            ui.setProgress(done, models.length, m.name)
            ui.addResult(row, done, models.length)
          }
        }
        var workers = []
        for (var w = 0; w < Math.min(CONCURRENCY, models.length); w++) workers.push(worker())
        await Promise.all(workers)

        var ordered = []
        for (var s = 0; s < models.length; s++) if (slots[s]) ordered.push(slots[s])
        results.length = 0
        for (var t = 0; t < ordered.length; t++) results.push(ordered[t])

        // ── 接入的其他家模型（渠道包 relay）───────────────────────────────
        // 由宿主半同源代理：GET /api/free-model-check/channel-models 拿清单、
        // POST /channel-probe 真实调一次（宿主在服务端调 relay，绕开没 CORS 的直连）。
        if (!state.cancelled) {
          ui.setPhase('读取渠道模型清单…')
          var listed = await fetch(CHECK_API + '/channel-models', { cache: 'no-store' })
            .then(readJson).catch(function () { return null })
          var NATIVE_PROVIDERS = { 'deepseek-official': 1, 'deepseek-account': 1, 'local-qwen': 1, 'tabbit': 1 }
          var channelModels = (listed && listed.ok && Array.isArray(listed.models) ? listed.models : []).filter(function (cm) {
            var p = String(cm.provider || '').toLowerCase()
            if (p === '' || NATIVE_PROVIDERS[p]) return false
            if (catalogChannels[p]) return false   // 已由 /bench 覆盖，避免重复
            return true
          })

          if (channelModels.length > 0) {
            var cSlots = new Array(channelModels.length)
            var cIndex = 0
            var cDone = 0
            var cTotal = channelModels.length
            ui.setPhase('检测渠道模型 ' + cTotal + ' 个（并发 ' + CONCURRENCY + '）…')

            async function probeChannel(cm) {
              var t0 = performance.now()
              try {
                var r = await fetch(CHECK_API + '/channel-probe', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ model: cm.id }),
                })
                var data = await r.json().catch(function () { return null })
                if (data && typeof data === 'object') {
                  return {
                    ok: data.ok === true,
                    status: typeof data.status === 'number' ? data.status : 0,
                    ms: typeof data.ms === 'number' ? data.ms : Math.round(performance.now() - t0),
                    msg: data.message || (data.ok === true ? '' : (data.error || '')),
                  }
                }
                return { ok: false, status: r.status, ms: Math.round(performance.now() - t0), msg: 'HTTP ' + r.status }
              } catch (e) {
                return {
                  ok: false,
                  status: 0,
                  ms: Math.round(performance.now() - t0),
                  msg: '网络错误：' + String((e && e.message) || e).slice(0, 120),
                }
              }
            }

            async function cworker() {
              while (!state.cancelled) {
                var idx = cIndex++
                if (idx >= cTotal) return
                var cm = channelModels[idx]
                var res = await probeChannel(cm)
                var crow = normalizeRow({
                  id: cm.id,
                  name: cm.name + (cm.provider ? ' · ' + cm.provider : ''),
                  provider: cm.provider || '',
                  switchProvider: cm.provider || '',
                  switchModel: cm.modelId || (cm.id.indexOf('/') >= 0 ? cm.id.slice(cm.id.indexOf('/') + 1) : cm.id),
                  ok: res.ok,
                  status: res.status,
                  ms: res.ms,
                  msg: res.msg,
                  vision: cm.vision,
                  reasoning: cm.reasoning,
                  canDisableThinking: cm.canDisableThinking,
                  contextWindow: 0,
                  maxOutput: 0,
                })
                cSlots[idx] = crow
                results.push(crow)
                cDone++
                ui.setProgress(cDone, cTotal, cm.name)
                ui.addResult(crow, cDone, cTotal)
              }
            }
            var cworkers = []
            for (var cw = 0; cw < Math.min(CONCURRENCY, cTotal); cw++) cworkers.push(cworker())
            await Promise.all(cworkers)
          }
        }
      } finally {
        // 渠道包状态（our-free-model 2.x 的账号渠道）：只读 provider.status，不碰账号额度。
        // 拿不到 connection 就留空，面板显示「渠道状态不可用」，不影响上面的真实检测。
        state.channelStatus = null
        if (typeof ctx.rpc === 'function') {
          try {
            ui.setPhase('读取渠道状态…')
            var statusResult = await ctx.rpc('provider.status', { providers: CHANNEL_PROVIDERS })
            if (statusResult && statusResult.statuses) state.channelStatus = statusResult.statuses
          } catch (e6) { state.channelStatus = null }
        }
      }

      state.elapsedMs = Math.round(performance.now() - startedAt)
      return results
    }

    // ── 榜单 ───────────────────────────────────────────────────────────────

    function buildBoard(results, kind) {
      var usable = results.filter(function (r) { return r.ok })
      var list = usable.filter(function (r) {
        if (kind === 'vision') return r.vision === true
        if (kind === 'text') return r.vision !== true
        return true
      })
      var key = kind === 'vision' ? 'scoreVision' : kind === 'text' ? 'scoreText' : 'scoreAll'
      list.sort(function (a, b) { return (b[key] - a[key]) || (a.ms - b.ms) })

      var failed = results.filter(function (r) {
        if (r.ok) return false
        if (kind === 'vision') return r.vision === true
        if (kind === 'text') return r.vision !== true
        return true
      }).length

      return { list: list, failed: failed, key: key }
    }

    function boardHtml(title, hint, board) {
      var html = '<div class="ofmc-board">'
      html += '<h5>' + title + ' <span class="ofmc-sub">' + hint + ' · 可用 ' + board.list.length + ' 个</span></h5>'
      if (board.list.length === 0) {
        html += '<div class="ofmc-empty">暂无通过检测的模型</div>'
      } else {
        html += '<div class="ofmc-ranklist">'
        board.list.forEach(function (r, idx) {
          var medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : (idx + 1) + '.'
          var tags = []
          if (r.vision) tags.push('👁')
          if (r.reasoning) tags.push('🧠')
          var extra = ''
          if (r.provider) extra += ' <span class="ofmc-prov">' + esc(r.provider) + '</span>'
          if (r.estimated) extra += ' <span class="ofmc-est" title="上下文/输出元数据缺失，评分按中位档估算">参数未知</span>'
          var info = {
            name: r.name, id: r.id, provider: r.provider || '',
            ok: r.ok, status: r.status, ms: r.ms, msg: r.msg || '',
            vision: !!r.vision, reasoning: !!r.reasoning,
            estimated: !!r.estimated,
            contextWindow: r.contextWindow || 0, maxOutput: r.maxOutput || 0,
            score: r[board.key],
          }
          html += '<div class="ofmc-rankrow ofmc-clickable" data-provider="' + esc(r.switchProvider || '') +
            '" data-model="' + esc(r.switchModel || '') + '" data-info="' + esc(JSON.stringify(info)) + '">' +
            '<span class="ofmc-medal">' + medal + '</span>' +
            '<span class="ofmc-name" title="' + esc(r.id) + '">' + esc(r.name) + ' ' + tags.join('') + extra + '</span>' +
            '<span class="ofmc-score">' + r[board.key] + '</span>' +
            '<span class="ofmc-ms">' + r.ms + 'ms</span>' +
            '</div>'
        })
        html += '</div>'
      }
      if (board.failed > 0) {
        html += '<div class="ofmc-empty">另有 ' + board.failed + ' 个未通过检测</div>'
      }
      html += '</div>'
      return html
    }

    var BOARD_TABS = [
      { kind: 'all', label: '🏆 综合' },
      { kind: 'vision', label: '👁 视觉' },
      { kind: 'text', label: '📝 文字' },
    ]

    /** 悬浮信息卡内容：模型完整信息。 */
    function tipHtml(info) {
      var fmt = function (n) { return n ? (n >= 1000 ? (n / 1000).toFixed(n % 1000 === 0 ? 0 : 1) + 'K' : String(n)) : '—' }
      var rows = []
      rows.push(['名称', esc(info.name || '—')])
      rows.push(['ID', '<span style="word-break:break-all">' + esc(info.id || '—') + '</span>'])
      if (info.provider) rows.push(['渠道/供应商', esc(info.provider)])
      rows.push(['状态', info.ok ? '<span style="color:#4ade80">✅ 可用</span>' : '<span style="color:#f87171">❌ 不可用</span>'])
      rows.push(['HTTP', info.status ? String(info.status) : '—'])
      rows.push(['响应', (info.ms || 0) + 'ms'])
      rows.push(['能力', (info.vision ? '👁 视觉 ' : '') + (info.reasoning ? '🧠 推理' : '') + (!info.vision && !info.reasoning ? '—' : '')])
      rows.push(['上下文', info.estimated ? fmt(info.contextWindow) + ' <span style="color:#94a3b8">(估算)</span>' : fmt(info.contextWindow)])
      rows.push(['最大输出', info.estimated ? fmt(info.maxOutput) + ' <span style="color:#94a3b8">(估算)</span>' : fmt(info.maxOutput)])
      rows.push(['榜单分数', esc(String(info.score || '—'))])
      if (info.msg) rows.push(['失败原因', '<span style="color:#f87171">' + esc(info.msg) + '</span>'])
      var html = '<div class="ofmc-tip-title">模型信息</div><div class="ofmc-tip-rows">'
      rows.forEach(function (kv) {
        html += '<div class="ofmc-tip-row"><span class="k">' + kv[0] + '</span><span class="v">' + kv[1] + '</span></div>'
      })
      html += '</div><div class="ofmc-tip-foot">点击该行切换当前会话模型</div>'
      return html
    }

    /** 只渲染当前榜单（一个版），顶部用按钮切换，避免三榜竖排太长。 */
    function renderBoards(boardsEl, results, st) {
      if (!boardsEl) return
      var okCount = results.filter(function (r) { return r.ok }).length
      if (okCount === 0) {
        boardsEl.innerHTML = '<div class="ofmc-board"><div class="ofmc-empty">没有可排行的模型</div></div>'
        return
      }
      st.boardResults = results
      var tabHtml = '<div class="ofmc-tabs">'
      BOARD_TABS.forEach(function (t) {
        var active = st.boardKind === t.kind
        tabHtml += '<button type="button" class="ofmc-tab' + (active ? ' active' : '') +
          '" data-board="' + t.kind + '">' + t.label + '</button>'
      })
      tabHtml += '</div>'
      var meta = {
        all: ['🏆 综合榜', '全部能力'],
        vision: ['👁 视觉榜', '支持看图'],
        text: ['📝 文字榜', '纯文本'],
      }[st.boardKind] || ['🏆 综合榜', '全部能力']
      boardsEl.innerHTML = tabHtml + boardHtml(meta[0], meta[1], buildBoard(results, st.boardKind))
    }

    // ── 渠道状态（只读 provider.status，不做真实调用）──────────────────────

    function renderChannels(el, statuses) {
      if (!el) return
      if (!statuses) {
        el.innerHTML = '<div class="ofmc-board"><h5>渠道状态 <span class="ofmc-sub">渠道包不可用（无 connection / RPC 失败）</span></h5></div>'
        return
      }
      var html = '<div class="ofmc-board"><h5>渠道状态 <span class="ofmc-sub">来自 channel-pack · 账号启用/总数 · 模型启用/总数</span></h5><div class="ofmc-chanlist">'
      var rows = 0
      CHANNEL_PROVIDERS.forEach(function (p) {
        var s = statuses[p]
        if (!s) return
        rows++
        var ac = s.accounts || {}
        var md = s.models || {}
        var total = md.total || 0
        var enabledModels = total - (md.disabled || 0)
        var closed = s.closed === true
        var stateText = closed ? '已关闭' : (ac.enabled > 0 ? '可用' : '无账号')
        var cls = (closed || !(ac.enabled > 0)) ? 'off' : 'on'
        html += '<div class="ofmc-chanrow">' +
          '<span class="ofmc-channame">' + esc(CHANNEL_LABEL[p] || p) + '</span>' +
          '<span class="ofmc-chanstate ' + cls + '">' + stateText + '</span>' +
          '<span class="ofmc-chanmeta">账号 ' + (ac.enabled || 0) + '/' + (ac.total || 0) + ' · 模型 ' + enabledModels + '/' + total + '</span>' +
          '</div>'
      })
      if (rows === 0) html += '<div class="ofmc-empty">没有渠道包供应商信息</div>'
      html += '</div></div>'
      el.innerHTML = html
    }

    // ── UI ─────────────────────────────────────────────────────────────────

    var CSS = [
      // ── 入口按钮 ──
      '#ofmc-launch{position:fixed;right:14px;bottom:86px;z-index:2147483600;display:flex;align-items:center;gap:6px;',
      'padding:9px 14px;border-radius:999px;border:1px solid rgba(129,140,248,.55);',
      'background:linear-gradient(135deg,#312e81,#1e1b4b);color:#e0e7ff;',
      'font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;',
      'box-shadow:0 8px 28px rgba(49,46,129,.55);',
      'transition:transform .12s ease,background .15s ease,box-shadow .15s ease;',
      '-webkit-tap-highlight-color:transparent;touch-action:manipulation;user-select:none;}',
      '#ofmc-launch:hover{background:linear-gradient(135deg,#4338ca,#312e81);box-shadow:0 10px 34px rgba(67,56,202,.6);}',
      '#ofmc-launch:active{transform:scale(.94);}',
      '#ofmc-launch:focus-visible{outline:2px solid #a5b4fc;outline-offset:2px;}',
      '#ofmc-launch[disabled]{opacity:.6;cursor:default;}',

      // ── 面板 ──
      '#ofmc-panel{position:fixed;right:14px;bottom:132px;z-index:2147483601;width:440px;max-width:calc(100vw - 28px);',
      'height:min(76vh,720px);display:flex;flex-direction:column;overflow:hidden;',
      'border-radius:16px;border:1px solid rgba(99,102,241,.35);',
      'background:linear-gradient(180deg,#111a2e,#0c1424);color:#e2e8f0;',
      'font:12px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;',
      'box-shadow:0 24px 64px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.04);padding:14px 14px 12px;',
      'animation:ofmc-pop .16s ease-out;}',
      '@keyframes ofmc-pop{from{opacity:0;transform:translateY(8px) scale(.98);}to{opacity:1;transform:none;}}',
      // 固定头部（标题+阶段+汇总）与底部按钮，中间内容区独立滚动
      '#ofmc-panel .ofmc-head{flex:none;}',
      '#ofmc-panel .ofmc-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;margin:6px -4px 0;padding:0 4px;}',
      '#ofmc-panel .ofmc-scroll::-webkit-scrollbar{width:8px;}',
      '#ofmc-panel .ofmc-scroll::-webkit-scrollbar-thumb{background:#334155;border-radius:4px;}',
      '#ofmc-panel .ofmc-scroll::-webkit-scrollbar-thumb:hover{background:#475569;}',
      '#ofmc-panel .ofmc-foot{flex:none;}',
      '#ofmc-panel h4{margin:0 0 10px;font-size:13px;color:#fff;display:flex;align-items:center;gap:8px;letter-spacing:.2px;}',
      '#ofmc-panel.ofmc-collapsed{height:auto;}',
      '#ofmc-panel.ofmc-collapsed .ofmc-scroll,#ofmc-panel.ofmc-collapsed .ofmc-sum,',
      '#ofmc-panel.ofmc-collapsed .ofmc-hint,#ofmc-panel.ofmc-collapsed .ofmc-saved{display:none;}',

      // 日志
      '#ofmc-panel .ofmc-log{font-size:11px;color:#94a3b8;',
      'border-top:1px solid rgba(51,65,85,.7);border-bottom:1px solid rgba(51,65,85,.7);margin:8px 0;padding:6px 0;}',
      '#ofmc-panel .ofmc-row{padding:3px 4px;display:flex;justify-content:space-between;gap:8px;border-radius:6px;transition:background .12s ease;}',
      '#ofmc-panel .ofmc-row:hover{background:rgba(51,65,85,.35);}',
      '#ofmc-panel .ofmc-row .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '#ofmc-panel .ofmc-row .t{flex:none;color:#64748b;}',
      '#ofmc-panel .ofmc-err{color:#f87171;font-size:10px;margin-top:1px;}',

      // 按钮
      '#ofmc-panel .ofmc-actions{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;}',
      '#ofmc-panel .ofmc-actions button{flex:1 1 auto;padding:8px 12px;border-radius:10px;border:1px solid #334155;',
      'background:#1e293b;color:#e2e8f0;font:12px system-ui,sans-serif;cursor:pointer;white-space:nowrap;',
      'transition:transform .1s ease,background .15s ease,border-color .15s ease,box-shadow .15s ease;',
      '-webkit-tap-highlight-color:transparent;touch-action:manipulation;user-select:none;}',
      '#ofmc-panel .ofmc-actions button:hover{background:#2a3a52;border-color:#475569;}',
      '#ofmc-panel .ofmc-actions button:active{transform:scale(.96);}',
      '#ofmc-panel .ofmc-actions button:focus-visible{outline:2px solid #a5b4fc;outline-offset:2px;}',
      '#ofmc-panel .ofmc-actions button.primary{background:linear-gradient(135deg,#6366f1,#4f46e5);border-color:#818cf8;color:#fff;',
      'box-shadow:0 4px 16px rgba(79,70,229,.45);}',
      '#ofmc-panel .ofmc-actions button.primary:hover{background:linear-gradient(135deg,#818cf8,#6366f1);}',
      '#ofmc-panel .ofmc-actions button:disabled{opacity:.55;cursor:progress;}',

      // 汇总/提示/阶段
      '#ofmc-panel .ofmc-sum{margin-top:10px;padding-top:10px;border-top:1px solid rgba(51,65,85,.7);font-weight:600;color:#fff;}',
      '#ofmc-panel .ofmc-hint{color:#64748b;font-size:10px;margin-top:10px;line-height:1.6;}',
      '#ofmc-panel .ofmc-phase{color:#a5b4fc;font-size:11.5px;min-height:18px;}',
      '#ofmc-panel .ofmc-saved{color:#fbbf24;font-size:10.5px;margin-top:2px;}',

      // 榜单
      '#ofmc-panel .ofmc-boards{margin-top:8px;}',
      // 榜单切换 tab（一次只显示一个榜，替代三榜竖排）
      '#ofmc-panel .ofmc-tabs{display:flex;gap:6px;margin-bottom:8px;}',
      '#ofmc-panel .ofmc-tab{flex:1;padding:6px 4px;border-radius:8px;border:1px solid #334155;',
      'background:#162033;color:#94a3b8;font:11.5px system-ui,sans-serif;cursor:pointer;white-space:nowrap;',
      'transition:background .15s ease,color .15s ease,border-color .15s ease,transform .1s ease;',
      '-webkit-tap-highlight-color:transparent;touch-action:manipulation;user-select:none;}',
      '#ofmc-panel .ofmc-tab:hover{background:#22304a;color:#e2e8f0;}',
      '#ofmc-panel .ofmc-tab:active{transform:scale(.97);}',
      '#ofmc-panel .ofmc-tab.active{background:linear-gradient(135deg,#4f46e5,#4338ca);border-color:#818cf8;color:#fff;',
      'box-shadow:0 2px 10px rgba(79,70,229,.4);}',
      '#ofmc-panel .ofmc-board{border:1px solid rgba(51,65,85,.8);border-radius:12px;padding:8px 10px;margin-top:0;',
      'background:linear-gradient(180deg,rgba(15,23,42,.95),rgba(9,14,26,.95));}',
      '#ofmc-panel .ofmc-board h5{margin:0 0 6px;font-size:12px;color:#f8fafc;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;}',
      '#ofmc-panel .ofmc-sub{font-size:10px;color:#64748b;font-weight:400;}',
      '#ofmc-panel .ofmc-ranklist{display:flex;flex-direction:column;gap:2px;}',
      '#ofmc-panel .ofmc-rankrow{display:flex;align-items:center;gap:6px;font-size:11px;padding:3px 6px;border-radius:6px;',
      'border-bottom:1px dashed rgba(22,35,58,.8);transition:background .12s ease;}',
      '#ofmc-panel .ofmc-rankrow:last-child{border-bottom:0;}',
      '#ofmc-panel .ofmc-rankrow:hover{background:rgba(51,65,85,.3);}',
      '#ofmc-panel .ofmc-clickable{cursor:pointer;}',
      '#ofmc-panel .ofmc-clickable:active{background:rgba(99,102,241,.28);transform:scale(.995);}',
      '#ofmc-panel .ofmc-medal{flex:none;width:22px;color:#fbbf24;}',
      '#ofmc-panel .ofmc-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e2e8f0;}',
      '#ofmc-panel .ofmc-prov{display:inline-block;margin-left:4px;padding:0 5px;border-radius:999px;',
      'background:rgba(99,102,241,.16);border:1px solid rgba(99,102,241,.35);color:#a5b4fc;font-size:9.5px;line-height:1.6;vertical-align:1px;}',
      '#ofmc-panel .ofmc-est{display:inline-block;margin-left:4px;padding:0 5px;border-radius:999px;',
      'background:rgba(148,163,184,.12);border:1px solid rgba(148,163,184,.3);color:#94a3b8;font-size:9px;line-height:1.6;vertical-align:1px;}',
      '#ofmc-panel .ofmc-score{flex:none;color:#a5b4fc;font-variant-numeric:tabular-nums;}',
      '#ofmc-panel .ofmc-ms{flex:none;color:#64748b;width:52px;text-align:right;font-variant-numeric:tabular-nums;}',
      '#ofmc-panel .ofmc-empty{color:#64748b;font-size:10.5px;padding:3px 0;}',

      // 渠道状态
      '#ofmc-panel .ofmc-chanlist{display:flex;flex-direction:column;gap:2px;}',
      '#ofmc-panel .ofmc-chanrow{display:flex;align-items:center;gap:6px;font-size:11px;padding:2px 6px;border-radius:6px;transition:background .12s ease;}',
      '#ofmc-panel .ofmc-chanrow:hover{background:rgba(51,65,85,.3);}',
      '#ofmc-panel .ofmc-channame{flex:none;width:82px;color:#e2e8f0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '#ofmc-panel .ofmc-chanstate{flex:none;width:46px;}',
      '#ofmc-panel .ofmc-chanstate.on{color:#4ade80;}',
      '#ofmc-panel .ofmc-chanstate.off{color:#f87171;}',
      '#ofmc-panel .ofmc-chanmeta{flex:1;color:#64748b;text-align:right;font-variant-numeric:tabular-nums;}',

      // 悬浮信息卡（在 body 上，显示在面板左侧）
      '.ofmc-tip{position:fixed;z-index:2147483602;width:270px;max-width:calc(100vw - 24px);',
      'border-radius:12px;border:1px solid rgba(99,102,241,.4);background:linear-gradient(180deg,#111a2e,#0a1220);',
      'color:#e2e8f0;font:11px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;',
      'box-shadow:0 16px 48px rgba(0,0,0,.7);padding:10px 12px;pointer-events:none;}',
      '.ofmc-tip-title{font-size:12px;color:#fff;font-weight:600;margin-bottom:6px;padding-bottom:6px;',
      'border-bottom:1px solid rgba(99,102,241,.3);}',
      '.ofmc-tip-rows{display:flex;flex-direction:column;gap:3px;}',
      '.ofmc-tip-row{display:flex;gap:8px;align-items:flex-start;}',
      '.ofmc-tip-row .k{flex:none;width:68px;color:#94a3b8;}',
      '.ofmc-tip-row .v{flex:1;color:#e2e8f0;word-break:break-word;}',
      '.ofmc-tip-foot{margin-top:7px;padding-top:6px;border-top:1px solid rgba(51,65,85,.7);',
      'color:#a5b4fc;font-size:10px;}',
    ].join('')

    function mount(rpc, clientCtx) {
      if (document.getElementById(BTN_ID)) return function () {}

      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)

      var btn = document.createElement('button')
      btn.id = BTN_ID
      btn.type = 'button'
      btn.textContent = '免费模型检测'
      document.body.appendChild(btn)

      var state = {
        cancelled: false,
        running: false,
        panel: null,
        results: [],
        boardKind: 'all',   // 当前榜单：all / vision / text
      }

      var ui = {
        expand: function () {
          var p = ui.ensurePanel()
          p.classList.remove('ofmc-collapsed')
        },
        collapse: function () {
          var p = ui.ensurePanel()
          p.classList.add('ofmc-collapsed')
        },
        toggleSaved: function () {
          var p = ui.ensurePanel()
          if (p.classList.contains('ofmc-collapsed')) {
            var saved = loadLast()
            if (!saved) {
              var phase = p.querySelector('.ofmc-phase')
              if (phase) phase.textContent = '还没有保存过榜单，先点「开始检测」跑一次吧'
              return
            }
            ui.showSaved(saved)
          } else {
            ui.collapse()
          }
        },
        showSaved: function (saved) {
          var p = ui.ensurePanel()
          p.classList.remove('ofmc-collapsed')
          var boards = p.querySelector('[data-boards]')
          var sum = p.querySelector('[data-sum]')
          var phase = p.querySelector('.ofmc-phase')
          renderBoards(boards, saved.results, state)
          var okCount = saved.results.filter(function (r) { return r.ok }).length
          if (sum) {
            sum.style.display = 'block'
            sum.textContent = '上次检测：' + okCount + '/' + saved.results.length + ' 个可用'
          }
          if (phase) {
            phase.textContent = '📌 显示的是上次榜单（' + timeLabel(saved.at) + '），点「重新检测」才会更新'
          }
        },
        ensurePanel: function () {
          if (state.panel) return state.panel
          var panel = document.createElement('div')
          panel.id = PANEL_ID
          panel.className = 'ofmc-collapsed'
          panel.innerHTML =
            '<div class="ofmc-head">' +
            '  <h4>免费模型可用性检测</h4>' +
            '  <div class="ofmc-phase">准备就绪 · 点「开始检测」真实调用每个模型</div>' +
            '  <div class="ofmc-saved" data-savednote style="display:none"></div>' +
            '  <div class="ofmc-sum" data-sum style="display:none"></div>' +
            '</div>' +
            '<div class="ofmc-scroll">' +
            '  <div class="ofmc-boards" data-boards></div>' +
            '  <div class="ofmc-channels" data-channels></div>' +
            '  <div class="ofmc-log" data-log></div>' +
            '</div>' +
            '<div class="ofmc-foot">' +
            '  <div class="ofmc-actions">' +
            '    <button type="button" class="primary" data-start>开始检测</button>' +
            '    <button type="button" data-last>📋 上次榜单</button>' +
            '    <button type="button" data-close>关闭</button>' +
            '  </div>' +
            '  <div class="ofmc-hint">点榜单里的模型行可切换当前会话模型 · 榜单可上下滚动</div>' +
            '</div>'
          document.body.appendChild(panel)
          state.panel = panel

          // 悬浮信息卡：放 body 上，显示在面板左侧，不遮挡面板内容。
          var tip = document.createElement('div')
          tip.className = 'ofmc-tip'
          tip.style.display = 'none'
          document.body.appendChild(tip)
          state.tip = tip

          panel.querySelector('[data-close]').addEventListener('click', function () {
            state.cancelled = true
            if (state.tip) state.tip.remove()
            panel.remove()
            state.panel = null
          })
          panel.querySelector('[data-start]').addEventListener('click', function () {
            if (state.running) return
            start()
          })
          panel.querySelector('[data-last]').addEventListener('click', function () {
            ui.toggleSaved()
          })

          // 打开时默认收着（不自动展开上次榜单）。有缓存就提示一句；点「📋 上次榜单」再展开。
          var saved = loadLast()
          var phase = panel.querySelector('.ofmc-phase')
          if (phase) {
            phase.textContent = saved
              ? '📌 有上次记录（' + timeLabel(saved.at) + '）· 点「📋 上次榜单」展开'
              : '点「开始检测」真实调用每个模型'
          }

          // [data-boards] 事件委托：切换榜单 tab / 点击模型行切模型（innerHTML 重绘不影响）。
          panel.querySelector('[data-boards]').addEventListener('click', function (ev) {
            var target = ev.target
            // 榜单切换按钮
            var tabEl = target && target.closest ? target.closest('.ofmc-tab') : null
            if (tabEl) {
              var kind = tabEl.getAttribute('data-board') || 'all'
              if (kind === state.boardKind) return
              state.boardKind = kind
              if (state.boardResults) renderBoards(panel.querySelector('[data-boards]'), state.boardResults, state)
              return
            }
            // 模型行 → 切换 DSH 当前会话的模型
            var rowEl = target && target.closest ? target.closest('.ofmc-clickable') : null
            if (!rowEl) return
            var provider = rowEl.getAttribute('data-provider') || ''
            var model = rowEl.getAttribute('data-model') || ''
            if (provider && model) switchToModel(provider, model)
          })

          // 悬浮模型行 → 在面板左侧显示完整信息（不遮挡面板）。
          var boardsEl = panel.querySelector('[data-boards]')
          boardsEl.addEventListener('mouseover', function (ev) {
            var rowEl = ev.target && ev.target.closest ? ev.target.closest('.ofmc-clickable') : null
            if (!rowEl || !state.tip) return
            var raw = rowEl.getAttribute('data-info') || ''
            var info = null
            try { info = JSON.parse(raw) } catch (e) { info = null }
            if (!info) return
            state.tip.innerHTML = tipHtml(info)
            state.tip.style.display = 'block'
            // 定位到面板左侧，垂直对齐当前行；空间不够时显示在面板下方
            var pr = panel.getBoundingClientRect()
            var rr = rowEl.getBoundingClientRect()
            var tw = state.tip.offsetWidth || 260
            var th = state.tip.offsetHeight || 160
            var left = pr.left - tw - 12
            if (left < 8) left = pr.left + pr.width + 12   // 左边放不下就放右侧
            var top = rr.top + rr.height / 2 - th / 2
            if (top < 8) top = 8
            if (top + th > window.innerHeight - 8) top = window.innerHeight - th - 8
            state.tip.style.left = left + 'px'
            state.tip.style.top = top + 'px'
          })
          boardsEl.addEventListener('mouseout', function (ev) {
            if (!state.tip) return
            var to = ev.relatedTarget
            if (to && boardsEl.contains(to)) return
            state.tip.style.display = 'none'
          })
          return panel
        },
        setPhase: function (text) {
          var p = ui.ensurePanel()
          var el = p.querySelector('.ofmc-phase')
          if (el) el.textContent = text
        },
        setProgress: function (i, total, name) {
          var p = ui.ensurePanel()
          var el = p.querySelector('.ofmc-phase')
          if (el) el.textContent = '检测中 ' + i + '/' + total + ' · ' + name
        },
        addResult: function (row, i, total) {
          var p = ui.ensurePanel()
          var log = p.querySelector('[data-log]')
          if (!log) return
          var div = document.createElement('div')
          div.className = 'ofmc-row'
          div.innerHTML =
            '<span class="n">' + (row.ok ? '✅' : '❌') + ' ' + esc(row.name) + '</span>' +
            '<span class="t">' + (row.ok ? row.ms + 'ms' : '不可用') + '</span>' +
            (row.msg ? '<div class="ofmc-err">' + esc(row.msg) + '</div>' : '')
          log.appendChild(div)
          log.scrollTop = log.scrollHeight

          var sum = p.querySelector('[data-sum]')
          if (sum) {
            var okCount = state.results.filter(function (r) { return r.ok }).length
            sum.style.display = 'block'
            sum.textContent = '已完成 ' + i + '/' + total + ' · 当前可用 ' + okCount + ' 个'
          }
        },
        finish: function (results) {
          var p = ui.ensurePanel()
          var okCount = results.filter(function (r) { return r.ok }).length
          var sum = p.querySelector('[data-sum]')
          if (sum) {
            sum.style.display = 'block'
            sum.textContent = '检测完成：' + okCount + '/' + results.length + ' 个可用' +
              (state.elapsedMs ? ' · 用时 ' + Math.round(state.elapsedMs / 1000) + 's' : '')
          }
          var phase = p.querySelector('.ofmc-phase')
          if (phase) {
            phase.textContent = okCount > 0
              ? '✅ 已按强度排好三个榜单（已保存）'
              : '❌ 当前没有可用的免费模型（可能配额用尽或出口受限）'
          }

          renderBoards(p.querySelector('[data-boards]'), results, state)
          renderChannels(p.querySelector('[data-channels]'), state.channelStatus)

          var note = p.querySelector('[data-savednote]')
          if (note) {
            note.style.display = 'block'
            note.textContent = '已保存：' + timeLabel(Date.now())
          }

          var start = p.querySelector('[data-start]')
          if (start) {
            start.disabled = false
            start.textContent = '重新检测'
          }
        },
        fail: function (err) {
          var p = ui.ensurePanel()
          var phase = p.querySelector('.ofmc-phase')
          if (phase) phase.textContent = '检测失败：' + (err && err.message ? err.message : err)
          var start = p.querySelector('[data-start]')
          if (start) {
            start.disabled = false
            start.textContent = '重试'
          }
        },
      }

      // ── 点击榜单行 → 切换 DSH 模型 ───────────────────────────────────────
      function getRemote() {
        var env = clientCtx
        var remote = env && env.remote
        if (!remote && env && env.ctx) {
          try { remote = env.ctx.remote } catch (e) { remote = undefined }
          if (!remote && typeof env.ctx.get === 'function') {
            try { remote = env.ctx.get('remote') } catch (e2) { remote = undefined }
          }
        }
        return remote || null
      }

      function currentSessionIdFromStorage() {
        // 尝试多个可能的 key / 结构
        var keys = ['dsh.sessions.current', 'dsh.sessions.selection', 'dsh.session.current']
        for (var i = 0; i < keys.length; i++) {
          try {
            var raw = localStorage.getItem(keys[i])
            if (!raw) continue
            var p = JSON.parse(raw)
            if (typeof p === 'string' && p) return p
            if (p && typeof p === 'object') {
              if (p.sessionId) return String(p.sessionId)
              if (p.id) return String(p.id)
              if (p.selected && p.selected.sessionId) return String(p.selected.sessionId)
            }
          } catch (e) { /* next key */ }
        }
        return ''
      }

      function switchToModel(provider, model) {
        var remote = getRemote()
        if (!remote || !remote.session || typeof remote.session.selectModel !== 'function') {
          ui.setPhase('切换失败：拿不到 DSH remote 服务（remote=' + (remote ? 'yes' : 'no') + '）')
          return
        }
        ui.setPhase('切换模型 → ' + provider + ' / ' + model + ' …')
        // 先取会话 id：storage → remote.session.list 最近一条
        var cached = currentSessionIdFromStorage()
        var resolveSession = cached
          ? Promise.resolve(cached)
          : Promise.resolve(remote.session.list({}))
              .then(function (r) {
                if (r && r.ok && r.value && Array.isArray(r.value.items) && r.value.items.length > 0) {
                  return String(r.value.items[0].sessionId || '')
                }
                return ''
              })
              .catch(function () { return '' })
        resolveSession.then(function (sessionId) {
          if (!sessionId) {
            ui.setPhase('切换失败：读不到当前会话（storage 与 session.list 都为空）')
            return
          }
          return Promise.resolve(remote.session.selectModel({ sessionId: sessionId, provider: provider, model: model }))
            .then(function (result) {
              // selectModel 成功返回 { selected: {...} }，失败抛 RemoteError；也可能包成 {ok,value}/{ok,error}
              if (result && (result.selected || result.ok === true || result.value)) {
                ui.setPhase('✅ 已切换到 ' + provider + ' / ' + model)
              } else {
                var err = result && (result.error || result.message)
                ui.setPhase('切换失败：' + (err ? String(err.code || err.message || err) : ('无明确结果 ' + JSON.stringify(result).slice(0, 80))))
              }
            })
        }).catch(function (err2) {
          ui.setPhase('切换失败：' + String((err2 && (err2.message || err2.code)) || err2))
        })
      }

      async function start() {
        var p = ui.ensurePanel()
        p.classList.remove('ofmc-collapsed')
        var startBtn = p.querySelector('[data-start]')
        var log = p.querySelector('[data-log]')
        var sum = p.querySelector('[data-sum]')
        var boards = p.querySelector('[data-boards]')
        var channels = p.querySelector('[data-channels]')
        var note = p.querySelector('[data-savednote]')

        state.running = true
        state.cancelled = false
        state.results = []
        state.channelStatus = null
        if (log) log.innerHTML = ''
        if (sum) { sum.style.display = 'none'; sum.textContent = '' }
        if (boards) boards.innerHTML = ''
        if (channels) channels.innerHTML = ''
        if (note) note.style.display = 'none'
        if (startBtn) { startBtn.disabled = true; startBtn.textContent = '检测中…' }

        try {
          var results = await detect({ state: state, ui: ui, rpc: rpc })
          state.results = results
          if (state.cancelled) return
          saveLast(results)
          ui.finish(results)
        } catch (err) {
          if (!state.cancelled) ui.fail(err)
        } finally {
          state.running = false
        }
      }

      btn.addEventListener('click', function () {
        ui.ensurePanel()
      })

      return function () {
        state.cancelled = true
        var panel = document.getElementById(PANEL_ID)
        if (panel) panel.remove()
        if (state.tip) state.tip.remove()
        var tipEl = document.querySelector('.ofmc-tip')
        if (tipEl) tipEl.remove()
        var b = document.getElementById(BTN_ID)
        if (b) b.remove()
        var s = document.getElementById(STYLE_ID)
        if (s) s.remove()
      }
    }

    // ── 插件注册 ────────────────────────────────────────────────────────────

    function apply(ctx) {
      if (window.__ofmcMounted === true) return
      window.__ofmcMounted = true

      var env = { ctx: ctx, remote: null }
      try {
        ctx.inject(['remote', 'remote.session'], function (scoped) {
          try { env.remote = scoped.remote } catch (e) { /* keep null */ }
        })
      } catch (e2) { /* older host without inject: lazy lookup in getRemote() */ }

      var cleanup = mount(connectionRpc(ctx), env)

      ctx.effect(function () {
        return function () {
          cleanup()
          window.__ofmcMounted = false
        }
      }, 'dsh-free-model-check: floating ui')
    }

    module.exports = {
      name: 'free-model-check',
      inject: [],
      apply: apply,
    }
    return module.exports
  },
})
