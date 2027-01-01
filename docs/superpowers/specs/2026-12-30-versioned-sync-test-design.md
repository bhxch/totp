# 测试设计：带版本云同步（独立验收测试方案）

日期：2026-12-30
状态：已定稿（实现对齐复核 2027-01-01）
配套主设计：[2026-12-30-versioned-sync-design.md](./2026-12-30-versioned-sync-design.md)

本文是**独立于主设计文档的验收测试设计**，与主设计配套使用：主设计规定协议、数据格式与合并
语义；本文只规定如何验证这些承诺，不改变主设计的任何决定。若实现与主设计在细节上存在实现者
裁量（§12），测试按“可观测行为 + 全局不变量”断言，不绑定内部函数名或缓存结构。文档中的
文件路径、测试工具 API 均为建议布局，不是产品实现代码。

> **权威声明**：本文的场景编号与验收口径是当前实现行为的权威文档（实现行为以本文为准；与
> 主设计细节不一致处以主设计 §7.3/§13 裁决为准）。全文已与主设计/实现逐项复核对齐，关键
> 裁定包括：A-04(b)/INV-9/C-09（`tagIds` 不同元素增删均保留、不记 RC，见主设计 §7.3.4）、
> A-09/INV-9（`mergeState` 只承诺二元对称，多头由引擎按修订 id 排序折叠）、M-02（首次迁移
> 本地非空时以旧 `SourceSyncState.baseSnapshot` 为共同祖先三方合并，缺省/无效降级两方）、
> P-06（自动化用例采用 5 轮规模缩减版）。

---

## 1. 范围与原则

被测对象（实现完成后）：

- `RevisionDoc` 编解码、`SyncStore` 接口与 5 个 provider 适配器；
- 纯函数合并 `mergeState(base | null, ours, theirs)`（字段级、集合、数组、墓碑、stamps、冲突记录）；
- DAG 工具：父链遍历、祖先判定、merge base（单/多 LCA、交叉合并、历史截断降级）；
- 同步引擎：本地 diff 提交、ref 读写、快进、合并、发布、等价去重、落地 vault、清理、旧格式迁移；
- 宿主跨上下文 `SyncLease`、本地状态扩展（headDoc/workingMeta 按源密封落盘）；
- 路由（仅 primary + overwrite + 白名单 provider + 有租约走 v2）、旧路径回归、冲突 UI 与宿主装配。

测试原则：

1. **可自动断言优先**：每个场景给状态不变量、请求日志断言、修订图断言或零写断言之一以上。
2. **不使用 sleep 调时序**：并发与交错用 Mock 服务屏障（barrier）和确定性调度器控制，结果可复现。
3. **真实 HTTP**：core 集成层通过真实本地端口 + `fetch` 访问 Mock WebDAV，不用内存直连替代
   `SyncStore`（适配器测试除外，见 O 节）。
4. **固定种子**：随机化测试显式种子，记录“种子 + 操作序列 + 故障调度”，失败可重放与缩减。
5. **失败注入落在 IO 边界**：测试对 `SyncStore`、网络、存储、租约、`persistAdopted`、本地状态
   写盘逐点注入失败/崩溃，不依赖私有方法名。
6. **不因测试改造产品语义**：不引入产品侧测试开关；测试注入通过宿主依赖（`hash`/`randomId`/
   `now`/`lease`/`store`/`fetch` 等自然接口）和 Mock 服务完成。

术语简写（场景表使用）：

- `S(X)`：对实例 X 执行一轮完整同步；`S(X,Y)`：X、Y 并发执行（`Promise.all`，配合服务端调度）。
- `edit(X, …)`：对 X 本地 vault 做一次用户操作，并写入意图账本（见 §3.3）。
- `RC`：ConflictRecord；`LC`：本端 `localHead`；`MR`：合并修订；`legacy object`：旧单对象文件。
- `zeroWrite(logMark)`：自标记点后的请求日志无 PUT/DELETE（允许 GET/PROPFIND 列表读）。
- `converged(A,B,…)`：各实例规范化 vault、tombstones、stamps、冲突集合完全一致。
- `Σ`：运行 §4 全部全局不变量检查器（`assertAllInvariants`）。
- 所有 vault 比较走 `canonicalJson`（剔除顶层 `rev` 水位字段），数组元素保持其语义。
- KDF 档位：常规用例使用 `fast` 档以控制时长；N-02/N-03/R-01 各有一条 `balanced` 默认档覆盖。

---

## 2. 测试分层

| 层 | 名称 | 被测对象 | 环境/工具 | 建议位置 | 依赖 | 门禁 |
|---|---|---|---|---|---|---|
| L0 | 纯函数单元/属性 | `mergeState`、stamps、墓碑、冲突 id/合并/裁剪、canonical、DAG 算法、RevisionDoc 编解码、dirty 判定纯函数 | vitest node，无 IO，固定种子 PRNG | `packages/core/test/versionedSync/{mergeState,dag,stamps,conflictRecord,revisionDoc,dirty}.test.ts` | 无 | P0 全过；与包覆盖率门槛一起计 |
| L1 | 引擎集成（真实 HTTP） | 完整 `SyncEngine` + 本地状态 + 租约 + 迁移 + 多源路由 | vitest node；Mock WebDAV 本地端口 + N 个隔离实例真实 `fetch` | `packages/core/test/versionedSync/{engineBasic,mergeTwoDevice,multiDevice,concurrency,failureRecovery,dagBoundary,tombstone,conflictLifecycle,lease,multiSource,migration,security}.test.ts` + `helpers/{mockWebdav,syncFixture,revisionGraph,invariants}.ts` | Mock WebDAV | P0 全过；核心验收 |
| L2 | 适配器契约 | `SyncStore` x WebDAV/S3/Drive/OneDrive/Gist | 可复用契约套件；WebDAV 对 Mock WebDAV；其余对各自 fake HTTP（校验 URL/method/body/分页/并发语义） | `packages/core/test/versionedSync/storeContract.ts` + `{webdav,s3,gdrive,onedrive,gist}Store.test.ts` | WebDAV 需 Mock；其余用 fetch fake | 契约全绿才可进 v2 白名单 |
| L3 | 随机化/模糊收敛 | 3 实例随机操作 + 随机同步 + 故障/清理/崩溃 | vitest node + 固定种子生成器 + invariants | `packages/core/test/versionedSync/fuzz.test.ts`、`helpers/fuzzDriver.ts` | Mock WebDAV | 固定种子集全绿；失败种子入回归 |
| L4 | 应用/UI 集成与手工 | desktop 防抖同步、extension 解锁跟随、冲突列表/解决、迁移、真实应用路径 | 现有 ui/extension/desktop vitest 宿主 + Mock WebDAV；另附常驻服务手工脚本 | `packages/ui/test/*`、`apps/extension/test/*`、`apps/desktop/src/*.test.ts`、`packages/core/test/helpers/mockWebdavStandalone.ts` | Mock WebDAV | P0 自动 + 手工清单签收 |

层间关系：L0 定义语义正确；L1 用 Mock WebDAV 证明协议、并发、恢复；L2 保证“同步核心不感知
云服务”的边界；L3 用随机序列反复验证全局不变量；L4 证明真实宿主接线未走样。L1 的 `Σ` 与
`invariants.ts` 与 L3 共用同一套检查器，避免两套口径。

---

## 3. 测试基础设施

### 3.1 Mock WebDAV 必须提供的能力

实现于 `packages/core/test/helpers/mockWebdav.ts`（设计 §10.2），并提供可独立运行脚本供手工/应用
层验证。必须支持：

1. **传输与认证**
   - Node HTTP 服务监听 `127.0.0.1` 临时端口（手工脚本可指定端口）；支持 HTTP/1.1 keep-alive。
   - Basic Auth 校验；支持配置多个用户名（每个测试实例用不同用户名作请求归属标记，见 §3.3），
     支持 401 注入。
2. **方法与 WebDAV 语义**
   - `GET`、`PUT`、`DELETE`、`MKCOL`、`PROPFIND`（`Depth: 0/1`，对 `Depth: infinity` 返回 403/400 并
     记录违规）、`HEAD`、`OPTIONS`。
   - 内存目录树：集合与对象分离；`MKCOL` 已存在返回 405；`PUT` 父集合缺失默认 409（可配置为自动
     建目录以区分适配器是否逐级 MKCOL）；`GET`/`DELETE` 不存在返回 404，父目录缺失可返回 409
     （模拟坚果云 `AncestorsNotFound`）。
   - 207 Multi-Status XML：可配置命名空间前缀（`D:`/`d:`/无前缀）、href 绝对/相对路径、百分号
     编码、尾斜杠；仅返回必要属性（`getcontentlength`、`resourcetype`），**默认不返回 ETag**（可
     开关返回以证明协议不依赖）。
   - 对携带 `If-Match` / `If-None-Match` 的请求：记录字段并可配置直接返回 412；所有测试断言
     日志中不出现条件头。
   - 支持嵌套对象路径与 `objectPath`（根、多级、尾斜杠）。
3. **最终一致与调度控制**
   - **写后读**：`put` 返回后本连接的 `get` 立即可见（契约要求）。
   - **list 延迟可见**：某些 key 在写入后对 `PROPFIND` 隐藏 N 次 list 或直到手工释放；隐藏期间
     `GET` 可见（区分“看不到”与“不存在”）。可按 key、按时间窗口、按实例配置。
   - **读快照过期**：list 返回写入前快照（模拟缓存目录索引）。
   - **屏障（barrier）**：匹配条件的第 n 个请求到达后挂起，直到测试放行；支持“等 n 个都到达后
     一起放行”和“按指定顺序逐个放行”。用于强制“双方先都读 refs 再写”“A 写完修订后暂停”等时序。
   - **逐请求延迟/乱序放行**：按请求序号注入延迟或挂起；确定性调度表（见故障注入接口）。
   - **删除与列出竞争**：删除对象的同时对另一请求返回删除前的列表项；删除当前头/窗口内修订的
     违规操作可由监控器标记（供 E-07/P-02 断言引擎不发起此类删除）。
4. **故障注入**
   - 在请求处理前或提交后注入：状态码（401/403/404/409/429/500/503/507）、响应体、连接重置/断连、
     挂起到超时、延迟、响应体截断、字节翻转、合法但错误的 XML/JSON。
   - **提交后失败**：对象已落盘但返回 500 或直接断连（模拟“修订已写 ref 未写/响应丢失”）。
   - **写失败不提交**：返回 500 但对象未变。
   - 规则一次性或常驻、按匹配次数（第 1 次/第 n 次/每 n 次）、可全局开关与清除。
5. **观测与请求日志**
   - 单调序号、方法、路径、查询串、Depth、认证用户名（实例标记）、状态码、提交是否发生、
     请求/响应体长度与 sha256、开始/结束逻辑时间、是否命中某条故障规则、是否携带条件头。
   - 日志可按标记切片（mark/seek）与 `expectZeroWrite` 等断言 helper 配合；可按 key 统计 PUT 次数。
   - 监控断言：同一 `revisions/<id>` 不得被不同字节二次 PUT；清理不得 DELETE 当前 ref 指向的修订或
     窗口内修订；不得出现 `If-Match`/`If-None-Match`（违例上抛失败）。
6. **管理面（进程内直接调用，不经 HTTP）**
   - `seedObject(path, bytes)`、`readObject(path)`、`listKeys(prefix, {includeHidden})`、`deleteObject`、
     `corruptObject(path, fn)`、`snapshot()/restore()`、`resetLog()`、`waitIdle()`。
   - 协议层只看 HTTP；断言时直接读内存树与日志。
