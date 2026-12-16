# custom 分支定制边界

最后核对：2026-12-14（CalDAV 服务端已与客户端数据/同步解耦；上游 v2.99.0 同步记录见 UPSTREAM-SYNC.md）。本文根据定制分支的开发记录、提交历史
和当前代码整理，目的是上游同步时防止把定制功能当成普通文件差异而覆盖掉。

## 分支和版本约定

- `main` 只跟随 `upstream/main`，不放定制提交。
- `custom` 是实际开发、部署和发布分支。
- 同步上游时从 `custom` 创建临时集成分支，逐个判断上游提交实现的功能；独立功能可以
  cherry-pick，耦合功能必须手动移植，最后 fast-forward 合回 `custom`。
- 不能整条 rebase、整文件选择 `ours/theirs`，也不能因为文件同名就覆盖。
- 版本号按 [`UPSTREAM-SYNC.md`](UPSTREAM-SYNC.md) 处理：`package.json`、根部
  `package-lock.json` 两个版本字段、`public/sw.js` 和当前发布元数据保持一致。
- 数据库 migration 只追加，不改写已发布的 migration 编号或历史行为。
- 日常主路径是 Yuvomi 自有 Todo 和 Calendar；Microsoft、Outlook、ICS 和通知渠道等
  外部同步属于可选的备用能力，不能影响本地 Todo/Calendar 的正常使用。

## 必须保留的定制功能

### 任务列表

- 任务页现在以 `public/pages/tasks/index.ts` 为唯一入口，目录内的 typed modules 是实现边界；旧的
  `public/pages/tasks.js` 已移除。同步时必须在目录内保留任务列表导航/排序、搜索深链、Microsoft/CalDAV
  目标、绝对提醒墙上时间以及共享任务详情行为，不能把这些定制语义留在旧文件或折回上游单文件版本。
- 任务列表是持久化的一等对象，层级是“全部 → 来源 → 具体列表”；只有一个全局“全部”，
  不要为每个来源再造一个“全部”。选择来源后可以重置为该来源的所有任务。
- 本地、CalDAV、Microsoft To Do 等来源保留各自的列表身份；列表的启用选择、来源/列表
  顺序和字母排序状态必须持久化。桌面端支持拖动分隔线，移动端使用来源和列表两层选择。
- 列表目录和任务计数沿用统一的任务读取权限，墙面显示不能计入私有任务。目录加载失败时
  任务仍可使用，但来源区域必须显示错误和重试入口，保留当前列表选择，不能静默显示成
  “只有本地”或清空来源；重试成功后恢复原有的来源、列表和排序。
- 批量编辑支持全选；列表删除是批量操作，执行前必须先解除该列表的同步，确认后才清理
  列表中的任务及其子任务、提醒和关联数据。
- 未选择的远端列表不能在刷新或全量同步时被默认重新勾选，也不能因为登录就自动拉取任务；
  Microsoft 连接阶段只加载列表和日历，用户保存选择后才同步。
- 只允许删除具体任务列表；“全部”、来源和虚拟“本地”不能删除。删除列表前逐项检查
  列表内任务是否都允许当前用户删除，混合列表只要有一项不允许就拒绝。实际删除要清理
  任务、子任务、提醒及关联数据，不能依赖 `ON DELETE SET NULL` 把任务变成“本地任务”。

### Microsoft To Do

- 使用任务列表映射、持久化启用选择、增量同步和明确的全量同步；设置中的手动同步按钮
  固定标注为“全量更新”。连接账户不触发耗时的自动全量同步。完成状态、标题、描述、
  日期、提醒等普通字段可以双向同步。
- Microsoft 的优先级语义以星标/重要为准：Yuvomi 的 `urgent`/`high` 映射为 Microsoft
  的重要，其他级别映射为普通；从 Microsoft 导入时重要才是 `high`，未标记不伪造
  `medium`/`low`。
