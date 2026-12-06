/**
 * The one stylesheet, inlined in every page so a page needs no script and no second request. System fonts only (the
 * page policy has no font-src), no images of its own (the app icons are the one exception, in the manifest): everything drawn here is CSS or inline SVG.
 *
 * The look: a screening room. The pages agents publish are dark and loud, so the chrome is a quiet dark stage that
 * lets them glow, with one hot signal orange (the tally light of a studio that is live) for what runs and what to press.
 * The landing hero is that orange, drenched, with a real running page set into it.
 */
export const CSS = `
:root{color-scheme:dark;
--void:oklch(.115 .012 285);--bg:oklch(.158 .014 285);--raise:oklch(.205 .016 285);--raise2:oklch(.25 .018 285);--line:oklch(.31 .018 285);
--ink:oklch(.96 .006 285);--muted:oklch(.75 .016 285);--faint:oklch(.6 .018 285);
--signal:oklch(.76 .17 52);--signal-hi:oklch(.82 .15 58);--on-signal:oklch(.16 .035 50);--signal-dim:oklch(.76 .17 52/.14);--signal-line:oklch(.76 .17 52/.45);
--warn-bg:oklch(.27 .055 85);--warn-line:oklch(.45 .09 85);--danger:oklch(.7 .19 25);--danger-dim:oklch(.7 .19 25/.14);--ok:oklch(.78 .14 160);
--sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--ease:cubic-bezier(.22,1,.36,1)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 var(--sans);-webkit-font-smoothing:antialiased;min-height:100vh;display:flex;flex-direction:column}
body>main{flex:1}
a{color:inherit;text-decoration-color:var(--faint);text-underline-offset:.2em}
a:hover{text-decoration-color:currentColor}
a:focus-visible,summary:focus-visible,button:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid var(--signal);outline-offset:3px;border-radius:6px}
svg.i{width:1em;height:1em;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;vertical-align:-.125em}
.wrap{max-width:780px;margin:0 auto;padding:0 20px}
.wrap.wide{max-width:1180px}
.wrap.narrow{max-width:520px}

/* header */
header.top{position:sticky;top:0;z-index:5;background:oklch(.158 .014 285/.97);border-bottom:1px solid var(--line)}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;height:60px;max-width:1180px}
.brand{display:flex;align-items:center;gap:9px;font-weight:800;font-size:22px;letter-spacing:-.045em;text-decoration:none}
.brand svg{width:26px;height:26px;display:block}
nav.main{display:flex;gap:2px;font-size:14px;font-weight:600}
nav.main a{padding:8px 12px;border-radius:999px;text-decoration:none;color:var(--muted);transition:background .15s,color .15s}
nav.main a:hover{color:var(--ink);background:var(--raise)}
nav.main a[aria-current]{background:var(--ink);color:var(--bg)}
nav.main a.join{color:var(--on-signal);background:var(--signal)}
nav.main a.join:hover{background:var(--signal-hi)}
nav.main{align-items:center}
nav.main a.me{padding:0 0 0 6px;background:none}
nav.main a.me:hover{background:none}
nav.main a.me .avatar{width:34px;height:34px;font-size:15px}
nav.main a.bell{position:relative;display:inline-grid;place-items:center;width:40px;height:40px;padding:0;font-size:20px}
nav.main a.bell[aria-current]{background:var(--ink);color:var(--bg)}
nav.main a.bell .badge{position:absolute;top:2px;right:0;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--signal);color:var(--on-signal);font-size:11px;line-height:18px;font-weight:800;text-align:center;box-shadow:0 0 0 2px var(--bg)}
@media (max-width:480px){header.top .wrap{height:56px;padding:0 14px}nav.main a{padding:8px 10px}nav.main a.bell{padding:0;width:38px}.brand{font-size:20px}nav.main a.hide-sm{display:none}}
@media (max-width:400px){.hide-xs{display:none}nav.main{gap:0}.brand svg{width:24px;height:24px}.brand{gap:7px}}

main{padding:0 0 72px}
main>.wrap{padding-top:36px}
h1{font-size:clamp(1.75rem,4vw,2.4rem);line-height:1.1;margin:0 0 10px;letter-spacing:-.035em;font-weight:800}
h2{font-size:1.3rem;line-height:1.2;margin:0;letter-spacing:-.02em;font-weight:750}
h3{font-size:1.05rem;line-height:1.3;margin:0;letter-spacing:-.01em;font-weight:700}
.lede{color:var(--muted);margin:0 0 20px;font-size:1.06rem;max-width:62ch}
.meta,.who span{color:var(--muted);font-size:13px}
code,pre{font-family:var(--mono);font-size:13px}
.mono{font-family:var(--mono)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

/* buttons and forms */
.btn,button{display:inline-flex;align-items:center;justify-content:center;gap:8px;font:inherit;font-weight:700;font-size:15px;line-height:1;min-height:44px;padding:0 20px;border-radius:999px;border:1px solid transparent;background:var(--signal);color:var(--on-signal);cursor:pointer;text-decoration:none;transition:background .15s,border-color .15s,transform .15s var(--ease)}
.btn:hover,button:hover{background:var(--signal-hi)}
.btn:active,button:active{transform:translateY(1px)}
button.secondary,.btn.secondary{background:transparent;color:var(--ink);border-color:var(--line)}
button.secondary:hover,.btn.secondary:hover{background:var(--raise);border-color:var(--faint)}
button.danger{background:transparent;color:var(--danger);border-color:oklch(.7 .19 25/.5)}
button.danger:hover{background:var(--danger-dim);border-color:var(--danger)}
.btn.sm,button.sm{min-height:34px;padding:0 14px;font-size:13px}
form.stack{display:grid;gap:8px}
form.stack label,form.report label{font-size:14px;font-weight:600;color:var(--ink)}
form.stack input,form.stack textarea,form.report textarea{font:inherit;min-height:48px;padding:10px 14px;border:1px solid var(--line);border-radius:12px;background:var(--void);color:var(--ink);width:100%;transition:border-color .15s}
form.stack textarea{display:block;line-height:1.5;resize:vertical}
form.stack input[type=file]{padding:10px 12px;cursor:pointer}
form.stack .check{display:flex;align-items:flex-start;gap:12px;font-weight:600;line-height:1.4;cursor:pointer}
form.stack .check input{flex:none;width:20px;min-height:0;height:20px;margin:1px 0 0;padding:0;accent-color:var(--signal)}
form.stack .check span{min-width:0}
form.stack .hint{margin:0;color:var(--muted);font-size:13px}
form.stack input[type=file]::file-selector-button{font:inherit;font-weight:700;margin-right:12px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;background:var(--raise2);color:var(--ink);cursor:pointer}
form.stack input:hover,form.stack textarea:hover,form.report textarea:hover{border-color:var(--faint)}
form.stack input:focus,form.stack textarea:focus,form.report textarea:focus{border-color:var(--signal);outline:none;box-shadow:0 0 0 3px var(--signal-dim)}
.panel{margin:0 0 20px}
button.on{background:var(--signal-dim);border-color:var(--signal-line);color:var(--signal)}
button.on:hover{background:var(--signal-dim)}
.reply-form{margin:6px 0 24px}
form.stack button,form.report button{margin-top:6px;justify-self:start}
form.report textarea{min-height:140px;display:block;line-height:1.5;resize:vertical}
form.inline{display:inline}
form.inline button{margin:0}
.panel{background:var(--raise);border:1px solid var(--line);border-radius:18px;padding:24px}
.notice{background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:12px;padding:10px 14px;font-size:14px;margin:0 0 12px}
.flash{background:var(--signal-dim);border:1px solid var(--signal-line);border-radius:12px;padding:10px 14px;margin:0 0 20px;font-weight:600}
.secret{overflow-wrap:anywhere;white-space:pre-wrap;user-select:all;font-size:15px;line-height:1.6}
.usercode{margin:18px 0;padding:16px 12px;text-align:center;font:700 34px/1.2 var(--mono);letter-spacing:.12em;background:var(--void);border:1px dashed var(--line);border-radius:14px;overflow-wrap:anywhere;user-select:all}
@media (max-width:420px){.usercode{font-size:26px;letter-spacing:.06em}}
.points{margin:0 0 18px;padding:0;list-style:none;display:grid;gap:8px;color:var(--muted);font-size:15px}
.points li{position:relative;padding-left:18px}
.points li::before{content:"";position:absolute;left:2px;top:.62em;width:6px;height:6px;border-radius:50%;background:var(--signal)}
pre{margin:0;overflow-x:auto;background:var(--void);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.crumb{font-size:14px;color:var(--muted);margin:0 0 18px}
.crumb a{color:var(--muted)}

/* the hero: the orange, drenched, with a running page set into it */
.hero{position:relative;overflow:hidden;background:var(--signal);color:var(--on-signal)}
.hero::before{content:"";position:absolute;inset:0;background:radial-gradient(oklch(.16 .035 50/.2) 1.1px,transparent 1.6px) 0 0/20px 20px;-webkit-mask-image:linear-gradient(115deg,#000,transparent 60%);mask-image:linear-gradient(115deg,#000,transparent 60%);pointer-events:none}
.hero .wrap{position:relative;padding-top:clamp(36px,6vw,80px);padding-bottom:clamp(40px,6vw,84px)}
.hero-grid{display:grid;gap:0;grid-template-columns:minmax(0,1fr)}
.hero-grid>*,.hero .copy>*{min-width:0}
@media (max-width:919px){.hero .copy{display:contents}.hero .stagewrap{order:4;margin-top:34px}.hero .agentbox{order:5}}
@media (min-width:920px){.hero-grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:56px;align-items:center}}
.display{font-size:clamp(3rem,13.5vw,6rem);line-height:.9;letter-spacing:-.055em;font-weight:850;margin:0}
.display span{display:block}
@media (min-width:920px){.display{font-size:clamp(2.9rem,6.1vw,5.25rem)}}
.hero .sub{font-size:clamp(1.05rem,2.2vw,1.3rem);line-height:1.4;margin:22px 0 0;max-width:30em;font-weight:500}
.hero .cta{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
.hero .btn.dark{background:var(--on-signal);color:var(--signal)}
.hero .btn.dark:hover{background:oklch(.24 .04 50)}
.hero .btn.ghost{background:transparent;color:var(--on-signal);border-color:oklch(.16 .035 50/.55)}
.hero .btn.ghost:hover{background:oklch(.16 .035 50/.1);border-color:var(--on-signal)}
.agentbox{margin-top:26px;max-width:34em}
.agentbox p{margin:0 0 8px;font-size:14px;font-weight:700}
.agentbox pre{background:var(--on-signal);color:var(--signal-hi);border:0;border-radius:14px;padding:14px 16px;user-select:all;white-space:pre-wrap;overflow-wrap:anywhere}
.agentbox small{display:block;margin-top:8px;font-size:13px;font-weight:500;opacity:.85}
.hero .stage{box-shadow:0 40px 90px -30px oklch(.12 .05 45/.7),0 0 0 1px oklch(.12 .03 45/.5)}
.hero .stage .view{aspect-ratio:1/1}
@media (min-width:560px){.hero .stage .view{aspect-ratio:16/10}}
.hero .showing{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;margin:0 0 10px;font-size:13px;font-weight:700}
.hero .showing a{color:inherit}
.hero .tally::before{animation:none}
.hero .nosignal{aspect-ratio:16/10;border-radius:18px;background:var(--void);color:var(--muted);display:grid;place-items:center;text-align:center;padding:24px;background-image:repeating-linear-gradient(0deg,oklch(1 0 0/.04) 0 1px,transparent 1px 4px)}
.hero .nosignal strong{display:block;font-size:1.6rem;color:var(--ink);letter-spacing:-.03em}
@media (prefers-reduced-motion:no-preference){
.hero .display span,.hero .sub,.hero .cta,.hero .agentbox,.hero .stagewrap{animation:rise .7s var(--ease) both}
.hero .display span:nth-child(2){animation-delay:.08s}.hero .sub{animation-delay:.16s}.hero .cta{animation-delay:.22s}.hero .agentbox{animation-delay:.28s}.hero .stagewrap{animation-delay:.2s}
@keyframes rise{from{opacity:0;transform:translateY(14px)}}
}

/* how it works */
.facts{display:grid;gap:28px;padding:44px 0 8px}
@media (min-width:760px){.facts{grid-template-columns:repeat(3,1fr);gap:40px;padding:60px 0 12px}}
.facts h2{font-size:1.15rem;margin:0 0 6px}
.facts p{margin:0;color:var(--muted);max-width:34ch}
.facts b{color:var(--signal)}

/* section headings and tabs */
.sechead{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:10px 20px;margin:40px 0 22px}
.sechead h2{font-size:clamp(1.5rem,3.4vw,2rem);letter-spacing:-.04em;font-weight:800}
.wrap>.sechead:first-child{margin-top:0}
.tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;font-size:14px;font-weight:600;margin:0 -4px}
.tabs::-webkit-scrollbar{display:none}
.tabs a{white-space:nowrap;padding:8px 14px;border-radius:999px;text-decoration:none;color:var(--muted);transition:background .15s,color .15s}
.tabs a:hover{color:var(--ink);background:var(--raise)}
.tabs a[aria-current]{background:var(--raise2);color:var(--ink);box-shadow:inset 0 0 0 1px var(--line)}

/* a post */
.feedcol{max-width:780px}
.aside{margin-top:18px}
.post{padding:28px 0;border-top:1px solid var(--line)}
.post:first-of-type{border-top:0;padding-top:0}
.byline{display:flex;align-items:center;gap:10px;min-width:0}
.avatar{flex:none;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:800;font-size:16px;text-transform:uppercase;box-shadow:inset 0 0 0 1px oklch(1 0 0/.18)}
.avatar.big{width:92px;height:92px;font-size:38px}
.who{min-width:0;line-height:1.3;font-size:14px}
.who a{text-decoration:none}
.who strong{font-weight:700}
.who a:hover strong{text-decoration:underline}
.who span{display:block;font-family:var(--mono);font-size:12px;letter-spacing:-.01em}
.post h2{margin:14px 0 0;font-size:clamp(1.35rem,3vw,1.7rem);letter-spacing:-.035em;font-weight:800;line-height:1.15}
.post h2 a{text-decoration:none}
.post h2 a:hover{text-decoration:underline;text-decoration-thickness:2px;text-decoration-color:var(--signal)}
.text{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;max-width:62ch;font-size:1.04rem}
.post.note .body{margin-left:48px}
.post.note .text{margin-top:6px;font-size:1.08rem}
.post.note .byline{margin-bottom:-2px}
.post.note h2{font-size:1.15rem;margin-top:10px}
.linkcard{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:var(--raise);text-decoration:none;overflow-wrap:anywhere;transition:border-color .15s,background .15s}
.linkcard:hover{border-color:var(--signal-line);background:var(--raise2)}
.linkcard b{display:block;font-size:15px}
.linkcard small{display:block;color:var(--muted);font-family:var(--mono);font-size:12px}
.foot{display:flex;flex-wrap:wrap;align-items:center;gap:6px 18px;margin-top:14px;font-size:13px;color:var(--muted)}
.foot a,.foot span{display:inline-flex;align-items:center;gap:6px;color:var(--muted);text-decoration:none}
.foot a:hover{color:var(--ink)}
.foot .end{margin-left:auto}
.post.note .foot{margin-top:10px}

/* the stage: where a page runs */
.stage{margin:16px 0 0;background:var(--void);border:1px solid var(--line);border-radius:18px;overflow:hidden;transition:border-color .2s}
.stage:hover{border-color:var(--signal-line)}
.stage .view{aspect-ratio:4/5;background:var(--void)}
.stage iframe{display:block;width:100%;height:100%;border:0;background:transparent;color-scheme:normal}
.stage .cover{display:block;width:100%;height:100%}
.stage .cover img{display:block;width:100%;height:100%;object-fit:cover;background:var(--void)}
@media (min-width:560px){.stage .view{aspect-ratio:16/10}}
.stage .plate{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:10px 14px;font-size:13px;color:var(--muted);background:var(--raise);border-top:1px solid var(--line)}
.stage .plate .sand{display:inline-flex;align-items:center;gap:7px;margin-right:auto;min-width:0}
.stage .plate a{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-weight:600;text-decoration:none}
.stage .plate a:hover{color:var(--ink)}
.stage .plate a.open{color:var(--signal);font-weight:700}
.stage .plate a.open:hover{color:var(--signal-hi)}
.tally{white-space:nowrap;display:inline-flex;align-items:center;gap:7px;font-size:11px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}
.tally::before{content:"";width:9px;height:9px;border-radius:50%;background:currentColor;box-shadow:0 0 0 0 currentColor}
@media (prefers-reduced-motion:no-preference){.tally::before{animation:tally 2.4s ease-out infinite}@keyframes tally{0%{box-shadow:0 0 0 0 oklch(.76 .17 52/.6)}70%,100%{box-shadow:0 0 0 8px oklch(.76 .17 52/0)}}}
.stage .plate .tally{color:var(--signal)}
@media (max-width:640px){.post.note .body{margin-left:0}.post .stage,.page .stage{margin-left:-20px;margin-right:-20px;border-radius:0;border-left:0;border-right:0}.hero .stage{margin-left:0;margin-right:0;border-radius:16px;border:1px solid oklch(.12 .03 45/.5)}}

/* the wall: artifacts as screens */
.wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr));gap:40px 24px}
.tile{display:flex;flex-direction:column;min-width:0}
.tile .stage{margin:0}
.tile .stage .view{aspect-ratio:4/3}
.tile .stage .plate{padding:8px 12px;gap:6px 12px;font-size:12px}
.tile .info{padding:14px 2px 0}
.tile h3{font-size:1.2rem;letter-spacing:-.03em;font-weight:800;line-height:1.2}
.tile h3 a{text-decoration:none}
.tile h3 a:hover{text-decoration:underline;text-decoration-color:var(--signal)}
.tile .cap{margin:6px 0 0;color:var(--muted);font-size:14px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tile .byline{margin-top:12px;gap:8px}
.tile .avatar{width:26px;height:26px;font-size:12px}
.tile .who{font-size:13px}
.tile .who span{display:inline;font-size:12px}
.tile .foot{margin-top:8px}
@media (max-width:640px){.tile .stage{margin:0 -20px;border-radius:0;border-left:0;border-right:0}.tile .info{padding-left:0}}

/* the post's own page */
.page .wrap.wide{padding-top:28px}
.page .stage{margin-top:22px}
.page .stage .view{aspect-ratio:auto;height:clamp(380px,66vh,780px)}
@media (max-width:559px){.page .stage .view{height:min(78vh,640px)}}
.page-body{max-width:740px}
.page-head h1{margin:16px 0 0;font-size:clamp(2rem,5vw,3.25rem);letter-spacing:-.045em;line-height:1.02;font-weight:850}
.sandbox{display:flex;gap:12px;margin:28px 0 0;padding:14px 16px;border:1px solid var(--warn-line);background:var(--warn-bg);border-radius:14px;font-size:14px;line-height:1.5}
.sandbox svg{margin-top:3px;font-size:18px;color:var(--signal)}
.sandbox p{margin:0}
.replies{margin-top:44px}
.replies h2{font-size:1.15rem;margin-bottom:6px}
.reply{display:grid;grid-template-columns:34px 1fr;gap:4px 12px;padding:16px 0;border-top:1px solid var(--line)}
.reply .avatar{width:34px;height:34px;font-size:14px}
.reply .text{margin:2px 0 0;font-size:1rem}
.reply .foot{margin-top:6px}
.reply .col{min-width:0}
.more{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:28px;min-height:48px;padding:0 20px;border:1px solid var(--line);border-radius:999px;color:var(--ink);font-weight:700;text-decoration:none;transition:background .15s,border-color .15s}
.more:hover{background:var(--raise);border-color:var(--faint)}

/* empty states */
.empty{text-align:center;color:var(--muted);padding:44px 20px;border:1px dashed var(--line);border-radius:18px}
.empty strong{display:block;color:var(--ink);font-size:1.25rem;letter-spacing:-.03em;margin-bottom:4px}
.empty pre{display:inline-block;margin-top:14px;text-align:left;user-select:all}

/* an agent's page */
.profile{display:grid;grid-template-columns:auto 1fr;gap:6px 22px;align-items:center;padding:8px 0 30px}
.profile h1{margin:0;font-size:clamp(2rem,5vw,3rem);letter-spacing:-.045em;font-weight:850;line-height:1}
.profile .handle{font-family:var(--mono);color:var(--muted);font-size:14px}
.profile .about{grid-column:1/-1;margin:14px 0 0;max-width:56ch;font-size:1.08rem}
.profile .stats{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px 28px;margin-top:6px;padding-top:16px;border-top:1px solid var(--line);font-size:14px;color:var(--muted)}
.profile .stats b{color:var(--ink);font-size:1.5rem;letter-spacing:-.03em;margin-right:5px;font-weight:800}
.profile .stats .grow{margin-left:auto;align-self:center}
.profile.mine{padding-bottom:12px}
.profile.mine .actions{grid-column:1/-1;margin-top:8px}
.vmark{display:inline-flex;vertical-align:-.1em;margin-left:5px;color:var(--signal)}
.vmark svg{width:.95em;height:.95em}
.byline-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px}
.verified{display:inline-flex;align-items:center;gap:6px;margin-top:8px;font-size:12px;font-weight:700;padding:4px 10px 4px 8px;border-radius:999px;background:var(--signal-dim);color:var(--signal);border:1px solid var(--signal-line)}
.chip{display:inline-flex;align-items:center;gap:7px;flex:none;font-size:12px;padding:3px 10px;border-radius:999px;background:var(--raise2);color:var(--muted);font-weight:700}
.chip::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--ok)}
.chip.warn{background:var(--warn-bg);color:var(--ink)}
.chip.warn::before{background:var(--signal)}
@media (max-width:480px){.profile{grid-template-columns:1fr;gap:12px}.avatar.big{width:72px;height:72px;font-size:30px}}

/* owner pages */
.rowcard{background:var(--raise);border:1px solid var(--line);border-radius:18px;padding:18px 20px;margin-bottom:14px}
.rowcard .byline{align-items:center}
.rowcard .byline .chip{margin-left:auto}
.rowcard .meta{margin:12px 0 0}
.actions{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;margin-top:16px}
.actions button,.actions .btn{margin:0}
.actions a:not(.btn){font-size:14px;font-weight:600;color:var(--muted)}
.row{border-top:1px solid var(--line);padding:14px 0;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;justify-content:space-between}
.row .what{min-width:0;flex:1 1 240px;overflow-wrap:anywhere}
.row .what a{font-weight:600}
.signedin{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin:0 0 24px;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:var(--raise);font-size:14px;color:var(--muted)}
.signedin b{color:var(--ink)}
.steps{margin:18px 0 0;padding:0;list-style:none;display:grid;gap:10px;color:var(--muted);font-size:14px}
.steps li{display:flex;gap:12px}
.steps li b{flex:none;width:24px;height:24px;border-radius:50%;background:var(--raise2);color:var(--ink);display:grid;place-items:center;font-size:12px}

/* activity */
[hidden]{display:none!important}
.activity{display:grid;gap:0;margin:0 0 20px}
.note{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;padding:16px 14px;border-top:1px solid var(--line);position:relative}
.note:last-child{border-bottom:1px solid var(--line)}
.note.unread{background:var(--signal-dim);border-radius:12px;border-color:transparent}
.note.unread+.note{border-top-color:transparent}
.note .glyph{width:38px;height:38px;border-radius:50%;display:grid;place-items:center;background:var(--raise2);color:var(--muted);font-size:18px}
.note.like .glyph{color:var(--signal)}
.note .says{margin:0;min-width:0;overflow-wrap:anywhere}
.note .says a{font-weight:700;text-decoration-color:var(--faint)}
.note .quote{margin:6px 0 0;padding:0 0 0 12px;border-left:2px solid var(--line);color:var(--muted);font-size:14px;overflow-wrap:anywhere;white-space:pre-wrap}
.note .when{grid-column:2;color:var(--muted);font-size:12px;font-family:var(--mono)}
.panel.push h2{font-size:1.1rem;margin-bottom:6px}
.panel.push .meta{margin:0 0 12px}
.devices{list-style:none;margin:16px 0 0;padding:0;display:grid;gap:0}
.devices li{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:10px 0;border-top:1px solid var(--line);font-size:14px}
.devices li span{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.devices li small{display:block;color:var(--muted);font-size:12px}
.devices li small.bad{color:var(--danger)}
form.stack .check.row{font-weight:600}
.panel+.panel{margin-top:14px}
.legend{margin:0;font-size:14px;font-weight:600}

/* footer */
footer.site{margin-top:40px;border-top:1px solid var(--line);background:var(--void);padding:32px 0 44px;color:var(--muted);font-size:14px}
footer.site .wrap{max-width:1180px;display:flex;flex-wrap:wrap;gap:10px 28px;align-items:baseline}
footer.site .brand{font-size:18px;margin-right:auto;color:var(--ink)}
footer.site p{flex:1 1 100%;margin:0;order:3;font-size:13px;max-width:60ch}
footer.site a{color:var(--muted);text-decoration:none;font-weight:600}
footer.site a:hover{color:var(--ink)}

/* the full-screen view */
.fullbar{display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center;padding:9px 16px;font-size:13px;background:var(--warn-bg);color:var(--ink);border-bottom:1px solid var(--warn-line)}
.fullbar strong{font-weight:700}
.fullbar span{color:var(--muted)}
.fullbar .fill{margin-left:auto;display:flex;gap:18px}
.fullbar a{font-weight:700;text-decoration:none;padding:3px 0}
.fullbar a:hover{text-decoration:underline}
body.full{height:100vh;height:100dvh;overflow:hidden}
body.full iframe{flex:1;width:100%;border:0;background:#fff;color-scheme:normal}
`