7. **独立运行脚本**
   - 启动固定或指定端口、可持久目录/内存模式、打印每条请求日志（方法、key、状态、耗时、是否
     条件请求）。可选传入口令解密展示 `refs` 头与修订摘要，便于手工窗口观察“谁合并了什么”。
     不依赖 vitest，供 L4 手工验证与真实浏览器/桌面实例使用。

### 3.2 故障注入接口（测试工具契约，不是产品代码）

建议规则为声明式对象，由 `server.control.inject(rule)` 注册并返回句柄（可撤销）：

- **匹配器**：`method`（可多选）、`pathPattern`（字符串/正则，可含前缀与 key）、`client`（认证
  用户名标记）、`occurrence`（`1`/`n`/`{from,to}`/`every`）、`phase`（`beforeRead`、`afterRead`、
  `beforeCommit`、`afterCommit`、`beforeResponse`）。可用 `predicate(logEntry, body)` 做自定义匹配。
- **动作**：
  - `status(code, {body, afterCommit})`；
  - `dropConnection({afterCommit})`；`hangUntilReleased(handle)`；`delay(ms)`；
  - `truncate(bytes)`；`flipByte(index)`；`replaceBody(bytes)`；
  - `hideFromList({lists})`（写后可读但 list 隐藏）；`staleList()`；`rejectConditionalHeader()`。
- **阶段钩子/屏障**：`barrier({match, count, mode})` 返回 `releaseAll()` / `releaseNext()`；
  `schedule([{match, releaseAfter: ...}])` 指定乱序/交错顺序；`hook.onRequest/onCommit` 供实例
  崩溃模拟与意图记账使用。
- **实例故障（非服务端）**：测试夹具包装实例的 `SyncStore`、`StorageAdapter`、`persistAdopted`、
  状态落盘与租约，可按“第 k 次调用”抛错或“崩溃”（此后该实例任何 IO 抛错，模拟进程死亡），并
  支持 `restart()` 用同一份持久化存储重建引擎。

### 3.3 双/N 实例夹具设计

夹具建议：`packages/core/test/helpers/syncFixture.ts`+`revisionGraph.ts`+`invariants.ts`。

1. **实例隔离**：每个实例独立持有一份 `MemoryStorage`（可包一层写入日志与失败注入），独立的
   vault（按现有 `VAULT_KEY` 存 JSON，便于 `restart` 恢复）、独立 `DeviceSyncState` 存储键（按源
   id 隔离、经测试 `Seal` 密封）、独立 `deviceId`、独立随机数/时钟与引擎实例。实例间不共享
   任何内存对象，只共享 Mock WebDAV 服务与口令。同一测试中可按需创建 N=2/3/4 个实例。
2. **请求归属**：为每个实例的 WebDAV 凭据分配不同 `username`（服务端全部接受），日志据此区分
   `client`；同一设备的多上下文使用同一 username（模拟共享凭据与 deviceId）。
3. **时钟与随机性注入**：
   - 引擎/编排依赖注入 `now()`（固定或按调用推进的假时钟）与 `randomId()`（固定种子 PRNG 生成
     修订 id/冲突相关 id；信封内部 IV/salt 可使用测试真随机或同一 PRNG，但**安全场景必须保留
     真随机与默认 KDF 至少各一条**）。
   - 每实例墙钟可独立偏移，用于证明裁决不依赖墙钟（J-07）。
   - 假时钟同时驱动租约超时；测试不得依赖真实时间流逝。
4. **同步屏障与并发控制**：通过服务端 barrier 强制排定“双方先完成读 refs 再放行任何写”、
   “A 写完修订后暂停，B 完整同步，再放行 A 写 ref”、“清理 DELETE 与 B 的 GET 交错”等时序；
   并发调用用 `Promise.all`（不 sleep）。确定性调度表优先于延迟。
5. **意图账本（防丢改动 oracle）**：`edit(X, op)` 同时记录操作（新增/改字段/改集合/删除/重建/
   解决冲突），每次操作带唯一 opId 与目标；最终用 `assertNoLostIntent` 检查每条操作要么体现在
   最终 vault，要么作为某条冲突记录的一侧/墓碑保存，要么被用户显式的后续操作推翻（账本记录
   因果）。
6. **崩溃与恢复**：`instance.crashAt(phase)` 在某次 IO 调用点抛错并冻结实例（后续 IO 全部失败），
   随后 `restart()` 仅使用该实例持久化存储重建新引擎/新内存图，恢复后继续同步。
7. **修订图解析器**：`revisionGraph.load(server, password)` 解密所有 `revisions/*.rev`（含孤儿），
   校验文件名与文档内 id 一致，输出 `{nodes: Map<id, RevisionDoc>, refs: Map<deviceId, {head}>,
   roots, edges}`；提供 `ancestors(head)`、`commonAncestors`、`reachableFromRefs`、
   `orphans`、`windowViolations`。
8. **断言 helper**：
   - `expectConverged(instances)`：规范化 vault、tombstones、stamps、冲突集合（按 id 排序，
     resolved/resolvedStamp 完整）一致；
   - `expectZeroWrite(logMark)`；`expectPutCounts(pattern)`；
   - `expectRefIntegrity(graph, refs)`；`expectRevisionImmutable(serverLog)`；
   - `expectEncrypted(server, sentinels)`；`expectRoute(log, namespace)`；
   - `expectNoPlaintextState(storage, sentinels)`；
   - `assertAllInvariants({instances, server, ledger, refsBefore})`（§4，L1/L3 共用）。

### 3.4 建议文件布局（仅规划）

```
packages/core/test/versionedSync/
  helpers/mockWebdav.ts            Mock WebDAV + 故障注入 + 日志
  helpers/syncFixture.ts           实例、租约、崩溃、屏障、假时钟/PRNG
  helpers/revisionGraph.ts         解密、图结构、可达/孤儿/窗口断言
  helpers/invariants.ts            §4 全局不变量检查器
  helpers/fuzzDriver.ts            随机操作/同步/故障生成器 + 重放记录
  mergeState.test.ts  dag.test.ts  stamps.test.ts  conflictRecord.test.ts
  revisionDoc.test.ts  dirty.test.ts
  engineBasic.test.ts  mergeTwoDevice.test.ts  multiDevice.test.ts
  concurrency.test.ts  failureRecovery.test.ts  dagBoundary.test.ts
  tombstone.test.ts  conflictLifecycle.test.ts  lease.test.ts
  multiSource.test.ts  migration.test.ts  security.test.ts
  storeContract.ts + {webdav,s3,gdrive,onedrive,gist}Store.test.ts
  fuzz.test.ts
  helpers/mockWebdavStandalone.ts  手工脚本（npm/pnpm 脚本入口）
```

---

## 4. 全局不变量（L1/L3 每次同步后与排空后校验）

`assertAllInvariants` 在以下时机调用：每个 L1 用例的每个稳定观察点；并发用例的最终稳定态；
L3 每个种子排空后与每轮随机抽样；清理/崩溃恢复后。单场景另有专项断言时仍须通过下列通用项。

| 编号 | 不变量 | 可自动断言方式 |
|---|---|---|
| INV-1 | **不丢改动** | 意图账本中每条编辑 op 的最终归宿可判定：值在最终 vault 中；或被删除/被用户后续显式操作覆盖（账本有因果）；或原值/新值存在于某条 RC 的 `ours`/`theirs`/`base` 对应侧；删改对撞的修改方必须保留在 vault 或 RC。对随机生成的状态另用属性断言：任一输入状态中的“被编辑字段值”集合 ⊆ 最终值集合 ∪ RC 值集合。 |
| INV-2 | **删除不复活** | 对每个墓碑（kind,id）：若不存在同 id 的修改方改动（无删改对撞/后续重建），最终 vault 中不存在该 id；墓碑集合在所有收敛端一致；重建操作在账本中显式记录后允许出现且墓碑被移除。 |
| INV-3 | **确定性收敛** | 所有已完成排空的实例：`canonicalJson(vault 去 rev)`、`tombstones`（排序规范化）、`stamps`（规范化）、`conflicts`（按 id 排序，含 resolved/resolvedStamp）逐字相等；各端 `localHead` 指向的修订文档快照等价（或经等价去重后 id 相同，见 G-09）。 |
| INV-4 | **幂等零写** | 收敛且无新本地改动时，任一实例再同步：`zeroWrite`；无新修订对象；无 ref 改写（若上轮已完成 own ref 指向）；请求日志中无 `revisions/*` 的 GET（所有头已在本地图）且仅 refs 相关 list/get。`mergeState` 层：`merge(base,x,x)` 与 `x` 规范化相等。 |
| INV-5 | **云端引用完整与修订不可变** | 每个有效 ref 的 `head` 均指向存在的修订（注入缺失场景只允许被忽略的无效 ref）；每个修订文件名 == 文档 `id`；`parents` 非空时各父要么存在，要么属于明确的“已清理截断”边界（可达性/窗口判定，非任意缺失）；无环；`generation`/`logicalTime` 单调；`parents` 去重有序；每个 `revisions/*` key 的 PUT 次数 ≤1 且字节永不改变（日志监控）；`refs/<dev>.json` 只由该 dev 的实例写入（日志中写者标记= owner）。 |
| INV-6 | **端到端加密与最小明文** | 对 `syncRoot` 下全部对象原始字节（及 JSON 解码后）断言：不含 vault 明文哨兵（issuer、label、secret、note、标签名、matchRules 模式、冲突 ours/theirs 值及其 base64）；`revisions/*` 不是明文 JSON（信封结构：kdf/ciphertext 等，且正确口令可解、错误口令不可解）；`refs/*.json` 只含 `{format, head, updatedAt}` 与随机 id（deviceId/revisionId 格式校验）；本地状态文件中 vault 明文经 seal 后不可直读。 |
| INV-7 | **错误零破坏** | 任意失败注入后：本地 vault 不丢用户改动、不出现半写入损坏；失败轮不把 `localHead` 前移到未应用/未发布状态；云端只允许出现“已完成写入的不可变孤儿修订”或幂等重写，不得出现指向不存在修订的 ref、不得删除他人/当前头/窗口内对象；下一轮解除故障后恢复收敛。 |
| INV-8 | **冲突记录规范** | 同一次碰撞的 `id` 在两端/不同合并顺序下相同（`kind+targetId+field+排序后双方 stamp` 哈希）；合并按 id 并集去重；`resolved` 合并为 OR 单调（true 不回 false）；`resolvedStamp` 取全序大者；已解决超过 100 条按 `resolvedStamp` 确定性保留最新 100，未解决不裁剪；记录不生成伪造 OTP 条目。 |
| INV-9 | **合并纯函数性质** | 固定种子属性测试：`merge(base,x,x)` 幂等；二元合并对称 `merge(base,A,B)` 与 `merge(base,B,A)` 规范化等价（含冲突 id/winner/stamps）；多头由引擎按修订 id 排序折叠结果确定（Ruling A-09：不承诺含冲突时任意参数排列等价）；不修改入参对象（`structuredClone` 前后比较）；数组字段按原子处理；集合字段三方合并满足“保留新增、删除传播、不同元素增删不记 RC、无静默删除”。 |
| INV-10 | **DAG 合法** | 所有修订可解码且 `id` 自洽；无环（有界遍历可证）；根修订 `parents=[]`、`generation=1`（或按实现合法基线）；合并修订 `parents` 为去重排序的未包含头集合；`logicalTime = max(parent.logicalTime, localClock)+1` 且 > 各父；`generation = max(parent.generation)+1`。 |
| INV-11 | **租约互斥** | 同一源同一时刻最多一个上下文处于协议读写；被拒上下文产生零云请求；同设备 ref key 不被两个上下文并发 PUT（日志按 owner 与时间窗断言）；租约崩溃/超时后可接管；无租约宿主不进入 v2。 |
| INV-12 | **路由与命名空间隔离** | 同一轮同步同一源只调用 v2 或旧路径之一（日志中该源路径前缀互斥）；非 primary/keep/replica/非白名单 provider/无租约的源不写 `refs/`、`revisions/`；v2 不写旧单对象（迁移/导入仅读）；replica 收敛不触碰 primary 的 `syncRoot`；v2 的 `syncRoot` 与旧单对象路径不互为覆盖。 |