- 提醒时间按 Yuvomi 的家庭/显示时区转换，不能把本地墙上时间直接当 UTC，也不能把
  UTC 值重复转换。重复任务由 Microsoft 生成下一实例；Yuvomi 不本地复制一份。
- 已存在的 Microsoft 重复任务更新时不发送 `recurrence`，避免 Graph 的 PATCH 限制；
  这不禁止标题、描述、日期、提醒和完成状态更新。重复规则的修改/取消仍由 Microsoft
  端负责，直到同步协议另行解决。
- 完成 Microsoft 重复任务时，若本地提醒时间已经过去，完成前的任务字段更新不得重新
  发送该过期提醒，以免阻断完成动作和下一实例生成；未来提醒仍正常双向同步，普通编辑
  和用户明确关闭提醒仍沿用现有同步语义。
- Microsoft `steps`/`checklistItems` 不映射为 Yuvomi 子任务。Yuvomi 子任务是真实任务，
  有独立 ID、可见性、权限和父子关系；To Do step 没有这些语义。
- Yuvomi 任务描述中的 Markdown `- [ ]` 清单是另一项原生能力：清单项可以直接点击，
  并回写描述（包括现有可同步的描述字段）；它不能被当作 Microsoft step 的兼容层，
  也不能在同步时删除。

### 日历和订阅

- 日历侧栏按持久化来源目录展示，不依赖当前月份或周内是否有事件；管理员还可查看
  已启用但尚无事件的同步日历。成员的事件可见性和私有订阅边界继续由服务端执行。
  Google、Outlook、CalDAV/iCloud 和 ICS 显示来源标识；“管理日历”可设置同步来源的
  本地名称、颜色并恢复原始设置。覆盖值单独存于 `sync_config.calendar_display:<source-key>`，
  不改写 Provider 元数据、不进入出站同步，后续刷新或同步不能覆盖这些本地显示设置。
- Outlook 日历是双向同步；连接后先加载日历，用户选择后才导入。默认只回溯六个月，
  也支持绝对起始日期；双方同时修改必须进入冲突选择，不能静默覆盖。
- 本地新建事件或刚设置 CalDAV/Google 同步目标后，保存响应返回后立即触发一次通用出站
  尝试；Outlook 仍走自己的出站队列，Apple/iCloud 仍按其默认可写日历选择上传。失败只
  保留待同步状态，不能阻塞本地保存。
- 中国农历显示是个人偏好 `calendar_show_lunar`：地区为 `zh-CN` 或界面语言为中文时，
  在个人设置中提供开关，并在首页日期和日历各视图显示。计算使用浏览器自带的
  `Intl/ICU`，不联网、不新增依赖；浏览器不支持中国农历时隐藏该选项并继续显示公历。
- 中国大陆法定节假日使用镜像内置的年度国务院办公厅安排（`server/services/china-holidays.js`），
  复用现有 `holiday_cache`，节假日数据本身不依赖运行时网络；不为节假日创建第二套数据源，
  只发布已经核实的年份，未覆盖的未来年份不猜测，调休工作日保留为后续扩展数据，不误显示
  为休假。内置数据版本必须进入同步 scope，镜像升级新增年度数据后不能继续被旧的 30 天节流
  阻挡；OpenHolidays 暂时不可用时，国家列表须标记为部分结果，并保留当前已配置的国家、地区
  和分组，不能因发现请求失败而静默清空配置。
- 日历事件默认值位于个人设置 `/settings/personal/calendar`，不是“默认分配人”的替代品：
  首次未配置时默认事件提醒为开始前 15 分钟，支持 30 分钟及其他现有选项，清空后表示
  明确关闭默认提醒；全天事件没有远程提醒时按个人设置的时间（默认当天 09:00）生成，
  不按午夜减分钟数。提醒先归事件创建者，分配成员继续通过现有 fan-out 获得提醒，
  不因提醒自动广播给整个家庭。
