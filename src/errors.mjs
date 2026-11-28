// 业务错误：服务层抛出，HTTP 层映射为状态码。
export class DomainError extends Error {
  constructor(code, message, status = 400, details) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export const fail = (code, message, status, details) => {
  throw new DomainError(code, message, status, details)
}

export const notFound = (what, id) =>
  fail('not_found', `${what} ${id} 不存在`, 404)

export const conflict = (code, message, details) =>
  fail(code, message, 409, details)

export const badRequest = (code, message, details) =>
  fail(code, message, 400, details)