---

## 5. 场景清单

优先级定义：**P0** 必须验收（任一失败阻断合入/发布）；**P1** 重要边界与回归（应通过，失败须修复
或记录豁免）；**P2** 补充/性能/手工（定期执行）。

### 5.1 A. 纯函数合并与 DAG 单元/属性（L0，无 IO）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| A-01 | P0 | base 为空/含条目；构造 ours/theirs | 分别合并：双方新增不同 uuid；单方新增；双方新增同 id 但内容相同 | 不同 id 并集；同 id 同值取之无冲突；条目顺序按 `order`（tie 按 uuid 规范化）确定；不修改入参；`degraded` 标记符合 base 是否为空 |
| A-02 | P0 | base 含条目 X | ours 改 X.note，theirs 未动；反向；仅改 tagIds；仅改某一字段（表驱动全部标量字段） | 取改动方；无 RC；未改字段保持 base 值；`stamps` 仅变更字段更新、未变字段沿用父戳 |
| A-03 | P0 | base 含 X，stamp 可构造 | ours/theirs 改同字段不同值，分别设 logicalTime 大/小、deviceId 大/小；翻转参数顺序；墙钟 `updatedAt` 反向设置 | 胜者由 `(logicalTime, deviceId)` 全序唯一决定，与 `updatedAt`/墙钟和参数顺序无关；产生一条 RC，含 base/ours/theirs/winner/sideStamps；`stamps` 继承胜者戳；两方向结果一致 |
| A-04 | P0 | base 含 X.tagIds=[t0] | (a) ours 加 t1，theirs 加 t2；(b) ours 加 t1，theirs 删 t0；(c) 双方删不同元素；(d) 一方加、另一方删同一元素 | (a) 并集含 t0,t1,t2 无冲突；(b) 保留新增 t1 + 删除 t0 传播，**不记 RC**（Ruling A-04(b)/主设计 §7.3.4：不同元素增删均保留、无冲突），不静默删；(c) 剩余集合正确；(d) 不在最终集合中“静默删除新增”，必须有 RC 或显式规则且两端一致 |
| A-05 | P0 | base 含 X | (a) ours 删、theirs 改不同字段；(b) 双方都删；(c) 双方改成相同值；(d) 一侧删、另一侧未动 | (a) 保留修改方条目 + RC（修改/删除双方值均在记录）；(b) 输出无该条目且墓碑保留（双方版本合并后墓碑存在）；(c) 取该值无冲突；(d) 删除生效 |
| A-06 | P0 | base 含 X；生成全字段变体 | 表驱动逐个字段并发改不同值：`issuer,label,secret,type,algorithm,digits,period,counter,note,icon,matchRules,tagIds,pinned,pin`；另测 `matchRules` 数组双方改不同/同值 | 每个标量字段冲突独立产生 RC（只覆盖冲突字段）；`matchRules` 整体原子（不同=冲突、相同=无冲突）；新增字段在未来模型扩展时该表必须补全（测试用类型穷举约束遗漏） |
| A-07 | P0 | base/ours/theirs 系统字段不同 | 双方改不同字段导致 `updatedAt` 不同；`order` 不同/相同；`vault.updatedAt` 不同；缺 `updatedAt` 老数据 | 不产生 RC；结果按确定性规则（重算/取大/稳定 tie）两端一致；`order` 相同 tie 结果稳定；缺字段不产生 NaN/undefined |
| A-08 | P0 | base=null 降级 | 构造：两方同 id 内容不同；一方有某 id 另一方无且无墓碑；一方有墓碑；两方同 id 部分字段相同部分不同 | 仅墓碑判定为删除；无墓碑缺失不推断删除（并集保留）；同 id 不同字段逐字段直用或 RC；降级 RC 胜者仍按 stamp 全序；输出 `degraded=true` |
| A-09 | P0 | 固定种子 PRNG 生成 1000 组随机 base/ours/theirs（含空/冲突/墓碑/标签） | 校验 `merge(base,x,x)=x`；`merge(base,A,B)` 与 `merge(base,B,A)` 规范化等价；将 3 个远端头按修订 id 升序逐个折叠（引擎口径；无冲突场景另验证任意排列等价） | 幂等、二元对称（值/冲突 id/winner/stamps）、按修订 id 排序折叠结果确定（Ruling A-09：`mergeState` 不承诺含冲突时任意排列同结果）；入参不被修改（每轮对比 clone）；无异常抛出 |
| A-10 | P0 | 构造键序不同、含 `undefined`、浅/深嵌套的文档 | `canonicalJson` 序列化；`RevisionDoc` 经信封编码→解码往返；额外校验 `id`/`parents`/`generation`/`logicalTime` 字段类型 | 键序无关、`undefined` 剔除、数组顺序保留；编码往返规范化等价；解码拒绝缺字段/错误类型/未知 format（或降级策略明确）；文档 id 与 key 不一致时校验失败 |
| A-11 | P0 | 已知碰撞输入与 stamp | 同碰撞输入在两处生成 RC id（参数翻转/不同端）；修改任一 stamp；合并两 RC 集合（一端 resolved=true/resolvedStamp 小，另一端 false/大）；构造 >100 已解决 + 未解决混合 | id 相同且不同碰撞不同；新 stamp 生成新 id；合并后 resolved 单调 OR、`resolvedStamp` 取大；裁剪仅作用于已解决，按 resolvedStamp 取最新 100 且 tie 规则确定，两端同一集合；未解决全部保留 |
| A-12 | P1 | 构造小 DAG 文本 | 单链 LCA、分叉双 LCA、交叉合并（criss-cross）多 LCA、缺失中间父、恶意环路/自父、超长链 | LCA 集合正确；多 LCA 虚拟基合成确定性（同输入同 canonical 结果，且等于按实现规定合成后再三方）；缺父返回 null/降级而非抛未处理异常；环路/自父有界终止并拒绝；祖先判定不把自身误判为祖先（除非实现定义） |

### 5.2 B. 单端基础、本地提交与脏判定（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| B-01 | P0 | 新实例，本地 vault 非空，云端无对象，有租约 | `S(A)` | 云端出现 `refs/<A>.json`（`format:1, head:<rev>, updatedAt`）与 `revisions/<rev>.rev`；修订 `parents=[]`、`generation=1`、`logicalTime` 合法、`vault` 等于本地、`tombstones/stamps/conflicts` 自洽；本地 `localHead/headDoc/workingMeta` 对齐；`localHead=ref.head`；下一轮 `zeroWrite` |
| B-02 | P0 | A 已发布且同步到稳定态 | 再 `S(A)` | `zeroWrite`；无新增修订；本地状态不变；日志中无 `revisions/*` 新 PUT/DELETE；Σ |
| B-03 | P0 | A 已同步；记录 `headDoc` | `edit(A, 改 X.note)`；`S(A)` | 生成新修订：`parents=[旧 head]`、`generation+1`、`logicalTime` 增加；X.note 的 stamp 更新为新 `(logicalTime,deviceId)`，其他字段与条目 stamp 沿用旧值；旧墓碑/RC 保留（继承）；先 PUT 修订（回读校验）后 PUT ref；本地 head 更新 |
| B-04 | P0 | 存在未解决 RC，字段值已等于 winner | 用户仅执行“解决/确认”操作（不改字段值，改 workingMeta 中 resolved/resolvedStamp）；`S(A)` | 脏判定成立：产生新修订（即便 vault 规范化内容未变）；修订内 RC `resolved=true` 且 `resolvedStamp` 记录；ref 前移；对端同步后看到同一 RC 已解决 |
| B-05 | P0 | A 已稳定同步；记录 headDoc 与脏基线 | 依次：(a) 仅重排 JSON 键序并落盘；(b) 推进顶层 `rev` 水位；(c) 执行一次无实质变化的同步落地（系统字段规范化/时间戳刷新按实现规则）后不再编辑 | 均不触发新修订与任何云写（`zeroWrite`）；`localHead` 不变；不产生“本地已改”回声；确认脏判定采用规范化比较且剔除 `rev` |
| B-06 | P1 | A 已同步含条目 X 与标签 T | `edit(A, 删除 X、删除 T)`；`S(A)`；再 `edit(A, 重建同 uuid 条目 X 与新内容)`；`S(A)` | 第一次修订新增 X/T 的墓碑（kind/id/stamp 正确）；第二次修订移除对应墓碑并保留新内容（不是旧内容复活）；同一条目重命名/改 id 视为删+增的语义明确且两端一致 |
| B-07 | P1 | 新实例，vault 为空（无条目/标签），云端无对象 | `S(A)`；随后 `edit(A, 新增条目)` 再 `S(A)` | 首轮不提交、无 PUT/DELETE、`localHead` 保持 null（“从未同步且 vault 非空”条件）；第二轮提交首修订，`parents=[]`，内容为新条目 |
| B-08 | P1 | A 已配置租约；记录当前修订 | 同一上下文并发调用 `S(A)` 两次（同 tick）或连续快速调用 | 上下文内串行/单飞：不产生两个基于同一父的重复修订（或重复但等价去重不多写 ref）；同一设备 ref 不并发 PUT（日志按 owner 断言）；最终状态稳定，Σ |
| B-09 | P2 | A 本地已有条目 | 连续执行 5 次编辑（改不同字段/增删）后只调用一次 `S(A)`；再调用一次 | 只产生一个包含最终快照的本地提交（或按实现批量但可观测规则一致）；最终字段 stamps 反映最后一次变更；重复 `S(A)` 零写 |

