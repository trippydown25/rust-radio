// Rust Radio - loops the MP3s in ./music as one live MP3 stream.
// Everyone who tunes in hears the same song at the same time.
// Stream URL: https://<your-app>.onrender.com/stream.mp3

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
const MUSIC_DIR = path.join(__dirname, "music");
const KBPS = Number(process.env.BITRATE_KBPS || 128); // match your MP3s' bitrate
const TICK_MS = 250;
const BYTES_PER_TICK = Math.round((KBPS * 1000) / 8 / (1000 / TICK_MS));
const BURST_TICKS = 12; // ~3s of audio sent instantly to new listeners so playback starts fast

const listeners = new Set();
const recent = [];
let playlist = [];
let current = null; // { name, data, pos }

function loadPlaylist() {
  const files = fs.readdirSync(MUSIC_DIR).filter((f) => f.toLowerCase().endsWith(".mp3"));
  if (!files.length) throw new Error("No MP3s found in the music folder");
  for (let i = files.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [files[i], files[j]] = [files[j], files[i]];
  }
  return files;
}

// Strip ID3 tags so song changes don't glitch.
function audioOnly(buf) {
  let start = 0;
  let end = buf.length;
  if (buf.slice(0, 3).toString() === "ID3") {
    const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
    start = 10 + size;
  }
  if (end - 128 > start && buf.slice(end - 128, end - 125).toString() === "TAG") end -= 128;
  return buf.slice(start, end);
}

function nextSong() {
  if (!playlist.length) playlist = loadPlaylist();
  const name = playlist.shift();
  current = { name, data: audioOnly(fs.readFileSync(path.join(MUSIC_DIR, name))), pos: 0 };
  console.log("Now playing:", name);
}

function tick() {
  let chunk = Buffer.alloc(0);
  while (chunk.length < BYTES_PER_TICK) {
    if (!current || current.pos >= current.data.length) nextSong();
    const need = BYTES_PER_TICK - chunk.length;
    const piece = current.data.slice(current.pos, current.pos + need);
    current.pos += piece.length;
    chunk = Buffer.concat([chunk, piece]);
  }
  recent.push(chunk);
  if (recent.length > BURST_TICKS) recent.shift();
  for (const res of listeners) res.write(chunk);
}

setInterval(tick, TICK_MS);

http
  .createServer((req, res) => {
    if (req.url.startsWith("/stream")) {
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "icy-name": "Rust Radio",
      });
      for (const c of recent) res.write(c);
      listeners.add(res);
      req.on("close", () => listeners.delete(res));
      return;
    }
    // Anything else (e.g. an uptime pinger) gets a tiny status reply.
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`Rust Radio is up. Listeners: ${listeners.size}. Now playing: ${current ? current.name : "-"}\n`);
  })
  .listen(PORT, () => console.log("Rust Radio on port", PORT));
