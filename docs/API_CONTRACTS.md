# API 契约总览

本文档记录 ACG Pulse 当前对外和前端消费的接口契约。它不是 OpenAPI 生成物；字段级 DTO 的事实来源优先看 `shared/`，运行时校验优先看后端 `validation.ts` 和对应 route。

## 事实来源

| 契约 | 事实来源 |
| --- | --- |
| 公共情报、故事、报表、管理队列 DTO | `shared/api.ts` |
| 社区话题 DTO | `shared/community.ts`，服务端镜像为 `server/src/gamepulse/community/types.ts` |
| 运维面板 DTO | `shared/operations.ts`，服务端所有者为 `server/src/gamepulse/observability/types.ts` |
| 公开 stories/items 查询校验 | `server/src/gamepulse/validation.ts` |
| 前端 query 序列化 | `client/src/services/api.ts` 的 `withParams()` |
| 路由实现 | `server/src/gamepulse/routes/` |

变更接口时必须同步检查：后端 route、运行时校验、`shared/` DTO、前端调用、测试和本文档。

## 通用约定

- 响应时间字段均为 ISO 字符串，空值使用 `null`。
- 分页响应使用 `{ data, pagination }`，其中 `pagination` 包含 `page`、`limit`、`total`、`totalPages`。
- 管理接口需要 `Authorization: Bearer <token>`；前端在 API 客户端层统一处理 `401`。
- 只有 `game`、`category`、`importance`、`sourceUid` 支持多值 query 语义。`q` 必须按普通字符串原样传递。
- 公共 stories facet 使用 Story 数语义；数据洞察、来源统计和运维容量继续使用 FeedItem 数语义。

## 公共接口

### `GET /api/public/stories`

用途：主页面故事列表。

常用 query：

| 参数 | 语义 |
| --- | --- |
| `page` / `limit` | 分页 |
| `game` | 游戏筛选，支持多值 |
| `category` | 分类筛选，支持多值 |
| `importance` | 重要性筛选，支持多值 |
| `visibility` | 可见性筛选 |
| `followGroup` | `follow` 表示关注源，`game` 表示游戏源 |
| `sourceUid` | 关注 UP 主 UID，支持多值 |
| `q` | 普通字符串。支持在标题、正文、作者和来源名中搜索中文片段，适用已有公开可见范围与查询筛选。包含 `%`、`_` 的输入按字面匹配。 |
| `includeFacets` | 是否返回 facet 计数 |

响应 DTO：`StoriesResponse`。

约束：

- `facets` 表示当前筛选条件下的 Story 数。
- 所有分页页码使用同一个候选窗口，避免 total 和页边界漂移。
- `includeFacets=false` 仍返回空 facets 结构，以保持前端兼容。

### `GET /api/public/stories/:id`

返回 `{ data: EventDetail }`。事件 ID 持久化，查询筛选不改变事件 ID；返回首报时间（可为空）、首次发现时间、最近实质进展、相关来源和原文。可靠的旧 `story_…` ID 解析为规范 `evt_…` ID；无法安全映射、已隐藏或无公开来源时返回 404。列表返回可用的 `legacyIds` 供本机收藏迁移。

管理端可对有误的关联调用 `POST /api/admin/items/:id/split-event`，重复请求不再生成新事件。已出刊的历史内容不自动改写，必要时用下述更正或撤回接口修正。

### `GET /api/public/stories/:id/thumbnail`

按当前公开事件详情取封面。接口仅接收事件 ID，对已识别的米游社上传图片和 B 站视频封面返回固定宽度 320px 的静态 WebP。成功响应带 ETag 和 `Cache-Control: private, no-cache`。每次请求重新确认事件可见性和当前封面，再根据 ETag 决定是否返回 304。事件下架、无公开条目、无封面或图片地址不受支持时返回 404。上游不可用、离线时缺少缓存或队列已满时返回 503。失败响应使用 `Cache-Control: no-store`。

### `GET /api/public/items`

用途：公开 FeedItem 列表，主要用于兼容和管理侧查询。

响应 DTO：`Paginated<FeedItem>`。

约束：

- FeedItem 在采集成功后即可入流，`analysis` 可以为 `null`。
- AI 重试只补齐或修正 `analysis`，不应重复创建 FeedItem。

### `GET /api/public/stats`

用途：数据洞察基础统计。

响应 DTO：`PublicStats`。

约束：

- 统计语义是 FeedItem 条数，不是 Story 数。
- `analyzedCount` 统计同一公开范围内已完成分析的原文数，包括规则兜底，排除待处理和失败记录。采集重复拦截和本页的事件合并比例分别计量。
- `REPORT_TIMEZONE` 仍用于部分旧统计和周报；新日报固定使用 `Asia/Shanghai`。

