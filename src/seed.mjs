// 种子数据：把 fixtures 里的合成资料加载成服务初始状态。
// 仅使用合成编号，不连接真实电脑或擦除工具。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(here, '..', 'fixtures')

export async function readFixture(name) {
  return JSON.parse(await readFile(path.join(fixturesDir, name), 'utf8'))
}

// 依据任务声明推导每件原介质的初始处置状态。
// return：等待资产方签收；disposition：等待处置证明；reusable：等待合规凭据后才能复用。
function initialOriginalState(mandate) {
  if (mandate === 'return') return 'awaiting_return'
  if (mandate === 'reusable') return 'awaiting_credential'
  return 'awaiting_disposition'
}

export async function buildSeedState() {
  const devices = await readFixture('devices.json')
  const custody = await readFixture('custody.json')

  const state = {
    meta: { seededAt: new Date().toISOString() },
    machines: new Map(),
    media: new Map(),
    combos: new Map(),
    tests: new Map(),
    proofs: new Map(),
    orders: new Map(),
    reservations: new Map(),
    deliveries: new Map(),
    notices: new Map(),
    events: [],
    counters: {},
  }

  const nextRef = (prefix) => {
    state.counters[prefix] = (state.counters[prefix] ?? 0) + 1
    return prefix + state.counters[prefix]
  }
  state.nextRef = nextRef

  const pushEvent = (type, payload) => {
    state.events.push({
      id: nextRef('EV'),
      at: new Date().toISOString(),
      type,
      payload,
    })
  }
  state.pushEvent = pushEvent

  // 整机
  for (const d of devices.devices) {
    state.machines.set(d.tag, {
      tag: d.tag,
      owner: d.owner,
      grade: d.grade,
      originalMedia: [...d.originalMedia],
      site: null, // 尚未由资产方移交到翻新点
      status: 'with_owner',
      activeComboId: null,
      holds: [],
      reservations: [], // { reservationId, orderRef, school, active }
      currentDeliveryId: null,
    })
  }

  // 原介质
  for (const d of devices.devices) {
    for (const serial of d.originalMedia) {
      const mandate = devices.mandates[serial]
      state.media.set(serial, {
        serial,
        kind: 'original',
        owner: d.owner,
        machineTag: d.tag,
        mandate,
        state: initialOriginalState(mandate),
        // 凭据/接收落定记录
        settlement: null, // { kind:'return'|'proof', proofId, rev, receiptRef, at }
        installedIn: null, // 复用介质装入的当前组合
        history: [
          { at: new Date().toISOString(), event: 'declared', mandate },
        ],
      })
    }
  }

  // 替换新盘
  for (const r of devices.replacements) {
    state.media.set(r.id, {
      serial: r.id,
      kind: 'replacement',
      owner: null,
      machineTag: null,
      mandate: null,
      capacityGB: r.capacityGB,
      state: 'available',
      settlement: null,
      installedIn: null,
      history: [{ at: new Date().toISOString(), event: 'registered' }],
    })
  }

  // custody 记录：测试工单、返还签收、已签收交付、学校订单
  const testRows = custody.filter((row) => row.test !== undefined)
  for (const row of testRows) {
    const machine = state.machines.get(row.machine)
    // 当前测试所装的配件组合
    const comboId = nextRef('CB')
    state.combos.set(comboId, {
      id: comboId,
      machineTag: row.machine,
      media: [...row.currentMedia],
      status: 'active',
      supersededBy: null,
      createdAt: new Date().toISOString(),
    })
    machine.activeComboId = comboId
    for (const serial of row.currentMedia) {
      const m = state.media.get(serial)
      m.state = 'in_use'
      m.installedIn = comboId
      m.machineTag = row.machine
      m.history.push({ at: new Date().toISOString(), event: 'installed', comboId })
    }
    state.tests.set(row.ref, {
      ref: row.ref,
      machineTag: row.machine,
      comboId,
      result: row.test === 'ok' ? 'pass' : 'fail',
      site: row.site,
      at: new Date().toISOString(),
    })
    // 测试在仓点发生，整机已在翻新/仓点
    machine.site = row.site
    machine.status = 'tested'
  }

  // 返还签收（仅资产方自己的签收能完成返还）
  const returns = custody.filter((row) => row.action === 'accepted_return')
  for (const row of returns) {
    const m = state.media.get(row.medium)
    if (!m || m.mandate !== 'return') continue
    if (m.owner !== row.owner) continue
    m.state = 'returned'
    m.settlement = {
      kind: 'return',
      receiptRef: row.ref,
      at: new Date().toISOString(),
    }
    m.history.push({
      at: new Date().toISOString(),
      event: 'returned',
      receiptRef: row.ref,
    })
  }

  // 学校订单
  const requests = custody.filter((row) => row.requested !== undefined)
  for (const row of requests) {
    state.orders.set(row.ref, {
      ref: row.ref,
      school: row.school,
      grade: row.grade,
      minGB: row.minGB,
      requested: row.requested,
      latest: row.latest, // 到货时限（日期）
      receivedCount: 0,
      status: 'open',
      lines: [], // { deliveryId, machineTag, state: 'received'|'returned', at }
      createdAt: new Date().toISOString(),
    })
  }

  // 已签收交付（学校实际已经收到的整机，保留实际签收及所用配件）
  const received = custody.filter((row) => row.kind === 'received')
  for (const row of received) {
    const machine = state.machines.get(row.machine)
    const order = state.orders.get(row.request)
    const combo = state.combos.get(machine.activeComboId)
    const test = [...state.tests.values()].find(
      (t) => t.machineTag === machine.tag,
    )
    const deliveryId = nextRef('DL')
    const delivery = {
      id: deliveryId,
      machineTag: machine.tag,
      orderRef: order.ref,
      school: row.school,
      site: machine.site,
      comboSnapshot: {
        comboId: combo.id,
        media: combo.media.map((serial) => ({
          serial,
          capacityGB: state.media.get(serial).capacityGB ?? null,
        })),
      },
      testRef: test ? test.ref : null,
      status: 'signed',
      signed: true,
      deliveredAt: new Date().toISOString(),
      signedAt: new Date().toISOString(),
      receiptRef: row.ref,
      returnedAt: null,
      recheck: null,
    }
    state.deliveries.set(deliveryId, delivery)
    machine.status = 'delivered'
    machine.currentDeliveryId = deliveryId
    order.receivedCount += 1
    order.lines.push({
      deliveryId,
      machineTag: machine.tag,
      state: 'received',
      at: delivery.signedAt,
    })
  }

  return state
}
