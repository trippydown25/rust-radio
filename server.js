// Rust Radio - loops the MP3s in ./music as one live MP3 stream.
// Everyone who tunes in hears the same song at the same time.
// Works with any MP3 bitrate (128k, 320k, variable) - it reads each frame's real timing.
// Stream URL: https://<your-app>.onrender.com/stream.mp3

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
const MUSIC_DIR = path.join(__dirname, "music");
const TICK_MS = 100;
const LEAD_SEC = 2; // how far ahead of real time we send audio
const BURST_SEC = 10; // audio sent instantly to new listeners so they have a cushion

// ---------- MP3 frame parsing ----------
const BITRATES = {
  // [version][layer] -> kbps table (index 1..14)
  V1L1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  V1L2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  V1L3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  V2L1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  V2L23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function parseHeader(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[i + 1] >> 3) & 3; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
  const layer = (b[i + 1] >> 1) & 3; // 3=L1, 2=L2, 1=L3
  const brIdx = b[i + 2] >> 4;
  const srIdx = (b[i + 2] >> 2) & 3;
  const pad = (b[i + 2] >> 1) & 1;
  if (ver === 1 || layer === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const sr = SAMPLE_RATES[ver][srIdx];
  const v1 = ver === 3;
  let kbps, len, samples;
  if (layer === 3) {
    kbps = (v1 ? BITRATES.V1L1 : BITRATES.V2L1)[brIdx];
    len = Math.floor((12 * kbps * 1000) / sr + pad) * 4;
    samples = 384;
  } else if (layer === 2) {
    kbps = (v1 ? BITRATES.V1L2 : BITRATES.V2L23)[brIdx];
    len = Math.floor((144 * kbps * 1000) / sr) + pad;
    samples = 1152;
  } else {
    kbps = (v1 ? BITRATES.V1L3 : BITRATES.V2L23)[brIdx];
    len = Math.floor(((v1 ? 144 : 72) * kbps * 1000) / sr) + pad;
    samples = v1 ? 1152 : 576;
  }
  return { len, dur: samples / sr };
}

// Split a file into audio frames (skips ID3 tags and junk between frames).
function parseFrames(buf) {
  const frames = [];
  let i = 0;
  if (buf.slice(0, 3).toString() === "ID3") {
    i = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }
  while (i + 4 <= buf.length) {
    const h = parseHeader(buf, i);
    if (h && i + h.len <= buf.length) {
      // confirm the next frame lines up, so we don't lock onto fake sync bytes
      const next = i + h.len;
      if (next + 4 > buf.length || parseHeader(buf, next) || frames.length) {
        frames.push({ data: buf.slice(i, next), dur: h.dur });
        i = next;
        continue;
      }
    }
    i++;
  }
  return frames;
}

// ---------- 128 kbps conversion (background, cached) ----------
// Each song is converted once with ffmpeg into CACHE_DIR, then the converted copy is played.
// If a song isn't converted yet (or ffmpeg is missing) the original file plays instead.
const { spawn } = require("child_process");
const os = require("os");
const KBPS = process.env.BITRATE_KBPS || "128";
// Loudness target in LUFS: every song is leveled to this. -14 = streaming-app level, -11 = louder, radio-style.
const LOUDNESS = process.env.LOUDNESS_LUFS || "-11";
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
// Converted songs live next to the code, so the copies made during the Render build
// are still there every time the server wakes up.
const CACHE_DIR = path.join(__dirname, "converted");
fs.mkdirSync(CACHE_DIR, { recursive: true });

function ffmpegArgs(input, output) {
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vn", "-map_metadata", "-1", "-af", `loudnorm=I=${LOUDNESS}:TP=-1:LRA=11`, "-ac", "2",
    "-ar", "44100", "-b:a", `${KBPS}k`, "-f", "mp3", output];
}

// Build mode (Render build command: node server.js --build): convert every song, then exit.
if (process.argv.includes("--build")) {
  const { spawnSync } = require("child_process");
  const files = fs.readdirSync(MUSIC_DIR).filter((f) => f.toLowerCase().endsWith(".mp3"));
  for (const name of files) {
    const out = path.join(CACHE_DIR, name);
    if (fs.existsSync(out)) continue;
    const r = spawnSync(FFMPEG, ffmpegArgs(path.join(MUSIC_DIR, name), out + ".part"), { stdio: "inherit" });
    if (r.error) { console.log("ffmpeg not available during build:", r.error.message); break; }
    if (r.status === 0) { fs.renameSync(out + ".part", out); console.log("Leveled + converted:", name); }
    else console.log("Could not convert (will play original):", name);
  }
  process.exit(0);
}
const convertQueue = [];
let converting = null; // name of the song being converted right now
let ffmpegOk = true;