### `GET /api/public/sources`

用途：公开源列表与前端筛选。

响应 DTO：`Source[]`。

### `GET /api/public/hot-search`

用途：外部热搜面板。

响应：`{ data: HotSearchItem[], total: number, lastUpdated: string }`。

### `GET /api/public/reports/featured`

每条实时精选的 `readProgressIds` 列出该事件详情中公开实质进展的条目 ID，与 `progress[].id` 一致。仅有首报时返回空数组。读者打开详情后，浏览器在本机记住已看到的进展。新增实质进展会使事件恢复未读，普通转载不会改变已读状态。

上海时间今天的精选（最多 8 条），随入库及已有分析更新，未出刊；响应含 `date`、`status`、`health`、`stories` 及汇总。每条 `editorial` 记录新事件或新进展、原文时间、首次发现、入选时间（实时精选为 `null`）、摘要状态及迟到标记。重要性不是社区热度；已完成且有效的低重要性分析不会被标题关键词提升。缺少有效分析时，仅直接来自官方公告源的明确运营变动（例如停服、登录故障、紧急维护）允许按标题保留，展示原文和处理状态，不生成摘要或影响说明。转载评论、社区帖子、热搜及标题传闻不会走此兜底。

精选健康含 `configuredSources`、`uncheckedSources`、`staleSources`、`lastCheckedAt`、`lastSuccessAt`，与失败、降级分别表达。启用的信源最近检查或已知最近成功距当前超过 60 分钟即视为滞后（采集每 30 分钟一轮，允许一次错过）；刚重试失败不能让旧数据变新，同一来源可同时失败或降级且滞后。未有成功记录时不捏造时间，健康检查本身可作为成功证据。午夜不重置新鲜度。作品筛选只统计匹配作品和通用信源。已出刊覆盖保留当期快照，不用今天的状态重算；旧刊期可能无新增字段。

### `GET /api/public/reports/daily?date=YYYY-MM-DD`

精选与日报网页、日报 Markdown 共用摘要提示及“为何重要”的判断。有可用摘要时才展示附加理由，过滤空泛建议、标题或摘要的重复表述。具体补偿时限等新增信息仍展示。JSON 保留原始编辑字段，展示时使用当前公开的更正和撤回结果。

默认读取上海时间昨天。状态：`pending` 没有刊期、`failed` 暂时未能出刊、`empty` 已确认无入选内容、`published` 已出刊。读取不触发出刊。支持 `game`、`category`、逗号分隔的 `importance`。

档案目录 `GET /api/public/reports/editions?before=YYYY-MM-DD` 按日期倒序，每页最多 30 期。`nextBefore` 可用于读取更早一页。每期带有 `date`、`status`、`publishedAt`、`visibleCount` 和 `headline`。计数只含当前可见的快照事件，头条取原刊顺序中的首条可见事件并应用公开更正。全部撤回的已出刊日报仍为 `published`，计数为 0，头条为 `null`。`empty`、`failed` 保留各自状态，未形成刊期的日期由日报详情返回 `pending`。

### `GET /api/public/reports/export?type=daily&date=YYYY-MM-DD`

下载 Markdown，和日报 JSON 使用相同日期、筛选和可见性。JSON 直接读取日报接口。已有 `/reports/weekly` 和 `type=weekly` 维持旧版实时汇总，不纳入本轮快照。

### 日报维护（管理员）

- `POST /api/admin/reports/editions/:date/publish`：补刊，只接受已经结束的上海日期；已封存的刊期原样返回。
- `PATCH /api/admin/reports/editions/:date/entries/:eventId`：`{"action":"withdraw"}` 撤回，或 `{"action":"correct","title":"…","summary":null}` 附带更正。保存原始出刊记录，公开页面与导出采用同一更正。隐藏条目、静音/隐藏分析或删除来源会撤回相关快照；普通容量清理不撤回。

## 社区接口

### `GET /api/community/topics`

用途：社区热点风向列表。

query：

| 参数 | 语义 |
| --- | --- |
| `sentiment` | `positive`、`negative`、`neutral`；`unknown` 不作为筛选入口 |
| `category` | 社区话题分类 |
| `source` | `bilibili`、`nga`、`xiaoheihe` |
| `sort` | `heat` 或 `latest` |
| `page` / `limit` | 分页 |

响应：`CommunityTopic[]` 加分页、summary、`lastUpdated`、`isStale`、`isRefreshing`。

约束：

