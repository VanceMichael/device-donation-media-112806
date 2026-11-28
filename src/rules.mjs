// 纯业务规则：不持有状态，只接收 state 与对象做判定，便于单元测试。

// 日期比较：latest 为 YYYY-MM-DD，按 UTC 日粒度判断 now 是否仍在期限内。
export function withinDeadline(latest, now = new Date()) {
  const end = new Date(latest + 'T23:59:59.999Z')
  return now.getTime() <= end.getTime()
}

export function daysToDeadline(latest, now = new Date()) {
  const end = new Date(latest + 'T00:00:00.000Z')
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z')
  return Math.round((end - today) / 86400000)
}

// 一份证明的当前修订是否仍有效（作废即整体不再覆盖任何介质）。
export function proofEffective(proof) {
  return proof.effect !== 'void'
}

// 取某份有效证明当前修订覆盖的介质序列号；作废证明返回空集。
export function proofCoveredMedia(proof) {
  if (!proofEffective(proof)) return new Set()
  return new Set(proof.media)
}

// 某件原介质是否已经被任一有效证明的当前修订覆盖。
export function coveredByAnyProof(state, serial) {
  for (const proof of state.proofs.values()) {
    if (proofCoveredMedia(proof).has(serial)) return true
  }
  return false
}

// 原介质处置是否已落定：
// - return：资产方签收返还
// - disposition：被有效证明当前修订覆盖
// - reusable：被有效证明覆盖后才可复用（落定后状态由服务推进）
export function isOriginalSettled(state, medium) {
  if (medium.kind !== 'original') return true
  if (medium.mandate === 'return') {
    return medium.state === 'returned'
  }
  return coveredByAnyProof(state, medium.serial)
}

// 同一新盘只能成为一台“待交”机器的有效配件。
// 已交付机器上的盘随交付快照锁定，不再占用待交资格；只拦截在仓待交机器的有效组合。
function occupiedByPendingMachine(state, serial, machineTag) {
  const m = state.media.get(serial)
  if (!m || m.installedIn === null) return false
  const combo = state.combos.get(m.installedIn)
  if (!combo || combo.status !== 'active') return false
  if (combo.machineTag === machineTag) return false
  const owner = state.machines.get(combo.machineTag)
  if (!owner || owner.status === 'delivered') return false
  return true
}

export function diskAvailableForCombo(state, serial, machineTag) {
  const m = state.media.get(serial)
  if (!m) return false
  if (m.kind === 'replacement') {
    return !occupiedByPendingMachine(state, serial, machineTag)
  }
  if (m.kind === 'original') {
    // 授权复用的原介质：凭据落定后且当前未被别的待交机器占用
    if (!isOriginalSettled(state, m)) return false
    return !occupiedByPendingMachine(state, serial, machineTag)
  }
  return false
}

function activeComboOf(state, machine) {
  if (!machine.activeComboId) return null
  return state.combos.get(machine.activeComboId) ?? null
}

function latestTestOf(state, machineTag) {
  let latest = null
  for (const t of state.tests.values()) {
    if (t.machineTag !== machineTag) continue
    if (!latest || t.at > latest.at) latest = t
  }
  return latest
}

// 整机当前测试是否合格：最近一次测试通过，且测的是当前有效组合。
export function currentTestPassing(state, machine) {
  const combo = activeComboOf(state, machine)
  if (!combo) return false
  const test = latestTestOf(state, machine.tag)
  return Boolean(test && test.result === 'pass' && test.comboId === combo.id)
}

// 当前有效组合里是否至少有一块满足容量的系统盘。
export function comboMeetsCapacity(state, machine, minGB) {
  const combo = activeComboOf(state, machine)
  if (!combo) return false
  return combo.media.some((serial) => {
    const m = state.media.get(serial)
    return m && typeof m.capacityGB === 'number' && m.capacityGB >= minGB
  })
}

// 机器是否满足学校订单的等级、容量与到货时限。
export function machineMatchesOrder(state, machine, order, now) {
  if (machine.grade !== order.grade) return false
  if (!comboMeetsCapacity(state, machine, order.minGB)) return false
  if (!withinDeadline(order.latest, now)) return false
  return true
}

// 机器当前是否被暂停发运（仓内暂停；已交付机器不在此列）。
export function machineOnHold(machine) {
  return machine.holds.some((h) => h.active)
}

// 交付门槛：返回阻断原因数组，空数组代表可以交付。
// 规则：当前测试合格 + 各原介质处置已落定 + 替换介质可用。
export function deliveryBlockers(state, machine, { now = new Date() } = {}) {
  const blockers = []

  if (!currentTestPassing(state, machine)) {
    blockers.push({ code: 'test_not_passing', detail: '当前组合没有合格测试' })
  }

  const combo = activeComboOf(state, machine)
  if (!combo) {
    blockers.push({ code: 'no_active_combo', detail: '机器没有当前有效配件组合' })
  } else {
    for (const serial of combo.media) {
      const m = state.media.get(serial)
      if (!m) {
        blockers.push({ code: 'medium_missing', detail: serial })
        continue
      }
      if (!diskAvailableForCombo(state, serial, machine.tag)) {
        blockers.push({
          code: 'disk_unavailable',
          detail: `介质 ${serial} 已成为另一台待交机器的有效配件`,
        })
      }
    }
  }

  // 合同要求的各原介质：无论现在装在哪，都必须实际处置落定。
  const unsettled = machine.originalMedia
    .map((serial) => state.media.get(serial))
    .filter((m) => m && !isOriginalSettled(state, m))
  for (const m of unsettled) {
    blockers.push({
      code: 'original_media_unsettled',
      detail: `原介质 ${m.serial}（${m.mandate}）尚无有效接收凭据或处置证明`,
      medium: m.serial,
      mandate: m.mandate,
    })
  }

  if (machineOnHold(machine)) {
    const active = machine.holds.filter((h) => h.active)
    blockers.push({
      code: 'on_hold',
      detail: active.map((h) => h.reason).join('；'),
    })
  }

  return blockers
}

// 学校视角的阻断原因：不暴露原委托方与原介质序列号等资料。
export function sanitizeBlockersForSchool(blockers) {
  return blockers.map((b) => {
    if (b.code === 'original_media_unsettled') {
      return { code: 'credential_pending', detail: '处置凭据尚未齐备' }
    }
    if (b.code === 'on_hold') {
      return { code: 'credential_pending', detail: '凭据核对暂停发运' }
    }
    return { code: b.code, detail: b.detail }
  })
}

// 一台机器当前可作为哪类订单的候选（等级/容量/期限）。
export function orderDemandRemaining(order) {
  const openLines = order.lines.filter((l) => l.state === 'received').length
  return Math.max(0, order.requested - openLines)
}
