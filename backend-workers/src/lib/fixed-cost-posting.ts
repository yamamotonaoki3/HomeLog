import { resolveSplits, type SplitInputRow } from './split-calc'

const FIXED_COST_CATEGORY_NAME = '固定費'

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed')
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

interface PostingCandidate {
  id: number
  household_id: number
  created_by_user_id: number
  account_id: number | null
  card_id: number | null
  name: string
  amount: number
  payment_day: number
  include_in_household_total: number
  effective_from: string | null
  payment_account_id: number | null
  card_type: string | null
  category_id: number | null
  eligible_splits: string
}

interface PostingDate {
  yearMonth: string
  day: number
  lastDay: number
}

interface StoredSplit {
  debtorUserId: number | null
  debtorExternalId: number | null
  inputType: string
  ratio: number
  amountDue: number
}

// カード指定時は親口座の世帯・所有者も確認する。カードなしの固定費は account_id を使う。
const paymentSourceJoins = `
  LEFT JOIN cards card ON card.id = fc.card_id
  LEFT JOIN accounts payment_account
    ON payment_account.id = CASE WHEN fc.card_id IS NULL THEN fc.account_id ELSE card.account_id END
   AND payment_account.household_id = fc.household_id
   AND payment_account.owner_user_id = fc.created_by_user_id
   AND payment_account.deleted_at IS NULL
`

// 読取と書込で同じ順序・条件を使い、割り勘設定の変更やメンバーの退出を検知する。
const eligibleSplits = `(
  SELECT json_group_array(json_object(
    'debtorUserId', s.debtor_user_id, 'debtorExternalId', s.debtor_external_id,
    'inputType', s.split_input_type, 'ratio', s.split_ratio, 'amountDue', s.amount_due
  ))
  FROM (
    SELECT s.debtor_user_id, s.debtor_external_id, s.split_input_type, s.split_ratio, s.amount_due
    FROM fixed_cost_splits s
    WHERE s.fixed_cost_id = fc.id
      AND (
        (s.debtor_user_id IS NOT NULL AND s.debtor_external_id IS NULL AND EXISTS (
          SELECT 1 FROM household_members WHERE household_id = fc.household_id AND user_id = s.debtor_user_id
        ))
        OR (s.debtor_user_id IS NULL AND s.debtor_external_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM external_persons WHERE household_id = fc.household_id AND id = s.debtor_external_id
        ))
      )
    ORDER BY s.id
  ) s
)`

async function loadPostingCandidates(db: D1Database, date: PostingDate, fixedCostIds?: number[]): Promise<PostingCandidate[]> {
  // 今月の支払日は MIN(payment_day, 月末日)。候補と関連データを同じ時点から取得する。
  const rows = await db
    .prepare(`
      SELECT fc.id, fc.household_id, fc.created_by_user_id, fc.account_id, fc.card_id, fc.name,
        fc.amount, fc.payment_day, fc.include_in_household_total, fc.effective_from,
        payment_account.id AS payment_account_id, card.card_type,
        (SELECT id FROM kakeibo_categories WHERE household_id = fc.household_id AND name = ?4
          AND is_default = 1 ORDER BY id LIMIT 1) AS category_id,
        ${eligibleSplits} AS eligible_splits
      FROM fixed_costs fc
      ${paymentSourceJoins}
      WHERE ${fixedCostIds === undefined ? '' : 'fc.id IN (SELECT value FROM json_each(?5)) AND'} (
        MIN(fc.payment_day, ?1) = ?2
        OR (fc.effective_from IS NOT NULL
          AND MIN(fc.payment_day, ?1) < ?2
          AND ?3 || '-' || printf('%02d', MIN(fc.payment_day, ?1)) > fc.effective_from)
      )
      AND NOT EXISTS (SELECT 1 FROM expenses WHERE fixed_cost_id = fc.id AND fixed_cost_year_month = ?3)
      AND NOT EXISTS (SELECT 1 FROM fixed_cost_posting_suppressions WHERE fixed_cost_id = fc.id AND year_month = ?3)
      ORDER BY fc.id
    `)
    .bind(date.lastDay, date.day, date.yearMonth, FIXED_COST_CATEGORY_NAME, ...(fixedCostIds === undefined ? [] : [JSON.stringify(fixedCostIds)]))
    .all<PostingCandidate>()
  return rows.results
}

