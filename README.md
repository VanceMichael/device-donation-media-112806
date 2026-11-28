# 翻新捐赠中的数据处置凭据与整机交付

本地资料使用合成业务编号和样例值。系统只核对合成凭据，**不连接真实电脑或擦除工具**：
处置证明与学校收件回报通过本地 HTTP 对接方重放取得，整机测试只登记合成工单结果。

## 组件

- `sim/partner.mjs`：外部对接方重放服务（证明方修订、学校逐整机收件回报）。
- `src/`：捐赠履约服务本体。
  - `seed.mjs` 把 `fixtures/` 的合成资料加载为初始内存状态；
  - `rules.mjs` 是无状态业务规则（交付门槛、期限、容量、凭据覆盖、脱敏）；
  - `service.mjs` 是领域服务，覆盖资产方、翻新点、处置方、仓点/学校的全部操作；
  - `partner-client.mjs` 只读拉取对接方的合成凭据；
  - `server.mjs` 是 HTTP 适配层。
- `test/`：`domain.test.mjs`（17 条领域规则）与 `http.test.mjs`（4 组端到端，含真实对接方重放）。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库。

```bash
npm test                 # 运行全部 22 个测试
npm run start:partner    # 对接方，默认 http://127.0.0.1:4100（PORT 可改）
npm start                # 履约服务，默认 http://127.0.0.1:4200（PORT 可改，PARTNER_URL 指向对接方）
```

对接方管理：`GET /health`、`GET /__simulation/requests`、`POST /__simulation/reset`。
履约服务另有 `GET /health`、`POST /api/admin/reset`（回到种子状态）、`GET /api/admin/events`（审计事件）。

## 角色与接口

### 资产方
- `POST /api/owner/machines` 按实机与介质序列号交旧件，逐件声明 `return`/`disposition`/`reusable`。
- `POST /api/owner/transfers` 整机移交翻新点（旧介质退回与整机测试互不影响）。
- `POST /api/owner/return-receipts` 返还签收——**仅原资产方自己的签收能完成返还**。
- `GET /api/owner/:owner/trace` 查旧件去向：每件原介质的落定凭据、当前装机与整机去向。
- `GET /api/owner/:owner/tasks` 待办（待签收返还件）。

### 翻新点
- `POST /api/refurb/combos` 生成新配件组合（换件）。旧组合保留为 `superseded`，承诺与历史不删除。
- `POST /api/refurb/tests` 登记当前组合的合成测试工单；换件后旧测试不再对应当前组合。
- `GET /api/refurb/sites/:site/tasks` 仓内机器及各自交付阻断项。

### 处置方
- `POST /api/disposer/proofs`登记/修订批量证明（`rev` 递增，`effect:"void"` 整证作废）。
- `POST /api/disposer/proofs/:id/sync` 从对接方重放拉取证明修订并覆盖。
- `GET /api/disposer/view` 需核对的原介质，含已交付机器的学校与订单去向。

### 仓点 / 学校订单
- `POST /api/warehouse/orders` 建学校订单（等级、最小容量、台数、到货时限）。
- `GET /api/warehouse/orders/:ref/candidates` 满足等级、容量、时限的候选（替代）整机。
- `POST /api/warehouse/reservations` 预留；`POST .../reservations/:id/release` 释放。
- `POST /api/warehouse/deliveries` 交付，过交付门槛（见下）。
- `POST /api/school/deliveries/:id/sign` 学校实际签收。
- `POST /api/school/:school/orders/:ref/sync-receipt` 重放对接方逐整机收件回报。
- `POST /api/school/rechecks/:noticeId/decide` 学校对核对通知决定 `keep`（暂收）或 `return`（交回）。
- `GET /api/school/orders/:ref/view` 订单视图（见下）。

## 关键规则如何落地

- **一张合格工单不等于处置完成**：交付门槛 `deliveryBlockers` 同时要求
  当前组合测试合格、合同要求的各原介质处置已落定、替换介质当前可用，任一不满足即 409 阻断。
- **同一新盘只能成为一台待交机器的有效配件**：`diskAvailableForCombo` 拦截被另一台
  在仓待交机器有效组合占用的盘；已交付机器上的盘随快照锁定，不再占用待交资格。
- **两校争同一台**：只对实际已保留（active reservation）的机器发确认，预留归属阻止改配发货。
- **替代机**：原配不能交时，按等级、容量、到货时限筛选另一台；过期机器不进候选也不能交付。
- **部分履行**：剩余需求 = 请求台数 − 仍有效的签收行数。替付只补剩余，不能整单重确认，
  也不会自动增加所需台数（超额预留/发货返回 `demand_met`）。
- **换件留痕**：旧组合与承诺保留，资产方追溯可见原介质凭据；学校只收当前整机适用规格，
  订单视图不含原委托方编号与原介质序列号，阻断原因统一脱敏为 `credential_pending`。
- **证明修订/作废**：只重新评估凭据覆盖。仍在仓内且原介质失去有效凭据的机器挂 `hold` 停发，
  独立介质没有“停发”概念（hold 只挂机器）；已送达机器不改签收、不回退为未发，
  而是生成核对通知，学校可暂收或交回。交回保留实际签收与配件快照，仅重开剩余需求。
- **订单视图三段式**：`deliverableOnTime`（仍可按期兑付）、`waitingCredential`（等凭据）、
  `affectedReceived`（作废/修订证明影响到哪些已收机器）。

## 业务资料

- `fixtures/devices.json`：整机、原介质序列号、处置声明、替换盘容量。
- `fixtures/custody.json`：测试工单、返还签收、已签收交付、学校订单。
- `fixtures/partner-http.json`：对接方路径与逐条重放回报（含 PC6 的 rev1→rev2 修订）。
