# 图语家通信 AI 安全护栏、去重推荐与可配置预算策略（D1–D6）

- 记录日期：2027-01-02（Asia/Shanghai）
- 记录工具 / 模型：Antigravity（Gemini Neon）
- 生效代码范围：`cboard-api`（`api/controllers/gpt.js`、`api/helpers/communicationAi.js`、`api/helpers/highRiskSpanGuard.js`、`api/helpers/tileRecommendation.js`、`api/helpers/communicationAiProvider.js`、`api/helpers/communicationAiBudgetPolicy.js`、`api/helpers/communicationAiTokenQuota.js`、`api/helpers/communicationEnhancementRateLimit.js`、`api/helpers/careAiMetering.js`、`api/helpers/resegmentationContract.js`、`api/swagger/swagger.yaml`）

本文档统一对齐当前 `cboard-api` 实现与 D1–D6 拍板规则，确保代码、Swagger 契约与后端文档 100% 一致。

## D1：504 软超时保守不退（对齐 A02）

- **规则**：全部 9 条 AI 路由——文本路由（`sentences`、`recommend-tiles`、`resegment`、`dialect-normalization`、`editPhrase`）、补图路由（`generateCommunicationPictogram` 及其视觉复核）、OCR（`ocr`）、元数据建议（`pictogram-metadata`）与 Omni 音频（`omni-audio`）——在已发起上游请求（`providerStarted = true`）后遇到 **504 软超时**（或 499 中断、500/502 未知计费状态）时，**默认保留全站日额预扣不退还**（`releaseReservation(reservation, { refundDaily: false })`；`dailyBudgetGuard` 同理不退还日额计数/点数/费用，仅在 `finally` 中释放并发槽位）。
- **允许退还的唯一条件**：
  1. 明确尚未发起上游请求（`!providerStarted`，如参数校验 400、本地拦截 422、并发/白名单拦截）；
  2. 上游明确返回未计费的 4xx（不含 499）或 503。
- **依据**：超时仅代表本端等待截止，不能证明上游未完成计费；与 A02「不确定计费一律保守保留日额预扣」保持严格一致。

## D2：句子润色停顿逗号 + 相邻重叠词前缀去结巴

- **停顿逗号与原序保留**：允许在自然分句停顿处补充逗号（如「唔好开空调，我没带外套。」、「我吃降压药1片，不加量。」），禁止在否定词后形成悬空断句（如「不要，吃药」），并完整保留原始图卡序列（不篡改输入 `pictogramLabels`）。
- **相邻重叠词前缀去重**：`dedupeOverlappingLabelPrefixes(labels)` 与 `buildFallbackSentenceFromLabels(labels)` 处理「前面已拼出词串恰好是紧邻下一张图卡前缀」的结巴场景（例如 `["我", "想", "我想上厕所"]` → `["我想上厕所"]` → 「我想上厕所」而非「我想 我想上厕所」）。
  - 保护边界：禁止合并纯否定前缀（如 `["不", "不痛"]`、`["不是", "不是不痛"]`、`["不要", "不要喝水"]`，阻断双重/三重否定坍缩），不合并会消除否定极性的前缀（如 `["不", "不好意思"]`）、不合并会改变数量/剂量的前缀（如 `["1", "10毫克"]`）、不误删单卡强调重复（如 `["喝水", "喝水"]`、`["不要", "不要", "喝水"]`）或双重否定（如 `["不要", "不", "喝水"]`）。
- **高风险词跨度护栏放行**：`highRiskSpanGuard.js` 在 `strict` 模式下识别无改义的重叠词前缀合并（支持传入 `sourceLabels`，也支持直接对 `"我想我想上厕所"` / `"我想 我想上厕所"` 与 `"我想上厕所。"` 校验），放行此类无改义合并；任何否定反转、换药、改量、虚构时间或主体反转仍严格拦截并回退。

## D3：0 费纯本地澄清直接豁免

- 当 `POST /gpt/communication/sentences` 满足单句无上下文 0-LLM 本地澄清条件（`isLocalOfflineClarificationRequest(req.body) === true`，即 `candidateMode === 'clarification'`、存在确定性澄清候选且 `context.recentSentences` 为空）时：
  - **直接放行**：在控制器入口直接返回 `buildLocalOfflineClarificationResponse`（200，`modelTier: 'local'`，`provider: 'cboard-api-local-clarification'`，`isOfflineFallback: true`），不要求配置云端 LLM；
  - **豁免 `AI_ALLOWLIST` 403**；
  - **不扣预算**：不扣 `dailyBudgetGuard`、不预留 `communicationAiTokenQuota`（reservation = 0）、不进入 `careAiMetering` 周额度；
  - **不扣频控**：`communicationEnhancementRateLimit` 计费点数为 0。
- 带非空上下文的在线澄清仍走完整鉴权、白名单、频控与预算链路。

## D4：接收端与方言输入统一 80 码点上限（对齐 I02）

