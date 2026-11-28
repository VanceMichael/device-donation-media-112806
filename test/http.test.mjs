import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { PartnerClient } from '../src/partner-client.mjs'
import { DonationService } from '../src/service.mjs'
import { createApp } from '../src/server.mjs'

const FIXED_NOW = new Date('2026-12-01T08:00:00.000Z')

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function setup() {
  const contract = await loadPartnerContract()
  const partner = createPartner(contract)
  const partnerBase = await listen(partner)
  const client = new PartnerClient(partnerBase)
  const service = new DonationService({
    partner: client,
    now: () => new Date(FIXED_NOW),
  })
  const app = createApp(service)
  const base = await listen(app)
  const stop = () =>
    Promise.all([
      new Promise((r) => app.close(r)),
      new Promise((r) => partner.close(r)),
    ])
  return { base, partnerBase, stop, service }
}

const req = async (base, method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json()
  return { status: res.status, json }
}

test('对接方重放：证明修订同步后仓内机器停发、已交付机器收核对通知', async () => {
  const { base, stop } = await setup()
  try {
    // rev1：S12、S21 都被覆盖
    let r = await req(base, 'POST', '/api/disposer/proofs/PC6/sync')
    assert.equal(r.status, 200)
    assert.equal(r.json.rev, 1)
    // rev2：只覆盖 S21，S12 失去凭据
    r = await req(base, 'POST', '/api/disposer/proofs/PC6/sync')
    assert.equal(r.json.rev, 2)
    assert.deepEqual(r.json.media, ['S21'])

    // D11 已交付：产生核对通知，签收保持
    const view = await req(base, 'GET', '/api/school/orders/REQ7/view')
    const affected = view.json.affectedReceived
    assert.ok(affected.some((m) => m.machineTag === 'D11'))
    const d11 = view.json.received.find((m) => m.machineTag === 'D11')
    assert.equal(d11.signed, true)
    assert.equal(d11.recheck.status, 'pending')

    // 学校决定暂收
    const noticeId = d11.recheck.noticeId
    const decide = await req(base, 'POST', `/api/school/rechecks/${noticeId}/decide`, {
      decision: 'keep',
    })
    assert.equal(decide.status, 200)
    assert.equal(decide.json.notice.decision, 'keep')

    // 学校视图不含原委托方/原介质信息
    const raw = JSON.stringify(view.json)
    assert.ok(!raw.includes('ORG1'))
    assert.ok(!raw.includes('S12'))
  } finally {
    await stop()
  }
})

test('对接方学校收件回报：逐整机登记，事件通知不替代实际签收', async () => {
  const { base, stop } = await setup()
  try {
    // 先让 D12 满足交付门槛并发运（S21 凭据 + D12 测试已合格）
    const proof = await req(base, 'POST', '/api/disposer/proofs', {
      id: 'PC1', rev: 1, media: ['S21'], effect: 'done',
    })
    assert.equal(proof.status, 200)
    const dl = await req(base, 'POST', '/api/warehouse/deliveries', {
      orderRef: 'REQ7', tag: 'D12',
    })
    assert.equal(dl.status, 200)
    assert.equal(dl.json.signed, false)

    // 对接方回报 REQ7：machines=[D11]（已签收，幂等）。
    // 对接方对同一路径依次重放：第一条无事件，第二条带 recheck_pending。
    const sync1 = await req(base, 'POST', '/api/school/SC1/orders/REQ7/sync-receipt')
    assert.equal(sync1.status, 200)
    const d11Result = sync1.json.results.find((x) => x.tag === 'D11')
    assert.equal(d11Result.alreadySigned, true)
    assert.equal(sync1.json.report.signed, true)
    assert.equal(sync1.json.report.incident, undefined)

    const sync2 = await req(base, 'POST', '/api/school/SC1/orders/REQ7/sync-receipt')
    assert.equal(sync2.json.report.incident, 'recheck_pending')
    // 事件通知只是提示，不替代学校作实际收件确认：D11 仍只保持原有签收
    assert.equal(sync2.json.results.find((x) => x.tag === 'D11').alreadySigned, true)

    // D12 不在对接方回报的 machines 里，因此仍未签收
    const d12 = await req(base, 'GET', '/api/school/orders/REQ7/view')
    assert.ok(!d12.json.received.some((m) => m.machineTag === 'D12'))

    // 学校实际签收 D12
    const sign = await req(base, 'POST', `/api/school/deliveries/${dl.json.id}/sign`, {
      receiptRef: 'RCP-HTTP-1',
    })
    assert.equal(sign.status, 200)
    assert.equal(sign.json.status, 'signed')
    // 重复签收被拒，已签收不能改成未发
    const again = await req(base, 'POST', `/api/school/deliveries/${dl.json.id}/sign`, {
      receiptRef: 'RCP-HTTP-2',
    })
    assert.equal(again.status, 409)
    assert.equal(again.json.error, 'already_signed')
  } finally {
    await stop()
  }
})

