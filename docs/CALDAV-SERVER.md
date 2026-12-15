# Yuvomi 原生 Radicale CalDAV / CardDAV 服务端

## 当前实现（2026-12-15）

- Radicale 使用自带 `multifilesystem` 存储，负责 ICS/vCard、校验、ETag、锁、MOVE、
  删除与持久化增量同步。已删除自写 Python 存储桥接及 Node `caldav-dav-store.ts`，
  Node 内部端点只保留身份/权限检查，不接收对象正文。
- `/dav/` 同时提供 CalDAV（VEVENT/VTODO）和 CardDAV（VCARD）；两种 well-known
  发现入口均指向它。默认零集合，不生成默认任务列表，也不投影应用数据。
- 身份仍使用 Yuvomi 登录账户；回环代理和认证插件以进程秘密防止伪造身份。集合授权
  只使用迁移 307 的 `dav_native_access`，不参与对象存储或重复计算。管理页通过标准
  DAV 请求读取/修改原生集合，支持通讯录，不直接读写对象文件或 SQL 快照。
  共享可写授权使用 Radicale 原生 `rwdol`：允许对象读写，禁止共享成员删除、整集合覆盖
  或修改集合属性；集合所有者保留管理权限，不需要另写对象存储或补丁引擎。
- 原生目录默认是数据库旁的 `radicale/`，Docker 默认 `/data/radicale`；可通过
  `YUVOMI_DAV_STORAGE_DIR` 指定绝对持久化路径。文件权限使用 umask 0077。
  原生文件不在应用 `.db` 备份内，也不继承 SQLCipher 加密；必须把该目录纳入数据卷备份。
- 切换不会自动把旧 SQL 快照或应用任务/日历导出到原生存储。已发布迁移与旧数据表
  不改写、不自动清空；生产清理必须单独核实、备份并按用户授权执行。
- 客户端兼容以原生行为和实际样本为基线，不按 User-Agent 改写 RRULE、DTSTART、
  DUE 或提醒。VALARM 独立 UID 是标准属性，不再由 Node 的整文件 UID 扫描误拒。
  完整 PUT 和 412 冲突交给 Radicale，不静默把两个客户端的修改拼成一个对象。
- 普通 CalDAV/CardDAV 连接检查均接受已认证的零集合账户，不拒绝新部署服务端，
  也不为通过检查而创建默认日历、任务列表或通讯录。
- Yuvomi 客户端仍手动配置普通 Provider、命名来源并选择集合。无法安全映射到本地
  完成算法的外部重复任务保留原 RRULE、显示只读规则，不把它显示/保存成“无重复”。
  开始日遵循原 DTSTART 日期，截止时刻按家庭时区显示；不承诺两个不同时区的 UI
  数字相同。原生存储不会替客户端实现所有重复任务完成策略。
- Provider 导入时，`RECURRENCE-ID` 例外不能覆盖主任务的日期、标题或状态；只有例外的
  响应也不能把既有主任务清掉或成为不完整的回写正文。简单每日系列完成后推进主任务，
  保留外部 RRULE 与提醒；含复杂例外等不支持系列的完成操作明确返回 409，原对象不变。

### 当前验证边界

真实 Radicale 回归覆盖 Apple 风格独立提醒 UID、TZID 日期/时间、RRULE/EXDATE/
RECURRENCE-ID 保留、跨客户端陈旧 ETag 拒绝、CardDAV MKCOL/PUT/GET/REPORT、授权撤销、
应用数据隔离及进程重启后的对象/增量令牌持久性。模拟 User-Agent 和固定样本不等于
各客户端实机验收；不能把原生替换说成所有 VTODO 行为冲突均已解决。

## 已退役的 SQL 隔离实现记录（2026-12-14）

以下是历史实现，不描述当前运行路径。

服务端只是一个可选后台功能，与 Yuvomi 客户端的数据和同步逻辑隔离。

- 新服务端默认没有任何集合，不生成 `Yuvomi Tasks`，也不自动导出本地日历或任务。
- Radicale 仍负责 DAV 协议；Node 的 `caldav-dav-store.ts` 只操作独立 `dav_collections`、
  `dav_objects`、`dav_collection_access`、`dav_audit_log` 表。VEVENT/VTODO 保存完整 ICS，
  不投影到应用任务/日历/提醒，也不修改客户端同步账户或选择。
