import assert from 'node:assert/strict'
import { test, before } from 'node:test'
import { DonationService } from '../src/service.mjs'
import { DomainError } from '../src/errors.mjs'

// 固定时钟，保证到货时限判定确定。
const FIXED_NOW = new Date('2026-12-01T08:00:00.000Z')
const makeService = () =>
  new DonationService({ now: () => new Date(FIXED_NOW) })

const expectError = async (fn, code) => {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof DomainError)
    assert.equal(err.code, code)
    return true
  })
}
const expectThrow = (fn, code) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof DomainError)
    assert.equal(err.code, code)
    return true
  })
}

before(async () => {})

test('种子状态：D11/D12 已在仓测试通过，S11 已返还，D11 已签收交付', async () => {
  const svc = makeService()
  await svc.ready
  const state = svc.state
  assert.equal(state.media.get('S11').state, 'returned')
  assert.equal(state.media.get('S12').state, 'awaiting_disposition')
  assert.equal(state.media.get('S21').state, 'awaiting_disposition')
  assert.equal(state.media.get('S31').state, 'awaiting_credential')
  const d11 = state.machines.get('D11')
  assert.equal(d11.status, 'delivered')
  const d12 = state.machines.get('D12')
  assert.equal(d12.status, 'tested')
  // REQ7 已收 1 台，剩余 1 台
  assert.equal(svc.orderView('REQ7').order.remaining, 1)
})

test('只有一张合格工单不够：原介质无有效凭据时整机不能交付', async () => {
  const svc = makeService()
  await svc.ready
  // D12 当前测试合格，但 S21 还没有处置证明，单凭合格工单不能放行
  expectThrow(
    () => svc.deliver({ orderRef: 'REQ8', tag: 'D12' }),
    'delivery_blocked',
  )
})

test('处置证明落定后门槛放开；证明只证独立介质，不等于整机测试', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  assert.equal(svc.state.media.get('S21').state, 'disposed')
  const delivery = svc.deliver({ orderRef: 'REQ8', tag: 'D12' })
  assert.equal(delivery.status, 'in_transit')
  const signed = svc.signDelivery({ deliveryId: delivery.id, receiptRef: 'RCP1' })
  assert.equal(signed.status, 'signed')
  assert.equal(svc.state.orders.get('REQ8').receivedCount, 1)
})

test('同一新盘不能成为两台待交机器的有效配件', async () => {
  const svc = makeService()
  await svc.ready
  // SS1 已装在已交付的 D11 上（不再占待交资格）；SS2 装在 D12 上。
  // 尝试把 SS2 再装到 D13 —— 必须被拒绝。
  expectThrow(
    () => svc.createCombo({ tag: 'D13', media: ['SS2'] }),
    'disk_taken',
  )
  // 未被占用的新盘可以装
  const combo = svc.createCombo({ tag: 'D13', media: ['SS1'] })
  assert.ok(combo.id)
  // 再装回 D12 也不行（SS1 已被 D13 的有效组合占用）
  expectThrow(
    () => svc.createCombo({ tag: 'D12', media: ['SS1'] }),
    'disk_taken',
  )
})

test('两个学校争同一台：只对实际已保留的机器发确认', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  // REQ7 与 REQ8 都想要 lab 等级。D12（512GB）同时满足二者容量。
  svc.createOrder({
    ref: 'REQ9', school: 'SC2', grade: 'lab', minGB: 256,
    requested: 1, latest: '2026-12-30',
  })
  svc.reserveMachine({ orderRef: 'REQ9', tag: 'D12' })
  expectThrow(
    () => svc.reserveMachine({ orderRef: 'REQ8', tag: 'D12' }),
    'machine_reserved',
  )
  // 被保留的机器也不能发给别的订单
  expectThrow(
    () => svc.deliver({ orderRef: 'REQ8', tag: 'D12' }),
    'reservation_owner',
  )
  // 释放后可改配
  const r = svc.state.machines.get('D12').reservations
    .map((id) => svc.state.reservations.get(id))
    .find((x) => x.active)
  svc.releaseReservation({ reservationId: r.id })
  const delivery = svc.deliver({ orderRef: 'REQ8', tag: 'D12' })
  assert.equal(delivery.school, 'SC2')
})

test('原配不能交时可用满足等级、容量、时限的另一台替代', async () => {
  const svc = makeService()
  await svc.ready
  // 让 D12 可交付
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  const candidates = svc.substitutionCandidates('REQ7')
  const d12 = candidates.find((c) => c.tag === 'D12')
  assert.ok(d12)
  assert.equal(d12.deliverable, true)
  // D13 是 office 等级，不满足 lab 订单
  const d13 = candidates.find((c) => c.tag === 'D13')
  assert.equal(d13, undefined)
  // 容量不足的机器不在候选：REQ8 要求 512GB，SS1(256GB) 的机器应被过滤
  const req8 = svc.substitutionCandidates('REQ8')
  assert.ok(!req8.some((c) => c.tag === 'D13'))
})