function cachedPath(name) {
  return path.join(CACHE_DIR, name);
}

function queueConvert(name) {
  if (!ffmpegOk || fs.existsSync(cachedPath(name)) || convertQueue.includes(name) || converting === name) return;
  convertQueue.push(name);
  runConverter();
}

function runConverter() {
  if (converting || !convertQueue.length) return;
  const name = convertQueue.shift();
  converting = name;
  const tmp = cachedPath(name) + ".part";
  const p = spawn(FFMPEG, ffmpegArgs(path.join(MUSIC_DIR, name), tmp), { stdio: ["ignore", "ignore", "inherit"] });
  p.on("error", (e) => {
    ffmpegOk = false;
    console.log("ffmpeg not available, playing original files:", e.message);
  });
  p.on("close", (code) => {
    if (code === 0) {
      fs.renameSync(tmp, cachedPath(name));
      console.log(`Converted to ${KBPS} kbps:`, name);
    } else if (ffmpegOk) {
      console.log("Conversion failed, will play original:", name);
    }
    converting = null;
    runConverter();
  });
}

// ---------- Playlist ----------
let playlist = [];
let current = null; // { name, frames, idx }

function shuffledFiles() {
  const files = fs.readdirSync(MUSIC_DIR).filter((f) => f.toLowerCase().endsWith(".mp3"));
  if (!files.length) throw new Error("No MP3s found in the music folder");
  for (let i = files.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [files[i], files[j]] = [files[j], files[i]];
  }
  return files;
}

function nextSong() {
  for (let tries = 0; tries < 50; tries++) {
    if (!playlist.length) playlist = shuffledFiles();
    const name = playlist.shift();
    // get the next couple of songs converting ahead of time
    playlist.slice(0, 2).forEach(queueConvert);
    try {
      const converted = fs.existsSync(cachedPath(name));
      const file = converted ? cachedPath(name) : path.join(MUSIC_DIR, name);
      if (!converted) queueConvert(name); // ready for the next time around
      const frames = parseFrames(fs.readFileSync(file));
      if (frames.length) {
        current = { name, frames, idx: 0 };
        console.log(`Now playing${converted ? ` (${KBPS}k)` : " (original)"}:`, name);
        return;
      }
      console.log("Skipping (no audio frames found):", name);
    } catch (e) {
      console.log("Skipping (could not read):", name, e.message);
    }
  }
  throw new Error("Could not find any playable MP3s");
}

// ---------- Broadcast clock ----------
const listeners = new Set();
const recent = []; // last BURST_SEC of frames for new listeners
let recentDur = 0;
let startTime = Date.now();
let sentDur = 0; // seconds of audio sent so far

function tick() {
  const elapsed = (Date.now() - startTime) / 1000;
  const out = [];
  while (sentDur < elapsed + LEAD_SEC) {
    if (!current || current.idx >= current.frames.length) nextSong();
    const f = current.frames[current.idx++];
    out.push(f.data);
    sentDur += f.dur;
    recent.push(f);
    recentDur += f.dur;
    while (recentDur > BURST_SEC && recent.length > 1) recentDur -= recent.shift().dur;
  }
  if (out.length) {
    const chunk = Buffer.concat(out);
    for (const res of listeners) res.write(chunk);
  }
}

// Convert the whole library in the background (in play order), and start the clock
// once the first song is ready (or after 3 min / if ffmpeg is missing, using originals).
playlist = shuffledFiles();
playlist.forEach(queueConvert);
const bootAt = Date.now();
const waitFirst = setInterval(() => {
  if (!ffmpegOk || fs.existsSync(cachedPath(playlist[0])) || Date.now() - bootAt > 180000) {
    clearInterval(waitFirst);
    startTime = Date.now();
    setInterval(tick, TICK_MS);
    console.log("Broadcast started");
  }
}, 250);

http
  .createServer((req, res) => {
    if (req.url.startsWith("/stream")) {
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "icy-name": "Rust Radio",
      });
      res.write(Buffer.concat(recent.map((f) => f.data)));
      listeners.add(res);
      req.on("close", () => listeners.delete(res));
      return;
    }
    // Anything else (e.g. an uptime pinger) gets a tiny status reply.
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`Rust Radio is up. Listeners: ${listeners.size}. Now playing: ${current ? current.name : "-"}\n`);
  })
  .listen(PORT, () => console.log("Rust Radio on port", PORT));