/** 「固定費」のデフォルトカテゴリーが未作成の場合だけ、世帯ごとに冪等にシードする。 */
async function seedFixedCostCategory(db: D1Database, householdId: number): Promise<number> {
  const created = await db
    .prepare(`
      INSERT INTO kakeibo_categories (household_id, name, is_default)
      SELECT ?1, ?2, 1
      WHERE NOT EXISTS (
        SELECT 1 FROM kakeibo_categories WHERE household_id = ?1 AND name = ?2 AND is_default = 1
      )
      RETURNING id
    `)
    .bind(householdId, FIXED_COST_CATEGORY_NAME)
    .first<{ id: number }>()
  if (created) return created.id

  // 候補読取後に別の処理が先に作成した場合は、そのカテゴリーを使う。
  const existing = await db
    .prepare('SELECT id FROM kakeibo_categories WHERE household_id = ? AND name = ? AND is_default = 1 ORDER BY id LIMIT 1')
    .bind(householdId, FIXED_COST_CATEGORY_NAME)
    .first<{ id: number }>()
  if (!existing) {
    throw new Error(`固定費カテゴリーのシードに失敗しました。householdId=${householdId}`)
  }
  return existing.id
}

/**
 * 支出・残高・割り勘を1件ずつ同じバッチで確定する。
 * 同じ月の並行計上はUNIQUE制約で防ぐ。候補の情報が古い場合は書き込まずfalseを返す。
 */
async function postSingleFixedCost(
  db: D1Database,
  cost: PostingCandidate,
  date: PostingDate,
  categoryId: number,
): Promise<boolean> {
  if (cost.card_id !== null && cost.card_type === null) {
    throw new Error(`引き落とし元のカードが見つかりません。cardId=${cost.card_id}`)
  }
  if ((cost.card_id !== null || cost.account_id !== null) && cost.payment_account_id === null) {
    throw new Error(`引き落とし元の口座が見つかりません。fixedCostId=${cost.id}`)
  }

  // creditは親口座から引き落とし、chargeはカード自身から引き落とす。
  const charge = cost.card_type === 'charge'
  const accountId = charge ? null : cost.payment_account_id
  const cardId = charge ? cost.card_id : null
  const expenseDate = `${date.yearMonth}-${pad2(Math.min(cost.payment_day, date.lastDay))}`
  const statements = [
    db.prepare(`
      INSERT INTO expenses
        (household_id, payer_user_id, category_id, account_id, card_id, fixed_cost_id, fixed_cost_year_month,
         amount, purpose, expense_date, include_in_household_total)
      SELECT fc.household_id, fc.created_by_user_id, category.id, ?, ?, fc.id, ?,
        fc.amount, fc.name, ?, CASE WHEN fc.include_in_household_total THEN 1 ELSE 0 END
      FROM fixed_costs fc
      ${paymentSourceJoins}
      JOIN kakeibo_categories category
        ON category.id = ? AND category.household_id = fc.household_id AND category.name = ? AND category.is_default = 1
      WHERE fc.id = ?
        AND (fc.household_id, fc.created_by_user_id, fc.name, fc.amount, fc.payment_day, fc.effective_from,
             fc.account_id, fc.card_id, fc.include_in_household_total, payment_account.id, card.card_type)
          IS (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        AND ${eligibleSplits} = ?
        AND NOT EXISTS (SELECT 1 FROM fixed_cost_posting_suppressions WHERE fixed_cost_id = fc.id AND year_month = ?)
    `).bind(
      accountId, cardId, date.yearMonth, expenseDate, categoryId, FIXED_COST_CATEGORY_NAME, cost.id,
      cost.household_id, cost.created_by_user_id, cost.name, cost.amount, cost.payment_day, cost.effective_from,
      cost.account_id, cost.card_id, cost.include_in_household_total, cost.payment_account_id, cost.card_type,
      cost.eligible_splits, date.yearMonth,
    ),
  ]

  // changes()は直前の文の結果。支出のINSERTが0件なら残高・内訳も更新しない。
  const balanceTargetId = cardId ?? accountId
  if (balanceTargetId !== null) {
    statements.push(
      db.prepare(`UPDATE ${charge ? 'cards' : 'accounts'} SET balance = balance - ? WHERE id = ? AND changes() = 1`)
        .bind(cost.amount, balanceTargetId),
    )
  }

  // 保存済みの割合・負担額は現在の固定費金額で計算し直す。失敗時は支出だけ計上する。
  const splits = JSON.parse(cost.eligible_splits) as StoredSplit[]
  if (splits.length > 0) {
    const inputType = splits[0].inputType === 'amount' ? 'amount' : 'ratio'
    const calcRows: SplitInputRow[] = splits.map((row) => ({
      key: row.debtorUserId !== null ? `u:${row.debtorUserId}` : `e:${row.debtorExternalId}`,
      ratio: inputType === 'ratio' ? row.ratio : undefined,
      amountDue: inputType === 'amount' ? row.amountDue : undefined,
    }))
    const resolved = resolveSplits(cost.amount, inputType, calcRows)
    if (resolved.ok) {
      const amounts = resolved.rows.map((row) => {
        const debtorId = Number(row.key.slice(2))
        const householdMember = row.key.startsWith('u:')
        return {
          debtorUserId: householdMember ? debtorId : null,
          debtorExternalId: householdMember ? null : debtorId,
          ratio: row.ratio,
          amountDue: row.amountDue,
        }
      })
      // 直前の支出または残高の文が成功した場合にだけ、内訳を一括挿入する。
      statements.push(
        db.prepare(`
          INSERT INTO expense_splits (expense_id, debtor_user_id, debtor_external_id, split_input_type, split_ratio, amount_due, status)
          SELECT e.id, json_extract(s.value, '$.debtorUserId'), json_extract(s.value, '$.debtorExternalId'),
            ?, json_extract(s.value, '$.ratio'), json_extract(s.value, '$.amountDue'), 'unpaid'
          FROM expenses e CROSS JOIN json_each(?) s
          WHERE e.fixed_cost_id = ? AND e.fixed_cost_year_month = ? AND changes() = 1
          ORDER BY s.key
        `).bind(inputType, JSON.stringify(amounts), cost.id, date.yearMonth),
      )
    } else {
      console.warn(`固定費の割り勘設定が現在の金額と整合しないため expense_splits をスキップしました。fixedCostId=${cost.id}: ${resolved.error}`)
    }
  }

  try {
    const [expense] = await db.batch(statements)
    return expense.meta.changes === 1
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      // 他の実行が同じ固定費の当月分を先に計上した。
      return true
    }
    throw error
  }
}