- 本地创建、Provider 导入和旧数据校准使用同一套提醒规则：远程明确提醒优先，没有远程
  提醒才补个人默认值；用户删除某事件的全部提醒会记录事件级抑制，后续入站同步不得
  静默补回，重新添加提醒才解除抑制。无论提醒来自远程还是个人默认值，只有触发时间仍
  在未来时才允许自动创建；同步窗口中的历史事件不能把已过期提醒重新变成待发送通知。
  已有未来事件只在一次版本化校准中补提醒。
- Provider 设置页 `/settings/sync/calendar` 的用户可见名称是“Provider 同步”，其中
  分为 Provider 账户（Google、Microsoft/Outlook、CalDAV/iCloud）、日历选择/读写/同步、
  以及 Microsoft To Do 和 CalDAV VTODO 任务/提醒列表。CalDAV 日历和 VTODO 区域连续显示，
  “更多提供商”放在页面最后；其中已有配置的 Provider 默认展开，Provider 标题只显示
  Google、Outlook、Apple 或 CalDAV。VTODO 列表提醒不是日历事件提醒；
  旧 `/settings/sync/reminders` 路径只重定向到 Provider 页面。ICS/WebCal 订阅仍在个人
  日历订阅页，严格只读，只解析 `VALARM`，没有 `VALARM` 时仅本地补默认提醒，绝不入出站队列。
- Outlook 只支持一个远程提醒，因此本地多条提醒保留在 Yuvomi，回写最早触发的一条，并
  将提醒纳入内容哈希/冲突判断；Google 导入 `overrides` 或日历默认提醒并按 overrides
  回写；CalDAV/Apple 读写 `VALARM`。可写 Provider 的本地默认补全会进入既有出站同步，
  ICS 永不回写。
- 日历时间遵循 Yuvomi 家庭时区。日期/时间字段区分墙上时间和带时区的瞬时值，不能
  通过浏览器或服务器的 UTC 默认值随意换算。
- ICS 订阅事件的“来源日历”和“同步目标”是两个概念：事件来源显示订阅名称，目标
  可以是“仅本地保存”。订阅颜色默认用于事件显示，用户明确修改事件颜色后才覆盖；
  订阅颜色为空时继续使用已有事件/继承回退逻辑。
- 日历视图同时显示任务的截止时间和提醒时间；议程视图将同一天的事件和任务放在同一
  列表中按时间排序，没有时间的项目按全天项目处理。只有提醒没有截止日期的任务也要
  按提醒日期出现。提醒存储格式是兼容历史的 UTC 无 `Z` 字符串，读取时必须先按 UTC
  解析，再转换到显示时区。

### 通知渠道

- Pusher 的提醒和即时通知（包括个人与家庭渠道）将 `remindAt`、`sentAt` 按家庭设置的时区
  转成可读时间；为空的可选字段不输出空行。只有配置了可信的 `BASE_URL` 才输出绝对的
  Yuvomi 链接，否则省略链接。通用 Webhook 继续保留原始 JSON、UTC 时间和相对路径契约。

- 通知分个人和家庭两层：普通用户使用个人 Webhook/Pusher，管理员可以管理家庭 Webhook/
  Pusher；不要把家庭通知管理误放到普通用户界面，也不要把两层合并成一个配置。
- 两层都支持可配置模板和测试发送。模板可包含任务/事件标题、描述、开始/截止日期与
  时间、提醒时间、状态、分类、内容和 Yuvomi 链接；空字段不要输出时区或伪造值。
- Health 药物提醒即使药物对家庭可见，也只发送给收件人自己的个人渠道；家庭渠道不得
  接收 Health 内容。普通通知仍按各自的家庭/个人配置和可见性规则发送。
- Pusher 的默认模板应至少按通知条目、内容、时间和备注组织信息，并使用清晰的 emoji；
  详细字段和可复制的个人/家庭示例以 [`notification-webhooks.md`](notification-webhooks.md)
  为准。