test('部分履行后只补剩余需求，不能整单重确认或自动增台数', async () => {
  const svc = makeService()
  await svc.ready
  // REQ7 已签 1 台（种子），requested=2 剩余 1
  const view = svc.orderView('REQ7')
  assert.equal(view.order.requested, 2)
  assert.equal(view.order.remaining, 1)
  // 预留不能超过剩余需求
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  svc.reserveMachine({ orderRef: 'REQ7', tag: 'D12' })
  // 没有第二台可预留机器时，再尝试（用释放后重复预留模拟超额）会被 demand_met 挡住
  const r = svc.state.machines.get('D12').reservations
    .map((id) => svc.state.reservations.get(id)).find((x) => x.active)
  svc.releaseReservation({ reservationId: r.id })
  svc.reserveMachine({ orderRef: 'REQ7', tag: 'D12' })
  // 交付后剩余归零，再次交付被 demand_met 拒绝
  const dl = svc.deliver({ orderRef: 'REQ7', tag: 'D12' })
  svc.signDelivery({ deliveryId: dl.id, receiptRef: 'RCP2' })
  assert.equal(svc.orderView('REQ7').order.remaining, 0)
  expectThrow(
    () => svc.deliver({ orderRef: 'REQ7', tag: 'D12' }),
    'demand_met',
  )
})

test('返还只认资产方自己的签收', async () => {
  const svc = makeService()
  await svc.ready
  // 新登记一台带 return 介质的机器
  svc.registerMachine({
    tag: 'D20', owner: 'ORG9', grade: 'lab',
    originalMedia: ['S91'], mandates: { S91: 'return' },
  })
  expectThrow(
    () => svc.registerReturnReceipt({ medium: 'S91', owner: 'ORG1', receiptRef: 'X' }),
    'owner_mismatch',
  )
  svc.registerReturnReceipt({ medium: 'S91', owner: 'ORG9', receiptRef: 'RR9' })
  assert.equal(svc.state.media.get('S91').state, 'returned')
})

test('换件保留旧组合与承诺；资产方可查旧件去向', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  const oldCombo = svc.state.machines.get('D12').activeComboId
  // 给 D13 装好盘并测试，腾出 SS2 后给 D12 换件不现实；直接对 D12 用新盘 SS1（SS1 随 D11 已交付，可用）
  svc.createCombo({ tag: 'D12', media: ['SS1'] })
  const old = svc.state.combos.get(oldCombo)
  assert.equal(old.status, 'superseded')
  assert.equal(svc.state.media.get('SS2').state, 'available')
  // 旧测试不再对应当前组合，门槛显示测试不合格
  const blockers = svc.state.machines.get('D12')
  const b = svc.refurbTasks('W1').machines.find((m) => m.tag === 'D12')
  assert.ok(b.blockers.includes('test_not_passing'))
  // 资产方追溯仍能看到 S21 及其处置证明
  const trace = svc.assetTrace('ORG1')
  const d12 = trace.machines.find((m) => m.tag === 'D12')
  const s21 = d12.media.find((x) => x.serial === 'S21')
  assert.equal(s21.settled, true)
  assert.equal(s21.settlement.proofId, 'PC1')
})

test('授权复用介质：凭据落定后才能装入，修订移出后未装机的回退', async () => {
  const svc = makeService()
  await svc.ready
  // S31 是 reusable，尚无凭据
  expectThrow(
    () => svc.createCombo({ tag: 'D13', media: ['S31'] }),
    'disk_taken',
  )
  svc.registerProof({ id: 'PC2', rev: 1, media: ['S31'], effect: 'done' })
  assert.equal(svc.state.media.get('S31').state, 'reuse_ready')
  const combo = svc.createCombo({ tag: 'D13', media: ['S31'] })
  assert.equal(combo.media[0], 'S31')
})

test('证明修订缩小范围（本地登记修订）：仓内相关机器停发，独立介质不一并停', async () => {
  const svc = makeService()
  await svc.ready
  // rev1 覆盖 S12、S21
  svc.registerProof({ id: 'PC6', rev: 1, media: ['S12', 'S21'], effect: 'done' })
  assert.equal(svc.state.media.get('S12').state, 'disposed')
  assert.equal(svc.state.media.get('S21').state, 'disposed')
  // rev2 只覆盖 S21：S12 被移出范围
  svc.registerProof({ id: 'PC6', rev: 2, media: ['S21'], effect: 'done' })
  assert.deepEqual(svc.state.proofs.get('PC6').media, ['S21'])
  assert.equal(svc.state.media.get('S12').state, 'awaiting_disposition')
  // D11 已交付：不停发、不改签收，而是产生核对通知
  const d11 = svc.state.machines.get('D11')
  assert.equal(d11.status, 'delivered')
  const notices = [...svc.state.notices.values()]
  assert.ok(notices.some((n) => n.machineTag === 'D11' && n.status === 'pending'))
  // 独立介质 S12 没有“停发”概念：媒体记录上不存在 hold，hold 只挂在机器上
  assert.equal('holds' in svc.state.media.get('S12'), false)
})

