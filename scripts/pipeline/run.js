import fs from 'fs';
import path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { CORRECTIONS, CATEGORIES, MODEL, THINKING, FALLBACK_MODEL, FALLBACK_THINKING, PRICING, PRICING_DIRECT, RETIRED_CHANNELS, ELECTREK_DIGEST_FROM, CLI_SUMMARIES_ENABLED, CLI_DAILY_CAP } from './config.js';
import { createMessage, textOf } from './llm-api.js';
import { buildFactLedger } from './fact-ledger.js';
import { loadStockBlock, getStockBlock } from './stock-data.js';
import { completeViaCli } from './llm-cli.js';

const DIRECT_MODE = process.argv.includes('--direct') || process.env.PIPELINE_MODE === 'direct';

// `api` (default, GitHub Actions): Batch or direct Messages API, as always.
// `cli` (Mac Mini, since 2026-11-07): `claude -p` on the subscription, see runCli().
const BACKEND = (process.argv.includes('--backend') ? process.argv[process.argv.indexOf('--backend') + 1] : process.env.LLM_BACKEND || 'api').toLowerCase();

// The CLI backend never writes costs.json, state.json or extracted-facts.json.
// Those are rewritten by the Actions bot on every run, so a second writer on the
// Mac Mini would mean push conflicts. It writes only NEW files instead: its own
// cost log (no other writer) and one facts file per summary in the inbox, which
// the next Actions run merges into extracted-facts.json (ingestFactsInbox) so the
// interview-lead issue still fires from Actions as before.
const COSTS_CLI_FILE = path.resolve('scripts/pipeline/costs-cli.json');
const FACTS_INBOX_DIR = path.resolve('scripts/pipeline/facts-inbox');

const NEWS_DIR = path.resolve('news');
const STATE_FILE = path.resolve('scripts/pipeline/state.json');
const COSTS_FILE = path.resolve('scripts/pipeline/costs.json');
const PROMPT_FILE = path.resolve('scripts/pipeline/prompt.md');
const WATCHLIST_FILE = path.resolve('scripts/pipeline/watchlist.json');
const EXTRACTED_FACTS_FILE = path.resolve('scripts/pipeline/extracted-facts.json');

// ── State Management ─────────────────────────────────────

function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  }
  return { processed: {}, pendingBatch: null };
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ── Cost Tracking ────────────────────────────────────────

function logCost(entry) {
  let costs = [];
  if (fs.existsSync(COSTS_FILE)) {
    costs = JSON.parse(fs.readFileSync(COSTS_FILE, 'utf-8'));
  }
  costs.push(entry);
  fs.writeFileSync(COSTS_FILE, JSON.stringify(costs, null, 2));

  const total = costs.reduce((sum, c) => sum + c.cost, 0);
  console.log(`  Cost: $${entry.cost.toFixed(5)} (${entry.inputTokens} in / ${entry.outputTokens} out)`);
  console.log(`  Running total: $${total.toFixed(4)}`);
}

// ── Find Unsummarized Transcripts ────────────────────────

