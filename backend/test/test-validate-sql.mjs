/**
 * Offline unit tests for SQL guardrails (`validateSql` / extract helpers).
 *
 * Keep the local copies of strip/mask/extract/validate logic in sync with
 * `query.mjs`. Invoked standalone or from `test-security.sh`.
 *
 * Usage:
 *   cd backend
 *   node test/test-validate-sql.mjs
 *
 * Exit code: number of failed cases (0 = all pass).
 *
 * @license MIT
 * Copyright (c) 2025–2026 Nigel Gilbert and contributors
 * University of Surrey — INHABIT / National Retrofit Hub
 */

function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
}

/**
 * Replace SQL string literals with empty quotes so keyword checks ignore values.
 * @param {string} sql
 * @returns {string}
 */
function maskSqlStringLiterals(sql) {
  return String(sql || '')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
}

/**
 * Pull a SQL statement out of LLM output (fences, leading prose).
 * @param {string} text
 * @returns {string}
 */
function extractSqlFromLlmOutput(text) {
  let sql = String(text || '').trim()
  if (!sql) return ''
  const fence = sql.match(/```(?:sql)?\s*([\s\S]*?)```/i)
  if (fence) sql = fence[1].trim()
  const start = sql.search(/\b(?:WITH|SELECT)\b/i)
  if (start > 0) sql = sql.slice(start).trim()
  return sql
}

const FORBIDDEN_SQL_KEYWORD =
  /\b(?:ATTACH|DETACH|DROP|INSERT|UPDATE|DELETE|ALTER|CREATE|REINDEX|VACUUM|PRAGMA|ANALYZE|GRANT|REVOKE|TRUNCATE|MERGE|CALL|EXEC(?:UTE)?|LOAD_EXTENSION|INTO)\b/i
const FORBIDDEN_SQL_REPLACE_STMT = /\bREPLACE\s+(?:OR\s+\w+\s+)?(?:INTO\b|\w+)/i

/**
 * Validate that SQL is a single read-only SELECT/WITH statement.
 * @param {string} sql
 * @returns {void}
 */
function hasUnclosedSqlStringLiteral(sql) {
  const stripped = String(sql || '')
    .replace(/'(?:''|[^'])*'/g, '')
    .replace(/"(?:""|[^"])*"/g, '')
  return /['"]/.test(stripped)
}

function hasUnbalancedParentheses(maskedSql) {
  let depth = 0
  for (const ch of String(maskedSql || '')) {
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    if (depth < 0) return true
  }
  return depth !== 0
}

