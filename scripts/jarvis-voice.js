#!/usr/bin/env node
// JARVIS voice — Claude Code "Stop" hook.
// Reads the hook payload on stdin, extracts Claude's last reply and speaks it aloud.
//
// Backends (first available wins):
//   1. ElevenLabs  — if ELEVENLABS_API_KEY is set (most natural; pick a calm male voice via JARVIS_ELEVENLABS_VOICE_ID)
//   2. macOS       — `say` (default voice: Thomas, French male)
//   3. Windows     — PowerShell System.Speech (prefers a French male voice, e.g. "Microsoft Paul")
//   4. Linux       — espeak-ng / espeak / spd-say
//
// Env vars:
//   JARVIS_VOICE=0                 disable the voice
//   JARVIS_LANG=fr|en              language hint for native voices (default fr)
//   JARVIS_MAC_VOICE               override the macOS voice (e.g. "Daniel" for British English)
//   JARVIS_WIN_VOICE               override the Windows voice name (e.g. "Microsoft George")
//   JARVIS_RATE                    speech rate tweak (mac words/min, default 185)
//   JARVIS_MAX_CHARS               max characters spoken (default 600)
//   ELEVENLABS_API_KEY             enables ElevenLabs
//   JARVIS_ELEVENLABS_VOICE_ID     ElevenLabs voice id (default: a stock calm male voice)
//
// The hook never fails the session: any error exits 0 silently.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir, platform } from 'node:os';
import { join } from 'node:path';

const env = process.env;
if (env.JARVIS_VOICE === '0' || env.JARVIS_VOICE === 'off') process.exit(0);

const LANG = (env.JARVIS_LANG || 'fr').toLowerCase();
const MAX_CHARS = parseInt(env.JARVIS_MAX_CHARS || '600', 10);

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

function lastAssistantText(payload) {
  if (typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()) {
    return payload.last_assistant_message;
  }
  const p = payload.transcript_path;
  if (!p || !existsSync(p)) return '';
  const lines = readFileSync(p, 'utf8').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry.type !== 'assistant') continue;
    const content = entry.message?.content;
    const text = Array.isArray(content)
      ? content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      : typeof content === 'string' ? content : '';
    if (text.trim()) return text;
  }
  return '';
}

// Turn markdown into something pleasant to hear.
function toSpeech(md) {
  let t = md
    .replace(/```[\s\S]*?```/g, ' ')                 // code blocks
    .replace(/`([^`]+)`/g, '$1')                     // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')           // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')         // links -> text
    .replace(/https?:\/\/\S+/g, ' ')                 // bare urls
    .replace(/^\s*\|.*\|\s*$/gm, ' ')                // tables
    .replace(/^#+\s*/gm, '')                         // headings
    .replace(/[*_~>#]/g, '')                         // emphasis/quotes
    .replace(/^\s*[-•]\s+/gm, '')                    // bullets
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '') // emoji
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > MAX_CHARS) {
    const cut = t.slice(0, MAX_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    t = end > MAX_CHARS * 0.5 ? cut.slice(0, end + 1) : cut + '…';
  }
  return t;
}

function detached(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', ...opts });
  child.on('error', () => {});
  child.unref();
}

function has(cmd) {
  const probe = platform() === 'win32' ? 'where' : 'which';
  return spawnSync(probe, [cmd], { stdio: 'ignore' }).status === 0;
}

async function elevenlabs(text) {
  const voice = env.JARVIS_ELEVENLABS_VOICE_ID || 'onwK4e9ZLuTAKqWW03F9'; // "Daniel" stock voice (British, calm)
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}`, {
    method: 'POST',
    headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({
      text,
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.6, similarity_boost: 0.75, style: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}`);
  const file = join(tmpdir(), `jarvis-${Date.now()}.mp3`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const os = platform();
  if (os === 'darwin') return detached('afplay', [file]);
  if (os === 'win32') {
    const ps = `Add-Type -AssemblyName presentationCore; $p=New-Object System.Windows.Media.MediaPlayer; $p.Open('${file}'); $p.Play(); Start-Sleep -Milliseconds 500; while($p.NaturalDuration.HasTimeSpan -eq $false){Start-Sleep -Milliseconds 100}; Start-Sleep -Seconds ([math]::Ceiling($p.NaturalDuration.TimeSpan.TotalSeconds))`;
    return detached('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true });
  }
  for (const player of ['mpg123', 'ffplay', 'paplay', 'aplay']) {
    if (has(player)) return detached(player, player === 'ffplay' ? ['-nodisp', '-autoexit', file] : [file]);
  }
  throw new Error('no audio player');
}

function nativeSpeak(text) {
  const os = platform();
  if (os === 'darwin') {
    const voice = env.JARVIS_MAC_VOICE || (LANG === 'en' ? 'Daniel' : 'Thomas');
    return detached('say', ['-v', voice, '-r', env.JARVIS_RATE || '185', text]);
  }
  if (os === 'win32') {
    const file = join(tmpdir(), `jarvis-${Date.now()}.txt`);
    writeFileSync(file, text, 'utf8');
    const culture = LANG === 'en' ? 'en-GB' : 'fr-FR';
    const wanted = (env.JARVIS_WIN_VOICE || '').replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      `$v = $s.GetInstalledVoices() | % { $_.VoiceInfo }`,
      `$pick = if ('${wanted}') { $v | ? { $_.Name -eq '${wanted}' } | select -First 1 }`,
      `if (-not $pick) { $pick = $v | ? { $_.Culture.Name -eq '${culture}' -and $_.Gender -eq 'Male' } | select -First 1 }`,
      `if (-not $pick) { $pick = $v | ? { $_.Culture.Name -eq '${culture}' } | select -First 1 }`,
      'if ($pick) { $s.SelectVoice($pick.Name) }',
      '$s.Rate = 0',
      `$s.Speak([IO.File]::ReadAllText('${file}'))`,
      `Remove-Item '${file}'`,
    ].join('; ');
    return detached('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true });
  }
  const voice = LANG === 'en' ? 'en-gb+m3' : 'fr+m3';
  if (has('espeak-ng')) return detached('espeak-ng', ['-v', voice, '-s', '160', '-p', '35', text]);
  if (has('espeak')) return detached('espeak', ['-v', voice, '-s', '160', '-p', '35', text]);
  if (has('spd-say')) return detached('spd-say', ['-l', LANG, text]);
}

(async () => {
  try {
    const raw = readStdin();
    const payload = raw ? JSON.parse(raw) : {};
    if (payload.stop_hook_active) return; // avoid re-entrancy
    const text = toSpeech(lastAssistantText(payload));
    if (!text) return;
    if (env.ELEVENLABS_API_KEY) {
      try { return await elevenlabs(text); } catch { /* fall back to native */ }
    }
    nativeSpeak(text);
  } catch { /* never break the session */ }
})().finally(() => process.exitCode = 0);
