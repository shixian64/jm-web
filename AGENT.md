# JM Web 项目协作与生产运行说明

本文是 `jm-web` 的项目级工作约定，供后续开发者、自动化 Agent、审计和发布人员使用。执行任务前先阅读本文；运行态证据与本文冲突时，以运行态为准，并在确认后更新本文。

## 1. 范围与基本原则

- 本仓库只处理 `jm-web`。不要顺手修改同级的移动端、Next、Java API 或参考源码项目。
- 开发仓库和 GitHub `main` 是代码事实来源；生产 Release 目录不是开发工作区。
- 排查顺序：运行行为 → 网络流量 → 实际静态资源 → 容器/进程配置 → 持久化状态 → 当前源码 → 注释。
- 先建立可复现基线，再一次只改一个问题；修复必须有测试或明确验收证据。
- 不提交 `.env`、`data/`、Cookie、SSH 密码、API Key、上游 Session、临时响应或审计凭据。
- 不在日志、提交信息、部署报告或本文中记录任何真实秘密。
- 生产修改优先采用候选验证、原子切换和可回滚发布，不直接编辑运行中的 `current`。

## 2. 技术架构

```text
浏览器（原生 ES Module SPA / PWA）
  ├─ Hash 路由、响应式页面、阅读器、下载与 IndexedDB
  └─ 同源 /api/* 和 /api/img
             │
             ▼
server.js（以 Node.js 内建模块实现的 HTTP 服务）
  ├─ 访问门禁、JM 会话、API 方法白名单、静态文件
  ├─ 上游 JM API 签名、解密及多线路切换
  ├─ 章节 HTML 解析
  ├─ HTTPS 图片白名单代理、限流、字节上限和背压
  └─ AI、联网搜索、DoH、日志、更新检查
             │
             ▼
受信任的上游 API / 图片线路
```

运行要求：

- Node.js `>=20.9.0`；Docker 生产基线见 `Dockerfile`。
- 后端仅为服务端章节视觉分析引入 `sharp` 图片编解码依赖（当前固定 `0.35.5`，包含上游安全修复）；不要再为小功能随意引入框架或供应链依赖。
- 漫画繁简翻译由仓库内 `translation-service-poc/` 的独立 Python 容器处理，随主 Compose 统一管理；不要把 OCR 依赖并入 Node 镜像。
- 前端无构建步骤，浏览器直接加载 `public/` 下的 ES Module。
- SPA 使用 Hash 路由，服务端对非资源 GET 提供 `index.html` 回退。

## 3. 目录与模块职责

```text
jm-web/
├── server.js                 HTTP 入口、API 路由、鉴权、图片代理、静态服务
├── lib/
│   ├── jm-api.js             JM 签名/AES 解密、响应上限、API Host 故障切换
│   ├── https-fetch.js        DNS 校验后固定实际 TLS 地址、解压、取消和超时
│   ├── photo.js              chapter_view_template HTML 解析
│   ├── analytics.js          独立近期统计：HMAC 去重、30 日/8 MiB 有界状态、合并写盘
│   ├── sessions.js           会话、按 Origin 隔离的 Cookie Jar、磁盘持久化
│   ├── settings.js           API/图片 Host 与服务端设置
│   ├── features.js           DoH、AI、搜索、更新检查和运行日志
│   ├── chapter-ai.js         章节视觉分析：容量有界的队列/记录、合并写盘与任务预算
│   ├── translation-proxy.js  /api/translation/page 代理：准入先于上传、整体截止时间
│   ├── static-assets.js      静态资源内容哈希 ETag、入口 import map 版本化、br/gzip 压缩
│   └── origin-guard.js       非幂等 API 集中同源校验与可信代理解析（clientIp/Secure）
├── public/
│   ├── index.html            应用入口
│   ├── sw.js                 离线外壳 Service Worker
│   ├── manifest.webmanifest  PWA 配置
│   ├── css/                  全局、收藏与离线样式
│   └── js/
│       ├── app.js            应用外壳、路由、启动和路由清理
│       ├── analytics-client.js 前台活动/成功展示埋点；后台、离线、本地锁不采集
│       ├── analytics-view.js  用户仪表盘与按去重用户数排序的漫画榜（懒加载）
│       ├── api.js            浏览器同源 API 封装和图片 URL
│       ├── navigation.js     路由 entry marker、原地替换与收藏来源返回
│       ├── navigation-cache.js 有界返回导航缓存、请求共享及认证世代保护
│       ├── views.js          首页、搜索、分类、周榜、详情等页面
│       ├── ui.js             安全 DOM 工具、卡片、列表、Toast
│       ├── user.js           登录、收藏、历史、用户设置
│       ├── reader.js         在线/离线阅读器和图片生命周期
│       ├── reader-settings.js 阅读器设置面板
│       ├── downloads.js      IndexedDB 下载队列与跨标签协调
│       ├── download-view.js  下载管理界面
│       ├── offline.js        离线存储、校验、SW 注册
│       ├── advanced.js       应用锁、备份、AI、DoH、日志等高级功能
│       ├── gate.js           站点访问口令门禁
│       ├── store.js          localStorage 设置与本地历史
│       ├── descramble-core.js 浏览器端图片解扰共享算法
│       ├── descramble-worker.js 模块 Worker / OffscreenCanvas 解扰
│       └── descramble.js     Worker 调度与主线程兼容回退
├── scripts/                  制品校验、生产发布残留清理（默认 dry-run）
├── test/                     单元、后端、安全、移动端和部署回归
├── translation-service-poc/  Python OCR/繁简转换服务、Dockerfile 与独立测试
├── data/                     运行状态；不进入 Git 或普通发布制品
├── Dockerfile
├── docker-compose.yml
├── .env.example
└── README.md
```

## 4. 关键数据流

### 4.1 首页、详情和搜索

