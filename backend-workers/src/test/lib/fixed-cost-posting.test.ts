import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import app from '../../index'
import { signAccessToken } from '../../lib/jwt'
import { postDueFixedCosts } from '../../lib/fixed-cost-posting'

async function resetDb() {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM expense_splits'),
    env.DB.prepare('DELETE FROM fixed_cost_splits'),
    env.DB.prepare('DELETE FROM expenses'),
    env.DB.prepare('DELETE FROM fixed_costs'),
    env.DB.prepare('DELETE FROM cards'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM kakeibo_categories'),
    env.DB.prepare('DELETE FROM household_members'),
    env.DB.prepare('DELETE FROM households'),
    env.DB.prepare('DELETE FROM users'),
  ])
}

async function createUserWithHousehold(email: string): Promise<{ userId: number; householdId: number }> {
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
  return { userId: user.id, householdId: household.id }
}

async function createFixedCost(params: {
  householdId: number
  userId: number
  name: string
  amount: number
  paymentDay: number
  accountId?: number
  cardId?: number
}): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO fixed_costs (household_id, owner_user_id, created_by_user_id, account_id, card_id, name, amount, payment_day, include_in_household_total)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 0) RETURNING id`,
  )
    .bind(params.householdId, params.userId, params.accountId ?? null, params.cardId ?? null, params.name, params.amount, params.paymentDay)
    .first<{ id: number }>()
  if (!row) throw new Error('test setup error')
  return row.id
}

async function postWithConcurrentChange(today: Date, action: () => Promise<unknown>) {
  // 初回の書き込み直前に別の更新を確定させる。
  const realBatch = env.DB.batch.bind(env.DB)
  const batch = vi.spyOn(env.DB, 'batch').mockImplementationOnce(async (statements) => {
    await action()
    return realBatch(statements)
  })
  try {
    await postDueFixedCosts(env.DB, today)
    expect(batch).toHaveBeenCalled()
  } finally {
    batch.mockRestore()
  }
}

beforeEach(async () => {
  await resetDb()
})

describe('postDueFixedCosts', () => {
  it('複数世帯の固定費・カード・内訳を一括で読み取る', async () => {
    const households = [
      await createUserWithHousehold('testuser_post_budget_a@example.com'),
      await createUserWithHousehold('testuser_post_budget_b@example.com'),
    ]
    const fixedCostIds: number[] = []
    for (const { householdId, userId } of households) {
      const account = await env.DB.prepare("INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, '[E2E_TEST]', 'bank', 5000) RETURNING id")
        .bind(householdId, userId).first<{ id: number }>()
      const card = await env.DB.prepare("INSERT INTO cards (account_id, name, card_type) VALUES (?, '[E2E_TEST]', 'credit') RETURNING id")
        .bind(account!.id).first<{ id: number }>()
      const external = await env.DB.prepare("INSERT INTO external_persons (household_id, name) VALUES (?, 'testuser_budget') RETURNING id")
        .bind(householdId).first<{ id: number }>()
      for (const name of ['A', 'B', 'C']) {
        const fixedCostId = await createFixedCost({ householdId, userId, name: '[E2E_TEST] ' + name, amount: 1001, paymentDay: 27, cardId: card!.id })
        fixedCostIds.push(fixedCostId)
        await env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_ratio, amount_due) VALUES (?, ?, 50, 0)')
          .bind(fixedCostId, external!.id).run()
      }
    }
    const prepare = vi.spyOn(env.DB, 'prepare')
    try {
      await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))
      const reads = prepare.mock.calls.filter(([sql]) => /^\s*(SELECT|WITH)\b/i.test(sql))
      expect(reads).toHaveLength(1)
    } finally {
      prepare.mockRestore()
    }
    const expenses = await env.DB.prepare(
      `SELECT e.fixed_cost_id, s.amount_due FROM expenses e
       JOIN expense_splits s ON s.expense_id = e.id
       JOIN external_persons p ON p.id = s.debtor_external_id AND p.household_id = e.household_id
       JOIN kakeibo_categories k ON k.id = e.category_id AND k.household_id = e.household_id
       WHERE k.is_default = 1 AND k.name = '固定費' AND e.card_id IS NULL
       ORDER BY e.fixed_cost_id`,
    ).all()
    expect(expenses.results).toEqual(fixedCostIds.map((fixed_cost_id) => ({ fixed_cost_id, amount_due: 500 })))
    expect((await env.DB.prepare('SELECT balance FROM accounts ORDER BY id').all()).results).toEqual([{ balance: 1997 }, { balance: 1997 }])
  })

  it('取得後に退出した相手を除外して支払日当日の固定費を計上する', async () => {
    const owner = await createUserWithHousehold('testuser_post_race_owner@example.com')
    const member = await createUserWithHousehold('testuser_post_race_member@example.com')
    await env.DB.prepare('UPDATE household_members SET household_id = ? WHERE user_id = ?').bind(owner.householdId, member.userId).run()
    const external = await env.DB.prepare("INSERT INTO external_persons (household_id, name) VALUES (?, 'testuser_race') RETURNING id")
      .bind(owner.householdId).first<{ id: number }>()
    const fixedCostId = await createFixedCost({ ...owner, name: '[E2E_TEST]', amount: 1001, paymentDay: 27 })
    await env.DB.batch([
      env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_user_id, split_ratio, amount_due) VALUES (?, ?, 50, 500)')
        .bind(fixedCostId, member.userId),
      env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_ratio, amount_due) VALUES (?, ?, 25, 250)')
        .bind(fixedCostId, external!.id),
    ])
    await postWithConcurrentChange(new Date(Date.UTC(2026, 7, 27)), () =>
      env.DB.prepare('DELETE FROM household_members WHERE user_id = ?').bind(member.userId).run(),
    )
    expect((await env.DB.prepare('SELECT fixed_cost_id, expense_date FROM expenses').all()).results)
      .toEqual([{ fixed_cost_id: fixedCostId, expense_date: '2026-08-27' }])
    expect((await env.DB.prepare('SELECT debtor_user_id, debtor_external_id, amount_due FROM expense_splits').all()).results)
      .toEqual([{ debtor_user_id: null, debtor_external_id: external!.id, amount_due: 250 }])
  })

  it('複数件が取得後に変わっても合計2回の読み取りで最新の金額を反映する', async () => {
    const owner = await createUserWithHousehold('testuser_post_amount_race@example.com')
    const account = await env.DB.prepare("INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, '[E2E_TEST]', 'bank', 5000) RETURNING id")
      .bind(owner.householdId, owner.userId).first<{ id: number }>()
    const external = await env.DB.prepare("INSERT INTO external_persons (household_id, name) VALUES (?, 'testuser_race') RETURNING id")
      .bind(owner.householdId).first<{ id: number }>()
    const fixedCostId = await createFixedCost({ ...owner, name: '[E2E_TEST]', amount: 1001, paymentDay: 27, accountId: account!.id })
    const otherFixedCostId = await createFixedCost({ ...owner, name: '[E2E_TEST] second', amount: 500, paymentDay: 27, accountId: account!.id })
    await env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_ratio, amount_due) VALUES (?, ?, 50, 500)')
      .bind(fixedCostId, external!.id).run()
    const prepare = vi.spyOn(env.DB, 'prepare')
    try {
      await postWithConcurrentChange(new Date(Date.UTC(2026, 7, 27)), () =>
        env.DB.prepare('UPDATE fixed_costs SET amount = CASE WHEN id = ? THEN 2001 ELSE 700 END WHERE id IN (?, ?)')
          .bind(fixedCostId, fixedCostId, otherFixedCostId).run(),
      )
      const reads = prepare.mock.calls.filter(([sql]) => /^\s*(SELECT|WITH)\b/i.test(sql))
      expect(reads).toHaveLength(2)
    } finally {
      prepare.mockRestore()
    }
    expect((await env.DB.prepare('SELECT fixed_cost_id, amount FROM expenses ORDER BY fixed_cost_id').all()).results)
      .toEqual([
        { fixed_cost_id: fixedCostId, amount: 2001 },
        { fixed_cost_id: otherFixedCostId, amount: 700 },
      ])
    expect((await env.DB.prepare('SELECT amount_due FROM expense_splits').all()).results).toEqual([{ amount_due: 1000 }])
    expect(await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account!.id).first()).toEqual({ balance: 2299 })
  })

  it('取得後に記録された計上抑止を尊重し、後続の固定費は計上する', async () => {
    const owner = await createUserWithHousehold('testuser_post_suppression_race@example.com')
    const account = await env.DB.prepare("INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, '[E2E_TEST]', 'bank', 5000) RETURNING id")
      .bind(owner.householdId, owner.userId).first<{ id: number }>()
    const external = await env.DB.prepare("INSERT INTO external_persons (household_id, name) VALUES (?, 'testuser_race') RETURNING id")
      .bind(owner.householdId).first<{ id: number }>()
    const suppressed = await createFixedCost({ ...owner, name: '[E2E_TEST] suppressed', amount: 1001, paymentDay: 27, accountId: account!.id })
    const posted = await createFixedCost({ ...owner, name: '[E2E_TEST] posted', amount: 500, paymentDay: 27, accountId: account!.id })
    await env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_ratio, amount_due) VALUES (?, ?, 50, 500)')
      .bind(suppressed, external!.id).run()
    await postWithConcurrentChange(new Date(Date.UTC(2026, 7, 27)), () =>
      env.DB.prepare("INSERT INTO fixed_cost_posting_suppressions (fixed_cost_id, year_month) VALUES (?, '2026-08')").bind(suppressed).run(),
    )

    expect((await env.DB.prepare('SELECT fixed_cost_id FROM expenses').all()).results).toEqual([{ fixed_cost_id: posted }])
    expect((await env.DB.prepare('SELECT id FROM expense_splits').all()).results).toEqual([])
    expect(await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account!.id).first()).toEqual({ balance: 4500 })
  })

  it('支払日が一致する固定費のみを計上する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    await createFixedCost({ householdId, userId, name: '家賃', amount: 80000, paymentDay: 27 })
    await createFixedCost({ householdId, userId, name: '保険', amount: 3000, paymentDay: 1 })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const expenses = await env.DB.prepare('SELECT purpose, amount, fixed_cost_year_month FROM expenses').all<{
      purpose: string
      amount: number
      fixed_cost_year_month: string
    }>()
    expect(expenses.results).toHaveLength(1)
    expect(expenses.results[0].purpose).toBe('家賃')
    expect(expenses.results[0].fixed_cost_year_month).toBe('2026-08')
  })

  it('支払日が月末を超える場合は月末日に計上する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    await createFixedCost({ householdId, userId, name: 'サブスク', amount: 500, paymentDay: 31 })

    // 2026-02は28日まで(うるう年ではない)。
    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 1, 28)))

    const expenses = await env.DB.prepare('SELECT purpose FROM expenses').all<{ purpose: string }>()
    expect(expenses.results).toHaveLength(1)
    expect(expenses.results[0].purpose).toBe('サブスク')
  })

  it('カテゴリー「固定費」が未存在なら自動シードして計上する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    await createFixedCost({ householdId, userId, name: '家賃', amount: 80000, paymentDay: 27 })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const category = await env.DB.prepare("SELECT id FROM kakeibo_categories WHERE household_id = ? AND name = '固定費'")
      .bind(householdId)
      .first<{ id: number }>()
    expect(category).not.toBeNull()

    const expense = await env.DB.prepare('SELECT category_id FROM expenses').first<{ category_id: number }>()
    expect(expense?.category_id).toBe(category?.id)
  })

  it('同名のカスタムカテゴリーが存在してもデフォルトカテゴリーを別途シードして使用する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    // ユーザーが独自に「固定費」という名前のカスタムカテゴリー(is_default=0)を作成済みのケース。
    const customCategory = await env.DB.prepare(
      "INSERT INTO kakeibo_categories (household_id, name, is_default) VALUES (?, '固定費', 0) RETURNING id",
    )
      .bind(householdId)
      .first<{ id: number }>()
    if (!customCategory) throw new Error('test setup error')
    await createFixedCost({ householdId, userId, name: '家賃', amount: 80000, paymentDay: 27 })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const defaultCategory = await env.DB.prepare(
      "SELECT id FROM kakeibo_categories WHERE household_id = ? AND name = '固定費' AND is_default = 1",
    )
      .bind(householdId)
      .first<{ id: number }>()
    expect(defaultCategory).not.toBeNull()
    expect(defaultCategory?.id).not.toBe(customCategory.id)

    const expense = await env.DB.prepare('SELECT category_id FROM expenses').first<{ category_id: number }>()
    expect(expense?.category_id).toBe(defaultCategory?.id)
  })

  it('同月に既に計上済みの場合は二重計上しない', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    await createFixedCost({ householdId, userId, name: '家賃', amount: 80000, paymentDay: 27 })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))
    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const expenses = await env.DB.prepare('SELECT id FROM expenses').all()
    expect(expenses.results).toHaveLength(1)
  })

  it('口座指定の固定費は計上時に口座残高を減算する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    const account = await env.DB.prepare(
      'INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, ?, ?, ?) RETURNING id',
    )
      .bind(householdId, userId, '口座', 'bank', 100000)
      .first<{ id: number }>()
    if (!account) throw new Error('test setup error')
    await createFixedCost({ householdId, userId, name: '家賃', amount: 80000, paymentDay: 27, accountId: account.id })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const updatedAccount = await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account.id).first<{ balance: number }>()
    expect(updatedAccount?.balance).toBe(20000)
  })

  it('チャージ式カード指定の固定費は計上時にカード残高を減算する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    const account = await env.DB.prepare(
      'INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, ?, ?, ?) RETURNING id',
    )
      .bind(householdId, userId, '口座', 'bank', 100000)
      .first<{ id: number }>()
    if (!account) throw new Error('test setup error')
    const card = await env.DB.prepare(
      "INSERT INTO cards (account_id, name, card_type, balance) VALUES (?, ?, 'charge', ?) RETURNING id",
    )
      .bind(account.id, 'チャージカード', 5000)
      .first<{ id: number }>()
    if (!card) throw new Error('test setup error')
    await createFixedCost({ householdId, userId, name: '定期購入', amount: 1000, paymentDay: 27, cardId: card.id })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const updatedCard = await env.DB.prepare('SELECT balance FROM cards WHERE id = ?').bind(card.id).first<{ balance: number }>()
    expect(updatedCard?.balance).toBe(4000)
    const updatedAccount = await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account.id).first<{ balance: number }>()
    expect(updatedAccount?.balance).toBe(100000)
  })

  it('クレジット式カード指定の固定費は計上時に親口座の残高を減算する', async () => {
    const { userId, householdId } = await createUserWithHousehold('taro@example.com')
    const account = await env.DB.prepare(
      'INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, ?, ?, ?) RETURNING id',
    )
      .bind(householdId, userId, '口座', 'bank', 100000)
      .first<{ id: number }>()
    if (!account) throw new Error('test setup error')
    const card = await env.DB.prepare(
      "INSERT INTO cards (account_id, name, card_type, balance) VALUES (?, ?, 'credit', 0) RETURNING id",
    )
      .bind(account.id, 'クレジットカード')
      .first<{ id: number }>()
    if (!card) throw new Error('test setup error')
    await createFixedCost({ householdId, userId, name: '定期購入', amount: 2000, paymentDay: 27, cardId: card.id })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const updatedAccount = await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account.id).first<{ balance: number }>()
    expect(updatedAccount?.balance).toBe(98000)
    const expense = await env.DB.prepare('SELECT account_id, card_id FROM expenses').first<{ account_id: number | null; card_id: number | null }>()
    expect(expense?.account_id).toBe(account.id)
    expect(expense?.card_id).toBeNull()
  })

  it('複数世帯の固定費をそれぞれ独立して計上する', async () => {
    const householdA = await createUserWithHousehold('taro@example.com')
    const householdB = await createUserWithHousehold('hanako@example.com')
    await createFixedCost({ householdId: householdA.householdId, userId: householdA.userId, name: '世帯Aの固定費', amount: 1000, paymentDay: 27 })
    await createFixedCost({ householdId: householdB.householdId, userId: householdB.userId, name: '世帯Bの固定費', amount: 2000, paymentDay: 27 })

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const expenses = await env.DB.prepare('SELECT purpose FROM expenses ORDER BY purpose').all<{ purpose: string }>()
    expect(expenses.results.map((e) => e.purpose)).toEqual(['世帯Aの固定費', '世帯Bの固定費'])
  })

  it('割り勘設定つきの固定費は計上時に expense_splits(unpaid) も生成する', async () => {
    const owner = await createUserWithHousehold('taro@example.com')
    const member = await env.DB.prepare('INSERT INTO users (email, password_hash, display_name) VALUES (?, ?, ?) RETURNING id')
      .bind('hanako@example.com', 'x', 'テスト花子')
      .first<{ id: number }>()
    await env.DB.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)').bind(owner.householdId, member!.id).run()

    const fixedCostId = await createFixedCost({ householdId: owner.householdId, userId: owner.userId, name: '家賃', amount: 100000, paymentDay: 27 })
    await env.DB.prepare(
      `INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_user_id, split_input_type, split_ratio, amount_due)
       VALUES (?, ?, 'ratio', 40, 40000)`,
    )
      .bind(fixedCostId, member!.id)
      .run()

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    const expense = await env.DB.prepare('SELECT id, amount FROM expenses').first<{ id: number; amount: number }>()
    expect(expense?.amount).toBe(100000)
    const split = await env.DB.prepare('SELECT expense_id, debtor_user_id, amount_due, status FROM expense_splits').first<{
      expense_id: number
      debtor_user_id: number
      amount_due: number
      status: string
    }>()
    expect(split).toMatchObject({ expense_id: expense!.id, debtor_user_id: member!.id, amount_due: 40000, status: 'unpaid' })

    // 二重実行しても割り勘内訳が二重生成されない(expenses の二重計上防止に乗る)。
    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))
    const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM expense_splits').first<{ c: number }>()
    expect(count?.c).toBe(1)
  })

  it('割り勘の相手が世帯を退出していたら、その相手の expense_splits は作らない', async () => {
    const owner = await createUserWithHousehold('taro@example.com')
    const member = await env.DB.prepare('INSERT INTO users (email, password_hash, display_name) VALUES (?, ?, ?) RETURNING id')
      .bind('hanako@example.com', 'x', 'テスト花子')
      .first<{ id: number }>()
    // household_members には追加しない = すでに退出済みの状態。

    const fixedCostId = await createFixedCost({ householdId: owner.householdId, userId: owner.userId, name: '家賃', amount: 100000, paymentDay: 27 })
    await env.DB.prepare(
      `INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_user_id, split_input_type, split_ratio, amount_due)
       VALUES (?, ?, 'ratio', 40, 40000)`,
    )
      .bind(fixedCostId, member!.id)
      .run()

    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 7, 27)))

    // 支出は計上されるが、退出済みの相手への内訳は作られない。
    expect((await env.DB.prepare('SELECT COUNT(*) AS c FROM expenses').first<{ c: number }>())?.c).toBe(1)
    expect((await env.DB.prepare('SELECT COUNT(*) AS c FROM expense_splits').first<{ c: number }>())?.c).toBe(0)
  })
})

it('posts external splits as unpaid once per month #253', async () => {
  const { userId, householdId } = await createUserWithHousehold('testuser_post_external@example.com')
  const id = await createFixedCost({ userId, householdId, name: '[E2E_TEST]', amount: 1001, paymentDay: 1 })
  const person = await env.DB.prepare('INSERT INTO external_persons (household_id, name) VALUES (?, ?) RETURNING id').bind(householdId, 'testuser_friend').first<{ id: number }>()
  await env.DB.prepare("INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_input_type, split_ratio, amount_due) VALUES (?, ?, 'ratio', 50, 1)").bind(id, person!.id).run()
  await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 9, 1)))
  await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 9, 1)))
  const rows = await env.DB.prepare('SELECT debtor_user_id, debtor_external_id, amount_due, status FROM expense_splits').all()
  expect(rows.results).toEqual([{ debtor_user_id: null, debtor_external_id: person!.id, amount_due: 500, status: 'unpaid' }])
})

describe('external posting invariants #253', () => {
  it.each(['ratio', 'amount'])('posts mixed %s splits, keeps external after member leaves, and exposes settlement labels', async mode => {
    const { userId, householdId } = await createUserWithHousehold('testuser_mix253@example.com')
    const member = await env.DB.prepare("INSERT INTO users (email, password_hash, display_name) VALUES ('testuser_debtor253@example.com', 'dummy', 'testuser_debtor') RETURNING id").first<{ id: number }>()
    await env.DB.prepare('INSERT INTO household_members (household_id, user_id) VALUES (?, ?)').bind(householdId, member!.id).run()
    await env.DB.prepare("INSERT INTO external_persons (id, household_id, name) VALUES (?, ?, 'testuser_external')").bind(member!.id, householdId).run()
    const id = await createFixedCost({ userId, householdId, name: '[E2E_TEST]', amount: 2000, paymentDay: 1 })
    await env.DB.batch([
      env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_user_id, split_input_type, split_ratio, amount_due) VALUES (?, ?, ?, 25, 100)').bind(id, member!.id, mode),
      env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_input_type, split_ratio, amount_due) VALUES (?, ?, ?, 25, 100)').bind(id, member!.id, mode),
    ])
    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 9, 1)))
    const amount = mode === 'ratio' ? 500 : 100
    expect((await env.DB.prepare('SELECT debtor_user_id, debtor_external_id, amount_due, status FROM expense_splits ORDER BY id').all()).results).toEqual([
      { debtor_user_id: member!.id, debtor_external_id: null, amount_due: amount, status: 'unpaid' },
      { debtor_user_id: null, debtor_external_id: member!.id, amount_due: amount, status: 'unpaid' },
    ])
    const token = await signAccessToken(userId, env.JWT_SECRET, 900)
    const res = await app.request('/api/expense-splits', { headers: { Authorization: `Bearer ${token}` } }, env)
    expect(res.status).toBe(200)
    expect(JSON.stringify(await res.json())).toContain('testuser_external')
    await env.DB.prepare('DELETE FROM household_members WHERE user_id = ?').bind(member!.id).run()
    await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 10, 1)))
    const second = await env.DB.prepare("SELECT s.debtor_external_id, s.debtor_user_id FROM expense_splits s JOIN expenses e ON e.id = s.expense_id WHERE e.fixed_cost_year_month = '2026-11'").all()
    expect(second.results).toEqual([{ debtor_external_id: member!.id, debtor_user_id: null }])
  })
  it('rolls back expense, splits and account balance when split insertion fails', async () => {
    const { userId, householdId } = await createUserWithHousehold('testuser_atomic253@example.com')
    const account = await env.DB.prepare("INSERT INTO accounts (household_id, owner_user_id, name, type, balance) VALUES (?, ?, '[E2E_TEST]', 'bank', 10000) RETURNING id").bind(householdId, userId).first<{ id: number }>()
    const id = await createFixedCost({ userId, householdId, name: '[E2E_TEST]', amount: 1000, paymentDay: 1, accountId: account!.id })
    const person = await env.DB.prepare("INSERT INTO external_persons (household_id, name) VALUES (?, 'testuser_external') RETURNING id").bind(householdId).first<{ id: number }>()
    await env.DB.prepare('INSERT INTO fixed_cost_splits (fixed_cost_id, debtor_external_id, split_ratio, amount_due) VALUES (?, ?, 50, 500)').bind(id, person!.id).run()
    const other = await createUserWithHousehold('testuser_atomic_other@example.com')
    const independent = await createFixedCost({ ...other, name: '[E2E_TEST] independent', amount: 500, paymentDay: 1 })
    await env.DB.prepare("CREATE TRIGGER test253_fail_split BEFORE INSERT ON expense_splits BEGIN SELECT RAISE(ABORT, 'test253 insertion failure'); END").run()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await postDueFixedCosts(env.DB, new Date(Date.UTC(2026, 9, 1)))
      expect(error).toHaveBeenCalled()
      expect((await env.DB.prepare('SELECT fixed_cost_id FROM expenses').all()).results).toEqual([{ fixed_cost_id: independent }])
      expect((await env.DB.prepare('SELECT * FROM expense_splits').all()).results).toEqual([])
      expect(await env.DB.prepare('SELECT balance FROM accounts WHERE id = ?').bind(account!.id).first()).toEqual({ balance: 10000 })
    } finally {
      error.mockRestore()
      await env.DB.prepare('DROP TRIGGER test253_fail_split').run()
    }
  })
})