/**
 * 当日および今月の未計上分を、JSTの支払日付で全世帯分計上する(#396)。
 * 1件の失敗が他の固定費へ波及しないよう、書込は個別に行う。
 */
export async function postDueFixedCosts(db: D1Database, today: Date): Promise<void> {
  const year = today.getUTCFullYear()
  const month = today.getUTCMonth() + 1
  const date = {
    yearMonth: `${year}-${pad2(month)}`,
    day: today.getUTCDate(),
    lastDay: new Date(Date.UTC(year, month, 0)).getUTCDate(),
  }
  const candidates = await loadPostingCandidates(db, date)
  const seededCategories = new Map<number, number>()

  async function post(cost: PostingCandidate, retryIds?: number[]): Promise<void> {
    try {
      let categoryId = cost.category_id ?? seededCategories.get(cost.household_id)
      if (categoryId == null) {
        categoryId = await seedFixedCostCategory(db, cost.household_id)
        seededCategories.set(cost.household_id, categoryId)
      }
      if (await postSingleFixedCost(db, cost, date, categoryId)) return
      if (!retryIds) {
        throw new Error('固定費の情報が計上中に変更されました')
      }
      retryIds.push(cost.id)
    } catch (error) {
      console.error(`固定費の自動計上に失敗しました。fixedCostId=${cost.id}`, error)
    }
  }

  const retryIds: number[] = []
  for (const cost of candidates) await post(cost, retryIds)
  if (retryIds.length === 0) return

  // 競合した候補をまとめて読み直し、当日しか計上できない固定費も同じ実行中に再試行する。
  const retryCandidates = await loadPostingCandidates(db, date, retryIds)
  for (const cost of retryCandidates) await post(cost)
}