1. 浏览器通过 `public/js/api.js` 请求同源 `/api/*`。
2. `server.js` 从服务端白名单选择 API Host。
3. `lib/jm-api.js` 添加 `token` / `tokenparam`，读取有界响应并解密 `data`。
4. 浏览器只接收整理后的 JSON，不接触上游登录 Cookie。
5. 首页远端推荐条接近视口才挂载卡片；返回时按历史条目恢复纵向位置和各条横向偏移。搜索、分类和专题按历史条目、查询与过滤条件恢复最多 20 页连续卡片（5 分钟，仅展示字段，受 §4.5 同一内存上限约束）。整页重复或被过滤时保留手动加载，不因哨兵可见无限回源。
6. 详情复用短期快照，长目录按 24 章分组。正文、目录和评论相互独立：未浏览评论时不提前加载整段讨论或编辑器，目录失败可单独重试。
7. 手动「刷新章节」携带 `refresh=1`，同一会话/数据源/作品在 30 秒内复用成功结果，超过后等待合并回源，不直接返回旧快照。重验失败保留旧内容，不修改普通访问的 3 分钟新鲜期与 15 分钟可回看窗口。

### 4.2 章节与图片

1. `/api/chapter` 请求上游 `chapter_view_template`；HTTP 200 的章节 HTML 必须先通过 `parsePhotoHtml` 验证，再标记线路成功。异常页面在原有总时间预算内仅对 GET 换线，非幂等请求不重放。
2. `lib/photo.js` 解析图片列表、图片 Host、解扰参数和章节元数据。
3. `/api/img` 只代理受信 HTTPS Origin，逐跳校验重定向和 DNS。
4. 后端只接受安全栅格 MIME，并执行大小、并发、背压和客户端取消控制。
5. 需要解扰的正文图片优先由 `descramble-worker.js` 在浏览器模块 Worker/
   OffscreenCanvas 中处理；不支持时由 `descramble.js` 回退主线程 Canvas。
6. 详情停留后、正文读至章尾时可低优先级预热清单（`prefetch=1&minimal=1` 仅回确认，旧版预热仍回清单）。不请求下一章图片、不计热度、不签发阅读凭证；省流、慢速连接、后台、锁定或离页时跳过或取消。正式章节响应附带 `translation.available`，仅旧后端回退查询配置。
7. 详情和章节访问日志中的 `cache` 仅区分 miss/shared/hit/stale；章节 `usage` 仅记录 reader/switch/download/next/prefetch/other。提前断开记本地 499；这些诊断字段不作为授权、UV 或实际阅读的依据，不记录查询串或缓存键。
8. 取图到解码共用有界槽位，同页复用，当前页优先。跳页、换线、离开时移除失效排队任务并取消窗口外取图；取消的解码在实际退出前仍计入并发。直连不跟随重定向，4.5 秒未收到响应头回退代理；已开始的传输仍受 15 秒总限约束。

### 4.3 两层登录状态

- `ACCESS_PASSWORD` 是站点访问门禁；成功后签发 HttpOnly `jmw_auth`。
- JM 账号登录使用 `jmw_sid` 定位服务端 Session/Cookie Jar。
- 上游 Cookie 按精确 Origin 隔离，绝不能跨 Host 复制或发送到浏览器。
- JM 登录响应 `data.s` 仅作为实际成功 Origin 的 `AVS` Cookie 写入；用户资料会脱敏，`s`/`jwttoken` 等认证字段不返回也不落盘。
- 已持有有效 AVS 的认证请求（含超时/5xx 与 401 恢复）只在已有 AVS 的受信 Origin 间尝试，绝不向无凭证备用域名裸发认证请求；全部持有 AVS 的线路均确认 401 后才清除本地 JM 登录态。未登录会话不持久化上游匿名 Set-Cookie（如匿名 AVS/ipm5），避免挤占登录会话容量或架空健康冷却。
- 已登录的签到状态、收藏列表 GET：仅首次 HTTP 200 非 JSON、无 `Retry-After` 且没有后续认证线路时，在总预算内延迟 250 ms 同源补读一次。补读前和 DNS 校验后均核对原用户、原 AVS。403 不补读也不触发退出；混合 401 与网络故障不视作全部失效。不得用于签到提交、收藏切换等 POST。
- 默认仅在持有有效 `AVS` 的认证请求换线成功时才更新会话 `jar.apiHost`；全站共享缓存路由（`/api/home`、`/api/search`、`/api/week`、`/api/categories` 等）使用匿名 `jar` 回源，公共路由与 `/api/chapter` 换线成功均不会覆盖登录首选 Origin，也不向匿名会话自动写入 `apiHost`。
- `/api/logout` 退出 JM 会话，不等于退出站点访问门禁。
- 远程日志和全局 DoH 运维需通过进站门禁，再验证留言板使用的站长口令 `FEEDBACK_ADMIN_PASSWORD`；不接受访客口令，未配置站长口令时禁止远程运维。

### 4.4 近期统计

- `#/analytics` / `#/popular` 进入应用即可查看，包括匿名访客；不新增管理口令，不公开个人标识/轨迹。
- `GET /api/analytics` 只返回汇总，`POST /api/analytics/event` 复用门禁、JSON、方法白名单、同源保护和限流。
- 账号必须同时有可信的 `jar.user` ID 和有效 AVS；随机 HttpOnly `jmw_visitor` 与 JM 会话分离，用 `.secret` 域分离派生 HMAC，禁止保存原始身份/IP/指纹。
- 匿名记录在该浏览器登录时归并到账号；共享浏览器、退出账号、清 Cookie 及跨密钥轮换存在身份统计局限，不能称为真实人数。
- 漫画访问仅成功可见详情/在线章节埋点；凭据由上游成功响应签发、绑定随机浏览器且 2 小时过期；当日已计入 UV 的纯 active 心跳仅刷新内存时间戳，不重复全量写盘。不得把后台下载、预取、图片请求或 chapter-ai 加权热度当作人数。
- 固定北京时间自然日，范围 1/7/30 天，跨日集合去重，最近 30 日保留；固定 8 MiB 保守容量预算，满后拒绝新增条目并标注不完整，不静默淘汰近期 UV。
- 10 秒合并异步原子保存，退出等待完成；保存失败保留旧文件重试，损坏/过大/未知版本状态停止采集且保留原文件。伪匿名作品关联仍属于敏感运行状态，沿用 `data/` 权限和备份要求，不进代码制品。
- SW 缓存仅包括统计静态资源，绝不缓存统计接口或离线上传阅读轨迹；统计独立于 AI，不回填历史日志。