- 设置入口是 `/settings/admin/caldav-server`，与客户端“日历同步”分开。现有登录身份和
  密码认证继续复用；集合权限独立，不依赖应用任务/日历模块或行可见性。
- iOS 或其他客户端在服务端创建的列表只属于服务端。Yuvomi 若要显示它，必须手动添加
  普通 CalDAV 同步账户、自己填写来源名称、选择列表并同步；没有自连接特殊捷径。
- 认证成功但集合列表为空也是合法连接。客户端允许保存空 CalDAV 账户，不因此报连接失败，
  也不为通过连接检查而创建默认集合；之后创建集合再手动刷新和选择。
- 支持发现、MKCALENDAR、PROPPATCH、PUT/GET/REPORT、ETag、MOVE、DELETE、有界增量同步
  视图和集合授权。完整 PUT 按客户端提交完整替换，不混入应用状态。
- 迁移 306 保留明确由客户端创建的旧集合、原始 ICS 快照和授权；原应用数据和旧快照不删除。
  旧的应用默认集合不自动导出。旧任务历史兼容代码不再被活跃 DAV/集合管理路由引用。
- 数据仍在现有加密 SQLite 和备份流程内，无额外目录、凭据库或维护入口；隔离的是数据模型
  和运行时访问边界。真实设备验收仍需实际连接，不以本机 HTTP 测试替代。

### 验证记录（2026-12-14）

定向存储/账户/Provider 契约用例通过；真实 Radicale HTTP 14/14、设置/任务来源/语言
用例 355/355、OpenAPI 指纹 3/3、生产构建通过。HTTP 覆盖零集合连接、MKCALENDAR、
无应用数据投影、手动选列表后的入站及通过任务 API 完成待办后的普通 CalDAV 回写。

完整 `npm test` 已从头串行通过，退出码 0：包括构建与真实 Radicale HTTP 前置检查、
711 个主链命令及 35 个定制收尾检查。测试使用 Node 24、现有 Python/Radicale 环境；
少量受 root 权限或环境限制的用例按原有条件跳过，未提高类型或 lint 基线上限。
复测中补齐了上游任务创建者设置的遗漏用例，按共享库存种子核对资产快照，并清理过期的
错误码映射、路由快照和已移除页面/环境变量的例外；原有权限与完整响应断言继续保留。

仓库另行全量类型基线仍有既有错误，不能把 `npm test` 通过等同于全量类型检查通过。
隔离存储模块自身无类型错误，与修改前提交对比没有新增服务端类型诊断。
未进行真实 iOS 设备验收，本次不执行部署。

## 隔离前实现记录

以下保留原方案的历史记录，不描述当前行为，也不得作为恢复自动本地映射的依据。

### 原应用映射实现

`custom` 定制分支的实现位于 `feat/caldav-server`，分为四层：

1. `server/routes/caldav-server.js` 在 JSON body parser 前接收 DAV 请求，并把公网
   `/dav/` 代理到回环 Radicale；代理只改写 DAV XML 中的 `href`（响应恢复公网
   `/dav/`，请求移除公网前缀），不改写 ICS/VTODO 内容；`/.well-known/caldav` 对包括
   `PROPFIND`、`OPTIONS`、`GET` 和 `HEAD` 在内的请求均提供发现重定向，不先要求认证。
2. `server/services/caldav-server-auth.js` 默认使用现有 Yuvomi 用户名和登录密码做 Basic 认证，交给
   `server/services/caldav-client-profiles.js` 的版本化注册表识别兼容性 profile，但
   profile 不改变标准语义。
3. `server/services/caldav-server-store.js` 负责 Yuvomi 日历/任务权限、ICS 翻译、ETag、
   sync journal 和原始 ICS 快照。未知属性通过 patch 方式保留；快照跨用户共享但按
   每个 principal 重新应用行可见性，避免私有对象刷新时丢失客户端 href。
4. `server/caldav/yuvomi_storage.py` 是 Radicale 3.9.2 的存储插件，
   `server/caldav/yuvomi_rights.py` 是集合权限插件；它们都不打开数据库，
   只调用 loopback Node adapter。Radicale 的 GPLv3 许可见
   [`THIRD-PARTY-SERVER-NOTICES.md`](THIRD-PARTY-SERVER-NOTICES.md)。

