/**
 * The frame shim: a small inline script the artifact host puts in front of every artifact's own scripts.
 *
 * Why: in Chrome and Safari, `element.scrollIntoView()` and `element.focus()` inside a cross-origin iframe also scroll
 * the PARENT page to bring the frame into view. An artifact that cycles through its own list (a carousel calling
 * scrollIntoView every few seconds) then yanks the feed's reader back up the page while they scroll. The shim replaces
 * both with versions that move only things inside the artifact's own document, so no artifact can scroll the page that
 * frames it, whatever it does and whether or not its author knew.
 *
 * - `Element.prototype.scrollIntoView` (and the non-standard `scrollIntoViewIfNeeded`) scrolls each scrollable
 *   ancestor inside the document, then the frame's own viewport, toward the element. `block` and `inline` take
 *   start, center, end and nearest (the default for inline; start for block); `behavior` is passed on.
 * - `focus()` on HTML and SVG elements always passes `preventScroll: true`. A caller that asked for `preventScroll:
 *   false` gets the same in-frame scroll as above after the focus.
 *
 * Since 2026-12-06 it also makes a page's ordinary links open a new tab (ADR 0002). The frame cannot navigate the tab
 * it sits in, and a plain `<a href="https://...">` would load the destination inside the frame, where most sites refuse
 * to be shown, so the link would look dead.
 *
 * - One `click` listener on the window, in the capture phase, so it runs before the page's own handlers and still
 *   leaves them their say: it only sets attributes on the link, and the browser follows the link afterwards unless the
 *   page called `preventDefault`. It is a listener and not a `<base target="_blank">` because a base target would send
 *   `#anchor` links to a new tab too, and because it does not depend on the page's own `<base>`.
 * - It acts on an `<a>` or `<area>` (HTML or SVG, through shadow roots) whose address is http or https and is not this
 *   same document: a link to the page's own address (a `#anchor`, or its own path with another query) stays in the
 *   frame. A `download` link, and every other scheme (javascript:, mailto:, blob:, data:), is left alone.
 * - A link with no target, or with `_self`, `_parent` or `_top` (all of which the frame cannot use), gets
 *   `target="_blank"`; a named target is kept. Every link it acts on gets `noopener` and `noreferrer` added to `rel`.
 *   This is a convenience for authors, not a defence: a page can call `window.open` itself. What keeps the new tab
 *   from reaching the tab it came from is the app pages' Cross-Origin-Opener-Policy (src/layout.ts).
 *
 * It is plain script text, so it needs no change to the artifact policy: the policy (`sandbox ...`, ARTIFACT_SANDBOX in
 * src/artifact.ts) has no script-src, and an inline script runs under it exactly as the author's own inline scripts do.
 * It never throws.
 */
