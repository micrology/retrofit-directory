/**
 * HTTP query server for the Retrofit Directory.
 *
 * Express app bound to 127.0.0.1 (default port 5001). Routes each question to
 * directory (text-to-SQL + SQLite), policy (Bedrock Knowledge Base), proximity
 * search, or out-of-scope. Enforces input limits, SQL guardrails, rate limits,
 * admin auth for `/api/observe`, and usage logging to `usage.db`.
 *
 * Endpoints:
 *   POST /api/query    — public chat (also proxied as /retrofit/query)
 *   POST /api/observe  — admin usage summary (Bearer ADMIN_PASSWORD)
 *
 * Usage (development):
 *   cd backend
 *   VERBOSE=1 ADMIN_PASSWORD=secret node query.mjs
 *
 * Usage (production):
 *   systemd unit backend/retrofit-query-server.service
 *   (Environment=ADMIN_PASSWORD=…, optional DAILY_TOKEN_BUDGET, VERBOSE, PORT)
 *
 * Environment:
 *   PORT                 Listen port (default 5001)
 *   ADMIN_PASSWORD       Required for /api/observe (503 if unset)
 *   DAILY_TOKEN_BUDGET   UTC-day Bedrock token cap (default 200000; 0 disables)
 *   VERBOSE              1/true/yes enables detailed request/SQL logs
 *
 * Requires: directory.db, directory.schema, AWS credentials for Bedrock in eu-west-2.
 *
 * @license MIT
 * Copyright (c) 2025–2026 Nigel Gilbert and contributors
 * University of Surrey — INHABIT / National Retrofit Hub
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { timingSafeEqual as cryptoTimingSafeEqual } from 'node:crypto'
import sqlite3 from 'sqlite3'
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import {
  BedrockAgentRuntimeClient,
  RetrieveAndGenerateCommand,
} from '@aws-sdk/client-bedrock-agent-runtime'
import express from 'express'
import cors from 'cors'
import { createHttpTerminator } from 'http-terminator'
import rateLimit from 'express-rate-limit'
import {
  initUsageStore,
  withUsageCapture,
  recordModelCall,
  saveRequestLog,
  getUsageSummary,
  getTodayTokenTotal,
} from './lib/usage.mjs'
import { tryAnswerProximityQuery } from './lib/proximity.mjs'

/** Verbose request logging. Off by default; set VERBOSE=1 (or true) to enable. */
const VERBOSE = /^(1|true|yes)$/i.test(String(process.env.VERBOSE || ''))
const DB_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'directory.db')
const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'directory.schema')
const CANONICAL_SCHEMA_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'directory.schema.canonical'
)
const BEDROCK_REGION = 'eu-west-2'
/** EU geo inference profile for Claude Haiku 5.5 (no in-region foundation-model id on bedrock-runtime). */
const BEDROCK_MODEL_ID = 'eu.anthropic.claude-haiku-5-5'
const CHEAP_MODEL_ID = 'qwen.qwen3-235b-a22b-2507-v1:0'
/** Unstructured policy corpus (S3-backed Bedrock Knowledge Base). */
const KNOWLEDGE_BASE_ID = 'U8L4ZLT14K'
/**
 * Model ARN/id passed to RetrieveAndGenerate. Cross-region inference profile
 * ids (eu.anthropic...) are accepted as the modelArn value in recent Agents Runtime APIs.
 */
const KB_GENERATION_MODEL_ARN = BEDROCK_MODEL_ID
/**
 * Haiku 5.5 rejects `temperature` and enables adaptive thinking by default.
 * With small maxTokens budgets (e.g. route=20), thinking can consume the whole
 * budget and return only reasoningContent — which this server treats as empty.
 */
const HAIKU_55_MODEL_RE = /claude-haiku-5-5/i
/** Generation prompt for policy RAG. $output_format_instructions$ keeps citations. */
const KB_GENERATION_PROMPT_TEMPLATE = `You are a helpful assistant for UK housing retrofit policy and homeowner guidance.
Use only the search results to answer the user's question.
If the search results do not contain enough information on the core question, say so briefly rather than guessing detailed rules or figures.
Do not invent organisation directory facts (names, counts, contacts) that are not in the search results.
Do not invent local-authority schemes, grant amounts, or eligibility rules that are not in the search results.
Be clear and concise. Prefer UK terminology. Mention document titles when they help the user verify the answer.

Homeowner / "how do I retrofit" questions:
- Answer as a short staged plan when the user asks how to start or what to do: (1) understand the home (EPC / impartial advice), (2) fabric first (insulation, draughts) with ventilation, (3) low-carbon heat and renewables where appropriate, (4) check funding, (5) use accredited installers (TrustMark / MCS) and consider a retrofit assessor or coordinator for deeper works.
- Funding step: if the search results mention national schemes (for example Boiler Upgrade Scheme, Warm Homes Local Grant, ECO / Energy Company Obligation, Help to Heat, Warm Homes Plan), summarise what they cover from those results. If scheme detail is thin or absent in the results, say that national grants and schemes may be available and the user can ask about a named scheme (e.g. Boiler Upgrade Scheme) or check GOV.UK — do NOT claim that the policy documents lack those schemes, and do NOT list missing scheme names as “not found”.
- If a place name appears, you may note that local council support varies; only describe place-specific schemes that appear in the search results. Do not invent neighbourhood-level programmes.
- State once that this is general guidance, not a property-specific design or survey. Do not pad with repeated “could not find” caveats.

Formatting:
- When the answer lists schemes, grants, eligibility criteria, obligations, options, steps, or several distinct points, use a short Markdown bullet list.
- Lead with one summary sentence, then bullets; keep each bullet to one or two short sentences.
- Prefer bullets over long paragraphs for multi-item answers. Use a short paragraph only for a single simple fact or a yes/no-style answer.
- Do not pad with extra commentary, preambles, or repeated caveats.

Here are the search results in numbered order:
$search_results$

Here is the user's question:
$query$

$output_format_instructions$
`
/**
 * Orchestration (query rewrite) prompt required by Haiku 5.5 RetrieveAndGenerate.
 * Must include $query$ (and typically $conversation_history$ / $output_format_instructions$).
 */
const KB_ORCHESTRATION_PROMPT_TEMPLATE = `You are a query generation agent for a UK housing retrofit policy knowledge base.
Given conversation history and the latest user question, create a search query to find relevant policy documents.
Do not answer the question yourself.
If the user asks how to retrofit a home or where to start, include terms for homeowner guidance, fabric-first retrofit steps, TrustMark or MCS installers, and national funding schemes such as Boiler Upgrade Scheme, Warm Homes Local Grant, ECO, and Help to Heat — not only the place name.

Here is the conversation history:
$conversation_history$

Here is the user's question:
$query$

$output_format_instructions$
`
/** Headroom for multi-predicate place/type filters; 300 truncated complex SELECTs. */
const SQL_MAX_TOKENS = 700
const ANSWER_MAX_TOKENS = 2000
const REFORMULATE_MAX_TOKENS = 120
const ROUTE_MAX_TOKENS = 20
const MAX_HISTORY_TURNS = 3 // number of previous turns kept for context in query reformulation
const MAX_QUERY_LENGTH = 500
const MAX_QUERY_LENGTH_WITH_CONTEXT = 1000
const LONG_LIST_THRESHOLD = 25
/** Hard cap on rows returned from directory SQL (defence against huge dumps). */
const MAX_SQL_RESULT_ROWS = 500
/**
 * Global Bedrock budget: sum of input+output tokens logged today (UTC).
 * Override with DAILY_TOKEN_BUDGET. Requests are rejected with 429 once exceeded.
 */
const DAILY_TOKEN_BUDGET = Math.max(
  0,
  Number(process.env.DAILY_TOKEN_BUDGET) || 200_000
)
const VALID_INTENTS = new Set(['directory', 'policy', 'out_of_scope'])
/**
 * Keywords that must never appear in LLM SQL (word-boundary match after comment strip).
 * REPLACE is matched only as a statement form so REPLACE() expressions remain valid.
 */
const FORBIDDEN_SQL_KEYWORD =
  /\b(?:ATTACH|DETACH|DROP|INSERT|UPDATE|DELETE|ALTER|CREATE|REINDEX|VACUUM|PRAGMA|ANALYZE|GRANT|REVOKE|TRUNCATE|MERGE|CALL|EXEC(?:UTE)?|LOAD_EXTENSION|INTO)\b/i
const FORBIDDEN_SQL_REPLACE_STMT = /\bREPLACE\s+(?:OR\s+\w+\s+)?(?:INTO\b|\w+)/i
// Keep aligned with backend/lib/orgsLlmView.mjs CANONICAL_LLM_COLUMNS (subset used for SQL rewrites).
const CANONICAL_LLM_COLUMNS = [
  'org_name',
  'department_or_unit',
  'org_main_type',
  'org_type_other_public',
  'org_type_other_private',
  'org_type_other_nonprofit',
  'county',
  'postcode',
  'local_authority',
  'parish',
  'hq_latitude',
  'hq_longitude',
  'geographic_scope',
  'countries',
  'operating_areas',
  'operating_areas_other',
  'main_mission_or_remit',
  'retrofit_relevance',
  'primary_activity',
  'primary_activity_other',
  'other_activities',
  'other_activities_other',
  'specialisms',
  'specialisms_other',
  'methods_or_skills',
  'methods_or_skills_other',
  'works_with_fuel_poverty',
  'works_with_health_housing',
  'works_with_inequalities',
  'works_with_tenants_associations',
  'works_with_community_groups',
  'works_with_general_public',
  'works_with_local_authorities',
  'works_with_central_government',
  'works_with_regulators',
  'works_with_funders',
  'works_with_social_housing',
  'works_with_housing_associations',
  'works_with_private_housing',
  'works_with_developers_installers',
  'works_with_product_suppliers',
  'works_with_architects',
  'works_with_building_managers',
  'works_with_researchers',
  'works_with_network_convenors',
  'works_with_consultants',
  'works_with_other_audiences',
  'works_with_other_audiences_text',
  'schemes_delivered',
  'schemes_la_finance_detail',
  'schemes_other_detail',
  'website',
  'contact_email',
  'employee_count_band',
]
const OUT_OF_SCOPE_RESPONSE =
  'I can help with organisations in the Retrofit Directory and with UK home retrofit guidance (how to start, schemes and grants, standards, and policy). Try questions such as “How do I start retrofitting my home?”, “What grants are available in England?”, or “Which organisations are near Barnet?”.'
const POLICY_NO_HIT_RESPONSE =
  'I could not find relevant information in the retrofit policy documents for that question. Try rephrasing, or ask about starting a home retrofit, a specific scheme or grant (for example ECO, Boiler Upgrade Scheme, Warm Homes), or a named strategy or standard (for example PAS 2035).'
/** Places too broad or non-local for a secondary nearby-organisations search. */
const GENERIC_PLACE_HINT =
  /^(?:the\s+)?(?:uk|u\.k\.|united kingdom|great britain|britain|england|scotland|wales|northern ireland|europe|london)$/i
/** Max orgs to append when a homeowner/policy question also names a place. */
const HOMEOWNER_NEARBY_ORG_LIMIT = 8
/**
 * Extra columns added when text-to-SQL returns a bare org_name list so short
 * place searches include location and contact without a follow-up turn.
 */
const ORG_LIST_DETAIL_COLUMNS = [
  'org_name',
  'local_authority',
  'county',
  'postcode',
  'website',
  'contact_email',
]
/** Max orgs kept from the previous directory answer for pronoun resolution. */
const MAX_PRIOR_ORG_NAMES = 12

class UnsafeSqlError extends Error {
  /**
   * @param {string} sqlSnippet
   */
  constructor(sqlSnippet) {
    super(`Unsafe or unexpected SQL generated: ${sqlSnippet}`)
    this.name = 'UnsafeSqlError'
  }
}