- 个人模板和家庭模板保持同一套字段语义，但配置对象、权限和接收范围独立；管理员自行
  同时启用两层时可能收到两条，这是配置选择，不应偷偷覆盖个人设置。

### 资产

- 资产页面是内置功能，不是需要单独挂载的第三方容器或手动复制的模块。它复用 Inventory
  和现有 API，不创建第二套资产数据库，也不直接读写 `yuvomi.db`。
- 资产分个人资产和家庭资产：个人可管理自己的资产并按可见性共享，家庭资产由管理员
  管理并可指定可见范围；资产分组支持管理，内置分组、删除确认和相关文案必须遵循当前
  语言；资产分组、状态、购买/出售日期和价格、目标使用天数都属于定制数据模型。
- 新增/编辑资产默认沿用上次使用的资产类型和可见性，不强制回到家庭资产。资产成本实时
  计算，不把 `days_used` 或日均成本写入数据库；总览可在“当前日均成本”和“目标日均成本”
  间切换，并支持多个总览主题。
- 图片搜索在资产名称旁的弹窗中完成，默认使用资产名称搜索；名称覆盖输入框默认折叠，
  可选择 Google、DuckDuckGo、Brave、Openverse 等来源。不能把联网搜图做成依赖独立服务
  或要求每台新机器手动拷贝模块。
- 资产购买日期输入必须稳定支持包括 2025 在内的四位年份。首页概览可以显示资产摘要，
  并可在概览模块选择器中启用资产模块；资产模块沿用 Yuvomi 的主题、深色模式、响应式
  布局和现有 Inventory 图片/分类能力。

### 界面、时区和数据契约

- 任务桌面端固定头部槽位，来源和列表区域可调整宽度；移动端来源与列表分行，来源可
  横向选择，列表再选择。搜索弹层重新打开时，已有文字的光标必须放在末尾且不能拉起
  键盘后立即失焦。
- 任务桌面端显示“来源”，移除无实际用途的“显示计划中”控件；同一来源只有一个账户时
  隐藏账户名。任务默认显示“待处理”，筛选器、来源、列表、历史/看板/列表视图的槽位
  不能在不同视图间跳动；任务标题和描述要允许换行。
- 任务列表默认包含尚未开始的任务，避免苹果写入未来 `DTSTART` 后任务在列表消失、
  日程视图却仍存在。保留筛选面板中用户主动隐藏未来任务的选择；重置筛选恢复显示，
  隐藏时计入筛选数量。不修改来源日期、重复规则、API 或首页的筛选默认值。
- 移动端任务的搜索入口与标签/筛选区域紧凑排列，不单独占一整行；来源和列表分行显示，
  来源可横向选择，列表下拉项直接提供删除入口。历史任务卡片必须正常横向展开，不能把
  标题、时间或账户字段逐字竖排成半屏卡片。
- 日历和资产页的桌面、移动端头部都遵循固定槽位：模块图标只由 Shell 显示一次。日历
  搜索入口在移动端标题行右侧，日期导航和视图切换保持独立位置，不让搜索单独占一行。
  资产移动端的模块图标与“资产”标题同一行，搜索使用标题行右侧图标；桌面端使用统一
  的横向搜索框。资产总览卡的指标切换和主题入口固定在卡片标题行，不能因移动端竖排而
  掉到指标下方。
- 首页布局中第一个模块是概览、第二个模块是搜索；概览的可选模块中包含资产摘要。
- 所有定制新增字段都必须通过现有 `/api/v1` 合约、权限和可见性规则处理；不能为了
  前端方便绕过权限或直接访问数据库。

### 原生 Radicale CalDAV / CardDAV 服务端（2026-12-15）

