import { and, eq, inArray } from 'drizzle-orm'
import type { drizzle } from 'drizzle-orm/d1'
import { externalPersons, householdMembers } from '../db/schema'

export interface PreparedSplit {
  debtorUserId: number | null
  debtorExternalId: number | null
  newExternalName: string | null
  splitInputType: 'ratio' | 'amount'
  splitRatio: number
  amountDue: number
}

export async function validateExistingSplitTargets(
  db: ReturnType<typeof drizzle>,
  householdId: number,
  rows: readonly Pick<PreparedSplit, 'debtorUserId' | 'debtorExternalId'>[],
): Promise<boolean> {
  const memberIds = rows.flatMap(({ debtorUserId }) => debtorUserId === null ? [] : [debtorUserId])
  if (memberIds.length > 0) {
    const members = await db
      .select({ userId: householdMembers.userId })
      .from(householdMembers)
      .where(and(eq(householdMembers.householdId, householdId), inArray(householdMembers.userId, memberIds)))
      .all()
    if (members.length !== memberIds.length) return false
  }

  const externalIds = rows.flatMap(({ debtorExternalId }) => debtorExternalId === null ? [] : [debtorExternalId])
  if (externalIds.length === 0) return true

  const people = await db
    .select({ id: externalPersons.id })
    .from(externalPersons)
    .where(and(eq(externalPersons.householdId, householdId), inArray(externalPersons.id, externalIds)))
    .all()
  return people.length === externalIds.length
}

export async function resolveNewExternalSplitTargets(
  db: D1Database,
  householdId: number,
  rows: PreparedSplit[],
): Promise<PreparedSplit[]> {
  const names = rows.flatMap(({ newExternalName }) => newExternalName === null ? [] : [newExternalName])
  if (names.length === 0) return rows

  const created = await db.batch<{ id: number }>(names.map((name) =>
    db.prepare('INSERT INTO external_persons (household_id, name) VALUES (?, ?) RETURNING id').bind(householdId, name),
  ))
  // D1バッチの結果は文の順番と一致する。
  const externalIdByName = new Map(names.map((name, index) => [name, created[index].results[0].id]))
  return rows.map((row) => ({
    ...row,
    debtorExternalId: row.newExternalName === null ? row.debtorExternalId : externalIdByName.get(row.newExternalName)!,
  }))
}
