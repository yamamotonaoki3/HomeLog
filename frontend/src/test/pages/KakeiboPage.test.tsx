import { StrictMode } from 'react'
import { render, screen, waitFor, within, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { server } from '../mocks/server'
import { KakeiboPage } from '../../pages/KakeiboPage'
import { apiClient } from '../../api/client'
import { AuthContext, type AuthContextValue } from '../../context/authContextValue'
import type { Event } from '../../api/eventTypes'
import type { Account, Expense, FixedCost, Income } from '../../api/kakeiboTypes'

const testAuth: AuthContextValue = { isAuthenticated: true, user: { id: 909, displayName: 'testuser_page' }, userStatus: 'ready', login: vi.fn(), cancelDeletion: vi.fn(), logout: vi.fn(), startDemo: vi.fn(), switchDemo: vi.fn(), updateDisplayName: vi.fn() }
afterEach(() => localStorage.clear())

const defaultCategories = [
  { id: 1, name: '食費', isDefault: true },
  { id: 2, name: '日用品', isDefault: true },
]

const defaultIncomeCategories = [
  { id: 11, name: '給与', isDefault: true },
  { id: 12, name: 'ボーナス', isDefault: true },
]

interface MockState {
  expenses: Expense[]
  incomes: Income[]
  accounts: Account[]
  fixedCosts: FixedCost[]
  events: Event[]
  members?: { userId: number; displayName: string }[]
  splits?: import('../../api/warikanTypes').ExpenseSplit[]
  dashboardSummary?: { shoppingListCount: number; lowStockCount: number; householdExpenseTotal: number }
  // イベントIDごとの集計。エントリがないイベントは一括集計の対象外。
  eventSummaries?: Record<number, { year: number; month: number }>
}

/** 家計簿API一式を状態ベースでモックし、リクエスト記録と状態を返す */
function setupApi(initial: Partial<MockState> = {}) {
  const state: MockState = {
    expenses: initial.expenses ?? [],
    incomes: initial.incomes ?? [],
    accounts: initial.accounts ?? [{ id: 5, name: 'testuser_bank', type: 'bank', balance: 10000, cards: [] }],
    fixedCosts: initial.fixedCosts ?? [],
    events: initial.events ?? [],
  }
  const calls: { method: string; url: string; body?: unknown }[] = []

  server.use(
    http.get('/api/kakeibo-categories', () => HttpResponse.json(defaultCategories)),
    http.get('/api/expenses', ({ request }) => {
      calls.push({ method: 'GET', url: new URL(request.url).pathname + new URL(request.url).search })
      const categoryId = new URL(request.url).searchParams.get('categoryId')
      const filtered = categoryId
        ? state.expenses.filter((e) => e.categoryId === Number(categoryId))
        : state.expenses
      return HttpResponse.json(filtered)
    }),
    http.post('/api/expenses', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      calls.push({ method: 'POST', url: '/api/expenses', body })
      const expense: Expense = {
        id: 100,
        expenseDate: body.expenseDate as string,
        amount: body.amount as number,
        purpose: body.purpose as string,
        categoryId: body.categoryId as number,
        memo: (body.memo as string | null) ?? null,
        includeInHouseholdTotal: Boolean(body.includeInHouseholdTotal),
        accountId: (body.accountId as number | null) ?? (body.cardId ? 5 : null),
        cardId: (body.cardId as number | null) ?? null,
        eventId: (body.eventId as number | null) ?? null,
      }
      state.expenses.push(expense)
      return HttpResponse.json(expense, { status: 201 })
    }),
    http.get('/api/income-categories', () => HttpResponse.json(defaultIncomeCategories)),
    http.get('/api/incomes', ({ request }) => {
      calls.push({ method: 'GET', url: new URL(request.url).pathname + new URL(request.url).search })
      const categoryId = new URL(request.url).searchParams.get('categoryId')
      const filtered = categoryId
        ? state.incomes.filter((i) => i.categoryId === Number(categoryId))
        : state.incomes
      return HttpResponse.json(filtered)
    }),
    http.post('/api/incomes', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      calls.push({ method: 'POST', url: '/api/incomes', body })
      const account = state.accounts.find((a) => a.id === body.accountId)
      if (!account) return HttpResponse.json({ message: '口座を選択してください' }, { status: 400 })
      account.balance += body.amount as number
      const income: Income = {
        accountId: account.id,
        accountName: account.name,
        id: 200,
        incomeDate: body.incomeDate as string,
        amount: body.amount as number,
        content: body.content as string,
        categoryId: body.categoryId as number,
        memo: (body.memo as string | null) ?? null,
      }
      state.incomes.push(income)
      return HttpResponse.json(income, { status: 201 })
    }),
    http.get('/api/accounts', () => { calls.push({ method: 'GET', url: '/api/accounts' }); return HttpResponse.json(state.accounts) }),
    http.get('/api/fixed-costs', () => HttpResponse.json(state.fixedCosts)),
    http.get('/api/events', () => {
      calls.push({ method: 'GET', url: '/api/events' })
      return HttpResponse.json(state.events)
    }),
    http.get('/api/events/summaries', ({ request }) => {
      const { pathname, search, searchParams } = new URL(request.url)
      const period = searchParams.get('period') === 'month' ? 'month' : 'year'
      calls.push({ method: 'GET', url: pathname + search })
      return HttpResponse.json(Object.entries(initial.eventSummaries ?? {}).map(([id, amounts]) => ({
        eventId: Number(id), total: amounts[period],
      })))
    }),
    http.get('/api/households/me', () => HttpResponse.json({ members: initial.members ?? [] })),
    http.get('/api/expense-splits', () => { calls.push({ method: 'GET', url: '/api/expense-splits' }); return HttpResponse.json(initial.splits ?? []) }),
    http.get('/api/dashboard/summary', () =>
      HttpResponse.json(initial.dashboardSummary ?? { shoppingListCount: 0, lowStockCount: 0, householdExpenseTotal: 0 }),
    ),
    http.get('/api/events/:id/summary', ({ request, params }) => {
      const period = new URL(request.url).searchParams.get('period') as 'year' | 'month'
      calls.push({ method: 'GET', url: `/api/events/${params.id}/summary?period=${period}` })
      const entry = initial.eventSummaries?.[Number(params.id)]
      if (entry === undefined) {
        return HttpResponse.json({ code: 'RESOURCE_NOT_FOUND', message: '集計対象外のイベントです' }, { status: 404 })
      }
      return HttpResponse.json({ total: entry[period] })
    }),
  )

  return { state, calls }
}

function renderKakeiboPage() {
  return render(
    <MemoryRouter initialEntries={['/kakeibo']}>
      <AuthContext.Provider value={testAuth}><KakeiboPage /></AuthContext.Provider>
    </MemoryRouter>,
  )
}

const lunchExpense: Expense = {
  id: 1,
  expenseDate: '2026-01-01',
  amount: 1200,
  purpose: 'ランチ',
  categoryId: 1,
  memo: null,
  includeInHouseholdTotal: false,
  accountId: null,
  cardId: null,
  eventId: null,
}
const suppliesExpense: Expense = {
  id: 2,
  expenseDate: '2026-01-02',
  amount: 800,
  purpose: '洗剤',
  categoryId: 2,
  memo: null,
  includeInHouseholdTotal: true,
  accountId: null,
  cardId: null,
  eventId: null,
}

const salaryIncome: Income = {
  accountName: null,
  accountId: null,
  id: 1,
  incomeDate: '2026-01-25',
  amount: 300000,
  content: '1月分給与',
  categoryId: 11,
  memo: null,
}
const bonusIncome: Income = {
  accountName: null,
  accountId: null,
  id: 2,
  incomeDate: '2026-06-10',
  amount: 500000,
  content: '夏季賞与',
  categoryId: 12,
  memo: null,
}

async function openModal() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '収支を登録' }))
  return user
}

async function openOtherSettings(user: ReturnType<typeof userEvent.setup>, modal = screen.getByTestId('transaction-modal')) {
  const toggle = within(modal).getByRole('button', { name: 'その他の設定' })
  if (toggle.getAttribute('aria-expanded') === 'false') await user.click(toggle)
}