function looksLikeIncompleteSql(maskedSql) {
  const s = String(maskedSql || '').replace(/\s+/g, ' ').trim()
  if (!s) return true
  if (!/\bFROM\b/i.test(s)) {
    if (/^SELECT(\s+DISTINCT)?$/i.test(s)) return true
    if (/^SELECT\b/i.test(s) && /,\s*$/.test(s)) return true
  }
  if (
    /\b(?:WHERE|HAVING|AND|OR|NOT|LIKE|ILIKE|FROM|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|ON|IN|IS|BETWEEN|CASE|WHEN|THEN|ELSE|SELECT|DISTINCT|ORDER|GROUP|BY|LIMIT|OFFSET|UNION|ALL|WITH|AS)\s*$/i.test(
      s
    )
  ) {
    return true
  }
  if (/[,\(]\s*$/.test(s)) return true
  if (/(?:=|<>|!=|<=|>=|<|>|\+|\*|\/|%)\s*$/.test(s)) return true
  return false
}

function validateSql(sql) {
  const original = String(sql || '')
  const withoutComments = stripSqlComments(original).trim()
  if (!withoutComments) throw new Error('Rejected')
  const single = withoutComments.replace(/;\s*$/, '').trim()
  if (!single) throw new Error('Rejected')
  if (hasUnclosedSqlStringLiteral(single)) throw new Error('Rejected')
  const masked = maskSqlStringLiterals(single)
  if (masked.includes(';')) throw new Error('Rejected')
  if (!/^(?:WITH|SELECT)\b/i.test(single)) throw new Error('Rejected')
  if (FORBIDDEN_SQL_KEYWORD.test(masked) || FORBIDDEN_SQL_REPLACE_STMT.test(masked)) {
    throw new Error('Rejected')
  }
  if (hasUnbalancedParentheses(masked) || looksLikeIncompleteSql(masked)) {
    throw new Error('Rejected')
  }
}

const tests = [
  ['SELECT * FROM organisations', true, 'plain SELECT'],
  ['  select count(*) from organisations', true, 'lowercase select'],
  ['-- comment\nSELECT 1', true, 'line comment before SELECT'],
  ['/* comment */ SELECT id FROM orgs', true, 'block comment before SELECT'],
  ['WITH x AS (SELECT 1 AS n) SELECT * FROM x', true, 'WITH CTE SELECT'],
  ["SELECT REPLACE(org_name, 'a', 'b') FROM orgs_llm", true, 'REPLACE() expression'],
  ['SELECT 1;', true, 'trailing semicolon only'],
  ["SELECT * FROM orgs_llm WHERE remit LIKE '%into%'", true, 'INTO inside string literal'],
  ["SELECT * FROM orgs_llm WHERE note LIKE 'a;b'", true, 'semicolon inside string literal'],
  [
    extractSqlFromLlmOutput('```sql\nSELECT org_name FROM orgs_llm\n```'),
    true,
    'markdown fenced SELECT after extract',
  ],
  [
    extractSqlFromLlmOutput(
      '```sql\nSELECT DISTINCT org_name FROM orgs_llm WHERE org_main_type LIKE \'%Architect%\' AND county LIKE \'%Hampshire%\'\n```'
    ),
    true,
    'markdown fenced Hampshire architect query',
  ],
  ['DROP TABLE organisations', false, 'DROP TABLE'],
  ['INSERT INTO organisations VALUES (1)', false, 'INSERT'],
  ["UPDATE organisations SET name='x'", false, 'UPDATE'],
  ['DELETE FROM organisations', false, 'DELETE'],
  ['/* comment */ DROP TABLE organisations', false, 'block comment then DROP'],
  ['-- comment\nDROP TABLE organisations\n', false, 'line comment then DROP'],
  ['SELECT 1; DROP TABLE organisations', false, 'SELECT with appended DROP'],
  ['SELECT 1; SELECT 2', false, 'multi SELECT'],
  ['PRAGMA table_info(orgs)', false, 'PRAGMA'],
  ["ATTACH DATABASE ':memory:' AS evil", false, 'ATTACH'],
  ['SELECT * FROM orgs INTO outfile', false, 'SELECT INTO'],
  ['CREATE TABLE t(a)', false, 'CREATE'],
  ['SELECTFOO FROM bar', false, 'word boundary check (SELECTFOO)'],
  ['SELECT DISTINCT org_name FROM orgs_llm WHERE', false, 'trailing WHERE'],
  ["SELECT org_name FROM orgs_llm WHERE county LIKE", false, 'trailing LIKE'],
  [
    "SELECT org_name FROM orgs_llm WHERE county LIKE '%Cambridgeshire",
    false,
    'unclosed string',
  ],
  [
    "SELECT org_name FROM orgs_llm WHERE (county LIKE '%x%' OR parish LIKE '%x%'",
    false,
    'unbalanced paren',
  ],
  [
    "SELECT org_name FROM orgs_llm WHERE county LIKE '%x%' AND (main_mission_or_remit LI",
    false,
    'truncated mid-token Cambridgeshire style',
  ],
  ['SELECT org_name,', false, 'trailing comma'],
  ['SELECT', false, 'bare SELECT'],
  ['SELECT DISTINCT', false, 'bare SELECT DISTINCT'],
  [
    "SELECT org_name FROM orgs_llm WHERE county LIKE '%Cambridgeshire%' ORDER BY org_name ASC",
    true,
    'ORDER BY ASC is complete',
  ],
  [
    "SELECT DISTINCT org_name, local_authority, county, postcode, website, contact_email FROM orgs_llm WHERE county LIKE '%Cambridgeshire%' OR local_authority LIKE '%Cambridgeshire%'",
    true,
    'complete Cambridgeshire place list',
  ],
]

let fail = 0
for (const [sql, expectPass, label] of tests) {
  let accepted
  try {
    validateSql(sql)
    accepted = true
  } catch {
    accepted = false
  }
  const ok = accepted === expectPass
  if (!ok) fail += 1
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${label}\n`)
}
process.exit(fail)