- 2026-12-16：公开挂载由原生 Radicale 的 `X-Script-Name: /dav` 处理，代理覆盖客户端
  传入值，不再正则重写响应 XML；REPORT 的 href 和 MOVE 的 Destination 保留公开前缀。
  对实际日志中苹果发来的 `/user-<正整数>/...` 无前缀请求，使用同一认证、限流、原生权限
  和恢复门禁代理，不做丢失上传正文的跳转，不新增集合或数据桥接；响应统一使用 `/dav/`。
- Provider 账户卡片的“立即同步”同时触发现有 VEVENT 与 VTODO 同步入口，并等待两者结束；
  一路请求失败不阻止另一路启动，不再只刷新事件却让任务等下一次定时同步。
- 2026-12-16：Provider 任务列表设置每次加载重新发现，其他调用的发现缓存最多一分钟；
  发现结果明确区分当前集合和已失效的旧选择，后者禁用操作。同步发现旧集合缺失时使缓存
  失效。新集合仍需手动选择，不按同名自动绑定，不删除旧任务。DAV 写操作和失败请求
  仅记录方法、客户端类型、状态码和耗时，供苹果上传问题追踪，不记录路径、凭据或正文。

- 服务端是后台功能，设置位于 `/settings/admin/caldav-server`，与客户端“日历同步”分开。
- 服务端默认零集合；不预建 `Yuvomi Tasks`，不暴露应用本地日历/任务。
  `MKCALENDAR`、对象读写、MOVE、DELETE 只操作原生 Radicale 数据目录。
- 活跃对象路径使用 Radicale 原生 `multifilesystem`，不再使用自写 Python 存储或 Node
  对象存储；标准校验、ETag、锁、增量令牌均归 Radicale。管理页通过 DAV 操作原生集合。
  旧 `caldav-server-store.js` 仅保留旧任务历史/例外兼容，禁止重新接回服务端。
  共享的是登录账户，不是应用任务/日历模型或模块开关。
- 客户端必须手动添加普通 CalDAV Provider、自己命名来源、勾选列表后同步；连接本站也没有特殊路径。
  CalDAV 任务来源显示账户自定义名称，不强行使用服务端品牌或固定 Provider 名称。
- 客户端允许连接认证成功的空 CalDAV 账户；空集合不是认证失败，也不能触发默认列表创建。
- 迁移 306 仅将明确由 CalDAV 客户端创建的旧集合、ICS 快照和授权复制到独立存储；
  不复制应用默认日历，不删除旧应用数据，也不保留运行时双写/投影。
- `/dav/` 同时承载 CalDAV/CardDAV；原生目录默认为数据库旁 `radicale/`（Docker:
  `/data/radicale`），必须单独纳入卷备份，应用数据库备份不含它，也不提供其静态加密。
  迁移 307 仅添加授权元数据，不清理/迁移旧对象。不按客户端名称改写重复或日期语义。
- 不可安全映射的外部重复任务在客户端明确显示原 RRULE 和只读提示；保存其他字段不
  提交隐式“无重复”，不把整个系列错误完成。标准格式保留与客户端算法支持是两回事。

<details>
<summary>隔离前实现记录（历史，不是当前产品契约）</summary>

- 定制分支提供可选的 Yuvomi 原生 CalDAV/VTODO 服务端。协议层复用 Radicale 3.9.2，Node
  进程仍是 SQLite 的唯一所有者；Radicale 只能通过回环地址和每次进程启动生成的内部密钥
  访问 Node 存储适配器。默认关闭，必须启用 `caldav_server_settings` 后才接受客户端连接。
- 管理员从设置页的“原生 CalDAV 服务端”开关即时启停服务；设置持久保存在数据库，应用重启
  后继续生效，无需部署环境变量。页面显示客户端地址和当前账户用户名；客户端默认直接
  使用现有 Yuvomi 用户名和登录密码。普通成员可以管理授权集合，但不能修改全局服务开关。