describe('支出・収入の編集・削除 #277', () => {
  it.each(['ratio', 'amount'] as const)('未請求の世帯内・世帯外内訳を%sで初期表示し、既存IDをPUTする', async (splitInputType) => {
    const memberSplit: import('../../api/warikanTypes').ExpenseSplit = { id: 10, expenseId: 1, expensePurpose: lunchExpense.purpose, expenseAmount: 1200, expenseDate: lunchExpense.expenseDate, role: 'payer', isExternal: false, payerLabel: 'testuser_payer', debtorLabel: 'testuser_member', debtorUserId: 20, debtorExternalId: null, splitInputType, splitRatio: 25, amountDue: 300, status: 'unpaid', debtorAccountId: null, requestedAt: null, settledAt: null, commentCount: 0 }
    const externalSplit = { ...memberSplit, id: 11, isExternal: true, debtorUserId: null, debtorExternalId: 30, debtorLabel: 'testuser_external' }
    const { state, calls } = setupApi({ expenses: [lunchExpense], members: [{ userId: 20, displayName: 'testuser_member' }], splits: [memberSplit, externalSplit, { ...memberSplit, id: 12, expenseId: 99 }, { ...memberSplit, id: 13, role: 'debtor' }] })
    server.use(http.put('/api/expenses/1', async ({ request }) => {
      const body = await request.json() as Record<string, unknown>
      calls.push({ method: 'PUT', url: '/api/expenses/1', body })
      state.expenses = [{ ...lunchExpense, ...body } as Expense]
      return HttpResponse.json(state.expenses[0])
    }))
    renderKakeiboPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '支出：ランチの詳細' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '編集' }))
    expect(screen.getByLabelText('割り勘する')).toBeChecked()
    expect(await screen.findByRole('option', { name: 'testuser_member' })).toBeInTheDocument()
    expect(screen.getByLabelText('世帯メンバー')).toHaveValue('20')
    expect(screen.getByLabelText('世帯外の人の名前')).toHaveValue('testuser_external')
    const values = screen.getAllByLabelText(splitInputType === 'ratio' ? '負担割合（％）' : '負担額（円）')
    expect(values).toHaveLength(2)
    for (const value of values) expect(value).toHaveValue(splitInputType === 'ratio' ? 25 : 300)
    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '2000')
    await user.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('dialog', { name: '支出詳細' })
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([{ method: 'PUT', url: '/api/expenses/1', body: {
      expenseDate: lunchExpense.expenseDate, amount: 2000, purpose: lunchExpense.purpose, categoryId: 1, memo: null, includeInHouseholdTotal: false, accountId: null, cardId: null, eventId: null,
      splitInputType, splits: splitInputType === 'ratio' ? [{ debtorUserId: 20, ratio: 25 }, { debtorExternalId: 30, ratio: 25 }] : [{ debtorUserId: 20, amountDue: 300 }, { debtorExternalId: 30, amountDue: 300 }],
    } }])
  })
  it('編集をキャンセルすると変更前の詳細に戻る', async () => {
    const { calls } = setupApi({ expenses: [lunchExpense] })
    renderKakeiboPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '支出：ランチの詳細' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '編集' }))
    await user.clear(screen.getByLabelText('使用用途（任意）'))
    await user.type(screen.getByLabelText('使用用途（任意）'), '[E2E_TEST]未保存')
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.getByRole('dialog', { name: '支出詳細' })).toHaveTextContent('ランチ')
    expect(calls.some((call) => call.method === 'PUT')).toBe(false)
  })
  it.each(['expense', 'income'] as const)('%sをPUTし、一覧・口座・割り勘を再取得して更新後の詳細に戻る', async (kind) => {
    const { state, calls } = setupApi({ expenses: [lunchExpense], incomes: [{ ...salaryIncome, accountId: 5, accountName: 'testuser_bank' }] })
    const path = kind === 'expense' ? '/api/expenses/1' : '/api/incomes/1'
    const label = kind === 'expense' ? '支出' : '収入'
    const originalName = kind === 'expense' ? 'ランチ' : '1月分給与'
    const updatedName = '[E2E_TEST]変更後'
    server.use(http.put(path, async ({ request }) => {
      const body = await request.json() as Record<string, unknown>
      calls.push({ method: 'PUT', url: path, body })
      if (kind === 'expense') state.expenses = [{ ...lunchExpense, ...body } as Expense]
      else state.incomes = [{ ...state.incomes[0], ...body } as Income]
      return HttpResponse.json(kind === 'expense' ? state.expenses[0] : state.incomes[0])
    }))
    renderKakeiboPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: `${label}：${originalName}の詳細` }))
    await waitFor(() => expect(screen.getByRole('button', { name: '編集' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '編集' }))
    const field = screen.getByLabelText(kind === 'expense' ? '使用用途（任意）' : '収入内容')
    await user.clear(field)
    await user.click(field)
    // type() は [E2E_TEST] をキー記法として解釈するため、文字列をそのまま貼り付ける。
    await user.paste(updatedName)
    expect(field).toHaveValue(updatedName)
    const before = calls.length
    await user.click(screen.getByRole('button', { name: '保存' }))
    const detail = await screen.findByRole('dialog', { name: `${label}詳細` })
    expect(detail).toHaveTextContent(updatedName)
    expect(screen.getByRole('button', { name: `${label}：${updatedName}の詳細` })).toBeInTheDocument()
    const requests = calls.slice(before)
    expect(requests).toContainEqual({ method: 'PUT', url: path, body: kind === 'expense'
      ? { expenseDate: lunchExpense.expenseDate, amount: lunchExpense.amount, purpose: updatedName, categoryId: 1, memo: null, includeInHouseholdTotal: false, accountId: null, cardId: null, eventId: null }
      : { incomeDate: salaryIncome.incomeDate, amount: salaryIncome.amount, content: updatedName, categoryId: 11, memo: null, accountId: 5 } })
    for (const url of [kind === 'expense' ? '/api/expenses' : '/api/incomes', '/api/accounts', '/api/expense-splits']) expect(requests).toContainEqual({ method: 'GET', url })
  })

  it.each(['expense', 'income'] as const)('%sの削除は確認・キャンセルを経てDELETEし、詳細を閉じる', async (kind) => {
    const { state, calls } = setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
    const label = kind === 'expense' ? '支出' : '収入'
    const name = kind === 'expense' ? 'ランチ' : '1月分給与'
    const path = kind === 'expense' ? '/api/expenses/1' : '/api/incomes/1'
    server.use(http.delete(path, () => {
      calls.push({ method: 'DELETE', url: path })
      if (kind === 'expense') state.expenses = []
      else state.incomes = []
      return new HttpResponse(null, { status: 204 })
    }))
    renderKakeiboPage()
    const user = userEvent.setup()
    const row = await screen.findByRole('button', { name: `${label}：${name}の詳細` })
    await user.click(row)
    await waitFor(() => expect(screen.getByRole('button', { name: /の(?:支出|収入)を削除$/ })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: /の(?:支出|収入)を削除$/ }))
    expect(screen.getByRole('dialog')).toHaveTextContent('この操作は取り消せません')
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
    await user.click(screen.getByRole('button', { name: /の(?:支出|収入)を削除$/ }))
    const before = calls.length
    await user.click(screen.getByRole('button', { name: '削除する' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: `${label}：${name}の詳細` })).not.toBeInTheDocument()
    expect(screen.getByText(`${label}を削除しました`)).toBeInTheDocument()
    for (const url of [kind === 'expense' ? '/api/expenses' : '/api/incomes', '/api/accounts', '/api/expense-splits']) expect(calls.slice(before)).toContainEqual({ method: 'GET', url })
  })

  describe.each(['expense', 'income'] as const)('%sの削除後のフォーカス #639', (kind) => {
    const list = kind === 'expense' ? '/expenses' : '/incomes'
    const name = kind === 'expense' ? '支出：ランチの詳細' : '収入：1月分給与の詳細'

    async function openDeleteConfirmation() {
      renderKakeiboPage()
      const user = userEvent.setup()
      const row = await screen.findByRole('button', { name })
      await user.click(row)
      await user.click(await screen.findByRole('button', { name: /の(?:支出|収入)を削除$/ }))
      const refocus = vi.fn()
      row.addEventListener('focus', refocus)
      server.use(http.delete(`/api${list}/1`, () => new HttpResponse(null, { status: 204 })))
      return { user, row, refocus }
    }

    it('登録が無効で一覧の再取得にも失敗したら、種別絞り込みへ直接戻す', async () => {
      setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
      server.use(
        http.get('/api/kakeibo-categories', () => new HttpResponse(null, { status: 500 })),
        http.get('/api/income-categories', () => new HttpResponse(null, { status: 500 })),
      )
      const { user, refocus } = await openDeleteConfirmation()
      server.use(http.get(`/api${list}`, () => new HttpResponse(null, { status: 500 })))
      await user.click(screen.getByRole('button', { name: '削除する' }))
      expect(await screen.findByText(/削除は完了しましたが/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '収支を登録' })).toBeDisabled()
      expect(screen.getByRole('combobox', { name: '種別絞り込み' })).toHaveFocus()
      expect(refocus).not.toHaveBeenCalled()
    })

    it.each(['一覧が先', '一覧が最後', '一覧の再取得に失敗'])('「収支を登録」へ直接戻す（%s）', async (order) => {
      setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
      const { user, row, refocus } = await openDeleteConfirmation()
      server.use(http.get(`/api${list}`, () => order === '一覧の再取得に失敗'
        ? new HttpResponse(null, { status: 500 })
        : HttpResponse.json([])))

      // 再取得の応答を保留し、行が消える前と後の両方で削除処理を完了させる。
      let release!: () => void
      const pending = new Promise<void>((resolve) => { release = resolve })
      const others = new Set(['/expenses', '/incomes', '/accounts', '/expense-splits', '/dashboard/summary'])
      others.delete(list)
      const interceptor = apiClient.interceptors.response.use(async (response) => {
        const { method, url } = response.config
        if (method === 'get' && url) {
          if (order === '一覧が先' && others.has(url)) await pending
          if (order === '一覧が最後' && url === list) await pending
          others.delete(url)
        }
        return response
      })
      try {
        await user.click(screen.getByRole('button', { name: '削除する' }))
        if (order === '一覧が先') {
          await waitFor(() => expect(row).not.toBeInTheDocument())
        } else if (order === '一覧が最後') {
          await waitFor(() => expect(others.size).toBe(0))
          expect(row).toBeInTheDocument()
        }
        await act(async () => { release() })
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        if (order === '一覧の再取得に失敗') {
          expect(screen.getByText(/削除は完了しましたが/)).toBeInTheDocument()
        } else {
          expect(row).not.toBeInTheDocument()
        }
        expect(refocus).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: '収支を登録' })).toHaveFocus()
        await user.tab()
        expect(screen.getByRole('combobox', { name: '種別絞り込み' })).toHaveFocus()
      } finally {
        release()
        apiClient.interceptors.response.eject(interceptor)
      }
    })
  })

  it.each([400, 409])('DELETEの%sメッセージを表示し、詳細と明細を保持する', async (status) => {
    setupApi({ expenses: [lunchExpense] })
    const message = status === 409 ? '精算で自動作成された明細は削除できません' : '入力内容を確認してください'
    server.use(http.delete('/api/expenses/1', () => HttpResponse.json({ message }, { status })))
    renderKakeiboPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '支出：ランチの詳細' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /の(?:支出|収入)を削除$/ })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: /の(?:支出|収入)を削除$/ }))
    await user.click(screen.getByRole('button', { name: '削除する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.getByRole('dialog', { name: '支出詳細' })).toHaveTextContent('ランチ')
  })
})