### 4.5 离线能力

- 静态资源 ETag 取自内容哈希（不可使用制品的 size/mtime）。`lib/static-assets.js` 为入口注入 JS/CSS import map 与启动依赖预载。内联 `import "/js/app.js"` 通过映射加载版本化入口；CSP 用内容哈希放行引导脚本与 import map。只有 `?v=` 与当前内容一致时返回 `immutable` 长缓存，版本不匹配返回当前内容且为 `no-store`（避免旧键被边缘 TTL 固化）。
- v42 预缓存从 `/index.html` 的同一份映射取 JS/CSS，只允许清单内原路径加 16 位内容哈希；不跟随任意映射目标。线上无版本 JS/CSS 是 `no-store`，不可用于预缓存，也不能放宽校验。下载管理和离线阅读共用版本化的 `offline.css`。
- Service Worker 只缓存 SHELL 静态外壳，不缓存登录 API、图片代理或 `no-store` 响应。入口包含整套 JS/CSS 的内容摘要（含动态样式）；预缓存检查 MIME、最终 URL、两份入口及各模块实际字节。先写非活动槽并回读键和入口，再切换、回读活动指针；不能只凭 `put()` 返回成功。提交后指针状态不明时不删除完整槽。
- 导航发现新版入口时后台刷新整套外壳，单次在线响应不单独写回。版本化模块走 immutable HTTP 缓存，`?v=` 只接受内容哈希匹配的副本（包括上个槽中的旧模块），无版本请求仅从活动槽回退，其他 query 不缓存。
- 收藏与详情另有仅当前标签页内存保存的返回导航缓存（最多 48 项、序列化估算总计 8 MiB、单项 4 MiB）。收藏完整分页快照最多保留 30 分钟，超过 2 分钟时后台顺序重验证已加载分页并原子替换；详情新鲜窗口 60 秒、最长 10 分钟。更新只提示用户点击应用，不重排活动列表；下拉刷新绕过收藏快照并重取收藏夹元数据。
- 收藏筛选状态按 history entry 保存，返回时同步恢复已加载分页后再由路由恢复滚动。认证/数据源/API Host 变更与收藏操作统一在 API 层失效，跨标签仅通过 localStorage 广播失效元数据、不持久化业务缓存；旧世代或全部消费者取消的请求不得回填。重验证失败保留旧快照，401 必须移除旧账号内容。
- 收藏快捷入口显式选择 `o=mp&folder=0`；普通入口读取 `jmw_setting` 中的 `favoriteOrder` / `favoriteFolder` UI 偏好并原地规范化 URL。认证失效、登录/退出和数据源变更重置分组，排序可保留；不将收藏分页或筛选业务快照持久化。
- 收藏返回来源只在本标签页内存维护，最多 120 个路由 entry；仅详情/在线阅读链路可一键回到确切的原收藏 entry，章节切换替换当前 entry。认证、数据源和 API Host 变更清来源；新标签页、刷新后不猜测返回距离。
- 漫画正文、章节配置和封面由 IndexedDB 显式管理。
- 能写元数据不代表能写图片。部分 WebKit 窗口中写入 Blob 的请求错误先于事务中止，需识别明确的 Blob 存储错误与配额错误，停止领取后续页并等待在途 worker 收尾。不尝试绕过窗口存储策略。
- 修改 IndexedDB schema、下载恢复或多标签锁时，必须兼容旧数据并验证升级、阻塞和取消路径。
- 没有 Web Locks 时，广播只作协调提示；等待方不持久化进度，认领与进度写入由同一 IndexedDB 读写事务校验排队版本或当前执行者，不允许旧镜像重建任务。

## 5. 后端安全不变量

修改后端时必须保持以下边界：

- `API_METHODS` 对每个 API 做方法白名单。
- JSON POST 只接受 JSON 媒体类型，顶层必须是普通对象，请求体有硬上限。
- 只允许 HTTPS 出站 URL，禁止 URL 用户信息和任意浏览器指定 Host。
- DNS 结果出现环回、私网、链路本地或其他非公网地址时必须拒绝。
- 安全校验后的地址必须固定到真实 TLS socket；不得删除 pinned lookup 或关闭证书校验。
- API 和图片重定向不得自动跟随；每一跳重新验证。
- 非幂等 API 请求经集中同源校验（`lib/origin-guard.js` 的 `checkSameOrigin`，server.js 在方法白名单后统一调用）：跨源、same-site 但不同 origin、`Origin: null`、`Sec-Fetch-Site: cross-site/same-site` 一律 403；无任何来源证据的请求（curl/脚本/老浏览器）放行但认证要求不变，SameSite=Lax 与 JSON Content-Type 仍是该场景防线。`JMW_TRUST_PROXY` 只接受精确 IP/CIDR，不默认信任私网段；不可信对端的 `X-Forwarded-For`/`X-Forwarded-Proto` 不改变 clientIp 与 Secure 判定。
- 上游 Cookie 只发送给服务端明确受信的精确 Origin。
- GET 和非幂等 POST 的重试语义不同：POST 只有确定未送达时才允许换 Host 重发。`/comment_vote` 对齐参考客户端的 URL 编码表单，显式投票类型只接受 `up` / `down`；其它 multipart 端点保持原编码。
- 5xx、DNS、TLS、内部路径和上游原文默认不得回显给浏览器。
- API 日志不记录 Query，避免泄露搜索词、用户 ID 或临时参数。
- 开启访问门禁时，图片响应保持 `private` 缓存语义，不能直接改成 CDN `public`。

涉及默认资源限制时，同时检查并更新：

```text
server.js / lib/*
.env.example
docker-compose.yml
README.md
test/backend.test.js 或 test/deployment.test.js
```