test('HTTP 全链路：争机、预留确认、交付门槛与错误状态码', async () => {
  const { base, stop } = await setup()
  try {
    // 无凭据交付被 409 拒绝并回传 blockers
    const blocked = await req(base, 'POST', '/api/warehouse/deliveries', {
      orderRef: 'REQ8', tag: 'D12',
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.json.error, 'delivery_blocked')
    assert.ok(
      blocked.json.details.blockers.some((b) => b.code === 'original_media_unsettled'),
    )

    await req(base, 'POST', '/api/disposer/proofs', {
      id: 'PC1', rev: 1, media: ['S21'], effect: 'done',
    })

    // 两校争 D12
    await req(base, 'POST', '/api/warehouse/orders', {
      ref: 'REQ9', school: 'SC2', grade: 'lab', minGB: 256,
      requested: 1, latest: '2026-12-30',
    })
    const r1 = await req(base, 'POST', '/api/warehouse/reservations', {
      orderRef: 'REQ9', tag: 'D12',
    })
    assert.equal(r1.status, 200)
    const r2 = await req(base, 'POST', '/api/warehouse/reservations', {
      orderRef: 'REQ8', tag: 'D12',
    })
    assert.equal(r2.status, 409)
    assert.equal(r2.json.error, 'machine_reserved')

    // 预留归属阻止改配发货
    const wrong = await req(base, 'POST', '/api/warehouse/deliveries', {
      orderRef: 'REQ8', tag: 'D12',
    })
    assert.equal(wrong.status, 409)

    // 释放后由 REQ8 发运签收
    await req(base, 'POST', `/api/warehouse/reservations/${r1.json.id}/release`, {})
    const dl = await req(base, 'POST', '/api/warehouse/deliveries', {
      orderRef: 'REQ8', tag: 'D12',
    })
    assert.equal(dl.status, 200)
    const sign = await req(base, 'POST', `/api/school/deliveries/${dl.json.id}/sign`, {
      receiptRef: 'RCP-8',
    })
    assert.equal(sign.status, 200)

    // 未知路由与错误请求体
    const nf = await req(base, 'GET', '/api/nope')
    assert.equal(nf.status, 404)
    const bad = await req(base, 'POST', '/api/warehouse/orders', {
      ref: 'BAD', school: 'SCX', grade: 'lab', minGB: -1,
      requested: 0, latest: 'not-a-date',
    })
    assert.equal(bad.status, 400)

    // 审计事件已记录
    const events = await req(base, 'GET', '/api/admin/events')
    assert.ok(events.json.events.length > 0)
  } finally {
    await stop()
  }
})

test('交回后剩余需求重开且不自动增台数，再用替代机补付', async () => {
  const { base, stop } = await setup()
  try {
    // 证明修订使已交付的 D11 受影响
    await req(base, 'POST', '/api/disposer/proofs', {
      id: 'PC6', rev: 1, media: ['S12', 'S21'], effect: 'done',
    })
    await req(base, 'POST', '/api/disposer/proofs', {
      id: 'PC6', rev: 2, media: ['S21'], effect: 'done',
    })
    const before = await req(base, 'GET', '/api/school/orders/REQ7/view')
    assert.equal(before.json.order.remaining, 1)
    const noticeId = before.json.affectedReceived[0].recheck.noticeId

    // 学校交回 D11
    const decide = await req(base, 'POST', `/api/school/rechecks/${noticeId}/decide`, {
      decision: 'return',
    })
    assert.equal(decide.status, 200)
    const after = await req(base, 'GET', '/api/school/orders/REQ7/view')
    assert.equal(after.json.order.requested, 2) // 台数不增加
    assert.equal(after.json.order.remaining, 2) // 剩余需求重开
    const returned = after.json.received.find((m) => m.machineTag === 'D11')
    assert.equal(returned.state, 'returned')
    assert.equal(returned.signed, true) // 实际签收保留

    // 用满足规格的 D12 替代补付（先补 S21 凭据——rev2 仍覆盖 S21）
    const dl = await req(base, 'POST', '/api/warehouse/deliveries', {
      orderRef: 'REQ7', tag: 'D12',
    })
    assert.equal(dl.status, 200)
    const sign = await req(base, 'POST', `/api/school/deliveries/${dl.json.id}/sign`, {
      receiptRef: 'RCP-R1',
    })
    assert.equal(sign.status, 200)
    const finalView = await req(base, 'GET', '/api/school/orders/REQ7/view')
    assert.equal(finalView.json.order.remaining, 1)
  } finally {
    await stop()
  }
})