function findUnsummarizedTranscripts() {
  const allFiles = fs.readdirSync(NEWS_DIR).filter(f => f.endsWith('.txt'));
  const summaryFiles = new Set(allFiles.filter(f => f.endsWith('_summary.txt')));

  const transcripts = [];
  for (const file of allFiles) {
    if (file.endsWith('_summary.txt')) continue;

    // Check if a matching summary already exists
    const summaryName = file.replace('.txt', '_summary.txt');
    if (summaryFiles.has(summaryName)) continue;

    // Every downstream guard keys on the YYYYMMDD_ prefix, so one missing prefix
    // disables all of them at once: the RETIRED_CHANNELS check below stops firing,
    // pubDate falls back to *today* (wrong date context and {{YEAR}} in the prompt),
    // exec-summary.js's startsWith(date) filter never picks the piece up for the
    // Daily Brief (so it never reaches the Weekly either), and build-news.js emits
    // an empty date that the feed renders as a literal "Invalid Date" header.
    // yt_transcripts writes `unknown` as the date when its own upload_date backfill
    // fails, so this is reachable. Skip rather than guess a date: the file stays in
    // news/ unsummarized, which freshness-check.yml reports as a real gap in the
    // rolling "Content freshness" issue — a mis-filed transcript should surface,
    // not get silently billed and then buried at the bottom of the feed.
    if (!/^\d{8}_/.test(file)) {
      console.log(`  Skipping ${file}: no YYYYMMDD_ date prefix`);
      console.error(`::warning::run: ${file} has no YYYYMMDD_ date prefix — not summarized. Re-fetch it with a resolved upload date, or rename it if the date is known.`);
      continue;
    }

    // Dropped channels are never summarized, so a stale Mac Mini job pushing
    // their transcripts costs nothing. Same filename convention build-news.js
    // uses: YYYYMMDD_<channel>_...
    const retiredMatch = file.match(/^\d{8}_([^_]+)/);
    if (retiredMatch && RETIRED_CHANNELS.has(retiredMatch[1])) {
      console.log(`  Skipping ${file}: channel '${retiredMatch[1]}' is retired`);
      continue;
    }

    // Electrek from the cutover on is summarized once per day by
    // electrek-daily.js, not per article (see ELECTREK_DIGEST_FROM).
    if (retiredMatch && retiredMatch[1] === 'electrek' && file.slice(0, 8) >= ELECTREK_DIGEST_FROM) {
      console.log(`  Skipping ${file}: Electrek goes into the daily digest`);
      continue;
    }

    // Parse the transcript file header
    const content = fs.readFileSync(path.join(NEWS_DIR, file), 'utf-8');
    const lines = content.split('\n');

    const meta = {};
    for (const line of lines) {
      if (line.startsWith('─')) break;
      const match = line.replace(/\r$/, '').match(/^(\w[\w\s]*?):\s+(.+)$/);
      if (match) {
        meta[match[1].trim().toLowerCase()] = match[2].trim();
      }
    }

    // Detect content type
    const isXDaily = file.includes('_xdaily');
    const isArticle = meta.source !== undefined;

    // Extract content body
    let transcript;
    if (isXDaily) {
      // xdaily format: header lines, then blank line, then posts
      // Handle both \r\n and \n line endings
      const blankMatch = content.match(/\r?\n\r?\n/);
      transcript = blankMatch ? content.slice(blankMatch.index + blankMatch[0].length).trim() : null;
    } else {
      // YouTube format: body after ───── separator
      const sepIdx = content.indexOf('─'.repeat(5));
      transcript = sepIdx !== -1
        ? content.slice(sepIdx).replace(/^─+\n+/, '').trim()
        : null;
    }

    if (!transcript) {
      console.log(`  Skipping ${file}: no ${isXDaily ? 'posts' : 'transcript'} body found`);
      continue;
    }

    // Extract channel from filename: YYYYMMDD_channel_NN_...
    const channelMatch = file.match(/^\d{8}_([^_]+)/);
    const channel = channelMatch ? channelMatch[1] : meta.channel || 'unknown';

    transcripts.push({
      filename: file,
      summaryFilename: summaryName,
      channel,
      title: meta.title || (isXDaily ? `Sawyer Merritt — Daily X Summary (${meta.date || 'unknown'})` : file),
      published: meta.published || (meta.date ? `${meta.date} 00:00:00 UTC` : ''),
      url: meta.url || '',
      author: meta.author || '',
      transcript,
      isXDaily,
      isArticle,
    });
  }

  return transcripts;
}

// ── Prompt Building ──────────────────────────────────────

function buildPrompt(channel, title, transcript, published, { isXDaily = false, isArticle = false, author = '' } = {}) {
  const promptFile = isXDaily
    ? path.resolve('scripts/pipeline/prompt-xdaily.md')
    : isArticle
      ? path.resolve('scripts/pipeline/prompt-article.md')
      : PROMPT_FILE;
  let template = fs.readFileSync(promptFile, 'utf-8');

  // Build corrections string
  const corrStr = Object.entries(CORRECTIONS)
    .map(([wrong, right]) => `- "${wrong}" → "${right}"`)
    .join('\n');

  // Load watchlist for targeted fact extraction
  const wl = loadWatchlist();
  const watchlistDcf = wl.dcf_enabled !== false
    ? (wl.dcf_inputs || []).map(d => `- ${d.watch} → field: \`${d.field}\``).join('\n')
    : '(DCF extraction is currently paused — do not emit dcf_input facts)';
  const watchlistInterviews = (wl.interview_watch || []).map(p => `- ${p}`).join('\n');

  const pubDate = published ? published.split(' ')[0] : new Date().toISOString().split('T')[0];
  const year = pubDate.slice(0, 4);

  template = template.replace('{{CORRECTIONS}}', corrStr);
  template = template.replace('{{WATCHLIST_DCF}}', watchlistDcf);
  template = template.replace('{{WATCHLIST_INTERVIEWS}}', watchlistInterviews);
  template = template.replace('{{YEAR}}', year);
  // {{PUBLISH_DATE}} appears in both the Interview Mentions and Date Context sections
  template = template.replaceAll('{{PUBLISH_DATE}}', pubDate);
  template = template.replace('{{CHANNEL}}', channel);
  template = template.replace('{{TITLE}}', title);
  template = template.replace('{{AUTHOR}}', author);
  template = template.replace('{{FACT_LEDGER}}', buildFactLedger({ asOf: pubDate }));
  template = template.replace('{{STOCK_DATA}}', getStockBlock());
  template = template.replace('{{TRANSCRIPT}}', transcript);

  return template;
}

// ── Batch API ────────────────────────────────────────────

