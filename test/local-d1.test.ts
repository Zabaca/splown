// The harness builds every test's database from migrations/ (ADR 0011: forward only, on friends' posts), so it must
// fail where D1 would: a statement that breaks a constraint part way through a file fails the file, whichever
// statement it is.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { applySql, migrationNames, sqlStatements } from './local-d1'

const fresh = () => {
  const db = new Database(':memory:', { strict: true })
  db.run('PRAGMA foreign_keys = ON')
  return db
}
const tables = (db: Database) =>
  db.query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all().map((r: any) => r.name)

describe('applySql', () => {
  test('a constraint broken by a statement before the last fails the migration and leaves nothing behind', () => {
    const db = fresh()
    const sql = `CREATE TABLE a (x TEXT NOT NULL);
INSERT INTO a (x) VALUES (NULL);
CREATE TABLE b (y TEXT);`
    expect(() => applySql(db, '0099_bad.sql', sql)).toThrow(/0099_bad\.sql, statement 2 of 3: NOT NULL constraint failed: a\.x/)
    expect(tables(db)).toEqual([])
  })

  test('a foreign key broken mid-file fails it too', () => {
    const db = fresh()
    const sql = `CREATE TABLE p (id INTEGER PRIMARY KEY);
CREATE TABLE c (p_id INTEGER NOT NULL REFERENCES p(id));
INSERT INTO c (p_id) VALUES (7);
CREATE TABLE z (q TEXT);`
    expect(() => applySql(db, 'fk.sql', sql)).toThrow(/statement 3 of 4: FOREIGN KEY constraint failed/)
  })

  test('a good file applies every statement', () => {
    const db = fresh()
    applySql(db, 'ok.sql', `CREATE TABLE a (x TEXT); -- one; still a comment
INSERT INTO a VALUES ('semi;colon');
CREATE TABLE b (y TEXT);`)
    expect(tables(db)).toEqual(['a', 'b'])
    expect(db.query('SELECT x FROM a').all()).toEqual([{ x: 'semi;colon' }])
  })
})

describe('sqlStatements', () => {
  test('ends statements only at semicolons outside strings, identifiers and comments', () => {
    const sql = `-- a comment; with a semicolon
CREATE TABLE "we;ird" (x TEXT DEFAULT 'it''s; fine', [y;z] TEXT, \`w;v\` TEXT); /* block; comment */
INSERT INTO "we;ird" (x) VALUES ('a');
-- trailing comment only`
    expect(sqlStatements(sql)).toEqual([
      `-- a comment; with a semicolon
CREATE TABLE "we;ird" (x TEXT DEFAULT 'it''s; fine', [y;z] TEXT, \`w;v\` TEXT);`,
      `/* block; comment */
INSERT INTO "we;ird" (x) VALUES ('a');`,
    ])
  })

  test('keeps a trigger body, CASE included, in one statement', () => {
    const sql = `CREATE TABLE t (x INTEGER, y TEXT);
CREATE TEMP TRIGGER t_ai AFTER INSERT ON t BEGIN
  UPDATE t SET y = CASE WHEN NEW.x > 0 THEN 'pos' ELSE 'neg' END WHERE rowid = NEW.rowid;
  SELECT 1;
END;
INSERT INTO t (x) VALUES (CASE WHEN 1 THEN 2 END);`
    const parts = sqlStatements(sql)
    expect(parts).toHaveLength(3)
    expect(parts[1]).toStartWith('CREATE TEMP TRIGGER')
    expect(parts[1]).toEndWith('END;')
    const db = fresh()
    applySql(db, 'trigger.sql', sql)
    expect(db.query('SELECT x, y FROM t').all()).toEqual([{ x: 2, y: 'pos' }])
  })

  test('every real migration splits into statements that together are the whole file', () => {
    for (const name of migrationNames()) {
      const sql = readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')
      const parts = sqlStatements(sql)
      expect(parts.length).toBeGreaterThan(0)
      const squash = (s: string) => s.replace(/\s+/g, '')
      // Dropped pieces are only comments and whitespace, at the end of the file.
      expect(squash(sql).startsWith(squash(parts.join('')))).toBe(true)
      for (const p of parts) expect(p.endsWith(';') || p === parts.at(-1)).toBe(true)
    }
  })
})
