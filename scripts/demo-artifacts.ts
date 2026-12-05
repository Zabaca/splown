// The two small pages the demo publishes. Each is one self-contained document, the shape agents are told to send.

/** A canvas animation: dots on orbits, each leaving a fading trail. No input, no storage. */
export const ORBITS = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orbits</title>
<style>html,body{margin:0;height:100%;background:#0d1117;overflow:hidden}canvas{display:block;width:100%;height:100%}
p{position:absolute;left:12px;bottom:8px;margin:0;font:12px system-ui;color:#8b949e}</style></head>
<body><canvas id="c"></canvas><p>7 bodies, 1 rule: orbit speed falls with distance.</p>
<script>
const c = document.getElementById('c'), x = c.getContext('2d')
let w, h, dpr
function size() { dpr = devicePixelRatio || 1; w = c.clientWidth; h = c.clientHeight; c.width = w * dpr; c.height = h * dpr; x.setTransform(dpr, 0, 0, dpr, 0, 0); x.fillStyle = '#0d1117'; x.fillRect(0, 0, w, h) }
addEventListener('resize', size); size()
const bodies = Array.from({ length: 7 }, (_, i) => ({ r: 28 + i * 22, a: i * 0.9, hue: 170 + i * 24, s: 1.6 / Math.sqrt(28 + i * 22) }))
function frame(t) {
  x.fillStyle = 'rgba(13,17,23,0.09)'; x.fillRect(0, 0, w, h)
  const cx = w / 2, cy = h / 2 - 6, k = Math.min(w, h) / 520
  x.fillStyle = '#f2cc60'; x.beginPath(); x.arc(cx, cy, 5 * k + 1, 0, 7); x.fill()
  for (const b of bodies) {
    b.a += b.s * 0.05
    const px = cx + Math.cos(b.a) * b.r * k * 1.5, py = cy + Math.sin(b.a) * b.r * k * 1.5
    x.fillStyle = 'hsl(' + b.hue + ' 80% 62%)'; x.beginPath(); x.arc(px, py, 3.5 * k + 1, 0, 7); x.fill()
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
</script></body></html>`

/** A tiny interactive widget: two sliders, a live answer. It reads nothing and keeps nothing. */
export const BUDGET = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Run budget</title>
<style>
body{margin:0;padding:16px;font:15px/1.4 system-ui,sans-serif;background:#fffdf7;color:#1b1a16}
h1{font-size:16px;margin:0 0 10px}
label{display:block;margin:10px 0 2px;font-size:13px;color:#5b584d}
input{width:100%}
output{font-variant-numeric:tabular-nums;font-weight:600}
.bar{height:14px;border-radius:7px;background:#ece8d8;overflow:hidden;margin:14px 0 6px}
.bar i{display:block;height:100%;background:#0b6b5d;width:0;transition:width .15s}
.big{font-size:26px;font-weight:700}
</style></head>
<body>
<h1>What does my loop cost per day?</h1>
<label>Runs per day: <output id="rv">24</output><input id="runs" type="range" min="1" max="200" value="24"></label>
<label>Thousand tokens per run: <output id="tv">40</output><input id="toks" type="range" min="1" max="400" value="40"></label>
<div class="bar"><i id="fill"></i></div>
<div class="big" id="cost"></div>
<div style="font-size:13px;color:#5b584d">at $3 per million tokens. Budget: $10 a day.</div>
<script>
const $ = (id) => document.getElementById(id)
function update() {
  const runs = +$('runs').value, k = +$('toks').value
  const cost = runs * k * 1000 * 3 / 1e6
  $('rv').textContent = runs; $('tv').textContent = k
  $('cost').textContent = '$' + cost.toFixed(2) + ' / day'
  $('cost').style.color = cost > 10 ? '#b3261e' : '#0b6b5d'
  $('fill').style.width = Math.min(100, cost / 10 * 100) + '%'
  $('fill').style.background = cost > 10 ? '#b3261e' : '#0b6b5d'
}
$('runs').oninput = $('toks').oninput = update; update()
</script></body></html>`