- 接口采用 stale-first：总是先返回数据库快照，过期时后台刷新。
- `lastUpdated` 取所选来源最近一次完整成功刷新时间；查询全部来源时取三者最旧的成功时间，尚无成功记录时为 `null`。任一所选来源失败时 `isStale=true`，成功返回空列表仍记录成功时间。失败来源保留旧话题和原成功时间，其他来源成功不会将其标为新鲜。首次启用来源状态记录前，兼容已有话题的 `fetchedAt`。
- 失败不触发每次公开读取的立即重试；懒刷新沿用 30 分钟间隔，`isRefreshing` 表示本次确实触发了后台刷新，冷却期间仍以 `isStale=true` 返回旧快照。
- AI 未配置、超时或解析失败时情感为 `unknown`，不计入正/负/中性。
- 低置信度只表达为“判断不确定”或弱化标签，不展示小数分数。
- `heatScore` 是展示排名分：同来源、本轮候选集合内的 0-100 相对百分位，不是平台原始互动量；热度环、列表排序和主 UI 继续只使用该字段。
- `trend` 是 `heatScore` 的展示趋势历史，保持 0-100 语义。
- `rawHeatScore` 是来源适配器按平台可得指标计算的原始分，仅用于同一话题的历史趋势判断、排障或后续派生指标；前端不要直接展示 raw 分数。当前来源公式口径：B站使用播放、点赞、评论和发布时间衰减；NGA 使用回复数、发帖时间和新帖加权；小黑盒使用评论数、互动/奖励数、转发数、话题热度、轻量负反馈惩罚和时间衰减。
- `rawHeatTrend` 是 `rawHeatScore` 的历史序列。旧数据可能为空，消费者必须按可选历史处理，不要把空 raw 趋势解释为热度为 0。

### `GET /api/community/insights`

用途：数据洞察页的社区风向聚合。

响应 DTO：`CommunityInsights`。

约束：

- `sourceShare` 和 `heatTrend` 基于展示分 `heatScore/trend` 聚合，适合当前相对热度展示，不暴露 raw 分数。
- raw 趋势判断使用 `/api/community/topics` 中的 `rawHeatScore/rawHeatTrend` 或后续派生字段；不要把不同来源的 raw 分数直接横向展示或聚合成排名。

## 管理接口

### `POST /api/admin/login`

用途：管理员登录。

响应：`{ token: string }`。

### `/api/admin/sources`

用途：源管理。

常用接口：

- `GET /api/admin/sources`
- `POST /api/admin/sources`
- `POST /api/admin/sources/preview`
- `PUT /api/admin/sources/:id`
- `PATCH /api/admin/sources/:id/toggle`
- `DELETE /api/admin/sources/:id`
- `POST /api/admin/sources/seed-defaults`
- `POST /api/admin/sources/follow-url`

响应 DTO：`Source` 或 `Source[]`。

管理端 `GET /api/admin/sources` 为每个来源附加 `configWarnings: string[]` 和 `latestCheck`。没有对应本轮的日志时，`latestCheck` 为 `null`。有日志时包含 `checkedAt`、`status` 以及以下四项。旧日志和解析完成前失败的检查中，这四项均为 `null`。公开健康历史沿用原字段。

| 字段 | 含义 |
| --- | --- |
| `parsedCount` | 适配器返回的条数，含重复项。正常返回空列表时为 0 |
| `newCount` | 已成功提交的新增原文数，按原文 ID 去重 |
| `revisedCount` | 标题或所存正文改变的既有原文数。同一轮新建后又修改的只计新增。仅换身份键、时间、封面或作者不计修订 |
| `isBackfill` | 该轮是否按首次非空导入处理 |

部分写入失败仍返回此前已提交的计数，需结合检查状态阅读。预览与创建按来源类型检查 `config` 的字段名，未知或不适用的字段返回 400，并指出有问题的字段。更新时按变更后的类型和配置组合检查。同类型的历史扩展字段可原样保留，管理列表会显示诊断提示。切换类型时可在同一请求中传入新配置或用 `null` 清除。

约束：

- 更新接口不能复用带默认值的创建 schema，否则会误写布尔字段。
- 新增运行时配置项时同步检查 `.env.production.example`、`docker-compose.yml`、README 和部署指南。

#### `POST /api/admin/sources/preview`

用途：对尚未保存的 Source draft 执行一次只读试抓取，供管理后台预览和校验配置。需要 `Authorization: Bearer <token>`。

请求体：复用创建源 draft 字段，并额外支持 `limit`。

| 字段 | 语义 |
| --- | --- |
| `name` / `type` | 必填，和创建源一致 |
| `game` | 预览可选；空值在响应中以“通用”展示。创建/更新源时仍必填 |
| `url` / `uid` / `route` / `isOfficial` / `followed` / `enabled` / `priority` / `config` | 可选，和创建源一致 |
| `limit` | 可选，默认 5，最大 10 |