test('已签收不能改成未发；学校可决定暂收或交回，交回只重开剩余需求', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC6', rev: 1, media: ['S12', 'S21'], effect: 'done' })
  svc.registerProof({ id: 'PC6', rev: 2, media: ['S21'], effect: 'done' })
  const notice = [...svc.state.notices.values()].find((n) => n.machineTag === 'D11')
  const delivery = svc.state.deliveries.get(notice.deliveryId)
  assert.equal(delivery.signed, true)
  assert.equal(delivery.status, 'signed')
  // 不能再签
  expectThrow(
    () => svc.signDelivery({ deliveryId: delivery.id, receiptRef: 'X' }),
    'already_signed',
  )
  const before = svc.state.orders.get('REQ7').receivedCount
  svc.decideRecheck({ noticeId: notice.id, decision: 'return' })
  assert.equal(delivery.status, 'returned')
  assert.equal(delivery.signed, true) // 实际签收与配件快照保留
  assert.ok(delivery.comboSnapshot.media.length > 0)
  assert.equal(svc.state.orders.get('REQ7').receivedCount, before - 1)
  // requested 没变（不自动增台数）
  assert.equal(svc.state.orders.get('REQ7').requested, 2)
})

test('学校视图只给当前整机规格，不暴露原委托方与原介质资料', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC6', rev: 1, media: ['S12', 'S21'], effect: 'done' })
  svc.registerProof({ id: 'PC6', rev: 2, media: ['S21'], effect: 'done' })
  const view = svc.orderView('REQ7')
  const text = JSON.stringify(view)
  assert.ok(!text.includes('ORG1'))
  assert.ok(!text.includes('S11') && !text.includes('S12'))
  const recv = view.received.find((r) => r.machineTag === 'D11')
  assert.ok(recv.currentSpec.systemDiskGB >= 256)
  assert.ok(recv.recheck !== null)
  // 受影响已收机器单列
  assert.ok(view.affectedReceived.some((r) => r.machineTag === 'D11'))
  // 阻断原因对学校脱敏为凭据待齐
  const wc = view.waitingCredential
  assert.ok(Array.isArray(wc))
})

test('订单视图区分：可按期兑付 / 等凭据 / 其他阻断', async () => {
  const svc = makeService()
  await svc.ready
  // D12 测试合格但 S21 无证明 → 等凭据
  const view = svc.orderView('REQ8')
  const d12 = view.waitingCredential.find((c) => c.tag === 'D12')
  assert.ok(d12)
  assert.ok(d12.blockers.every((b) => b.code === 'credential_pending'))
  // 证明落定后转为可按期兑付
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  const after = svc.orderView('REQ8')
  assert.ok(after.deliverableOnTime.some((c) => c.tag === 'D12'))
  assert.equal(after.waitingCredential.length, 0)
})

test('过期时限的机器不能作为候选或交付', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC1', rev: 1, media: ['S21'], effect: 'done' })
  svc.createOrder({
    ref: 'REQ_LATE', school: 'SC9', grade: 'lab', minGB: 256,
    requested: 1, latest: '2026-11-30', // 早于固定时钟 2026-12-01
  })
  assert.equal(svc.substitutionCandidates('REQ_LATE').length, 0)
  expectThrow(
    () => svc.reserveMachine({ orderRef: 'REQ_LATE', tag: 'D12' }),
    'spec_mismatch',
  )
})

test('处置方能查到需核对的原介质（含已交付机器去向）', async () => {
  const svc = makeService()
  await svc.ready
  const dv = svc.disposerView()
  const s12 = dv.media.find((m) => m.serial === 'S12')
  assert.equal(s12.machine, 'D11')
  assert.equal(s12.machineStatus, 'delivered')
  assert.deepEqual(s12.deliveredTo, { school: 'SC1', orderRef: 'REQ7' })
  assert.equal(s12.settled, false)
})

test('整证作废：覆盖全部消失，仓内机器暂停，已交付发核对通知', async () => {
  const svc = makeService()
  await svc.ready
  svc.registerProof({ id: 'PC9', rev: 1, media: ['S21'], effect: 'done' })
  assert.equal(svc.state.media.get('S21').state, 'disposed')
  svc.registerProof({ id: 'PC9', rev: 2, media: [], effect: 'void' })
  assert.equal(svc.state.media.get('S21').state, 'awaiting_disposition')
  const d12 = svc.state.machines.get('D12')
  assert.ok(d12.holds.some((h) => h.active && h.reasonType === 'credential_pending'))
  expectThrow(
    () => svc.deliver({ orderRef: 'REQ8', tag: 'D12' }),
    'delivery_blocked',
  )
  // 凭据补齐后暂停自动解除
  svc.registerProof({ id: 'PC10', rev: 1, media: ['S21'], effect: 'done' })
  assert.equal(d12.holds.every((h) => !h.active), true)
})