### 5.3 C. 两端合并语义（L1，真实 HTTP，固定顺序与反向顺序各跑一次）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| C-01 | P0 | A、B 初始已同步同一空/基线状态 | A 新增 x1，B 新增 x2；分别执行 S(A)→S(B) 与 B→A 两种顺序；再各自同步一轮 | 两端最终都有 x1,x2；无 RC；无墓碑；`converged(A,B)`；反向顺序规范化结果相同；Σ |
| C-02 | P0 | 基线含条目 X | A 改 X.note；B 改 X.tagIds（新增标签并挂到 X）及 X.issuer；按 A→B 同步再 B→A（及反序） | X 同时含双方修改字段；无 RC（核心验收）；stamps 各自记录变更字段；两端一致；不丢任一改动；Σ |
| C-03 | P0 | 基线含条目 X | A、B 同改 X.label 为不同值且 logicalTime 不同（时钟可控）；按两种顺序同步 | 两端以 `(logicalTime,deviceId)` 同一胜者；存在同 id 的 RC（base/ours/theirs/winner/sideStamps 完整，双方均非 null）；败者内容可从 RC 读取；两端 RC 集合一致；重复同步不再新增 RC；Σ |
| C-04 | P0 | 基线含条目 X | A 改 X.note；B 删除 X；按两种顺序同步，再各做 2 轮同步 | X 保留 A 的修改并存在删改对撞 RC（记录删除侧 ours/theirs 为 null 及保留内容）；后续同步不反复复活/消失；两端一致；Σ |
| C-05 | P0 | 基线含条目 X | A 删除 X；B 未动；同步；B 离线新增 Y 后再同步；再同步一轮 | 删除传播到 B（B 本地 X 消失）；B 新增的 Y 保留；墓碑两端一致；无 RC（纯删除）；Σ |
| C-06 | P0 | 基线含标签 T1/T2 与条目引用 | A 新增标签 T3、删除 T2、改 T1 名；B 新增 T4、改 T1 名为另一值；双方改不同条目字段；同步两轮 | 标签集合按 id 合并：T1/T2/T3/T4 结果确定且两端一致（T1 同名冲突按 stamp/规则）；删除传播但被引用状态确定；无静默丢标签/条目；RC 符合设计；Σ |
| C-07 | P1 | 基线含条目 X | A 改 X.note 且改 order/updatedAt；B 改 X.secret 且改 title 无关条目；双方同时改 `vault.updatedAt`；同步 | note/secret 自动合并无冲突；系统字段按确定性规则收敛一致；不因系统字段差异产生 RC；Σ |
| C-08 | P1 | 基线含条目 X | 双方将 X.period 同时改为 60（相同值，stamp 不同）；同步 | 值取 60；无 RC；结果及 stamp 确定且两端一致（按实现规则取较大/合并）；重复同步稳定 |
| C-09 | P1 | 基线含 X.tagIds=[t0] | A 加 t1，B 删 t0；同步；另构造 A 加 t1、B 加 t2 无冲突路径 | 不同元素加/删：最终集合保留新增 t1 且 t0 被删除（保留新增 + 删除传播），不记 RC（Ruling A-04(b)/主设计 §7.3.4），不静默删；双方加不同为并集无 RC；两端一致；Σ |
| C-10 | P1 | 基线含 X.matchRules 与无 base 的新 id | A/B 改 matchRules 不同规则；另一场景双方各自新增同 uuid 条目不同内容；同步 | 数组字段冲突记 RC 且胜者一致；同 id 新条目冲突按 stamp 胜者且败者保存；两端一致；Σ |
| C-11 | P1 | 基线含条目 X 与标签 T | A、B 都删 X；双方都删 T；再一端重建 T 同 id | 双方都删：墓碑保留且一致；重建同 id 移除墓碑并保留新内容；旧内容不复活；Σ |
| C-12 | P1 | 基线含多个同 order 条目 | A 重排 order；B 删除一个条目/新增另一个；双方改相同条目不同字段；同步 | 排序结果两端一致；order 相同 tie 稳定（按确定规则）；不产生 order RC；Σ |
| C-13 | P2 | 基线含 20 个条目 | A、B 各改 10 个不同条目的不同字段并各自新增/删除；同步 | 快照完整包含所有修改/新增/删除结果；无 RC；请求数与条目数无关（不逐条请求）；Σ |

### 5.4 D. 多端、离线与同步顺序（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| D-01 | P0 | 3 实例 A/B/C 初始同步到同一基线 | 三方离线各改不同条目/字段；依次 S(A)→S(B)→S(C)；再各同步到稳定 | 最终三方 `converged`；所有改动存在；无 RC（互不冲突）；墓碑一致；Σ |
| D-02 | P0 | 同上操作集（含字段冲突、删改对撞、标签） | 分别以 A→B→C、C→B→A、先 A/C 同步再 B、三端并发等多种顺序执行并排空 | 所有顺序得到相同规范化 vault、tombstones、stamps、RC 集合（同 id/winner/resolved）；Σ；顺序无关性成立 |
| D-03 | P0 | 基线含条目 X | A/B/C 将 X.note 改为三个不同值，logicalTime 依次不同；按不同顺序同步并排空 | 最终值唯一确定（全序最大 stamp）；另外两个值都必须可从 RC（含合并产生的多条 RC 或合并记录）追溯，不静默丢；三方 RC 集合一致；Σ |
| D-04 | P1 | 2 实例，长离线 | A/B 各自多轮编辑（增/改/删/解决），期间不同步；交替执行 S 直到双方稳定（不注入故障） | 意图账本每条操作有归宿（最终值或被后续显式操作覆盖或 RC 败者/墓碑）；`converged`；无数据丢失；Σ |
| D-05 | P1 | A 已同步基线，之后离线 | A 离线连续执行新增 3、改 2、删 2（不读云端）；联网一次 `S(A)`；B 同步 | A 的离线编辑以单修订（或合法批量）发布并保留删除墓碑；B 收到全部结果；B 的本地未发布改动不丢；Σ |
| D-06 | P1 | 3 实例互未两两同步，A/B/C 各有新头 | 只对 A 做一次同步（B/C 尚未同步），观察 A 的合并修订；随后全部排空 | A 的 MR `parents` 是去重排序后的 `[A 旧头, B 头, C 头]`（已包含的头不列）；`generation/logicalTime` 正确；排空后三方一致；Σ |
| D-07 | P2 | A 落后多个头且期间历史清理发生 | A 离线，B/C 同步多轮并触发清理删除 A 已知祖先；A 修改后联网同步；重复同步 | 缺失祖先触发降级合并而非失败；内容不丢；墓碑生效；重复同步稳定；Σ |

### 5.5 E. 同步过程并发与请求交错（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| E-01 | P0 | A、B 同一起点，无本地改动 | 服务端 barrier 强制“A、B 都完成读 refs”后放行写；`S(A,B)` 并发；再各 `S` 一轮 | 双方只写自己的 ref 与不可变修订，无同一对象覆盖；无 `If-Match` 请求；最终 `converged`；修订图合法；不出现内容回滚；Σ |
| E-02 | P0 | A、B 同一起点且各有本地修改（不同字段/不同条目/同字段） | 同 E-01 并发（覆盖三类修改分别跑）；再排空 | 双方各自的本地修改不丢；同字段冲突按确定性胜者 + RC；最终 `converged`；无“先写内容被覆盖丢失”；Σ |
| E-03 | P0 | 与 E-01/E-02 相同操作集 | 对照组：完全串行 A 完成后 B；实验组：服务端确定性交错（A list、B list、A get、B get、A put rev、B put rev、A ref、B ref） | 两组最终规范化结果相同；请求序列均无覆盖写；Σ |
| E-04 | P1 | A 写 ref 后 B 的 list 暂时看不到 A 的 ref（list 延迟）；另 A 也未看到 B | 并发 `S(A,B)` 并配置 list 缓存快照；之后解除延迟再同步 | 本轮至少一方完成合并或各自发布不覆盖；不因看不到而对已存在内容重复产生无意义分支；解除后收敛；无孤儿 ref→missing；Σ |
| E-05 | P1 | 3 实例同一起点 | 三者并发 `S(A,B,C)`；重复 2 轮直到稳定；统计修订数与请求 | 收敛一致；无行级覆盖；收敛后零写；等价合并去重生效（修订总数增长有界，不出现每轮每端新增 MR 的“合并提交风暴”）；Σ |
| E-06 | P1 | A、B 同一起点；A 有本地修改 | A 在“修订已 PUT、ref 尚未 PUT”处被屏障挂起；B 完整同步并推进头；放行 A 写 ref；再同步 | A 写 ref 不覆盖 B 的 ref（不同 key）；A 下一轮以 B 头为父合并收敛；不丢任何一方修改；无 ref→missing；Σ |
| E-07 | P1 | 已有超过窗口的旧修订与当前头；B 正在读取某旧修订做合并 | A 触发清理同时 B 从旧头拉取父链（服务端 hook 让 DELETE 与 GET 交错）；对当前头/窗口内修订做删除监控 | 清理不删除任何当前 ref 头、窗口内（HISTORY_WINDOW 代内）修订或另一设备刚写的头；若 B 采到缺失父则走降级合并不丢内容；否则结果一致；最终收敛；清理监控零违规；Σ |
| E-08 | P2 | A、B 各自产生针对同一碰撞的 RC（各自本地记录） | 两端分别同步，再合并；检查 RC 集合 | 同一确定性 id 只保留一条（并集去重）；resolved/resolvedStamp/sideStamps 按规则合并；两端一致；不重复计数 |

### 5.6 F. 故障、崩溃、重试与失败隔离（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| F-01 | P0 | A 有未发布本地修改；云正常 | 注入下一匹配 `PUT revisions/*` 返回 500 且不提交；`S(A)`；解除后 `S(A)` | 本轮失败：无 ref 写（无 ref 指向缺失修订）；本地用户改动保留（工作区不丢）；原 `localHead` 不前移；下轮成功，收敛；Σ |
| F-02 | P0 | 同上 | 注入 `PUT revisions/*` 提交后返回 500（或连接断开，响应丢失）；`S(A)`；重试；B 同步 | 重试后收敛，内容不丢；最多留下未被引用的孤儿修订；任何 ref 不指向不存在修订；日志同键不同字节覆盖为零；Σ |
| F-03 | P0 | A 有本地修改 | A 在“修订 PUT 成功、ref PUT 前”崩溃（实例冻结）；`restart(A)` 用同一持久存储重建；`S(A)` | 重启后未发布修改仍存在（脏判定成立）；重试可复用或新建修订但最终 ref 指向有效修订；旧孤儿无害可清理；B 同步后收敛；Σ |
| F-04 | P0 | A 有本地修改 | 注入 `PUT refs/<A>.json` 返回 500（不提交）；`S(A)`；解除后重试 | 修订可能已存在但 ref 未更新；`localHead` 不前进到未发布状态（或实现有持久待发布记录但可在重启后恢复）；无 ref→missing；重试后收敛；Σ |
| F-05 | P0 | A 有本地修改 | 注入 ref PUT 提交后响应丢失；重试多轮；同时 B 也在推进自己的 ref | own ref 最终指向有效修订且不覆盖他人 ref；重复 PUT 同内容幂等（或重写同 head 不改变语义）；收敛；Σ |
| F-06 | P0 | A 有本地修改，B 云端有头；A 已完成本地提交（日志确认） | 注入 `PROPFIND/list refs` 500 或超时；`S(A)`；另用干净实例 C 重复同故障 | A：允许自有修订/own ref 已写（来自本地提交步），但不得合并/应用远端/写合并修订；本地状态安全；C（干净）：`zeroWrite`；解除后均收敛；Σ |
| F-07 | P0 | B 已发布新头，A 需要拉取 | 注入 `GET revisions/<B 头及父>` 返回 500/延迟超时/断连（分别）；`S(A)`；解除后重试 | 本轮停止合并：不改本地 vault/headDoc/workingMeta，不写云端新修订/ref；报错可观测；下轮收敛，内容不丢；Σ |
| F-08 | P0 | 云端存在修订对象（含远端头） | 分别注入/直接损坏某修订：截断字节、翻转密文字节、非法 JSON、非法 base64、信封缺字段、文件内 `id`≠文件名、未知 format；`S(A)` | 停止该源本轮：错误明确、零云端写、零本地改动、不更新 ref、不删除坏对象；其他源不受影响（L-07）；解除后（修复对象）可恢复；Σ |
| F-09 | P0 | 云端修订用口令 P1 加密，实例 A 用错误口令 P2 | `S(A)`；检查云端请求日志与本地状态 | 停止该源本轮：错误明确（口令不匹配/无法解密）；零 PUT/DELETE；本地 vault/head 不变；不删除远端数据；不写 ref；Σ（错误零破坏子集） |
| F-10 | P1 | 存在窗口外旧修订可清理 | 注入 `DELETE revisions/*` 分别返回 500、404（已被删）、超时；`S(A)`；解除后再同步 | 404 幂等容忍；其他错误不破坏本轮已完成的同步结论/本地状态；本轮可跳过清理；后续轮完成清理且不误删当前头/窗口内对象；Σ |
| F-11 | P1 | 各阶段正常 | 对 list refs、get ref、get revision、put revision、put ref、delete 分别注入断网/DNS/连接重置任一次；依次重试到成功 | 每次失败均符合 INV-7：不丢本地改动、不产生 ref→missing、不写非法对象；恢复后收敛；错误消息为中文且不含凭据/token；Σ |
| F-12 | P1 | 云端存在 ref 指向不存在的修订；另有合法 ref | `S(A)` | 无效 ref 被忽略并告警（行为记录/日志可见），不删除任何对象；合法 ref 正常合并；不崩溃；当对端补写目标修订后再同步可恢复纳入；Σ |
| F-13 | P1 | 云端存在损坏 ref：非 JSON、未知 format、head 非字符串/空串、超大文件、额外字段 | `S(A)`；随后删除坏 ref 再同步 | 坏 ref 被忽略/拒绝且不影响其他 ref 与本端状态；零云端写（不尝试修复/覆盖他人 ref）；不静默删除；恢复后收敛；Σ |
| F-14 | P1 | A 需要应用合并结果到本地 | 注入 `persistAdopted`（或本地 vault 写）抛错/存储满；`S(A)`；解除后重试 | 本地 vault 保持原样（不能半应用）；`localHead/headDoc` 不前移；云端可能已有合并修订但无本端 ref 指向也无害；重试后收敛；Σ |
| F-15 | P1 | A 完成同步后需保存本地同步状态 | 注入状态落盘失败（首次保存）；`restart(A)`；再同步 | 本地 vault 与云端结果不丢；下轮能根据旧 head/graph 重建并收敛；不产生重复分支爆炸或重复 RC；Σ |
| F-16 | P2 | 给实例包一层“每次成功响应的幂等重试/重复发送”包装（对 GET/PUT/DELETE） | 对同 key 同字节重复 GET/PUT/DELETE 一次；同时监控同修订 key 不同字节 PUT 次数 | 同 key 同字节幂等无副作用；同修订 key 不同字节 PUT 计数恒为 0（违例即失败）；最终状态一致；Σ |