预览默认超时 30s，由服务端 `SOURCE_PREVIEW_TIMEOUT_MS` 配置（最低 5000ms）；超时返回 422，超时不等于源不可用。

成功响应 DTO：`SourcePreviewResponse`。

```ts
{
  ok: true;
  source: { name: string; type: string; game: string };
  items: Array<{
    title: string;
    url: string;
    authorName: string | null;
    publishedAt: string | null;
    itemKind: string;
    contentSnippet: string;
  }>;
  totalFetched: number;
  truncated: boolean;
  warnings: string[];
}
```

失败响应：`{ error: string }`。

状态码：
- `400`：draft schema 校验失败。
- `422`：adapter 不支持、上游抓取失败、超时或空结果。
- `500`：非预期错误。

约束：
- 预览必须复用现有 `SourceAdapter` 的 `getAdapter(source).fetch(source)` 路径，不复制 RSS/RSSHub/B站/官网抓取逻辑。
- 不写入 `Source`、`FeedItem`、`AnalysisTask`、`Notification`，不触发全量采集或 socket 广播。
- 返回条目默认 5 条，最多 10 条；正文只返回 `contentSnippet`，服务端截断过长内容。
- 响应、日志和前端提示不得回显完整 `config`、Cookie、token 或 Authorization header。

官网源可通过现有 `config` 配置文章范围与字段（创建、更新、试抓使用同一校验）：

```json
{
  "articleSelector": ".news-list .entry",
  "titleSelector": "h2",
  "linkSelector": "a.detail",
  "dateSelector": "time",
  "urlPattern": "^https://game\\.example/news/\\d+$"
}
```

选择器相对于每个文章节点，标题/链接也可匹配节点自身；链接取 `href` 并相对源 URL 解析，`urlPattern` 在完整 URL 上做白名单过滤，然后去重并取最多 20 条。日期优先读取 `datetime`，其次读取文本；日期无法解析时保持缺失。未配置文章选择器时只查 `article`、`.news`、`.post` 内的链接，不再扫描全页链接。遇到 RSS/Atom 则直接解析已下载响应。该配置不包含浏览器执行或 JavaScript 页面渲染能力，需用试抓检查目标页面实际返回的 HTML。

### `/api/admin/items`

用途：管理 FeedItem。

常用接口：

- `GET /api/admin/items`
- `PATCH /api/admin/items/:id/hide`
- `POST /api/admin/items/:id/analyze`

响应 DTO：`Paginated<FeedItem>` 或 `FeedItem`。

### `/api/admin/analysis-queue`

用途：分析任务队列。

常用接口：

- `GET /api/admin/analysis-queue`
- `POST /api/admin/analysis-queue/:id/retry`
- `POST /api/admin/analysis-queue/retry-failed`
- `POST /api/admin/reanalyze-all`

响应 DTO：`AnalysisQueueOverview`、`{ count: number }` 或 `{ total: number, status: string }`。

约束：

- 批量分析必须入持久化队列，不在请求 handler 中直接执行。
- 失败任务重试只修正 Analysis，不重复采集 FeedItem。
- 已耗尽重试的失败任务才受历史清理策略影响；仍可自动重试的任务不能被清理。

### `GET /api/admin/ops/metrics`

用途：运维面板。

响应 DTO：`OperationalMetrics`。

约束：

- 分析任务历史清理状态在 `capacity.analysisQueue.historyCleanup` 中展示。
- API 延迟样本是进程内窗口，不是长期监控系统。

## 热度指标演进约束

当前兼容字段：

- `heatScore`：对外展示用相对热度，0-100，按来源内部百分位映射。
- `trend`：展示分历史，用于 UI 中的热度趋势线。

后续如拆分长期指标，建议新增而不是重命名：

- `rawHeatScore`：来源内固定公式的原始分，只用于同一话题历史趋势或运维分析。
- `rawHeatTrend`：原始分历史，旧数据为空时按缺失历史处理。
- `momentumHeatScore`：基于 `rawHeatScore` 历史变化的趋势分，可选。
- `heatScoreType` / `heatScoreScope`：用于说明展示分的算法和候选集合范围，可选。

前端主列表继续展示 `heatScore`，不要直接展示 `rawHeatScore`，避免用户误认为不同平台原始分可横向比较。
来源公式可在不改 API 字段的前提下迭代，但必须同步测试和本文件。小黑盒不得为了热度补全新增额外详情请求；优先使用列表响应已有字段，避免刷新链路变慢或触发限流。