集合 PROPFIND 会按 household timezone 提供标准 `CALDAV:calendar-timezone`，内容是缓存的
`VCALENDAR/VTIMEZONE`，因此 Apple/Thunderbird/DAVx⁵ 可以在没有逐对象猜测的情况下获得
同一默认时区；对象自身携带的 TZID 仍是 wire truth。

数据库迁移 295 追加了开关、凭据、对象快照和同步日志；迁移 296 追加了 VEVENT
显式 RDATE occurrence 的持久化；迁移 297 追加了客户端集合路径映射；迁移 298 追加了
VTODO occurrence 投影，迁移 299 追加了单次 occurrence 的完成历史；迁移 300 追加了
客户端创建集合的成员级访问授权；迁移 301 追加集合管理的元数据审计日志，迁移 302
追加本地提醒编辑标记，用于区分“用户改了提醒”与“用户只改了任务标题/日期”。
管理接口暂为：

- `GET/PATCH /api/v1/caldav-server/settings`（管理员）
- `GET /api/v1/caldav-server/collections`（当前账户可见的 VEVENT/VTODO 集合、客户端路径、归属和可见对象数）
- `GET /api/v1/caldav-server/audit`（管理员分页读取集合管理审计；只含元数据，不含凭据、原始 ICS 或任务正文）
- `GET/PUT /api/v1/caldav-server/collections/{href}/access`（集合创建者或管理员读取/替换客户端创建集合的成员级 `read`/`write` 授权；默认集合不使用独立 ACL）
- `PATCH/DELETE /api/v1/caldav-server/collections/{href}`（不暴露内部 key 的集合显示元数据管理和删除）
- `GET/POST /api/v1/caldav-server/credentials`（保留旧版独立应用凭据的兼容接口，不是默认连接步骤）
- `DELETE /api/v1/caldav-server/credentials/:id`

生产镜像需要构建 `/opt/yuvomi-radicale` Python venv。服务端默认关闭；管理员在设置页的
“原生 CalDAV 服务端”中开启或关闭，立即启动或停止 Radicale，无需环境变量或重启应用。
开关保存在数据库中，应用重启后沿用；启动失败会回退开关并在页面显示错误。页面同时提供
当前站点的 `/dav/` 客户端地址和当前账户用户名；第三方客户端填写现有 Yuvomi 登录密码，
并可使用客户端自己的凭据保存功能。服务端复用已有密码哈希，不保存可读明文，也不另建一次性账户。
旧的 `CALDAV_SERVER_ENABLED` 环境变量不再覆盖网页设置。服务端暴露已有本地日历、默认本地任务集合，并允许
客户端通过 `MKCALENDAR` 创建新的本地 VEVENT/VTODO 集合；客户端路径由独立映射表保存，
不会把数据库 ID 暴露成可写协议契约，也不会把 Google、Outlook 或只读外部 CalDAV 订阅
误标成可写集合。客户端创建的本地集合支持 `DELETE`：默认日历和默认提醒集合受保护；
删除普通本地日历时，事件沿用 Yuvomi 现有语义回到默认日历并保留 CalDAV 快照，删除本地
提醒列表时清理该列表中的任务、提醒和集合快照。外部同步集合仍不通过这条原生服务端路径暴露。

客户端创建的空 VTODO 列表会立即出现在 `/api/v1/tasks/lists` 和任务页的本地来源下，
无需创建首条任务或再连接一个 Provider 账户。设置页仅展示集合名称和带标签的日程/任务数；
可管理集合的名称和颜色编辑默认折叠，固定默认任务集合不显示不可操作的编辑框。

