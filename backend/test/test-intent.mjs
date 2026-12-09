/**
 * Offline unit tests for homeowner journey routing helpers in query.mjs.
 *
 * Usage:
 *   cd backend
 *   node test/test-intent.mjs
 *
 * Exit code: number of failed assertions (0 = all pass).
 *
 * @license MIT
 * Copyright (c) 2025–2026 Nigel Gilbert and contributors
 * University of Surrey — INHABIT / National Retrofit Hub
 */

import {
  classifyQueryIntentHeuristic,
  isHomeownerJourneyQuery,
  extractPlaceHint,
  enrichPolicySearchQuery,
  isDirectoryAssistantAnswer,
  extractOrgNamesFromDirectoryAnswer,
  extractPriorOrgNamesFromMessages,
  isDirectoryFollowUpQuery,
  resolveDirectoryEntityFollowUp,
  enrichOrgNameOnlySelect,
  formatDirectoryAnswer,
  buildNearFallbackQuery,
  isEmptyDirectoryResult,
} from '../query.mjs'

let fail = 0

/**
 * @param {string} label
 * @param {unknown} cond
 */
function check(label, cond) {
  if (cond) process.stdout.write(`PASS ${label}\n`)
  else {
    fail += 1
    process.stdout.write(`FAIL ${label}\n`)
  }
}

// --- isHomeownerJourneyQuery ---
{
  check(
    'journey: Woodside Park how-to',
    isHomeownerJourneyQuery(
      "I'm considering retrofitting my house in Woodside Park. How do I do this?"
    )
  )
  check(
    'journey: start retrofitting my home',
    isHomeownerJourneyQuery('How do I start retrofitting my home?')
  )
  check(
    'journey: make home warmer',
    isHomeownerJourneyQuery('How can I make my home warmer and more energy efficient?')
  )
  check(
    'not journey: org count',
    !isHomeownerJourneyQuery('How many organisations are located in Bristol?')
  )
  check('not journey: weather', !isHomeownerJourneyQuery('What is the weather in London?'))
  check('not journey: how do I cook', !isHomeownerJourneyQuery('How do I cook pasta?'))
}

// --- extractPlaceHint ---
{
  check(
    'place: Woodside Park from house-in',
    extractPlaceHint(
      "I'm considering retrofitting my house in Woodside Park. How do I do this?"
    ) === 'Woodside Park'
  )
  check(
    'place: rejects England',
    extractPlaceHint('What grants might help in England?') === null
  )
  check(
    'place: rejects UK',
    extractPlaceHint('How do I retrofit my house in the UK?') === null
  )
  check(
    'place: none on plain start question',
    extractPlaceHint('How do I start retrofitting my home?') === null
  )
  check(
    'place: Barnet',
    extractPlaceHint('How do I retrofit my home in Barnet?') === 'Barnet'
  )
}

// --- classifyQueryIntentHeuristic ---
{
  check(
    'heuristic policy: Woodside Park how-to',
    classifyQueryIntentHeuristic(
      "I'm considering retrofitting my house in Woodside Park. How do I do this?"
    ) === 'policy'
  )
  check(
    'heuristic policy: start retrofitting',
    classifyQueryIntentHeuristic('How do I start retrofitting my home?') === 'policy'
  )
  check(
    'heuristic policy: grants England',
    classifyQueryIntentHeuristic('What grants might help in England?') === 'policy'
  )
  check(
    'heuristic policy: PAS2035',
    classifyQueryIntentHeuristic('What is PAS2035?') === 'policy'
  )
  check(
    'heuristic directory: Bristol count',
    classifyQueryIntentHeuristic('How many organisations are located in Bristol?') ===
      'directory'
  )
  check(
    'heuristic directory: architect near',
    classifyQueryIntentHeuristic('Is there an architect near Portsmouth?') === 'directory'
  )
  check(
    'heuristic directory: contact information follow-up',
    classifyQueryIntentHeuristic(
      'What is the contact information for Holistic Engineering Ltd in the UK Retrofit Directory?'
    ) === 'directory'
  )
  check(
    'heuristic directory: contact information short',
    classifyQueryIntentHeuristic(
      'What is the contact information for Holistic Engineering Ltd'
    ) === 'directory'
  )
  check(
    'heuristic directory: where is org based',
    classifyQueryIntentHeuristic('Where is Eco Efficient Home Solutions Ltd based?') ===
      'directory'
  )
  check(
    'heuristic directory: brighton organisations',
    classifyQueryIntentHeuristic('brighton organisations') === 'directory'
  )
  check(
    'heuristic directory: organisations based in Essex',
    classifyQueryIntentHeuristic('organisations based in Essex') === 'directory'
  )
  check(
    'heuristic out_of_scope: weather',
    classifyQueryIntentHeuristic('What is the weather in Manchester?') === 'out_of_scope'
  )
  check(
    'heuristic out_of_scope: joke',
    classifyQueryIntentHeuristic('Tell me a joke') === 'out_of_scope'
  )
}

// --- enrichPolicySearchQuery ---
{
  const enriched = enrichPolicySearchQuery('How do I start retrofitting my home?')
  check('enrich adds focus block', /Search focus: homeowner/.test(enriched))
  check('enrich keeps original question', enriched.startsWith('How do I start'))
  check(
    'enrich is no-op for non-journey',
    enrichPolicySearchQuery('What is ECO4?') === 'What is ECO4?'
  )
}

