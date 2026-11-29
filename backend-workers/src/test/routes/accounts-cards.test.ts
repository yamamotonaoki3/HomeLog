import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { signAccessToken } from '../../lib/jwt'
import app from '../../index'

async function resetDb() {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM expense_splits'),
    env.DB.prepare('DELETE FROM incomes'),
    env.DB.prepare('DELETE FROM expenses'),
    env.DB.prepare('DELETE FROM fixed_costs'),
    env.DB.prepare('DELETE FROM card_charges'),
    env.DB.prepare('DELETE FROM cards'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM income_categories'),
    env.DB.prepare('DELETE FROM kakeibo_categories'),
    env.DB.prepare('DELETE FROM household_members'),
    env.DB.prepare('DELETE FROM households'),
    env.DB.prepare('DELETE FROM users'),
  ])
}

async function createUserWithHousehold(email: string): Promise<{ userId: number; headers: Record<string, string> }> {
  const user = await env.DB.prepare(
    'INSERT INTO users (email, password_hash, display_name) VALUES (?, ?, ?) RETURNING id',
  )
    .bind(email, 'dummy-hash', 'テスト太郎')
    .first<{ id: number }>()
  if (!user) throw new Error('test setup error')
  const household = await env.DB.prepare('INSERT INTO households (name, invite_code) VALUES (?, ?) RETURNING id')
    .bind('テスト世帯', `CODE${user.id}00000000000`.slice(0, 16))
    .first<{ id: number }>()
  if (!household) throw new Error('test setup error')
  await env.DB.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)')
    .bind(household.id, user.id)
    .run()
  const token = await signAccessToken(user.id, env.JWT_SECRET, 900)
  return { userId: user.id, headers: { Authorization: `Bearer ${token}` } }
}

async function createAccount(headers: Record<string, string>, balance = 10000): Promise<{ id: number }> {
  const res = await app.request(
    '/api/accounts',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ name: 'メイン口座', type: 'bank', balance }),
    },
    env,
  )
  return res.json()
}