当前已落地的对象语义包括：一个 VEVENT 对象内的系列主项与
`RECURRENCE-ID` 例外会映射到 Yuvomi 的 occurrence override 模型，读取时仍作为一个
多组件对象返回；VEVENT 的 `RDATE` 支持 DATE/DATE-TIME 以及绝对结束时间的 PERIOD，
按 RFC 5545 的“RRULE ∪ DTSTART/RDATE − EXDATE”展开，并在 ICS 读写之间保留；无法安全
表达的 PERIOD duration 形式明确拒绝。VTODO 的 `RELATED-TO` 会映射到本地父子任务关系，
未知父 UID 会保留在原始 ICS 中，已知的多层关系按 Yuvomi 的单层子任务模型归并到顶层父任务。
VTODO 的 `DTSTART` 会按 wire 上的 DATE/`TZID` 日历日期映射到任务的本地 `start_date`；不能先
把带 `TZID` 的瞬时值转换到家庭时区再取日期，否则跨时区客户端会移动到前一天或后一天。
`DUE` 的带时限值仍按家庭时区映射为 Yuvomi 的墙上时间。客户端原本带有的 DTSTART 时间/`TZID`
表示在开始日未改变时保留；native VTODO 的生成 recurrence identity 以 `DTSTART` 优先，
缺少 `DTSTART` 时才回退到 `DUE`，并保留客户端原本省略或分离的开始边界。`DURATION` 没有对应的本地列，因此在没有 `DUE`
时原样保留；本地任务已有 `DUE` 时，回写会移除互斥的 `DURATION`，避免把两个结束边界
同时发给客户端。同一 `TZID`（或两个 floating 值）的重复 VTODO 会按 DTSTART 到 DUE 的
墙上时长重新计算每个实例，因此跨夏令时仍保持客户端看到的本地截止时间；UTC 或混合时区
值继续按绝对时长处理。
VEVENT/VTODO 的 `VALARM` 都会投影到 Yuvomi 的提醒：目前把 `ACTION:DISPLAY` 的绝对触发时间、
相对 `START`/`END` 触发时间（无 `DTSTART` 时 `START` 回退到 `DUE`，`END` 使用 `DUE`）
转换为提醒中心使用的绝对 UTC 时间；`REPEAT`/`DURATION` 会展开为独立提醒，最多保留五条。
VEVENT 的 `END` 仍使用事件结束时间；其他 alarm action、未知参数和供应商字段继续留在原始 ICS 中。
外部 CalDAV VTODO 入站和 native
VTODO PUT 都会更新本地提醒；Yuvomi 提醒路由的
显式修改会回写为绝对 UTC `DISPLAY` alarm。若用户只改标题、日期、状态等普通任务字段，则保留
服务端已有的相对/带参数 alarm 表示，避免因旧镜像缺少本地提醒行而误删供应商提醒；成功出站或再次
入站后清除该显式修改标记。
VTODO 的系列主项与 `RECURRENCE-ID` 例外、主项 `EXDATE`/`RDATE` 会按同一个
多组件对象 round-trip；主项的 RRULE 仍映射到本地任务的重复规则，例外组件保存在原始
ICS 快照中，不会被压平成一个错误的本地任务。客户端提交完整对象时，完整 PUT 是权威替换；
只提交一个带 `RECURRENCE-ID` 的 VTODO 时，服务端会按 ETag 合并回原对象并保留其他例外。
服务端已为 native VTODO 例外建立独立的逐 occurrence 投影表：它保存规范化 recurrence key、
标题、到期时间、优先级、状态、完成时间和完整原始 VTODO 组件；因此本地任务主表仍只代表
master，任务列表/完成逻辑不会把例外伪造成普通任务。现在也提供
`GET/PATCH /api/v1/tasks/:id/occurrences/:recurrenceId`（GET 路径省略最后一段）用于读取和
编辑已有的显式例外：PATCH 通过完整对象和 `If-Match` ETag 写回，保留 VALARM/未知属性，且
沿用 native VTODO 所在集合的权限：默认提醒集合按任务行可见性开放未锁定任务的编辑，锁定
任务只允许锁定创建者或管理员；客户端创建的提醒集合仍只允许集合创建者或管理员写入。GET
`/api/v1/tasks/:id/occurrences` 默认仍只返回
已有的显式 `RECURRENCE-ID` 例外；带 `include_generated=true&from=YYYY-MM-DD&to=YYYY-MM-DD`
时，会在最多 366 天的闭区间内只读展开 `RRULE ∪ RDATE − EXDATE`，显式例外优先，生成行不
写入任务表；对一个确实由 master 的 `RRULE`/`RDATE` 生成且尚无显式例外的 `recurrence_id`，
带 ETag 的 PATCH 可以先物化该例外再应用修改；不在规则中的 ID 仍不能编辑。这样 Yuvomi 的本地任务 UI 可以读取完整的有限窗口，而
CalDAV 原始对象仍是 wire truth；这些 occurrence 已接入任务详情。任务详情现在可以对显式
例外或有效的生成 occurrence 发起带当前 ETag 的单次编辑，生成 occurrence 会先物化为显式
例外且不会修改 master 的 RRULE/RDATE；界面显示当前状态和完成时间，API 还会返回每个
`RECURRENCE-ID` 的 `completion_history`。重开 occurrence 不会删除历史，也不会把单次完成
误写成 master 的普通任务完成或生成后续任务。
Yuvomi 本地任务 UI 完成 native 重复 VTODO 时，会把已完成的
旧任务行留作本地历史，并把开放的后续任务行接管原来的 UID、href、原始客户端属性和显式例外投影；
因此后续 PROPFIND/REPORT 仍看到同一个开放系列，而不会把它拆成一个新的本地 UID。RFC PRIORITY 只有三个优先级区间，Yuvomi 的 `urgent`/`high`
在 wire 上按既有映射归入高优先级区间。例外必须属于同一 UID、只能有一个
master，且要有 RRULE 或 RDATE 集合，非法组合返回明确的 CalDAV 错误。
RDATE-only 的单个 occurrence 可以通过 CalDAV 写入例外或删除；日历 UI 的“本次及以后”
截断/分割暂时返回明确的 `rdate_series_mutation_unsupported`，不会把有限的 RDATE 集合误写成
一个 RRULE。
`MKCALENDAR` 只接受直接位于 principal 下、且明确支持单一 `VEVENT` 或 `VTODO` 的集合。
VEVENT 集合会创建本地日历，VTODO 集合会创建本地提醒列表；集合显示名和日历颜色可通过
PROPPATCH 写回，集合路径和数据库 ID 分离保存。
客户端创建的集合由创建者或管理员管理；其他家庭成员默认看不到，只有显式 ACL 授权后才按
Yuvomi 行可见性读取，且不能通过 CalDAV 改集合元数据。默认集合的对象写入复用 Yuvomi 现有
权限：日历遵循创建者/分配关系与 `calendar_edit_others`，提醒遵循行可见性和锁定规则；因此
客户端通过默认集合读到的对象不会因为 CalDAV 再套一层“仅创建者可写”。客户端创建集合现在
可以由创建者或管理员通过独立 ACL 授予家庭成员 `read` 或 `write`；授权只决定集合是否可发现
以及集合级写入是否允许，事件/任务对象仍必须通过 Yuvomi 的行可见性。集合创建、显示元数据修改、
ACL 替换和删除会写入管理员可读的元数据审计；审计不保存密码、Authorization、原始 ICS 或任务正文。
设置页的“原生 CalDAV 集合”入口复用同一条权限边界；它只使用客户端路径显示集合，支持修改
显示名/日历颜色并把删除结果反馈给界面。日历删除仍将事件迁回默认日历，提醒列表删除仍清理
其中的任务和提醒。
原生 `MOVE` 已接入：Radicale 负责目标集合、`Overwrite`、UID 冲突和组件类型的协议校验，
Node 存储层在一个事务内更新事件/任务的集合归属、对象快照和 sync journal，并保留原 UID、
原始 ICS 与 ETag；目标同名对象按 Radicale 的覆盖语义替换，VEVENT 和 VTODO 不允许跨组件
移动。事件的关联 occurrence override 会随主事件迁移，VTODO 仍只迁移当前对象，不会把其
父子任务关系伪造成另一条对象。
对象如果通过 Yuvomi 的普通应用路径被移到另一条本地日历/提醒列表、归档或切换成外部来源，
下一次该集合的 PROPFIND/REPORT 或 `sync-collection` 刷新会把旧 href 作为删除变化写入
sync journal；如果对象只是对当前 principal 不可见但仍属于原集合，则继续保留共享快照，避免
家庭成员刷新时丢失客户端选择的 href。