async function submitBatch(client, requests) {
  console.log(`\nSubmitting batch with ${requests.length} request(s)...`);

  const batch = await client.messages.batches.create({
    // req.fallback: MODEL refused this item in an earlier batch (see
    // writeBatchResults), so the retry goes to FALLBACK_MODEL with its own
    // thinking setting - MODEL's THINKING is a 400 on any other model.
    requests: requests.map(req => ({
      custom_id: req.id,
      params: {
        model: req.fallback ? FALLBACK_MODEL : MODEL,
        max_tokens: 16000,
        thinking: req.fallback ? FALLBACK_THINKING : THINKING,
        messages: [{ role: 'user', content: req.prompt }],
      },
    })),
  });

  console.log(`Batch created: ${batch.id}`);
  return batch;
}

async function pollBatch(client, batchId, maxWaitMs = 7200_000) {
  const startTime = Date.now();
  const pollInterval = 30_000; // 30 seconds

  while (Date.now() - startTime < maxWaitMs) {
    const batch = await client.messages.batches.retrieve(batchId);
    console.log(`  Batch status: ${batch.processing_status} (${Math.round((Date.now() - startTime) / 60000)}m elapsed)`);

    if (batch.processing_status === 'ended') {
      return batch;
    }

    await new Promise(r => setTimeout(r, pollInterval));
  }

  console.log(`  Batch timed out after ${maxWaitMs / 60000}m`);
  return null;
}

async function* getBatchResults(client, batchId) {
  const results = await client.messages.batches.results(batchId);
  for await (const result of results) {
    yield result;
  }
}

// ── Direct (non-batch) API ───────────────────────────────

async function processDirectly(client, transcripts, state) {
  const MAX_RETRIES = 3;
  const RETRY_DELAYS = [15_000, 30_000, 60_000]; // 15s, 30s, 60s backoff

  console.log(`\n=== Processing ${transcripts.length} transcript(s) directly ===`);

  for (const t of transcripts) {
    console.log(`\n  Processing: ${t.title}`);
    const prompt = buildPrompt(t.channel, t.title, t.transcript, t.published, { isXDaily: t.isXDaily, isArticle: t.isArticle, author: t.author });

    let success = false;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        if (attempt > 0) {
          const delay = RETRY_DELAYS[attempt - 1];
          console.log(`  Retry ${attempt}/${MAX_RETRIES} after ${delay / 1000}s...`);
          await new Promise(r => setTimeout(r, delay));
        }

        const msg = await createMessage(client, prompt);

        const text = textOf(msg);
        const parsed = parseResult(text);
        const { input_tokens: inputTokens, output_tokens: outputTokens } = msg.usage;

        writeSummaryFile(t, parsed, null, inputTokens, outputTokens, { direct: true, model: msg.model });
        saveExtractedFacts(parsed.keyFacts, t);

        const pricing = PRICING_DIRECT;
        const cost = (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
        logCost({
          date: new Date().toISOString(),
          filename: t.filename,
          title: t.title,
          channel: t.channel,
          mode: 'direct',
          inputTokens,
          outputTokens,
          cost,
        });

        state.processed[t.filename] = {
          title: t.title,
          channel: t.channel,
          processedAt: new Date().toISOString(),
        };
        saveState(state);
        success = true;
        break;
      } catch (err) {
        const isRetryable = err.status === 429 || err.status === 529 || err.status === 424 || err.status === 503;
        console.log(`  FAILED (attempt ${attempt + 1}/${MAX_RETRIES + 1}): ${err.message}`);
        if (!isRetryable || attempt === MAX_RETRIES) {
          console.log(`  Skipping: ${t.filename}`);
          break;
        }
      }
    }
  }

  // Rebuild news.json
  console.log('\n=== Rebuilding news.json ===');
  const { execSync } = await import('child_process');
  execSync('node scripts/build-news.js', { stdio: 'inherit' });

  console.log('\n=== Pipeline complete (direct mode) ===');
}

// ── Result Parsing ───────────────────────────────────────

