import fs from 'fs';
import path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { MODEL, PRICING_DIRECT } from './config.js';
import { createMessage, textOf } from './llm-api.js';
import { completeViaCli } from './llm-cli.js';
import { formatCanonicalTrackerBlock } from './kb-tracker.js';

// ── Configuration ────────────────────────────────────────

const NEWS_DIR = path.resolve('news');
const COSTS_FILE = path.resolve('scripts/pipeline/costs.json');
const PROMPT_FILE = path.resolve('scripts/pipeline/prompt-weekly.md');
const KB_FILE = path.resolve('src/data/knowledge-base.json');
const PREV_WEEKLY_COUNT = 4;
const MIN_DAILY_BRIEFS = 3; // need at least this many daily briefs to bother

// ── Date Helpers ─────────────────────────────────────────

// Default target date: the current week's Monday (UTC). The target date is the
// publish day (Monday); the week covered runs from (target - 7) to (target - 1)
// — Monday through Sunday. Snapping to Monday keeps the already-exists guard
// effective on non-Monday workflow dispatches (which run the weekly step too):
// they resolve to the same Monday-dated file instead of minting a mid-week one.
function getTargetDate() {
  const explicit = process.argv.find(a => a.startsWith('--date='));
  if (explicit) return explicit.slice('--date='.length);
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function slug(dateStr) {
  return dateStr.replace(/-/g, '');
}

function dateAddDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function humanDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function weekRangeLabel(start, end) {
  const startStr = humanDate(start);
  const endStr = humanDate(end);
  const year = new Date(end + 'T00:00:00Z').getUTCFullYear();
  return `${startStr} – ${endStr}, ${year}`;
}

// ── Cost Tracking ────────────────────────────────────────

function logCost(entry) {
  let costs = [];
  if (fs.existsSync(COSTS_FILE)) {
    costs = JSON.parse(fs.readFileSync(COSTS_FILE, 'utf-8'));
  }
  costs.push(entry);
  fs.writeFileSync(COSTS_FILE, JSON.stringify(costs, null, 2));
  console.log(`  Cost: $${entry.cost.toFixed(5)} (${entry.inputTokens} in / ${entry.outputTokens} out)`);
}

// The weekly `## Unsupervised Robotaxi Fleet` table was removed 2026-06-19.
// RobotaxiTracker.com stopped updating on 2026-05-09, so the table only
// restated frozen numbers every week. The live Daily Feed tile still surfaces
// the counts with an explicit staleness badge.

// ── Source Collection ────────────────────────────────────

function collectDailyBriefs(weekStart) {
  const briefs = [];
  for (let i = 0; i < 7; i++) {
    const date = dateAddDays(weekStart, i);
    const filename = `${slug(date)}_ttt_00_executive_summary.txt`;
    const filepath = path.join(NEWS_DIR, filename);
    if (!fs.existsSync(filepath)) continue;
    const content = fs.readFileSync(filepath, 'utf-8');
    briefs.push({ date, filename, content });
  }
  return briefs;
}

function collectPreviousWeeklyBriefs(targetDate, n) {
  const all = fs.readdirSync(NEWS_DIR)
    .filter(f => f.endsWith('_ttt_99_weekly_brief_summary.txt'));
  const filtered = all.filter(f => {
    const m = f.match(/^(\d{8})_/);
    if (!m) return false;
    const d = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
    return d < targetDate;
  });
  filtered.sort();
  const recent = filtered.slice(-n);
  return recent.map(filename => ({
    filename,
    content: fs.readFileSync(path.join(NEWS_DIR, filename), 'utf-8'),
  }));
}

// ── Prompt Construction ──────────────────────────────────

function buildPrompt(weekStart, weekEnd, dailyBriefs, prevWeeklyBriefs) {
  const tpl = fs.readFileSync(PROMPT_FILE, 'utf-8');
  const year = new Date(weekEnd + 'T00:00:00Z').getUTCFullYear();
  const weekRange = weekRangeLabel(weekStart, weekEnd);

  const dailyBriefsBlock = dailyBriefs.map((b, i) => {
    return `### Daily Brief ${i + 1}: ${b.date}\n\n${b.content}`;
  }).join('\n\n---\n\n');

  const prevBriefsBlock = prevWeeklyBriefs.length === 0
    ? 'None — this is the first weekly brief.'
    : prevWeeklyBriefs.map((b, i) => {
        return `### Previous Weekly Brief ${i + 1}: ${b.filename}\n\n${b.content}`;
      }).join('\n\n---\n\n');

  return tpl
    .replace('{{YEAR}}', year)
    .replace(/\{\{WEEK_RANGE\}\}/g, weekRange)
    .replace('{{TRACKER_DATA}}', formatCanonicalTrackerBlock())
    .replace('{{PREVIOUS_BRIEF}}', prevBriefsBlock)
    .replace('{{DAILY_BRIEFS}}', dailyBriefsBlock);
}

// ── Result Parsing ───────────────────────────────────────

// Prefer a properly-balanced <brief>...</brief> block. If the LLM
// truncated mid-response or omitted a tag, fall back to stripping any
// orphan <brief> / </brief> lines from the raw output so the saved
// file is never polluted with the wrapper tags.
// The <reddit_bullets> block (expanded Brief bullets for the Reddit link
// post, which needs >=1000 chars of body text) is extracted first and
// removed, so it can never leak into the site-facing brief file.
function parseResult(text) {
  const redditMatch = text.match(/<reddit_bullets>\s*([\s\S]*?)\s*<\/reddit_bullets>/);
  const redditBullets = redditMatch ? redditMatch[1].trim() : null;
  const rest = text.replace(/<reddit_bullets>[\s\S]*?(<\/reddit_bullets>|$)/, '');
  const briefMatch = rest.match(/<brief>\s*([\s\S]*?)\s*<\/brief>/);
  if (briefMatch) return { brief: briefMatch[1].trim(), redditBullets };
  const stripped = rest.replace(/^<\/?(brief|reddit_bullets)>\s*$/gm, '').trim();
  return { brief: stripped, redditBullets };
}

// The prompt shows the output shape with bracketed placeholders
// (`- [Bullet 1.]`, `## [Category Name]`). On 2026-08-17 the model copied one
// of them verbatim into the Brief, and it rode through to news.json and the
// Reddit post. Drop any line that is nothing but a bracketed placeholder —
// real content never takes that form.
function stripTemplatePlaceholders(brief) {
  return brief
    .split('\n')
    .filter(line => !/^\s*(?:[-*]\s*)?\[[^\]]*\]\s*$/.test(line))
    .join('\n');
}