## 2026-12-11 主用服务代码审阅

- 默认认证复用 Yuvomi 账户用户名和密码哈希，沿用账户登录资格及禁用密码登录策略；不新建
  CalDAV 用户，不复制明文密码。密码校验完成后重新核对密码哈希、用户名和账户状态，避免
  改密、撤销或停用发生在异步校验期间时继续放行。公网入口限制失败认证请求。
- 公网连接必须使用 HTTPS；Basic 认证不执行网页端二次验证，因此不能把它描述成与网页
  登录的多因素流程相同。分账访客、展示设备不可使用；集合读取、写入、管理和新建同时
  受现有 calendar/tasks 模块权限约束，集合授权不能提升模块权限。
- Radicale 意外退出后进行最多五次退避重启；管理员关闭或应用退出会取消重试。频繁崩溃
  不无限拉起，页面仍显示未就绪。启停操作串行处理，避免快速切换启动多个后端。
- DAV XML 在 Node 缓冲前执行与 ICS 一致的 2 MiB 上限，后端请求设置超时；内部接口继续
  要求回环地址、进程密钥和有效 principal。
- Radicale 请求级锁覆盖协议层版本检查与存储调用，原始 `If-Match`/`If-None-Match` 继续传到
  SQLite 写入；内部拒绝通过请求关联传回公网状态，避免版本冲突变成普通 400/500，或覆盖
  网页端的并发修改。`If-Match: *` 不得重新创建已被删除的条目。
