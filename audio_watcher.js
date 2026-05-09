/**
 * PENDENT_PROJECT — audio_watcher.js
 *
 * Watches the AUDIO/ folder for new recordings.
 * When a file appears and is fully written (size is stable for 2 s),
 * it transcribes the audio via OpenAI Whisper and asks GPT to analyse it.
 * GPT must end its reply with one of: COLOR: green | yellow | red
 *
 * Processed files are moved to audio_processed/.
 *
 * Start:  node audio_watcher.js
 * Env:    copy .env.example → .env and fill in OPENAI_API_KEY
 */

'use strict';

require('dotenv').config();

const fs   = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const OpenAI   = require('openai');

// ── config ──────────────────────────────────────────────────────────────────
const AUDIO_DIR     = path.resolve(process.env.AUDIO_DIR     || './AUDIO');
const PROCESSED_DIR = path.resolve(process.env.PROCESSED_DIR || './audio_processed');
const GPT_MODEL     = process.env.GPT_MODEL  || 'gpt-4o-audio-preview';
const WHISPER_MODEL = 'whisper-1';

// Seconds file size must be stable before we treat the file as fully written.
// Increase this if Google Drive for Desktop is still syncing when the watcher
// picks up the file (most likely cause of "file looks empty / corrupt").
const STABILITY_WAIT_MS   = parseInt(process.env.STABILITY_WAIT_MS   || '2000', 10);
const STABILITY_POLL_MS   = parseInt(process.env.STABILITY_POLL_MS   || '500',  10);
const STABILITY_RETRIES   = parseInt(process.env.STABILITY_RETRIES   || '20',   10);

const AUDIO_EXTENSIONS = new Set(['.mp3', '.mp4', '.m4a', '.wav', '.webm', '.ogg', '.flac']);

const GPT_SYSTEM_PROMPT = `You are a speech-analysis assistant for PENDENT_PROJECT.
The user will give you a transcript of a speech segment they recorded because they
encountered something unclear or concerning.

Analyse the content and end your reply with EXACTLY one of these tags on its own line:
  COLOR: green    — content is fine, no issues
  COLOR: yellow   — minor concern, user should note it
  COLOR: red      — significant problem, immediate attention needed

Do not add any text after the COLOR tag.`;

// ── init ─────────────────────────────────────────────────────────────────────
if (!process.env.OPENAI_API_KEY) {
  console.error('[ERROR] OPENAI_API_KEY is not set. Copy .env.example → .env and add your key.');
  process.exit(1);
}

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

[AUDIO_DIR, PROCESSED_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`[INIT]  Created directory: ${dir}`);
  }
});

// Track files currently being processed so we don't double-process them.
const inFlight = new Set();

// ── helpers ──────────────────────────────────────────────────────────────────