// The prompt never asks for `---` separators between sections, so whether
// the model emits them is formatting whim (2026-06-08 brief had none, all
// prior briefs did). Downstream consumers key on them — reddit-weekly.js
// locates section boundaries via `---`, and the site renders them as
// dividers — so rebuild the body with exactly one separator between
// `## ` sections regardless of what the model produced.
function normalizeSeparators(brief) {
  const out = [];
  for (const line of brief.split('\n')) {
    if (/^## /.test(line) && out.some(l => l.trim() !== '')) {
      while (out.length && ['', '---'].includes(out[out.length - 1].trim())) out.pop();
      out.push('', '---', '');
    }
    out.push(line);
  }
  return out.join('\n');
}

// 2026-11-30: the API run spent all 16,000 max_tokens without emitting a text
// block, and the script wrote a header-only brief anyway. It went live, broke
// reddit-weekly.js and fed the ledger refresh an empty week. Refuse to write
// anything that isn't a brief. No file means the Monday cron fallback retries,
// reddit-weekly.js skips, and ledger-refresh.js sees nothing new.
function briefProblem(brief) {
  if (!brief.trim()) return 'empty answer';
  if (!/^## Brief\s*$/m.test(brief)) return 'no "## Brief" section';
  return null;
}

function failBrief(problem, detail) {
  console.error(`::error::weekly-summary: ${problem} (${detail}) — no brief written. The Monday cron fallback retries; or rerun locally with --backend cli.`);
  process.exit(1);
}

// ── File Writing ─────────────────────────────────────────

function writeWeeklyBrief(targetDate, weekStart, weekEnd, parsed, { inputTokens, outputTokens, cost, sourceCount, backend = 'direct' }) {
  const filename = `${slug(targetDate)}_ttt_99_weekly_brief_summary.txt`;
  const now = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
  const weekRange = weekRangeLabel(weekStart, weekEnd);

  const headerLines = [
    `Channel:     ttt`,
    `Title:       Weekly Tesla Brief (${weekRange})`,
    `Published:   ${targetDate} 00:00 UTC`,
    `Summarized:  ${now}`,
    `Model:       ${MODEL} [${backend}]`,
    backend === 'cli'
      ? `Cost:        $0 subscription (API equivalent $${cost.toFixed(5)}; ${inputTokens} in / ${outputTokens} out tokens)`
      : `Cost:        $${cost.toFixed(5)} (${inputTokens} in / ${outputTokens} out tokens)`,
    `Sources:     ${sourceCount}`,
    `Categories:  Weekly Brief`,
    '─'.repeat(60),
    '',
  ];

  fs.writeFileSync(path.join(NEWS_DIR, filename), headerLines.join('\n') + normalizeSeparators(stripTemplatePlaceholders(parsed.brief)) + '\n');
  console.log(`  Written: ${filename}`);

  // Sidecar for reddit-weekly.js: expanded Brief bullets meeting Reddit's
  // 1000-char body minimum. Not a _summary.txt, so build-news.js ignores it.
  if (parsed.redditBullets) {
    const redditFilename = `${slug(targetDate)}_ttt_99_weekly_brief_reddit_bullets.txt`;
    fs.writeFileSync(path.join(NEWS_DIR, redditFilename), stripTemplatePlaceholders(parsed.redditBullets) + '\n');
    console.log(`  Written: ${redditFilename}`);
  } else {
    console.error('::warning::weekly-summary: model omitted <reddit_bullets> — reddit-weekly.js will fall back to the short Brief bullets, below the 1000-char Reddit body minimum');
  }
  return filename;
}

// ── Main ─────────────────────────────────────────────────

async function main() {
  const targetDate = getTargetDate();
  const weekStart = dateAddDays(targetDate, -7);
  const weekEnd = dateAddDays(targetDate, -1);
  console.log(`\n=== Building weekly brief for ${targetDate} (covers ${weekStart} – ${weekEnd}) ===`);

  // Skip if this week's brief was already generated (e.g. Mac Mini dispatched
  // the workflow at 05:45 and the delayed GitHub cron fires again hours later).
  const outFile = `${slug(targetDate)}_ttt_99_weekly_brief_summary.txt`;
  if (fs.existsSync(path.join(NEWS_DIR, outFile)) && !process.argv.includes('--force')) {
    console.log(`${outFile} already exists — skipping (use --force to regenerate).`);
    return;
  }

  const dailyBriefs = collectDailyBriefs(weekStart);
  console.log(`Found ${dailyBriefs.length} daily brief(s) for the week`);

  if (dailyBriefs.length < MIN_DAILY_BRIEFS) {
    console.log(`Insufficient daily briefs (<${MIN_DAILY_BRIEFS}) — skipping weekly brief.`);
    return;
  }

  const prevWeeklyBriefs = collectPreviousWeeklyBriefs(targetDate, PREV_WEEKLY_COUNT);
  console.log(`Found ${prevWeeklyBriefs.length} previous weekly brief(s) for context`);

  const prompt = buildPrompt(weekStart, weekEnd, dailyBriefs, prevWeeklyBriefs);

  // --backend cli: run through the local Claude subscription (llm-cli.js), $0.
  // Like interview-summary.js, nothing goes to costs.json; the header records
  // the API-equivalent price instead.
  const backendIdx = process.argv.indexOf('--backend');
  if (backendIdx !== -1 && process.argv[backendIdx + 1] === 'cli') {
    const r = await completeViaCli(prompt, { model: MODEL });
    console.log(`  CLI: ${r.inputTokens} in / ${r.outputTokens} out (thinking ${r.thinkingTokens}; subscription, not billed; API equivalent $${r.listCostUsd.toFixed(4)})`);
    const cliParsed = parseResult(r.text);
    const cliProblem = briefProblem(cliParsed.brief);
    if (cliProblem) failBrief(cliProblem, `CLI, ${r.outputTokens} out, ${r.thinkingTokens} thinking`);
    writeWeeklyBrief(targetDate, weekStart, weekEnd, cliParsed, {
      inputTokens: r.inputTokens, outputTokens: r.outputTokens, cost: r.listCostUsd,
      sourceCount: dailyBriefs.length, backend: 'cli',
    });
    console.log('\n=== Weekly brief complete ===');
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('ANTHROPIC_API_KEY not set — aborting.');
    process.exit(1);
  }

  const client = new Anthropic({ apiKey });

  const MAX_RETRIES = 3;
  const RETRY_DELAYS = [15_000, 30_000, 60_000];
  let msg = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        const delay = RETRY_DELAYS[attempt - 1];
        console.log(`  Retry ${attempt}/${MAX_RETRIES} after ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
      }
      msg = await createMessage(client, prompt);
      break;
    } catch (err) {
      const isRetryable = err.status === 429 || err.status === 529 || err.status === 424 || err.status === 503;
      console.log(`  FAILED (attempt ${attempt + 1}/${MAX_RETRIES + 1}): ${err.message}`);
      if (!isRetryable || attempt === MAX_RETRIES) {
        console.error('  Aborting weekly brief generation.');
        process.exit(1);
      }
    }
  }

  const text = textOf(msg);
  if (msg.stop_reason === 'max_tokens') {
    console.warn('  WARNING: response stopped at max_tokens — brief may be truncated and missing the closing </brief> tag.');
  }
  const parsed = parseResult(text);
  const { input_tokens: inputTokens, output_tokens: outputTokens } = msg.usage;
  const cost = (inputTokens / 1_000_000) * PRICING_DIRECT.input + (outputTokens / 1_000_000) * PRICING_DIRECT.output;

  // Log before validating: the call is billed whether or not it yields a brief.
  logCost({
    date: new Date().toISOString(),
    filename: `${slug(targetDate)}_ttt_99_weekly_brief_summary.txt`,
    title: `Weekly Tesla Brief (${weekRangeLabel(weekStart, weekEnd)})`,
    channel: 'ttt',
    mode: 'direct',
    inputTokens,
    outputTokens,
    cost,
  });

  const problem = briefProblem(parsed.brief);
  if (problem) {
    const blocks = msg.content.map(c => c.type).join(',') || 'none';
    failBrief(problem, `stop_reason ${msg.stop_reason}, ${outputTokens} out, content blocks: ${blocks}`);
  }

  writeWeeklyBrief(targetDate, weekStart, weekEnd, parsed, {
    inputTokens, outputTokens, cost, sourceCount: dailyBriefs.length,
  });

  console.log('\n=== Weekly brief complete ===');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
