import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import app from '../../index'
import { signAccessToken } from '../../lib/jwt'

type SplitInput = {
  debtorUserId?: number
  debtorExternalId?: number
  debtorExternalName?: string
  amountDue: number
}

type Split = {
  debtorUserId: number | null
  debtorExternalId: number | null
  debtorExternalName?: string | null
  amountDue: number
}

let headers: Record<string, string>
let categoryId: number
let memberIds: number[]
let externalIds: number[]
let foreignUserId: number
let foreignExternalId: number

beforeEach(async () => {
  const home = await env.DB.prepare('INSERT INTO households (name, invite_code) VALUES (?, ?) RETURNING id')
    .bind('[E2E_TEST] split house', crypto.randomUUID()).first<{ id: number }>()
  const foreignHome = await env.DB.prepare('INSERT INTO households (name, invite_code) VALUES (?, ?) RETURNING id')
    .bind('[E2E_TEST] other house', crypto.randomUUID()).first<{ id: number }>()

  const users = await env.DB.batch<{ id: number }>(Array.from({ length: 12 }, (_, index) =>
    env.DB.prepare('INSERT INTO users (email, password_hash, display_name) VALUES (?, ?, ?) RETURNING id')
      .bind(`testuser_${crypto.randomUUID()}@example.com`, 'dummy', `[E2E_TEST] participant ${index}`),
  ))
  const userIds = users.map(({ results }) => results[0].id)
  const ownerId = userIds[0]
  memberIds = userIds.slice(1, 11)
  foreignUserId = userIds[11]
  await env.DB.batch(userIds.map((id) =>
    env.DB.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)')
      .bind(id === foreignUserId ? foreignHome!.id : home!.id, id),
  ))

  const people = await env.DB.batch<{ id: number }>(Array.from({ length: 11 }, (_, index) =>
    env.DB.prepare('INSERT INTO external_persons (household_id, name) VALUES (?, ?) RETURNING id')
      .bind(index < 10 ? home!.id : foreignHome!.id, `testuser_saved_${index}`),
  ))
  externalIds = people.slice(0, 10).map(({ results }) => results[0].id)
  foreignExternalId = people[10].results[0].id
  categoryId = (await env.DB.prepare('INSERT INTO kakeibo_categories (household_id, name) VALUES (?, ?) RETURNING id')
    .bind(home!.id, '[E2E_TEST] category').first<{ id: number }>())!.id
  headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${await signAccessToken(ownerId, env.JWT_SECRET, 900)}`,
  }
})

const workflows = [
  { path: '/api/expenses', method: 'POST' },
  { path: '/api/expenses', method: 'PUT' },
  { path: '/api/fixed-costs', method: 'POST' },
  { path: '/api/fixed-costs', method: 'PATCH' },
] as const

// Execute against real D1 and count each call that submits SQL.
function measureD1() {
  let roundTrips = 0
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values))
        const value = Reflect.get(target, key)
        if (key === 'first' || key === 'all' || key === 'raw' || key === 'run') {
          return (...args: unknown[]) => {
            roundTrips++
            return value.apply(target, args)
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql))
      if (key === 'batch') return (statements: D1PreparedStatement[]) => {
        roundTrips++
        return target.batch(statements)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { DB, roundTrips: () => roundTrips }
}

async function requester({ path, method }: (typeof workflows)[number]) {
  const details = path === '/api/expenses'
    ? { expenseDate: '2026-01-01', purpose: '[E2E_TEST] expense', categoryId }
    : { name: '[E2E_TEST] fixed cost', paymentDay: 1, personal: false }
  const body = (splits: SplitInput[]) => JSON.stringify({ ...details, amount: 1000, splitInputType: 'amount', splits })
  let url: string = path
  if (method !== 'POST') {
    const created = await app.request(url, { method: 'POST', headers, body: body([]) }, env)
    expect(created.status).toBe(201)
    url += '/' + (await created.json<{ id: number }>()).id
  }
  return async (splits: SplitInput[]) => {
    const measured = measureD1()
    const response = await app.request(url, { method, headers, body: body(splits) }, { ...env, DB: measured.DB })
    return { response, roundTrips: measured.roundTrips() }
  }
}

it.each(workflows)('$method $path keeps the same D1 round trips for 2 and 20 saved participants', async (workflow) => {
  const request = await requester(workflow)
  const splits = memberIds.flatMap((id, index) => [
    { debtorUserId: id, amountDue: 10 },
    { debtorExternalId: externalIds[index], amountDue: 20 },
  ])
  const empty = await request([])
  const few = await request(splits.slice(0, 2))
  const many = await request(splits)
  const expectedStatus = workflow.method === 'POST' ? 201 : 200
  expect(empty.response.status).toBe(expectedStatus)
  expect(few.response.status).toBe(expectedStatus)
  expect(many.response.status).toBe(expectedStatus)
  const populated = await many.response.json<{ splits: Split[] }>()
  expect(populated.splits).toMatchObject(splits)
  expect(few.roundTrips).toBe(empty.roundTrips + 2)
  expect(many.roundTrips).toBe(few.roundTrips)
})

it.each(workflows)('$method $path rejects participants registered to a different household', async (workflow) => {
  const request = await requester(workflow)
  const valid = { debtorUserId: memberIds[0], amountDue: 10 }
  for (const foreign of [{ debtorUserId: foreignUserId }, { debtorExternalId: foreignExternalId }]) {
    const { response } = await request([valid, { ...foreign, amountDue: 20 }])
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'VALIDATION_ERROR',
      message: '割り勘の相手が正しくありません',
      details: [],
    })
  }
})

it.each(workflows.slice(2))('$method $path creates new external participants in one D1 call', async (workflow) => {
  const request = await requester(workflow)
  const empty = await request([])
  const splits = [
    { debtorExternalName: ' testuser_z ', amountDue: 30 },
    { debtorExternalName: 'testuser_a', amountDue: 40 },
    { debtorExternalName: 'testuser_m', amountDue: 50 },
  ]
  const one = await request(splits.slice(0, 1))
  const many = await request(splits)
  const expectedStatus = workflow.method === 'POST' ? 201 : 200
  expect(empty.response.status).toBe(expectedStatus)
  expect(one.response.status).toBe(expectedStatus)
  expect(many.response.status).toBe(expectedStatus)
  const populated = await many.response.json<{ splits: Split[] }>()
  expect(populated.splits).toMatchObject([
    { debtorUserId: null, debtorExternalName: 'testuser_z', amountDue: 30 },
    { debtorUserId: null, debtorExternalName: 'testuser_a', amountDue: 40 },
    { debtorUserId: null, debtorExternalName: 'testuser_m', amountDue: 50 },
  ])
  expect(one.roundTrips).toBe(empty.roundTrips + 1)
  expect(many.roundTrips).toBe(one.roundTrips)
})