async function seedCard(accountId: number, name: string, cardType = 'credit', balance = 0): Promise<number> {
  const card = await env.DB.prepare('INSERT INTO cards (account_id, name, card_type, balance) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(accountId, name, cardType, balance)
    .first<{ id: number }>()
  if (!card) throw new Error('test setup error')
  return card.id
}

async function requestWithQueryCount(path: string, init: RequestInit) {
  let queries = 0
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        queries++
        return target.prepare(sql)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const response = await app.request(path, init, { ...env, DB })
  return { response, queries }
}

function beforeBatch(action: () => Promise<void>) {
  let fired = false
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
        if (!fired) {
          fired = true
          await action()
        }
        return target.batch(statements)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { bindings: { ...env, DB }, wasTriggered: () => fired }
}

beforeEach(async () => {
  await resetDb()
})

describe('口座管理', () => {
  it('作成・一覧取得ができ、他人の口座は見えない', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const other = await createUserWithHousehold('hanako@example.com')
    await createAccount(headers)
    await createAccount(other.headers)

    const res = await app.request('/api/accounts', { headers }, env)

    expect(res.status).toBe(200)
    const body = await res.json<{ name: string; balance: number; cards: unknown[] }[]>()
    expect(body).toHaveLength(1)
    expect(body[0].balance).toBe(10000)
    expect(body[0].cards).toEqual([])
  })

  it('口座とカードのID順と公開範囲を保ったまま複数口座を4照会以内で返す', async () => {
    const owner = await createUserWithHousehold('testuser_account_list@example.com')
    const family = await createUserWithHousehold('testuser_account_family@example.com')
    const { headers } = owner
    const first = await createAccount(headers)
    const empty = await createAccount(headers, 20000)
    const last = await createAccount(headers, 30000)
    const deleted = await createAccount(headers)
    const otherHousehold = await createAccount(headers)
    const familyAccount = await createAccount(family.headers)
    const firstCard = await seedCard(first.id, '[E2E_TEST] Z', 'charge', 1500)
    const lastCard = await seedCard(last.id, '[E2E_TEST] B')
    const secondCard = await seedCard(first.id, '[E2E_TEST] A')
    await seedCard(deleted.id, '[E2E_TEST] deleted')
    await seedCard(otherHousehold.id, '[E2E_TEST] other household')
    await seedCard(familyAccount.id, '[E2E_TEST] family')
    await env.DB.batch([
      env.DB.prepare('UPDATE accounts SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').bind(deleted.id),
      env.DB.prepare('UPDATE accounts SET household_id = (SELECT household_id FROM household_members WHERE user_id = ?) WHERE id = ?')
        .bind(family.userId, otherHousehold.id),
      env.DB.prepare('UPDATE accounts SET household_id = (SELECT household_id FROM household_members WHERE user_id = ?) WHERE id = ?')
        .bind(owner.userId, familyAccount.id),
    ])

    const { response, queries } = await requestWithQueryCount('/api/accounts', { headers })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([
      { id: first.id, name: 'メイン口座', type: 'bank', balance: 10000, cards: [
        { id: firstCard, name: '[E2E_TEST] Z', accountId: first.id, cardType: 'charge', balance: 1500 },
        { id: secondCard, name: '[E2E_TEST] A', accountId: first.id, cardType: 'credit', balance: 0 },
      ] },
      { id: empty.id, name: 'メイン口座', type: 'bank', balance: 20000, cards: [] },
      { id: last.id, name: 'メイン口座', type: 'bank', balance: 30000, cards: [
        { id: lastCard, name: '[E2E_TEST] B', accountId: last.id, cardType: 'credit', balance: 0 },
      ] },
    ])
    // 認証・世帯・口座・カードを含める。
    expect(queries).toBeLessThanOrEqual(4)
  })

  it('編集できる', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)

    const res = await app.request(
      `/api/accounts/${account.id}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name: 'サブ口座', type: 'e_money' }) },
      env,
    )

    expect(res.status).toBe(200)
    const body = await res.json<{ name: string; type: string }>()
    expect(body.name).toBe('サブ口座')
    expect(body.type).toBe('e_money')
  })

  it('過去の支出が参照する口座は履歴と口座名を保持して論理削除する', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const categoryRes = await app.request('/api/kakeibo-categories', { headers }, env)
    const [category] = await categoryRes.json<{ id: number }[]>()
    await app.request(
      '/api/expenses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ expenseDate: '2024-01-01', amount: 500, purpose: '昼食', categoryId: category.id, accountId: account.id }),
      },
      env,
    )

    const res = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(204)
    expect(await env.DB.prepare('SELECT name, balance, deleted_at FROM accounts WHERE id = ?').bind(account.id).first()).toMatchObject({ name: 'メイン口座', balance: 9500, deleted_at: expect.any(String) })
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM expenses WHERE account_id = ?').bind(account.id).first('count')).toBe(1)
    expect(await (await app.request('/api/accounts', { headers }, env)).json()).toEqual([])
  })

  it('未使用の口座は削除でき204を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)

    const res = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(204)
  })

  it('未使用のカードが複数ある口座を5照会以内で物理削除する', async () => {
    const { headers } = await createUserWithHousehold('testuser_account_delete@example.com')
    const account = await createAccount(headers)
    for (const name of ['A', 'B', 'C', 'D']) {
      await seedCard(account.id, '[E2E_TEST] ' + name)
    }

    const { response, queries } = await requestWithQueryCount(`/api/accounts/${account.id}`, { method: 'DELETE', headers })

    expect(response.status).toBe(204)
    expect(await env.DB.prepare('SELECT id FROM accounts WHERE id = ?').bind(account.id).first()).toBeNull()
    expect(await env.DB.prepare('SELECT id FROM cards WHERE account_id = ?').bind(account.id).first()).toBeNull()
    // 認証・世帯・削除条件の確認に加え、batch内の更新と削除も含める。
    expect(queries).toBeLessThanOrEqual(5)
  })

  it('削除バッチ直前にカード残高が変わると400を返して口座を保持する', async () => {
    const { headers } = await createUserWithHousehold('testuser_account_delete_race@example.com')
    const account = await createAccount(headers)
    const cardId = await seedCard(account.id, '[E2E_TEST] charge', 'charge')
    const race = beforeBatch(async () => {
      await env.DB.prepare('UPDATE cards SET balance = -100 WHERE id = ?').bind(cardId).run()
    })

    const response = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, race.bindings)

    expect(race.wasTriggered()).toBe(true)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'VALIDATION_ERROR', message: '使用中の口座は削除できません' })
    expect(await env.DB.prepare('SELECT deleted_at FROM accounts WHERE id = ?').bind(account.id).first()).toEqual({ deleted_at: null })
  })

  it('固定費の引き落とし元(口座)に指定されている口座は削除できず400を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    await app.request(
      '/api/fixed-costs',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ name: '家賃', amount: 80000, paymentDay: 27, personal: false, accountId: account.id }),
      },
      env,
    )

    const res = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(400)
  })

  it('固定費の引き落とし元(カード)の親口座は削除できず400を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'クレカ' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    await app.request(
      '/api/fixed-costs',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ name: '定期購入', amount: 1000, paymentDay: 27, personal: false, cardId: card.id }),
      },
      env,
    )

    const res = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(400)
  })

  it('他人の口座を指定すると404を返す', async () => {
    const other = await createUserWithHousehold('hanako@example.com')
    const otherAccount = await createAccount(other.headers)
    const { headers } = await createUserWithHousehold('taro@example.com')

    const res = await app.request(`/api/accounts/${otherAccount.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(404)
  })
})