当前图片相关默认保护为：单章节最多 2000 张、单文件 25 MiB、全局代理并发 12、
单客户端代理并发 6；单张图片最多尝试 4 条线路，同一资源被 2 条线路明确拒绝（4xx、
非图片 MIME、超限、安全拒绝）即停止换线并负缓存 5 分钟（瞬时故障不负缓存，留给前端重试与线路熔断）；
`/api/chapter` 解析结果按数据源/章节/分流共享缓存 10 分钟并 single-flight，失败不缓存；封面进程内缓存总计 64 MiB、单项 2 MiB、TTL 24 小时，
图片等待队列最多 96 项、单项排队 3 秒。chapter-ai 状态默认上限为队列 1000 条、
记录 5000 条、热度 2000 条、状态文件 8 MiB；单任务预算为 60 页、累计 24 MiB 编码
图片、单图 40M 像素、10 分钟完整截止期限（含元数据读取）与 4 MiB 模型响应体；未配置 AI Key 时章节分析
禁用且普通浏览不产生热度写盘。前端原图缓存按设备内存计算字节预算，解扰优先使用模块
Worker/OffscreenCanvas，且申请画布前检查像素、单轴尺寸与估算工作集；调整这些值时
必须重新做移动端和长条图回归。

chapter-ai 每个已接受任务预留 4 KiB 队列/运行/重试记录空间，固定元数据另留
4 KiB；有效队列上限为 `min(队列配置, 记录上限, floor((文件预算 - 4096) / 4096))`，
默认仍为 1000，64 KiB 预算为 15。不可淘汰的任务不能突破记录/字节上限；写盘先淘汰
非任务缓存与低价值热度，必要时仅移除旧重试记录的结果缓存，保留任务/次数/错误。
无法收敛时拒写，保留旧文件与 dirty 待重试更新、暂停新任务准入，成功写盘后恢复；
不得“告警后超限写盘”或静默丢弃新接受任务。配置接口提供有效 `maxQueueEntries`
和 `capacityBlocked`。

## 6. 前端实现不变量

- 来自上游、用户或存储的数据必须使用 `textContent`/安全 DOM 构造，禁止直接拼接到 `innerHTML`。
- 异步 View 必须使用路由 `ctx.signal`/`ctx.isActive()`，离开路由后停止更新 DOM，并释放监听器、Observer、RAF、Timer、Object URL 和网络请求。
- 401 必须区分两类失效：`needAuth: true` 的站点门禁失效触发**单实例**重新验证（`jmw-access-required`，验证成功后只刷新头像并恢复当前路由）；JM 登录失效清旧账号 UI 并引导重登（`jmw-auth-changed`，仅在有既有登录态时派发一次，防止 me 请求循环）。
- 添加新的 JS/CSS/图标等静态文件时，同步更新 `public/sw.js` 的 `SHELL`、缓存版本和对应测试。
- 不在启动、`focus` 或 `visibilitychange` 中被动调用 `navigator.clipboard.readText()`；只能在明确用户手势或真实 `paste` 事件中访问剪贴板。
- 密码、应用锁和备份口令字段必须排除全局粘贴检测。
- 手机端访问门禁、应用锁和空搜索页不得自动聚焦可编辑字段，避免 iOS Edge/Safari 长期显示“粘贴”或弹出键盘。
- 页面根节点不得产生非设计性的横向滚动；横向漫画条、工具条和阅读器抽屉只能局部滚动。
- 手机布局使用 `100dvh`、safe-area 和可滚动模态；至少回归竖屏、横屏和 PWA 模式。
- 图片加载要控制并发和生命周期；渲染路由前调用 `observeImageRetries(main)`，用仅监听该根节点的 MutationObserver 清理刷新移除的子树（同根移动/重插不取消）；路由销毁调用 `disposeImageRetries(main)`，同步排空未交付的移除记录并断开 Observer，撤销在途封面 `src`、重试计时器和待触发观察项。过期 cleanup 不能注销新 lazy 加载器，避免离开首页后继续占用阅读器图片通道。阅读器只对带有效 `Retry-After` 的 429/503 准入拒绝最多额外重试两次，遵守服务端等待时间并退避/抖动；取消立即生效，不为 502/504 或网络错误再跑一轮上游换线。
- 阅读器首图属于关键路径，标题、封面和章节抽屉等非关键元数据不得无条件阻塞首图。
- 章节抽屉仅在打开时创建列表，定位只修改列表自身滚动位置，不能把阅读器根节点和退出按钮推出视口。检查可见性要在自动化点击之前执行，避免工具自动滚动掩盖缺陷。
- 收藏批量切换按确认时的 ID 串行执行。停止、离页、身份变化或结果不明后不得继续发下一项；未知结果必须刷新核对。选择框、删除按钮与导航链接分离，原生按钮的空格操作不得触发跳转或翻页。
- Service Worker 对无版本 URL 仍在线优先协商；只有 import map 生成的内容哈希 URL 才可依赖长缓存。不要对无版本 URL 改成 cache-first，也不要绕过 `lib/static-assets.js` 手写版本号。
- `app.js` 只静态导入首屏与应用锁所需模块（`advanced.js` 承载本地锁，必须静态导入）；阅读器、下载管理、用户页经 `lazyView` 按路由懒加载，加载完成时路由已离开则不得渲染。新增懒加载模块必须保持无顶层副作用，并仍列入 SW `SHELL`。

## 7. 持久化状态与秘密

翻译生成结果单独保存到 Compose 命名卷 `translation-cache`（容器内 `/app/cache`），不覆盖原图或主站 `data/`。普通停止、重启、`down` 不删除缓存；不要用 `down -v` 进行升级。两个服务共享根 `.env` 的 `TRANSLATION_SERVICE_TOKEN`，翻译端口不发布到宿主机。`TRANSLATION_SERVICE_TOKEN` 为空时双方一致禁用翻译能力并明确提示（主站 `/api/config` 报告不可用、代理返回 503；翻译容器 `/v1/*` 返回 503 disabled），`/readyz` 不因此失败、不阻断整站启动；主站 `depends_on` 只要求翻译容器 `service_started` 且 `required: false`（Compose v2.20+），翻译容器构建失败或 unhealthy 不得阻断主站；严格部署可用 `TRANSLATION_REQUIRE_TOKEN=1` 让翻译容器拒绝启动。主站翻译代理在读取上传体之前获取全局/单客户端槽位（等待有界），整体截止时间覆盖上传到结果回传全程。翻译接口与结果下载都禁止自动跟随重定向。翻译容器活跃上传默认最多 8 个、等待最多 16 个（`TRANSLATION_MAX_UPLOAD_WAITERS`），最多等待 5 秒；等待数或等待时间为 0 时不排队，满队列返回 429。

