// HTTP 适配层：把 REST 请求映射到 DonationService，统一错误处理。
import { createServer } from 'node:http'
import { DonationService } from './service.mjs'
import { DomainError } from './errors.mjs'

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) {
      const err = new DomainError('body_too_large', '请求体过大', 413)
      throw err
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new DomainError('invalid_json', '请求体不是合法 JSON', 400)
  }
}

// 路由表：[method, pattern, handlerName]，:param 形式取路径参数。
const ROUTES = [
  ['GET', '/health', 'health'],
  ['POST', '/api/admin/reset', 'reset'],
  ['GET', '/api/admin/events', 'events'],

  // 资产方
  ['POST', '/api/owner/machines', 'registerMachine'],
  ['POST', '/api/owner/transfers', 'transferToRefurb'],
  ['POST', '/api/owner/return-receipts', 'registerReturnReceipt'],
  ['GET', '/api/owner/:owner/trace', 'assetTrace'],
  ['GET', '/api/owner/:owner/tasks', 'assetTasks'],

  // 翻新点
  ['POST', '/api/refurb/combos', 'createCombo'],
  ['POST', '/api/refurb/tests', 'recordTest'],
  ['GET', '/api/refurb/sites/:site/tasks', 'refurbTasks'],

  // 处置方
  ['POST', '/api/disposer/proofs', 'registerProof'],
  ['POST', '/api/disposer/proofs/:id/sync', 'syncProof'],
  ['GET', '/api/disposer/view', 'disposerView'],

  // 仓点/订单
  ['POST', '/api/warehouse/orders', 'createOrder'],
  ['GET', '/api/warehouse/orders/:ref/candidates', 'substitutionCandidates'],
  ['POST', '/api/warehouse/reservations', 'reserveMachine'],
  ['POST', '/api/warehouse/reservations/:reservationId/release', 'releaseReservation'],
  ['POST', '/api/warehouse/deliveries', 'deliver'],

  // 学校
  ['POST', '/api/school/deliveries/:deliveryId/sign', 'signDelivery'],
  ['POST', '/api/school/:school/orders/:orderRef/sync-receipt', 'syncSchoolReceipt'],
  ['POST', '/api/school/rechecks/:noticeId/decide', 'decideRecheck'],
  ['GET', '/api/school/orders/:ref/view', 'orderView'],
]

function matchRoute(method, pathname) {
  for (const [m, pattern, name] of ROUTES) {
    if (m !== method) continue
    const pParts = pattern.split('/').filter(Boolean)
    const aParts = pathname.split('/').filter(Boolean)
    if (pParts.length !== aParts.length) continue
    const params = {}
    let ok = true
    for (let i = 0; i < pParts.length; i += 1) {
      if (pParts[i].startsWith(':')) {
        params[pParts[i].slice(1)] = decodeURIComponent(aParts[i])
      } else if (pParts[i] !== aParts[i]) {
        ok = false
        break
      }
    }
    if (ok) return { name, params }
  }
  return null
}

export function createApp(service = new DonationService()) {
  return createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    try {
      await service.ready
      const route = matchRoute(req.method, pathname)
      if (!route) return json(res, 404, { error: 'not_found', message: '未知接口' })

      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {}
      // 路径参数优先，避免请求体里的同名字段覆盖路由实参。
      const args = { ...body, ...route.params }

      if (route.name === 'health') return json(res, 200, { ok: true })
      if (route.name === 'reset') {
        await service.reset()
        return json(res, 200, { reset: true })
      }
      if (route.name === 'events') return json(res, 200, { events: service.listEvents() })

      const handler = service[route.name]
      if (typeof handler !== 'function') {
        return json(res, 404, { error: 'not_found', message: '接口未实现' })
      }
      const result = await handler.call(service, args)
      return json(res, 200, result)
    } catch (err) {
      if (err instanceof DomainError) {
        return json(res, err.status, {
          error: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        })
      }
      return json(res, 500, { error: 'internal', message: err.message })
    }
  })
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.env.PORT ?? 4200)
  const app = createApp()
  app.listen(port, '127.0.0.1', () => {
    console.log('捐赠履约服务监听 http://127.0.0.1:' + app.address().port)
  })
}
