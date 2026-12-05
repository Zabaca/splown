/**
 * A D1 stand-in over bun:sqlite, for the tests (the shape of packages/tab/test/local-d1.ts). It applies the SAME
 * migration files the deployed database is built from, so a test that passes ran against the real schema, CHECK
 * constraints and unique indexes included. Foreign keys are ON, as in D1, and a batch is one transaction.
 */
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import type { BatchItem, Db, Stmt } from '../src/db'

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url)

type Exec = Stmt & { exec(): BatchItem }

export function localD1(db: Database): Db {
  const statement = (sql: string, values: unknown[]): Exec => {
    const params = values as Array<string | number | null>
    const exec = (): BatchItem => {
      const q = db.query(sql)
      if (q.columnNames.length > 0) return { results: q.all(...params) }
      const r = q.run(...params)
      return { results: [], meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }
    }
    return {
      bind: (...next) => statement(sql, next),
      run: async () => exec(),
      all: async <T,>() => ({ results: (exec().results ?? []) as T[] }),
      first: async <T,>() => ((exec().results ?? [])[0] as T | undefined) ?? null,
      exec,
    }
  }
  return {
    prepare: (sql) => statement(sql, []),
    batch: async (stmts) => db.transaction(() => stmts.map((s) => (s as Exec).exec()))(),
  }
}

/** A migrated in-memory database. */
export function openLocalD1(): { db: Database; d1: Db } {
  const db = new Database(':memory:', { strict: true })
  db.run('PRAGMA foreign_keys = ON')
  for (const name of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    db.run(readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'))
  }
  return { db, d1: localD1(db) }
}