function parseResult(text) {
  const categoriesMatch = text.match(/<categories>\s*([\s\S]*?)\s*<\/categories>/);
  const relevanceMatch = text.match(/<relevance>\s*([\s\S]*?)\s*<\/relevance>/);
  const summaryMatch = text.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/);
  const factsMatch = text.match(/<key_facts>\s*([\s\S]*?)\s*<\/key_facts>/);

  const categories = categoriesMatch
    ? categoriesMatch[1].split(',').map(c => c.trim()).filter(Boolean)
    : [];

  // "tangential — mostly a film-industry commentary..." → level + note.
  // Absent or unparseable relevance means the summary stays visible.
  let relevance = null;
  if (relevanceMatch) {
    const m = relevanceMatch[1].trim().match(/^(core|tangential|off-topic)\b\s*(?:[—–:-]+\s*)?([\s\S]*)$/i);
    if (m) relevance = { level: m[1].toLowerCase(), note: m[2].trim().replace(/\s+/g, ' ') };
    else console.log('  Warning: could not parse relevance block');
  }

  // "tesla" / "spacex" / "both" / "none". Absent or unparseable topic means
  // no Topic header and no badge (legacy summaries, TTT briefs). "none" is
  // the explicit way to say the content is about neither company — it is
  // recorded, not dropped, so the feed can render a dim [OFFTOPIC] badge
  // rather than forcing the least-wrong company tag onto German politics.
  const topicMatch = text.match(/<topic>\s*([\s\S]*?)\s*<\/topic>/);
  let topic = null;
  if (topicMatch) {
    const m = topicMatch[1].trim().match(/^(tesla|spacex|both|none)\b/i);
    if (m) topic = m[1].toLowerCase();
    else console.log('  Warning: could not parse topic block');
  }

  const summary = summaryMatch ? summaryMatch[1].trim() : text;

  let keyFacts = [];
  if (factsMatch) {
    try {
      keyFacts = JSON.parse(factsMatch[1]);
    } catch {
      console.log('  Warning: could not parse key_facts JSON');
    }
  }

  return { categories, relevance, topic, summary, keyFacts };
}

// ── Summary File Writing ─────────────────────────────────

// `model`: the model that actually served the summary (msg.model), which differs
// from MODEL when a refusal sent the request to FALLBACK_MODEL.
function writeSummaryFile(transcript, result, batchId, inputTokens, outputTokens, { direct = false, cli = false, model = MODEL } = {}) {
  const pricing = direct ? PRICING_DIRECT : PRICING;
  const cost = cli ? 0 : (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
  const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');

  const headerLines = [
    `${transcript.isArticle ? 'Source' : 'Channel'}:     ${transcript.channel}`,
    `Title:       ${transcript.title}`,
    ...(transcript.author ? [`Author:      ${transcript.author}`] : []),
    ...(transcript.url ? [`URL:         ${transcript.url}`] : []),
    `Published:   ${transcript.published}`,
    `Summarized:  ${now}`,
    `Model:       ${model} [${cli ? 'cli' : direct ? 'direct' : 'batch'}]`,
    ...(batchId ? [`Batch ID:    ${batchId}`] : []),
    `Cost:        $${cost.toFixed(5)} (${inputTokens} in / ${outputTokens} out tokens${cli ? ', subscription' : ''})`,
  ];
  if (transcript.isXDaily) {
    headerLines.push(`Source:      X/@SawyerMerritt`);
  }
  if (result.relevance) {
    headerLines.push(`Relevance:   ${result.relevance.level}${result.relevance.note ? ` — ${result.relevance.note}` : ''}`);
    if (result.relevance.level !== 'core') {
      console.log(`  Relevance: ${result.relevance.level} — hidden from feed pending review`);
    }
  }
  if (result.topic) {
    headerLines.push(`Topic:       ${result.topic}`);
  }
  headerLines.push(
    `Categories:  ${result.categories.join(', ')}`,
    '─'.repeat(60),
    '',
    result.summary,
  );
  const header = headerLines.join('\n');

  fs.writeFileSync(path.join(NEWS_DIR, transcript.summaryFilename), header);
  console.log(`  Written: ${transcript.summaryFilename}`);

  return { filename: transcript.summaryFilename, cost, inputTokens, outputTokens };
}

// ── Fact Persistence ────────────────────────────────────

function loadWatchlist() {
  if (!fs.existsSync(WATCHLIST_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(WATCHLIST_FILE, 'utf-8')); } catch { return {}; }
}

// Five channels reacting to the same Dimon interview should produce one queue
// item, not five. Two mentions are duplicates when the person matches and the
// venues share a meaningful word, within a 14-day extraction window.
function venueTokens(venue) {
  const STOP = new Set(['the', 'and', 'with', 'show', 'podcast', 'interview', 'event', 'summit', 'live']);
  return String(venue || '').toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 4 && !STOP.has(t));
}

// The interview_watch list is the whitelist of people worth a queue item.
// LLM extraction drifts and tags any Tesla-adjacent figure (SpaceX execs,
// sell-side analysts, rival-company CEOs); enforce the list deterministically.
function cleanName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')   // drop role parentheticals: "Vaibhav Taneja (Tesla CFO)"
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isWatchedPerson(person, watchlist) {
  const p = cleanName(person);
  if (!p) return false;
  return (watchlist.interview_watch || []).some(w => {
    const wn = cleanName(w);
    return wn && (p.includes(wn) || wn.includes(p));
  });
}

// A lead you can't name a venue for isn't actionable — you can't resolve
// "unspecified interview" to a URL. Drop it rather than queue a dead end.
function hasVagueVenue(venue) {
  const v = String(venue || '').toLowerCase();
  if (!v.trim()) return true;
  return /\b(unspecified|unknown|unnamed|not named|not specified|not identified|no host|platform unspecified)\b/.test(v);
}

