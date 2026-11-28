// 对接方客户端：服务只核对合成凭据，通过本地 HTTP 重放服务读取
// 处置证明修订和学校收件回报；不连接真实电脑或擦除工具。
import { fail } from './errors.mjs'

const DEFAULT_BASE = process.env.PARTNER_URL ?? 'http://127.0.0.1:4100'

export class PartnerClient {
  constructor(base = DEFAULT_BASE, fetchImpl = fetch) {
    this.base = base.replace(/\/$/, '')
    this.fetchImpl = fetchImpl
  }

  async #request(path) {
    let res
    try {
      res = await this.fetchImpl(this.base + path, { method: 'GET' })
    } catch (err) {
      fail('partner_unavailable', `对接方暂不可用：${err.message}`, 502)
    }
    if (res.status === 404) {
      fail('partner_not_found', `对接方没有该路径的回报：${path}`, 422)
    }
    if (!res.ok) {
      fail('partner_error', `对接方返回异常状态 ${res.status}`, 502)
    }
    return res.json()
  }

  // 处置证明（带修订）。对接方按契约以 GET 重放当前修订回报。
  fetchProof(proofId) {
    return this.#request(`/certifier/proofs/${encodeURIComponent(proofId)}`)
  }

  // 学校逐整机收件回报。对接方按契约以 GET 重放。
  fetchSchoolReceipt(school, requestRef) {
    return this.#request(
      `/school/${encodeURIComponent(school)}/deliveries/${encodeURIComponent(requestRef)}`,
    )
  }
}