- 日历集合来自本地日历，提醒事项集合提供 Yuvomi 本地任务；可见性继续使用现有
  `personReader`/`readerVisibleWhere`/`taskVisibleWhere`，不能用“登录即全家可见”替代行权限。
  外部 Google/Outlook/其他 CalDAV 订阅不被偷偷改成可写本地集合。
- CalDAV Basic 认证复用现有用户密码哈希及账户登录资格，不新建用户名或重复保存密码。
  账户改密、停用和服务关闭会在后续请求中生效；先前已签发的独立应用凭据仅作为旧客户端
  兼容保留。DAV 请求仍走 `/dav/`，不接受主 API token；不记录 Authorization 或密码。
- DAV 同时执行现有 calendar/tasks 模块权限和集合/条目权限；集合写授权不得绕过模块只读
  或禁用，分账访客及展示设备不得进入。公网须使用 HTTPS，Basic 认证不执行网页二次验证。
- `/.well-known/caldav` 的发现重定向必须覆盖 `PROPFIND`，不能只处理浏览器 GET。
  客户端创建的空 VTODO 列表直接进入本地任务列表，无需 Provider 自连接。集合管理默认只展示
  名称和带标签的数量，编辑按需展开；默认任务集合没有可修改的名称，不显示无效编辑框。
- VEVENT/VTODO 的 PUT 先经过 Radicale 的 RFC 校验，再由 Node 解析并更新本地模型。服务端
  保存完整原始 ICS，只用 `patchICSEvent`/`patchICSTodo` 替换 Yuvomi 管理的字段，保留参加者、
  扩展属性、未知提醒和供应商字段。VEVENT 的系列主项与 `RECURRENCE-ID` 例外作为一个
  多组件对象保存，并映射到 Yuvomi 的 occurrence override；VEVENT 的 `RDATE` 支持 DATE、
  DATE-TIME 和绝对结束时间的 PERIOD，展开为 `RRULE ∪ DTSTART/RDATE − EXDATE`，并在
  round-trip 中保留；PERIOD duration 因无法安全表示 DST/事件时长而明确报错。VTODO 的
  `RELATED-TO` 映射为子任务关系，未知父 UID 仍保留；VTODO 的 `RECURRENCE-ID`/`EXDATE`/
  `RDATE` 组合会作为完整 VTODO 对象 round-trip；只提交单个 `RECURRENCE-ID` 时按 ETag
  合并回原对象。主项 RRULE 仍映射到本地任务，例外组件保留在原始 ICS 快照中，不能静默
  丢弃；native VTODO 例外还会写入独立的 occurrence 投影表。
  `DTSTART` 按 wire 上的 DATE/`TZID` 日历日期映射到任务的本地 `start_date`，不能先按家庭时区
  转换瞬时值再取日期；客户端已有的时间/`TZID` 表示在开始日未改变时保留。native VTODO 的
  生成 occurrence 以 `DTSTART` 作为 recurrence identity，缺少 `DTSTART` 时才用 `DUE`，并
  保留客户端省略或分离的开始边界。`DUE` 的带时限值仍按家庭时区映射为 Yuvomi 墙上时间。
  同一 `TZID`（或两个 floating 值）的重复 VTODO 按 DTSTART 到 DUE 的墙上时长展开，跨夏令时
  不漂移；UTC/混合时区则保持绝对时长语义。没有本地 `DURATION` 列时，未带 `DUE` 的
  `DURATION` 原样保留，带 `DUE` 的本地回写会移除互斥的 `DURATION`。
  VEVENT/VTODO 的 `ACTION:DISPLAY` `VALARM` 会同步到 Yuvomi 提醒：绝对触发时间和相对
  `START`/`END`（无 `DTSTART` 时 `START` 回退到 `DUE`，`END` 以 `DUE` 为锚点）统一落成绝对
  UTC 时间；`REPEAT`/`DURATION` 展开后最多保留五条。非 `DISPLAY` alarm、未知参数和供应商属性仍由原始 ICS 保留。用户通过
  Yuvomi 提醒接口明确改动提醒时，才把本地提醒回写为绝对 UTC `DISPLAY` alarm；普通标题、日期
  或状态编辑保留远端已有的相对/参数化 alarm。入站刷新和成功出站会清除这个显式修改标记，native
  VTODO 只重建本地快照，外部 CalDAV VTODO 还会进入既有出站队列。
  native VTODO 例外通过 `/api/v1/tasks/:id/occurrences` 读取、通过带 `If-Match` 的 PATCH 编辑，保留未知属性和
  VALARM。该 API 默认只编辑/返回已有显式例外；传入 `include_generated=true` 以及不超过 366 天的
  `from`/`to` 日期窗口时，还会只读返回 `RRULE ∪ RDATE − EXDATE` 的生成 occurrence，显式例外
  优先，生成行不落库；对有效生成 identity 的带 ETag PATCH 会将其物化为显式例外。它已接入
  任务详情的显式例外编辑：编辑带当前 ETag，生成 occurrence 会先物化为显式例外，且不
  修改 master 的 RRULE/RDATE；界面显示当前状态和完成时间，API 同时返回逐 occurrence 的
  `completion_history`，重开不会删除历史。
  Yuvomi 本地任务 UI 完成 native 重复 VTODO 时，已完成的旧行保留为本地历史，开放的后续行接管原来的
  UID、href、客户端扩展属性和显式例外投影，因此不会在 CalDAV 集合里凭空生成第二个系列 UID。非法 UID、
  多个 master、没有 RRULE/RDATE 的例外组合返回明确错误。
  RDATE-only 事件允许单 occurrence 例外/删除；日历 UI 的“本次及以后”截断或分割在有限集合
  successor 模型完成前返回 `rdate_series_mutation_unsupported`，避免生成错误的 RRULE。
