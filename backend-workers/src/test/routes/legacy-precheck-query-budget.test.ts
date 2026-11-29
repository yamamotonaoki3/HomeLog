import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import app from '../../index'
import { signAccessToken } from '../../lib/jwt'

let householdId: number, categoryId: number, userId: number, headers: Record<string, string>
beforeEach(async () => {
  userId = (await env.DB.prepare("INSERT INTO users(email,password_hash,display_name) VALUES(?,'dummy','testuser_precheck') RETURNING id")
    .bind('testuser_' + crypto.randomUUID() + '@example.com').first<{ id: number }>())!.id
  householdId = (await env.DB.prepare("INSERT INTO households(name,invite_code) VALUES('[E2E_TEST] precheck',?) RETURNING id")
    .bind(crypto.randomUUID()).first<{ id: number }>())!.id
  await env.DB.prepare('INSERT INTO household_members(household_id,user_id) VALUES(?,?)').bind(householdId, userId).run()
  categoryId = (await env.DB.prepare("INSERT INTO zaiko_categories(household_id,name) VALUES(?,'[E2E_TEST] category') RETURNING id")
    .bind(householdId).first<{ id: number }>())!.id
  headers = { Authorization: 'Bearer ' + await signAccessToken(userId, env.JWT_SECRET, 900), 'Content-Type': 'application/json' }
})

function post(path: string, body: unknown, DB = env.DB) {
  return app.request('/api/' + path, { method: 'POST', headers, body: JSON.stringify(body) }, { ...env, DB })
}

function trackSelects(from: RegExp, beforeBatch?: () => Promise<void>) {
  let count = 0
  const DB = {
    prepare(sql: string) {
      if (/^\s*select\b/i.test(sql) && from.test(sql)) count++
      return env.DB.prepare(sql)
    },
    async batch(statements: D1PreparedStatement[]) {
      await beforeBatch?.()
      return env.DB.batch(statements)
    },
  } as D1Database
  return { DB, selects: () => count }
}

