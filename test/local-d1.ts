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

export const migrationNames = () => readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()

/** One migration file, in one transaction, as D1 applies it (a PRAGMA defer_foreign_keys lasts to its end). */
export function applyMigration(db: Database, name: string): void {
  applySql(db, name, readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'))
}

/**
 * Runs `sql` one statement at a time inside one transaction. Not one `db.run(sql)`: bun:sqlite then stops quietly at
 * a statement that fails while running (a NOT NULL or CHECK broken by a data migration's INSERT or UPDATE) unless it
 * is the last, so a migration that would fail on D1 passed every test (measured on bun 1.3.4 and 1.3.14; a statement
 * that fails to compile, such as a missing table, does throw). An error names the file and the statement.
 */
export function applySql(db: Database, name: string, sql: string): void {
  const statements = sqlStatements(sql)
  db.transaction(() => {
    statements.forEach((statement, i) => {
      try {
        db.run(statement)
      } catch (err) {
        throw new Error(`${name}, statement ${i + 1} of ${statements.length}: ${(err as Error).message}\n${statement}`)
      }
    })
  })()
}

/**
 * Splits SQL into its statements at the semicolons SQLite ends them at: not inside a quoted string or identifier
 * ('', "", ``, []), a -- or /* comment, a CASE ... END, or a CREATE TRIGGER's BEGIN ... END body. A piece holding
 * only comments is dropped. Each statement is run with `db.run`, so one wrongly joined to the next still runs whole.
 */
export function sqlStatements(sql: string): string[] {
  const out: string[] = []
  let start = 0
  let depth = 0 // open CASE, and BEGIN within a trigger
  let words: string[] = [] // the current statement's first words, to know a CREATE TRIGGER
  let hasCode = false
  let i = 0
  const close = (end: number) => {
    if (hasCode) out.push(sql.slice(start, end).trim())
    start = end
    depth = 0
    words = []
    hasCode = false
  }
  while (i < sql.length) {
    const c = sql[i]!
    const next = sql[i + 1]
    if (c === '-' && next === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? sql.length : nl + 1
    } else if (c === '/' && next === '*') {
      const endAt = sql.indexOf('*/', i + 2)
      i = endAt === -1 ? sql.length : endAt + 2
    } else if (c === "'" || c === '"' || c === '`' || c === '[') {
      const quote = c === '[' ? ']' : c
      let j = i + 1
      for (;;) {
        const k = sql.indexOf(quote, j)
        if (k === -1) { j = sql.length; break }
        if (quote !== ']' && sql[k + 1] === quote) { j = k + 2; continue }
        j = k + 1
        break
      }
      hasCode = true
      i = j
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j]!)) j++
      const word = sql.slice(i, j).toUpperCase()
      if (words.length < 4) words.push(word)
      const inTrigger = words[0] === 'CREATE' && (words[1] === 'TRIGGER' || words[2] === 'TRIGGER')
      if (word === 'CASE' || (word === 'BEGIN' && inTrigger)) depth++
      else if (word === 'END' && depth > 0) depth--
      hasCode = true
      i = j
    } else if (c === ';') {
      i++
      if (depth === 0) close(i)
    } else {
      if (!/\s/.test(c)) hasCode = true
      i++
    }
  }
  close(sql.length)
  return out
}

/** A migrated in-memory database, through the migration named `through` (all of them by default). */
export function openLocalD1(through?: string): { db: Database; d1: Db } {
  const db = new Database(':memory:', { strict: true })
  db.run('PRAGMA foreign_keys = ON')
  for (const name of migrationNames()) {
    if (through && name > through) break
    applyMigration(db, name)
  }
  return { db, d1: localD1(db) }
}