- 客户端差异只进入版本化的 `caldav-client-profiles.js` 注册表；Apple Calendar/Reminders、
  Thunderbird、eM Client、DAVx⁵、Tasks.org、jtx Board、Dida/TickTick、飞书和其他 Android
  客户端不能改变 RFC 规则本身。按年/隔年重复、时区、例外、VALARM、VTODO 完成状态必须先
  有真实请求样本和兼容性测试再增加分叉。Radicale 传到 Node 的 profile 已在权限、集合、
  对象读写、MOVE、DELETE 和 sync-token 入口统一归一化；registry version 不匹配时降级为
  `generic`。当前表示策略对所有 profile 保留客户端 wire 字段和未知属性，注册 profile
  本身不会启用语义分叉。
- 当前已支持通过 MKCALENDAR 创建本地 VEVENT/VTODO 集合，并通过原生 MOVE 在兼容集合间
  改名/移动对象；客户端路径与数据库 ID 由迁移
  295 的映射表隔离，迁移 297 记录逐 occurrence 完成历史，PROPPATCH 可更新集合显示名和
  VEVENT 颜色。原生 `DELETE` 支持删除
  客户端创建的本地集合：默认日历和默认提醒集合受保护；日历删除会把事件回到默认日历并
  迁移快照，提醒列表删除会清理任务、提醒和快照。默认集合的 CalDAV 写入已复用 Yuvomi
  的现有权限：日历遵循创建者/分配关系与 `calendar_edit_others`，提醒遵循行可见性和锁定规则；
  客户端创建集合已经支持逐成员 `read`/`write` 授权；集合创建、显示元数据修改、ACL 替换和删除
  会进入管理员可读的元数据审计，审计不保存凭据、原始 ICS 或任务正文。native 重复任务的本地完成接管、逐 occurrence 完成历史、VTODO 例外的协议 round-trip、服务端 occurrence
  投影、有限窗口的生成 occurrence 读取及受 ETag 保护的 API 已支持。本地日历和提醒列表可以由客户端读取、订阅、写入和移动；HTTP focused compatibility test 还覆盖
  VEVENT/VTODO 的 `calendar-multiget`、无日期 VTODO 的 `time-range` 查询、ETag 条件写入和公网 href 重写。VEVENT RDATE 的客户端差异、共享权限、Feishu
  双向镜像及多客户端分叉，必须追加迁移和 focused compatibility tests，并更新
  `docs/CALDAV-SERVER.md`。