容器内状态目录：

```text
/app/data
├── .secret
├── analytics/state.json              最近统计（伪匿名去重关联，30 日/8 MiB）
├── settings.json
├── features.json
├── chapter-ai/
│   ├── state.json                    活动章节分析状态（容量有界）
│   └── state.capacity-recovery.json  旧队列超限时的完整原始恢复副本
└── sessions/
    ├── *.json                          活动会话
    └── .*.corrupt-*                    隔离的损坏会话原件，按敏感文件保管
```

生产宿主机当前绑定目录：

```text
/home/shixian/project/jm-web/data
```

规则：

- 真实路径最终以生产 `.env` 的 `JMW_HOST_DATA_DIR` 和 `docker inspect` 为准。
- `.secret` 控制现有访问 Cookie 的有效性；Session 中含上游凭据和用户状态。
- `data/` 不得进入 Git、镜像、普通代码同步或候选测试数据。
- 不得用本地测试数据覆盖生产数据。
- 生产目录应由 `1000:1000` 使用，目录建议 `0700`，Session 文件按敏感凭据处理。
- 备份必须同时保护 `.secret`、Session 和生产 `.env`；一致性备份应停服或先完成状态 flush。
- 会话读取遇到暂时性 I/O 错误时返回 503，保留原 SID 和文件；无法确认内容的文件不参与空会话淘汰。仅在实际加载时，完整读到无效 JSON 或非法顶层结构才就地隔离。隔离文件不自动恢复，须由管理员按敏感数据保留策略核查、处置。
- 代码回滚不等于数据回滚。执行递归清理、`rsync --delete` 或迁移前，必须单独确认数据目录。
- chapter-ai 旧队列超过有效容量时，先以独占创建方式保存 `state.capacity-recovery.json`，再保留最高优先级的活动任务；副本保留全部原任务，不自动回灌，也不受活动文件字节上限约束。副本已有或创建失败时拒绝启动且不改写原状态，不能覆盖旧副本。再次缩容前由运维安全归档副本，分批恢复任务；开发测试只使用临时目录，不能替生产执行归档/恢复。

浏览器侧还包含 localStorage 和 IndexedDB。备份恢复、应用锁或 schema 修改不能只验证新浏览器，必须验证旧状态升级。

## 8. 生产拓扑与目录

```text
Cloudflare
  → shixian-clone / Caddy（公网入口）
  → Tailscale
  → ubuntu-server-bijiben / jm-web 容器
```

- 公网域名：`https://jm.shixinn.com/`
- 生产根目录：`/home/shixian/project/jm-web`
- 旧目录 `/srv/jm-web` 已停用，禁止在新脚本中继续硬编码。
- Caddy 在入口服务器，普通 `jm-web` 发布不要顺手修改入口配置。
- 入口 Caddy 位置：Tailscale 节点 `shixian-clone`（`100.103.161.103`，root 经 Tailscale SSH，需额外校验），
  容器 `bbw-edge-caddy-1`（`caddy:2.10-alpine`，Compose 目录 `/home/project/xbly`，`compose.edge.yaml`），
  配置文件 `/home/project/xbly/Caddyfile` 以**单文件只读 bind mount** 挂入容器。该 Caddy 同时代理
  xbly、images、grok、wxai、arena、aqtw、sub2、card、hgt 等站点，只能修改 `jm.shixinn.com` 站点块。
- 修改入口配置的做法：先 `cp -a Caddyfile Caddyfile.bak.<用途>-<时间>` 备份；在容器内
  `caddy validate --adapter caddyfile` 校验候选文件；用 `cat 候选 > Caddyfile` **原地写入**（`sed -i`/`mv`
  会换 inode，容器内仍看到旧文件）；全局配置为 `admin off`，不能热重载，须 `docker restart bbw-edge-caddy-1`，
  所有站点会中断数秒，需事先告知并在改前后对比各站点状态码。`/home/project/xbly` 是另一个项目的仓库，
  不要在其中提交。
- 入口 `jm.shixinn.com` 的缓存头规则（2026-10-19 起）：`/sw.js` 与**不带 `v` 参数**的 `/js/*`、`/css/*`
  被强制改写为 `no-cache, no-store, must-revalidate`；带 `?v=` 的请求保留源站 `Cache-Control`，
  版本化资源经公网返回 `immutable` 并由 Cloudflare 边缘缓存。
- 当前只有一个回源。JM 站点不使用主动探针摘除唯一后端；容器和外部探测仍用 `/healthz`。入口连接池空闲 15 秒，小于 Node 的 20 秒。建连失败或 GET/HEAD 传输前失败最多重试一次；不得重放已送达的非幂等请求。参数、故障演练和回滚见 [单回源可用性记录](docs/edge-reliability.md)。

生产目录结构：

```text
/home/shixian/project/jm-web/
├── current -> releases/<release-id>  当前运行 Release 的相对软链接
├── releases/                          不可变历史 Release
├── incoming/                          待验证制品
├── shared/.env                        生产秘密与环境配置
├── shared/docker-compose.prod.yml     生产 Compose 覆盖
└── data/                              唯一持久化运行状态
```

进入代码和查看服务（所有 Compose 路径都使用物理绝对路径）：

```bash
ROOT=/home/shixian/project/jm-web
REL="$(readlink -f "$ROOT/current")"   # current 是软链接，必须先解析为物理路径
docker compose --project-name jm-web --project-directory "$REL" \
  --file "$REL/docker-compose.yml" \
  --file "$ROOT/shared/docker-compose.prod.yml" \
  --env-file "$ROOT/shared/.env" ps
```

不要 `cd current` 后再用 `../../shared/...` 相对路径：Docker Compose 按 shell 的逻辑
`$PWD`（`.../jm-web/current`）解析相对路径，`../../shared/.env` 会变成
`/home/shixian/project/shared/.env`，`up` 直接失败（2026-10-19 发布时实际发生，
自动回滚分支也因同样原因未能执行 `up`）。

生产 Release 不含 `.git` 和测试目录。不要在 `current` 中执行 `git pull`，也不要手工修改文件。

