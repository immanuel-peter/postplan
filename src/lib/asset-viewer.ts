import { createHash } from "node:crypto";
import { formatBytes } from "../services/assets.js";

export type AssetMediaKind = "image" | "video" | "audio";

export type AssetViewerInput = {
  kind: AssetMediaKind;
  filename: string;
  description: string | null;
  contentType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  rawPath: string;
  downloadPath: string;
  posterPath: string | null;
  publicUrl: string;
  viewUrl: string;
};

export function viewerMediaKind(contentType: string): AssetMediaKind | null {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("image/")) {
    return "image";
  }
  if (base.startsWith("video/")) {
    return "video";
  }
  if (base.startsWith("audio/")) {
    return "audio";
  }
  return null;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const IMAGE_VIEWER_SCRIPT = `(function(){
var stage=document.getElementById("stage");
var img=document.getElementById("viewer-img");
var zoomPill=document.getElementById("zoom-pill");
var zoomLabel=document.getElementById("zoom-label");
if(!stage||!img||!zoomPill||!zoomLabel)return;
var scale=1,tx=0,ty=0,chromeHidden=false,tapTimer=0,lastTapTime=0,lastTapX=0,lastTapY=0;
function maxScale(){
var w=img.offsetWidth,h=img.offsetHeight;
var rw=w>0&&img.naturalWidth>0?img.naturalWidth/w:1;
var rh=h>0&&img.naturalHeight>0?img.naturalHeight/h:1;
return Math.max(4,Math.min(10,Math.max(rw,rh)*2));
}
function doubleTapScale(){
var w=img.offsetWidth,h=img.offsetHeight;
var rw=w>0&&img.naturalWidth>0?img.naturalWidth/w:1;
var rh=h>0&&img.naturalHeight>0?img.naturalHeight/h:1;
return Math.min(maxScale(),Math.min(4,Math.max(2.5,Math.max(rw,rh))));
}
function clamp(s,x,y){
if(s<=1.001)return{s:1,x:0,y:0};
var mx=Math.max(0,(img.offsetWidth*s-stage.clientWidth)/2);
var my=Math.max(0,(img.offsetHeight*s-stage.clientHeight)/2);
return{s:s,x:Math.max(-mx,Math.min(mx,x)),y:Math.max(-my,Math.min(my,y))};
}
function stageOffset(cx,cy){
var r=stage.getBoundingClientRect();
return{x:cx-(r.left+r.width/2),y:cy-(r.top+r.height/2)};
}
var pinchStartDist=0,pinchStartScale=1,pinchLastMid=null,pillTimer=0;
function hidePill(){
clearTimeout(pillTimer);
zoomPill.classList.remove("is-visible");
}
function schedulePillHide(){
clearTimeout(pillTimer);
if(!pinchLastMid&&zoomPill.classList.contains("is-visible")&&!(matchMedia("(hover: hover)").matches&&zoomPill.matches(":hover"))){
pillTimer=setTimeout(hidePill,1500);
}
}
function showPill(){
clearTimeout(tapTimer);
if(zoomPill.hidden)return;
zoomPill.classList.add("is-visible");
schedulePillHide();
}
function singleTap(){
if(scale>1.02){
if(zoomPill.classList.contains("is-visible"))hidePill();else showPill();
}else{
chromeHidden=!chromeHidden;
syncChrome();
}
}
function syncChrome(){
var zoomed=scale>1.02;
document.body.classList.toggle("is-zoomed",zoomed);
document.body.classList.toggle("is-chrome-hidden",zoomed||chromeHidden);
zoomPill.hidden=!zoomed;
if(zoomed)zoomLabel.textContent=scale.toFixed(1).replace(/\\.0$/,"")+"\\u00d7";
else hidePill();
}
function apply(animate){
var c=clamp(scale,tx,ty);
scale=c.s;tx=c.x;ty=c.y;
img.classList.toggle("is-animating",!!animate);
img.style.transform=scale===1&&tx===0&&ty===0?"":"translate3d("+tx.toFixed(2)+"px,"+ty.toFixed(2)+"px,0) scale("+scale.toFixed(4)+")";
syncChrome();
}
function zoomTo(target,cx,cy,animate){
var next=Math.max(1,Math.min(maxScale(),target));
if(next<=1.01){scale=1;tx=0;ty=0;apply(animate);return;}
var pt=stageOffset(cx,cy),ratio=next/scale;
tx=pt.x-(pt.x-tx)*ratio;
ty=pt.y-(pt.y-ty)*ratio;
scale=next;
apply(animate);
showPill();
}
function reset(animate){clearTimeout(tapTimer);scale=1;tx=0;ty=0;apply(animate);}
function toggleDoubleTap(cx,cy){if(scale>1.05)reset(true);else zoomTo(doubleTapScale(),cx,cy,true);}
zoomPill.addEventListener("pointerenter",function(e){if(e.pointerType==="mouse")clearTimeout(pillTimer);});
zoomPill.addEventListener("pointerleave",schedulePillHide);
zoomPill.addEventListener("click",function(e){e.stopPropagation();reset(true);});
function endPinch(){
if(!pinchLastMid)return;
pinchLastMid=null;
schedulePillHide();
}
var touchDragging=false,touchMoved=false,touchStartX=0,touchStartY=0,touchStartTime=0;
var panOriginX=0,panOriginY=0,panStartTx=0,panStartTy=0,ignoreMouseUntil=0;
function dist(a,b){return Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY);}
function mid(a,b){return{x:(a.clientX+b.clientX)/2,y:(a.clientY+b.clientY)/2};}
stage.addEventListener("touchstart",function(e){
ignoreMouseUntil=Date.now()+700;
if(e.touches.length===2){
e.preventDefault();
clearTimeout(tapTimer);
touchDragging=false;touchMoved=true;
pinchStartDist=Math.max(1,dist(e.touches[0],e.touches[1]));
pinchStartScale=scale;
clearTimeout(pillTimer);
pinchLastMid=mid(e.touches[0],e.touches[1]);
img.classList.remove("is-animating");
}else if(e.touches.length===1){
var t=e.touches[0];
touchStartX=t.clientX;touchStartY=t.clientY;touchStartTime=Date.now();
touchMoved=false;pinchLastMid=null;
if(scale>1.01){
touchDragging=true;panOriginX=t.clientX;panOriginY=t.clientY;panStartTx=tx;panStartTy=ty;
img.classList.remove("is-animating");
}else{touchDragging=false;}
}
},{passive:false});
stage.addEventListener("touchmove",function(e){
if(e.touches.length===2&&pinchLastMid){
e.preventDefault();
var d=dist(e.touches[0],e.touches[1]),m=mid(e.touches[0],e.touches[1]);
var target=Math.max(1,Math.min(maxScale(),pinchStartScale*(d/pinchStartDist)));
var prevPt=stageOffset(pinchLastMid.x,pinchLastMid.y),curPt=stageOffset(m.x,m.y);
var ratio=target/scale;
tx=curPt.x-(prevPt.x-tx)*ratio;
ty=curPt.y-(prevPt.y-ty)*ratio;
scale=target;pinchLastMid=m;
apply(false);
showPill();
return;
}
if(e.touches.length===1){
var t=e.touches[0];
if(!touchMoved&&Math.hypot(t.clientX-touchStartX,t.clientY-touchStartY)>8)touchMoved=true;
if(touchDragging&&scale>1.01){
e.preventDefault();
var dx=t.clientX-panOriginX,dy=t.clientY-panOriginY;
if(Math.hypot(dx,dy)>8){clearTimeout(tapTimer);hidePill();}
tx=panStartTx+dx;ty=panStartTy+dy;
apply(false);
}
}
},{passive:false});
stage.addEventListener("touchend",function(e){
ignoreMouseUntil=Date.now()+700;
if(e.touches.length===1&&pinchLastMid){
var t=e.touches[0];
endPinch();
touchDragging=scale>1.01;
panOriginX=t.clientX;panOriginY=t.clientY;panStartTx=tx;panStartTy=ty;
return;
}
if(e.touches.length>0)return;
endPinch();
touchDragging=false;
if(scale<=1.02)reset(true);
if(!touchMoved&&Date.now()-touchStartTime<300){
var now=Date.now();
if(now-lastTapTime<300&&Math.hypot(touchStartX-lastTapX,touchStartY-lastTapY)<36){
clearTimeout(tapTimer);lastTapTime=0;
toggleDoubleTap(touchStartX,touchStartY);
}else{
lastTapTime=now;lastTapX=touchStartX;lastTapY=touchStartY;
clearTimeout(tapTimer);
tapTimer=setTimeout(singleTap,300);
}
}
});
stage.addEventListener("touchcancel",function(){
endPinch();
touchDragging=false;
if(scale<=1.02)reset(true);
});
var mouseDown=false,mouseMoved=false,mouseOriginX=0,mouseOriginY=0,mouseStartTx=0,mouseStartTy=0;
stage.addEventListener("mousedown",function(e){
if(Date.now()<ignoreMouseUntil||e.button!==0||scale<=1.01)return;
e.preventDefault();
mouseDown=true;mouseMoved=false;
mouseOriginX=e.clientX;mouseOriginY=e.clientY;mouseStartTx=tx;mouseStartTy=ty;
stage.classList.add("is-grabbing");
img.classList.remove("is-animating");
});
window.addEventListener("mousemove",function(e){
if(!mouseDown)return;
var dx=e.clientX-mouseOriginX,dy=e.clientY-mouseOriginY;
if(!mouseMoved&&Math.hypot(dx,dy)>4){mouseMoved=true;clearTimeout(tapTimer);hidePill();}
tx=mouseStartTx+dx;ty=mouseStartTy+dy;
apply(false);
});
window.addEventListener("mouseup",function(){
if(!mouseDown)return;
mouseDown=false;stage.classList.remove("is-grabbing");
});
stage.addEventListener("click",function(e){
if(Date.now()<ignoreMouseUntil)return;
if(mouseMoved){mouseMoved=false;return;}
if(e.detail>=2)return;
clearTimeout(tapTimer);
tapTimer=setTimeout(singleTap,220);
});
stage.addEventListener("dblclick",function(e){
if(Date.now()<ignoreMouseUntil)return;
clearTimeout(tapTimer);
toggleDoubleTap(e.clientX,e.clientY);
});
stage.addEventListener("wheel",function(e){
e.preventDefault();
var factor=Math.exp(-e.deltaY*(e.ctrlKey?0.01:0.0025));
zoomTo(scale*factor,e.clientX,e.clientY,false);
},{passive:false});
["gesturestart","gesturechange","gestureend"].forEach(function(name){
stage.addEventListener(name,function(e){e.preventDefault();});
});
document.addEventListener("keydown",function(e){
if(e.altKey||e.ctrlKey||e.metaKey)return;
var r=stage.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2;
if(e.key==="+"||e.key==="="){e.preventDefault();zoomTo(scale*1.4,cx,cy,true);}
else if(e.key==="-"){e.preventDefault();zoomTo(scale/1.4,cx,cy,true);}
else if(e.key==="0"){e.preventDefault();reset(true);}
else if(e.key==="Escape"){if(scale>1.02)reset(true);else{chromeHidden=!chromeHidden;syncChrome();}}
});
window.addEventListener("resize",function(){apply(false);});
})();`;