function isDuplicateInterviewMention(fact, existing) {
  const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
  const tokens = new Set(venueTokens(fact.venue));
  const person = String(fact.person || '').toLowerCase();
  return existing.some(e =>
    e.type === 'interview_mention' &&
    new Date(e.extractedAt).getTime() > cutoff &&
    String(e.person || '').toLowerCase() === person &&
    venueTokens(e.venue).some(t => tokens.has(t))
  );
}

function loadExtractedFacts() {
  if (!fs.existsSync(EXTRACTED_FACTS_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(EXTRACTED_FACTS_FILE, 'utf-8')); } catch { return []; }
}

function saveExtractedFacts(keyFacts, transcript) {
  if (!keyFacts || keyFacts.length === 0) return;

  const existing = loadExtractedFacts();
  const newFacts = screenFacts(keyFacts, transcript, existing);
  if (newFacts.length === 0) return;

  existing.push(...newFacts);
  fs.writeFileSync(EXTRACTED_FACTS_FILE, JSON.stringify(existing, null, 2));
  console.log(`  Saved ${newFacts.length} fact(s) to review queue`);
}

// CLI backend: screen now (watchlist, vague venue) but leave the duplicate check
// to ingestion, which sees the real extracted-facts.json.
function saveFactsToInbox(keyFacts, transcript) {
  if (!keyFacts || keyFacts.length === 0) return;
  const facts = screenFacts(keyFacts, transcript, []);
  if (facts.length === 0) return;
  fs.mkdirSync(FACTS_INBOX_DIR, { recursive: true });
  fs.writeFileSync(path.join(FACTS_INBOX_DIR, transcript.summaryFilename.replace(/\.txt$/, '.json')), JSON.stringify(facts, null, 2));
  console.log(`  Queued ${facts.length} fact(s) in facts-inbox/ for the next Actions run`);
}

// Actions (API backend): merge facts the Mac Mini queued, then delete the inbox
// files. Runs inside the "Run summary pipeline" step, i.e. after the workflow's
// before-count, so the interview-lead issue picks these up as this run's new leads.
function ingestFactsInbox() {
  if (!fs.existsSync(FACTS_INBOX_DIR)) return;
  const files = fs.readdirSync(FACTS_INBOX_DIR).filter(f => f.endsWith('.json'));
  if (files.length === 0) return;

  const existing = loadExtractedFacts();
  let added = 0;
  for (const file of files) {
    const full = path.join(FACTS_INBOX_DIR, file);
    let facts = [];
    try { facts = JSON.parse(fs.readFileSync(full, 'utf-8')); } catch { console.log(`  Warning: unreadable facts-inbox/${file}, discarded`); }
    for (const f of facts) {
      if (f.type === 'interview_mention' && isDuplicateInterviewMention(f, existing)) {
        console.log(`  Skipping duplicate interview mention: ${f.person} @ ${f.venue}`);
        continue;
      }
      existing.push(f);
      added++;
    }
    fs.unlinkSync(full);
  }
  fs.writeFileSync(EXTRACTED_FACTS_FILE, JSON.stringify(existing, null, 2));
  console.log(`Ingested ${added} fact(s) from ${files.length} facts-inbox file(s)`);
}

function screenFacts(keyFacts, transcript, existing) {
  const wl = loadWatchlist();
  const dcfEnabled = wl.dcf_enabled !== false;
  return keyFacts
    .filter(f => (dcfEnabled && f.type === 'dcf_input') || (f.type === 'interview_mention' && f.person && f.venue))
    .filter(f => {
      if (f.type !== 'interview_mention') return true;
      if (!isWatchedPerson(f.person, wl)) {
        console.log(`  Skipping off-watchlist interview mention: ${f.person}`);
        return false;
      }
      if (hasVagueVenue(f.venue)) {
        console.log(`  Skipping vague-venue interview mention: ${f.person} @ ${f.venue}`);
        return false;
      }
      if (isDuplicateInterviewMention(f, existing)) {
        console.log(`  Skipping duplicate interview mention: ${f.person} @ ${f.venue}`);
        return false;
      }
      return true;
    })
    .map(f => ({
      ...f,
      source: transcript.summaryFilename,
      channel: transcript.channel,
      extractedAt: new Date().toISOString(),
      status: 'pending',
    }));
}

// ── CLI backend (Mac Mini) ──────────────────────────────