describe('カード管理', () => {
  it('creditカードを作成でき、口座の中に含まれる', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)

    const res = await app.request(
      '/api/cards',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ accountId: account.id, name: 'メインカード' }),
      },
      env,
    )
    expect(res.status).toBe(201)
    const card = await res.json<{ cardType: string; balance: number }>()
    expect(card.cardType).toBe('credit')
    expect(card.balance).toBe(0)

    const listRes = await app.request('/api/accounts', { headers }, env)
    const [accountWithCards] = await listRes.json<{ cards: { name: string }[] }[]>()
    expect(accountWithCards.cards.map((c) => c.name)).toContain('メインカード')
  })

  it('残高が0でない・使用中のカードが紐づく口座は削除できない', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const cardRes = await app.request(
      '/api/cards',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ accountId: account.id, name: 'チャージカード', cardType: 'charge' }),
      },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    await app.request(
      `/api/cards/${card.id}/charges`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ fromAccountId: account.id, amount: 1000 }) },
      env,
    )

    const res = await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(400)
  })

  it('チャージ型カードへのチャージで、口座残高が減りカード残高が増える', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 10000)
    const cardRes = await app.request(
      '/api/cards',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ accountId: account.id, name: 'Suica', cardType: 'charge' }),
      },
      env,
    )
    const card = await cardRes.json<{ id: number }>()

    const res = await app.request(
      `/api/cards/${card.id}/charges`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ fromAccountId: account.id, amount: 3000 }) },
      env,
    )

    expect(res.status).toBe(200)
    const body = await res.json<{ cardBalanceAfter: number; accountBalanceAfter: number }>()
    expect(body.cardBalanceAfter).toBe(3000)
    expect(body.accountBalanceAfter).toBe(7000)
  })

  it('creditカードへのチャージは400を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'クレカ' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()

    const res = await app.request(
      `/api/cards/${card.id}/charges`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ fromAccountId: account.id, amount: 1000 }) },
      env,
    )

    expect(res.status).toBe(400)
  })

  it('使用中(支出で参照)のchargeカードは削除できず400を返す', async () => {
    // creditカードの支出はaccount_idに記録され、expenses.card_idはNULLのままになる
    // (既存Java実装のinsertExpenseForCardと同じ挙動)ため、「支出で使用中」の判定に
    // card_idが直接使われるのはchargeカードのケースのみ。
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'Suica', cardType: 'charge' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    await app.request(
      `/api/cards/${card.id}/charges`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ fromAccountId: account.id, amount: 2000 }) },
      env,
    )
    const categoryRes = await app.request('/api/kakeibo-categories', { headers }, env)
    const [category] = await categoryRes.json<{ id: number }[]>()
    await app.request(
      '/api/expenses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ expenseDate: '2024-01-01', amount: 500, purpose: '昼食', categoryId: category.id, cardId: card.id }),
      },
      env,
    )

    const res = await app.request(`/api/cards/${card.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(400)
  })

  it('固定費の引き落とし元に指定されているカードは削除できず400を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'Suica', cardType: 'charge' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    await app.request(
      '/api/fixed-costs',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ name: '定期購入', amount: 500, paymentDay: 27, personal: false, cardId: card.id }),
      },
      env,
    )

    const res = await app.request(`/api/cards/${card.id}`, { method: 'DELETE', headers }, env)

    expect(res.status).toBe(400)
  })
})

describe('GET /api/accounts/:id/transactions', () => {
  it.each(['income', 'expense', 'charge'] as const)('履歴取得直前の%sも残高と同じ時点から返す (#393)', async (kind) => {
    const { headers } = await createUserWithHousehold(`testuser_history_${kind}@example.com`)
    const account = await createAccount(headers, 10000)
    const post = async (path: string, body: unknown, status = 201) => {
      const response = await app.request(`/api/${path}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env)
      expect(response.status).toBe(status)
      return response.json<{ id: number }>()
    }
    const categories = await (await app.request('/api/kakeibo-categories', { headers }, env)).json<{ id: number }[]>()
    const incomeCategories = await (await app.request('/api/income-categories', { headers }, env)).json<{ id: number }[]>()
    const earlier = await post('expenses', { expenseDate: '2026-01-01', amount: 50, purpose: '[E2E_TEST] earlier', categoryId: categories[0].id, accountId: account.id })
    // 同一秒の異種取引の既存の順序制約とは分離して、取得時点だけを検証する。
    await env.DB.prepare("UPDATE expenses SET created_at = '2026-01-01 00:00:00' WHERE id = ?").bind(earlier.id).run()
    const card = kind === 'charge' ? await post('cards', { accountId: account.id, name: '[E2E_TEST] charge', cardType: 'charge' }) : null
    const race = beforeBatch(async () => {
      if (kind === 'income') {
        await post('incomes', { incomeDate: '2099-01-01', amount: 100, content: '[E2E_TEST] concurrent', categoryId: incomeCategories[0].id, accountId: account.id })
      } else if (kind === 'expense') {
        await post('expenses', { expenseDate: '2099-01-01', amount: 100, purpose: '[E2E_TEST] concurrent', categoryId: categories[0].id, accountId: account.id })
      } else {
        await post(`cards/${card!.id}/charges`, { fromAccountId: account.id, amount: 100 }, 200)
      }
    })
    const response = await app.request(`/api/accounts/${account.id}/transactions`, { headers }, race.bindings)
    expect(race.wasTriggered()).toBe(true)
    expect(response.status).toBe(200)
    const body = await response.json<{ currentBalance: number; transactions: { type: string; balanceAfter: number }[] }>()
    const expected = 9950 + (kind === 'income' ? 100 : -100)
    expect(body.currentBalance).toBe(expected)
    expect(body.transactions).toHaveLength(2)
    expect(body.transactions[0]).toMatchObject({ type: kind, balanceAfter: expected })
    expect(body.transactions[1]).toMatchObject({ type: 'expense', balanceAfter: 9950 })
  })

  it('履歴バッチ直前に削除された口座は古い残高を返さず404にする (#393)', async () => {
    const { headers } = await createUserWithHousehold('testuser_history_deleted@example.com')
    const account = await createAccount(headers)
    const race = beforeBatch(async () => {
      expect((await app.request(`/api/accounts/${account.id}`, { method: 'DELETE', headers }, env)).status).toBe(204)
    })
    const response = await app.request(`/api/accounts/${account.id}/transactions`, { headers }, race.bindings)
    expect(race.wasTriggered()).toBe(true)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'RESOURCE_NOT_FOUND' })
  })

  it('同じ世帯の他人の口座でも取引履歴は404にする (#393)', async () => {
    const owner = await createUserWithHousehold('testuser_history_owner@example.com')
    const other = await createUserWithHousehold('testuser_history_other@example.com')
    await env.DB.prepare('UPDATE household_members SET household_id = (SELECT household_id FROM household_members WHERE user_id = ?) WHERE user_id = ?').bind(owner.userId, other.userId).run()
    const account = await createAccount(owner.headers)
    expect((await app.request(`/api/accounts/${account.id}/transactions`, { headers: other.headers }, env)).status).toBe(404)
  })

  async function firstCategoryId(headers: Record<string, string>, kind: 'kakeibo' | 'income'): Promise<number> {
    const res = await app.request(kind === 'kakeibo' ? '/api/kakeibo-categories' : '/api/income-categories', { headers }, env)
    const [category] = await res.json<{ id: number }[]>()
    return category.id
  }

  // 明示的な business date / created_at を持つ支出・収入を直接挿入し、口座残高も同期させる。
  async function seedExpense(accountId: number, categoryId: number, amount: number, date: string, createdAt: string, purpose = '買い物') {
    const hh = await env.DB.prepare('SELECT household_id, owner_user_id FROM accounts WHERE id = ?').bind(accountId).first<{ household_id: number; owner_user_id: number }>()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO expenses (household_id, payer_user_id, category_id, account_id, amount, purpose, expense_date, include_in_household_total, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).bind(hh!.household_id, hh!.owner_user_id, categoryId, accountId, amount, purpose, date, createdAt),
      env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(amount, accountId),
    ])
  }
  async function seedIncome(accountId: number, categoryId: number, amount: number, date: string, createdAt: string) {
    const hh = await env.DB.prepare('SELECT household_id, owner_user_id FROM accounts WHERE id = ?').bind(accountId).first<{ household_id: number; owner_user_id: number }>()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO incomes (household_id, earner_user_id, category_id, account_id, amount, content, income_date, created_at)
         VALUES (?, ?, ?, ?, ?, '割り勘精算', ?, ?)`,
      ).bind(hh!.household_id, hh!.owner_user_id, categoryId, accountId, amount, date, createdAt),
      env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(amount, accountId),
    ])
  }

  it('支出・収入を日付降順で返し、取引後残高を変動順に再構成する', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 10000)
    const kCat = await firstCategoryId(headers, 'kakeibo')
    const iCat = await firstCategoryId(headers, 'income')

    await seedExpense(account.id, kCat, 3000, '2026-01-10', '2026-01-10 10:00:00') // 10000 -> 7000
    await seedIncome(account.id, iCat, 1000, '2026-01-12', '2026-01-12 10:00:00') // 7000 -> 8000

    const body = await (await app.request(`/api/accounts/${account.id}/transactions`, { headers }, env)).json<{
      currentBalance: number
      transactions: { type: string; direction: string; amount: number; balanceAfter: number }[]
    }>()

    expect(body.currentBalance).toBe(8000)
    expect(body.transactions).toHaveLength(2)
    expect(body.transactions[0]).toMatchObject({ type: 'income', direction: 'in', amount: 1000, balanceAfter: 8000 })
    expect(body.transactions[1]).toMatchObject({ type: 'expense', direction: 'out', amount: 3000, balanceAfter: 7000 })
  })

  it('遡って登録された取引でも、取引後残高は変動順(created_at順)で正しく計算される', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 10000)
    const kCat = await firstCategoryId(headers, 'kakeibo')
    const iCat = await firstCategoryId(headers, 'income')

    // 先に収入(業務日付は後の 1/12)、後から支出を 1/10 に遡って登録。
    await seedIncome(account.id, iCat, 1000, '2026-01-12', '2026-01-05 10:00:00') // 10000 -> 11000
    await seedExpense(account.id, kCat, 3000, '2026-01-10', '2026-01-06 10:00:00') // 11000 -> 8000

    const body = await (await app.request(`/api/accounts/${account.id}/transactions`, { headers }, env)).json<{
      currentBalance: number
      transactions: { type: string; date: string; balanceAfter: number }[]
    }>()

    expect(body.currentBalance).toBe(8000)
    // 表示は業務日付の降順: 1/12 の収入 → 1/10 の支出
    expect(body.transactions[0]).toMatchObject({ type: 'income', date: '2026-01-12', balanceAfter: 11000 })
    expect(body.transactions[1]).toMatchObject({ type: 'expense', date: '2026-01-10', balanceAfter: 8000 })
  })

  it('チャージ元になった口座はチャージが out として履歴に出る', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 10000)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'Suica', cardType: 'charge' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    await app.request(
      `/api/cards/${card.id}/charges`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ fromAccountId: account.id, amount: 2000 }) },
      env,
    )

    const body = await (await app.request(`/api/accounts/${account.id}/transactions`, { headers }, env)).json<{
      transactions: { type: string; direction: string; amount: number; description: string; balanceAfter: number }[]
    }>()
    expect(body.transactions).toHaveLength(1)
    expect(body.transactions[0]).toMatchObject({ type: 'charge', direction: 'out', amount: 2000, balanceAfter: 8000 })
    expect(body.transactions[0].description).toContain('Suica')
  })

  it('取引ゼロの口座は空配列を返す', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 5000)
    const body = await (await app.request(`/api/accounts/${account.id}/transactions`, { headers }, env)).json<{
      currentBalance: number
      transactions: unknown[]
    }>()
    expect(body.currentBalance).toBe(5000)
    expect(body.transactions).toEqual([])
  })

  it('他人の口座の取引履歴は404', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const other = await createUserWithHousehold('hanako@example.com')
    const account = await createAccount(headers)
    const res = await app.request(`/api/accounts/${account.id}/transactions`, { headers: other.headers }, env)
    expect(res.status).toBe(404)
  })

  it('creditカード経由の支出(expenses.account_idに親口座)も履歴に出る', async () => {
    const { headers } = await createUserWithHousehold('taro@example.com')
    const account = await createAccount(headers, 10000)
    const cardRes = await app.request(
      '/api/cards',
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ accountId: account.id, name: 'クレカ' }) },
      env,
    )
    const card = await cardRes.json<{ id: number }>()
    const categoryId = await firstCategoryId(headers, 'kakeibo')
    await app.request(
      '/api/expenses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ expenseDate: '2026-02-01', amount: 1500, purpose: '外食', categoryId, cardId: card.id }),
      },
      env,
    )

    const body = await (await app.request(`/api/accounts/${account.id}/transactions`, { headers }, env)).json<{
      transactions: { type: string; direction: string; amount: number; description: string }[]
    }>()
    expect(body.transactions).toHaveLength(1)
    expect(body.transactions[0]).toMatchObject({ type: 'expense', direction: 'out', amount: 1500, description: '外食' })
  })
})