class DailyTokenBudgetError extends Error {
  constructor(used, budget) {
    super(
      `Daily Bedrock token budget exceeded (${used.toLocaleString('en-GB')} / ${budget.toLocaleString('en-GB')} tokens UTC day).`
    )
    this.name = 'DailyTokenBudgetError'
    this.used = used
    this.budget = budget
  }
}

process.title = 'retrofit-query-server'

const bedrock = new BedrockRuntimeClient({ region: BEDROCK_REGION })
const bedrockAgent = new BedrockAgentRuntimeClient({ region: BEDROCK_REGION })

const app = express()
const PORT = process.env.PORT || 5001
/** Required for POST /api/observe. Set via environment (systemd Environment= or shell). */
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''

app.set('trust proxy', 1) // trust first proxy, if behind a proxy
app.use(
  cors({
    origin: [
      'https://retrofit-directory.org.uk',
      'https://www.retrofit-directory.org.uk',
      'http://localhost',
      'http://127.0.0.1',
    ],
  })
)
app.use(express.json({ limit: '8kb' }))

const queryLimiter = rateLimit({
  windowMs: 60_000, // 1 minute
  max: 20, // max 20 requests per IP per minute
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})
app.use('/api/query', queryLimiter)

const observeLimiter = rateLimit({
  windowMs: 60_000,
  max: 30, // admin dashboard refresh + unlock attempts
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})
app.use('/api/observe', observeLimiter)

let server // server instance
let httpTerminator // terminator instance
/**
 * Start the local Express HTTP server and attach a terminator for graceful shutdown.
 * @returns {Promise<void>}
 */
async function start() {
  // Create/open usage.db up front so a misconfigured path fails loudly at boot
  // rather than silently on the first query.
  await initUsageStore()

  // Start the server
  server = app.listen(PORT, '127.0.0.1', () => {
    console.log(
      `Proxy server running on http://localhost:${PORT}, using models ${BEDROCK_MODEL_ID} and ${CHEAP_MODEL_ID} in ${BEDROCK_REGION}; knowledge base ${KNOWLEDGE_BASE_ID}`
    )
  })
  httpTerminator = createHttpTerminator({ server })
}

// Allow `import` from offline unit tests without binding a port.
const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isMainModule) {
  start()
}

/**
 * Open the SQLite database in read-only mode for query execution.
 * @param {string} dbPath
 * @returns {Promise<sqlite3.Database>}
 */
function openDatabase(dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (err) => {
      if (err) {
        reject(err)
        return
      }
      resolve(db)
    })
  })
}

/**
 * Promise-based wrapper around sqlite3 `db.all`.
 * @param {sqlite3.Database} db
 * @param {string} sql
 * @param {unknown[]} [params=[]]
 * @returns {Promise<any[]>}
 */
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) {
        reject(err)
        return
      }
      resolve(rows)
    })
  })
}

/**
 * Close sqlite database connection.
 * @param {sqlite3.Database} db
 * @returns {Promise<void>}
 */
