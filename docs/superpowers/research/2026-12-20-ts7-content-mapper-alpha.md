# TS 7 + @vue/content-mapper alpha 试验记录

日期：2026-12-20　分支：`alpha`（基于 `main@019a5ff`）　状态：试验分支，未合入 main

## 结论摘要

- **可行**：全 workspace `typescript ~7.1.2` + Vue 三包改用
  `tsc --runExternalCode --noEmit` 与 `@vue/content-mapper@4.0.0-alpha.15`，替代
  `vue-tsc@^3.4.3`。
- 验证全绿：`pnpm typecheck`（4.2–4.3s，基线 vue-tsc 3.4.3 + TS 6.0.3 为 19.2s，约 4.5x）、
  `pnpm test`（3426 通过 / 2 跳过）、desktop/extension 构建、`check:i18n`、`bump --check`。
- 迁移成本很低：本仓库没有 `vueCompilerOptions`、也没有 `vue-component-meta` / 组件声明文件消费点，
  只需 manifest、lockfile、三个 Vue 包 tsconfig 与 typecheck 脚本。
- content-mapper v4 比 vue-tsc 3 更严格：新检出 2 处 `v-model` 联合类型回写错误（见提交 `9b98649`）。
- **暂不建议合入 main**：`@vue/content-mapper` 仍为 alpha（PR
  `vuejs/language-tools#6170` 截至 2026-12-20 仍为 Draft），Vue 官方 VS Code 扩展 v4 未发布。

## 上游现状（2026-12-20 查询 npm / GitHub）

| 包 | 版本 / 状态 |
| --- | --- |
| `typescript` | `latest = 7.1.2`（native Go 实现；7.1 系列已提供 content-mapper 协议与 `--runExternalCode`） |
| `@vue/content-mapper` | `alpha = 4.0.0-alpha.15`（2026-12-19 发布）；peer `typescript >=7.1.0-beta \|\| >=7.1.1-0 \|\| >=7.2.0-0`（optional） |
| `vue-tsc` | `latest = 3.4.3`，底座 `@volar/typescript@2.4.34` 仍不支持 TS 7（详见 handoff / memory） |
| 上游 PR | `vuejs/language-tools#6170`（`feat/vue-content-mapper` → `master`）仍为 Draft，约 900+ commits；进度清单未勾选项含首次补全 4–8s、泛型组件部分 prop 漏报、`__VLS_` 补全前缀、slot 推断限制；发布检查表仍待稳定 volar.js 3 / `volarjs/services` 与发布 VS Code 扩展 |

## 分支改动

| 提交 | 内容 |
| --- | --- |
| `f7896e6` | `typescript` 全部 5 个 manifest 升至 `~7.1.2`；`packages/ui`、`apps/desktop`、`apps/extension` 移除 `vue-tsc`，新增 `@vue/content-mapper: 4.0.0-alpha.15`（精确 pin）；三包 `typecheck` 改为 `tsc --runExternalCode --noEmit`；三包 `tsconfig.json` 增加顶层 `contentMappers: [{ "package": "@vue/content-mapper", "extensions": [".vue"] }]`；刷新 `pnpm-lock.yaml` |
| `9b98649` | content-mapper 新检出 `MdSegmentedButton` 的 `v-model` 回写联合类型错误（`EntryFormDialog` 的 `tab`、`SettingsPage` 的 `theme mode`）：组件泛型化为 `generic="T extends string"`，两处选项数组显式标注联合值类型 |
| `31136d9` | 移除三包 `src/env.d.ts` 中 `declare module '*.vue'` 兜底声明：content-mapper 已能解析相对/跨包 `.vue` 到真实 SFC 类型，保留兜底反而会在解析失效时掩盖错误 |
| 本文档 | README / README_en 的 typecheck 说明同步 |

说明：

- 本仓库无 `vueCompilerOptions`，不需要向 mapper `options` 迁移；
- 未使用 `vue-component-meta` 或 `Comp.d.vue.ts` 声明文件产物，无相关改动；
- `packages/core` 仅纯 `tsc --noEmit`，不注册 content-mapper；
- 保留 `patches/@vue__runtime-dom.patch`，pnpm 安装时仍正常套用（`node_modules/.pnpm/@vue+runtime-dom@*/.../runtime-dom.esm-bundler.js` 可见 `TOTP patch` 注释）。

## 验证记录

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | 全绿；实测 4.19s / 4.28s / 4.26s（基线 vue-tsc 19.2s） |
| `pnpm test` | 根 30 + core 1153（2 skipped）+ ui 1455 + extension 379 + desktop 409 = 3426 通过，0 失败 |
| 干净安装 | 删除全部 `node_modules` 后 `CI=true pnpm install --frozen-lockfile` 通过；无 `typescript@6.0.3` / `vue-tsc` / `@volar` 残留 |
| 构建 | `pnpm --filter @totp/desktop build`、`pnpm --filter @totp/extension build` 均通过 |
| CI 其余门禁 | `pnpm check:i18n`、`node scripts/bump.mjs --check` 通过 |
| 模板检查探针 | 临时 `.vue` 探针确认 content-mapper 能报：非泛型组件 prop 失配 `TS2322`、泛型组件 `v-model` 回写窄类型 `TS2322`、泛型 `modelValue`/`options` 冲突 `TS2322`、未知 prop `TS2353`（测后已删） |

## 风险与限制

1. **上游 alpha 依赖**：`@vue/content-mapper@4.0.0-alpha.15` 为预发布，协议与选项可能随 PR
   迭代变化；当前精确 pin，升级需重新跑全量验证。`@vue/content-mapper` 的
   `package.json` 自带 `typescript.contentMapper` 元数据（`exec: ["node","start.js"]`），
   由 TS 7 读取启动 mapper 进程。
2. **`--runExternalCode` 不可省**：typecheck 脚本必须保留该参数，否则不会启用 content-mapper；
   移除 `*.vue` 通配声明后，mapper 未生效时 `.vue` 导入会直接报 TS2307（不再被兜底类型掩盖）。
3. **编辑器体验**：Vue 官方 VS Code 扩展 v4（支持 TS 7 + content-mapper）尚未发布；旧版扩展
   使用自身 Volar/TS 6 工具链，可能与 TS 7 项目不匹配。`*.vue` 通配声明删除后，依赖旧
   vue-tsc 3 的检查会无法解析 .vue 导入（这是试验分支的预期状态）。
4. **泛型组件缺口**：上游已知泛型组件某些情况会漏报 prop 错误；本次探针对常见场景通过，但后续
   新增复杂泛型组件时需实跑确认。
5. **性能/资源**：mapper 默认使用 `min(4, 可用并行度)` 个 worker，可用
   `VUE_CONTENT_MAPPER_WORKERS` 覆盖；上游记录首次补全可能 4–8s（本项目 CLI typecheck 未见）。
6. **工具链兼容**：Node 要求 `^20.19.0 || >=22.12.0`，CI 已用 Node 26；`wxt prepare` 仍需在
   typecheck 前执行（CI 现有步骤已覆盖）。

## 后续（合入或升版前）

- 跟踪 PR `vuejs/language-tools#6170` 合并状态、`@vue/content-mapper` 的 `beta`/`stable`
  dist-tag、稳定版 volar.js 3 / VS Code 官方扩展发布。
- 上游发版后升 `@vue/content-mapper`（去 alpha）与必要时 `typescript` 7.x，重跑本文档全部检查，
  并对 typecheck 输出做前后 diff（重点泛型组件与新错误码）。
- 若无回归，再以常规 PR 将 alpha 分支改动合入 main，并同步 README 与 CHANGELOG。