### 5.7 G. DAG 边界（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| G-01 | P0 | A 与 B、C 各有分叉头且互不包含 | A 同步合并 B/C 头；检查 MR 文档 | MR `parents` = 去重排序后的 `[localHead, ...未包含远端头]`；`generation=max(parent.generation)+1`；`logicalTime=max(parent.logicalTime, 本端时钟)+1`；文档 id 与 key 一致；Σ |
| G-02 | P0 | A 的 localHead 已包含 B 的远端头（B 头是 A 祖先） | A 同步；B 又产生新头且已包含在 A 的图中部分兼容分支 | 已包含的头不重复作为父；MR 父集最小正确；无冗余多父；`generation` 合法；Σ |
| G-03 | P0 | 单远端头（仅 B 新提交），A 本地干净，A 的 localHead 是 B 新头祖先 | `S(A)` | 快进：应用 B 的快照到本地；`localHead=远端头`；无新修订 PUT；A 的 own ref PUT 指向远端头（允许指向他人修订）；`headDoc/workingMeta` 对齐；下一轮 `zeroWrite`；Σ |
| G-04 | P0 | 快进反例：A 本地脏 / 有两个远端头 / A 头与 B 头分叉 | `S(A)` | 不得快进：产生合并修订（或各自合并）；本地修改不丢；父图正确；Σ |
| G-05 | P0 | 构造 criss-cross：两条并行分支分别合并过同一对祖先（两个 LCA） | 两端分别同步，随后互相同步排空；比较结果与两端各自 merge base 选择 | 多 LCA 虚拟基合成：同输入两端得到相同规范化 vault/墓碑/stamps/RC；不因合并顺序不同产生不同结果；无丢改动；Σ |
| G-06 | P1 | 在 G-05 基础上再叠加第三端修改与标签/删除 | 三端按不同顺序排空 | merge base 集合计算正确；重复多轮稳定无新增无意义 MR；结果与预期手工推导一致；Σ |
| G-07 | P1 | 历史清理已删除某端所需祖先（或人为删除中间修订） | 落后端带修改同步 | 缺失祖先触发降级合并；仅墓碑判定删除；内容不丢；结果确定且与其他端收敛；Σ |
| G-08 | P1 | 云端存在无 ref 可达的孤儿修订（由崩溃/失败产生，含有效与损坏各一） | 正常同步；检查合并输入与清理行为；窗口外后触发清理 | 孤儿修订不被当作远端头参与合并（只从 ref 头 BFS）；不因孤儿损坏阻断正常同步（若未被引用不应读取）；清理可删除窗口外孤儿；窗口内孤儿保留；Σ |
| G-09 | P0 | 两实例基于同一组头分别合并出内容完全等价的 MR（同名冲突无/确定性结果） | A、B 依次/并发合并；再互相同步；再重复 2 轮 | 若规范化内容与某已读头相同：不自造新修订，直接令 `localHead` 与 own ref 指向内容相同的头中 id 最小者；随后同步不新增修订（修订数不增长）；稳定到同一头；Σ |
| G-10 | P1 | 图缓存已有祖先结果 | 同轮内先新增修订再查询祖先；外部清理删除某修订后再次查询；模拟 list 看不到新 ref | 缓存不返回过期/错误祖先判定；新增修订立即可见；被删修订视为缺失并走截断/降级处理；不重复创建已存在修订；Σ |
| G-11 | P1 | 恶意/损坏图：父指向自身、两修订互为父（环）、超深链（>1000）、重复父、父 id 不存在 | `S(A)`（对每种构造） | 有界遍历后拒绝或按截断降级，绝不挂死/栈溢出；不写入本地图；不改本地/云端；错误可观测；正常分支（若有）不受影响；Σ |

### 5.8 H. 墓碑语义与降级合并（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| H-01 | P0 | A 删除条目 X 已发布；新实例 C 从零同步（仅读当前头与墓碑） | `S(C)`；C 再本地新增条目后同步 | C 最终不含 X（不复活）；墓碑从当前头快照获得；C 新增不触发 X 复活；所有端墓碑一致；Σ |
| H-02 | P0 | A 删除 X 已发布；人为删除/清理使 B 所需祖先不可得（制造降级） | B 离线修改 X（本地不知删除）；B 同步（降级 base=null） | 墓碑被识别：不把 X 当作“仅对方缺失的新增”复制回来；按设计删改对撞/降级规则处理（保留修改若视为对撞，必须记 RC，不得静默复活或静默丢失）；后续同步稳定；Σ |
| H-03 | P0 | 基线含 X、T | A、B 都删 X 与 T；同步；随后 A 以同 uuid 重建 X（新内容）并同步 | 双方都删：墓碑存在且一致；重建移除墓碑，新内容保留且不被旧内容覆盖；Σ |
| H-04 | P1 | 已产生墓碑 | 连续同步多轮并触发历史清理（旧修订被删）；检查最新头快照 | 墓碑随快照复制，最新修订仍包含墓碑；清理不导致墓碑丢失；所有端一致；Σ |
| H-05 | P1 | 基线含标签 T | 一方删 T/双方删 T/重建同 id T；同步 | 标签墓碑生命周期与条目一致；引用该标签的条目 tagIds 处理按既有模型不损坏；两端一致；Σ |
| H-06 | P1 | base 不可得（降级） | 两端同 id 内容不同（各改不同字段/同字段不同值）同步 | 逐字段比较：相同字段直用；不同字段产生 RC 且胜者按 stamp 全序；输出 `degraded` 可观测；两端一致；Σ |
| H-07 | P1 | 降级场景 | 构造：仅 A 有 X 且 B 从未有 X（无墓碑）；仅 B 有 Y 且 A 从未有 Y；双方都无 Z | 仅凭缺失不推断删除：X、Y 均保留（并集）；Z 不凭空产生；与有墓碑删除的对照行为不同；Σ |

### 5.9 I. 冲突记录生命周期（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| I-01 | P0 | A、B 同改 X.note 不同值（各自基于同一起点） | 两端各自同步前已在本地检测冲突（如实现按需检测）；同步合并后比较 RC | 两端检测/合并得到的 RC id 相同（确定性输入：kind+targetId+field+排序后双方 stamp）；RC 字段完整（base/ours/theirs/winner/sideStamps）；不因合并顺序出现两条；Σ |
| I-02 | P0 | 已存在未解决 RC（字段级），两端已同步 | A 在 UI 选择一方值作为新值并把 RC 标 resolved（普通本地提交）；`S(A)`；`S(B)` | A 产生新修订（字段值新值 + resolved=true/resolvedStamp）；B 同步后看到同一 id 已解决并更新本地 workingMeta/镜像；未解决计数下降；不丢其他字段；Σ |
| I-03 | P0 | 未解决 RC 且当前字段值恰好已等于 winner | A 仅点“确认解决”（字段值不变）；`S(A)`；B 同步 | 因 workingMeta 变化被判脏：新修订提交并传播 resolved；`zeroWrite` 不被误触发为“无变化”；两端 resolved 一致；Σ |
| I-04 | P0 | A 有未解决 RC；B 仍离线且已准备再次改同字段 | A 解决并同步；B 用新 stamp 改同字段后同步（与 A 解决并发/交错） | 新 stamp 产生新冲突 id（不覆盖旧 id）：旧记录保持 resolved，新记录 unresolved 且保存双方内容；不静默吞掉 B 的新改动；两端 RC 集合一致；Σ |
| I-05 | P1 | 未解决 RC 两端 | A、B 各自把字段改为不同新值并各自标记解决（并发解决）；同步排空 | 字段级合并按 stamp 产生确定结果；旧 RC 的 resolved 合并保持 true（单调 OR）且 resolvedStamp 取全序大者；若产生新字段冲突则有新 id 且 resolved 状态独立；两端一致；Σ |
| I-06 | P1 | 同一 RC 一端 resolved=true（小 resolvedStamp），另一端未设置/较小 | 合并；再反向合并；重复合并 | `resolved` 并集 OR 单调不回退；`resolvedStamp` 取全序较大者；重复合并不改变结果；Σ |
| I-07 | P1 | 构造 105 条已解决 + 5 条未解决 RC | 保存/合并/同步到两端；检查裁剪 | 已解决按 `resolvedStamp` 保留最新 100（并列时按确定性规则），裁剪结果两端相同；未解决 5 条全部保留；裁剪后修订体积下降；Σ |
| I-08 | P2 | 存在未解决 RC，同时本地已有旧版遗留冲突记录 | 同步后检查本地 `mergeConflicts`/徽标计数与 UI 数据；再解决并同步；触发历史清理 | v2 未解决 RC 镜像到现有 ledger（计数与列表），已解决从计数中退出；旧遗留记录原样保留不转换；不新建伪造 OTP 条目；历史清理不影响当前头中的 RC；RC 内容保持加密（N-01） |