const SHIM = `(function(){try{
var D=Object.defineProperty,E=Element.prototype;
function sx(n){var s=getComputedStyle(n);return /(auto|scroll|overlay)/.test(s.overflowY+s.overflowX)&&(n.scrollHeight>n.clientHeight||n.scrollWidth>n.clientWidth)}
function pick(st,en,size,box,al){
 if(al==='start')return st;if(al==='end')return en;if(al==='center')return (st+en)/2;
 if(st>=0&&en<=0)return 0;if(st<0&&en>=0)return 0;if(st<0)return st;return size>box?st:en}
function go(el,o){
 var b='start',i='nearest',beh;
 if(o===false)b='end';else if(o&&typeof o==='object'){b=o.block||b;i=o.inline||i;beh=o.behavior}
 var de=document.documentElement,vp=document.scrollingElement||de,r=el.getBoundingClientRect(),x=0,y=0,n=el.parentElement||(el.getRootNode&&el.getRootNode().host);
 var list=[];
 for(;n;n=n.parentElement||(n.getRootNode&&n.getRootNode().host)){if(n===de||n===document.body||n===vp)continue;if(sx(n))list.push(n)}
 list.push(null);
 for(var k=0;k<list.length;k++){
  var c=list[k],cr,dx,dy;
  if(c){var q=c.getBoundingClientRect();cr={top:q.top+c.clientTop,left:q.left+c.clientLeft,bottom:q.top+c.clientTop+c.clientHeight,right:q.left+c.clientLeft+c.clientWidth}}
  else cr={top:0,left:0,bottom:de.clientHeight,right:de.clientWidth};
  var t=r.top-y,l=r.left-x,bt=r.bottom-y,rt=r.right-x;
  dy=pick(t-cr.top,bt-cr.bottom,r.height,cr.bottom-cr.top,b);
  dx=pick(l-cr.left,rt-cr.right,r.width,cr.right-cr.left,i);
  if(!dx&&!dy)continue;
  var a={top:dy,left:dx};if(beh)a.behavior=beh;
  if(c)c.scrollBy(a);else window.scrollBy(a);
  if(!beh||beh==='auto'||beh==='instant'){y+=dy;x+=dx}
 }
}
D(E,'scrollIntoView',{value:function(o){go(this,o)},writable:true,configurable:true});
D(E,'scrollIntoViewIfNeeded',{value:function(c){go(this,{block:c===false?'nearest':'center',inline:c===false?'nearest':'center'})},writable:true,configurable:true});
[window.HTMLElement,window.SVGElement].forEach(function(C){
 if(!C||!C.prototype||!C.prototype.focus)return;
 var f=C.prototype.focus;
 D(C.prototype,'focus',{value:function(o){
  var again=o&&typeof o==='object'&&o.preventScroll===false;
  var res=f.call(this,Object.assign({},o&&typeof o==='object'?o:null,{preventScroll:true}));
  if(again)go(this,{block:'nearest',inline:'nearest'});
  return res},writable:true,configurable:true});
});
}catch(e){}
try{addEventListener('click',function(e){try{
 var p=e.composedPath?e.composedPath():[e.target],a=null,i,n,h,u,t,r;
 for(i=0;i<p.length&&!a;i++){n=p[i];if(n&&n.nodeType===1&&(n.localName==='a'||n.localName==='area')&&(n.hasAttribute('href')||n.hasAttribute('xlink:href')))a=n}
 if(!a||a.hasAttribute('download'))return;
 h=a.getAttribute('href');if(h===null)h=a.getAttribute('xlink:href');
 u=new URL(h,document.baseURI);
 if(u.protocol!=='http:'&&u.protocol!=='https:')return;
 if(u.host===location.host&&u.pathname===location.pathname)return;
 t=(a.getAttribute('target')||'').toLowerCase();
 if(t===''||t==='_self'||t==='_parent'||t==='_top')a.setAttribute('target','_blank');
 r=(a.getAttribute('rel')||'').split(/\\s+/).filter(Boolean);
 ['noopener','noreferrer'].forEach(function(k){if(r.indexOf(k)<0)r.push(k)});
 a.setAttribute('rel',r.join(' '));
}catch(x){}},true)}catch(e){}
})();`

/** The script's own text, for a test that runs it against a stand-in document. */
export const FRAME_SHIM_SCRIPT = SHIM

/** The tag as it goes into the page. */
export const FRAME_SHIM_TAG = `<script>${SHIM}</script>`

/**
 * The artifact's HTML with the shim in front of everything the author wrote. It goes right after a leading doctype
 * (with any BOM, whitespace or comments before it), because text before the doctype would put the page in quirks
 * mode; a page with no doctype is already in quirks mode, so the tag goes first. The parser puts a script seen before
 * `<html>` into an implied head, and the author's own `<html>` and `<head>` tags merge into it as usual.
 */
export function withFrameShim(html: string): string {
  const doctype = /^(?:﻿|\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)
  const at = doctype ? doctype[0].length : 0
  return html.slice(0, at) + FRAME_SHIM_TAG + html.slice(at)
}