// --- directory multi-turn helpers ---
{
  const brightonList =
    'There are 2 matching records in the Retrofit Directory:\n\n' +
    '1. Holistic Engineering Ltd\n' +
    '2. Energy Demand Research Centre'

  check('directory answer detected', isDirectoryAssistantAnswer(brightonList))
  check(
    'policy answer not directory',
    !isDirectoryAssistantAnswer('PAS 2035 is the UK specification for retrofit.')
  )

  const names = extractOrgNamesFromDirectoryAnswer(brightonList)
  check('extract numbered org names length', names.length === 2)
  check('extract numbered org name 1', names[0] === 'Holistic Engineering Ltd')
  check('extract numbered org name 2', names[1] === 'Energy Demand Research Centre')

  const compact =
    'There are 2 matching records in the Retrofit Directory:\n\n' +
    '1. **Eco Efficient Home Solutions Ltd** — Harlow, Essex (England) · info@example.com\n' +
    '2. **Southend-on-Sea City Council** — Southend-on-Sea'
  const compactNames = extractOrgNamesFromDirectoryAnswer(compact)
  check('extract compact card names', compactNames[0] === 'Eco Efficient Home Solutions Ltd')
  check('extract compact card name 2', compactNames[1] === 'Southend-on-Sea City Council')

  const messages = [
    { role: 'user', content: [{ query: 'brighton organisations' }] },
    { role: 'assistant', content: [{ text: brightonList }] },
    { role: 'user', content: [{ query: 'What is their contact information?' }] },
  ]
  const prior = extractPriorOrgNamesFromMessages(messages)
  check('prior orgs from messages', prior.join('|') === names.join('|'))

  check(
    'follow-up: their contact',
    isDirectoryFollowUpQuery('What is their contact information?')
  )
  check('follow-up: the first one', isDirectoryFollowUpQuery('Where is the first one based?'))
  check('not follow-up: PAS2035', !isDirectoryFollowUpQuery('What is PAS2035?'))

  check(
    'resolve their contact',
    resolveDirectoryEntityFollowUp('What is their contact information?', names) ===
      'What is the contact information for Holistic Engineering Ltd and Energy Demand Research Centre?'
  )
  check(
    'resolve first one location',
    resolveDirectoryEntityFollowUp('Where is the first one based?', names) ===
      'Where is Holistic Engineering Ltd based?'
  )
  check(
    'resolve single-org email',
    resolveDirectoryEntityFollowUp('email address?', ['Holistic Engineering Ltd']) ===
      'What is the contact information for Holistic Engineering Ltd?'
  )
  check(
    'resolve skips when name already present',
    resolveDirectoryEntityFollowUp(
      'What is the contact information for Holistic Engineering Ltd?',
      names
    ) === null
  )
}

// --- enrichOrgNameOnlySelect ---
{
  const enriched = enrichOrgNameOnlySelect(
    "SELECT DISTINCT org_name FROM orgs_llm WHERE local_authority LIKE '%Brighton%'"
  )
  check(
    'enrich adds profile columns',
    /^SELECT DISTINCT org_name, local_authority, county, postcode, website, contact_email FROM orgs_llm WHERE local_authority LIKE '%Brighton%'$/i.test(
      enriched
    )
  )
  check(
    'enrich leaves multi-column alone',
    enrichOrgNameOnlySelect('SELECT org_name, website FROM orgs_llm') ===
      'SELECT org_name, website FROM orgs_llm'
  )
  check(
    'enrich leaves counts alone',
    enrichOrgNameOnlySelect('SELECT COUNT(DISTINCT org_name) FROM orgs_llm') ===
      'SELECT COUNT(DISTINCT org_name) FROM orgs_llm'
  )
}

// --- formatDirectoryAnswer compact cards ---
{
  const formatted = formatDirectoryAnswer(
    'brighton organisations',
    ['org_name', 'local_authority', 'county', 'postcode', 'website', 'contact_email'],
    [
      [
        'Holistic Engineering Ltd',
        'Brighton and Hove',
        'East Sussex (England)',
        'BN1 1AA',
        'https://example.com',
        'info@example.com',
      ],
      [
        'Energy Demand Research Centre',
        'Brighton and Hove',
        'East Sussex (England)',
        'BN1 2BB',
        'https://edrc.example',
        'hello@edrc.example',
      ],
    ]
  )
  check('format intro', /There are 2 matching records in the Retrofit Directory:/.test(formatted))
  check('format compact name', /1\. \*\*Holistic Engineering Ltd\*\*/.test(formatted))
  check('format includes email', /info@example\.com/.test(formatted))
  check('format includes place', /Brighton and Hove/.test(formatted))
}

// --- empty place lookup → near fallback query ---
{
  check(
    'near fallback: organisations in Guildford',
    buildNearFallbackQuery('Which organisations are in Guildford?') ===
      'which organisations are near Guildford'
  )
  check(
    'near fallback: based in place',
    buildNearFallbackQuery('How many organisations are based in Guildford?') ===
      'which organisations are near Guildford'
  )
  check(
    'near fallback: installers in place',
    buildNearFallbackQuery('Which installers are in Portsmouth?') ===
      'which installers are near Portsmouth'
  )
  check(
    'near fallback: skips already-near',
    buildNearFallbackQuery('Which organisations are near Guildford?') === null
  )
  check(
    'near fallback: skips named org profile',
    buildNearFallbackQuery('What is the contact information for Holistic Engineering Ltd?') ===
      null
  )
  check(
    'near fallback: skips nation-scale place',
    buildNearFallbackQuery('Which organisations are in England?') === null
  )
  check('empty result: no rows', isEmptyDirectoryResult([]))
  check('empty result: zero count', isEmptyDirectoryResult([[0]]))
  check('empty result: has rows', !isEmptyDirectoryResult([['Acme Ltd']]))
}

process.exit(fail)