## 9. 标准变更与发布流程

1. **基线**：确认 `git status`、`HEAD`、`origin/main` 和已有测试结果。
2. **证据**：复现一个从输入到错误分支/性能瓶颈的最窄链路。
3. **整改**：一次只改一个可解释变量，补对应回归测试。
4. **本地门禁**：完整测试、静态检查、Compose 配置检查、浏览器关键路由回归。
5. **提交推送**：使用清晰的 Conventional Commit，确认远端提交与本地一致。
6. **制品**：白名单打包，记录 Release ID、Git SHA、制品 SHA；排除 Git、测试数据、生产环境和凭据。
7. **候选验证**：使用隔离容器和隔离数据目录，不挂载生产 Session。
8. **原子部署**：候选 healthy 后再切换 `current`，使用已经核验的镜像重建生产容器。
   候选验证结束后（成功或失败）都要清理候选容器、镜像与数据目录：先以 dry-run 运行
   `scripts/prune-release-leftovers.sh --root <生产根目录>` 核对计划，再加 `--apply`；
   它只删除过期 Release、`incoming/` 旧条目和候选残留，不触碰 `data/`、`shared/` 与 `current`。
9. **生产验收**：分别验证笔记本直连、入口代理和公网域名。
10. **失败回滚**：恢复原 `current`、原 Compose 覆盖文件和旧镜像；不得覆盖或回滚生产数据，除非有独立的数据恢复方案。

### 生产切换与收尾的固定入口

从服务器开发仓库运行 `release-stage.sh`，不要从 PowerShell 拼接内嵌的 Compose、Git 或清理命令。
候选验证、预部署备份、原子替换覆盖文件及 `current` 仍按下文执行；本入口不代为备份或移动链接。
在同一次串行发布中执行，每一步核对状态后再进入下一步：

1. 候选通过、**替换之前**：`bash "$SRC/scripts/release-stage.sh" config "$ID" "$STAGED_OVERRIDE"`。
   `SRC=/home/shixian/project/jm-web-src`，`ID` 为候选 Release ID，`STAGED_OVERRIDE` 是拟启用覆盖文件的绝对路径。
2. 完成备份、替换覆盖文件及原子切换后：`bash "$SRC/scripts/release-stage.sh" up "$ID"`。
   脚本依赖 Python 3。替换前及启动前都检查解析后的 Compose 项目、两个服务及容器名、Release ID 和完整 Git SHA，不打印含口令的配置。启动后对两容器分别核对服务名、Release ID、完整 SHA 和健康状态。
   输出 `RELEASE_ACTIVE` 只证明容器切换完成，仍需执行原有哈希与业务验收。
3. 验收通过后单独运行 `bash "$SRC/scripts/release-stage.sh" finish "$ID"`。脚本在开发仓库查 Git，
   使用项目级 Compose 查看容器状态，并以 `--root` 明确传入清理根目录；默认只列计划。
   人工核对计划后才可再运行 `finish "$ID" --apply`。

退出码 10 表示配置或目标版本运行状态未确认：停止后续步骤，按当前阶段核实（切换前不可误回滚）。
退出码 20 和 `POSTCHECK_FAILED` 表示版本已确认运行，但 Git、状态查询或清理失败：只重试收尾，
不要自动回滚，也不要报告清理成功。参数错误为 64。回滚仍须先恢复旧覆盖和链接，再对旧 ID 使用同一 `up` 入口。

### GHCR 预构建镜像（可选）

- 主 Compose 同时构建 `jm-web` 和 `translation-service`；不带服务名的 `up -d`、`stop`、`restart`、`down` 统一管理两个容器。单独操作 `jm-web` 容器不代表同步操作翻译容器。
- GHCR workflow 同时发布 `jm-web` 和 `jm-web-translation` 两个镜像；预构建覆盖文件必须对两者都禁用 build，首次部署前确认两个镜像的对应标签均已发布。

- `.github/workflows/docker-publish.yml` 只在测试通过后发布 `linux/amd64` 与
  `linux/arm64`；Pull Request 只构建校验，不推送镜像。
- `vX.Y.Z` 版本标签生成版本标签和 `latest`；默认分支生成 `latest` 与 `edge`。GHCR 首次发布后，
  维护者须确认包的可见性；个人/小范围部署建议保持 Private，并在部署说明中明确拉取权限。
- 公开镜像会包含运行所需的 `server.js`、`lib/` 与前端资源；镜像可解包并不等于源码保密。
- `docker-compose.ghcr.yml` 只用于使用预构建镜像的外部部署，不替代生产 Release 的
  候选构建、校验、原子切换和回滚流程。生产仍须记录镜像 digest，并保留独立数据目录。
- 发布或升级后用 `docker buildx imagetools inspect <image>:<tag>` 确认两个平台都存在；
  不要把 `data/`、`.env` 或任何 Session 打进镜像。

### 只读源码发布（不重新构建镜像）

适用条件与约束：

- 仅在 Node 锁文件、Python requirements/constraints 与运行时兼容性均未变化时使用；依赖或基础系统需要升级时仍须部署新镜像，不能用此方式绕过。网络受限或不允许在生产构建时优先采用。
- 固定已经运行验证过的镜像 ID，将新不可变 Release 的 `server.js`、`lib/`、`public/`、包清单及 Python `service.py` / `pipeline.py` 以只读 bind mount 覆盖对应运行路径；生产数据和翻译缓存挂载保持不变。
- Dockerfile 的启动参数变化必须在 Compose `command` 中完整复现。候选使用独立数据、缓存和合成凭据，验证真实图片编解码、OCR/翻译、业务接口与全部运行源文件/静态资产哈希后才能切换。
- 此方式下镜像的旧标签或 OCI revision **不代表当前运行代码版本**；使用 `com.jmw.release.revision` / `com.jmw.release.id` / `com.jmw.release.method` 记录 Release，并以只读挂载来源和运行文件哈希确认代码。
- 保留原 Compose 覆盖文件与镜像 ID；回滚须同时恢复原覆盖配置及 `current`，仍不得自动覆盖生产数据。所有启动明确使用 `--no-build --pull never`，Compose 路径一律为物理绝对路径（见第 8 节）。

