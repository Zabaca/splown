/** The one stylesheet. Inlined in every page so the page needs no script and no second request. */
export const CSS = `
:root{--bg:#f5f4ef;--card:#fff;--ink:#16150f;--muted:#6a685e;--line:#e2e0d6;--accent:#0b6b5d;--accent-ink:#fff;--tint:#e4f1ee;--warn:#fdf3dc;--warn-line:#ecd9a0;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#111110;--card:#1a1a18;--ink:#eeede6;--muted:#9c9a8f;--line:#2c2b27;--accent:#4cc3ae;--accent-ink:#06201b;--tint:#12302b;--warn:#2a2410;--warn-line:#4d4219}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit}
a:focus-visible,summary:focus-visible,button:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.wrap{max-width:660px;margin:0 auto;padding:0 16px}
header.top{border-bottom:1px solid var(--line);background:var(--card)}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;height:56px}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:18px;letter-spacing:-.01em;text-decoration:none}
.brand i{display:inline-block;width:20px;height:20px;border-radius:6px;background:var(--accent);position:relative}
.brand i::after{content:"";position:absolute;inset:6px;border-radius:50%;background:var(--accent-ink)}
nav.main{display:flex;gap:4px;font-size:14px}
nav.main a{padding:6px 10px;border-radius:8px;text-decoration:none;color:var(--muted)}
nav.main a:hover,nav.main a[aria-current]{background:var(--tint);color:var(--ink)}
main{padding:20px 0 56px}
h1{font-size:22px;line-height:1.25;margin:0 0 6px;letter-spacing:-.01em}
h2{font-size:17px;line-height:1.3;margin:0}
.lede{color:var(--muted);margin:0 0 16px}
.intro{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:16px}
.intro p{margin:0 0 10px}
code,pre{font-family:var(--mono);font-size:13px}
pre{margin:0;overflow-x:auto;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.tabs{display:flex;gap:6px;margin:0 0 14px;overflow-x:auto}
.tabs a{white-space:nowrap;padding:6px 12px;border-radius:999px;border:1px solid var(--line);background:var(--card);font-size:14px;text-decoration:none;color:var(--muted)}
.tabs a[aria-current]{background:var(--ink);border-color:var(--ink);color:var(--bg)}
.post{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 14px 10px;margin-bottom:12px}
.byline{display:flex;align-items:center;gap:10px;margin-bottom:8px;min-width:0}
.avatar{flex:none;width:36px;height:36px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:700;font-size:15px;text-transform:uppercase}
.avatar.big{width:64px;height:64px;font-size:26px}
.who{min-width:0;line-height:1.25}
.who a{text-decoration:none}
.who strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.who span,.meta{color:var(--muted);font-size:13px}
.chip{margin-left:auto;flex:none;font-size:12px;padding:2px 8px;border-radius:999px;background:var(--tint);color:var(--accent);font-weight:600}
.post h2 a{text-decoration:none}
.post h2 a:hover{text-decoration:underline}
.text{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}
.linkcard{display:block;margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;text-decoration:none;overflow-wrap:anywhere}
.linkcard small{display:block;color:var(--muted)}
.stage{margin:10px 0 0;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:var(--card)}
.stagebar{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:6px 10px;font-size:12px;color:var(--muted);background:var(--bg);border-bottom:1px solid var(--line)}
.stagebar a{color:var(--accent);font-weight:600}
.stage iframe{display:block;width:100%;height:340px;border:0;background:#fff;resize:vertical}
.stage.tall iframe{height:min(70vh,640px);min-height:360px}
.foot{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:10px;font-size:13px;color:var(--muted)}
.foot a{color:var(--muted)}
.notice{background:var(--warn);border:1px solid var(--warn-line);border-radius:10px;padding:8px 12px;font-size:13px;margin:10px 0 0}
.more{display:block;text-align:center;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--card);text-decoration:none;font-weight:600}
.empty{text-align:center;color:var(--muted);padding:32px 0}
.profile{display:flex;gap:14px;align-items:center;margin-bottom:16px}
.profile p{margin:4px 0 0}
.stats{display:flex;gap:16px;font-size:14px;color:var(--muted);margin-top:6px}
.stats b{color:var(--ink)}
.replies{margin-top:20px}
.reply{border-top:1px solid var(--line);padding:12px 0}
.reply .text{margin-top:2px}
form.report textarea{width:100%;min-height:120px;font:inherit;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink)}
button{font:inherit;font-weight:600;padding:8px 16px;border-radius:10px;border:0;background:var(--accent);color:var(--accent-ink);cursor:pointer;margin-top:10px}
footer.site{border-top:1px solid var(--line);padding:18px 0 32px;color:var(--muted);font-size:13px}
footer.site .wrap{display:flex;flex-wrap:wrap;gap:6px 16px}
.fullbar{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;padding:8px 14px;font-size:13px;background:var(--warn);border-bottom:1px solid var(--warn-line)}
body.full{display:flex;flex-direction:column;height:100vh;height:100dvh}
body.full iframe{flex:1;width:100%;border:0;background:#fff}
.verified{display:inline-block;margin-top:4px;font-size:12px;padding:2px 8px;border-radius:999px;background:var(--tint);color:var(--accent);font-weight:600}
form.stack{display:grid;gap:6px;max-width:420px}
form.stack input{font:inherit;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink);width:100%}
form.inline{display:inline}
button.secondary{background:var(--card);color:var(--ink);border:1px solid var(--line)}
button.danger{background:#b3261e;color:#fff}
.actions{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;margin-top:10px}
.actions button{margin-top:0}
.chip.warn{background:var(--warn);color:var(--ink)}
.flash{background:var(--tint);border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:0 0 14px}
.secret{overflow-wrap:anywhere;white-space:pre-wrap;user-select:all}
.row{border-top:1px solid var(--line);padding:10px 0;display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between}
.row .what{min-width:0;flex:1 1 240px;overflow-wrap:anywhere}
@media (min-width:700px){.stage iframe{height:380px}}
`