- 增量同步按账户可见的 href/ETag 视图计算，不再直接返回共享 journal 的条目路径；权限收回
  会返回该账户先前可见条目的删除变化。同步视图只在内存保留最多 64 个、合计 50,000 个对象
  引用，不保存 ICS 或密码。重启、缓存淘汰或超大集合会使旧 token 失效，客户端按标准执行
  全量重新同步；不同账户和集合不能复用彼此的 token。旧数字 token 在升级后也需全量同步一次。

本次遵照要求未执行 npm 测试或协议测试；仅进行代码审阅、JavaScript/Python 语法和语言
JSON 检查。已补账户改密、访客隔离、模块权限、私有路径隔离、可见性撤回与条件写入的
回归用例，但尚未执行。
真实客户端的认证、双向修改、删除、重连和冲突处理仍需运行环境验收，不能把静态审阅当作
完整的主用客户端兼容性保证。

## 兼容性策略

- Radicale 负责 RFC 4791 WebDAV、REPORT、PROPFIND、RFC 6578 sync-token、vObject 结构
  校验和常见客户端的协议容错。
- Yuvomi 负责权限、数据模型、提醒和重复规则的语义。任何客户端分叉只能修复表示层
  或已确认的客户端错误，不能让同一条 RFC RRULE 在不同客户端得到不同业务含义。
- `yuvomi_rights.py` 会把 Yuvomi 的集合可见性、只读/可写 ACL 以及已知对象的行级写权限映射成
  Radicale 的 `R/rw`、`r` 权限，因此共享只读集合、锁定提醒和未分配事件不会在
  PROPFIND/current-user-privilege-set 或对象写入前被误报为可写。未知对象路径仍继承可写集合权限，
  因为它是 PUT 创建新对象的合法路径；Node storage adapter 会对所有路径再次校验对象可见性和写入权限。
- 公网请求的 User-Agent 以及少数常见客户端标识头只用于归一化 client profile；profile
  及注册表版本会经 Radicale 认证插件传入 Node 适配器。Node 存储层在权限、集合、对象
  读写、MOVE、DELETE 和 sync-token 入口统一接收不可变的 profile context；当前 policy 对所有
  profile 保留客户端原始 wire 字段和未知属性，但不改变权限、重复规则或完成语义。未知或
  伪造的 profile，以及 registry version 不匹配的旧适配器，都会在 loopback 边界归一为
  `generic`。
  新的客户端分叉必须先记录真实请求样本和 focused regression test。
- 先覆盖 Apple Calendar/Reminders、Thunderbird、eM Client、DAVx⁵、Tasks.org、jtx Board、
  Android 常用 CalDAV 客户端、Dida/TickTick 和飞书的实际请求。每个 profile 都记录请求头
  观察结果、兼容字段、回归用例和是否只读。
- 重点测试：VEVENT/VTODO、VALARM、TZID/VTIMEZONE、EXDATE/RECURRENCE-ID/RDATE、
  COUNT/UNTIL、`FREQ=YEARLY;INTERVAL=2` 等隔年规则、完成后重复任务、ETag 冲突和删除重同步。
  `MOVE` 还要覆盖同 UID 改名、目标覆盖、UID 冲突、跨 VEVENT/VTODO 拒绝、集合归属更新和
  sync-token 中的源删除/目标新增。

### 已核实的互操作边界（2026-11-24）

本阶段只把 RFC 和项目官方资料当作协议依据；应用商店说明、博客和单个用户报告只能作为
待抓包的线索，不能直接变成服务器分支：