// Summarizes on the Claude subscription. Anything it does not finish (kill switch
// off, no stock grounding, CLI error, usage limit) is simply left without a
// summary: the Mac Mini pushes the transcript anyway, and the Actions API path
// summarizes it exactly as before. So the CLI can only ever SAVE money; when it
// fails the fallback is today's pipeline, never a gap.
async function runCli() {
  if (!CLI_SUMMARIES_ENABLED) {
    console.log('CLI summaries are switched off (CLI_SUMMARIES_ENABLED in config.js) - leaving transcripts for the API path.');
    return;
  }

  // Overlap guard: the hourly monitor and ad-hoc downloads can both call this on
  // the Mac Mini, and two runs would summarize the same transcript twice. mkdir is
  // atomic; a lock older than the worst-case run is a crashed run's leftover.
  const LOCK_DIR = path.resolve('scripts/pipeline/.cli-lock');
  try {
    fs.mkdirSync(LOCK_DIR);
  } catch {
    const ageMin = (Date.now() - fs.statSync(LOCK_DIR).mtimeMs) / 60000;
    if (ageMin < 90) {
      console.log(`Another CLI run holds the lock (${ageMin.toFixed(0)}m old) - leaving this run's transcripts to it or the API path.`);
      return;
    }
    console.log(`Removing stale CLI lock (${ageMin.toFixed(0)}m old)`);
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
    fs.mkdirSync(LOCK_DIR);
  }
  try {
    await runCliLocked();
  } finally {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

async function runCliLocked() {
  console.log('\n=== Scanning for unsummarized transcripts (CLI backend) ===');
  const transcripts = findUnsummarizedTranscripts();
  console.log(`Found ${transcripts.length} transcript(s) needing summaries`);
  if (transcripts.length === 0) return;

  // Daily cap protects the Pro quota shared with Alfred; overflow goes to the API path.
  const usedToday = cliSummariesToday();
  const allowed = Math.max(0, CLI_DAILY_CAP - usedToday);
  if (allowed === 0) {
    console.log(`Daily CLI cap reached (${usedToday}/${CLI_DAILY_CAP} today, UTC) - leaving transcripts for the API path.`);
    return;
  }
  if (transcripts.length > allowed) {
    console.log(`Daily CLI cap: ${usedToday}/${CLI_DAILY_CAP} used today, summarizing ${allowed}; the other ${transcripts.length - allowed} go to the API path.`);
  }
  const batch = transcripts.slice(0, allowed);

  // No silent quality loss: the API path gets the price table from the GitHub
  // runners, so if the Mac Mini cannot fetch it, let the API path do the work.
  await loadStockBlock();
  if (!getStockBlock()) {
    console.log('Stock grounding unavailable from this machine - leaving transcripts for the API path.');
    return;
  }

  let done = 0;
  for (const t of batch) {
    console.log(`\n  Processing: ${t.title}`);
    const prompt = buildPrompt(t.channel, t.title, t.transcript, t.published, { isXDaily: t.isXDaily, isArticle: t.isArticle, author: t.author });
    try {
      const r = await completeViaCli(prompt, { model: MODEL });
      const parsed = parseResult(r.text);
      if (!/<summary>/.test(r.text)) throw new Error('response has no <summary> block');
      writeSummaryFile(t, parsed, null, r.inputTokens, r.outputTokens, { cli: true });
      saveFactsToInbox(parsed.keyFacts, t);
      logCliCost({
        date: new Date().toISOString(),
        filename: t.filename,
        title: t.title,
        channel: t.channel,
        mode: 'cli',
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cost: 0,
        apiEquivalentUsd: Number(r.listCostUsd.toFixed(6)),
      });
      done++;
    } catch (err) {
      console.log(`  CLI FAILED: ${err.message} - left for the API path`);
      if (err.auth) {
        console.log('  CLI login failed (expired or missing) - stopping; the rest go to the API path. Re-login on the Mac Mini.');
        break;
      }
      if (err.limit) {
        console.log('  Subscription usage limit reached - stopping; the rest go to the API path.');
        break;
      }
    }
  }
  console.log(`\n=== CLI backend: ${done}/${transcripts.length} summarized, ${transcripts.length - done} left for the API path ===`);
}

function cliSummariesToday() {
  if (!fs.existsSync(COSTS_CLI_FILE)) return 0;
  let costs;
  try { costs = JSON.parse(fs.readFileSync(COSTS_CLI_FILE, 'utf-8')); } catch { return 0; }
  const today = new Date().toISOString().slice(0, 10);
  return costs.filter(c => c.mode === 'cli' && typeof c.date === 'string' && c.date.startsWith(today)).length;
}

function logCliCost(entry) {
  let costs = [];
  if (fs.existsSync(COSTS_CLI_FILE)) {
    try { costs = JSON.parse(fs.readFileSync(COSTS_CLI_FILE, 'utf-8')); } catch { costs = []; }
  }
  costs.push(entry);
  fs.writeFileSync(COSTS_CLI_FILE, JSON.stringify(costs, null, 2));
  console.log(`  Subscription call: ${entry.inputTokens} in / ${entry.outputTokens} out (API list price would be $${entry.apiEquivalentUsd.toFixed(4)})`);
}

// ── Main Pipeline ────────────────────────────────────────

async function main() {
  if (BACKEND === 'cli') {
    await runCli();
    return;
  }
  if (BACKEND !== 'api') {
    console.error(`Unknown backend '${BACKEND}' (expected api or cli)`);
    process.exit(1);
  }

  ingestFactsInbox();

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('ANTHROPIC_API_KEY environment variable is required');
    process.exit(1);
  }

  const client = new Anthropic({ apiKey });
  const state = loadState();

  // Fetch TSLA reference prices once for all prompts this run (best-effort)
  await loadStockBlock();

  // Check for pending batch from previous run
  if (state.pendingBatch) {
    const submittedAt = new Date(state.pendingBatch.submittedAt);
    const ageHours = (Date.now() - submittedAt.getTime()) / (1000 * 60 * 60);

    if (ageHours > 4) {
      console.log(`Pending batch ${state.pendingBatch.batchId} is ${ageHours.toFixed(1)}h old — clearing stuck state`);
      const stuckId = state.pendingBatch.batchId;
      const stuckTranscripts = state.pendingBatch.transcripts || [];
      // Cancel, then COLLECT whatever already finished before dropping the batch.
      // Requests that succeeded are billed by Anthropic whether or not we read them,
      // and results 404 until the batch reaches `ended` — so the drain has to come
      // after the cancel settles, not before it. Skipping this silently discarded
      // paid summaries on 2026-08-12, 08-27 and 09-02.
      try {
        await client.messages.batches.cancel(stuckId);
        console.log('  Batch cancel requested');
      } catch (e) {
        console.log(`  Could not cancel batch: ${e.message}`);
      }
      try {
        const settled = await pollBatch(client, stuckId, 10 * 60 * 1000);
        if (settled) {
          console.log('  Draining any results that completed before the cancel');
          const dropped = await writeBatchResults(client, stuckId, stuckTranscripts, state);
          const saved = stuckTranscripts.length - dropped.length;
          if (saved > 0) console.log(`  Recovered ${saved} completed summar${saved === 1 ? 'y' : 'ies'} from the cancelled batch`);
        } else {
          console.log('  Batch did not settle within 10m — abandoning without a drain');
        }
      } catch (e) {
        console.log(`  Could not drain cancelled batch: ${e.message}`);
      }
      state.pendingBatch = null;
      saveState(state);
      // Fall through to process new transcripts
    } else {
      console.log(`Found pending batch: ${state.pendingBatch.batchId} (${ageHours.toFixed(1)}h old)`);
      await processPendingBatch(client, state);
      return;
    }
  }

  // Step 1: Find transcript files without summaries
  console.log('\n=== Scanning for unsummarized transcripts ===');
  const transcripts = findUnsummarizedTranscripts();
  console.log(`Found ${transcripts.length} transcript(s) needing summaries`);

  if (transcripts.length === 0) {
    console.log('\nAll transcripts have summaries. Done.');
    return;
  }

  for (const t of transcripts) {
    console.log(`  ${t.filename} (${t.transcript.length} chars)`);
  }

  // Direct mode: process one-by-one via Messages API (fast, 2x cost)
  if (DIRECT_MODE) {
    await processDirectly(client, transcripts, state);
    return;
  }

  // Step 2: Build prompts and submit batch
  console.log(`\n=== Building prompts and submitting batch ===`);
  const requests = transcripts.map(t => ({
    id: t.filename.replace('.txt', '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
    prompt: buildPrompt(t.channel, t.title, t.transcript, t.published, { isXDaily: t.isXDaily, isArticle: t.isArticle, author: t.author }),
  }));

  const batch = await submitBatch(client, requests);

  // Save state with pending batch info
  state.pendingBatch = {
    batchId: batch.id,
    transcripts: transcripts.map(t => ({
      filename: t.filename,
      summaryFilename: t.summaryFilename,
      channel: t.channel,
      title: t.title,
      published: t.published,
      isXDaily: t.isXDaily || false,
    })),
    submittedAt: new Date().toISOString(),
  };
  saveState(state);

  // Step 3: Poll for results
  console.log(`\n=== Waiting for batch to complete ===`);
  await processPendingBatch(client, state);
}

// Write summaries for every succeeded request in an ENDED batch.
// Returns the transcripts whose requests did not succeed.
// Shared by the normal completion path and the stuck-batch guard, so a
// cancelled batch still yields whatever Anthropic already finished and billed.
async function writeBatchResults(client, batchId, transcripts, state) {
  const transcriptMap = new Map(transcripts.map(t => [t.filename.replace('.txt', '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), t]));
  const failedTranscripts = [];

  for await (const result of getBatchResults(client, batchId)) {
    const transcript = transcriptMap.get(result.custom_id);
    if (!transcript) continue;

    console.log(`\n  Processing: ${transcript.title}`);

    // A refusal is a "succeeded" result with no usable summary. Treat it as a
    // failure so the retry batch re-sends it, flagged to go to FALLBACK_MODEL.
    if (result.result.type === 'succeeded' && result.result.message.stop_reason === 'refusal') {
      const category = result.result.message.stop_details?.category ?? 'unknown';
      console.log(`  ${result.result.message.model} declined (refusal, category ${category}) - retry goes to ${FALLBACK_MODEL}`);
      console.error(`::warning::${transcript.filename}: refused (category ${category}); retrying on ${FALLBACK_MODEL}`);
      failedTranscripts.push({ ...transcript, refused: true });
    } else if (result.result.type === 'succeeded') {
      const msg = result.result.message;
      const text = textOf(msg);
      const parsed = parseResult(text);
      const inputTokens = msg.usage.input_tokens;
      const outputTokens = msg.usage.output_tokens;

      writeSummaryFile(transcript, parsed, batchId, inputTokens, outputTokens, { model: msg.model });
      saveExtractedFacts(parsed.keyFacts, transcript);

      logCost({
        date: new Date().toISOString(),
        filename: transcript.filename,
        title: transcript.title,
        channel: transcript.channel,
        batchId,
        inputTokens,
        outputTokens,
        cost: (inputTokens / 1_000_000) * PRICING.input + (outputTokens / 1_000_000) * PRICING.output,
      });

      // Mark as processed
      state.processed[transcript.filename] = {
        title: transcript.title,
        channel: transcript.channel,
        processedAt: new Date().toISOString(),
      };
    } else {
      console.log(`  FAILED: ${result.result.type}`);
      console.log(`  Error details: ${JSON.stringify(result.result.error || result.result)}`);
      failedTranscripts.push(transcript);
    }
  }

  return failedTranscripts;
}

async function processPendingBatch(client, state) {
  const MAX_RETRIES = 3;
  const RETRY_DELAY_MS = 20 * 60 * 1000; // 20 minutes

  let { batchId, transcripts } = state.pendingBatch;
  let attempt = state.pendingBatch.attempt || 1;

  const batch = await pollBatch(client, batchId);
  if (!batch) {
    console.log('Batch not yet complete. Will retry on next run.');
    saveState(state);
    return;
  }

  // Process results
  console.log(`\n=== Processing batch results (attempt ${attempt}/${MAX_RETRIES + 1}) ===`);
  const failedTranscripts = await writeBatchResults(client, batchId, transcripts, state);

  // Clear pending batch
  state.pendingBatch = null;
  saveState(state);

  // Retry failed items
  if (failedTranscripts.length > 0 && attempt <= MAX_RETRIES) {
    console.log(`\n=== ${failedTranscripts.length} item(s) failed — retrying in 20 minutes (attempt ${attempt + 1}/${MAX_RETRIES + 1}) ===`);
    await new Promise(r => setTimeout(r, RETRY_DELAY_MS));

    // Re-read transcripts from disk to build prompts
    const retryRequests = failedTranscripts.map(t => {
      const content = fs.readFileSync(path.join(NEWS_DIR, t.filename), 'utf-8');
      const isXDaily = t.filename.includes('_xdaily');
      let transcript;
      if (isXDaily) {
        const blankMatch = content.match(/\r?\n\r?\n/);
        transcript = blankMatch ? content.slice(blankMatch.index + blankMatch[0].length).trim() : '';
      } else {
        const sepIdx = content.indexOf('─'.repeat(5));
        transcript = sepIdx !== -1 ? content.slice(sepIdx).replace(/^─+\n+/, '').trim() : '';
      }
      return {
        id: t.filename.replace('.txt', '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
        prompt: buildPrompt(t.channel, t.title, transcript, t.published, { isXDaily, isArticle: t.isArticle, author: t.author }),
        fallback: !!t.refused,
      };
    });

    const retryBatch = await submitBatch(client, retryRequests);

    state.pendingBatch = {
      batchId: retryBatch.id,
      transcripts: failedTranscripts,
      submittedAt: new Date().toISOString(),
      attempt: attempt + 1,
    };
    saveState(state);

    console.log(`\n=== Waiting for retry batch to complete ===`);
    await processPendingBatch(client, state);
    return;
  } else if (failedTranscripts.length > 0) {
    console.log(`\n=== ${failedTranscripts.length} item(s) still failed after ${MAX_RETRIES + 1} attempts ===`);
    for (const t of failedTranscripts) {
      console.log(`  - ${t.filename}: ${t.title}`);
    }
  }

  // Rebuild news.json
  console.log('\n=== Rebuilding news.json ===');
  const { execSync } = await import('child_process');
  execSync('node scripts/build-news.js', { stdio: 'inherit' });

  console.log('\n=== Pipeline complete ===');
}

main().catch(err => {
  console.error('Pipeline failed:', err);
  process.exit(1);
});