- 接收端重分词（`POST /gpt/communication/resegment`，`MAX_RESEGMENT_SOURCE_LENGTH = 80`）与方言归一化（`POST /gpt/communication/dialect-normalization`，`MAX_DIALECT_TEXT_LENGTH = 80`）以及对应 Swagger Schema 统一收紧为 **80 个 Unicode 码点**（按 `Array.from(text).length` 计，emoji 等代理对按 1 码点计）。
- 超出 80 码点时在调用上游和计费之前直接返回 **400** 与明确中文提示：`输入内容超过 80 字上限，请分两句说`（错误码 `AI_RESEGMENT_INVALID_SOURCE` / `AI_DIALECT_INVALID_SOURCE`），**绝不静默截断**，避免截断句尾否定词或剂量信息。

## D5：图卡推荐强制剔除已选图卡（`selectedTileIds`）

- `api/helpers/tileRecommendation.js` 与 `communicationAi.js#recommendTiles` 实行**双重强制去重**：
  1. **调用前**：`normalizeCandidateTiles(candidates, { excludeTileIds: selectedTileIds })` 在构建提示词候选集前即剔除所有已选图卡 ID；若剔除后候选集为空，直接本地降级返回 `tileIds: []`（`degradedReason: 'empty_output'`），不发起上游请求；
  2. **响应后**：`filterWhitelistedTileIds(rawIds, allowedIds, limit, { excludeTileIds: selectedTileIds })` 再次拦截模型幻觉或回显的已选 ID，并计入 `rejectedCount`。
- 提示词明确要求按语义相关度与语法接续降序排序，禁止机械按候选数组顺序挑选，禁止重复推荐 `selectedTileIds`。

## D6：可配置全局/单用户预算与持久化 + 腾讯混元 `json_object` 兼容

### 1. 可配置预算策略与轻量持久化（`communicationAiBudgetPolicy.js`）

- **`low-5cny-day` 定位**：明确标注为**可选 Beta 自测预设**（`BETA_SELF_TEST_PRESET_TIER = 'low-5cny-day'`），用于自测期间将日估算费用硬顶控制在 ¥5/天，**并非所有生产用户的固定配额**。未设置 `AI_BUDGET_TIER` 时，所有全局/单用户日限额与点数上限均可自由配置。
- **可配置维度**：
  - 全局日限额：`AI_DAILY_COST_CAP_CNY`、`AI_DAILY_TEXT_MAX_COUNT`、`AI_DAILY_IMAGE_MAX_COUNT`、`AI_DAILY_POINTS_CAP`、`AI_MAX_CONCURRENCY`；
  - 单用户日限额：`AI_USER_DAILY_COST_CAP_CNY`、`AI_USER_DAILY_TEXT_MAX_COUNT`、`AI_USER_DAILY_IMAGE_MAX_COUNT`、`AI_USER_DAILY_POINTS_CAP`；
  - 点数权重：`AI_POINTS_PER_TEXT`（默认 `1`）、`AI_POINTS_PER_IMAGE`（默认 `4`）。
- **统一覆盖范围**：全部 9 条 AI 路由（`sentences`、`recommend-tiles`、`resegment`、`dialect-normalization`、`editPhrase` 按 `kind: 'text'`；`generateCommunicationPictogram`、`ocr`、`pictogram-metadata`、`omni-audio` 按 `kind: 'image'`）均通过 `shouldEnforceDailyBudgetGuard` 统一接入 `dailyBudgetGuard`（含 `AI_ALLOWLIST`、全局/单用户日费用/日次数/日点数上限与最大并发），仅 D3 纯本地单句澄清豁免。
- **轻量持久化与隐私/测试隔离**：
  - 通过 `AI_BUDGET_PERSIST_PATH` 启用原子落盘文件存储（`createFileBudgetStore`，临时文件 `0600` + `renameSync`），或通过 `store` 钩子接入 Mongo（`createMongoBudgetStore`）等自定义存储；
  - 重启后自动加载同一 UTC 自然日的当日已用全局与单用户额度（跨日自动归零，并发计数重启归 0）；
  - 持久化快照仅保存 `SHA-256(userId)`，严禁写入明文用户 ID、密钥或对话正文；`/gpt/communication/health` 仅返回非敏感聚合摘要，不暴露路径或白名单 ID；
  - `NODE_ENV=test` 默认严格内存隔离，不读写磁盘（测试显式传入 `persistPath` 或 `store` 时可独立验证重启恢复）。

### 2. 腾讯混元通道 `json_object` 兼容模式

- 当 `AI_PROVIDER=hunyuan`（或 `tencent-hunyuan`）时：
  - `recommend-tiles`、`resegment` 与 `dialect-normalization` 统一使用 `response_format: { type: 'json_object' }` 兼容模式，避免腾讯混元 OpenAI 兼容接口对 `json_schema`（`strict: true`）的兼容性风险；
  - 即使服务端 `AI_RESEGMENT_REQUEST_OPTIONS` / `AI_RECOMMEND_REQUEST_OPTIONS` 配置了 `json_schema`，在混元通道下也会自动降级为 `{ type: 'json_object' }`；
  - 业务层仍执行严格白名单（`tileRecommendation.js`）、逐字源文还原（`resegmentationContract.js`）与 `highRiskSpanGuard` 校验；
  - DashScope / Volcengine / OpenAI-compatible / Azure OpenAI 通道保持原有 `json_schema` 行为不变。
