import { expect, test } from './console-guard'
import { newUser } from './support/test-data'

const api = 'http://localhost:8787/api'

test('F06 #609: 複数の表示対象イベントの集計を1回で取得する', async ({ request }) => {
  const user = newUser('event_summaries_609')
  expect((await request.post(api + '/auth/register', { data: user })).status()).toBe(201)
  const login = await request.post(api + '/auth/login', { data: { email: user.email, password: user.password } })
  expect(login.status()).toBe(200)
  const headers = { Authorization: 'Bearer ' + (await login.json()).accessToken }
  expect((await request.post(api + '/households', { headers, data: { name: '[E2E_TEST] event summaries' } })).status()).toBe(201)
  const categories = await request.get(api + '/kakeibo-categories', { headers })
  expect(categories.status()).toBe(200)
  const [{ id: categoryId }] = await categories.json()
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date())
  const create = async (name: string, showOnDashboard: boolean) => {
    const response = await request.post(api + '/events', {
      headers, data: { name: '[E2E_TEST] ' + name, eventDate: today, personal: false, showOnDashboard },
    })
    expect(response.status()).toBe(201)
    return (await response.json()).id as number
  }
  const paid = await create('paid', true)
  const zero = await create('zero', true)
  const hidden = await create('hidden', false)
  for (const eventId of [paid, hidden]) {
    expect((await request.post(api + '/expenses', {
      headers, data: { eventId, categoryId, expenseDate: today, amount: 300, purpose: '[E2E_TEST] event expense' },
    })).status()).toBe(201)
  }
  const response = await request.get(api + '/events/summaries?period=month', { headers })
  expect(response.status()).toBe(200)
  expect(await response.json()).toEqual([{ eventId: paid, total: 300 }, { eventId: zero, total: 0 }])
  expect((await request.get(api + '/events/' + hidden + '/summary?period=month', { headers })).status()).toBe(404)
})
