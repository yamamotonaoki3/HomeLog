import { expect, test } from './console-guard'
import { setupUserWithHousehold } from './support/flows'

for (const width of [1280, 390, 320]) {
  test.describe(width + 'px 家計簿のイベント集計 #610', () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: width < 500 })

    test('複数イベントの金額を年・月ごとに1回の通信で表示する', async ({ page, consoleGuard }) => {
      consoleGuard.watch(page)
      await setupUserWithHousehold(page, 'kakeibo_event_summaries_' + width)
      const token = await page.evaluate(() => localStorage.getItem('homelog.accessToken'))
      const headers = { Authorization: 'Bearer ' + token }
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date())

      const createEvent = async (name: string, showOnDashboard: boolean) => {
        const response = await page.request.post('/api/events', {
          headers, data: { name: '[E2E_TEST] ' + name, eventDate: today, personal: false, showOnDashboard },
        })
        expect(response.status()).toBe(201)
        return (await response.json()).id as number
      }

      const paid = await createEvent('集計旅行', true)
      await createEvent('集計誕生日', true)
      await createEvent('集計非表示', false)
      const categories = await page.request.get('/api/kakeibo-categories', { headers })
      expect(categories.status()).toBe(200)
      const [{ id: categoryId }] = await categories.json()
      const expense = await page.request.post('/api/expenses', {
        headers, data: { eventId: paid, categoryId, expenseDate: today, amount: 300, purpose: '[E2E_TEST] 集計支出' },
      })
      expect(expense.status()).toBe(201)

      const summaryRequests: string[] = []
      page.on('request', (request) => {
        const { pathname, search } = new URL(request.url())
        if (request.method() === 'GET' && /^\/api\/events\/(?:summaries|\d+\/summary)$/.test(pathname)) {
          summaryRequests.push(pathname + search)
        }
      })
      await page.goto('/kakeibo')
      const summary = page.getByTestId('event-summary')
      await expect(summary.getByRole('listitem')).toHaveText(['[E2E_TEST] 集計旅行：300円', '[E2E_TEST] 集計誕生日：0円'])
      expect(summaryRequests).toEqual(['/api/events/summaries?period=year'])

      const monthResponse = page.waitForResponse((response) => new URL(response.url()).search === '?period=month'
        && new URL(response.url()).pathname === '/api/events/summaries')
      await summary.getByLabel('イベント支出（対象期間）').selectOption('month')
      expect((await monthResponse).status()).toBe(200)
      await expect(summary.getByRole('listitem')).toHaveText(['[E2E_TEST] 集計旅行：300円', '[E2E_TEST] 集計誕生日：0円'])
      expect(summaryRequests).toEqual(['/api/events/summaries?period=year', '/api/events/summaries?period=month'])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    })
  })
}