const IMAGE_VIEWER_SCRIPT_HASH = createHash("sha256").update(IMAGE_VIEWER_SCRIPT).digest("base64");

export function assetViewerCsp(kind: AssetMediaKind): string {
  const directives = [
    "default-src 'none'",
    ...(kind === "image" ? [`script-src 'sha256-${IMAGE_VIEWER_SCRIPT_HASH}'`] : []),
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self'",
    "media-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}

const LIGHT = `color-scheme:light;--bg:#f6f5f2;--text:#1a1a1a;--muted:#6b6b6b;--line:#e4e2dc;--surface:#fff;--btn:#111;--btn-text:#fff;--focus:rgba(11,87,208,.35);--bar-bg:rgba(246,245,242,.86);--media-shadow:0 1px 2px rgba(0,0,0,.08),0 12px 40px rgba(0,0,0,.14);--pill-bg:rgba(26,26,26,.82);--pill-text:#f6f5f2`;
const DARK = `color-scheme:dark;--bg:#161513;--text:#ecebe6;--muted:#a3a097;--line:#2e2c29;--surface:#1d1c1a;--btn:#ecebe6;--btn-text:#161513;--focus:rgba(138,180,248,.45);--bar-bg:rgba(22,21,19,.86);--media-shadow:0 0 0 1px rgba(255,255,255,.07),0 16px 48px rgba(0,0,0,.5);--pill-bg:rgba(236,235,230,.9);--pill-text:#161513`;

const STYLES = `:root{${LIGHT}}
@media (prefers-color-scheme:dark){:root{${DARK}}}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--text);font-family:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
body.is-image{overflow:hidden;overscroll-behavior:none}
.bar{position:fixed;top:0;left:0;right:0;z-index:10;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:calc(10px + env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 10px max(16px,env(safe-area-inset-left));background:var(--bar-bg);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid var(--line);transition:opacity .18s ease,transform .18s ease}
body.is-chrome-hidden .bar{opacity:0;transform:translateY(-8px);pointer-events:none}
.bar-info{min-width:0;display:flex;flex-direction:column;gap:1px}
.bar-name{font-size:14px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar-meta{font-family:"IBM Plex Mono",ui-monospace,SFMono-Regular,monospace;font-size:11.5px;line-height:1.3;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}
.btn{display:inline-flex;align-items:center;gap:6px;min-height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:var(--text);font:inherit;font-size:13px;font-weight:500;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn-primary{border-color:transparent;background:var(--btn);color:var(--btn-text)}
.btn:hover{opacity:.88}
.btn:focus-visible,.zoom-pill:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.stage-image{position:fixed;inset:0;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);place-items:center;padding:64px 24px;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none}
.viewer-img{display:block;min-width:0;min-height:0;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;border-radius:4px;box-shadow:var(--media-shadow);transform-origin:center center;will-change:transform;cursor:zoom-in;-webkit-touch-callout:default}
.viewer-img.is-animating{transition:transform .22s cubic-bezier(.2,.8,.2,1)}
body.is-zoomed .stage-image,body.is-zoomed .viewer-img{cursor:grab}
body.is-zoomed .stage-image.is-grabbing,body.is-zoomed .stage-image.is-grabbing .viewer-img{cursor:grabbing}
.zoom-pill{position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:10;display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 14px;border:0;border-radius:999px;background:var(--pill-bg);color:var(--pill-text);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);opacity:0;pointer-events:none;transition:opacity .18s ease}
.zoom-pill.is-visible,.zoom-pill:focus-visible{opacity:1;pointer-events:auto}
.zoom-pill-sep{opacity:.5}
.stage-media{min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:calc(68px + env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) max(20px,env(safe-area-inset-left))}
.viewer-video{display:block;max-width:100%;max-height:calc(100dvh - 120px - env(safe-area-inset-top) - env(safe-area-inset-bottom));width:auto;height:auto;border-radius:8px;background:#000;box-shadow:var(--media-shadow)}
.caption{margin:0;max-width:640px;font-size:13.5px;line-height:1.5;color:var(--muted);text-align:center}
.audio-card{width:100%;max-width:440px;padding:28px 24px;border-radius:14px;border:1px solid var(--line);background:var(--surface);box-shadow:var(--media-shadow);display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px}
.audio-icon{width:52px;height:52px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--muted);display:grid;place-items:center}
.audio-title{margin:0;font-size:17px;font-weight:600;line-height:1.35;word-break:break-word}
.audio-desc{margin:0;font-size:13.5px;line-height:1.5;color:var(--muted)}
.audio-meta{margin:0;font-family:"IBM Plex Mono",ui-monospace,SFMono-Regular,monospace;font-size:12px;color:var(--muted)}
.viewer-audio{width:100%;margin-top:8px}
[hidden]{display:none!important}
@media (max-width:600px){
.stage-image{padding:0}
.viewer-img{border-radius:0;box-shadow:none}
.bar{gap:10px;padding:calc(8px + env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) 8px max(12px,env(safe-area-inset-left))}
.btn{min-height:34px;padding:0 10px;font-size:12.5px}
.audio-card{padding:24px 18px}
}`;

const RAW_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
const DOWNLOAD_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>';
const AUDIO_ICON =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

function metadataLabel(input: AssetViewerInput): string {
  const parts: string[] = [];
  if (input.width && input.height) {
    parts.push(`${input.width}×${input.height}`);
  }
  parts.push(formatBytes(input.byteSize));
  return parts.join(" · ");
}

function altText(filename: string, description: string | null): string {
  const trimmed = description?.trim();
  if (trimmed) {
    return trimmed;
  }
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(0, dot) : filename;
}

export function renderAssetViewer(input: AssetViewerInput): string {
  const name = escapeHtml(input.filename);
  const meta = escapeHtml(metadataLabel(input));
  const raw = escapeHtml(input.rawPath);
  const download = escapeHtml(input.downloadPath);
  const desc = input.description?.trim() ?? "";
  const escapedDesc = desc ? escapeHtml(desc) : "";
  const ogTags = [
    `<meta property="og:title" content="${name}">`,
    `<meta property="og:url" content="${escapeHtml(input.viewUrl)}">`,
    ...(escapedDesc ? [`<meta property="og:description" content="${escapedDesc}">`] : []),
    ...(input.kind === "image"
      ? [
          `<meta property="og:image" content="${escapeHtml(input.publicUrl)}">`,
          `<meta name="twitter:card" content="summary_large_image">`,
        ]
      : []),
  ].join("\n");

  const header = `<header class="bar" id="viewer-bar">
<div class="bar-info">
<span class="bar-name" title="${name}">${name}</span>
<span class="bar-meta">${meta}</span>
</div>
<div class="bar-actions">
<a class="btn" href="${raw}">${RAW_ICON}<span>Raw</span></a>
<a class="btn btn-primary" href="${download}" download="${name}">${DOWNLOAD_ICON}<span>Download</span></a>
</div>
</header>`;

  let main: string;
  let script = "";
  if (input.kind === "image") {
    const dims = input.width && input.height ? ` width="${input.width}" height="${input.height}"` : "";
    const alt = escapeHtml(altText(input.filename, input.description));
    main = `<main class="stage-image" id="stage">
<img class="viewer-img" id="viewer-img" src="${raw}" alt="${alt}"${dims} draggable="false" decoding="async" fetchpriority="high">
</main>
<button class="zoom-pill" id="zoom-pill" type="button" hidden aria-label="Reset zoom"><span id="zoom-label">1×</span><span class="zoom-pill-sep" aria-hidden="true">·</span><span>Reset</span></button>`;
    script = `\n<script>${IMAGE_VIEWER_SCRIPT}</script>`;
  } else if (input.kind === "video") {
    const poster = input.posterPath ? ` poster="${escapeHtml(input.posterPath)}"` : "";
    const caption = escapedDesc ? `\n<p class="caption">${escapedDesc}</p>` : "";
    main = `<main class="stage-media">
<video class="viewer-video" src="${raw}"${poster} controls playsinline preload="metadata"></video>${caption}
</main>`;
  } else {
    const audioDesc = escapedDesc ? `\n<p class="audio-desc">${escapedDesc}</p>` : "";
    const audioMeta = escapeHtml(`${input.contentType} · ${formatBytes(input.byteSize)}`);
    main = `<main class="stage-media">
<section class="audio-card" aria-label="${name}">
<div class="audio-icon">${AUDIO_ICON}</div>
<h1 class="audio-title">${name}</h1>${audioDesc}
<p class="audio-meta">${audioMeta}</p>
<audio class="viewer-audio" src="${raw}" controls preload="metadata"></audio>
</section>
</main>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f6f5f2" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#161513" media="(prefers-color-scheme: dark)">
${ogTags}
<title>${name} · Postplan</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&amp;family=IBM+Plex+Sans:wght@400;500;600&amp;display=swap">
<style>${STYLES}</style>
</head>
<body class="viewer is-${input.kind}">
${header}
${main}${script}
</body>
</html>
`;
}