- [Radicale v3](https://radicale.org/v3.html) 适合作为现有协议层，覆盖日历、待办和常见
  WebDAV/CalDAV 交互；[Xandikos](https://www.xandikos.org/) 是另一种完整的 CalDAV/CardDAV
  服务端，其[配置说明](https://www.xandikos.org/configuration/)显示默认严格拒绝不符合标准的请求。
  本分支继续让 Radicale 处理协议、让 Node
  处理 SQLite 和 Yuvomi 权限，不把第二套服务端数据模型引入进来。
- [sabre/dav 的 CalDAV 插件](https://github.com/sabre-io/dav/blob/master/lib/CalDAV/Plugin.php)
  可作为组件校验的交叉参考；其[调度说明](https://sabre.io/dav/scheduling/)把 CalDAV
  scheduling 的范围限定在 VEVENT。当前 Yuvomi 只公开 VEVENT/VTODO 集合，不伪造
  VJOURNAL 或 VTODO scheduling 能力。
- Apple 的[日历 CalDAV 账户说明](https://support.apple.com/en-mide/guide/calendar/icl4308d6701/mac)
  证明了手动/高级 CalDAV 服务路径是需要支持的入口；Apple 的具体 PROPFIND、REPORT、
  `VALARM` 和 VTODO wire format 仍必须通过真实客户端样本确认。
- [Thunderbird 的项目模型说明](https://source-docs.thunderbird.net/en/latest/calendar/item_model.html)
  明确覆盖 VEVENT 和 VTODO，不覆盖 VJOURNAL。因此 Thunderbird profile 只需要围绕这两类
  对象的请求顺序和属性表示验证，不能据此放宽集合组件类型。
- [eM Client 的官方账户说明](https://www.emclient.com/webdocumentation/en/10.0/emclient/Content/Accounts/Edit%20account.htm)
  只确认可以配置 CalDAV/CardDAV 服务地址，没有公开足够的请求顺序或 VTODO 属性契约；因此
  eM Client 继续走通用 RFC 路径，不能仅凭 profile 名称启用表示分叉。
- [DAVx⁵](https://manual.davx5.com/introduction.html) 是 Android 的 CalDAV/CardDAV 同步
  管理器，VTODO 需要 [Tasks.org、jtx Board 等兼容任务提供者](https://manual.davx5.com/tasks_notes.html)。
  [Tasks.org 通过 DAVx⁵ 的说明](https://tasks.org/docs/sync_davx5/)还明确列出：通过 DAVx⁵
  时任务客户端不能管理列表的创建、改名、颜色和删除。因此集合元数据必须由服务端/管理页
  保持稳定，不能假设 Android 任务客户端会回写它。[DAVx⁵ 的同步技术说明](https://github.com/bitfireAT/davx5-manual/blob/main/technical_information.rst)
  还明确其任务同步使用 `calendar-query`，并依赖 `If-None-Match`/`If-Match` 和批量对象读取；因此
  本分支的 HTTP 回归同时覆盖这些路径，以及无日期 VTODO 的 RFC 时间范围语义。
- [飞书官方说明](https://www.feishu.cn/hc/en-US/articles/360043178673-sync-calendars-between-your-device-and-feishu)
  将 CalDAV 描述为飞书日历与设备本地日历之间的同步，并注明只有带用户姓名的日历可同步；其
  [第三方日历说明](https://www.feishu.cn/hc/en-US/articles/665183342590-sync-third-party-calendars-with-feishu-calendar)
  也只给出事件日历的受限查看/编辑边界。当前没有足够证据把飞书当作通用 VTODO 双向客户端，
  所以 `feishu` profile 只用于观测，不改变集合组件或写入语义。
- [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545.html) 定义的重复集合仍是
  `DTSTART + RRULE + RDATE - EXDATE`；`FREQ=YEARLY;INTERVAL=2`、TZID、DATE/DATE-TIME
  和例外都必须由同一套服务端语义计算。客户端 profile 只能选择已证实的表示兼容处理，
  不能改变这个集合的业务含义。

因此，eM Client、Dida/TickTick、飞书以及其他 Android 应用目前只登记 profile，不启用行为
分叉。新增兼容分支前，先保存脱敏的请求方法/路径/头、DAV XML、原始 ICS、响应状态/头和
客户端版本，再添加可重放的 focused test；缺少其中任一项时，继续走通用 RFC 路径。

## 已加入的协议级验证

`test/test-caldav-server-http.js` 通过生产镜像中的 Radicale 3.9.2 运行真实
`/.well-known/caldav` 到 `/dav/` 的发现重定向、集合级 `calendar-timezone`、
`DAV:supported-report-set`（`calendar-query`、`calendar-multiget`、`sync-collection`），以及真实
`/dav/` HTTP 链路，覆盖
principal/集合发现、VEVENT 的 PUT/GET/REPORT、ETag
冲突、更新，以及 VTODO 的 PUT/GET；另外覆盖 VEVENT/VTODO 的 `calendar-multiget`，客户端创建 VEVENT 集合、集合描述与
颜色的 PROPFIND/PROPPATCH、通过公网代理改写同源绝对 `Destination` 的 MOVE，以及
MOVE 后的 GET/DELETE 生命周期和客户端创建集合的 DELETE；重复规则 fixture 覆盖
`FREQ=YEARLY;INTERVAL=2`、`RDATE`、`EXDATE`、`VALARM` 和跨 2027/2028/2030
时间窗口的 REPORT；无 DTSTART/DUE/CREATED/COMPLETED 的无日期 VTODO 也会在任意
`time-range` 查询中返回（RFC 4791 的 TRUE 分支），避免 Android 任务同步漏掉收件箱项目；VTODO 也有同样的隔两年规则、例外和 `VALARM` round-trip
回归，并验证 VTODO 的 `calendar-query REPORT` 以及只提交单个 `RECURRENCE-ID` VTODO
例外时不会丢失主系列或未知提醒属性。
测试还通过项目自身的 `createCalDAVClient`（tsdav）走完整的公网代理，验证
principal/calendar-home-set 的 href 能被客户端继续跟随，并验证 VEVENT 的创建、更新、
删除及 VTODO 的创建、删除；同时覆盖两类对象的 collection-query，并锁定请求 REPORT
XML 中公网 href 的反向改写。它使用
Apple Calendar、Thunderbird 和 Tasks.org/DAVx⁵ 风格的
请求头，并验证 MOVE 后 `sync-collection` 增量同时报告源对象删除和目标对象新增；
目前只验证通用 RFC 语义，不把客户端名称当成业务分叉条件。

专项 Node 测试还会验证 profile 注册表的 Apple、Thunderbird、eM Client、DAVx⁵、Tasks.org、
Dida/TickTick、飞书、Outlook 和 Android 标识归一化，以及权限桥接：根、principal、可写集合、
只读集合和未知
`MKCALENDAR` 目标分别返回预期的 Radicale 权限字符串；权限查询失败时 Python 插件闭合拒绝。

本地没有 `/opt/yuvomi-radicale` 时，该专项测试会明确跳过；它不会自动下载或安装
Python 依赖。镜像或手工环境中设置 `YUVOMI_CALDAV_PYTHON` 后运行：

```text
npm run test:caldav-server-http
```

## 后续阶段

1. 持续维护默认集合权限、客户端创建集合 ACL、集合删除、应用层移动/归档后的 sync-token
   增量和公网 DAV 发现；这些边界已有 Node/HTTP focused regression，后续改动必须保持这些
   回归不退化。
2. 在协议级烟测基础上，以标准 focused fixtures 和已脱敏的真实报文，逐项对照 VEVENT/VTODO `RDATE` 的客户端
   wire format、Apple、Thunderbird、eM Client、DAVx⁵/Tasks.org 等客户端。
3. 如确有产品需求，再增加 Feishu 专用双向镜像：只镜像 Yuvomi 专用日历/任务列表，明确成员映射和冲突策略，
   不把飞书任意多成员、多归属列表伪装成普通 CalDAV 集合。
4. 在已落地的版本化客户端 profile 注册表和 Node 表示策略分发点上，逐个加入有真实请求样本
   支撑的兼容性分支；
   每个分支必须有 focused test，默认路径不得依赖 User-Agent 猜测。

## 验证原则

当前实现至少运行 `npm run test:caldav-server`（Node 存储/认证/ETag/VTODO 回归）、受影响
的 CalDAV outbound/reminder suites、迁移 append-only/schema checks、语法检查和 Radicale
适配器自检；不在没有明确要求时运行完整 `npm test`。任何失败都先修复或明确记录，不以
“服务能启动”代替客户端兼容性验证。