function log(tag, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

/**
 * Poll until the file size stops changing for STABILITY_WAIT_MS.
 * Returns true when stable, false if the file disappears or retries are exhausted.
 *
 * This is the fix for the Drive for Desktop race condition: GDD writes a
 * placeholder immediately but keeps downloading — the file size grows until
 * the download completes.
 */
async function waitUntilStable(filePath) {
  let lastSize = -1;
  let stableFor = 0;

  for (let i = 0; i < STABILITY_RETRIES; i++) {
    await sleep(STABILITY_POLL_MS);

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      log('WARN', `File disappeared before stable: ${filePath}`);
      return false;
    }

    if (stat.size === lastSize) {
      stableFor += STABILITY_POLL_MS;
      if (stableFor >= STABILITY_WAIT_MS) {
        log('SIZE', `Stable at ${stat.size} bytes — proceeding: ${path.basename(filePath)}`);
        return true;
      }
    } else {
      stableFor = 0;
      lastSize  = stat.size;
      log('SIZE', `Size changing (${stat.size} bytes): ${path.basename(filePath)}`);
    }
  }

  log('WARN', `File never stabilised after ${STABILITY_RETRIES} retries: ${filePath}`);
  return false;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractColor(text) {
  const match = text.match(/COLOR:\s*(green|yellow|red)/i);
  return match ? match[1].toLowerCase() : 'unknown';
}

function moveToProcessed(filePath) {
  const dest = path.join(PROCESSED_DIR, path.basename(filePath));
  fs.renameSync(filePath, dest);
  log('MOVE', `Moved to audio_processed/: ${path.basename(filePath)}`);
}

// ── core pipeline ────────────────────────────────────────────────────────────

async function processFile(filePath) {
  const filename = path.basename(filePath);

  // 1. Wait for file to be fully written
  const stable = await waitUntilStable(filePath);
  if (!stable) {
    inFlight.delete(filePath);
    return;
  }

  const sizeBytes = fs.statSync(filePath).size;
  if (sizeBytes === 0) {
    log('SKIP', `Empty file, skipping: ${filename}`);
    inFlight.delete(filePath);
    return;
  }

  log('START', `Processing: ${filename} (${(sizeBytes / 1024).toFixed(1)} KB)`);

  // 2. Transcribe with Whisper
  let transcript;
  try {
    log('WHISPER', `Uploading to Whisper: ${filename}`);
    const response = await openai.audio.transcriptions.create({
      model: WHISPER_MODEL,
      file:  fs.createReadStream(filePath),
    });
    transcript = response.text;
    log('WHISPER', `Transcript (${transcript.length} chars): "${transcript.slice(0, 120)}${transcript.length > 120 ? '...' : ''}"`);
  } catch (err) {
    log('ERROR', `Whisper failed for ${filename}: ${err.message}`);
    inFlight.delete(filePath);
    return;
  }

  // 3. GPT analysis
  let gptReply;
  try {
    log('GPT', `Sending transcript to ${GPT_MODEL}`);
    const completion = await openai.chat.completions.create({
      model: GPT_MODEL,
      messages: [
        { role: 'system', content: GPT_SYSTEM_PROMPT },
        { role: 'user',   content: `Transcript:\n${transcript}` },
      ],
    });
    gptReply = completion.choices[0].message.content;
    log('GPT', `Response:\n${gptReply}`);
  } catch (err) {
    log('ERROR', `GPT failed for ${filename}: ${err.message}`);
    inFlight.delete(filePath);
    return;
  }

  // 4. Extract color signal
  const color = extractColor(gptReply);
  log('COLOR', `Signal for ${filename}: ${color.toUpperCase()}`);

  // 5. Emit notification payload to stdout (Tasker / MacroDroid can read this)
  const notification = {
    file:      filename,
    color:     color,
    summary:   gptReply.split('\n').find(l => !l.startsWith('COLOR:'))?.trim() || gptReply.trim(),
    timestamp: new Date().toISOString(),
  };
  console.log('[NOTIFICATION]', JSON.stringify(notification));

  // 6. Move to processed
  try {
    moveToProcessed(filePath);
  } catch (err) {
    log('ERROR', `Could not move ${filename}: ${err.message}`);
  }

  inFlight.delete(filePath);
  log('DONE', `Finished: ${filename}`);
}

// ── watcher ───────────────────────────────────────────────────────────────────

log('INIT', `PENDENT_PROJECT audio watcher starting`);
log('INIT', `Watching:   ${AUDIO_DIR}`);
log('INIT', `Processed → ${PROCESSED_DIR}`);
log('INIT', `Stability:  ${STABILITY_WAIT_MS} ms stable / ${STABILITY_POLL_MS} ms poll / ${STABILITY_RETRIES} retries`);
log('INIT', `GPT model:  ${GPT_MODEL}`);

const watcher = chokidar.watch(AUDIO_DIR, {
  persistent:         true,
  ignoreInitial:      false,
  awaitWriteFinish:   false,   // we do our own stability check
  usePolling:         false,
  depth:              0,       // only top-level files in AUDIO/
});

watcher
  .on('add', filePath => {
    const ext = path.extname(filePath).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(ext)) {
      log('SKIP', `Not an audio file: ${path.basename(filePath)}`);
      return;
    }
    if (inFlight.has(filePath)) {
      log('SKIP', `Already in flight: ${path.basename(filePath)}`);
      return;
    }
    inFlight.add(filePath);
    log('DETECT', `New audio file: ${path.basename(filePath)}`);
    processFile(filePath).catch(err => {
      log('ERROR', `Unhandled error for ${filePath}: ${err.message}`);
      inFlight.delete(filePath);
    });
  })
  .on('error', err => log('ERROR', `Watcher error: ${err}`))
  .on('ready', () => log('READY', 'Initial scan complete — waiting for new files…'));

// Graceful shutdown
process.on('SIGINT',  () => { log('STOP', 'SIGINT received — shutting down'); watcher.close(); process.exit(0); });
process.on('SIGTERM', () => { log('STOP', 'SIGTERM received — shutting down'); watcher.close(); process.exit(0); });