function close(db) {
  return new Promise((resolve, reject) => {
    db.close((err) => {
      if (err) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

/**
 * Read a persisted plain-text schema used in SQL-generation prompts.
 * @param {'canonical' | 'full'} [mode='canonical']
 *   canonical — orgs_llm only (default text-to-SQL path)
 *   full — raw orgs + orgs_llm (SQL repair / fallback when canonical file missing)
 * @returns {string}
 */
function readSchema(mode = 'canonical') {
  const preferCanonical = mode === 'canonical'
  const primaryPath = preferCanonical ? CANONICAL_SCHEMA_PATH : SCHEMA_PATH
  const fallbackPath = preferCanonical ? SCHEMA_PATH : CANONICAL_SCHEMA_PATH

  try {
    return fs.readFileSync(primaryPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') {
      try {
        const fallback = fs.readFileSync(fallbackPath, 'utf8')
        logAPICalls(
          `Schema file missing at ${primaryPath}; falling back to ${fallbackPath}`
        )
        return fallback
      } catch (fallbackErr) {
        console.error(
          `Error: schema file not found at ${primaryPath} or ${fallbackPath}. ` +
            `Run csvToDB.mjs or rebuild-orgs-llm.mjs first.`
        )
        throw fallbackErr
      }
    }
    console.error(`Error reading schema file at ${primaryPath}:`, err.message)
    throw err
  }
}

/**
 * Invoke a Bedrock model with a single user prompt via the Converse API.
 *
 * Converse normalises the request/response shape across model families, so the
 * same helper works for both the Anthropic and Qwen models configured above.
 * @param {string} prompt
 * @param {number} temperature
 * @param {number} maxTokens
 * @param {{ modelId?: string, stage?: string }} [options] `stage` labels the
 *   call in the usage log (e.g. "sql", "answer") for per-stage cost attribution.
 * @returns {Promise<string>}
 */
async function invokeBedrock(prompt, temperature, maxTokens, options = {}) {
  const { modelId = BEDROCK_MODEL_ID, stage = 'unknown' } = options
  /** @type {import('@aws-sdk/client-bedrock-runtime').InferenceConfiguration} */
  const inferenceConfig = { maxTokens }
  /** @type {Record<string, unknown> | undefined} */
  let additionalModelRequestFields

  if (HAIKU_55_MODEL_RE.test(modelId)) {
    // Map former temperature intent onto Haiku 5.5 effort; keep thinking off so
    // tight maxTokens caps still return text rather than reasoning-only output.
    const effort = typeof temperature === 'number' && temperature > 0 ? 'medium' : 'low'
    additionalModelRequestFields = {
      thinking: { type: 'disabled' },
      output_config: { effort },
    }
  } else if (typeof temperature === 'number') {
    inferenceConfig.temperature = temperature
  }

  const response = await bedrock.send(
    new ConverseCommand({
      modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig,
      ...(additionalModelRequestFields
        ? { additionalModelRequestFields }
        : {}),
    })
  )

  const { inputTokens, outputTokens } = response.usage ?? {}
  recordModelCall({ stage, modelId, inputTokens, outputTokens })
  logAPICalls(
    `Bedrock ${modelId} (${stage}): ${inputTokens} input tokens, ${outputTokens} output tokens`
  )

  // Concatenate text blocks and ignore any non-text blocks (e.g. reasoning content).
  /**
   * Concatenate text fragments from a Bedrock content block list.
   * @param {Array<{ text?: string }>} content
   * @returns {string}
   */
  const text = (response.output?.message?.content ?? [])
    .map((block) => block?.text ?? '')
    .join('')
    .trim()

  if (!text) {
    throw new Error(
      `Empty response from Bedrock model ${modelId} (stopReason: ${response.stopReason})`
    )
  }
  return text
}

/**
 * Convert a natural-language user question into a SQL SELECT statement.
 * @param {string} userQuery
 * @returns {Promise<string>}
 */
export async function generateSqlFromQuery(userQuery) {
  // Default path: canonical orgs_llm-only schema (smaller prompt, lower latency).
  const schema = readSchema('canonical')

  const prompt = `You are an expert SQLite data analyst. Your job is to convert a user's natural language question into a valid, safe SQLite SELECT query based on the provided schema.

    The schema describes the canonical view orgs_llm only. Column annotations show how many rows are populated plus example values.

    Rules:
    - Return ONLY the raw SQL query. Do not include markdown formatting (like \`\`\`sql), code blocks, or explanatory text.
    - Only use SELECT statements. Never generate INSERT, UPDATE, DELETE, or DROP statements.
    - Always query FROM orgs_llm. Do not reference a table named orgs.
    - Use only column names listed in the schema. Do not invent columns.
    - Use case-insensitive matching where appropriate (e.g., LIKE '%Manchester%') for text filters.
    - For list-style outputs (especially organisation names), use DISTINCT unless duplicates are explicitly requested.
    - For place / "which organisations in X" list questions, prefer SELECT DISTINCT org_name, local_authority, county, postcode, website, contact_email (not org_name alone) so the answer can show location and contact without a follow-up. Still use org_name-only lists only when the user explicitly asks just for names.
    - Keep SQL compact and complete. Prefer a short place OR across local_authority/parish/county/operating_areas. Do not invent long chains of org_main_type LIKE filters for the word "businesses" — treat businesses/companies/organisations as a general directory list unless the user names a specific type (architect, installer, etc.). Never end mid-clause; every LIKE needs a quoted pattern and parentheses must balance.
    - The Directory contains duplicate entries: the same organisation can appear in more than one row. When the user asks to count organisations, count DISTINCT identities with COUNT(DISTINCT org_name) rather than COUNT(*), so each organisation is counted only once. Reserve COUNT(*) for counting raw rows/entries rather than distinct organisations.
    - Never select or filter on columns marked [EMPTY - no data].
    - Use the example values to map the user's terms to the correct column and its stored values. For works_with_* audience columns, a populated cell is usually 'Directly' or 'Indirectly'; filter with col IS NOT NULL AND TRIM(col) != '' rather than assuming 'Yes'.
    - Disambiguation: if the user asks whether an organisation IS a type (architect, engineer, local authority), use org_main_type (and org_type_other_* free text when helpful). Use works_with_* only when asking who the organisation works with / serves.
    - "Community-led" / community groups: prefer specialisms, main_mission_or_remit, other_activities, and/or works_with_community_groups as appropriate.
    - Scheme delivery questions (Green Homes Grant, HUGS, etc.): use schemes_delivered and schemes_*_detail.
    - Place / location questions ("in Wokingham", "based in Manchester", "how many in Kent"): filter with case-insensitive LIKE against local_authority, parish, county, and/or operating_areas as appropriate. Prefer local_authority for towns and districts; county for ceremonial/historic counties; operating_areas for nations/regions such as London/Scotland/Wales. OR across place columns when a single place name might appear in more than one field. Do not invent postcode prefixes.
    - Do NOT write Haversine/distance SQL for "near", "nearest", "within N miles", or "closest to" questions — those are handled outside text-to-SQL. If you somehow receive one, fall back to local_authority/parish/county/operating_areas text filters only.
    - hq_latitude/hq_longitude are HQ postcode centroids (ONSPD), not survey IP location.

    Schema:
    ${schema}

    User Question: "${userQuery}"
    SQL Query:`

  return invokeBedrock(prompt, 0.0, SQL_MAX_TOKENS, { stage: 'sql' })
}

/**
 * Regenerate SQL using the previous SQL and SQLite error as corrective context.
 * @param {string} userQuery
 * @param {string} previousSql
 * @param {string} sqliteError
 * @returns {Promise<string>}
 */
export async function regenerateSqlFromError(userQuery, previousSql, sqliteError) {
  // Repair may need the full raw+canonical schema when the first pass missed a column.
  const schema = readSchema('full')

  const prompt = `You are fixing a failed SQLite SELECT query.

    Return ONLY a corrected raw SQL SELECT query.

    Rules:
    - Only use SELECT statements. Never generate INSERT, UPDATE, DELETE, DROP, ALTER, or PRAGMA.
    - Prefer the canonical view orgs_llm and its short alias columns whenever they can answer the question.
    - If and only if orgs_llm cannot express the filter, you may use long raw column names on table orgs from the full schema.
    - If you reference canonical alias columns (e.g. org_name, org_main_type, county, works_with_community_groups), query FROM orgs_llm (not orgs).
    - For list-style outputs (especially organisation names), use DISTINCT unless duplicates are explicitly requested.
    - The Directory contains duplicate entries: when counting organisations, use COUNT(DISTINCT org_name) rather than COUNT(*).
    - For place filters, use local_authority / parish / county / operating_areas (LIKE), not invented postcode districts.
    - Never select or filter on columns marked [EMPTY - no data].
    - Keep the corrected query semantically faithful to the original user question.

    Schema:
    ${schema}

    User Question: "${userQuery}"
    Previous SQL (failed): "${previousSql}"
    SQLite Error: "${sqliteError}"

    Corrected SQL Query:`

  return invokeBedrock(prompt, 0.0, SQL_MAX_TOKENS, { stage: 'repair' })
}

/**
 * Execute SQL against the SQLite directory and return column names plus row values.
 * Column names enable zero-LLM formatting of multi-field organisation profiles.
 * @param {string} sqlQuery
 * @returns {Promise<{ columns: string[], rows: any[][] }>}
 */
export async function queryDatabase(sqlQuery) {
  const db = await openDatabase(DB_PATH)

  try {
    const rows = await all(db, sqlQuery)
    const limited = rows.length > MAX_SQL_RESULT_ROWS ? rows.slice(0, MAX_SQL_RESULT_ROWS) : rows
    if (limited.length === 0) return { columns: [], rows: [] }
    const columns = Object.keys(limited[0])
    return {
      columns,
      rows: limited.map((row) => columns.map((column) => row[column])),
    }
  } finally {
    await close(db)
  }
}

/**
 * Turn raw SQL result rows into a concise natural-language answer.
 * @param {string} userQuery
 * @param {string} sqlQuery
 * @param {any[][]} rawResults
 * @returns {Promise<string>}
 */
export async function generateNaturalLanguageAnswer(userQuery, sqlQuery, rawResults) {
  const prompt = `You are a helpful assistant for a public retrofit organisation database. 
    A user asked a question, a SQL query was run against the database, and raw results were returned.
    Your job is to write a clear, concise, and natural language response answering the user's question based on the data provided.

    Rules:
    - Be polite and conversational.
    - If the result is a count (e.g., a number), state it clearly (e.g., "There are 4 organisations...").
    - If the result is a list of names/records, list them nicely.
    - If the results are empty, politely state that no matching records were found.
    - Do not mention SQL or technical database details in your response.
    - The data comes from the Retrofit Directory, which is NOT an exhaustive list of every retrofit organisation in the UK. If the user's question asks about all organisations in the UK (or a wider population) as though the Directory were complete, make clear that your answer reflects only the organisations listed in the Directory. If the user's question is specifically about the Directory itself, no such caveat is needed.

    User Question: "${userQuery}"
    SQL Query Used: "${sqlQuery}"
    Raw Database Results: ${JSON.stringify(rawResults)}

    Natural Language Answer:`

  return invokeBedrock(prompt, 0.3, ANSWER_MAX_TOKENS, { stage: 'answer' })
}

/**
 * True when the question treats the Directory as a complete UK-wide census.
 * Used only to decide whether template answers need a coverage caveat.
 * @param {string} userQuery
 * @returns {boolean}
 */
function queryImpliesUkWideExhaustive(userQuery) {
  const q = String(userQuery || '').toLowerCase()
  if (/\bin the (?:retrofit )?directory\b/.test(q)) return false
  return /\b(?:across the uk|in the uk|united kingdom|nationwide|the whole country|every (?:org|organisation|organization))\b/.test(
    q
  )
}

/**
 * Humanise a SQL column alias for template profile answers.
 * @param {string} column
 * @returns {string}
 */
export function humaniseColumnLabel(column) {
  const key = String(column || '').trim()
  const known = {
    org_name: 'Organisation',
    department_or_unit: 'Department / unit',
    org_main_type: 'Type',
    org_type_other_public: 'Type (other public)',
    org_type_other_private: 'Type (other private)',
    org_type_other_nonprofit: 'Type (other non-profit)',
    main_mission_or_remit: 'Mission / remit',
    retrofit_relevance: 'Retrofit relevance',
    primary_activity: 'Primary activity',
    primary_activity_other: 'Primary activity (other)',
    other_activities: 'Other activities',
    other_activities_other: 'Other activities (other)',
    specialisms: 'Specialisms',
    specialisms_other: 'Specialisms (other)',
    methods_or_skills: 'Methods / skills',
    methods_or_skills_other: 'Methods / skills (other)',
    works_with_fuel_poverty: 'Works with people in fuel poverty',
    works_with_health_housing: 'Works with health / housing vulnerability',
    works_with_inequalities: 'Works with groups facing inequalities',
    works_with_tenants_associations: "Works with tenants' associations",
    works_with_community_groups: 'Works with community groups',
    works_with_general_public: 'Works with the general public',
    works_with_local_authorities: 'Works with local authorities',
    works_with_central_government: 'Works with central government',
    works_with_regulators: 'Works with regulators / standards bodies',
    works_with_funders: 'Works with funders / investors',
    works_with_social_housing: 'Works with social housing providers',
    works_with_housing_associations: 'Works with housing associations',
    works_with_private_housing: 'Works with private housing / landlords',
    works_with_developers_installers: 'Works with developers / installers',
    works_with_product_suppliers: 'Works with product suppliers',
    works_with_architects: 'Works with architects / engineers',
    works_with_building_managers: 'Works with building managers',
    works_with_researchers: 'Works with researchers',
    works_with_network_convenors: 'Works with network convenors',
    works_with_consultants: 'Works with consultants / advisors',
    works_with_other_audiences: 'Works with other audiences',
    works_with_other_audiences_text: 'Other audiences (detail)',
    schemes_delivered: 'Schemes delivered',
    schemes_la_finance_detail: 'LA finance schemes (detail)',
    schemes_other_detail: 'Other schemes (detail)',
    contact_email: 'Email',
    employee_count_band: 'Employee band',
    geographic_scope: 'Geographic scope',
    countries: 'Countries',
    operating_areas: 'Operating areas',
    operating_areas_other: 'Operating areas (other)',
    local_authority: 'Local authority',
    hq_latitude: 'HQ latitude',
    hq_longitude: 'HQ longitude',
  }
  if (known[key]) return known[key]
  return key
    .replace(/^org_/i, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (ch) => ch.toUpperCase())
}

/**
 * Format a cell value for display; blank-ish values are omitted by callers.
 * @param {unknown} value
 * @returns {string}
 */
function formatCellValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return String(value).replace(/\s+/g, ' ').trim()
}

/**
 * Build a directory answer without a second Bedrock call when the result shape
 * is simple enough (empty, count, name list, or small multi-column profile).
 * Returns null when free-form NL generation is still needed.
 *
 * @param {string} userQuery
 * @param {string[]} columns
 * @param {any[][]} rawResults
 * @returns {string | null}
 */
export function formatDirectoryAnswer(userQuery, columns, rawResults) {
  const rows = Array.isArray(rawResults) ? rawResults : []
  if (rows.length === 0) {
    return 'No matching organisations were found in the Retrofit Directory for that question.'
  }

  const caveat = queryImpliesUkWideExhaustive(userQuery)
    ? ' This reflects only organisations listed in the Retrofit Directory, not every retrofit organisation in the UK.'
    : ''

  // Single numeric aggregate (COUNT, etc.).
  if (
    rows.length === 1 &&
    Array.isArray(rows[0]) &&
    rows[0].length === 1 &&
    typeof rows[0][0] === 'number'
  ) {
    const count = rows[0][0]
    if (caveat) {
      return `I can only report organisations listed in the Retrofit Directory; there are ${count} matching records.${caveat}`
    }
    return `There are ${count} matching records in the Retrofit Directory.`
  }

  // Single-column list (org names, types, places, …) — any length.
  if (rows.every((row) => Array.isArray(row) && row.length === 1)) {
    const items = rows.map((row) => {
      const text = formatCellValue(row[0])
      return text || '(blank)'
    })
    if (items.length === 1) {
      return `${items[0]}${caveat}`
    }
    const intro =
      items.length >= LONG_LIST_THRESHOLD
        ? `There are ${items.length} matching records in the Retrofit Directory. The full list is below.${caveat}`
        : `There are ${items.length} matching records in the Retrofit Directory:${caveat}`
    const lines = items.map((item, index) => `${index + 1}. ${item}`)
    return `${intro}\n\n${lines.join('\n')}`
  }

  // Multi-column result sets: structured profile/list (including enriched org lists).
  const colCount = Array.isArray(rows[0]) ? rows[0].length : 0
  const colNames =
    Array.isArray(columns) && columns.length === colCount
      ? columns
      : Array.from({ length: colCount }, (_, i) => `Field ${i + 1}`)

  // Richer orgs_llm profiles can return many works_with_* fields; still template them.
  // Allow longer lists when the shape is the compact org card (name + place/contact).
  const nameIdx = colNames.findIndex((c) => /^(org_name|name)$/i.test(String(c)))
  const isOrgCardShape =
    nameIdx >= 0 &&
    colCount >= 2 &&
    colCount <= 8 &&
    colNames.every((c) =>
      /^(org_name|name|local_authority|county|postcode|parish|website|contact_email|org_main_type)$/i.test(
        String(c)
      )
    )
  const maxTemplateRows = isOrgCardShape ? Math.min(MAX_SQL_RESULT_ROWS, 100) : 25

  if (rows.length <= maxTemplateRows && colCount >= 2 && colCount <= 40) {
    const useCompactCards = isOrgCardShape && rows.length > 1

    const blocks = rows.map((row, index) => {
      const cells = colNames.map((col, i) => ({
        key: String(col),
        label: humaniseColumnLabel(col),
        value: formatCellValue(row[i]),
      }))
      const title =
        nameIdx >= 0 && cells[nameIdx]?.value
          ? cells[nameIdx].value
          : cells.find((c) => c.value)?.value || 'Record'

      if (useCompactCards) {
        const placeParts = cells
          .filter((c) =>
            /^(local_authority|county|postcode|parish)$/i.test(c.key) && c.value
          )
          .map((c) => c.value)
        // De-dupe adjacent repeated place tokens while preserving order.
        const place = [...new Set(placeParts)].join(', ')
        const email = cells.find((c) => /^contact_email$/i.test(c.key))?.value || ''
        const website = cells.find((c) => /^website$/i.test(c.key))?.value || ''
        const type = cells.find((c) => /^org_main_type$/i.test(c.key))?.value || ''
        const extras = [type, place, email, website].filter(Boolean)
        const suffix = extras.length ? ` — ${extras.join(' · ')}` : ''
        return `${index + 1}. **${title}**${suffix}`
      }

      const details = cells
        .filter((c, i) => c.value && i !== nameIdx)
        .map((c) => `- **${c.label}:** ${c.value}`)
      return details.length ? `**${title}**\n${details.join('\n')}` : `**${title}**`
    })

    if (blocks.length === 1) {
      return `${blocks[0]}${caveat ? `\n\n${caveat.trim()}` : ''}`
    }
    const intro =
      blocks.length >= LONG_LIST_THRESHOLD
        ? `There are ${blocks.length} matching records in the Retrofit Directory. The full list is below.${caveat}`
        : `There are ${blocks.length} matching records in the Retrofit Directory:${caveat}`
    return `${intro}\n\n${blocks.join(useCompactCards ? '\n' : '\n\n')}`
  }

  return null
}

/**
 * True when assistant text looks like a Retrofit Directory org list/profile answer.
 * Used to bias multi-turn follow-ups toward the directory route.
 * @param {string} text
 * @returns {boolean}
 */
export function isDirectoryAssistantAnswer(text) {
  const t = String(text || '')
  if (!t.trim()) return false
  if (/matching (?:records|organisations|organizations) in the Retrofit Directory/i.test(t)) {
    return true
  }
  if (/No matching organisations were found in the Retrofit Directory/i.test(t)) return true
  if (/Retrofit Directory/i.test(t) && (/^\s*\d+\.\s+/m.test(t) || /\*\*.+?\*\*/.test(t))) {
    return true
  }
  return false
}

/**
 * Pull organisation names from a prior directory-style assistant answer.
 * Supports numbered lists, bold profile titles, and compact "1. **Name** — …" cards.
 * @param {string} text
 * @returns {string[]}
 */
export function extractOrgNamesFromDirectoryAnswer(text) {
  const t = String(text || '')
  if (!t.trim()) return []

  /** @type {string[]} */
  const names = []
  const seen = new Set()

  /**
   * @param {string} raw
   */
  const add = (raw) => {
    let name = String(raw || '')
      .replace(/\*\*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    // Strip compact-card suffixes: "Name — place · email"
    name = name.split(/\s+[—–]\s+/)[0].trim()
    name = name.replace(/\s+[·|]\s+.*$/, '').trim()
    if (name.length < 2 || name.length > 120) return
    if (/^(?:there are|no matching|the full list)\b/i.test(name)) return
    if (/^field\s+\d+$/i.test(name)) return
    const key = name.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(name)
  }

  for (const match of t.matchAll(/^\s*\d+\.\s+(?:\*\*(.+?)\*\*|(.+?))\s*$/gm)) {
    add(match[1] || match[2] || '')
  }
  for (const match of t.matchAll(/^\s*\*\*(.+?)\*\*\s*$/gm)) {
    add(match[1] || '')
  }
  // Profile blocks: **Name** followed by bullet details on later lines.
  for (const match of t.matchAll(/\*\*(.+?)\*\*\s*(?=\n\s*-\s+\*\*|$)/g)) {
    add(match[1] || '')
  }

  return names.slice(0, MAX_PRIOR_ORG_NAMES)
}

/**
 * Collect org names from recent assistant turns in the chat transcript.
 * @param {any[]} messages
 * @returns {string[]}
 */
export function extractPriorOrgNamesFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  /** @type {string[]} */
  const names = []
  const seen = new Set()
  // Walk newest → oldest assistant messages (excluding the current user turn).
  for (let i = list.length - 2; i >= 0; i -= 1) {
    const message = list[i]
    if (message?.role !== 'assistant') continue
    // Keep newlines so numbered org lists parse correctly.
    const text = extractMessageText(message, { collapseWhitespace: false })
    if (!isDirectoryAssistantAnswer(text) && !extractOrgNamesFromDirectoryAnswer(text).length) {
      continue
    }
    for (const name of extractOrgNamesFromDirectoryAnswer(text)) {
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      names.push(name)
      if (names.length >= MAX_PRIOR_ORG_NAMES) return names
    }
  }
  return names
}

/**
 * True when the latest user question looks like a follow-up about listed orgs
 * (pronouns, ordinals, contact/location attributes) rather than a new topic.
 * @param {string} userQuery
 * @returns {boolean}
 */
export function isDirectoryFollowUpQuery(userQuery) {
  const q = String(userQuery || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
  if (!q) return false
  if (isHomeownerJourneyQuery(q)) return false

  if (
    /\b(?:their|its|them|they|this one|that one|the same|those ones)\b/.test(q) ||
    /\bthe (?:first|second|third|fourth|fifth|last)(?:\s+one)?\b/.test(q)
  ) {
    return true
  }

  return /\b(?:contact(?:\s+(?:email|details|information|info))?|email address|website|postcode|based|located|where (?:is|are)|tell me more|more (?:info|information|details)|who are they|what do they)\b/.test(
    q
  )
}

/**
 * Deterministically rewrite pronoun/ordinal directory follow-ups using org names
 * from the previous answer. Returns null when LLM reformulation should run instead.
 * @param {string} userQuery
 * @param {string[]} priorOrgNames
 * @returns {string | null}
 */
export function resolveDirectoryEntityFollowUp(userQuery, priorOrgNames) {
  const raw = String(userQuery || '').replace(/\s+/g, ' ').trim()
  const names = Array.isArray(priorOrgNames)
    ? priorOrgNames.map((n) => String(n || '').trim()).filter(Boolean)
    : []
  if (!raw || names.length === 0) return null

  const q = raw.toLowerCase()

  // Already names an org from the prior list — leave as-is (or light pass-through).
  if (names.some((name) => q.includes(String(name).toLowerCase()))) {
    return null
  }

  const hasPronounOrOrdinal =
    /\b(?:their|its|them|they|this one|that one|the same|those ones)\b/.test(q) ||
    /\bthe (?:first|second|third|fourth|fifth|last)(?:\s+one)?\b/.test(q)
  const hasAttributeAsk =
    /\b(?:contact|email|website|postcode|based|located|where (?:is|are)|tell me more|more (?:info|information|details)|address|phone)\b/.test(
      q
    )

  if (!hasPronounOrOrdinal && !hasAttributeAsk) return null
  // Attribute ask without pronoun is only resolved when a single org is in scope
  // (e.g. previous answer was one profile). Multi-org bare "contact information?"
  // is too ambiguous without "their" / ordinal / name.
  if (!hasPronounOrOrdinal && names.length !== 1) return null

  /** @type {string[]} */
  let targets = []
  const ordinalMatch = q.match(
    /\bthe (first|second|third|fourth|fifth|last)(?:\s+one)?\b/
  )
  if (ordinalMatch) {
    const word = ordinalMatch[1]
    const indexByWord = {
      first: 0,
      second: 1,
      third: 2,
      fourth: 3,
      fifth: 4,
      last: names.length - 1,
    }
    const idx = indexByWord[word]
    if (idx == null || idx < 0 || idx >= names.length) return null
    targets = [names[idx]]
  } else if (names.length === 1) {
    targets = [names[0]]
  } else if (hasPronounOrOrdinal) {
    // "their contact details" after a short list → ask about all listed orgs.
    targets = names.slice(0, MAX_PRIOR_ORG_NAMES)
  } else {
    return null
  }

  const targetPhrase =
    targets.length === 1
      ? targets[0]
      : targets.length === 2
        ? `${targets[0]} and ${targets[1]}`
        : `${targets.slice(0, -1).join(', ')}, and ${targets[targets.length - 1]}`

  if (/\b(?:contact|email)\b/.test(q)) {
    return `What is the contact information for ${targetPhrase}?`
  }
  if (/\bwebsite\b/.test(q)) {
    return `What is the website for ${targetPhrase}?`
  }
  if (/\b(?:where (?:is|are)|based|located|postcode|address)\b/.test(q)) {
    return targets.length === 1
      ? `Where is ${targetPhrase} based?`
      : `Where are ${targetPhrase} based?`
  }
  if (/\b(?:tell me more|more (?:info|information|details)|who are they|what do they)\b/.test(q)) {
    return `Tell me about ${targetPhrase}`
  }
  // Generic pronoun follow-up ("and them?", "what about the first one?").
  if (hasPronounOrOrdinal) {
    return `Tell me about ${targetPhrase}`
  }
  return null
}

/**
 * Expand bare `SELECT [DISTINCT] org_name FROM orgs_llm …` into a short profile
 * projection so place lists include location and contact in one turn.
 * @param {string} sql
 * @returns {string}
 */
export function enrichOrgNameOnlySelect(sql) {
  const original = String(sql || '').trim()
  if (!original) return original
  if (/\bcount\s*\(/i.test(original)) return original
  if (/\bwith\b/i.test(original)) return original

  // Only rewrite simple org_name projections from orgs_llm.
  const match = original.match(
    /^select\s+(?:distinct\s+)?org_name\s+from\s+"?orgs_llm"?\b([\s\S]*)$/i
  )
  if (!match) return original

  const rest = match[1] || ''
  // If the WHERE/rest already somehow selected more (shouldn't with this match), bail.
  const cols = ORG_LIST_DETAIL_COLUMNS.join(', ')
  return `SELECT DISTINCT ${cols} FROM orgs_llm${rest}`
}

/**
 * Remove SQL line/block comments so keyword checks cannot be defeated by
 * comment camouflage.
 * @param {string} sql
 * @returns {string}
 */
function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
}

/**
 * Replace string literals with empty quoted placeholders so keyword / semicolon
 * checks ignore values such as LIKE '%into%' or 'a;b'.
 * Handles SQL single quotes (including '') and double-quoted identifiers/strings.
 * @param {string} sql
 * @returns {string}
 */
function maskSqlStringLiterals(sql) {
  return String(sql || '')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
}

/**
 * Normalise raw LLM SQL output before validation/execution.
 * Strips markdown fences and any prose before the first SELECT/WITH.
 * @param {string} text
 * @returns {string}
 */
export function extractSqlFromLlmOutput(text) {
  let sql = String(text || '').trim()
  if (!sql) return ''

  const fence = sql.match(/```(?:sql)?\s*([\s\S]*?)```/i)
  if (fence) {
    sql = fence[1].trim()
  }

  // Drop a leading prose line if the model ignored "SQL only".
  const start = sql.search(/\b(?:WITH|SELECT)\b/i)
  if (start > 0) {
    sql = sql.slice(start).trim()
  }

  return sql
}

/**
 * True when SQL still has an unclosed single- or double-quoted literal.
 * @param {string} sql
 * @returns {boolean}
 */
function hasUnclosedSqlStringLiteral(sql) {
  const stripped = String(sql || '')
    .replace(/'(?:''|[^'])*'/g, '')
    .replace(/"(?:""|[^"])*"/g, '')
  return /['"]/.test(stripped)
}

/**
 * True when parentheses are unbalanced outside string literals.
 * @param {string} maskedSql SQL with string literals already masked
 * @returns {boolean}
 */
function hasUnbalancedParentheses(maskedSql) {
  let depth = 0
  for (const ch of String(maskedSql || '')) {
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    if (depth < 0) return true
  }
  return depth !== 0
}

/**
 * True when the statement looks truncated mid-clause (common when the SQL
 * model hits maxTokens). Masked SQL should be used so string contents are ignored.
 * @param {string} maskedSql
 * @returns {boolean}
 */
function looksLikeIncompleteSql(maskedSql) {
  const s = String(maskedSql || '').replace(/\s+/g, ' ').trim()
  if (!s) return true
  // Bare SELECT / SELECT DISTINCT (no projection). SELECT 1 without FROM is valid SQLite.
  if (!/\bFROM\b/i.test(s)) {
    if (/^SELECT(\s+DISTINCT)?$/i.test(s)) return true
    if (/^SELECT\b/i.test(s) && /,\s*$/.test(s)) return true
  }
  // Trailing connector / operator / clause keyword with nothing after it.
  // Note: ASC/DESC are valid statement endings (ORDER BY col ASC).
  if (
    /\b(?:WHERE|HAVING|AND|OR|NOT|LIKE|ILIKE|FROM|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|ON|IN|IS|BETWEEN|CASE|WHEN|THEN|ELSE|SELECT|DISTINCT|ORDER|GROUP|BY|LIMIT|OFFSET|UNION|ALL|WITH|AS)\s*$/i.test(
      s
    )
  ) {
    return true
  }
  // Trailing comma or open paren (projection or argument list cut off).
  if (/[,(\uFF08]\s*$/u.test(s)) return true
  // Trailing comparison / arithmetic operator.
  if (/(?:=|<>|!=|<=|>=|<|>|\+|\*|\/|%)\s*$/.test(s)) return true
  return false
}

/**
 * Guardrail: allow a single SELECT / WITH…SELECT statement only.
 * Rejects multi-statement SQL, writes, SQLite admin features, and incomplete
 * statements (truncated LLM output, unclosed strings, unbalanced parentheses).
 * String literals are masked so harmless values cannot trip keyword checks.
 * @param {string} sql
 * @returns {void}
 */
export function validateSql(sql) {
  const original = String(sql || '')
  const withoutComments = stripSqlComments(original).trim()
  if (!withoutComments) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  // Allow one optional trailing semicolon; reject any other statement separator
  // outside of string literals.
  const single = withoutComments.replace(/;\s*$/, '').trim()
  if (!single) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  if (hasUnclosedSqlStringLiteral(single)) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  const masked = maskSqlStringLiterals(single)
  if (masked.includes(';')) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  if (!/^(?:WITH|SELECT)\b/i.test(single)) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  if (FORBIDDEN_SQL_KEYWORD.test(masked) || FORBIDDEN_SQL_REPLACE_STMT.test(masked)) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }

  if (hasUnbalancedParentheses(masked) || looksLikeIncompleteSql(masked)) {
    throw new UnsafeSqlError(original.slice(0, 120))
  }
}

/**
 * Reject further Bedrock spend once today's logged tokens hit the daily budget.
 * @returns {Promise<void>}
 */
async function assertDailyTokenBudget() {
  if (DAILY_TOKEN_BUDGET <= 0) return
  const used = await getTodayTokenTotal()
  if (used >= DAILY_TOKEN_BUDGET) {
    throw new DailyTokenBudgetError(used, DAILY_TOKEN_BUDGET)
  }
}

/**
 * Check whether generated SQL references canonical alias columns from orgs_llm.
 * @param {string} sql
 * @returns {boolean}
 */
function referencesCanonicalLlmColumns(sql) {
  return CANONICAL_LLM_COLUMNS.some((column) => {
    const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`\\b${escaped}\\b`, 'i')
    return pattern.test(sql)
  })
}

/**
 * If canonical alias columns are used, make sure query targets orgs_llm.
 * @param {string} sql
 * @returns {string}
 */
function alignCanonicalColumnsToLlmView(sql) {
  if (!referencesCanonicalLlmColumns(sql)) return sql
  if (/from\s+"?orgs_llm"?\b/i.test(sql)) return sql
  return sql.replace(/\bfrom\s+"?orgs"?\b/i, 'FROM orgs_llm')
}

/**
 * Add DISTINCT for simple organisation-name listing queries to suppress duplicate names.
 * @param {string} sql
 * @returns {string}
 */
function enforceDistinctForOrgNameLists(sql) {
  if (/\bselect\s+distinct\b/i.test(sql)) return sql
  if (/\bcount\s*\(/i.test(sql)) return sql
  if (!/\bselect\s+org_name\b/i.test(sql)) return sql
  if (!/\bfrom\s+"?orgs_llm"?\b/i.test(sql)) return sql
  return sql.replace(/\bselect\s+/i, 'SELECT DISTINCT ')
}

/**
 * Normalise directory SQL: distinct name lists, then enrich bare name lists with
 * location/contact columns for one-shot answers.
 * @param {string} sql
 * @returns {string}
 */
function finaliseDirectorySql(sql) {
  let out = enforceDistinctForOrgNameLists(sql)
  out = enrichOrgNameOnlySelect(out)
  return out
}

// Catch errors from middleware (e.g. PayloadTooLarge from express.json) and return clean JSON.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500
  const message =
    status === 413 ? 'Out of memory - please start again by pressing the New button' : status < 500 ? err.message : 'Internal Server Error'
  res.status(status).json({ error: message })
})

/**
 * Extract the plain text of a chat message, tolerating both the user shape
 * (`content: [{ query }]`) and the assistant shape (`content: [{ text }]`).
 * @param {any} message
 * @param {{ collapseWhitespace?: boolean }} [options]
 * @returns {string}
 */
function extractMessageText(message, options = {}) {
  const collapseWhitespace = options.collapseWhitespace !== false
  const content = message?.content
  if (typeof content === 'string') {
    return collapseWhitespace ? content.replace(/\s+/g, ' ').trim() : content.trim()
  }
  if (!Array.isArray(content)) return ''
  const joined = content
    .map((block) => (typeof block === 'string' ? block : (block?.query ?? block?.text ?? '')))
    .filter(Boolean)
    .join('\n')
  return collapseWhitespace ? joined.replace(/\s+/g, ' ').trim() : joined.trim()
}

/**
 * Render prior turns as a plain-text transcript for the reformulation prompt.
 * @param {any[]} messages Full history, including the message being answered.
 * @returns {string}
 */
function formatConversationTranscript(messages) {
  return messages
    .slice(0, -1)
    .slice(-MAX_HISTORY_TURNS)
    .map((message) => {
      const text = extractMessageText(message)
      if (!text) return ''
      return `${message?.role === 'assistant' ? 'Assistant' : 'User'}: ${text}`
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Rephrase the user's query into a standalone question that carries context from
 * previous turns (e.g. "and how many in Manchester" becomes a full question).
 * Uses the cheaper Qwen model, and falls back to the original query on failure.
 * @param {any[]} messages Full conversation history from the request body.
 * @param {string} lastUserMessage The latest user query.
 * @returns {Promise<string>}
 */
async function reformulateUserQueryToIncludePreviousContext(messages, lastUserMessage) {
  const transcript = formatConversationTranscript(messages)
  if (!transcript) return lastUserMessage

  const prompt = `Rewrite the user's latest question as a single standalone question about UK housing retrofit.

    The assistant can answer two kinds of questions:
    (1) lookups in a directory of UK retrofit organisations, and
    (2) questions about UK retrofit policy, regulations, schemes, guidance documents, and practical homeowner “how do I retrofit my home” guidance.

    Rules:
    - Resolve pronouns and elliptical references (e.g. "and in Manchester?" or "what does that strategy say about ECO?") using the conversation below.
    - When the assistant previously listed organisations and the user asks about "their" / "its" / "the first one" contact, website, or location, bind the question to those organisation name(s) explicitly.
    - Preserve the user's intent exactly; do not answer the question, add filters, or invent details.
    - If the latest question is already self-contained, return it unchanged.
    - Output ONLY the rewritten question on a single line, with no preface, labels, quotes, or explanation.

    Conversation so far:
    ${transcript}

    Latest question: "${lastUserMessage}"
    Standalone question:`

  try {
    const reformulated = (
      await invokeBedrock(prompt, 0.0, REFORMULATE_MAX_TOKENS, {
        modelId: CHEAP_MODEL_ID,
        stage: 'reformulate',
      })
    )
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (!reformulated || reformulated.length > MAX_QUERY_LENGTH_WITH_CONTEXT) return lastUserMessage
    return reformulated
  } catch (error) {
    logAPICalls(
      `Reformulation failed, falling back to the original query: ${error?.message || error}`
    )
    return lastUserMessage
  }
}

/**
 * True when the user is asking how to start or carry out a domestic retrofit,
 * rather than only looking up a named organisation or a pure trivia topic.
 * @param {string} userQuery
 * @returns {boolean}
 */
export function isHomeownerJourneyQuery(userQuery) {
  const q = String(userQuery || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
  if (!q) return false

  // Explicit retrofit / home-upgrade phrasing.
  if (
    /\bhow to (?:retrofit|insulate|improve|upgrade|start)\b/.test(q) ||
    /\bstart(?:ing)? (?:a |my |our )?(?:home )?retrofit\b/.test(q) ||
    /\bretrofit(?:ting)? my (?:home|house|property|flat)\b/.test(q) ||
    /\b(?:considering|planning|want to|looking to) retrofit/.test(q) ||
    /\bmake my (?:home|house|property) (?:warmer|more energy|energy[- ]efficient)\b/.test(q) ||
    /\bwhole[- ]house (?:plan|retrofit|approach)\b/.test(q) ||
    /\bbegin(?:ning)? (?:my |our |a )?retrofit\b/.test(q)
  ) {
    return true
  }

  // Generic how-to / where-do-I-start only counts with home-energy context
  // (avoids “how do I cook …” being treated as retrofit guidance).
  const howTo =
    /\bhow (?:do|can|should) i\b/.test(q) ||
    /\bwhere do i start\b/.test(q) ||
    /\bgetting started\b/.test(q) ||
    /\bwhat should i do first\b/.test(q)
  if (!howTo) return false

  return /\b(retrofit|insulat|heat pump|epc\b|draught|energy efficien|warm(?:er)? (?:home|house)|my (?:home|house|property|flat)|pas\s*2035|loft insulation|solid wall|cavity wall|boiler upgrade|warm homes)\b/.test(
    q
  )
}

/**
 * Extract a local place name from homeowner/policy questions (e.g. Woodside Park).
 * Returns null for missing, tiny, or nation-scale places.
 * @param {string} userQuery
 * @returns {string | null}
 */
export function extractPlaceHint(userQuery) {
  const raw = String(userQuery || '').replace(/\s+/g, ' ').trim()
  if (!raw) return null

  const patterns = [
    /\b(?:my|our)\s+(?:house|home|property|flat|bungalow)\s+in\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\b(?:house|home|property|flat)\s+in\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\b(?:live|living|based|located|situated)\s+in\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\b(?:near|around|in)\s+(.+?)(?:\s*[?.!,;:]|$)/i,
  ]

  for (const pattern of patterns) {
    const match = raw.match(pattern)
    if (!match?.[1]) continue
    let place = match[1].trim()
    place = place
      .replace(
        /\b(?:how do i.*|please|thanks|thank you|in the (?:uk|united kingdom)|england|scotland|wales)\b.*$/i,
        ''
      )
      .replace(/[?.!,;:"']+$/g, '')
      .replace(
        /^(?:the\s+town\s+of|the\s+city\s+of|the\s+village\s+of|the)\s+/i,
        ''
      )
      .trim()
    // Drop trailing retrofit/process clauses left in the capture.
    place = place
      .replace(
        /\s+(?:and|,)?\s*(?:how|what|which|where|when|retrofit|insulat|upgrade|improve|considering|planning)\b.*$/i,
        ''
      )
      .trim()
    if (place.length < 2 || place.length > 60) continue
    if (GENERIC_PLACE_HINT.test(place)) continue
    // Avoid capturing long sentence fragments.
    if (/\b(?:how|what|which|should|could|would|retrofit|organis|organiz)\b/i.test(place)) {
      continue
    }
    if (/^\d+$/.test(place)) continue
    return place
  }
  return null
}

/**
 * True when directory SQL returned nothing useful for a place list/count ask
 * (empty rows, or a single numeric zero).
 * @param {any[][]} rawResults
 * @returns {boolean}
 */
export function isEmptyDirectoryResult(rawResults) {
  const rows = Array.isArray(rawResults) ? rawResults : []
  if (rows.length === 0) return true
  if (
    rows.length === 1 &&
    Array.isArray(rows[0]) &&
    rows[0].length === 1 &&
    (rows[0][0] === 0 || rows[0][0] === 0n)
  ) {
    return true
  }
  return false
}

/**
 * Build a proximity (“near PLACE”) question when an exact “in PLACE” directory
 * lookup found no organisations. Returns null when the original question is not
 * a place list/count, already uses near/nearest language, or has no local place.
 *
 * Example: “Which organisations are in Guildford?” → “which organisations are near Guildford”
 *
 * @param {string} userQuery
 * @returns {string | null}
 */
export function buildNearFallbackQuery(userQuery) {
  const raw = String(userQuery || '').replace(/\s+/g, ' ').trim()
  if (!raw) return null

  // Already a proximity question — tryAnswerProximityQuery handled it upstream.
  if (
    /\b(?:nearest|closest|within\s+\d+|in\s+and\s+near|close\s+to)\b/i.test(raw) ||
    /\bnear(?:\s+to)?\b/i.test(raw)
  ) {
    return null
  }

  // Only fall back for list/count style place searches, not named-org profiles.
  const isPlaceListOrCount =
    /\bhow many\b/i.test(raw) ||
    /\b(?:which|what|list|show|find|any)\b.{0,80}\b(?:organisati|organizati|\borgs?\b|installer|architect|contractor|consultant|manufacturer|compan(?:y|ies)|business)/i.test(
      raw
    ) ||
    /\b(?:organisati|organizati|\borgs?\b|installers?|architects?|contractors?|consultants?|manufacturers?|companies|businesses)\b.{0,40}\b(?:in|based|located)\b/i.test(
      raw
    )
  if (!isPlaceListOrCount) return null

  // Prefer “based/located in” then bare “in PLACE” (not homeowner “house in”).
  const placePatterns = [
    /\b(?:based|located|situated)\s+in\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\b(?:organisati(?:on|ons)|organizati(?:on|ons)|\borgs?\b|installers?|architects?|contractors?|consultants?|manufacturers?|companies|businesses)\s+(?:are\s+)?(?:based\s+in|located\s+in|in)\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\bare\s+in\s+(.+?)(?:\s*[?.!,;:]|$)/i,
    /\bin\s+(.+?)(?:\s*[?.!,;:]|$)/i,
  ]

  let place = null
  for (const pattern of placePatterns) {
    const match = raw.match(pattern)
    if (!match) continue
    const capture = (match[2] || match[1] || '').trim()
    let candidate = capture
      .replace(/[?.!,;:"']+$/g, '')
      .replace(/\b(?:please|thanks|thank you|in the directory)\b.*$/i, '')
      .replace(/^(?:the\s+town\s+of|the\s+city\s+of|the\s+village\s+of|the)\s+/i, '')
      .trim()
    candidate = candidate
      .replace(
        /\s+(?:and|,)?\s*(?:how|what|which|where|when|with|that|who|please)\b.*$/i,
        ''
      )
      .trim()
    if (candidate.length < 2 || candidate.length > 60) continue
    if (GENERIC_PLACE_HINT.test(candidate)) continue
    if (/\b(?:how|what|which|should|could|would|retrofit|organis|organiz|ltd|limited)\b/i.test(candidate)) {
      continue
    }
    if (/^\d+$/.test(candidate)) continue
    place = candidate
    break
  }
  if (!place) return null

  // Preserve a specific org type when the user asked for one.
  const type =
    (/\binstallers?\b|\binstallation\b/i.test(raw) && 'installers') ||
    (/\barchitects?\b|\barchitecture\b/i.test(raw) && 'architects') ||
    (/\bmanufacturers?\b|\bsuppliers?\b/i.test(raw) && 'manufacturers') ||
    (/\bconsultants?\b|\badvisors?\b|\badvisers?\b/i.test(raw) && 'consultants') ||
    (/\bcontractors?\b|\bbuilders?\b/i.test(raw) && 'contractors') ||
    null

  if (type) return `which ${type} are near ${place}`
  return `which organisations are near ${place}`
}

/**
 * After an empty exact place directory lookup, answer via proximity search.
 * @param {string} userQuery
 * @param {string} dbPath
 * @returns {Promise<{
 *   handled: true,
 *   answer: string,
 *   sqlQuery: string,
 *   rowCount: number,
 *   nearQuery: string,
 *   meta?: object,
 * } | { handled: false }>}
 */
export async function tryNearFallbackAfterEmptyDirectory(userQuery, dbPath) {
  const nearQuery = buildNearFallbackQuery(userQuery)
  if (!nearQuery) return { handled: false }

  try {
    const proximity = await tryAnswerProximityQuery(nearQuery, dbPath)
    if (!proximity.handled) return { handled: false }
    return {
      handled: true,
      answer: proximity.answer,
      sqlQuery: proximity.sqlQuery,
      rowCount: proximity.rowCount,
      nearQuery,
      meta: proximity.meta,
    }
  } catch {
    return { handled: false }
  }
}

/**
 * Expand homeowner questions so KB retrieval prefers consumer journey docs.
 * @param {string} userQuery
 * @returns {string}
 */
export function enrichPolicySearchQuery(userQuery) {
  const q = String(userQuery || '').trim()
  if (!q) return q
  if (!isHomeownerJourneyQuery(q)) return q
  const focus =
    'Search focus: homeowner domestic retrofit steps; fabric first insulation and ventilation; ' +
    'EPC assessment; TrustMark MCS installers; Boiler Upgrade Scheme; Warm Homes Local Grant; ' +
    'Energy Company Obligation ECO; energy grants Help to Heat; whole-house retrofit plan PAS 2035.'
  return [q, '', focus].join('\n')
}

/**
 * Fast keyword/intent rules that avoid a Bedrock round-trip when confident.
 * Returns null when the question is ambiguous and the LLM router should run.
 *
 * @param {string} userQuery
 * @returns {'directory' | 'policy' | 'out_of_scope' | null}
 */
export function classifyQueryIntentHeuristic(userQuery) {
  const q = String(userQuery || '')
    .toLowerCase()
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  if (!q) return null

  // Clear non-retrofit chit-chat / trivia.
  if (
    /\b(weather|forecast|recipe|football|lottery|stock price|bitcoin|write (?:me )?(?:a )?poem|joke)\b/.test(
      q
    ) &&
    !/\bretrofit|housing|heat pump|insulation|epc\b/.test(q)
  ) {
    return 'out_of_scope'
  }

  // Homeowner journey / how-to is always policy guidance (not out_of_scope).
  if (isHomeownerJourneyQuery(q)) return 'policy'

  // Policy terms only — avoid bare "eco" (matches org names like "Eco Efficient…")
  // and bare "what is/are/does" (matches "What is the contact information for …").
  const policyHit =
    /\b(funding|fund(?:s|ing)?|grant(?:s)?|subsid(?:y|ies)|rebate(?:s)?|eligib(?:le|ility)|regulati(?:on|ons)|legislat(?:ion|e)|polic(?:y|ies)|scheme(?:s)?|strateg(?:y|ies)|guidance|standard(?:s)?|obligation(?:s)?|compliance|eco\s*4\b|eco4\b|energy company obligation|green deal|boiler upgrade|bus\b|heat and buildings|pas\s*2035|ofgem|fuel poverty|epbd|heca|warm home(?:s)?|social housing decarbonisation|trustmark|\bmcs\b|heat pump|insulation|loft insulation|solid wall|cavity wall|draught|epc\b|energy performance|fabric first|whole[- ]house)\b/.test(
      q
    ) ||
    /\b(?:define|definition of)\b/.test(q) ||
    /\bis there (?:any )?(?:funding|grant|support|subsidy)\b/.test(q)

  // Directory lookups: org lists/profiles, contacts, locations, and named companies.
  const directoryHit =
    /\b(organisati(?:on|ons)|organizati(?:on|ons)|\borgs?\b|installer(?:s)?|architect(?:s)?|contractor(?:s)?|consultant(?:s)?|manufacturer(?:s)?|directory|company|companies|council|university)\b/.test(
      q
    ) ||
    /\b(?:who (?:is|are) working|which (?:org|organisation|organization|company|companies|installer|architect)|how many|based in|located in|listed in|tell me about|contact(?:\s+(?:email|details|information|info))?|website|email address|near(?:est)?\b|within \d+|working on|works on|where (?:is|are)\b|\bbased\b)\b/.test(
      q
    ) ||
    /\b(?:ltd|limited|llp|cic|plc)\b/.test(q) ||
    /\bin (?:london|manchester|birmingham|bristol|leeds|glasgow|edinburgh|cardiff|belfast|brighton|essex|[a-z]+shire)\b/.test(
      q
    )

  if (policyHit && !directoryHit) return 'policy'
  if (directoryHit && !policyHit) return 'directory'
  if (policyHit && directoryHit) {
    // Named-org profile questions win over generic policy tokens that appear in
    // company names (e.g. "Eco…") or incidental scheme words in a contact ask.
    if (
      /\b(?:ltd|limited|llp|cic|plc)\b/.test(q) ||
      /\bcontact(?:\s+(?:email|details|information|info))?\b/.test(q) ||
      /\b(?:website|email address|based in|located in|where (?:is|are)|\bbased\b)\b/.test(q) ||
      /\btell me about\b/.test(q)
    ) {
      return 'directory'
    }
    // Funding/rules about measures beat org-type words (“heat pump installation”).
    if (
      /\b(funding|fund(?:s|ing)?|grant(?:s)?|subsid|eligib|regulati|legislat|polic(?:y|ies)|scheme|guidance|strateg)/.test(
        q
      ) ||
      isHomeownerJourneyQuery(q)
    ) {
      return 'policy'
    }
    return 'directory'
  }
  return null
}

/**
 * Classify whether the user wants a directory (SQL) lookup, policy-document RAG,
 * or something outside both scopes. Tries a zero-latency heuristic first, then
 * Haiku. Defaults to directory on failure so existing organisation queries keep
 * working if the router is unavailable.
 * @param {string} userQuery
 * @param {{ priorDirectoryAnswer?: boolean, priorOrgNames?: string[] }} [context]
 * @returns {Promise<'directory' | 'policy' | 'out_of_scope'>}
 */
async function classifyQueryIntent(userQuery, context = {}) {
  const heuristic = classifyQueryIntentHeuristic(userQuery)

  // Multi-turn bias: after a directory list/profile, keep org follow-ups on the
  // directory route even when the heuristic is unsure or lightly policy-tilted.
  const priorDirectory = Boolean(context.priorDirectoryAnswer)
  const priorOrgs = Array.isArray(context.priorOrgNames) ? context.priorOrgNames : []
  const followUp =
    isDirectoryFollowUpQuery(userQuery) ||
    (priorOrgs.length > 0 &&
      priorOrgs.some((name) =>
        String(userQuery || '')
          .toLowerCase()
          .includes(String(name).toLowerCase())
      ))

  if (
    priorDirectory &&
    followUp &&
    !isHomeownerJourneyQuery(userQuery) &&
    heuristic !== 'out_of_scope'
  ) {
    // Strong pure policy definitions without org reference stay on policy.
    const strongPolicyOnly =
      heuristic === 'policy' &&
      !isDirectoryFollowUpQuery(userQuery) &&
      !/\b(?:ltd|limited|organisati|organizati|company|contact|email|website|based)\b/i.test(
        userQuery
      )
    if (!strongPolicyOnly) {
      logAPICalls('Intent classified via directory follow-up bias:', 'directory')
      return 'directory'
    }
  }

  if (heuristic) {
    logAPICalls('Intent classified heuristically:', heuristic)
    return heuristic
  }

  const prompt = `Classify the user's question into exactly one label.

Labels:
- directory — questions about organisations in the Retrofit Directory: names, counts, locations/counties, organisation types, activities, specialisms, skills, websites, contacts, who works with whom, employee size bands, or other facts stored about listed organisations.
- policy — questions about UK retrofit / energy-efficiency / fuel-poverty policy, regulations, strategies, schemes, standards, technical/policy guidance, OR practical homeowner guidance on starting or carrying out a domestic retrofit (how to retrofit a home, fabric-first order, ventilation, EPCs, finding TrustMark/MCS installers, which grants or schemes may apply).
- out_of_scope — only topics that are neither directory lookups nor retrofit guidance (e.g. weather, cooking, sports, general coding, unrelated trivia). Do NOT use out_of_scope for homeowner “how do I retrofit my house” questions.

Disambiguation:
- Concrete organisation search/count/list/filter questions → directory.
- “How do I retrofit / start / improve my home” and similar journey questions → policy, even when a place name is included.
- Questions about rules, eligibility, obligations, government strategy, or what a named policy document says → policy, even if they mention "organisations" in the abstract.
- If both could apply but the primary ask is organisation data, choose directory.
- If unsure between directory and policy, prefer policy for how-to/homeowner questions and directory for list/count/org-profile questions.

Output ONLY one label with no punctuation or explanation: directory OR policy OR out_of_scope.

User question: "${userQuery}"
Label:`

  try {
    const raw = await invokeBedrock(prompt, 0.0, ROUTE_MAX_TOKENS, {
      modelId: BEDROCK_MODEL_ID,
      stage: 'route',
    })
    const normalised = raw
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .toLowerCase()
      .replace(/[^a-z_]/g, ' ')
      .trim()
    const token = normalised.split(/\s+/).find((part) => VALID_INTENTS.has(part))
    if (token) return /** @type {'directory' | 'policy' | 'out_of_scope'} */ (token)
    logAPICalls('Intent classifier returned unrecognised label; defaulting to directory:', raw)
    return 'directory'
  } catch (error) {
    logAPICalls(`Intent classification failed, defaulting to directory: ${error?.message || error}`)
    return 'directory'
  }
}

/**
 * Read a string metadata field from a KB citation reference.
 * Bedrock may flatten sidecar attributes at the top level or nest them.
 * @param {Record<string, unknown>} metadata
 * @param {string[]} keys
 * @returns {string}
 */
function metadataString(metadata, keys) {
  const bags = [metadata]
  if (metadata && typeof metadata === 'object' && metadata.metadataAttributes) {
    bags.push(/** @type {Record<string, unknown>} */ (metadata.metadataAttributes))
  }
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue
    for (const key of keys) {
      const value = bag[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return ''
}

/**
 * True when the URL is safe to expose as a browser link (http/https only).
 * S3 URIs are not valid hrefs for end users.
 * @param {string} url
 * @returns {boolean}
 */
function isBrowserUrl(url) {
  return /^https?:\/\//i.test(url)
}

/**
 * Build a user-facing source list from RetrieveAndGenerate citations.
 * Prefers S3 object metadata attributes `display_name` and `url` when present.
 * @param {any} response
 * @returns {{ name: string, url: string }[]}
 */
function sourcesFromKbCitations(response) {
  /** @type {Map<string, { name: string, url: string }>} */
  const byKey = new Map()

  const citations = response?.citations ?? []
  for (const citation of citations) {
    const references = citation?.retrievedReferences ?? []
    for (const reference of references) {
      const location = reference?.location ?? {}
      const s3 = location?.s3Location ?? {}
      const web = location?.webLocation ?? {}
      const s3Uri = typeof s3.uri === 'string' ? s3.uri : ''
      const webUrl = typeof web.url === 'string' ? web.url : ''
      const metadata = reference?.metadata ?? {}

      // Product metadata from *.metadata.json sidecars (preferred for display).
      const displayName = metadataString(metadata, ['display_name', 'displayName'])
      const metadataUrl = metadataString(metadata, ['url', 'source_url', 'sourceUrl'])
      const metadataTitle = metadataString(metadata, [
        'title',
        'document_title',
        'x-amz-bedrock-kb-document-page-content-type',
        'x-amz-bedrock-kb-title',
      ])

      let name = displayName || metadataTitle
      if (!name && s3Uri) {
        try {
          const basename = decodeURIComponent(s3Uri.split('/').pop() || '')
          name =
            basename
              .replace(/\.pdf$/i, '')
              .replace(/[_+]+/g, ' ')
              .trim() || ''
        } catch {
          name = ''
        }
      }
      if (!name && webUrl) name = webUrl
      if (!name) continue

      // Prefer the human document URL from metadata; never use s3:// as a link href.
      let url = ''
      if (isBrowserUrl(metadataUrl)) url = metadataUrl
      else if (isBrowserUrl(webUrl)) url = webUrl
      // If we only have an S3 URI, still surface the display name but with an empty
      // url so the UI does not render a non-navigable s3:// link.

      // Dedupe by stable identity: prefer metadata URL, else name+s3 key.
      const key = url || s3Uri || name
      if (!byKey.has(key)) byKey.set(key, { name, url })
    }
  }

  return [...byKey.values()]
}

/**
 * When a policy/homeowner question names a local place, append a short Directory
 * proximity list so users get both guidance and nearby organisations.
 * @param {string} userQuery
 * @param {string} policyAnswer
 * @returns {Promise<{ answer: string, sqlQuery: string | null, rowCount: number | null }>}
 */
async function maybeAppendNearbyOrganisations(userQuery, policyAnswer) {
  const place = extractPlaceHint(userQuery)
  if (!place) {
    return { answer: policyAnswer, sqlQuery: null, rowCount: null }
  }

  // Prefer homeowner journey questions; also allow grant/how-to policy asks with a place.
  const shouldAttach =
    isHomeownerJourneyQuery(userQuery) ||
    /\b(?:grant|funding|scheme|retrofit|insulat|heat pump|installer)\b/i.test(userQuery)
  if (!shouldAttach) {
    return { answer: policyAnswer, sqlQuery: null, rowCount: null }
  }

  try {
    // Request only the closest N so the intro count matches the bullets shown.
    const proximity = await tryAnswerProximityQuery(`organisations near ${place}`, DB_PATH, {
      limit: HOMEOWNER_NEARBY_ORG_LIMIT,
      closestOnly: true,
    })
    if (!proximity.handled || !proximity.rowCount) {
      return { answer: policyAnswer, sqlQuery: null, rowCount: null }
    }

    const answer = [
      policyAnswer.trim(),
      '',
      `### Organisations near ${place}`,
      '',
      proximity.answer.trim(),
    ].join('\n')

    return {
      answer,
      sqlQuery: proximity.sqlQuery || null,
      rowCount: proximity.rowCount,
    }
  } catch (error) {
    logAPICalls(
      `Nearby organisations append failed for place ${place}: ${error?.message || error}`
    )
    return { answer: policyAnswer, sqlQuery: null, rowCount: null }
  }
}

/**
 * True when a KB answer is essentially a short “no relevant documents” refusal,
 * not a full answer that merely notes a local gap.
 * @param {string} answer
 * @returns {boolean}
 */
function isPolicyNoHitAnswer(answer) {
  const text = String(answer || '').trim()
  if (!text) return true
  const refusal =
    /could not find|don't know|do not know|no (relevant |information|context)|not (enough|sufficient) information|unable to (find|answer)|i'm unable|i am unable/i.test(
      text
    )
  if (!refusal) return false
  // Long staged answers that mention one gap are still successful hits.
  if (text.length > 500) return false
  // Multi-bullet guidance is a hit even if one bullet notes missing local detail.
  const bulletCount = (text.match(/^\s*[-*]\s+/gm) || []).length
  if (bulletCount >= 3) return false
  return true
}

/**
 * Merge citation lists by name/url identity.
 * @param {{ name: string, url: string }[]} a
 * @param {{ name: string, url: string }[]} b
 * @returns {{ name: string, url: string }[]}
 */
function mergeKbSources(a, b) {
  /** @type {Map<string, { name: string, url: string }>} */
  const byKey = new Map()
  for (const list of [a, b]) {
    for (const source of list || []) {
      const name = typeof source?.name === 'string' ? source.name.trim() : ''
      const url = typeof source?.url === 'string' ? source.url.trim() : ''
      if (!name && !url) continue
      const key = url || name
      if (!byKey.has(key)) byKey.set(key, { name: name || url, url })
    }
  }
  return [...byKey.values()]
}

/**
 * Answer a policy/guidance question via Bedrock Knowledge Base RAG.
 * @param {string} userQuery
 * @param {{ numberOfResults?: number }} [options]
 * @returns {Promise<{ answer: string, sources: { name: string, url: string }[], noHit: boolean }>}
 */
async function answerFromKnowledgeBase(userQuery, options = {}) {
  const numberOfResults = Math.min(12, Math.max(3, Number(options.numberOfResults) || 6))
  // Haiku 5.5 requires custom orchestration + generation templates (both with $query$)
  // and rejects temperature. Keep thinking off / low effort for latency and cost.
  const haiku55KbFields = HAIKU_55_MODEL_RE.test(KB_GENERATION_MODEL_ARN)
    ? {
        additionalModelRequestFields: {
          thinking: { type: 'disabled' },
          output_config: { effort: 'low' },
        },
      }
    : {}
  const response = await bedrockAgent.send(
    new RetrieveAndGenerateCommand({
      input: { text: userQuery },
      retrieveAndGenerateConfiguration: {
        type: 'KNOWLEDGE_BASE',
        knowledgeBaseConfiguration: {
          knowledgeBaseId: KNOWLEDGE_BASE_ID,
          modelArn: KB_GENERATION_MODEL_ARN,
          retrievalConfiguration: {
            vectorSearchConfiguration: {
              numberOfResults,
            },
          },
          orchestrationConfiguration: {
            promptTemplate: {
              textPromptTemplate: KB_ORCHESTRATION_PROMPT_TEMPLATE,
            },
            ...haiku55KbFields,
          },
          generationConfiguration: {
            inferenceConfig: {
              textInferenceConfig: {
                // temperature omitted: deprecated on Haiku 5.5
                maxTokens: ANSWER_MAX_TOKENS,
              },
            },
            promptTemplate: {
              // $output_format_instructions$ is required for Bedrock to attach citations.
              textPromptTemplate: KB_GENERATION_PROMPT_TEMPLATE,
            },
            ...haiku55KbFields,
          },
        },
      },
    })
  )

  // RetrieveAndGenerate does not always expose Converse-style token usage; record
  // the call so route mix and latency still appear in the usage dashboard.
  const usage = response?.usage ?? response?.output?.usage ?? null
  recordModelCall({
    stage: 'kb',
    modelId: BEDROCK_MODEL_ID,
    inputTokens: usage?.inputTokens ?? usage?.inputTokenCount ?? 0,
    outputTokens: usage?.outputTokens ?? usage?.outputTokenCount ?? 0,
  })
  logAPICalls(`Bedrock KB ${KNOWLEDGE_BASE_ID} (kb): citations=${response?.citations?.length ?? 0}`)

  const answer = (response?.output?.text ?? '').trim()
  const sources = sourcesFromKbCitations(response)
  const noHit = isPolicyNoHitAnswer(answer)

  if (!answer || noHit) {
    return {
      answer: answer || POLICY_NO_HIT_RESPONSE,
      sources: noHit ? sources : [],
      noHit: true,
    }
  }

  return { answer, sources, noHit: false }
}

/**
 * Homeowner journey answers: primary RAG plus a funding-focused pass when the
 * first answer does not already cover national schemes (retrieval often misses
 * BUS/ECO when the query is place + how-to).
 * @param {string} userQuery
 * @returns {Promise<{ answer: string, sources: { name: string, url: string }[], noHit: boolean }>}
 */
async function answerHomeownerPolicyQuestion(userQuery) {
  const primaryQuery = enrichPolicySearchQuery(userQuery)
  const primary = await answerFromKnowledgeBase(primaryQuery, { numberOfResults: 8 })

  const mentionsFunding =
    /\b(boiler upgrade|warm homes|help to heat|energy company obligation|\beco(?:\s*4)?\b|grant|funding|scheme)\b/i.test(
      primary.answer
    )

  if (primary.noHit || mentionsFunding) {
    return primary
  }

  const fundingQuery =
    'UK homeowner domestic retrofit funding overview: Boiler Upgrade Scheme heat pumps, ' +
    'Warm Homes Local Grant, Energy Company Obligation ECO, Help to Heat energy grants, eligibility in brief'
  try {
    const funding = await answerFromKnowledgeBase(fundingQuery, { numberOfResults: 6 })
    if (funding.noHit || !funding.answer.trim()) {
      return primary
    }
    return {
      answer: [primary.answer.trim(), '', '### Funding and schemes', '', funding.answer.trim()].join(
        '\n'
      ),
      sources: mergeKbSources(primary.sources, funding.sources),
      noHit: false,
    }
  } catch (error) {
    logAPICalls(`Homeowner funding KB pass failed: ${error?.message || error}`)
    return primary
  }
}

app.post('/api/query', async (req, res) =>
  withUsageCapture(async () => {
    // Accumulated as the request progresses, then persisted once the response has
    // been sent. Token counts are gathered separately by the usage context.
    const logEntry = {
      rawQuery: '',
      reformulatedQuery: null,
      route: null,
      sqlQuery: null,
      rowCount: null,
      response: null,
      outcome: 'error',
    }

    // Send the response first, then persist. Logging must never add latency to,
    // or be able to fail, a user-facing request.
    /**
     * Send the JSON response and persist a usage log entry for this request.
     * @param {{ response: string, sources?: object[] }} payload
     * @returns {Promise<void>}
     */
    const respondAndLog = async (payload) => {
      res.json(payload)
      await saveRequestLog(logEntry)
    }

    try {
      // Validate the request envelope before extracting the query, so that a
      // malformed body yields a 400 rather than a TypeError surfaced as a 500.
      const messages = req.body?.messages
      if (!Array.isArray(messages) || messages.length === 0) {
        return res
          .status(400)
          .json({ error: "Invalid request body: 'messages' must be a non-empty array" })
      }
      const lastContent = messages[messages.length - 1]?.content
      if (!Array.isArray(lastContent) || lastContent.length === 0) {
        return res.status(400).json({
          error: "Invalid request body: last message must have a non-empty 'content' array",
        })
      }
      let userQuery = lastContent[0]?.query
      logAPICalls('Received query:', userQuery)

      // Validate input type and length before spending a model call on it.
      if (typeof userQuery !== 'string' || !userQuery.trim()) {
        return res.status(400).json({ error: "Missing or invalid 'query' in request body" })
      }
      if (userQuery.length > MAX_QUERY_LENGTH) {
        return res
          .status(400)
          .json({ error: `Query too long (max ${MAX_QUERY_LENGTH} characters)` })
      }
      logEntry.rawQuery = userQuery

      // Global spend circuit-breaker before any Bedrock call.
      try {
        await assertDailyTokenBudget()
      } catch (error) {
        if (error instanceof DailyTokenBudgetError) {
          logAPICalls('Daily token budget exceeded:', error.message)
          logEntry.outcome = 'error'
          logEntry.response = error.message
          res.status(429).json({
            error:
              'The directory assistant has reached its daily usage limit. Please try again tomorrow.',
          })
          await saveRequestLog(logEntry)
          return
        }
        throw error
      }

      // Multi-turn: recover org names from prior directory answers for entity carry-over.
      const priorOrgNames = extractPriorOrgNamesFromMessages(messages)
      let priorDirectoryAnswer = false
      if (messages.length > 1) {
        for (let i = messages.length - 2; i >= 0; i -= 1) {
          if (messages[i]?.role !== 'assistant') continue
          const priorText = extractMessageText(messages[i], { collapseWhitespace: false })
          priorDirectoryAnswer = isDirectoryAssistantAnswer(priorText)
          break
        }
      }

      // Prefer deterministic org-entity rewrite (no model call) before LLM reformulation.
      if (messages.length > 1) {
        const entityResolved = resolveDirectoryEntityFollowUp(userQuery, priorOrgNames)
        if (entityResolved) {
          userQuery = entityResolved
          logEntry.reformulatedQuery = userQuery
          logAPICalls('Resolved directory entity follow-up:', userQuery)
        } else {
          userQuery = await reformulateUserQueryToIncludePreviousContext(messages, userQuery)
          logEntry.reformulatedQuery = userQuery
          logAPICalls('Reformulated query with context:', userQuery)
        }
      }

      // Sanitise: strip characters that could break prompt string delimiters.
      const safeQuery = userQuery.replace(/["\\]/g, ' ').trim()

      // Proximity (near/nearest) needs no intent LLM and no text-to-SQL — run first.
      const proximity = await tryAnswerProximityQuery(safeQuery, DB_PATH)
      if (proximity.handled) {
        logEntry.route = 'directory'
        logEntry.sqlQuery = proximity.sqlQuery
        logEntry.rowCount = proximity.rowCount
        logEntry.response = proximity.answer
        logEntry.outcome = 'ok'
        logAPICalls('Proximity query processed:', {
          safeQuery,
          sqlQuery: proximity.sqlQuery,
          rowCount: proximity.rowCount,
          meta: proximity.meta,
        })
        return respondAndLog({ response: proximity.answer, sources: [] })
      }

      const intent = await classifyQueryIntent(safeQuery, {
        priorDirectoryAnswer,
        priorOrgNames,
      })
      logEntry.route = intent
      logAPICalls('Classified intent:', intent)

      if (intent === 'out_of_scope') {
        logEntry.outcome = 'out_of_scope'
        logEntry.response = OUT_OF_SCOPE_RESPONSE
        return respondAndLog({ response: OUT_OF_SCOPE_RESPONSE, sources: [] })
      }

      if (intent === 'policy') {
        const homeowner = isHomeownerJourneyQuery(safeQuery)
        const { answer, sources, noHit } = homeowner
          ? await answerHomeownerPolicyQuestion(safeQuery)
          : await answerFromKnowledgeBase(safeQuery)
        const merged = await maybeAppendNearbyOrganisations(safeQuery, answer)
        const finalAnswer = merged.answer
        logEntry.response = finalAnswer
        logEntry.outcome = noHit ? 'kb_no_hit' : 'ok'
        if (merged.sqlQuery) {
          logEntry.sqlQuery = merged.sqlQuery
          logEntry.rowCount = merged.rowCount
        }
        logAPICalls('Policy KB answer:', {
          safeQuery,
          homeowner,
          noHit,
          sourceCount: sources.length,
          nearbyOrgs: merged.rowCount,
          answerPreview: finalAnswer.slice(0, 240),
        })
        return respondAndLog({ response: finalAnswer, sources })
      }

      // Directory path: text-to-SQL, then template answer when the shape is simple.
      const generatedSqlQuery = await generateSqlFromQuery(safeQuery)
      let sqlQuery = extractSqlFromLlmOutput(generatedSqlQuery)
      sqlQuery = alignCanonicalColumnsToLlmView(sqlQuery)
      sqlQuery = finaliseDirectorySql(sqlQuery)
      logEntry.sqlQuery = sqlQuery

      const directorySqlFailureResponse =
        'I could not complete that directory lookup just now. Please try rephrasing — for example “organisations in Cambridgeshire” or “installers in Bristol”.'

      /**
       * One repair pass after invalid/incomplete SQL or a SQLite execution error.
       * @param {string} errorText
       * @returns {Promise<boolean>}
       */
      const tryRepairDirectorySql = async (errorText) => {
        const repairedSqlRaw = await regenerateSqlFromError(safeQuery, sqlQuery, errorText)
        sqlQuery = extractSqlFromLlmOutput(repairedSqlRaw)
        sqlQuery = alignCanonicalColumnsToLlmView(sqlQuery)
        sqlQuery = finaliseDirectorySql(sqlQuery)
        logEntry.sqlQuery = sqlQuery
        validateSql(sqlQuery)
        const result = await queryDatabase(sqlQuery)
        logAPICalls('Query repaired after SQL problem:', {
          safeQuery,
          errorText,
          repairedSql: sqlQuery,
        })
        return result
      }

      let repaired = false
      /** @type {{ columns: string[], rows: any[][] }} */
      let queryResult

      // Reject anything that isn't a safe, complete SELECT before it touches the DB.
      // Incomplete/truncated model SQL gets one repair attempt rather than a 500.
      try {
        validateSql(sqlQuery)
      } catch (error) {
        if (!(error instanceof UnsafeSqlError)) throw error
        logAPICalls('Initial SQL failed validation; attempting repair:', {
          safeQuery,
          generatedSqlQuery,
          sqlQuery,
        })
        try {
          queryResult = await tryRepairDirectorySql(
            `Generated SQL failed validation (possibly truncated or incomplete): ${sqlQuery}`
          )
          repaired = true
        } catch (repairError) {
          logAPICalls('Rejected unsafe or non-SQL model output after repair:', {
            safeQuery,
            generatedSqlQuery,
            sqlQuery,
            repairError: repairError?.message || repairError,
          })
          logEntry.outcome = 'error'
          logEntry.response = directorySqlFailureResponse
          return respondAndLog({ response: directorySqlFailureResponse, sources: [] })
        }
      }

      if (!queryResult) {
        try {
          queryResult = await queryDatabase(sqlQuery)
        } catch (dbError) {
          const sqliteErrorText = dbError?.message || String(dbError)
          try {
            queryResult = await tryRepairDirectorySql(sqliteErrorText)
            repaired = true
          } catch (repairError) {
            logAPICalls('Directory SQL failed after repair attempt:', {
              safeQuery,
              sqlQuery,
              sqliteErrorText,
              repairError: repairError?.message || repairError,
            })
            logEntry.outcome = 'error'
            logEntry.response = directorySqlFailureResponse
            return respondAndLog({ response: directorySqlFailureResponse, sources: [] })
          }
        }
      }

      const { columns, rows: rawResults } = queryResult

      // Exact “in PLACE” text match found nothing → retry as “near PLACE” proximity.
      if (isEmptyDirectoryResult(rawResults)) {
        const nearFallback = await tryNearFallbackAfterEmptyDirectory(safeQuery, DB_PATH)
        if (nearFallback.handled) {
          logAPICalls('Empty place lookup; answered via near fallback:', {
            safeQuery,
            originalSql: sqlQuery,
            nearQuery: nearFallback.nearQuery,
            sqlQuery: nearFallback.sqlQuery,
            rowCount: nearFallback.rowCount,
          })
          logEntry.sqlQuery = [sqlQuery, nearFallback.sqlQuery].filter(Boolean).join('\n')
          logEntry.rowCount = nearFallback.rowCount
          logEntry.response = nearFallback.answer
          logEntry.outcome = repaired ? 'repaired' : 'ok'
          return respondAndLog({ response: nearFallback.answer, sources: [] })
        }
      }

      const templated = formatDirectoryAnswer(safeQuery, columns, rawResults)
      const answer =
        templated ??
        (await generateNaturalLanguageAnswer(safeQuery, sqlQuery, rawResults))

      // Return only the natural-language answer; SQL and raw rows are logged server-side only.
      // Directory answers keep sources empty by product choice.
      logAPICalls('Query processed:', {
        safeQuery,
        sqlQuery,
        rowCount: rawResults.length,
        templated: Boolean(templated),
        SQLresults: rawResults,
      })

      logEntry.rowCount = rawResults.length
      logEntry.response = answer
      logEntry.outcome = repaired ? 'repaired' : 'ok'

      await respondAndLog({ response: answer, sources: [] })
    } catch (error) {
      console.error('Error processing query:', error)
      res.status(500).json({ error: 'Internal Server Error' })
      // Only log failures that got far enough to have a question attached.
      if (logEntry.rawQuery) {
        logEntry.outcome = 'error'
        logEntry.response = error?.message || String(error)
        await saveRequestLog(logEntry)
      }
    }
  })
)

/**
 * Constant-time string compare for bearer tokens. Length mismatch still walks
 * the expected secret so timing does not leak its length in an obvious way.
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
function timingSafeEqualString(provided, expected) {
  const a = Buffer.from(String(provided), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.length !== b.length) {
    // Compare against itself so the work is not skipped on length mismatch.
    cryptoTimingSafeEqual(b, b)
    return false
  }
  return cryptoTimingSafeEqual(a, b)
}

/**
 * Gate /api/observe behind ADMIN_PASSWORD (Authorization: Bearer …).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {boolean} true when the request may proceed
 */
function requireAdmin(req, res) {
  if (!ADMIN_PASSWORD) {
    res.status(503).json({
      error: 'Admin access is not configured. Set ADMIN_PASSWORD on the server.',
    })
    return false
  }

  const header = req.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(header)
  const token = match?.[1]?.trim() || ''
  if (!token || !timingSafeEqualString(token, ADMIN_PASSWORD)) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }
  return true
}

app.post('/api/observe', async (req, res) => {
  if (!requireAdmin(req, res)) return

  try {
    // `includeRecent` will drive the scrollable query/response list on
    // admin.html; token totals are always present.
    const summary = await getUsageSummary({
      includeRecent: req.body?.includeRecent === true,
      recentLimit: req.body?.recentLimit,
    })
    res.json(summary)
  } catch (error) {
    console.error('Error building usage summary:', error)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

/**
 * time stamp and output message to console
 * @param {string} message
 * @param {...unknown} details Optional extra values to log alongside the message.
 */
function logAPICalls(message, ...details) {
  if (!VERBOSE) return
  const d = new Date()
  const timestamp = `${d.toLocaleTimeString()}:${d.getMilliseconds()}`
  console.log(`[${timestamp}] ${message}`, ...details)
}