### 5.10 J. 本地状态、回声与崩溃恢复（L1/L4）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| J-01 | P0 | 两端完成收敛 | 各自下一轮 `S`；检查日志与本地状态 | `zeroWrite`；`headDoc.vault` 与工作区、`workingMeta` 规范化对齐；不产生新修订/新 RC/新墓碑；Σ |
| J-02 | P0 | 桌面 auto 路径（内容门基线存在）或等价内容门测试宿主 | 应用一次同步结果（含系统字段 rev/updatedAt/order 规范化）；自动触发下一轮 auto sync | 同步落地不触发“本地已改”回声；内容门不阻断 v2 拉取；不产生冗余云写；零写且本地内容保持；Σ |
| J-03 | P1 | 两个源 A/B 启用；库加密开启 | 同步 A/B；检查本地存储键与内容；在锁定/无 secret 状态调用同步 | 状态按源隔离保存，互不污染；headDoc/workingMeta 经 seal 密封（存储原文无 vault 明文）；锁定态不落盘/不发网络；只更新对应源状态 |
| J-04 | P1 | 本地同步状态存在 | 损坏状态 JSON / 换 DEK 使 unseal 失败；`S(A)`；检查本地 vault | 状态读取失败按设计保守恢复（不阻断同步、不抛未捕获异常）；本地 vault 数据不丢；不把本地误判为干净而覆盖云端；重新同步可收敛；Σ |
| J-05 | P1 | A 有本地修改/待合并状态 | 分别在四个崩溃点冻结重启：本地提交写入前、修订 PUT 后 ref PUT 前、合并结果应用前、应用后状态保存前；每次 `restart(A)` 后同步并排空 | 各点重启后：本地用户改动不丢；`localHead` 与已应用/已发布状态一致；最终收敛；无 ref→missing；无重复内容分支增长；Σ |
| J-06 | P1 | 源已有旧版 `SourceSyncState` 记录 | 首次启用 v2 并同步；检查旧键与新键 | 旧 `SourceSyncState` 原样保留（分键、不被覆盖）；新的 v2 状态独立读写；回退旧路径（L-05）仍可读旧状态；再次启用 v2 续用本地 head |

### 5.11 K. 跨 JS 上下文租约与并发（L1/宿主）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| K-01 | P0 | 两个上下文共享同一本地存储与同一 `deviceId`、同一活跃 lease 后端；云可访问 | 同一时刻两个上下文各自触发 `S`（并发入口）；观察租约与请求日志 | 只有一个获得租约并进入协议读写；另一返回“另一上下文正在同步”跳过态且零云请求；日志只有一个上下文的完整请求序列；同设备 ref 不被并发覆盖；Σ（INV-11） |
| K-02 | P0 | 上下文 A 持有租约并在同步中（屏障暂停） | 上下文 B 触发自动/手动同步；释放 A 后再让 B 重试 | B 被拒/跳过（不排队造成双写），无云请求；A 完成后释放；B 重试成功并收敛；A 的 ref 未被 B 覆盖；Σ |
| K-03 | P0 | A 持有租约，在持有期间崩溃（不显式释放）或超过租约 TTL | 用假时钟推进 TTL / 触发宿主回收；B 触发同步 | 租约可过期/释放，不永久死锁；B 获得租约后正常同步收敛；A 遗留的未完成写入不影响收敛；Σ |
| K-04 | P1 | 两个不同源（不同 syncRoot）与同一源 | 并发同步不同源；再并发同步同源 | 不同源可并行且互不阻塞；同源互斥；同一上下文内的 single-flight 不与租约自锁（重入不入队死锁） |
| K-05 | P1 | 宿主不提供租约/获取 API 抛错/Web Locks 不可用 | 触发同步并检查路由与日志 | v2 不启用：整源回退旧路径（写旧单对象，不写 refs/revisions）；旧路径正常收敛；无“无租约仍进 v2”情况；Σ（INV-12） |
| K-06 | P2 | A 持有租约 | 重复调用释放句柄/异常释放（非持有者释放）；再次获取 | 释放幂等；非持有者释放无效且不破坏现有租约；再获取语义正常；无死锁 |

### 5.12 L. 多源角色与路由/回退（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| L-01 | P0 | primary（WebDAV，overwrite，白名单，有租约）+ replica（WebDAV）启用 | primary 经 v2 合并出结果（如 C-02 场景）；本地落地；replica 收敛流程运行；检查 replica 老对象内容与请求日志 | replica 旧单对象最终内容等于 primary 合并结果（经现有 replica 收敛）；replica 不写 `refs/`、`revisions/`；primary v2 结果不被 replica 覆盖；Σ |
| L-02 | P0 | 同上 | 检查 primary v2 命名空间对象与旧单对象；检查 replica 的请求路径 | v2 引擎不写旧单对象（迁移/导入仅读）；replica 流程不触碰 primary 的 `syncRoot`；primary 的 v2 命名空间保持原样；旧单对象与 syncRoot 互不覆盖；Σ（INV-12） |
| L-03 | P0 | 准备源配置矩阵：primary+overwrite+白名单+租约；primary+keep；replica；非白名单 provider；primary+overwrite 但宿主无租约 | 对每种配置执行一轮同步；断言请求日志与写入路径 | 仅第一种走 v2（出现 refs/revisions 读写、按 v2 协议）；其余走旧路径（写旧单对象/keep 时间戳对象，无 refs/revisions 请求）；同一轮同一源只调用一个引擎；无命名空间交叉；Σ |
| L-04 | P1 | 两个源，原 primary 与 replica；用户改变 primary 角色/新增源成为 primary | 触发新 primary 首次同步；检查新/旧命名空间与迁移行为 | 新 primary 按 §8 首次升级迁移（读旧对象→首修订）；旧 primary 留旧命名空间不自动迁移；不存在两个 primary 同时走 v2；启用/角色归一与现有 `normalizeSourceRoles` 一致；Σ |
| L-05 | P1 | 源已 v2 同步过；开发/排障回退开关切换 | 关闭 v2 走旧路径同步一轮；再启用 v2 同步 | 旧路径继续从旧对象读写（不触碰 v2 命名空间）；v2 命名空间保持原样；再次启用 v2 从既有 `localHead` 续用，不丢不重复导入；旧 `SourceSyncState` 保留；Σ |
| L-06 | P1 | keep 源与多 replica；既有旧路径测试夹具 | 运行旧路径回归集：keep 滚动保留/readPath 读写分离、replica 误配置并入不丢、manual preview 零写、冲突副本安全序 | 既有行为不变（回归全绿）；keep 源不进入 v2；replica 新对象/旧对象语义一致；不丢数据；Σ |
| L-07 | P2 | primary + 2 个 replica，其一故障（500/断网） | 同步；检查 primary 结果与成功 replica；解除故障再同步 | primary v2 已落地并前移 head；成功 replica 收敛；失败 replica 不影响 primary/其他 replica，下轮重试成功；Σ |

### 5.13 M. 旧格式迁移与旧客户端共存（L1）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| M-01 | P0 | 旧单对象存在（旧信封旧客户端写入的 vault）；本端无未同步改动；首次启用 v2 | `S(A)`；比较旧对象字节与 v2 布局；解密首修订 | 旧对象被解出并作为无父首修订发布（`parents=[]`），`localHead` 指向它；旧对象字节不变、不被删除/改写；新命名空间只含新布局；下轮零写；Σ |
| M-02 | P0 | 旧单对象存在；本端有未同步本地改动；旧 `SourceSyncState.baseSnapshot` 可用 | 首次启用 v2 执行 `S(A)`（宿主仅在 `headDoc` 为空时提供旧 `baseSnapshot`） | 以旧 `SourceSyncState.baseSnapshot` 为共同祖先做本地与旧对象的三方合并（base 缺省或无效则降级两方合并），再以合并结果为首个修订发布；本地改动与旧对象内容均不丢；冲突按规则记录/保护；旧对象不变；Σ |
| M-03 | P0 | A 已迁移并 v2 运行；旧客户端仍写旧单对象（改内容/新增条目） | 旧对象内容变化（规范 hash 改变）；`S(A)`；记录 `legacyImportedHash`；再次 `S(A)` | 检测到 hash 变化：把旧对象作为无父修订来源落地并入 DAG 正常合并（墓碑未知走降级规则），旧对象内容进入最终 vault；更新 `legacyImportedHash`；不重复导入同一 hash；旧对象不修改；Σ |
| M-04 | P0 | A 已迁移；旧对象不再变化 | 连续多轮 `S(A)` 与其他端同步 | 仅多一次旧对象读取；不重复导入、不新增修订、零写（除正常其他端变化）；`legacyImportedHash` 稳定；Σ |
| M-05 | P1 | 首次迁移场景；服务端记录请求顺序 | `S(A)`；检查日志顺序与引擎调用 | 迁移与旧对象检查在取得租约后、访问任何 `refs/`/`revisions/` 之前执行（日志顺序：租约获取→旧对象 GET→refs/revisions）；同一轮不同时调用旧引擎与 v2 引擎写 primary；Σ |
| M-06 | P1 | 旧对象存在但口令不匹配/损坏；首次 v2 启用 | `S(A)` | 停止该源本轮：错误明确；零云端写（不写首修订/ref）；本地不变；旧对象保留原样；修复/更换口令后可继续；Σ |
| M-07 | P2 | 旧对象与 v2 当前内容规范等价（或旧对象不存在且本地空/非空） | 首次启用与后续 `S(A)` | 等价时不自造无意义修订（按设计规则跳过或仅记录 hash）；不存在旧对象时本地有内容以首修订发布、空库不提交；不出现空修订或重复导入；Σ |

### 5.14 N. 安全与加密（L1/L0）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| N-01 | P0 | 数据含哨兵字符串（ issuer/label/secret/note/标签名/matchRules 模式/冲突双方值），完成多轮合并与冲突 | 同步后读取 `syncRoot` 下所有对象原始字节与 JSON 文本，以及 refs | 所有修订对象均不含任何哨兵明文及其 base64 形式；`refs/*.json` 仅含 `format/head/updatedAt` 与随机 UUID 格式 id；无 vault/冲突/墓碑明文泄漏；修订密文可正确口令解密（N-02）；本地状态文件经 seal 不含明文（J-03）；Σ（INV-6） |
| N-02 | P0 | 至少一条用默认 `balanced` KDF 档生成的修订与一条 `fast` 档 | 用正确口令解密；用错误口令解密；篡改 KDF 参数声明超限/过小；检查结构 | 正确口令可解且 vault 与发布内容一致；错误口令失败；超限 KDF 按既有钳制拒绝（不耗资源）；信封格式复用现有 `backup/envelope` 语义不降级 |
| N-03 | P0 | 云端已有有效修订与 ref | 对修订分别篡改密文 bitflip/截断/替换信封字段/删除字段/写未知 format/改文件内 id；`S(A)` | 解密或校验失败：停止该源、错误明确；零云端写（不“修复”恢复）；本地 vault/head/workingMeta 不变；不更新 ref；坏对象不删除；Σ |
| N-04 | P0 | 云端有效修订，实例口令错误 | `S(A)`（在本地有/无改动两种前置下） | 无云端 PUT/DELETE；本地状态不变；不把远端密文当损坏删除；错误可观测；修正口令后同步恢复正常且不产生冲突副本；Σ |
| N-05 | P1 | 构造恶意 ref/对象名：`refs/../x`、含 `%2e%2e`、NUL/控制字符、超长、保留名（Gist 用） | 通过 Mock 服务注入列表/ref 内容；`S(A)`；检查请求路径与本地文件操作 | 键校验拒绝/忽略非法项，不发生越界写/读（日志无规范外路径）；不影响合法 ref；错误可观测；不崩溃；Σ |
| N-06 | P1 | 监控所有用例的修订写入日志 | 对所有 L1 用例汇总检查：同一 `revisions/<id>` key 的 PUT 次数与字节摘要 | 每个修订 key 最多一次 PUT 且字节永不改变（修订不可变）；违例即失败（防止 id 冲突复用/随机源退化）；Σ（INV-5） |
| N-07 | P2 | 多源不同口令/不同 DEK；库加密启用 | 同步多源；锁定状态触发同步；检查日志与落盘 | 本地 headDoc/workingMeta 密封落盘，锁定态不落明文/不发网络；日志/错误消息不含 vault 明文/口令/token；不同源/口令互不串解密；一源损坏不影响其他源；Σ |