实际做法（2026-10-19 Release `20261019T142319Z-d4a258811d3e` 按此执行并通过验收）：

1. **制品**：在干净的开发工作区按发布白名单 `git archive <sha> <白名单路径…> | gzip -n -9`
   生成 `<release-id>.tar.gz`，Release ID 为 `<UTC YYYYMMDDTHHMMSSZ>-<sha 前 12 位>`；同时生成
   `.sha256` 与 `.manifest.txt`（记录 `git_head`、`archive_sha256`、
   `release_method=readonly-source-mount`、`base_images=<两个镜像 ID>`）。解包后运行
   `RELEASE_BUILD_STATUS=PASS scripts/validate-release-artifact.sh <目录>`；此时 PASS 表示复用的镜像
   已在生产验证、未重新构建。Windows 的 GNU tar 会把 `C:` 当远程主机，需 `--force-local` 或相对路径。
2. **落盘**：上传到 `incoming/` 并 `sha256sum -c`；以 `umask 022` 解包到 `releases/<id>.tmp`，
   `chmod 700` 顶层目录后 `mv -T` 为 `releases/<id>`。文件须保持 `0644`：翻译容器以 uid 10001
   读取单文件 bind mount。
3. **候选**：用生产同一镜像 ID `docker run`，保持 `--read-only`、`--cap-drop ALL`、
   `no-new-privileges`、CPU/内存/PID 上限，只读挂载 `releases/<id>` 中的运行文件；容器名
   `jm-web-candidate-<id>` 与 `jm-web-candidate-<id>-translation`（清理脚本据此识别）。jm-web 候选绑定
   `<root>/.candidate-data-<id>`、使用随机合成 `ACCESS_PASSWORD`、仅发布到 `127.0.0.1` 随机端口、
   `TRANSLATION_SERVICE_URL=` 置空；翻译候选使用随机合成 `TRANSLATION_SERVICE_TOKEN` 以触发 OCR warmup，
   `/app/cache` 用 `tmpfs`（`uid=10001`）。验收：`/healthz`、入口 import map 与 CSP 哈希、版本化资产
   `immutable` + br、`/api/auth` 后 `config`/`home`/`album`/`chapter`（二次请求命中缓存）、封面图片 MIME、
   翻译 `/readyz` ready。
4. **切换**：先做预部署备份 `shared/backups/predeploy-<id>/`（`.env`、`data/`、当前覆盖文件），并把当前
   覆盖文件另存为 `shared/docker-compose.prod.<旧 id>.yml`。新覆盖文件保持两个镜像 ID 不变，追加
   `com.jmw.release.*` labels（含 `base-image-release: <旧 id>`）和指向 `releases/<id>` 的物理绝对路径只读
   bind（jm-web：`server.js`、`lib`、`public`、`package.json`、`package-lock.json`；翻译：`service.py`、
   `pipeline.py`）。`config --quiet` 校验通过后替换覆盖文件，`ln -sfn releases/<id> current.new &&
   mv -Tf current.new current` 原子切换，再 `up -d --no-build --pull never`。只有 `jm-web` 为 `healthy`
   且其 `com.jmw.release.id` 等于新 ID 才算成功；否则恢复旧覆盖文件与 `current` 后重新 `up`。
5. **验收**：容器内 `/app/server.js`、`/app/lib/*`、`/app/public/*`、`/app/service.py` 的 sha256 与
   `releases/<id>` 一致，源码挂载 `rw=false`，其余按第 10 节“生产最低验收”。不使用生产访问口令做业务
   接口验收时，以候选结果加生产门禁 401、静态资产哈希和切换后真实流量日志为准。
6. **清理**：删除本次候选容器和 `.candidate-data-<id>`，再按第 9 节以 dry-run → `--apply` 运行
   `scripts/prune-release-leftovers.sh`。

发布制品至少包含运行所需文件和项目说明：

```text
.dockerignore
.env.example
AGENT.md
AGENTS.md
Dockerfile
LICENSE
README.md
docker-compose.yml
lib/
package.json
package-lock.json
public/
server.js
translation-service-poc/.dockerignore
translation-service-poc/Dockerfile
translation-service-poc/requirements.txt
translation-service-poc/constraints.txt
translation-service-poc/pipeline.py
translation-service-poc/service.py
```

制品禁止包含：

```text
.git/
data/
test/
translation-service-poc/tests/
translation-service-poc/cache/
__pycache__/
.env
生产 Cookie、密码、Key、Session
临时 QA 请求头或业务响应
```

## 10. 质量门禁

在开发工作区执行：

```bash
npm test
npm run check
python -m pytest translation-service-poc/tests -q
git diff --check
docker compose config --quiet
docker compose --env-file .env.example config --quiet
docker compose --env-file .env.example \
  -f docker-compose.yml -f docker-compose.ghcr.yml config --quiet
```

说明：

- 后端测试使用临时 `JMW_DATA_DIR`；绝不能把它改为生产路径。
- Windows 制品测试从 Git 安装定位 Git Bash，不使用无法解析盘符路径的 WSL `bash.exe`。制品保护同时比较受保护目录的逻辑路径与物理路径，不能通过 `current` 软链接绕过。
- `test/backend.test.js` 会调整环境变量和模块级状态，应在独立 Node 进程运行。
- Node 测试浏览器模块时出现 `MODULE_TYPELESS_PACKAGE_JSON` 警告，不等于浏览器失败。
- 单元测试通过不等于 Cloudflare、Caddy、Tailscale、上游线路或 iPhone 通过。
- 有 Playwright/Chromium 时单独运行 `node test/browse-browser.test.js`、`node test/ux-browser.test.js`。另可用 `node test/browse-browser.test.js --webkit` 验证交互及断源冷启动。旧外壳升级和双版本对比用受信的旧版静态目录，步骤及指标定义见 [体验评估](docs/ux-review-2026-12-23.md)。不依赖线上账号，不并入无浏览器依赖的 `npm test`。

前端最低回归矩阵：