- 应用层现提供 `GET /api/v1/caldav-server/collections`，返回当前账户可见的本地
  VEVENT/VTODO 集合、客户端路径、默认标记、归属、管理能力、访问级别和按行权限计算的对象数；响应不
  暴露 Radicale/Node 内部 collection key。它是集合管理 UI、共享权限矩阵和管理员审计
  的稳定读取入口。设置页的原生 CalDAV 集合区已经使用该入口，按客户端路径展示 VEVENT/VTODO，
  并提供显示名、日历颜色和集合删除操作。客户端创建的集合默认由创建者/管理员管理；其他成员只有
  在显式 ACL 授权后才会发现集合，`read` 授权只读、`write` 授权允许对象写入/移动/删除，且
  对象仍按行权限过滤。默认集合保持家庭共享写入语义，并复用现有日历/任务权限；
  `GET/PUT /api/v1/caldav-server/collections/{href}/access` 和
  `PATCH/DELETE /api/v1/caldav-server/collections/{href}` 已提供
受同一权限边界保护的显示元数据管理和集合删除，前端可以只依赖客户端路径，不依赖内部 key。
  管理员可通过 `GET /api/v1/caldav-server/audit` 分页查看集合管理审计；响应只含操作者、集合路径、
  操作和授权摘要，不含密码、Authorization、原始 ICS 或任务正文。

</details>

## 高风险文件和区域

上游同步时至少逐项检查下列路径的语义，不得整文件替换：

- `server/routes/tasks.js`、任务列表相关服务、`server/services/microsoft-todo.js`、
  `public/pages/tasks/`、`public/styles/tasks.css`；
- `public/pages/subscriptions/`、预算订阅路由和 `public/styles/subscriptions.css`；
- `server/routes/calendar/`、`server/services/outlook-calendar.js`、ICS 订阅服务、
  `public/pages/calendar.js`、`public/utils/event-color.js`、日历样式；
- `server/routes/notifications.js`、通知服务/provider、通知设置页、模板文档和所有
  本地化文案；
- Inventory/asset 相关页面、路由、服务、dashboard widget 和迁移；
- `public/router.js`、`public/nav-icons.js`、`public/pages/dashboard.js`、dashboard widget；
- `server/db.js`、schema/migrations、`package.json`、`package-lock.json`、`public/sw.js`。

## 上游同步前后的检查

1. 先确认工作区没有未提交修改会被覆盖，确认 `main`、`custom` 和 `upstream/main` 的
   拓扑；更新 `main` 只能 fast-forward 到 `upstream/main`。
2. 对每个上游提交写清楚它实现的功能、与 custom 的重叠点、是否能组合，以及采用、手动
   移植或跳过的原因。只有同一语义功能才适用“以上游为准”。
3. 检查 migration、API 字段、权限/可见性、同步身份、冲突策略、时区和移动/桌面布局；
   文件冲突不是解决方案。
4. 运行受影响模块测试和基础测试，至少检查 `git diff --check`、完整集成分支 diff、
   提交历史、工作区状态和版本号。
5. 明确确认 Microsoft To Do、Outlook/ICS 日历、任务列表、通知渠道、资产和首页 widget
   都仍然存在，再 fast-forward 合并临时集成分支到 `custom`。

## 相关文档

- 上游同步流程：[UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)
- 完整数据模型和功能说明：[SPEC.md](SPEC.md)
- 通知字段和模板：[notification-webhooks.md](notification-webhooks.md)
- 资产实现边界：[asset-cost.md](asset-cost.md)