### 5.15 O. 存储适配器契约与 provider 差异（L2）

通用契约套件 `storeContract.ts` 对每个适配器实例运行（O-01..O-04 为所有 provider 必过项）。

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| O-01 | P0 | 任意适配器，空存储/有数据 | `list('')`/`list(prefix)`/`list(不存在前缀)`；`get` 不存在 key（含父集合缺失）；put/get 空字节、全 0、随机二进制、大对象（1MB+） | list 返回完整集合（内部跟随分页），无结果返回空数组；get 不存在返回 null 不抛“不存在”错误；put 后本端 get 字节完全一致（sha256 相等）；无隐藏字符/编码转换（字节保真） |
| O-02 | P0 | 任意适配器 | 使用任意层级 key（单段、多段 `/`、空格/中文/`%`/`+` 等合法字符）；两个客户端并发 put 不同 key；同一 key 覆盖写 | key 映射往返一致；不同 key 并发写均保留互不覆盖；同 key 覆盖得最后写入者内容（记录顺序确定）；list 前缀准确（只含前缀内 key，不含兄弟前缀） |
| O-03 | P0 | 任意适配器 | put → delete → list/get；delete 不存在 key；delete 后再 put 同 key | delete 后 list 不含且 get 返回 null；delete 不存在按契约幂等或明确错误（所有适配器一致并在测试中固定）；重新 put 可见 |
| O-04 | P0 | 任意适配器；服务端/ fake 记录请求 | 记录所有请求头；让服务端对 `If-Match`/`If-None-Match` 返回 412/428 或移除 ETag 响应头 | 适配器不发送条件头；不依赖 ETag/锁/元数据/mtime；服务端拒绝条件头或缺失 ETag 时所有操作仍成功；不做条件写重试 |
| O-05 | P0 | 各 provider | 配置 `objectPath`：根、多级目录、尾斜杠目录；把旧单对象文件放在同一父目录并存在 | `syncRoot` 由 objectPath 派生且与旧单对象并存互不覆盖；不同源（不同 objectPath）互不干扰；路径归一正确（无重复斜杠/越界/相对段） |
| O-06 | P0 | Mock WebDAV，配置无 ETag、拒绝深度 infinity、多种命名空间/href 形态 | 运行契约套件；另检查请求日志与方法序列 | 使用 GET/PUT/DELETE/MKCOL/PROPFIND Depth 1（不含 infinity）；PUT 前逐级 MKCOL（405 已存在容忍）；GET 404/409 处理；207 XML 多种前缀/百分号 href 正确解析为 key；无锁/条件请求依赖 |
| O-07 | P1 | Mock WebDAV，大量对象（>300）与多层目录 | 写入多层 key；设置部分对象 list 延迟可见；执行 list | 跟随目录逐层列出全部可列 key（无截断/漏层）；延迟可见对象在可见后出现在 list；get 仍可取隐藏对象（契约区分） |
| O-08 | P1 | S3 fake HTTP（可配置每页大小），凭据固定 | 预置 >页大小对象（含多级 prefix/特殊字符）；运行契约套件；检查 ListObjectsV2 请求 query | continuation-token 跟随直到 `IsTruncated=false`，全量返回；prefix 与 objectPath 派生正确；404→null；SigV4 签名/日期/编码与既有测试一致（回归）；并发不同 key 均保留 |
| O-09 | P1 | Google Drive fake HTTP（支持 files.list 分页、创建、上传、删除、文件夹） | 多段 key 映射为父子目录树；预置多页子项；两客户端并发 put 不同 key 于同一新建父目录；delete/get/list | key 各段映射为目录/文件，查询限定 parent+mimeType 不误匹配用户同名文件；分页 `nextPageToken` 跟随完整；并发创建目录的竞争不丢任一 key（重试/去重）；404→null；delete 后 list/get 符合契约 |
| O-10 | P1 | OneDrive fake HTTP（children 分页 `@odata.nextLink`） | 同 O-09 的层级 key、分页、并发共享父目录、404/删除用例 | path/item 映射正确；多段 key 自动建目录；分页完整；并发共享新父目录均可见；404→null；不越界删除其他目录同名文件 |
| O-11 | P1 | Gist fake HTTP（实现单 gist 多文件 PATCH 语义） | 任意逻辑 key（含 `/`、特殊字符、长 key、可能冲突的相邻 key）；两客户端并发 put 不同 key；delete；超大单文件返回 `truncated:true` | key 编码为无 `/` 的前缀文件名，映射唯一可逆且避开保留名/长度限制；PATCH 请求体 `files` 仅含目标文件（不读改写其他文件），并发不同 key 均保留；delete 置空且 list 过滤空文件；get 遇 truncated 抛明确错误（不静默返回截断内容）；所有文件名在 GitHub 限制内 |
| O-12 | P1 | 每个 provider fake 可注入 401/403/500/超时/网络失败 | 调用适配器方法；检查抛错对象；代理配置透传 | 401/403 抛带数字 `status` 的 `CloudHttpError`（`isAuthError` 可判）；5xx 抛中文错误含状态码；网络失败错误不含 token/query（仅 host+pathname）；代理参数经 `cloudFetch` 透传；404 仅在 get/exists 按契约转 null，其他方法按错误处理 |
| O-13 | P1 | 适配器能力表与路由代码 | 逐一 provider 跑契约套件；检查能力标记与路由单测 | 仅全部契约通过（含并发不同 key 不覆盖）的 provider 标记 v2 可用并进入白名单；未通过者 v2 路由排除并回退旧路径（有文档/界面标注依据）；能力标记与路由实现同源一致 |

### 5.16 P. 性能与容量边界（L1，宽松门槛，结构断言优先）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| P-01 | P0 | 生成 ≥2000 条目（含标签/备注）的 vault | 首次同步；随后只改一个条目一个字段再同步；统计请求数与耗时 | 请求数有界且与条目数无关（不逐条 GET/PUT，仅 list refs、必要 revision 读写、1 修订 PUT + 1 ref PUT）；修订内容含完整快照且 diff 只更新该字段 stamp；耗时不超宽松基线（记录基线，作为非脆弱性能冒烟） |
| P-02 | P1 | 生成超过 `HISTORY_WINDOW`（默认 64）代的历史修订，多个当前头 | 触发清理；检查对象集合；再清理一次；模拟 list 滞后（新 ref 暂不可见）时清理 | 仅删除不在任何当前 ref 头的保留窗口内且不可达的旧修订；所有当前头与窗口内可达修订保留；二次清理零 DELETE（幂等收敛）；list 滞后时跳过本轮不误删；Σ（INV-5） |
| P-03 | P1 | 多轮并发同步 + 大量已解决冲突（>100） | 统计云端修订/对象数、冲突记录体积；触发清理 | 对象数收敛有界（无合并提交风暴）；已解决冲突保留最新 100、未解决不裁剪；修订不随轮次无限增长；清理后仍可收敛 |
| P-04 | P1 | 达成收敛稳态（所有头已在本地图） | 记录标记后对每个实例依次再同步 2 轮 | 日志仅 refs 的 list/get；无 `revisions/*` GET（已知头不重复拉取）；无 PUT/DELETE；耗时与轮次线性；Σ（INV-4） |
| P-05 | P2 | 大型修订图与缓存 | 重复 10 轮同步（含多端修改）；观察内存/缓存规模；触发批量清理 | 图/祖先缓存有界（不随轮次无界增长，或按预算淘汰）；清理批量请求不超时、可中断后重试；进程无未处理拒绝 |
| P-06 | P2 | 3 实例、高频并发同步（如 50 轮随机操作+同步；自动化用例为 5 轮缩减版） | 测量收敛时长与修订总数上界 | 最终收敛；修订总数与操作数成线性而非平方/指数；无死锁/超时；Σ |

> **P-06 实现注**：自动化用例 `performance.test.ts` 使用 5 轮缩减版（固定种子、含一轮三端并发同步与线性修订上界/稳态零写/Σ 检查），以控制单测时长；50 轮全量高频压力作为可选手工/夜间验证，核心验收语义（最终收敛、修订数线性有界、无死锁/超时、Σ）不变。

### 5.17 Q. 随机化与模糊收敛（L3，固定种子）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| Q-01 | P0 | 固定种子集（如 50–200 个种子）；3 实例 + Mock WebDAV | 生成器随机：新增/改标量字段/改 tagIds/改 matchRules/删/重建/解决冲突/标签增删改；随机选择实例与同步顺序；随机注入延迟与 list 可见性抖动；最后全员排空同步 | 每轮与排空后 `assertAllInvariants`：三方规范化 vault/tombstones/stamps/RC 集合完全一致（INV-1/2/3）；无异常未处理；所有种子通过 |
| Q-02 | P0 | 同 Q-01，启用意图账本 | 逐 op 校验最终归宿 | INV-1：每条用户编辑要么在最终 vault 的值中、要么被后续显式操作覆盖、要么作为某 RC 的 `ours`/`theirs`/`base` 保存；无静默丢失 |
| Q-03 | P0 | 同 Q-01 | 仅检查无修改对撞的删除集合 | INV-2：被删除且无并发修改（或修改已被用户显式处理）的条目最终不存在；有修改对撞的条目保留且可追溯；墓碑三方一致 |
| Q-04 | P0 | 同 Q-01，随机故障模式 | 在随机请求点注入 5xx/超时/丢响应/延迟 list/实例崩溃重启/随机清理 | 故障解除并排空后仍满足 INV-1..INV-12；错误轮不破坏本地状态（INV-7）；排空后再同步 `zeroWrite`（INV-4）；无 ref→missing |
| Q-05 | P1 | 任一 Q 用例失败时 | 记录 `{seed, ops[], syncPlan[], faultSchedule[]}`；用同种子重放；对失败序列执行缩减（删操作/故障直到最小仍失败） | 重放结果确定一致；缩减后的最小序列保存为回归用例（固定种子+步骤）；测试输出包含可复制复现信息 |
| Q-06 | P2 | 同一操作集、不同同步顺序排列 | 固定操作集合，随机/穷举若干同步顺序执行并排空 | 结果 canonical vault、墓碑、stamps、RC 集合等价（顺序无关；冲突 id 相同）；INV-9/INV-3 |

### 5.18 R. 应用/UI 集成与手工验证（L4）