- 手机竖屏约 `390×844`；矮屏/横屏约 `667×300` 或真实 iPhone 横屏。
- 首页、搜索、分类、周榜、详情、阅读、收藏、历史、下载、设置、高级功能。
- 页面 `scrollWidth === clientWidth`，局部横向区域除外。
- 控制台无未处理错误；离开路由后无继续增长的请求和监听器。
- 门禁、应用锁和空搜索页的活动焦点不是可编辑控件。
- 清理旧 SW/缓存后验证一次，再验证升级保留缓存的路径。

生产最低验收：

- 容器 `running/healthy`、`RestartCount=0`、`OOMKilled=false`。
- 运行用户 `1000:1000`、只读根文件系统、能力已移除。
- `/app/data` 实际绑定到新生产目录，迁移前后 inode/权限符合预期。
- `GET|HEAD /healthz` 在后端和公网均为 `200`。
- 授权后的 `/api/config`、`/api/home`、`/api/album`、`/api/chapter` 返回结构有效。
- 封面与正文 `/api/img` 返回安全图片 MIME。
- 生产静态资产 SHA 与本次 Release 一致，Service Worker 缓存版本已切换。
- 新容器日志无持续 5xx、重启或 OOM。

`/healthz` 只证明 Node 进程可响应，不检查数据可写、上游可用或完整业务链，因此不能作为唯一发布判据。

## 11. 已知高优先级技术债

修改前必须重新验证当前运行态，避免把已修问题重复引入：

### 性能与前端

- 阅读器已先渲染已就绪的章节图片、详情元数据（标题/封面/章节抽屉）由并行请求后台补齐，慢详情不再阻塞首图；该行为有测试锁定，修改启动顺序前先复现回归。
- 首页已延迟挂载远端推荐条；仍需关注完整滚动后的累计节点。支持 IntersectionObserver 的浏览器中，懒加载封面和头像共用 5 个并发槽位，视口内优先。离开预加载范围 200ms 且有其他图片排队时撤回在途请求；重试等待不占槽位。
- `advanced.js`（含应用锁）仍静态导入，拆分应用锁需单独设计。启动依赖由静态模块图生成，不凭旧版模块数量推算当前传输量。
- 长章节滚动定位和锚点按纵向槽位二分查找，滚动期间仅换页时更新预取窗口。仍需关注首次创建大量占位节点的成本；若改为多列排版，需要重新验证槽位顺序假设。
- 超过单张 Canvas 上限的超长条漫当前会保护性拒绝，尚未实现分块重排和分块展示。
- 下载队列启动会恢复 `queued` 调度，获取章节锁后重读 IndexedDB 防止重跑/复活其他标签已完成或删除的任务；worker 全部停止后才释放锁。已有隔离运行态回归，真实浏览器冻结/解冻和不支持 Web Locks 的降级协调仍待验证。

### 后端与安全

- API Host 已有进程内失败冷却和健康排序；凭证 Origin 或会话选定线路有优先级约束。评估慢请求时先按真实阅读/预热和缓存状态拆分，不能为提速跨 Origin 携带凭证或重放非幂等操作。
- 图片代理对超时/DNS/429/5xx 做线路熔断而非资源负缓存，封面 single-flight。首块通常等 8 秒；仅首跳且存在近 5 分钟连续两次成功、延迟/失败加权得分 <2500 ms 的健康备线才缩到 4.5 秒。已发出正文后不能再换线。客户端取消或下游写超时不计线路失败，打分扣除写背压。每 5 分钟非空窗口输出 `[image-stats]`（含非缓存成功请求端到端 p50/p90/p99、TTFB/读/写等待 p90、复用数、错误分类、熔断线路数）。
- 普通上游 API 缺少统一并发准入；图片、AI 和搜索已有独立上限。
- 进站口令与站长口令已区分，留言板管理与全站运维共用站长口令；向非互信用户开放前仍需评估 AI 配额。
- `/healthz` 不是 readiness；生产数据不可写或上游全挂时仍可能显示 healthy。

### 运维

- 生产 `data/` 是唯一状态，必须建立加密备份、保留策略和恢复演练。
- 入口 Caddy 配置在另一台主机，尚未成为本仓库可复放的部署声明；排障时要单独保留入口证据。
- 图片慢请求结合 DNS、connect、TLS、TTFB、`read_ms`、`drain_ms`、`reused_socket` 和入口耗时判断；下游可包含代理和隧道，不能直接归因于读者网络。TTFB 包含连接阶段，不能将所有分段简单相加。
- 静态资源已按内容哈希版本化（import map + `?v=`）并对版本化 URL 返回 immutable；仍不能在 Cloudflare 上强行缓存未版本化模块或入口 HTML。
- Cloudflare 的浏览器缓存 TTL（4 小时）会把非 `no-store` 的静态响应改写为 `max-age=14400`；需要禁止浏览器缓存的静态响应必须用 `no-store`，不能只写 `no-cache`（版本不匹配的 `?v=` 已按此处理，2026-10-19）。

## 12. 明确禁止的操作

- 禁止把旧生产路径 `/srv/jm-web` 写回部署脚本或 `.env`。
- 禁止直接编辑 `/home/shixian/project/jm-web/current`。
- 禁止使用本地 `data/`、候选数据或空目录覆盖生产 `data/`。
- 禁止对非幂等 POST 进行不确定状态下的自动重放。
- 禁止为绕过线路故障关闭 TLS、SSRF、DNS、Origin Cookie 或响应大小检查。
- 禁止在启动、窗口聚焦或页面可见时被动读取剪贴板。
- 禁止新增静态文件却不更新 Service Worker 清单和测试。
- 禁止只看到 `healthz=200` 就宣布发布成功。
- 禁止在带真实 Cookie 的 QA 临时目录缺少 `umask 077` 和正确的 EXIT 清理。
- 禁止将生产密码、Cookie、`.secret`、Session 或内部凭据提交到 GitHub。

## 13. 文档维护

出现以下变化时必须同步更新本文：

- 生产根目录、域名、入口拓扑或 Compose 调用方式变化；
- 新增核心模块、持久化文件或浏览器存储；
- 鉴权、管理员边界、Cookie 或 CSRF 方案变化；
- 发布制品白名单、候选验证或回滚流程变化；
- 已知技术债完成整改并通过生产验收。