it('旧購入の105品目をリストと在庫の一括事前照会1文で確認する', async () => {
  await env.DB.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 105)
    INSERT INTO inventory_items(household_id,name,category_id,quantity_tenths,threshold_tenths)
    SELECT ?, '[E2E_TEST] item ' || n, ?, 0, 10 FROM numbers`).bind(householdId, categoryId).run()
  const entries = (await env.DB.prepare(`INSERT INTO shopping_list_items(household_id,inventory_item_id,is_manual)
    SELECT household_id,id,0 FROM inventory_items WHERE household_id=? RETURNING id,inventory_item_id`)
    .bind(householdId).all<{ id: number; inventory_item_id: number }>()).results.reverse()
  const db = trackSelects(/\b(?:from|join)\s+"?(?:shopping_list_items|inventory_items)\b/i)
  const response = await post('shopping-list-items/update', {
    items: entries.map(({ id }) => ({ id, purchasedQuantity: 1 })),
  }, db.DB)

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    updatedInventoryItems: entries.map(({ inventory_item_id }) => ({ id: inventory_item_id, quantity: 1 })),
    removedShoppingListItemIds: [],
  })
  expect(db.selects()).toBe(1)
})

async function createRecipes(home = householdId) {
  return (await env.DB.prepare(`INSERT INTO recipes(household_id,created_by_user_id,title)
    VALUES (?1,?2,'[E2E_TEST] first'),(?1,?2,'[E2E_TEST] second'),(?1,?2,'[E2E_TEST] third') RETURNING id,title`)
    .bind(home, userId).all<{ id: number; title: string }>()).results
}

const linkedInventory = (menus: { recipeId?: number; newRecipeTitle?: string }[]) => ({
  name: '[E2E_TEST] linked item', categoryId, storeId: null, quantity: 2, threshold: 3,
  menuLinkage: { requestId: crypto.randomUUID(), menus },
})

it('既存原本3件と新規原本の混在登録を原本の一括事前照会1文で確認する', async () => {
  const [first, second, third] = await createRecipes()
  const db = trackSelects(/\b(?:from|join)\s+"?recipes\b/i)
  const body = linkedInventory([{ recipeId: third.id }, { newRecipeTitle: '[E2E_TEST] new' }, { recipeId: first.id }, { recipeId: second.id }])
  const response = await post('inventory-items', body, db.DB)

  expect(response.status).toBe(201)
  const created = await response.json<{ linkedMenuEntries: { recipeTitle: string }[] }>()
  expect(created.linkedMenuEntries.map(({ recipeTitle }) => recipeTitle)).toEqual([third.title, '[E2E_TEST] new', first.title, second.title])
  expect(db.selects()).toBe(1)
  const replay = await post('inventory-items', body, db.DB)
  expect(replay.status).toBe(201)
  expect(await replay.json()).toEqual(created)
  expect(db.selects()).toBe(1)
})

it('他世帯の原本が混じると在庫・原本・献立・台帳を作成しない', async () => {
  const [own] = await createRecipes()
  const other = (await env.DB.prepare("INSERT INTO households(name,invite_code) VALUES('[E2E_TEST] other',?) RETURNING id")
    .bind(crypto.randomUUID()).first<{ id: number }>())!.id
  const [foreign] = await createRecipes(other)
  const response = await post('inventory-items', linkedInventory([
    { recipeId: own.id }, { newRecipeTitle: '[E2E_TEST] new' }, { recipeId: foreign.id },
  ]))

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(await linkedCounts()).toEqual({ inventories: 0, recipes: 3, links: 0, entries: 0, requests: 0, shopping: 0 })
})

function linkedCounts() {
  return env.DB.prepare(`SELECT
    (SELECT count(*) FROM inventory_items WHERE household_id=?1) AS inventories,
    (SELECT count(*) FROM recipes WHERE household_id=?1) AS recipes,
    (SELECT count(*) FROM inventory_menu_links WHERE household_id=?1) AS links,
    (SELECT count(*) FROM menu_entries WHERE household_id=?1) AS entries,
    (SELECT count(*) FROM menu_operation_requests WHERE household_id=?1) AS requests,
    (SELECT count(*) FROM shopping_list_items WHERE household_id=?1) AS shopping`).bind(householdId).first()
}

it('一括事前照会の後に原本が消えたら途中の登録や台帳をロールバックする', async () => {
  const [first, second] = await createRecipes()
  let removed = false
  const db = trackSelects(/\b(?:from|join)\s+"?recipes\b/i, async () => {
    await env.DB.prepare('DELETE FROM recipes WHERE id=?').bind(second.id).run()
    removed = true
  })
  const response = await post('inventory-items', linkedInventory([
    { recipeId: first.id }, { newRecipeTitle: '[E2E_TEST] new' }, { recipeId: second.id },
  ]), db.DB)

  expect(removed).toBe(true)
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'RESOURCE_CONFLICT' })
  expect(await linkedCounts()).toEqual({ inventories: 0, recipes: 2, links: 0, entries: 0, requests: 0, shopping: 0 })
})

it('旧購入は要求順に範囲外・他世帯・保護済み品目を拒否し、前の品目も更新しない', async () => {
  const other = (await env.DB.prepare("INSERT INTO households(name,invite_code) VALUES('[E2E_TEST] other',?) RETURNING id")
    .bind(crypto.randomUUID()).first<{ id: number }>())!.id
  const otherCategory = (await env.DB.prepare("INSERT INTO zaiko_categories(household_id,name) VALUES(?,'[E2E_TEST] other category') RETURNING id")
    .bind(other).first<{ id: number }>())!.id
  await env.DB.prepare(`INSERT INTO inventory_items(household_id,name,category_id,quantity_tenths,threshold_tenths)
    VALUES (?1,'[E2E_TEST] valid',?2,0,10), (?1,'[E2E_TEST] limit',?2,999999,0),
      (?1,'[E2E_TEST] planned',?2,0,10), (?3,'[E2E_TEST] foreign',?4,0,10)`)
    .bind(householdId, categoryId, other, otherCategory).run()
  await env.DB.prepare(`INSERT INTO shopping_list_items(household_id,inventory_item_id,is_manual,planned_quantity_explicit)
    SELECT household_id,id,1,name='[E2E_TEST] planned' FROM inventory_items WHERE household_id IN (?,?)`)
    .bind(householdId, other).run()
  const { results: entries } = await env.DB.prepare(`SELECT i.name, s.id FROM shopping_list_items s
    JOIN inventory_items i ON i.id=s.inventory_item_id WHERE s.household_id IN (?,?)`)
    .bind(householdId, other).all<{ id: number; name: string }>()
  const idsByName = new Map(entries.map(({ id, name }) => [name, id]))
  const [valid, overflow, planned, foreign] = ['valid', 'limit', 'planned', 'foreign']
    .map((name) => idsByName.get(`[E2E_TEST] ${name}`)!)

  for (const { order, status, code } of [
    { order: [overflow, foreign], status: 400, code: 'VALIDATION_ERROR' },
    { order: [foreign, overflow], status: 404, code: 'RESOURCE_NOT_FOUND' },
    { order: [planned, overflow], status: 409, code: 'RESOURCE_CONFLICT' },
  ]) {
    const response = await post('shopping-list-items/update', {
      items: [valid, ...order].map((id) => ({ id, purchasedQuantity: 1 })),
    })
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code })
  }
  expect(await env.DB.prepare(`SELECT i.quantity_tenths, s.purchase_revision FROM inventory_items i
    JOIN shopping_list_items s ON s.inventory_item_id=i.id WHERE s.id=?`).bind(valid).first())
    .toEqual({ quantity_tenths: 0, purchase_revision: 0 })
})