| 编号 | 优先级 | 前置状态 | 操作步骤 | 预期结果与 oracle |
|---|---|---|---|---|
| R-01 | P0 | desktop 测试宿主（复用现有 store/cloudPlatforms 装配），Mock WebDAV 本地端口；另一测试实例 B 作为对端 | A 本地修改→防抖同步（假时钟推进）；B 修改后 A 自动/手动同步；检查内容门与自动同步路径 | 桌面防抖触发 v2 同步并实时 HTTP 收敛；auto 内容门命中时不阻断 v2 拉取（降级 pull 仍能拉到对端新头）；仅 primary+overwrite 源走 v2；本地落地不回声；Σ |
| R-02 | P0 | extension 测试宿主（复用 cloudRunnerFactory/syncScheduler 测试装配），Mock WebDAV | 锁定态触发同步；解锁边沿触发 pull-only；对端发布新修订；401/403 场景 | 锁定态零网络请求；解锁后能拉取 v2 新头并落地（含快进/合并路径），不解锁不落盘；凭据失效 401/403 暂停/恢复回归不变；不触发 push 越权写 |
| R-03 | P0 | 两端产生未解决字段级冲突并已同步 | 打开冲突 UI：检查展示字段名、双方值、来源/时间信息；执行“选一方/确认解决”；同步；检查徽标/计数 | UI 展示字段级冲突（不整条二选一）；解决动作产生普通本地提交（含仅确认不改值分支）；同步后未解决计数/徽标递减至 0；旧遗留冲突仍可见；不生成伪造条目 |
| R-04 | P1 | 手动同步卡与后台 runner 两个入口 | 手动同步有/无合并、旧路径 keep/replica 场景；检查预览确认门 | v2 无预览确认门，手动与后台结果一致；旧路径 manual preview/冲突副本/状态摘要/进度回调保持回归；失败摘要单行截断；onConflicts 对账正确 |
| R-05 | P1 | 真实应用存储：旧单对象存在；旧 SourceSyncState 存在 | 升级后首次同步（桌面与扩展各一）；回退开关切换；旧客户端写旧对象 | 迁移路径正确（旧对象只读、首修订发布、无未同步改动丢失；首次迁移可只读旧 `baseSnapshot` 参与三方合并）；旧状态键保留不写回；回退/再启用续用不丢；旧客户端共存不破坏新命名空间 |
| R-06 | P1 | 常驻 Mock WebDAV 脚本；两台桌面实例（不同用户数据目录）或两个浏览器 profile | 按手工清单重复核心场景 1–5（各自新增、不同字段合并、同字段冲突、删改对撞、删除传播与离线新增），再验证冲突解决与跨上下文租约（同 profile 多窗口） | 现象与自动场景一致：日志可见各自 ref/合并头；最终内容一致；无静默丢改动；租约下多窗口同时触发只有一个同步 |
| R-07 | P2 | 真实应用 + 1000 条目数据；3 实例 | 三实例混合顺序/离线/断网重连长稳冒烟；记录耗时与请求数 | 无崩溃/死锁；最终收敛；耗时在可接受范围；云端对象数有界；手工记录归档 |

---

## 6. 主设计 §10.3 场景矩阵的可追溯映射

| 主设计编号 | 覆盖场景 |
|---|---|
| 1 | C-01、C-13、D-01 |
| 2 | C-02、C-07 |
| 3 | C-03、I-01 |
| 4 | C-04、H-06、H-07 |
| 5 | C-05、D-05 |
| 6 | H-02、G-07 |
| 7 | C-06、C-09、H-05 |
| 8 | E-01、E-02、E-03、E-05 |
| 9 | F-01..F-06、F-12、F-14、B-08、E-06、E-08 |
| 10 | D-01、D-02、D-03、D-06 |
| 11 | B-02、P-04、Q-04 |
| 12 | G-09、E-05 |
| 13 | G-07、H-01、H-02、P-02、H-04 |
| 14 | M-01..M-04 |
| 15 | INV-5、G-01..G-08、N-06、P-02、Σ |
| 16 | I-01..I-06 |
| 17 | K-01..K-05 |
| 18 | L-01、L-02、L-03 |
| 19 | L-03、L-06、L-07、O-13 |

---

## 7. 测试编写与执行顺序

### 7.1 依赖关系与建议顺序

1. **先行（无 Mock 服务依赖，可立即写）**
   - L0：A-01..A-11 的 `mergeState`/stamps/RC/canonical/RevisionDoc 单元与属性测试，A-12 DAG 工具测试；
   - 测试夹具骨架：`MemoryStorage` 包装、意图账本、假时钟/PRNG、`revisionGraph` 解析器（可先对手工构造文档单测）。
2. **Mock 服务与最小闭环（依赖 Mock WebDAV 核心 + 故障旋钮）**
   - Mock WebDAV 基础能力自测（方法/认证/207/MKCOL/无 ETag/条件头拒绝）；
   - L2 WebDAV 契约（O-01..O-07）——先于引擎，保证底座可信；
   - 夹具接真实 HTTP + 租约 fake；B-01、B-02、B-03、B-05（单端基础/零写/本地提交/脏负例）、C-01、C-02（核心合并验收）。
3. **语义与并发（依赖 Mock 故障注入与屏障）**
   - C-03..C-13、D-01..D-07、H-01..H-07、I-01..I-08、G-01..G-11、E-01..E-08、P-02..P-04；
   - J-01..J-06（回声/状态/恢复）与 B-04/B-06/B-07。
4. **失败、恢复、租约、多源、迁移、安全**
   - F-01..F-16、K-01..K-06、L-01..L-07、M-01..M-07、N-01..N-07；
   - 其中 K-01/K-02/K-05 需夹具/宿主租约抽象先就绪。
5. **其余 provider 契约（与第 3/4 步并行即可）**
   - O-08..O-13：S3/Drive/OneDrive/Gist 的 fake HTTP 适配器测试，不依赖 Mock WebDAV。
6. **随机化（依赖 L0/L1 稳定 + 故障注入完整）**
   - Q-01..Q-06：先小种子集合验证不变量检查器无假阳性，再扩展到约定种子数并留存失败种子回归。
7. **应用/UI 与手工（最后，依赖引擎与宿主接线）**
   - R-01..R-05 自动化；R-06/R-07 手工脚本与清单签收。

### 7.2 准入与准出标准

**准入（开始验收前需满足）**

- 主设计接口冻结：`SyncStore`、`RevisionDoc`、`mergeState`、引擎入口、`SyncLease`、本地状态结构有明确签名/类型；
- L0 测试骨架、Mock WebDAV 与 `SyncLease` 测试替身可运行；Mock WebDAV 自身冒烟通过（含无 ETag、拒绝 Depth infinity、条件头拒绝、提交后丢响应）；
- 每个 P0 场景在实现完成前已写成可运行（可先失败）的测试（TDD 优先）；
- 测试不修改产品代码语义、不引入产品侧测试开关；随机/时钟注入通过依赖参数。

**准出（发布/合入门禁）**

1. **全部 P0 自动化通过**：连续 3 次运行（含固定种子集）无偶发失败；禁止 skip/todo 的 P0。
2. **P1 通过或记录豁免**：任何 P1 失败须给出缺陷/豁免记录与理由；不得静默忽略。
3. **L0 分支覆盖**：`mergeState`、stamps、墓碑、冲突记录、DAG 算法的分支被表驱动/属性测试覆盖（不低于仓库既有覆盖率门槛，核心新模块应显著更高，关键 `base=null`/多 LCA/删改对撞/集合对撞分支全部命中）。
4. **L1 主设计 §10.3 的 19 项矩阵全部有自动用例通过**（见 §6 映射）；`Σ` 在全部 L1/L3 稳定观察点为绿。
5. **L2 契约**：WebDAV 参考适配器全绿；S3/Drive/OneDrive/Gist 中未全绿者不得进入 v2 白名单，且路由回退与界面/文档标注有测试佐证（L-03、O-13）。
6. **L3 随机化**：约定种子集（建议至少 100 个种子 × 3 实例）全部通过；失败种子已缩减并固定为回归；重放确定。
7. **安全验收**：N-01（云端无明文）、N-03/N-04（篡改/错口令零写）、O-04（无 ETag/条件写依赖）、K-01/K-05（租约与无租约回退）全绿。
8. **性能冒烟**：P-01、P-02、P-04 在约定宽松预算内；稳态零写与对象数收敛成立；不要求脆弱绝对耗时门槛进入阻断门禁，但超预算需记录分析。
9. **L4 与手工**：R-01..R-05 自动通过；R-06 手工清单签收（桌面 + 浏览器扩展各至少一例，含冲突解决与多窗口租约）。
10. **无已知高危缺陷**：所有导致丢改动、删除复活、云端 ref→missing、明文泄漏、跨上下文双写、旧路径被破坏的缺陷必须关闭；遗留问题有跟踪记录。

---

## 8. 高风险但容易漏测的场景（重点盯防）

1. **同条目不同字段的细粒度合并与系统字段混入**（C-02/C-07/A-06/A-07）：整条二选一的旧实现惯性容易让 `order/updatedAt` 或集合字段把自动合并降级成冲突；stamps 粒度和字段表必须逐字段覆盖，否则漏掉某字段的冲突/合并语义。
2. **等价合并提交去重与并发同步后的收敛**（G-09/E-05/E-01）：两端基于同一头合并出等价但 id 不同的 MR，若不按规范化内容比较并指向 id 最小头，会无限增长“合并提交风暴”；容易只断言内容相等而漏断言修订数/零写。
3. **祖先缺失/历史清理下的墓碑与删改对撞**（H-02/G-07/E-07）：降级合并最易把已删条目复活或把“缺失”误判为删除；清理与并发读取竞态（读方拿到缺失父）必须单独测，不能只测静态降级。
4. **写修订/写 ref 各崩溃点的恢复与重试**（F-02/F-03/F-04/F-05/J-05）：最容易只测整轮成功/失败，漏掉“提交后丢响应”“修订成功 ref 失败”“list 看不到自己刚写的 ref”“本地提交已完成但后续读失败”这些半完成状态；要断言不出现 ref→missing、不丢本地改动、不重复无效分支。
5. **冲突记录跨端身份与生命周期**（I-01/I-03/I-04/I-07）：冲突 id 必须基于排序后的双方 stamp（参数翻转一致）；“只改 resolved 不改值”也要触发提交；A 解决与 B 新改动并发必须生成新 id 而非吞掉；已解决裁剪 >100 的确定性容易漏。
6. **跨 JS 上下文租约的真实并发**（K-01/K-02/K-03/K-05）：模块内内存锁看似能测过单进程用例，但共享 storage+deviceId 的两个上下文会并发写同一 ref；必须用共享租约后端的两个独立上下文 + 零云请求断言 + 崩溃/超时接管 + 无租约回退旧路径。
7. **旧格式迁移与旧客户端持续共存**（M-02/M-03/M-05/M-06）：容易只测“旧对象存在→首修订”，漏测本端未同步改动先合并、旧客户端继续改写旧对象触发无父导入与 hash 去重、迁移先于 refs 访问的顺序、以及旧对象一字不改。
8. **Provider 细节：分页、层级 key、并发共享父目录与文件名/容量限制**（O-07..O-11）：S3 >1000 分页、Drive/OneDrive 并发建共享父目录导致一侧不可见、Gist 单 PATCH 只提交单文件且不能做读-改-写全量、key→文件名编码冲突与 1MB truncated，都是内存直连测试容易绕过的现实差异。
9. **本地脏判定与回声/内容门交互**（B-05/B-04/J-01/J-02）：同步应用后的系统字段规范化（rev 水位/updatedAt/order）若不剔除或规范化比较，会形成每轮“本地已改”回声与冗余上传；反之只改 resolved 元数据若不纳入脏判定则冲突解决永不传播。
10. **错误注入的“零写”边界**（F-09/F-07/N-03/N-04/F-14）：口令错/密文损坏/非法 ref/应用本地失败时，最容易出现“报错了但还是写了自己的 ref/新修订”或“本地已经覆盖远端旧内容”；需要同时断言云端零或仅合法幂等写、本地状态不前移、坏对象不被删。

---

（完）