describe('収入保存後の更新 #245', () => {
  it('口座の初期取得が遅い間は登録を防止し、取得完了後に選択できる', async () => {
    setupApi()
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    server.use(http.get('/api/accounts', async () => { await pending; return HttpResponse.json([{ id: 5, name: 'testuser_delayed', type: 'bank', balance: 0, cards: [] }]) }))
    renderKakeiboPage()
    await screen.findByText('収支の記録はありません')
    const user = await openModal()
    await user.click(screen.getByRole('tab', { name: '収入' }))
    expect(screen.getByText('口座を読み込み中...')).toBeInTheDocument()
    expect(within(screen.getByTestId('transaction-modal')).getByRole('button', { name: '登録' })).toBeDisabled()
    release()
    await screen.findByRole('option', { name: 'testuser_delayed' })
    expect(screen.getByLabelText('入金先口座（必須）')).toBeEnabled()
  })
  it('カテゴリーで絞り込み中の登録は表示一覧と全件集計の両方を再取得する', async () => {
    const now = new Date()
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`
    const { calls } = setupApi({ incomes: [{ ...bonusIncome, incomeDate: date, amount: 500 }] })
    renderKakeiboPage()
    await screen.findByText('夏季賞与')
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '収入')
    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '給与')
    await waitFor(() => expect(screen.queryByText('夏季賞与')).not.toBeInTheDocument())
    await openModal()
    await user.selectOptions(screen.getByLabelText('入金先口座（必須）'), '5')
    await user.type(screen.getByLabelText('金額'), '2500')
    await user.click(screen.getByLabelText('収入内容'))
    await user.paste('[E2E_TEST]絞り込み給与')
    calls.length = 0
    await user.click(within(screen.getByTestId('transaction-modal')).getByRole('button', { name: '登録' }))
    await screen.findByText('[E2E_TEST]絞り込み給与')
    await waitFor(() => expect(screen.getByTestId('monthly-summary')).toHaveTextContent('今月収入：3,000円'))
    expect(screen.queryByText('夏季賞与')).not.toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'GET').map((c) => c.url)).toEqual(expect.arrayContaining(['/api/incomes?categoryId=11', '/api/incomes', '/api/accounts']))
  })
  it.each(['none', 'income', 'account', 'both'])('%sの再取得失敗でも登録は一度で確定する', async (failure) => {
    const { calls, state } = setupApi()
    let saved = false
    let accountGets = 0
    server.use(
      http.get('/api/accounts', () => {
        accountGets++
        if (saved && ['account', 'both'].includes(failure)) return HttpResponse.json({}, { status: 500 })
        return HttpResponse.json(saved ? [{ ...state.accounts[0], name: 'testuser_latest' }] : state.accounts)
      }),
      http.get('/api/incomes', () => saved && ['income', 'both'].includes(failure) ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json(state.incomes)),
    )
    renderKakeiboPage()
    await screen.findByText('収支の記録はありません')
    const user = await openModal()
    await user.click(screen.getByRole('tab', { name: '収入' }))
    await user.selectOptions(screen.getByLabelText('入金先口座（必須）'), '5')
    await user.type(screen.getByLabelText('金額'), '2500')
    await user.click(screen.getByLabelText('収入内容'))
    await user.paste('[E2E_TEST]給与')
    saved = true
    await user.click(within(screen.getByTestId('transaction-modal')).getByRole('button', { name: '登録' }))
    await waitFor(() => expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument())
    await waitFor(() => expect(accountGets).toBe(2))
    expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/incomes')).toHaveLength(1)
    expect(state.accounts[0].balance).toBe(12500)
    if (failure !== 'none') await screen.findByText(/収入は登録済み.*更新に失敗/)
    else {
      expect(screen.getByTestId('monthly-summary')).toHaveTextContent('今月収入：2,500円')
      await openModal()
      await user.click(screen.getByRole('tab', { name: '収入' }))
      expect(screen.getByRole('option', { name: 'testuser_latest' })).toBeInTheDocument()
    }
  })
})

describe('KakeiboPage 未精算サマリー', () => {
  it('未精算の割り勘の件数・金額を支払う/受け取るで表示する', async () => {
    setupApi({
      splits: [
        {
          id: 1, expenseId: 1, expensePurpose: 'A', expenseAmount: 2000, expenseDate: '2026-01-01',
          role: 'debtor', isExternal: false, payerLabel: 'テスト太郎', debtorLabel: 'テスト花子',
          debtorUserId: 20, debtorExternalId: null,
          splitInputType: 'ratio', splitRatio: 50, amountDue: 1000, status: 'requested',
          debtorAccountId: null, requestedAt: null, settledAt: null, commentCount: 0,
        },
        {
          id: 2, expenseId: 2, expensePurpose: 'B', expenseAmount: 600, expenseDate: '2026-01-02',
          role: 'payer', isExternal: false, payerLabel: 'テスト太郎', debtorLabel: 'テスト花子',
          debtorUserId: 20, debtorExternalId: null,
          splitInputType: 'ratio', splitRatio: 50, amountDue: 300, status: 'unpaid',
          debtorAccountId: null, requestedAt: null, settledAt: null, commentCount: 0,
        },
      ],
    })
    renderKakeiboPage()

    const summary = await screen.findByTestId('warikan-summary')
    expect(summary).toHaveTextContent('支払う 1件 1000円')
    expect(summary).toHaveTextContent('受け取る 1件 300円')
  })
})

describe('KakeiboPage', () => {
  it('割り勘の取得待ち・失敗を詳細で内訳なしと誤表示しない', async () => {
    setupApi({ expenses: [lunchExpense] })
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { release = resolve })
    server.use(http.get('/api/expense-splits', async () => {
      await pending
      return HttpResponse.json({ message: 'testuser_取得失敗' }, { status: 500 })
    }))
    const user = userEvent.setup()
    renderKakeiboPage()
    await user.click(await screen.findByRole('button', { name: '支出：ランチの詳細' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('読み込み中...')
    expect(dialog).not.toHaveTextContent('割り勘内訳なし')
    release()
    await waitFor(() => expect(dialog).toHaveTextContent('割り勘の取得に失敗しました'))
    expect(dialog).not.toHaveTextContent('割り勘内訳なし')
  })
  it('日付・金額セルから同じIDの支出と収入を区別し詳細を開き、閉じると内容ボタンへ戻る', async () => {
    setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    const button = await screen.findByRole('button', { name: '支出：ランチの詳細' })
    const row = button
    await user.click(row.querySelectorAll('span')[0])
    const detail = screen.getByRole('dialog', { name: '支出詳細' })
    expect(within(detail).getByText('食費')).toBeInTheDocument()
    expect(within(detail).getByText('対象外')).toBeInTheDocument()
    expect(within(detail).getByRole('button', { name: '編集' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(button).toHaveFocus()
    await user.keyboard(' ')
    expect(screen.getByRole('dialog', { name: '支出詳細' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    const incomeRow = screen.getByRole('button', { name: '収入：1月分給与の詳細' })
    await user.click(incomeRow.querySelectorAll('span')[2])
    const incomeDetail = screen.getByRole('dialog', { name: '収入詳細' })
    expect(within(incomeDetail).getByText('給与')).toBeInTheDocument()
    expect(within(incomeDetail).queryByText('世帯合計対象')).not.toBeInTheDocument()
    expect(within(incomeDetail).queryByText('割り勘内訳')).not.toBeInTheDocument()
    await user.click(within(incomeDetail).getByRole('heading'))
    expect(incomeDetail).toBeInTheDocument()
    await user.click(incomeDetail)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('詳細の起点行が消えた場合は登録ボタンへ戻す', async () => {
    setupApi({ expenses: [lunchExpense] })
    const user = userEvent.setup()
    renderKakeiboPage()
    const row = await screen.findByRole('button', { name: '支出：ランチの詳細' })
    await user.click(row)
    row.remove()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: '収支を登録' })).toHaveFocus()
  })

  it('すべての種別で日付・内容・金額を維持し空用途も詳細を開ける', async () => {
    setupApi({ expenses: [{ ...lunchExpense, purpose: '' }], incomes: [salaryIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    const button = await screen.findByRole('button', { name: '支出：内容なしの詳細' })
    await user.click(button)
    expect(screen.getByRole('dialog')).toHaveTextContent('内容なし')
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    for (const mode of ['expense', 'income', 'all']) {
      await user.selectOptions(screen.getByLabelText('種別絞り込み'), mode)
      expect([...document.querySelectorAll('.transaction-grid.list-row-heading > span')].map((cell) => cell.textContent)).toEqual(['日付', '内容', '金額'])
    }
  })
  it('支出・収入が一つの一覧に混在し日時降順で表示される', async () => {
    setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    const table = screen.getByTestId('transaction-panel')
    const rows = within(table).getAllByRole('button', { name: /の詳細$/ })
    expect(rows[0]).toHaveTextContent('1月分給与')
    expect(rows[0]).toHaveTextContent('+300,000円')
    expect(rows[1]).toHaveTextContent('ランチ')
    expect(rows[1]).toHaveTextContent('-1,200円')
    expect([...table.querySelectorAll('.list-row-heading > span')].map((cell) => cell.textContent)).toEqual(['日付', '内容', '金額'])
  })

  it('収支の記録が0件のときプレースホルダーを表示する', async () => {
    setupApi()
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    expect(document.querySelectorAll('.list-row-button')).toHaveLength(0)
  })

  it('種別を支出に切り替えるとカテゴリー絞り込みが表示され支出のみ表示される', async () => {
    setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    expect(screen.queryByLabelText('カテゴリー絞り込み')).not.toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')

    expect(screen.getByLabelText('カテゴリー絞り込み')).toBeInTheDocument()
    expect(screen.getByText('ランチ')).toBeInTheDocument()
    expect(screen.queryByText('1月分給与')).not.toBeInTheDocument()
    expect(within(screen.getByLabelText('カテゴリー絞り込み')).getByText('食費')).toBeInTheDocument()
  })

  it('種別を収入に切り替えるとカテゴリー絞り込みが表示され収入のみ表示される', async () => {
    setupApi({ expenses: [lunchExpense], incomes: [salaryIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '収入')

    expect(screen.getByLabelText('カテゴリー絞り込み')).toBeInTheDocument()
    expect(screen.getByText('1月分給与')).toBeInTheDocument()
    expect(screen.queryByText('ランチ')).not.toBeInTheDocument()
    expect(within(screen.getByLabelText('カテゴリー絞り込み')).getByText('給与')).toBeInTheDocument()
  })

  it('種別をすべてに戻すとカテゴリー絞り込みが非表示になる', async () => {
    setupApi({ expenses: [lunchExpense] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')
    expect(screen.getByLabelText('カテゴリー絞り込み')).toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), 'すべて')

    expect(screen.queryByLabelText('カテゴリー絞り込み')).not.toBeInTheDocument()
  })

  it('カテゴリー絞り込み後に種別をすべてに戻すと絞り込み前の全件が復元される', async () => {
    setupApi({ expenses: [lunchExpense, suppliesExpense], incomes: [salaryIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')
    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '食費')
    await waitFor(() => expect(screen.queryByText('洗剤')).not.toBeInTheDocument())

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), 'すべて')

    await waitFor(() => expect(screen.getByText('洗剤')).toBeInTheDocument())
    expect(screen.getByText('ランチ')).toBeInTheDocument()
    expect(screen.getByText('1月分給与')).toBeInTheDocument()
  })

  it('支出のカテゴリー絞り込みでcategoryIdパラメータ付きで再取得する', async () => {
    const { calls } = setupApi({ expenses: [lunchExpense, suppliesExpense] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')

    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '食費')

    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/expenses?categoryId=1')).toBe(true),
    )
    await waitFor(() => expect(screen.queryByText('洗剤')).not.toBeInTheDocument())
  })

  it('収入のカテゴリー絞り込みでcategoryIdパラメータ付きで再取得する', async () => {
    const { calls } = setupApi({ incomes: [salaryIncome, bonusIncome] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('1月分給与')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '収入')

    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '給与')

    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/incomes?categoryId=11')).toBe(true),
    )
    await waitFor(() => expect(screen.queryByText('夏季賞与')).not.toBeInTheDocument())
  })

  it('登録ボタンを押すとモーダルが開き、すべて表示中は支出タブがデフォルトで選択される', async () => {
    setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())

    const user = await openModal()

    const modal = screen.getByTestId('transaction-modal')
    expect(within(modal).getByRole('tab', { name: '支出' })).toHaveAttribute('aria-selected', 'true')
    expect(within(modal).getByLabelText('使用用途（任意）')).toBeInTheDocument()
    await openOtherSettings(user, modal)
    expect(within(modal).getByRole('checkbox', { name: '世帯合計に含める' })).toBeVisible()
  })

  it('種別が収入のときに登録ボタンを押すと収入タブがデフォルトで選択される', async () => {
    setupApi()
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '収入')

    await user.click(screen.getByRole('button', { name: '収支を登録' }))

    const modal = screen.getByTestId('transaction-modal')
    expect(within(modal).getByRole('tab', { name: '収入' })).toHaveAttribute('aria-selected', 'true')
    expect(within(modal).getByLabelText('収入内容')).toBeInTheDocument()
    expect(within(modal).queryByLabelText('世帯合計に含める')).not.toBeInTheDocument()
  })

  it('モーダル内でタブを収入に切り替えると使用用途が収入内容に変わり世帯合計チェックボックスが消える', async () => {
    setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.click(within(modal).getByRole('tab', { name: '収入' }))

    expect(within(modal).getByLabelText('収入内容')).toBeInTheDocument()
    expect(within(modal).queryByLabelText('使用用途（任意）')).not.toBeInTheDocument()
    expect(within(modal).queryByLabelText('世帯合計に含める')).not.toBeInTheDocument()
  })

  it('支出を登録すると一覧に反映されモーダルが閉じる', async () => {
    const { calls } = setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '1500')
    await user.type(screen.getByLabelText('使用用途（任意）'), '書籍')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('書籍')).toBeInTheDocument())
    expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument()
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/expenses')
    expect(postCall?.body).toMatchObject({
      amount: 1500,
      purpose: '書籍',
      categoryId: 1,
      includeInHouseholdTotal: false,
    })
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/expenses')).toHaveLength(2)
  })

  it('支出登録後の全件取得が遅れてもカテゴリー絞り込みを上書きせず、全件集計は更新する', async () => {
    const currentMonthExpense: Expense = {
      ...suppliesExpense,
      expenseDate: dateInMonth(0, 1),
    }
    const { state } = setupApi({ expenses: [currentMonthExpense] })
    const user = userEvent.setup()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('洗剤')).toBeInTheDocument())
    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')

    let releaseRefresh: (() => void) | undefined
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let unfilteredRefreshCount = 0
    server.use(
      http.get('/api/expenses', async ({ request }) => {
        const categoryId = new URL(request.url).searchParams.get('categoryId')
        if (categoryId !== null) {
          return HttpResponse.json(state.expenses.filter((expense) => expense.categoryId === Number(categoryId)))
        }

        unfilteredRefreshCount += 1
        const snapshot = [...state.expenses]
        await refreshGate
        return HttpResponse.json(snapshot)
      }),
    )

    await user.click(screen.getByRole('button', { name: '収支を登録' }))
    const modal = screen.getByTestId('transaction-modal')
    await user.clear(within(modal).getByLabelText('金額'))
    await user.type(within(modal).getByLabelText('金額'), '1500')
    await user.type(within(modal).getByLabelText('使用用途（任意）'), '保存後の支出')
    await user.click(within(modal).getByRole('button', { name: '登録' }))
    await waitFor(() => expect(unfilteredRefreshCount).toBe(1))

    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '食費')
    await waitFor(() => expect(screen.getByText('保存後の支出')).toBeInTheDocument())
    expect(screen.queryByText('洗剤')).not.toBeInTheDocument()

    releaseRefresh?.()

    await waitFor(() => expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument())
    expect(screen.queryByText('洗剤')).not.toBeInTheDocument()
    expect(screen.getByTestId('monthly-summary')).toHaveTextContent('今月支出：2,300円')
  })

  it('収入を登録すると一覧に反映されモーダルが閉じ、リクエストに世帯合計フラグを含めない', async () => {
    const { calls } = setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')
    await user.click(within(modal).getByRole('tab', { name: '収入' }))

    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '250000')
    await user.type(screen.getByLabelText('収入内容'), '7月分給与')
    await user.selectOptions(screen.getByLabelText('入金先口座（必須）'), '5')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('7月分給与')).toBeInTheDocument())
    expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument()
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/incomes')
    expect(postCall?.body).toMatchObject({
      amount: 250000,
      content: '7月分給与',
      categoryId: 11,
    })
    expect(postCall?.body).not.toHaveProperty('includeInHouseholdTotal')
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/incomes')).toHaveLength(2)
  })

  it('金額0以下はクライアント側でエラー表示しAPIを呼ばない', async () => {
    const { calls } = setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '0')
    await user.type(screen.getByLabelText('使用用途（任意）'), '書籍')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('金額は1以上の整数で入力してください')).toBeInTheDocument())
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('使用用途は任意なので空欄でも支出を登録できる', async () => {
    const { calls } = setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '1000')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === '/api/expenses')).toBe(true))
    const post = calls.find((c) => c.method === 'POST' && c.url === '/api/expenses')!
    expect((post.body as { purpose: string }).purpose).toBe('')
  })

  it('収入内容が空はクライアント側でエラー表示しAPIを呼ばない', async () => {
    const { calls } = setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')
    await user.click(within(modal).getByRole('tab', { name: '収入' }))
    await user.selectOptions(screen.getByLabelText('入金先口座（必須）'), '5')

    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '1000')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('収入内容は1〜100文字で入力してください')).toBeInTheDocument())
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('キャンセルボタンでモーダルを閉じる', async () => {
    setupApi()
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    await openModal()
    expect(screen.getByTestId('transaction-modal')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))

    expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument()
  })

  it('支出・収入いずれのカテゴリーも0件のとき登録ボタンを無効化する', async () => {
    setupApi()
    server.use(
      http.get('/api/kakeibo-categories', () => HttpResponse.json([])),
      http.get('/api/income-categories', () => HttpResponse.json([])),
    )
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())

    expect(screen.getByRole('button', { name: '収支を登録' })).toBeDisabled()
  })

  it('初期取得で支出一覧だけ失敗しても取得できた収入を反映する', async () => {
    setupApi({ incomes: [salaryIncome] })
    server.use(
      http.get('/api/expenses', () =>
        HttpResponse.json({ message: '支出一覧を取得できませんでした' }, { status: 500 }),
      ),
    )
    renderKakeiboPage()

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('支出一覧を取得できませんでした'),
    )

    expect(screen.getByText('1月分給与')).toBeInTheDocument()
  })

  it('収入カテゴリーが0件のとき、モーダル内の収入タブは無効化され不正なカテゴリーでは登録できない', async () => {
    const { calls } = setupApi()
    server.use(http.get('/api/income-categories', () => HttpResponse.json([])))
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '収支を登録' })).toBeEnabled()
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    expect(within(modal).getByRole('tab', { name: '収入' })).toBeDisabled()
    await user.click(within(modal).getByRole('tab', { name: '収入' }))
    expect(within(modal).getByRole('tab', { name: '支出' })).toHaveAttribute('aria-selected', 'true')

    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/incomes')).toBe(false)
  })

  it('支出登録モーダルに口座/カードの選択肢が表示され、口座を選ぶとaccountIdが送信される', async () => {
    const { calls } = setupApi({
      accounts: [
        { id: 5, name: '〇〇銀行', type: 'bank', balance: 10000, cards: [{ id: 50, name: '〇〇カード', accountId: 5, cardType: 'credit', balance: 0 }] },
      ],
    })
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.selectOptions(within(modal).getByLabelText('口座/カード（任意）'), '〇〇銀行')
    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '3000')
    await user.type(screen.getByLabelText('使用用途（任意）'), '口座指定の支出')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('口座指定の支出')).toBeInTheDocument())
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/expenses')
    expect(postCall?.body).toMatchObject({ accountId: 5, cardId: null })
  })

  it('支出登録モーダルでカードを選ぶとcardIdが送信される', async () => {
    const { calls } = setupApi({
      accounts: [
        { id: 5, name: '〇〇銀行', type: 'bank', balance: 10000, cards: [{ id: 50, name: '〇〇カード', accountId: 5, cardType: 'credit', balance: 0 }] },
      ],
    })
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.selectOptions(within(modal).getByLabelText('口座/カード（任意）'), 'card:50')
    await user.clear(screen.getByLabelText('金額'))
    await user.type(screen.getByLabelText('金額'), '2000')
    await user.type(screen.getByLabelText('使用用途（任意）'), 'カード指定の支出')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('カード指定の支出')).toBeInTheDocument())
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/expenses')
    expect(postCall?.body).toMatchObject({ accountId: null, cardId: 50 })
  })

  it('支出詳細に紐づく口座名が表示される', async () => {
    setupApi({
      expenses: [{ ...lunchExpense, accountId: 5 }],
      accounts: [{ id: 5, name: '〇〇銀行', type: 'bank', balance: 10000, cards: [] }],
    })
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    await userEvent.setup().click(screen.getByRole('button', { name: '支出：ランチの詳細' }))
    expect(within(screen.getByRole('dialog', { name: '支出詳細' })).getByText('〇〇銀行')).toBeInTheDocument()
  })

  it('チャージ型カードでの支出は詳細にカード名が表示される', async () => {
    setupApi({
      expenses: [{ ...lunchExpense, accountId: null, cardId: 50 }],
      accounts: [
        {
          id: 5,
          name: '〇〇銀行',
          type: 'bank',
          balance: 10000,
          cards: [{ id: 50, name: 'Suica', accountId: 5, cardType: 'charge', balance: 3000 }],
        },
      ],
    })
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByText('ランチ')).toBeInTheDocument())
    await userEvent.setup().click(screen.getByRole('button', { name: '支出：ランチの詳細' }))
    expect(within(screen.getByRole('dialog', { name: '支出詳細' })).getByText('Suica')).toBeInTheDocument()
  })

  it('イベントを選択して支出登録するとeventIdが送信される', async () => {
    const { calls } = setupApi({
      events: [
        { id: 1, name: '旅行', eventDate: '2026-09-20', isAllDay: true, startTime: null, endTime: null, recurrenceType: 'none', notifyEnabled: false, defaultAmount: null, showOnDashboard: true, personal: false, editable: true },
      ],
    })
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await user.type(within(modal).getByLabelText('使用用途（任意）'), '旅行代')
    await user.clear(within(modal).getByLabelText('金額'))
    await user.type(within(modal).getByLabelText('金額'), '5000')
    await openOtherSettings(user, modal)
    await user.selectOptions(within(modal).getByRole('combobox', { name: 'イベント（任意）' }), '旅行')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByText('旅行代')).toBeInTheDocument())
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/expenses')
    expect(postCall?.body).toMatchObject({ eventId: 1 })
  })

  it('デフォルト金額が設定されたイベントを選択すると金額欄に自動入力される', async () => {
    setupApi({
      events: [
        { id: 1, name: '旅行', eventDate: '2026-09-20', isAllDay: true, startTime: null, endTime: null, recurrenceType: 'none', notifyEnabled: false, defaultAmount: 3000, showOnDashboard: true, personal: false, editable: true },
      ],
    })
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByText('収支の記録はありません')).toBeInTheDocument())
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')

    await openOtherSettings(user, modal)
    await user.selectOptions(within(modal).getByRole('combobox', { name: 'イベント（任意）' }), '旅行')

    expect(within(modal).getByLabelText('金額')).toHaveValue(3000)
  })
})

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

// テスト実行日に依存せず「今月」「前月」の日付文字列を動的に算出する
// (MenuPage.test.tsxのgetMondayOf(new Date())と同じ考え方)。
function dateInMonth(monthsAgo: number, day: number): string {
  const base = new Date()
  base.setDate(1)
  base.setMonth(base.getMonth() - monthsAgo)
  return `${base.getFullYear()}-${pad2(base.getMonth() + 1)}-${pad2(day)}`
}

describe('KakeiboPage 今月支出/今月収入/世帯合計対象額サマリー', () => {
  it('当月の支出・収入のみ合算して表示し、世帯合計対象額はdashboard/summaryの値をそのまま表示する', async () => {
    setupApi({
      expenses: [
        { ...lunchExpense, id: 1, expenseDate: dateInMonth(0, 1), amount: 1200 },
        { ...suppliesExpense, id: 2, expenseDate: dateInMonth(0, 2), amount: 800 },
        { ...lunchExpense, id: 3, expenseDate: dateInMonth(1, 15), amount: 9999 },
      ],
      incomes: [
        { ...salaryIncome, id: 1, incomeDate: dateInMonth(0, 25), amount: 300000 },
        { ...bonusIncome, id: 2, incomeDate: dateInMonth(1, 10), amount: 999999 },
      ],
      dashboardSummary: { shoppingListCount: 0, lowStockCount: 0, householdExpenseTotal: 45300 },
    })
    renderKakeiboPage()

    await waitFor(() => expect(screen.getByTestId('monthly-summary')).toHaveTextContent('今月支出：2,000円'))
    expect(screen.getByTestId('monthly-summary')).toHaveTextContent('今月収入：300,000円')
    expect(screen.getByTestId('monthly-summary')).toHaveTextContent('世帯合計対象額：45,300円')
  })

  it('差額を含む5項目を1行ずつ表示し、固定費予定額は自分が登録した固定費の合計を表示する (#282)', async () => {
    const fixed = { paymentDay: 1, personal: false, includeInHouseholdTotal: false, accountId: null, cardId: null, splitInputType: null, splits: [] }
    setupApi({
      fixedCosts: [
        { ...fixed, id: 1, name: '家賃', amount: 80000, editable: true },
        { ...fixed, id: 2, name: '携帯代', amount: 3000, personal: true, editable: true },
        { ...fixed, id: 3, name: '他メンバーの保険', amount: 5000, editable: false },
      ],
      dashboardSummary: { shoppingListCount: 0, lowStockCount: 0, householdExpenseTotal: 45300 },
    })
    renderKakeiboPage()
    const summary = await screen.findByTestId('monthly-summary')
    await waitFor(() => expect(summary).toHaveTextContent('今月の固定費予定額：83,000円'))
    expect([...summary.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      '今月収入：0円', '今月支出：0円', '今月差額：0円', '世帯合計対象額：45,300円', '今月の固定費予定額：83,000円',
    ])
    expect(screen.queryByTestId('fixed-cost-summary')).not.toBeInTheDocument()
  })

  it('カテゴリー絞り込み中も今月支出・今月収入は全カテゴリーの合計を表示する', async () => {
    setupApi({
      expenses: [
        { ...lunchExpense, expenseDate: dateInMonth(0, 1), amount: 1200 },
        { ...suppliesExpense, expenseDate: dateInMonth(0, 2), amount: 800 },
      ],
      incomes: [
        { ...salaryIncome, incomeDate: dateInMonth(0, 3), amount: 300000 },
        { ...bonusIncome, incomeDate: dateInMonth(0, 4), amount: 500000 },
      ],
    })
    const user = userEvent.setup()
    renderKakeiboPage()
    const summary = await screen.findByTestId('monthly-summary')
    await waitFor(() => expect(summary).toHaveTextContent('今月支出：2,000円'))
    expect(summary).toHaveTextContent('今月収入：800,000円')

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '支出')
    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '食費')
    await waitFor(() => expect(screen.queryByText('洗剤')).not.toBeInTheDocument())
    expect(summary).toHaveTextContent('今月支出：2,000円')
    expect(summary).toHaveTextContent('今月収入：800,000円')

    await user.selectOptions(screen.getByLabelText('種別絞り込み'), '収入')
    await user.selectOptions(screen.getByLabelText('カテゴリー絞り込み'), '給与')
    await waitFor(() => expect(screen.queryByText('夏季賞与')).not.toBeInTheDocument())
    expect(summary).toHaveTextContent('今月支出：2,000円')
    expect(summary).toHaveTextContent('今月収入：800,000円')
  })
})

describe('KakeiboPage 世帯合計対象額の再取得', () => {
  it('世帯合計対象で支出を登録すると世帯合計対象額が再取得され更新される', async () => {
    let householdExpenseTotal = 0
    setupApi()
    // setupApiが登録するデフォルトの/api/dashboard/summaryハンドラを、
    // 動的に値を返すこちらのハンドラで上書きする(server.useは後から登録した方が優先される)。
    server.use(
      http.get('/api/dashboard/summary', () =>
        HttpResponse.json({ shoppingListCount: 0, lowStockCount: 0, householdExpenseTotal }),
      ),
    )
    renderKakeiboPage()
    await waitFor(() => expect(screen.getByTestId('monthly-summary')).toHaveTextContent('世帯合計対象額：0円'))

    householdExpenseTotal = 3000
    const user = await openModal()
    const modal = screen.getByTestId('transaction-modal')
    await user.clear(within(modal).getByLabelText('金額'))
    await user.type(within(modal).getByLabelText('金額'), '3000')
    await openOtherSettings(user, modal)
    await user.click(within(modal).getByRole('checkbox', { name: '世帯合計に含める' }))
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    await waitFor(() => expect(screen.getByTestId('monthly-summary')).toHaveTextContent('世帯合計対象額：3,000円'))
  })
})

describe('KakeiboPage イベント別支出サマリー', () => {
  const dashboardEvent: Event = {
    id: 1,
    name: '旅行',
    eventDate: '2026-09-20',
    isAllDay: true,
    startTime: null,
    endTime: null,
    recurrenceType: 'none',
    notifyEnabled: false,
    defaultAmount: null,
    showOnDashboard: true,
    personal: false,
    editable: true,
  }
  const hiddenEvent: Event = { ...dashboardEvent, id: 2, name: '非表示イベント', showOnDashboard: false }

  const zeroEvent: Event = { ...dashboardEvent, id: 3, name: '誕生日' }
  const omittedEvent: Event = { ...dashboardEvent, id: 4, name: '集計対象外イベント' }
  const summaryRequests = (calls: { method: string; url: string }[]) => calls
    .filter(({ method, url }) => method === 'GET' && /^\/api\/events\/(?:summaries|\d+\/summary)\?/.test(url))
    .map(({ url }) => url)

  it('複数イベントでも1回の一括通信で本人の金額と0円を表示し、対象外は除く', async () => {
    const { calls } = setupApi({
      events: [dashboardEvent, hiddenEvent, zeroEvent, omittedEvent],
      eventSummaries: { 1: { year: 15000, month: 3000 }, 2: { year: 500, month: 500 }, 3: { year: 0, month: 0 } },
    })
    renderKakeiboPage()

    const summary = within(await screen.findByTestId('event-summary'))
    expect(await summary.findByText('旅行：15000円')).toBeVisible()
    expect(summaryRequests(calls)).toEqual(['/api/events/summaries?period=year'])
    expect(summary.getByText('誕生日：0円')).toBeVisible()
    expect(summary.getAllByRole('listitem')).toHaveLength(2)
  })

  it('今月に切り替えると一括通信が1回だけ増え、表示は今月の金額に変わる', async () => {
    const { calls } = setupApi({
      events: [dashboardEvent, zeroEvent],
      eventSummaries: { 1: { year: 15000, month: 3000 }, 3: { year: 0, month: 0 } },
    })
    renderKakeiboPage()
    expect(await screen.findByText('旅行：15000円')).toBeVisible()

    await userEvent.setup().selectOptions(screen.getByLabelText('イベント支出（対象期間）'), 'month')

    expect(await screen.findByText('旅行：3000円')).toBeVisible()
    expect(summaryRequests(calls)).toEqual(['/api/events/summaries?period=year', '/api/events/summaries?period=month'])
  })

  it('表示対象がなければ期間を切り替えても集計通信をしない', async () => {
    const { calls } = setupApi({ events: [hiddenEvent] })
    renderKakeiboPage()
    await waitFor(() => expect(calls).toContainEqual({ method: 'GET', url: '/api/events' }))

    await userEvent.setup().selectOptions(screen.getByLabelText('イベント支出（対象期間）'), 'month')

    expect(screen.getByText('ダッシュボード表示対象のイベントはありません')).toBeVisible()
    expect(summaryRequests(calls)).toEqual([])
  })

  it('今月を表示した後に今年の応答が届いても今月の値を維持する', async () => {
    setupApi({ events: [dashboardEvent] })
    let notifyYearStarted!: () => void
    let releaseYear!: () => void
    const yearStarted = new Promise<void>((resolve) => { notifyYearStarted = resolve })
    const pendingYear = new Promise<void>((resolve) => { releaseYear = resolve })
    const get = vi.spyOn(apiClient, 'get')
    server.use(http.get('/api/events/summaries', async ({ request }) => {
      if (new URL(request.url).searchParams.get('period') === 'year') {
        notifyYearStarted()
        await pendingYear
        return HttpResponse.json([{ eventId: dashboardEvent.id, total: 15000 }])
      }
      return HttpResponse.json([{ eventId: dashboardEvent.id, total: 3000 }])
    }))
    try {
      renderKakeiboPage()
      await yearStarted
      const yearRequest = get.mock.calls.findIndex(([url]) => url === '/events/summaries')
      expect(yearRequest).toBeGreaterThanOrEqual(0)

      await userEvent.setup().selectOptions(screen.getByLabelText('イベント支出（対象期間）'), 'month')
      expect(await screen.findByText('旅行：3000円')).toBeVisible()

      await act(async () => {
        releaseYear()
        await get.mock.results[yearRequest].value
      })
      expect(screen.getByText('旅行：3000円')).toBeVisible()
      expect(screen.queryByText('旅行：15000円')).not.toBeInTheDocument()
    } finally {
      releaseYear()
      get.mockRestore()
    }
  })

  it('一括集計に失敗すると取得失敗と表示し、0円と区別する', async () => {
    setupApi({ events: [dashboardEvent, zeroEvent] })
    server.use(http.get('/api/events/summaries', () => HttpResponse.json({}, { status: 500 })))
    renderKakeiboPage()

    expect(await screen.findByText('旅行：取得失敗')).toBeVisible()
    expect(screen.getByText('誕生日：取得失敗')).toBeVisible()
    expect(screen.queryByText('旅行：0円')).not.toBeInTheDocument()
    expect(screen.getByText(/イベントの集計取得に失敗しました/)).toBeVisible()
  })

  it('イベントに紐づく支出の保存後に現在の期間だけを再集計する', async () => {
    const { state } = setupApi({ events: [dashboardEvent] })
    const periods: string[] = []
    server.use(http.get('/api/events/summaries', ({ request }) => {
      periods.push(new URL(request.url).searchParams.get('period') ?? '')
      const total = state.expenses
        .filter((expense) => expense.eventId === dashboardEvent.id)
        .reduce((sum, expense) => sum + expense.amount, 0)
      return HttpResponse.json([{ eventId: dashboardEvent.id, total }])
    }))
    renderKakeiboPage()
    expect(await screen.findByText('旅行：0円')).toBeVisible()
    const user = userEvent.setup()
    await user.selectOptions(screen.getByLabelText('イベント支出（対象期間）'), 'month')
    await waitFor(() => expect(periods).toEqual(['year', 'month']))

    await user.click(screen.getByRole('button', { name: '収支を登録' }))
    const modal = screen.getByTestId('transaction-modal')
    await user.type(within(modal).getByLabelText('金額'), '500')
    await openOtherSettings(user, modal)
    await user.selectOptions(within(modal).getByRole('combobox', { name: 'イベント（任意）' }), '旅行')
    await user.click(within(modal).getByRole('button', { name: '登録' }))

    expect(await screen.findByText('旅行：500円')).toBeVisible()
    expect(periods).toEqual(['year', 'month', 'month'])
  })
})


describe('#422 partialの独立受入', () => {
  it('履歴filterを変更しても当月サマリーと全期間取得契約を変えない', async () => {
    const { calls } = setupApi({ expenses: [{ ...lunchExpense, expenseDate: dateInMonth(0, 1), amount: 200 }, { ...suppliesExpense, expenseDate: dateInMonth(-1, 1), amount: 100 }], incomes: [{ ...salaryIncome, incomeDate: dateInMonth(0, 2), amount: 500 }] })
    renderKakeiboPage()
    const user = userEvent.setup()
    const summary = await screen.findByTestId('monthly-summary')
    expect(summary).toHaveTextContent('今月差額：300円')
    expect(within(summary).getByRole('heading', { name: /^\d+年\d+月の集計$/ })).toBeVisible()
    const initialGets = calls.filter(call => call.method === 'GET' && /expenses|incomes/.test(call.url)).length
    fireEvent.change(screen.getByLabelText('履歴の対象月'), { target: { value: dateInMonth(-1, 1).slice(0, 7) } })
    await user.type(screen.getByRole('searchbox', { name: '収支を検索' }), suppliesExpense.purpose)
    expect(screen.getAllByRole('button', { name: /の詳細$/ })).toHaveLength(1)
    expect(summary).toHaveTextContent('今月支出：200円')
    expect(summary).toHaveTextContent('今月収入：500円')
    expect(summary).toHaveTextContent('今月差額：300円')
    expect(calls.filter(call => call.method === 'GET' && /expenses|incomes/.test(call.url))).toHaveLength(initialGets)
  })
  it.each(['edit', 'delete'] as const)('StrictModeで%sの親を保持し、子Escは元操作へ復帰', async action => {
    const { calls } = setupApi({ expenses: [lunchExpense] })
    render(<StrictMode><AuthContext.Provider value={testAuth}><MemoryRouter><KakeiboPage /></MemoryRouter></AuthContext.Provider></StrictMode>)
    const user = userEvent.setup()
    const row = await screen.findByRole('button', { name: '支出：ランチの詳細' })
    await user.click(row)
    const parent = screen.getByRole('dialog', { name: '支出詳細' })
    const trigger = await within(parent).findByRole('button', { name: action === 'edit' ? '編集' : 'ランチの支出を削除' })
    await waitFor(() => expect(trigger).toBeEnabled())
    await user.click(trigger)
    const child = screen.getByRole('dialog', { name: action === 'edit' ? '支出を編集' : '支出を削除しますか？' })
    expect(parent).toHaveAttribute('hidden')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await user.keyboard('{Escape}')
    expect(child).not.toBeInTheDocument()
    expect(parent).not.toHaveAttribute('hidden')
    expect(trigger).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(row).toHaveFocus()
    expect(calls.some(call => ['PUT', 'DELETE'].includes(call.method))).toBe(false)
  })
})


describe('#422 認証本人の口座記憶', () => {
  it('readyのuser.idだけで記憶を復元し、loading中の旧userを使わない', async () => {
    setupApi()
    localStorage.setItem('homelog.lastTransactionAccount.v1:909:expense', '{"selection":"account:5"}')
    const view = render(<MemoryRouter><AuthContext.Provider value={{ ...testAuth, userStatus: 'loading' }}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByRole('button', { name: '収支を登録' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '収支を登録' }))
    expect(screen.getByLabelText('口座/カード（任意）')).toHaveValue('')
    view.rerender(<MemoryRouter><AuthContext.Provider value={testAuth}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    await waitFor(() => expect(screen.getByLabelText('口座/カード（任意）')).toHaveValue('account:5'))
  })
  it('loadingからreadyの間はopenを維持し送信0、本人確定後一回の保存と一覧更新を完了する', async () => {
    const { state } = setupApi()
    const request = vi.spyOn(apiClient, 'post')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const purpose = '[E2E_TEST] loading後の一回保存'
    server.use(http.post('/api/expenses', async ({ request: sent }) => {
      const body = await sent.json() as { expenseDate: string; amount: number }
      await gate
      const expense = { ...lunchExpense, id: 99, expenseDate: body.expenseDate, purpose, amount: body.amount }
      state.expenses.push(expense)
      return HttpResponse.json(expense, { status: 201 })
    }))
    const view = render(<MemoryRouter><AuthContext.Provider value={{ ...testAuth, user: null, userStatus: 'loading' }}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    try {
      const user = userEvent.setup()
      await waitFor(() => expect(screen.getByRole('button', { name: '収支を登録' })).toBeEnabled())
      await user.click(screen.getByRole('button', { name: '収支を登録' }))
      expect(screen.getByTestId('transaction-modal')).toBeVisible()
      fireEvent.change(screen.getByLabelText('金額'), { target: { value: '1000' } })
      fireEvent.submit(screen.getByRole('button', { name: '登録' }).closest('form')!)
      expect(request).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: '登録' })).toBeDisabled()
      view.rerender(<MemoryRouter><AuthContext.Provider value={testAuth}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
      fireEvent.change(screen.getByLabelText('金額'), { target: { value: '1000' } })
      fireEvent.change(screen.getByLabelText('使用用途（任意）'), { target: { value: purpose } })
      await user.click(screen.getByRole('button', { name: '登録' }))
      expect(request).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: '登録' })).toBeDisabled()
      fireEvent.submit(screen.getByRole('button', { name: '登録' }).closest('form')!)
      expect(request).toHaveBeenCalledOnce()
      await act(async () => { release(); await request.mock.results[0].value })
      expect(await screen.findByRole('button', { name: '支出：' + purpose + 'の詳細' })).toBeVisible()
      expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('button', { name: '収支を登録' })).toHaveFocus())
      expect(request).toHaveBeenCalledOnce()
    } finally {
      release()
      await act(async () => { await Promise.allSettled(request.mock.results.map(result => result.value)) })
      request.mockRestore()
    }
  })

  it('本人情報errorでも本人不明の既定保存は成功し記憶を書かない', async () => {
    const { calls } = setupApi()
    render(<MemoryRouter><AuthContext.Provider value={{ ...testAuth, user: null, userStatus: 'error' }}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByRole('button', { name: '収支を登録' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '収支を登録' }))
    fireEvent.change(screen.getByLabelText('金額'), { target: { value: '1000' } })
    fireEvent.change(screen.getByLabelText('使用用途（任意）'), { target: { value: '[E2E_TEST] error fallback' } })
    await user.click(screen.getByRole('button', { name: '登録' }))
    expect(await screen.findByRole('button', { name: '支出：[E2E_TEST] error fallbackの詳細' })).toBeVisible()
    expect(calls.filter(call => call.method === 'POST' && call.url === '/api/expenses')).toHaveLength(1)
    expect(Object.keys(localStorage).filter(key => key.startsWith('homelog.lastTransactionAccount.'))).toHaveLength(0)
  })

  it.each(['escape', 'cancel'] as const)('本人確定によるForm再mount後も新規の%s終了で登録起点へ復帰する', async close => {
    setupApi()
    const view = render(<MemoryRouter><AuthContext.Provider value={{ ...testAuth, user: null, userStatus: 'loading' }}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', { name: '収支を登録' })
    await waitFor(() => expect(trigger).toBeEnabled())
    await user.click(trigger)
    const previous = screen.getByTestId('transaction-modal')
    await waitFor(() => expect(screen.getByLabelText('日時')).toHaveFocus())
    view.rerender(<MemoryRouter><AuthContext.Provider value={testAuth}><KakeiboPage /></AuthContext.Provider></MemoryRouter>)
    await waitFor(() => expect(previous).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByLabelText('日時')).toHaveFocus())
    if (close === 'escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByTestId('transaction-modal')).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

})
