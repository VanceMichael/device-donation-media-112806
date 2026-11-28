// 捐赠履约服务：资产方、翻新点、处置方、仓点/学校各自的操作与查询。
// 只核对合成凭据；外部证明与学校收件回报经 PartnerClient 重放取得。
import { buildSeedState } from './seed.mjs'
import { PartnerClient } from './partner-client.mjs'
import { badRequest, conflict, fail, notFound } from './errors.mjs'
import {
  currentTestPassing,
  deliveryBlockers,
  diskAvailableForCombo,
  isOriginalSettled,
  machineMatchesOrder,
  machineOnHold,
  orderDemandRemaining,
  proofCoveredMedia,
  proofEffective,
  sanitizeBlockersForSchool,
  withinDeadline,
} from './rules.mjs'

export class DonationService {
  constructor(options = {}) {
    this.state = options.state ?? null
    this.partner = options.partner ?? new PartnerClient()
    this.now = options.now ?? (() => new Date())
    this.ready = this.state ? Promise.resolve() : this.reset()
  }

  async reset() {
    this.state = await buildSeedState()
    this.state.partner = this.partner
    return this.state
  }

  #s() {
    if (!this.state) fail('not_ready', '服务尚未初始化', 503)
    return this.state
  }

  #getMachine(tag) {
    const m = this.#s().machines.get(tag)
    if (!m) notFound('整机', tag)
    return m
  }

  #getMedium(serial) {
    const m = this.#s().media.get(serial)
    if (!m) notFound('介质', serial)
    return m
  }

  #getOrder(ref) {
    const o = this.#s().orders.get(ref)
    if (!o) notFound('学校订单', ref)
    return o
  }

  #getProof(id) {
    const p = this.#s().proofs.get(id)
    if (!p) notFound('处置证明', id)
    return p
  }

  #getDelivery(id) {
    const d = this.#s().deliveries.get(id)
    if (!d) notFound('交付记录', id)
    return d
  }

  #activeReservationOf(machineTag) {
    const s = this.#s()
    for (const id of s.machines.get(machineTag).reservations) {
      const r = s.reservations.get(id)
      if (r.active) return r
    }
    return null
  }

  // ---------- 资产方 ----------

  // 资产方按实机与介质序列号交旧件（整机在资产方处登记时使用；种子数据已登记）。
  registerMachine({ tag, owner, grade, originalMedia, mandates }) {
    const s = this.#s()
    if (s.machines.has(tag)) conflict('machine_exists', `整机 ${tag} 已登记`)
    if (!Array.isArray(originalMedia) || originalMedia.length === 0) {
      badRequest('invalid_media', '交旧件必须带至少一件介质序列号')
    }
    s.machines.set(tag, {
      tag,
      owner,
      grade,
      originalMedia: [...originalMedia],
      site: null,
      status: 'with_owner',
      activeComboId: null,
      holds: [],
      reservations: [],
      currentDeliveryId: null,
    })
    for (const serial of originalMedia) {
      if (s.media.has(serial)) conflict('media_exists', `介质 ${serial} 已登记`)
      const mandate = mandates?.[serial]
      if (!['return', 'disposition', 'reusable'].includes(mandate)) {
        badRequest(
          'invalid_mandate',
          `介质 ${serial} 的声明必须是 return/disposition/reusable`,
        )
      }
      const state =
        mandate === 'return'
          ? 'awaiting_return'
          : mandate === 'reusable'
            ? 'awaiting_credential'
            : 'awaiting_disposition'
      s.media.set(serial, {
        serial,
        kind: 'original',
        owner,
        machineTag: tag,
        mandate,
        state,
        settlement: null,
        installedIn: null,
        history: [{ at: new Date().toISOString(), event: 'declared', mandate }],
      })
    }
    s.pushEvent('machine_registered', { tag, owner, originalMedia })
    return s.machines.get(tag)
  }

  // 整机移交到翻新点；旧介质退回与整机测试互不影响。
  transferToRefurb({ tag, site }) {
    const s = this.#s()
    const machine = this.#getMachine(tag)
    if (!site) badRequest('invalid_site', '必须给出翻新点/仓点编号')
    if (['delivered', 'in_transit'].includes(machine.status)) {
      conflict('machine_not_transferable', `整机 ${tag} 当前状态不可移交`)
    }
    machine.site = site
    machine.status = 'at_refurb'
    s.pushEvent('transferred_to_refurb', { tag, site })
    return machine
  }

  // 资产方签收返还件：只有原资产方自己的签收能完成返还。
  registerReturnReceipt({ medium, owner, receiptRef }) {
    const s = this.#s()
    const m = this.#getMedium(medium)
    if (m.kind !== 'original' || m.mandate !== 'return') {
      badRequest('not_returnable', `介质 ${medium} 的声明不是允许退还`)
    }
    if (m.owner !== owner) {
      fail(
        'owner_mismatch',
        '仅原资产方的签收能完成返还',
        403,
        { expectedOwner: m.owner, receivedOwner: owner },
      )
    }
    if (m.state === 'returned') {
      conflict('already_returned', `介质 ${medium} 已完成返还`)
    }
    m.state = 'returned'
    m.settlement = { kind: 'return', receiptRef, at: new Date().toISOString() }
    m.history.push({ at: new Date().toISOString(), event: 'returned', receiptRef })
    s.pushEvent('return_receipt', { medium, owner, receiptRef })
    this.#reevaluateAffectedMachines([m.machineTag])
    return m
  }

  // 资产方查旧件去向（含原介质最终落定与整机去向）。
  assetTrace(arg) {
    const owner = typeof arg === 'string' ? arg : arg.owner
    const s = this.#s()
    const machines = [...s.machines.values()]
      .filter((m) => m.owner === owner)
      .map((m) => {
        const media = m.originalMedia.map((serial) => {
          const medium = s.media.get(serial)
          return {
            serial,
            mandate: medium.mandate,
            state: medium.state,
            settled: isOriginalSettled(s, medium),
            settlement: medium.settlement,
            installedIn: medium.installedIn,
          }
        })
        const delivery = m.currentDeliveryId
          ? s.deliveries.get(m.currentDeliveryId)
          : null
        return {
          tag: m.tag,
          grade: m.grade,
          site: m.site,
          status: m.status,
          holds: m.holds,
          media,
          destination: delivery
            ? { school: delivery.school, orderRef: delivery.orderRef, signed: delivery.signed }
            : null,
        }
      })
    return { owner, machines }
  }

  assetTasks(arg) {
    const owner = typeof arg === 'string' ? arg : arg.owner
    const s = this.#s()
    const pendingReturns = [...s.media.values()]
      .filter((m) => m.kind === 'original' && m.owner === owner && m.mandate === 'return')
      .filter((m) => m.state !== 'returned')
      .map((m) => ({ medium: m.serial, machine: m.machineTag, task: 'sign_return' }))
    return { owner, pendingReturns }
  }

  // ---------- 翻新点 ----------

  // 生成新的配件组合（换件）。保留旧组合与承诺，仅切换当前有效组合。
  createCombo({ tag, media }) {
    const s = this.#s()
    const machine = this.#getMachine(tag)
    if (!Array.isArray(media) || media.length === 0) {
      badRequest('invalid_media', '配件组合至少包含一块介质')
    }
    for (const serial of media) {
      const m = s.media.get(serial)
      if (!m) notFound('介质', serial)
      if (!diskAvailableForCombo(s, serial, tag)) {
        conflict(
          'disk_taken',
          `介质 ${serial} 已是另一台待交机器的有效配件，同一新盘只能成为一台待交机器的有效配件`,
        )
      }
    }
    // 旧组合保留为 superseded，不删除
    if (machine.activeComboId) {
      const old = s.combos.get(machine.activeComboId)
      old.status = 'superseded'
      old.supersededAt = new Date().toISOString()
      for (const serial of old.media) {
        const m = s.media.get(serial)
        if (m && m.installedIn === old.id) {
          m.installedIn = null
          if (m.kind === 'replacement') m.state = 'available'
        }
      }
    }
    const comboId = s.nextRef('CB')
    s.combos.set(comboId, {
      id: comboId,
      machineTag: tag,
      media: [...media],
      status: 'active',
      supersededBy: null,
      createdAt: new Date().toISOString(),
    })
    machine.activeComboId = comboId
    for (const serial of media) {
      const m = s.media.get(serial)
      m.installedIn = comboId
      m.machineTag = tag
      m.state = 'in_use'
      m.history.push({ at: new Date().toISOString(), event: 'installed', comboId })
    }
    // 换件后旧测试不再对应当前组合，机器回到待测
    if (machine.status === 'tested') machine.status = 'at_refurb'
    s.pushEvent('combo_created', { tag, comboId, media })
    return s.combos.get(comboId)
  }

  // 当前测试（合成工单，只记录结果；不接触真实设备）。
  recordTest({ tag, ref, result, site }) {
    const s = this.#s()
    const machine = this.#getMachine(tag)
    if (!machine.activeComboId) {
      badRequest('no_combo', `整机 ${tag} 还没有配件组合，无法测试`)
    }
    if (s.tests.has(ref)) conflict('test_exists', `测试工单 ${ref} 已存在`)
    if (!['pass', 'fail', 'ok', 'ng'].includes(result)) {
      badRequest('invalid_result', '测试结果必须是 pass/fail')
    }
    const normalized = result === 'ok' || result === 'pass' ? 'pass' : 'fail'
    const test = {
      ref,
      machineTag: tag,
      comboId: machine.activeComboId,
      result: normalized,
      site: site ?? machine.site,
      at: new Date().toISOString(),
    }
    s.tests.set(ref, test)
    if (normalized === 'pass') machine.status = 'tested'
    s.pushEvent('test_recorded', { tag, ref, result: normalized })
    return test
  }

  refurbTasks(arg) {
    const site = typeof arg === 'string' ? arg : arg.site
    const s = this.#s()
    const machines = [...s.machines.values()]
      .filter((m) => m.site === site && !['delivered'].includes(m.status))
      .map((m) => ({
        tag: m.tag,
        status: m.status,
        activeComboId: m.activeComboId,
        testPassing: currentTestPassing(s, m),
        blockers: deliveryBlockers(s, m, { now: this.now() }).map((b) => b.code),
      }))
    return { site, machines }
  }

  // ---------- 处置方 ----------

  // 登记/修订一张（批量）处置证明。rev 必须递增；effect=void 表示整证作废。
  registerProof({ id, rev, media, effect = 'done' }) {
    const s = this.#s()
    if (!Array.isArray(media) && effect !== 'void') {
      badRequest('invalid_media', '证明必须列出介质范围')
    }
    const existing = s.proofs.get(id)
    if (existing) {
      if (rev <= existing.rev) {
        conflict('rev_conflict', `证明 ${id} 的修订号必须大于当前 ${existing.rev}`)
      }
    }
    const proof = {
      id,
      rev,
      media: [...(media ?? [])],
      effect,
      updatedAt: new Date().toISOString(),
      history: existing
        ? [...existing.history, { rev: existing.rev, media: existing.media, effect: existing.effect }]
        : [],
    }
    s.proofs.set(id, proof)
    s.pushEvent('proof_registered', { id, rev, media: proof.media, effect })
    this.#applyProofEffects()
    return proof
  }

  // 从对接方重放拉取证明并按修订覆盖。
  async syncProof({ id }) {
    const s = this.#s()
    const proofId = id
    const remote = await this.partner.fetchProof(proofId)
    const existing = s.proofs.get(proofId)
    if (existing && remote.rev < existing.rev) {
      conflict('rev_conflict', `对接方修订 ${remote.rev} 落后于本地 ${existing.rev}`)
    }
    const proof = {
      id: remote.id,
      rev: remote.rev,
      media: [...remote.media],
      effect: remote.effect,
      updatedAt: new Date().toISOString(),
      history: existing
        ? [...existing.history, { rev: existing.rev, media: existing.media, effect: existing.effect }]
        : [],
    }
    s.proofs.set(proof.id, proof)
    s.pushEvent('proof_synced', { id: proof.id, rev: proof.rev, media: proof.media, effect: proof.effect })
    this.#applyProofEffects()
    return proof
  }

  // 统一重算：证明覆盖状态、复用授权、仓内暂停与核对通知。
  #applyProofEffects() {
    const s = this.#s()

    // 1) 推进介质状态
    for (const medium of s.media.values()) {
      if (medium.kind !== 'original') continue
      if (medium.mandate === 'return') continue // 返还只认资产方签收
      const covered = this.#covered(medium.serial)
      if (medium.mandate === 'reusable') {
        if (covered && medium.state === 'awaiting_credential') {
          medium.state = 'reuse_ready'
          medium.settlement = this.#settlementFromProof(medium.serial)
          medium.history.push({ at: new Date().toISOString(), event: 'reuse_authorized' })
        } else if (!covered && medium.installedIn === null) {
          // 修订把该介质移出范围：尚未装机的回到待凭据；
          // 已装机的保留状态，由所在机器的交付暂停与核对通知体现。
          medium.state = 'awaiting_credential'
          medium.settlement = null
          medium.history.push({ at: new Date().toISOString(), event: 'reuse_revoked' })
        }
      } else if (medium.mandate === 'disposition') {
        medium.settlement = covered ? this.#settlementFromProof(medium.serial) : null
        medium.state = covered ? 'disposed' : 'awaiting_disposition'
      }
    }

    // 2) 仓内机器暂停/恢复：只停仍在仓内且原介质因本次修订失去有效凭据的机器。
    const affectedMachines = new Set()
    for (const machine of s.machines.values()) {
      if (machine.status === 'delivered') continue // 已送达不停发、不改签收
      const hasUnsettled = machine.originalMedia.some((serial) => {
        const m = s.media.get(serial)
        return m && !isOriginalSettled(s, m)
      })
      const existing = machine.holds.find((h) => h.reasonType === 'credential_pending')
      if (hasUnsettled && !existing) {
        machine.holds.push({
          reasonType: 'credential_pending',
          reason: '原介质处置凭据缺失或被证明修订移出范围',
          active: true,
          at: new Date().toISOString(),
        })
        affectedMachines.add(machine.tag)
      } else if (!hasUnsettled && existing && existing.active) {
        existing.active = false
        existing.releasedAt = new Date().toISOString()
        affectedMachines.add(machine.tag)
      }
    }

    // 3) 已交付机器：生成/更新核对通知，签收保持不变。
    for (const delivery of s.deliveries.values()) {
      if (delivery.status !== 'signed') continue
      const machine = s.machines.get(delivery.machineTag)
      const impacted = machine.originalMedia.some((serial) => {
        const m = s.media.get(serial)
        return m && !isOriginalSettled(s, m)
      })
      if (!impacted) continue
      let notice = [...s.notices.values()].find(
        (n) => n.deliveryId === delivery.id && n.status === 'pending',
      )
      if (!notice) {
        const id = s.nextRef('NT')
        notice = {
          id,
          deliveryId: delivery.id,
          machineTag: delivery.machineTag,
          school: delivery.school,
          orderRef: delivery.orderRef,
          status: 'pending', // 学校决定：暂收 keep / 交回 return
          at: new Date().toISOString(),
          decidedAt: null,
          decision: null,
        }
        s.notices.set(id, notice)
        delivery.recheck = { noticeId: id, status: 'pending' }
        s.pushEvent('recheck_notice', { id, deliveryId: delivery.id, machineTag: delivery.machineTag })
      }
    }
  }

  #covered(serial) {
    const s = this.#s()
    for (const proof of s.proofs.values()) {
      if (proofEffective(proof) && proofCoveredMedia(proof).has(serial)) return true
    }
    return false
  }

  #settlementFromProof(serial) {
    const s = this.#s()
    for (const proof of s.proofs.values()) {
      if (proofEffective(proof) && proofCoveredMedia(proof).has(serial)) {
        return { kind: 'proof', proofId: proof.id, rev: proof.rev, at: new Date().toISOString() }
      }
    }
    return null
  }

  #reevaluateAffectedMachines(tags) {
    // 返还签收后重算暂停状态
    const s = this.#s()
    for (const tag of tags) {
      const machine = s.machines.get(tag)
      if (!machine || machine.status === 'delivered') continue
      const hasUnsettled = machine.originalMedia.some((serial) => {
        const m = s.media.get(serial)
        return m && !isOriginalSettled(s, m)
      })
      const existing = machine.holds.find((h) => h.reasonType === 'credential_pending')
      if (!hasUnsettled && existing?.active) {
        existing.active = false
        existing.releasedAt = new Date().toISOString()
      } else if (hasUnsettled && !existing) {
        machine.holds.push({
          reasonType: 'credential_pending',
          reason: '原介质处置凭据缺失',
          active: true,
          at: new Date().toISOString(),
        })
      }
    }
  }

  // 处置方查需要核对的原介质（含已交付机器上的追溯）。
  disposerView() {
    const s = this.#s()
    const media = [...s.media.values()]
      .filter((m) => m.kind === 'original')
      .map((m) => {
        const machine = s.machines.get(m.machineTag)
        const delivery = machine?.currentDeliveryId
          ? s.deliveries.get(machine.currentDeliveryId)
          : null
        return {
          serial: m.serial,
          mandate: m.mandate,
          state: m.state,
          settled: isOriginalSettled(s, m),
          settlement: m.settlement,
          machine: m.machineTag,
          machineStatus: machine?.status,
          deliveredTo: delivery ? { school: delivery.school, orderRef: delivery.orderRef } : null,
        }
      })
    const proofs = [...s.proofs.values()].map((p) => ({
      id: p.id,
      rev: p.rev,
      effect: p.effect,
      media: p.media,
      updatedAt: p.updatedAt,
    }))
    return { media, proofs }
  }

  // ---------- 仓点 / 学校订单 ----------

  createOrder({ ref, school, grade, minGB, requested, latest }) {
    const s = this.#s()
    if (s.orders.has(ref)) conflict('order_exists', `订单 ${ref} 已存在`)
    if (!Number.isInteger(requested) || requested <= 0) {
      badRequest('invalid_requested', '所需台数必须为正整数')
    }
    if (!Number.isFinite(minGB) || minGB <= 0) {
      badRequest('invalid_min_gb', '容量要求无效')
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(latest ?? '')) {
      badRequest('invalid_latest', '到货时限必须是 YYYY-MM-DD')
    }
    const order = {
      ref,
      school,
      grade,
      minGB,
      requested,
      latest,
      receivedCount: 0,
      status: 'open',
      lines: [],
      createdAt: new Date().toISOString(),
    }
    s.orders.set(ref, order)
    s.pushEvent('order_created', { ref, school, requested })
    return order
  }

  #eligibleMachines(order) {
    const s = this.#s()
    return [...s.machines.values()]
      .filter((m) => m.status !== 'delivered')
      .filter((m) => machineMatchesOrder(s, m, order, this.now()))
  }

  // 候选机器（学校/仓点可看满足等级、容量、时限的替代机）。
  substitutionCandidates(arg) {
    const orderRef = typeof arg === 'string' ? arg : arg.ref
    const s = this.#s()
    const order = this.#getOrder(orderRef)
    return this.#eligibleMachines(order).map((m) => {
      const blockers = deliveryBlockers(s, m, { now: this.now() })
      return {
        tag: m.tag,
        grade: m.grade,
        onHold: machineOnHold(m),
        reservedTo: this.#activeReservationOf(m.tag)?.orderRef ?? null,
        blockers: blockers.map((b) => b.code),
        deliverable: blockers.length === 0,
      }
    })
  }

  // 预留：两个学校争同一台时，只对实际已保留的机器发确认。
  reserveMachine({ orderRef, tag }) {
    const s = this.#s()
    const order = this.#getOrder(orderRef)
    const machine = this.#getMachine(tag)
    if (machine.status === 'delivered') {
      conflict('machine_delivered', `整机 ${tag} 已交付，不能预留`)
    }
    const existing = this.#activeReservationOf(tag)
    if (existing) {
      if (existing.orderRef === orderRef) return s.reservations.get(existing.id)
      conflict(
        'machine_reserved',
        `整机 ${tag} 已为订单 ${existing.orderRef} 实际保留，不能再确认给 ${orderRef}`,
      )
    }
    const remaining = orderDemandRemaining(order)
    const activeForOrder = [...s.reservations.values()].filter(
      (r) => r.orderRef === orderRef && r.active,
    ).length
    if (activeForOrder >= remaining) {
      conflict(
        'demand_met',
        `订单 ${orderRef} 剩余需求 ${remaining} 台已全部预留，不能增加所需台数`,
      )
    }
    if (!machineMatchesOrder(s, machine, order, this.now())) {
      badRequest('spec_mismatch', `整机 ${tag} 不满足订单 ${orderRef} 的等级、容量或到货时限`)
    }
    const id = s.nextRef('RS')
    const reservation = {
      id,
      orderRef,
      school: order.school,
      machineTag: tag,
      active: true,
      at: new Date().toISOString(),
      confirmedAt: null,
    }
    s.reservations.set(id, reservation)
    machine.reservations.push(id)
    s.pushEvent('reserved', { id, orderRef, tag })
    return reservation
  }

  releaseReservation({ reservationId }) {
    const s = this.#s()
    const r = s.reservations.get(reservationId)
    if (!r) notFound('预留记录', reservationId)
    if (!r.active) conflict('reservation_inactive', '预留已失效')
    r.active = false
    r.releasedAt = new Date().toISOString()
    s.pushEvent('reservation_released', { reservationId })
    return r
  }

  // 交付：核对当前测试、原介质处置落定、替换介质可用与暂停状态。
  deliver({ orderRef, tag }) {
    const s = this.#s()
    const order = this.#getOrder(orderRef)
    const machine = this.#getMachine(tag)

    const remaining = orderDemandRemaining(order)
    if (remaining <= 0) {
      conflict('demand_met', `订单 ${orderRef} 需求已履行，不能把整单重新确认`)
    }
    const blockers = deliveryBlockers(s, machine, { now: this.now() })
    if (blockers.length > 0) {
      fail(
        'delivery_blocked',
        `整机 ${tag} 暂不能交付：${blockers.map((b) => b.detail).join('；')}`,
        409,
        { blockers },
      )
    }
    if (!machineMatchesOrder(s, machine, order, this.now())) {
      badRequest('spec_mismatch', `整机 ${tag} 不满足订单 ${orderRef} 的规格或时限`)
    }
    // 预留归属：若机器被别的订单实际保留，则不能发给本订单
    const reservation = this.#activeReservationOf(tag)
    if (reservation && reservation.orderRef !== orderRef) {
      conflict(
        'reservation_owner',
        `整机 ${tag} 已保留给订单 ${reservation.orderRef}`,
      )
    }

    const combo = s.combos.get(machine.activeComboId)
    const test = [...s.tests.values()]
      .filter((t) => t.machineTag === tag)
      .sort((a, b) => (a.at < b.at ? 1 : -1))[0]

    const id = s.nextRef('DL')
    const delivery = {
      id,
      machineTag: tag,
      orderRef,
      school: order.school,
      site: machine.site,
      comboSnapshot: {
        comboId: combo.id,
        media: combo.media.map((serial) => ({
          serial,
          capacityGB: s.media.get(serial).capacityGB ?? null,
        })),
      },
      testRef: test?.ref ?? null,
      status: 'in_transit',
      signed: false,
      deliveredAt: new Date().toISOString(),
      signedAt: null,
      receiptRef: null,
      returnedAt: null,
      recheck: null,
    }
    s.deliveries.set(id, delivery)
    machine.status = 'in_transit'
    machine.currentDeliveryId = id
    if (reservation) {
      reservation.active = false
      reservation.confirmedAt = new Date().toISOString()
    }
    s.pushEvent('delivered', { id, orderRef, tag })
    return delivery
  }

  // 学校签收（实际收件确认；事件通知不替代签收）。
  signDelivery({ deliveryId, receiptRef }) {
    const s = this.#s()
    const delivery = this.#getDelivery(deliveryId)
    if (delivery.signed) {
      conflict('already_signed', `交付 ${deliveryId} 已签收，已签收不能改成未发`)
    }
    if (delivery.status === 'returned') {
      conflict('delivery_returned', '已交回的交付不能再签收')
    }
    delivery.signed = true
    delivery.status = 'signed'
    delivery.signedAt = new Date().toISOString()
    delivery.receiptRef = receiptRef ?? delivery.receiptRef
    const machine = s.machines.get(delivery.machineTag)
    machine.status = 'delivered'
    const order = s.orders.get(delivery.orderRef)
    order.receivedCount += 1
    order.lines.push({
      deliveryId,
      machineTag: delivery.machineTag,
      state: 'received',
      at: delivery.signedAt,
    })
    s.pushEvent('signed', { deliveryId, receiptRef: delivery.receiptRef })
    // 签收后重算，若凭据已缺失则产生核对通知（不改签收）
    this.#applyProofEffects()
    return delivery
  }

  // 从对接方重放学校逐整机收件回报并登记。
  async syncSchoolReceipt({ school, orderRef }) {
    const s = this.#s()
    const order = this.#getOrder(orderRef)
    if (order.school !== school) {
      fail('school_mismatch', '该订单不属于此学校', 403)
    }
    const report = await this.partner.fetchSchoolReceipt(school, orderRef)
    const results = []
    for (const tag of report.machines ?? []) {
      const machine = s.machines.get(tag)
      if (!machine) {
        results.push({ tag, accepted: false, reason: 'unknown_machine' })
        continue
      }
      const delivery = machine.currentDeliveryId
        ? s.deliveries.get(machine.currentDeliveryId)
        : null
      if (!delivery || delivery.orderRef !== orderRef) {
        results.push({ tag, accepted: false, reason: 'no_delivery' })
        continue
      }
      if (delivery.signed) {
        results.push({ tag, accepted: true, alreadySigned: true })
        continue
      }
      if (report.signed) {
        this.signDelivery({ deliveryId: delivery.id, receiptRef: `SYNC-${delivery.id}` })
        results.push({ tag, accepted: true, incident: report.incident ?? null })
      } else {
        results.push({ tag, accepted: false, reason: 'not_signed_by_school' })
      }
    }
    return { report, results }
  }

  // 学校对核对通知作决定：暂收 keep 或交回 return。
  decideRecheck({ noticeId, decision }) {
    const s = this.#s()
    const notice = s.notices.get(noticeId)
    if (!notice) notFound('核对通知', noticeId)
    if (notice.status !== 'pending') {
      conflict('notice_decided', `通知 ${noticeId} 已有决定：${notice.decision}`)
    }
    if (!['keep', 'return'].includes(decision)) {
      badRequest('invalid_decision', '决定必须是 keep（暂收）或 return（交回）')
    }
    notice.status = 'decided'
    notice.decision = decision
    notice.decidedAt = new Date().toISOString()

    const delivery = s.deliveries.get(notice.deliveryId)
    delivery.recheck = { noticeId, status: decision }
    const order = s.orders.get(delivery.orderRef)

    if (decision === 'return') {
      // 交回：保留实际签收记录与所用配件快照，只把剩余需求重新打开，不自动增台数。
      delivery.status = 'returned'
      delivery.returnedAt = new Date().toISOString()
      const line = order.lines.find((l) => l.deliveryId === delivery.id)
      if (line) line.state = 'returned'
      order.receivedCount = Math.max(0, order.receivedCount - 1)
      const machine = s.machines.get(delivery.machineTag)
      machine.status = 'returned_to_site'
      s.pushEvent('recheck_return', { noticeId, deliveryId: delivery.id })
    } else {
      s.pushEvent('recheck_keep', { noticeId, deliveryId: delivery.id })
    }
    return { notice, delivery }
  }

  // ---------- 学校订单视图 ----------

  // 按学校订单说明：仍可按期兑付 / 等凭据 / 作废证明影响到哪些已收机器。
  // 学校只收当前整机适用规格，不获原委托方资料。
  orderView(arg) {
    const orderRef = typeof arg === 'string' ? arg : arg.ref
    const s = this.#s()
    const order = this.#getOrder(orderRef)
    const remaining = orderDemandRemaining(order)
    const deadlineOk = withinDeadline(order.latest, this.now())

    const candidates = this.#eligibleMachines(order).map((m) => {
      const blockers = deliveryBlockers(s, m, { now: this.now() })
      const reservation = this.#activeReservationOf(m.tag)
      return {
        tag: m.tag,
        grade: m.grade,
        deliverable: blockers.length === 0,
        reservedForThisOrder: reservation?.orderRef === orderRef,
        blockers: sanitizeBlockersForSchool(blockers),
      }
    })

    const onTime = candidates.filter((c) => c.deliverable)
    const waitingCredential = candidates.filter(
      (c) => !c.deliverable && c.blockers.some((b) => b.code === 'credential_pending'),
    )
    const blockedOther = candidates.filter(
      (c) =>
        !c.deliverable &&
        !c.blockers.some((b) => b.code === 'credential_pending'),
    )

    // 已收机器（含受作废/修订证明影响的核对通知）；只给当前规格，不给原介质/委托方。
    const received = order.lines.map((line) => {
      const delivery = s.deliveries.get(line.deliveryId)
      const capacity = delivery.comboSnapshot.media.reduce(
        (max, m) => Math.max(max, m.capacityGB ?? 0),
        0,
      )
      const notice = delivery.recheck?.noticeId
        ? s.notices.get(delivery.recheck.noticeId)
        : null
      return {
        machineTag: line.machineTag,
        state: line.state,
        signed: delivery.signed,
        signedAt: delivery.signedAt,
        currentSpec: {
          grade: s.machines.get(delivery.machineTag).grade,
          systemDiskGB: capacity,
        },
        recheck: notice
          ? {
              noticeId: notice.id,
              status: notice.status,
              decision: notice.decision,
              message: '该机相关处置凭据被证明修订/作废影响，请核对后决定暂收或交回',
            }
          : null,
      }
    })

    return {
      order: {
        ref: order.ref,
        school: order.school,
        grade: order.grade,
        minGB: order.minGB,
        requested: order.requested,
        latest: order.latest,
        received: order.receivedCount,
        remaining,
        deadlinePassed: !deadlineOk,
      },
      deliverableOnTime: onTime,
      waitingCredential,
      blockedOther,
      received,
      affectedReceived: received.filter((r) => r.recheck !== null),
    }
  }

  // ---------- 管理/审计 ----------

  listEvents() {
    return this.#s().events
  }

  listMachines() {
    return [...this.#s().machines.values()]
  }

  listMedia() {
    return [...this.#s().media.values()]
  }
}
