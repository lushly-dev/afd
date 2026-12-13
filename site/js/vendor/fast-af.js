/* @lushly-dev/violet-elements 0.2.0-preview.8 on @lushly-dev/fast-element 3.1.4-preview.1, bundled for the FAST-AF pages by scripts/build-site-fast-af.mjs. Do not edit. */
var Gm=Object.defineProperty;var _t=(t,e,i)=>()=>{if(i)throw i[0];try{return t&&(e=t(t=0)),e}catch(o){throw i=[o],o}};var Ur=(t,e)=>{for(var i in e)Gm(t,i,{get:e[i],enumerable:!0})};var nf={};Ur(nf,{FallbackPositionController:()=>Yn,clearAnchorName:()=>Px,clearFallbackPosition:()=>Va,computeFallbackPosition:()=>of,createAnchorName:()=>Lt,normalizePlacement:()=>tf,positionFloatingFallback:()=>rf,resolveCssLengthPx:()=>ef,startLazyFallback:()=>Bx,supportsCssAnchorPositioning:()=>Xn,syncAnchorNames:()=>Lx});function Px(t,e){t&&t.style.getPropertyValue("anchor-name").trim()===e&&t.style.removeProperty("anchor-name")}function Lx(t){Bt(t.internalAnchor,t.externalAnchor,t.floating,t.anchorName)}function ef(t,e,i=8){let o=t.trim();if(!o)return i;if(o==="0")return 0;let r=/^(-?(?:\d+\.?\d*|\.\d+))px$/i.exec(o);if(r)return Number.parseFloat(r[1]);if(e.isConnected){let a=e.ownerDocument.createElement("div");if(a.style.position="absolute",a.style.visibility="hidden",a.style.pointerEvents="none",a.style.width="0",a.style.height="0",a.style.left=o,a.style.left){(e.shadowRoot??e).append(a);let d=Number.parseFloat(getComputedStyle(a).left);if(a.remove(),Number.isFinite(d))return d}return i}let n=/^(-?(?:\d+\.?\d*|\.\d+))(rem|em|in|cm|mm|pt|pc)$/i.exec(o);if(n){let s=Number.parseFloat(n[1]),a=n[2].toLowerCase();if(a==="rem"){let d=Number.parseFloat(getComputedStyle(e.ownerDocument.documentElement).fontSize)||16;return s*d}if(a==="em"){let d=Number.parseFloat(getComputedStyle(e).fontSize)||16;return s*d}let l={in:96,cm:96/2.54,mm:96/25.4,pt:96/72,pc:16};return s*(l[a]??1)}return i}function tf(t,e="below"){return t==="above"||t==="below"||t==="before"||t==="after"?t:e}function of(t,e,i,o={}){let r=o.gap??8,n=o.margin??8,s=o.align??"center",a=o.placement??"below",l=y=>{if(y==="above"){let M=s==="start"?t.left:t.left+(t.width-e.width)/2;return{top:t.top-e.height-r,left:M}}if(y==="below"){let M=s==="start"?t.left:t.left+(t.width-e.width)/2;return{top:t.bottom+r,left:M}}return y==="before"?{top:s==="start"?t.top:t.top+(t.height-e.height)/2,left:t.left-e.width-r}:{top:s==="start"?t.top:t.top+(t.height-e.height)/2,left:t.right+r}},d=l(a);if(a==="below"&&d.top+e.height>i.height-n){let y=l("above");(y.top>=n||y.top>i.height-(d.top+e.height))&&(a="above",d=y)}else if(a==="above"&&d.top<n){let y=l("below");(y.top+e.height<=i.height-n||i.height-(y.top+e.height)>d.top)&&(a="below",d=y)}else if(a==="after"&&d.left+e.width>i.width-n){let y=l("before");(y.left>=n||y.left>i.width-(d.left+e.width))&&(a="before",d=y)}else if(a==="before"&&d.left<n){let y=l("after");(y.left+e.width<=i.width-n||i.width-(y.left+e.width)>d.left)&&(a="after",d=y)}s==="start"&&(a==="below"||a==="above")&&d.left+e.width>i.width-n&&(d.left=t.right-e.width);let h=Math.max(n,i.width-e.width-n),p=Math.max(n,i.height-e.height-n),m=Math.min(Math.max(d.left,n),h);return{top:Math.min(Math.max(d.top,n),p),left:m,placement:a}}function rf(t,e,i={}){let o=t.getBoundingClientRect(),r=e.getBoundingClientRect(),n=of(o,r,{width:window.innerWidth,height:window.innerHeight},i);return e.style.position="fixed",e.style.inset="auto",e.style.margin="0",e.style.setProperty("position-area","none"),e.style.setProperty("position-try-fallbacks","none"),e.style.top=`${n.top}px`,e.style.left=`${n.left}px`,n}function Va(t){t&&(t.style.removeProperty("position"),t.style.removeProperty("top"),t.style.removeProperty("left"),t.style.removeProperty("inset"),t.style.removeProperty("margin"),t.style.removeProperty("position-area"),t.style.removeProperty("position-try-fallbacks"))}function Bx(t,e,i,o,r){let n=t??new Yn;return n.start(e,i,()=>{let[s,a,l,d,h,p]=o();return{placement:tf(s,a),align:l,gap:ef(d,h,p)}},r),n}var Yn,sf=_t(()=>{"use strict";No();Yn=class{#e=!1;#t=0;#o=null;#i=null;#r=null;start(e,i,o,r=!1){if(this.stop(),!r&&Xn()){Va(i());return}this.#e=!0,this.#o=e,this.#i=i,this.#r=o,this.update(),this.#t=requestAnimationFrame(()=>{this.#t=0,this.#e&&this.update()}),window.addEventListener("scroll",this.#n,!0),window.addEventListener("resize",this.#n)}update(){if(!this.#e||!this.#o||!this.#i||!this.#r)return;let e=this.#o(),i=this.#i();!e||!i||rf(e,i,this.#r())}stop(e){this.#t&&(cancelAnimationFrame(this.#t),this.#t=0),this.#e&&(window.removeEventListener("scroll",this.#n,!0),window.removeEventListener("resize",this.#n),this.#e=!1);let i=e??this.#i?.()??null;Va(i),this.#o=null,this.#i=null,this.#r=null}#n=()=>{this.update()}}});function Nx(){return Oa||(Oa=Promise.resolve().then(()=>(sf(),nf)).then(t=>(Pa=t,t))),Oa}function Lt(t,e){return`--${t}-anchor-${e}`}function Xn(){return!!(typeof CSS<"u"&&CSS.supports?.("(anchor-name: --a) and (position-area: block-end center) and (position-try-fallbacks: flip-block)"))}function Bt(t,e,i,o){if(e){t?.style.removeProperty("anchor-name"),i?.style.removeProperty("position-anchor");return}t?.style.setProperty("anchor-name",o),i?.style.setProperty("position-anchor",o)}var Pa,Oa,Nt,No=_t(()=>{"use strict";Pa=null,Oa=null;Nt=class{#e=null;#t=0;start(e,i,o,r=!1){let n=++this.#t;if(!r&&Xn()){this.#e?.stop(i());return}let s=a=>{n===this.#t&&(this.#e=a.startLazyFallback(this.#e,e,i,o,r))};if(Pa){s(Pa);return}Nx().then(s)}update(){this.#e?.update()}stop(e){this.#t+=1,this.#e?.stop(e)}}});function qa(t,e=""){let i=t.replaceAll(".","-");return e?`--${e}-${i}`:`--${i}`}var rm,nm=_t(()=>{"use strict";rm="violet"});function u0(t){let e=[],i=null;for(let o of t)if(i!==null)o===i&&(i=null);else if(o==='"'||o==="'")i=o;else if(o==="("||o==="[")e.push(o);else if(o in sm&&e.pop()!==sm[o])return!1;return i===null&&e.length===0}function es(t){return qa(t,rm)}function h0(t){return qa(t)}function p0(t){let e=[],i=t?.presets;if(typeof i!="object"||i===null||Array.isArray(i))return["the theme set has no presets object"];let o=Object.keys(i);o.length===0&&e.push("the theme set has no presets"),(typeof t.defaultPreset!="string"||!o.includes(t.defaultPreset))&&e.push(`the default preset '${String(t.defaultPreset)}' is not one of the presets (${o.join(", ")})`);for(let r of o){l0.test(r)||e.push(`the preset name '${r}' must be letters, digits, '-' and '_', starting with a letter or digit`);let n=i[r];if(!Array.isArray(n)){e.push(`the preset '${r}' is not a list of { id, value } tokens`);continue}let s=new Set;for(let a of n){let l=a?.id;if(typeof l!="string"||!c0.test(l)){e.push(`the preset '${r}' has a token with an invalid id ${JSON.stringify(l)}`);continue}s.has(l)&&e.push(`the preset '${r}' lists '${l}' more than once`),s.add(l);let d=a.value;(typeof d!="string"||d.trim()===""||d0.test(d)||!u0(d))&&e.push(`the preset '${r}' has an empty or unsafe value for '${l}': ${JSON.stringify(d)}`)}}return e}function am(t){return t.map(e=>`  ${es(e.id)}: ${e.value};`).join(`
`)}function f0(t){return[...new Set(Object.values(t.presets).flatMap(i=>i.map(o=>o.id)))].map(i=>`  ${h0(i)}: var(${es(i)});`).join(`
`)}function ts(t){let e=p0(t);if(e.length>0)throw new TypeError(`Invalid Violet theme set: ${e.join("; ")}`);let i=[":root,",`[${Zi}]`,"{",am(t.presets[t.defaultPreset]),"}"];for(let[o,r]of Object.entries(t.presets))o!==t.defaultPreset&&i.push(`:root[${qo}="${o}"],`,`[${Zi}][${qo}="${o}"]`,"{",am(r),"}");return i.push(":root,",`[${Zi}]`,"{",f0(t),"}"),i.join(`
`)}var Zi,qo,l0,c0,d0,sm,is=_t(()=>{"use strict";nm();Zi="data-violet-theme-root",qo="data-violet-theme",l0=/^[A-Za-z0-9][A-Za-z0-9_-]*$/,c0=/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/,d0=/[;{}<>]|\/\*|\\|[\r\n]/,sm={")":"(","]":"["}});var Lr,Wa,Ka=_t(()=>{"use strict";Lr="light",Wa=["light","dark","high-contrast","high-contrast-dark"]});var rs,cm=_t(()=>{"use strict";rs={defaultPreset:"light",presets:{light:[{id:"color.accent.background",value:"#dfecf4"},{id:"color.accent.text",value:"#1b5f80"},{id:"color.action.danger.background",value:"#c42a1a"},{id:"color.action.danger.hover",value:"#ad2416"},{id:"color.action.danger.pressed",value:"#96200f"},{id:"color.action.danger.text",value:"#ffffff"},{id:"color.action.primary.background",value:"#181b1a"},{id:"color.action.primary.hover",value:"#2f383e"},{id:"color.action.primary.pressed",value:"#262e33"},{id:"color.action.primary.text",value:"#f4f0ea"},{id:"color.action.secondary.background",value:"rgba(24, 27, 26, 0.07)"},{id:"color.action.secondary.border",value:"transparent"},{id:"color.action.secondary.hover",value:"rgba(24, 27, 26, 0.11)"},{id:"color.action.secondary.pressed",value:"rgba(24, 27, 26, 0.15)"},{id:"color.action.secondary.text",value:"#181b1a"},{id:"color.border.strong",value:"#6b7d6e"},{id:"color.border.subtle",value:"rgba(24, 27, 26, 0.10)"},{id:"color.control.selected.background",value:"#c0daeb"},{id:"color.control.selected.border",value:"rgba(27, 95, 128, 0.5)"},{id:"color.control.selected.foreground",value:"#1b5f80"},{id:"color.field.background",value:"#ffffff"},{id:"color.field.background.readonly",value:"rgba(24, 27, 26, 0.05)"},{id:"color.field.border",value:"#869089"},{id:"color.field.border.focus",value:"#28769e"},{id:"color.field.border.hover",value:"#48534b"},{id:"color.field.border.invalid",value:"#c42a1a"},{id:"color.field.placeholder",value:"#5e6460"},{id:"color.field.text",value:"#181b1a"},{id:"color.focus.ring",value:"#28769e"},{id:"color.state.danger.background",value:"#f7e4df"},{id:"color.state.danger.border",value:"transparent"},{id:"color.state.danger.foreground",value:"#c42a1a"},{id:"color.state.danger.text",value:"#c42a1a"},{id:"color.state.success.background",value:"#dfeae3"},{id:"color.state.success.border",value:"transparent"},{id:"color.state.success.foreground",value:"#2c5e4b"},{id:"color.state.success.text",value:"#2c5e4b"},{id:"color.state.warning.background",value:"#f3e8d2"},{id:"color.state.warning.border",value:"transparent"},{id:"color.state.warning.text",value:"#92400e"},{id:"color.surface.card",value:"#f8f9f3"},{id:"color.surface.floating",value:"#ffffff"},{id:"color.surface.highlight",value:"#ffffff"},{id:"color.surface.page",value:"#f4f0ea"},{id:"color.surface.pressed",value:"#d8dcd6"},{id:"color.surface.selected",value:"#dfecf4"},{id:"color.surface.subtle",value:"#e9e5de"},{id:"color.text.muted",value:"#5e6460"},{id:"color.text.primary",value:"#181b1a"},{id:"color.text.secondary",value:"#48534b"},{id:"duration.base",value:"180ms"},{id:"duration.fast",value:"120ms"},{id:"duration.slow",value:"280ms"},{id:"easing.emphasized",value:"cubic-bezier(0.16, 1, 0.3, 1)"},{id:"easing.standard",value:"cubic-bezier(0.2, 0, 0, 1)"},{id:"font.family.body",value:'"Inter", system-ui, sans-serif'},{id:"font.family.heading",value:'"Space Grotesk", "Segoe UI", system-ui, sans-serif'},{id:"font.family.mono",value:'"IBM Plex Mono", ui-monospace, Consolas, monospace'},{id:"radius.control",value:"8px"},{id:"radius.floating",value:"12px"},{id:"radius.inset",value:"4px"},{id:"radius.round",value:"9999px"},{id:"shadow.card",value:"0 0 0 1px rgba(24, 27, 26, 0.06), 0 1px 2px rgba(24, 27, 26, 0.06), 0 4px 10px -2px rgba(24, 27, 26, 0.06)"},{id:"shadow.control",value:"0 0 0 1px rgba(24, 27, 26, 0.05), 0 1px 2px rgba(24, 27, 26, 0.10)"},{id:"shadow.floating",value:"0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20)"},{id:"shadow.well",value:"inset 0 2px 3px -1px rgba(0, 0, 0, 0.1)"},{id:"size.focus-ring.width",value:"2px"},{id:"size.target.comfortable",value:"44px"},{id:"size.target.compact",value:"24px"},{id:"size.target.natural",value:"32px"},{id:"space.inline.group",value:"8px"},{id:"space.inline.hairline",value:"2px"},{id:"space.inline.tight",value:"4px"},{id:"space.layout.page",value:"24px"},{id:"space.layout.panel",value:"12px"},{id:"space.stack.group",value:"8px"},{id:"space.stack.section",value:"12px"},{id:"space.stack.tight",value:"4px"},{id:"type.body.line",value:"20px"},{id:"type.body.size",value:"14px"},{id:"type.body.weight",value:"400"},{id:"type.caption.line",value:"16px"},{id:"type.caption.size",value:"12px"},{id:"type.caption.weight",value:"400"},{id:"type.heading.page.line",value:"32px"},{id:"type.heading.page.size",value:"24px"},{id:"type.heading.page.weight",value:"600"},{id:"type.heading.section.line",value:"24px"},{id:"type.heading.section.size",value:"18px"},{id:"type.heading.section.weight",value:"600"},{id:"type.label.line",value:"16px"},{id:"type.label.size",value:"13px"},{id:"type.label.weight",value:"500"},{id:"weight.light",value:"100"},{id:"weight.medium",value:"500"},{id:"weight.regular",value:"400"},{id:"weight.semibold",value:"600"},{id:"z-index.base",value:"0"},{id:"z-index.modal",value:"300"},{id:"z-index.overlay",value:"100"},{id:"z-index.popover",value:"200"},{id:"z-index.raised",value:"1"},{id:"z-index.sticky",value:"10"},{id:"z-index.toast",value:"400"}],dark:[{id:"color.accent.background",value:"#162832"},{id:"color.accent.text",value:"#a1d4f3"},{id:"color.action.danger.background",value:"#c42a1a"},{id:"color.action.danger.hover",value:"#ad2416"},{id:"color.action.danger.pressed",value:"#96200f"},{id:"color.action.danger.text",value:"#ffffff"},{id:"color.action.primary.background",value:"#f4f0ea"},{id:"color.action.primary.hover",value:"#d8dcd6"},{id:"color.action.primary.pressed",value:"#bec6bd"},{id:"color.action.primary.text",value:"#141515"},{id:"color.action.secondary.background",value:"rgba(244, 240, 234, 0.09)"},{id:"color.action.secondary.border",value:"transparent"},{id:"color.action.secondary.hover",value:"rgba(244, 240, 234, 0.13)"},{id:"color.action.secondary.pressed",value:"rgba(244, 240, 234, 0.17)"},{id:"color.action.secondary.text",value:"#f4f0ea"},{id:"color.border.strong",value:"#999e9b"},{id:"color.border.subtle",value:"rgba(244, 240, 234, 0.10)"},{id:"color.control.selected.background",value:"#162832"},{id:"color.control.selected.border",value:"rgba(61, 146, 191, 0.5)"},{id:"color.control.selected.foreground",value:"#a1d4f3"},{id:"color.field.background",value:"rgba(0, 0, 0, 0.26)"},{id:"color.field.background.readonly",value:"rgba(244, 240, 234, 0.06)"},{id:"color.field.border",value:"#767b78"},{id:"color.field.border.focus",value:"#3d92bf"},{id:"color.field.border.hover",value:"#999e9b"},{id:"color.field.border.invalid",value:"#ff897a"},{id:"color.field.placeholder",value:"#999e9b"},{id:"color.field.text",value:"#f4f0ea"},{id:"color.focus.ring",value:"#3d92bf"},{id:"color.state.danger.background",value:"#3d211d"},{id:"color.state.danger.border",value:"transparent"},{id:"color.state.danger.foreground",value:"#ff897a"},{id:"color.state.danger.text",value:"#ffab99"},{id:"color.state.success.background",value:"#1b2823"},{id:"color.state.success.border",value:"transparent"},{id:"color.state.success.foreground",value:"#a3ebcd"},{id:"color.state.success.text",value:"#a3ebcd"},{id:"color.state.warning.background",value:"#3a2b18"},{id:"color.state.warning.border",value:"transparent"},{id:"color.state.warning.text",value:"#f3d6a3"},{id:"color.surface.card",value:"#1b1c1c"},{id:"color.surface.floating",value:"#252727"},{id:"color.surface.highlight",value:"#333333"},{id:"color.surface.page",value:"#141515"},{id:"color.surface.pressed",value:"rgba(244, 240, 234, 0.14)"},{id:"color.surface.selected",value:"#162832"},{id:"color.surface.subtle",value:"#202222"},{id:"color.text.muted",value:"#999e9b"},{id:"color.text.primary",value:"#f4f0ea"},{id:"color.text.secondary",value:"#CCCCCC"},{id:"duration.base",value:"180ms"},{id:"duration.fast",value:"120ms"},{id:"duration.slow",value:"280ms"},{id:"easing.emphasized",value:"cubic-bezier(0.16, 1, 0.3, 1)"},{id:"easing.standard",value:"cubic-bezier(0.2, 0, 0, 1)"},{id:"font.family.body",value:'"Inter", system-ui, sans-serif'},{id:"font.family.heading",value:'"Space Grotesk", "Segoe UI", system-ui, sans-serif'},{id:"font.family.mono",value:'"IBM Plex Mono", ui-monospace, Consolas, monospace'},{id:"radius.control",value:"8px"},{id:"radius.floating",value:"12px"},{id:"radius.inset",value:"4px"},{id:"radius.round",value:"9999px"},{id:"shadow.card",value:"0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.32), 0 6px 14px -2px rgba(0, 0, 0, 0.30)"},{id:"shadow.control",value:"0 0 0 1px rgba(244, 240, 234, 0.07), 0 1px 2px rgba(0, 0, 0, 0.40)"},{id:"shadow.floating",value:"0 0 0 1px rgba(244, 240, 234, 0.13), 0 6px 16px -2px rgba(0, 0, 0, 0.45), 0 22px 48px -8px rgba(0, 0, 0, 0.60)"},{id:"shadow.well",value:"inset 0 2px 3px -1px rgba(0, 0, 0, 0.28)"},{id:"size.focus-ring.width",value:"2px"},{id:"size.target.comfortable",value:"44px"},{id:"size.target.compact",value:"24px"},{id:"size.target.natural",value:"32px"},{id:"space.inline.group",value:"8px"},{id:"space.inline.hairline",value:"2px"},{id:"space.inline.tight",value:"4px"},{id:"space.layout.page",value:"24px"},{id:"space.layout.panel",value:"12px"},{id:"space.stack.group",value:"8px"},{id:"space.stack.section",value:"12px"},{id:"space.stack.tight",value:"4px"},{id:"type.body.line",value:"20px"},{id:"type.body.size",value:"14px"},{id:"type.body.weight",value:"400"},{id:"type.caption.line",value:"16px"},{id:"type.caption.size",value:"12px"},{id:"type.caption.weight",value:"400"},{id:"type.heading.page.line",value:"32px"},{id:"type.heading.page.size",value:"24px"},{id:"type.heading.page.weight",value:"600"},{id:"type.heading.section.line",value:"24px"},{id:"type.heading.section.size",value:"18px"},{id:"type.heading.section.weight",value:"600"},{id:"type.label.line",value:"16px"},{id:"type.label.size",value:"13px"},{id:"type.label.weight",value:"500"},{id:"weight.light",value:"100"},{id:"weight.medium",value:"500"},{id:"weight.regular",value:"400"},{id:"weight.semibold",value:"600"},{id:"z-index.base",value:"0"},{id:"z-index.modal",value:"300"},{id:"z-index.overlay",value:"100"},{id:"z-index.popover",value:"200"},{id:"z-index.raised",value:"1"},{id:"z-index.sticky",value:"10"},{id:"z-index.toast",value:"400"}],"high-contrast":[{id:"color.accent.background",value:"#ffffff"},{id:"color.accent.text",value:"#004A80"},{id:"color.action.danger.background",value:"#A30000"},{id:"color.action.danger.hover",value:"#8A0000"},{id:"color.action.danger.pressed",value:"#700000"},{id:"color.action.danger.text",value:"#ffffff"},{id:"color.action.primary.background",value:"#000000"},{id:"color.action.primary.hover",value:"#333333"},{id:"color.action.primary.pressed",value:"#4D4D4D"},{id:"color.action.primary.text",value:"#ffffff"},{id:"color.action.secondary.background",value:"#ffffff"},{id:"color.action.secondary.border",value:"#000000"},{id:"color.action.secondary.hover",value:"#E6E6E6"},{id:"color.action.secondary.pressed",value:"#CCCCCC"},{id:"color.action.secondary.text",value:"#000000"},{id:"color.border.strong",value:"#000000"},{id:"color.border.subtle",value:"#595959"},{id:"color.control.selected.background",value:"#E0E0E0"},{id:"color.control.selected.border",value:"#000000"},{id:"color.control.selected.foreground",value:"#000000"},{id:"color.field.background",value:"#ffffff"},{id:"color.field.background.readonly",value:"#F2F2F2"},{id:"color.field.border",value:"#595959"},{id:"color.field.border.focus",value:"#000000"},{id:"color.field.border.hover",value:"#000000"},{id:"color.field.border.invalid",value:"#A30000"},{id:"color.field.placeholder",value:"#3D3D3D"},{id:"color.field.text",value:"#000000"},{id:"color.focus.ring",value:"#000000"},{id:"color.state.danger.background",value:"#ffffff"},{id:"color.state.danger.border",value:"#A30000"},{id:"color.state.danger.foreground",value:"#A30000"},{id:"color.state.danger.text",value:"#A30000"},{id:"color.state.success.background",value:"#ffffff"},{id:"color.state.success.border",value:"#0B5A1E"},{id:"color.state.success.foreground",value:"#0B5A1E"},{id:"color.state.success.text",value:"#0B5A1E"},{id:"color.state.warning.background",value:"#ffffff"},{id:"color.state.warning.border",value:"#6B3200"},{id:"color.state.warning.text",value:"#6B3200"},{id:"color.surface.card",value:"#ffffff"},{id:"color.surface.floating",value:"#ffffff"},{id:"color.surface.highlight",value:"#ffffff"},{id:"color.surface.page",value:"#ffffff"},{id:"color.surface.pressed",value:"#E6E6E6"},{id:"color.surface.selected",value:"#E0E0E0"},{id:"color.surface.subtle",value:"#F2F2F2"},{id:"color.text.muted",value:"#3D3D3D"},{id:"color.text.primary",value:"#000000"},{id:"color.text.secondary",value:"#1F1F1F"},{id:"duration.base",value:"180ms"},{id:"duration.fast",value:"120ms"},{id:"duration.slow",value:"280ms"},{id:"easing.emphasized",value:"cubic-bezier(0.16, 1, 0.3, 1)"},{id:"easing.standard",value:"cubic-bezier(0.2, 0, 0, 1)"},{id:"font.family.body",value:'"Inter", system-ui, sans-serif'},{id:"font.family.heading",value:'"Space Grotesk", "Segoe UI", system-ui, sans-serif'},{id:"font.family.mono",value:'"IBM Plex Mono", ui-monospace, Consolas, monospace'},{id:"radius.control",value:"8px"},{id:"radius.floating",value:"12px"},{id:"radius.inset",value:"4px"},{id:"radius.round",value:"9999px"},{id:"shadow.card",value:"0 0 0 1px #000000"},{id:"shadow.control",value:"0 0 0 1px #000000"},{id:"shadow.floating",value:"0 0 0 2px #000000"},{id:"shadow.well",value:"inset 0 0 0 0 #000000"},{id:"size.focus-ring.width",value:"2px"},{id:"size.target.comfortable",value:"44px"},{id:"size.target.compact",value:"24px"},{id:"size.target.natural",value:"32px"},{id:"space.inline.group",value:"8px"},{id:"space.inline.hairline",value:"2px"},{id:"space.inline.tight",value:"4px"},{id:"space.layout.page",value:"24px"},{id:"space.layout.panel",value:"12px"},{id:"space.stack.group",value:"8px"},{id:"space.stack.section",value:"12px"},{id:"space.stack.tight",value:"4px"},{id:"type.body.line",value:"20px"},{id:"type.body.size",value:"14px"},{id:"type.body.weight",value:"400"},{id:"type.caption.line",value:"16px"},{id:"type.caption.size",value:"12px"},{id:"type.caption.weight",value:"400"},{id:"type.heading.page.line",value:"32px"},{id:"type.heading.page.size",value:"24px"},{id:"type.heading.page.weight",value:"600"},{id:"type.heading.section.line",value:"24px"},{id:"type.heading.section.size",value:"18px"},{id:"type.heading.section.weight",value:"600"},{id:"type.label.line",value:"16px"},{id:"type.label.size",value:"13px"},{id:"type.label.weight",value:"500"},{id:"weight.light",value:"100"},{id:"weight.medium",value:"500"},{id:"weight.regular",value:"400"},{id:"weight.semibold",value:"600"},{id:"z-index.base",value:"0"},{id:"z-index.modal",value:"300"},{id:"z-index.overlay",value:"100"},{id:"z-index.popover",value:"200"},{id:"z-index.raised",value:"1"},{id:"z-index.sticky",value:"10"},{id:"z-index.toast",value:"400"}],"high-contrast-dark":[{id:"color.accent.background",value:"#000000"},{id:"color.accent.text",value:"#8FC8FF"},{id:"color.action.danger.background",value:"#FF8A80"},{id:"color.action.danger.hover",value:"#FFA399"},{id:"color.action.danger.pressed",value:"#FFBDB5"},{id:"color.action.danger.text",value:"#000000"},{id:"color.action.primary.background",value:"#ffffff"},{id:"color.action.primary.hover",value:"#CCCCCC"},{id:"color.action.primary.pressed",value:"#B3B3B3"},{id:"color.action.primary.text",value:"#000000"},{id:"color.action.secondary.background",value:"#000000"},{id:"color.action.secondary.border",value:"#ffffff"},{id:"color.action.secondary.hover",value:"#1A1A1A"},{id:"color.action.secondary.pressed",value:"#333333"},{id:"color.action.secondary.text",value:"#ffffff"},{id:"color.border.strong",value:"#ffffff"},{id:"color.border.subtle",value:"#A6A6A6"},{id:"color.control.selected.background",value:"#1F1F1F"},{id:"color.control.selected.border",value:"#ffffff"},{id:"color.control.selected.foreground",value:"#ffffff"},{id:"color.field.background",value:"#000000"},{id:"color.field.background.readonly",value:"#1A1A1A"},{id:"color.field.border",value:"#A6A6A6"},{id:"color.field.border.focus",value:"#ffffff"},{id:"color.field.border.hover",value:"#ffffff"},{id:"color.field.border.invalid",value:"#FF8A80"},{id:"color.field.placeholder",value:"#CCCCCC"},{id:"color.field.text",value:"#ffffff"},{id:"color.focus.ring",value:"#ffffff"},{id:"color.state.danger.background",value:"#000000"},{id:"color.state.danger.border",value:"#FF8A80"},{id:"color.state.danger.foreground",value:"#FF8A80"},{id:"color.state.danger.text",value:"#FF8A80"},{id:"color.state.success.background",value:"#000000"},{id:"color.state.success.border",value:"#5FD38A"},{id:"color.state.success.foreground",value:"#5FD38A"},{id:"color.state.success.text",value:"#5FD38A"},{id:"color.state.warning.background",value:"#000000"},{id:"color.state.warning.border",value:"#FFC25C"},{id:"color.state.warning.text",value:"#FFC25C"},{id:"color.surface.card",value:"#000000"},{id:"color.surface.floating",value:"#000000"},{id:"color.surface.highlight",value:"#1F1F1F"},{id:"color.surface.page",value:"#000000"},{id:"color.surface.pressed",value:"#1A1A1A"},{id:"color.surface.selected",value:"#1F1F1F"},{id:"color.surface.subtle",value:"#0D0D0D"},{id:"color.text.muted",value:"#CCCCCC"},{id:"color.text.primary",value:"#ffffff"},{id:"color.text.secondary",value:"#E6E6E6"},{id:"duration.base",value:"180ms"},{id:"duration.fast",value:"120ms"},{id:"duration.slow",value:"280ms"},{id:"easing.emphasized",value:"cubic-bezier(0.16, 1, 0.3, 1)"},{id:"easing.standard",value:"cubic-bezier(0.2, 0, 0, 1)"},{id:"font.family.body",value:'"Inter", system-ui, sans-serif'},{id:"font.family.heading",value:'"Space Grotesk", "Segoe UI", system-ui, sans-serif'},{id:"font.family.mono",value:'"IBM Plex Mono", ui-monospace, Consolas, monospace'},{id:"radius.control",value:"8px"},{id:"radius.floating",value:"12px"},{id:"radius.inset",value:"4px"},{id:"radius.round",value:"9999px"},{id:"shadow.card",value:"0 0 0 1px #ffffff"},{id:"shadow.control",value:"0 0 0 1px #ffffff"},{id:"shadow.floating",value:"0 0 0 2px #ffffff"},{id:"shadow.well",value:"inset 0 0 0 0 #ffffff"},{id:"size.focus-ring.width",value:"2px"},{id:"size.target.comfortable",value:"44px"},{id:"size.target.compact",value:"24px"},{id:"size.target.natural",value:"32px"},{id:"space.inline.group",value:"8px"},{id:"space.inline.hairline",value:"2px"},{id:"space.inline.tight",value:"4px"},{id:"space.layout.page",value:"24px"},{id:"space.layout.panel",value:"12px"},{id:"space.stack.group",value:"8px"},{id:"space.stack.section",value:"12px"},{id:"space.stack.tight",value:"4px"},{id:"type.body.line",value:"20px"},{id:"type.body.size",value:"14px"},{id:"type.body.weight",value:"400"},{id:"type.caption.line",value:"16px"},{id:"type.caption.size",value:"12px"},{id:"type.caption.weight",value:"400"},{id:"type.heading.page.line",value:"32px"},{id:"type.heading.page.size",value:"24px"},{id:"type.heading.page.weight",value:"600"},{id:"type.heading.section.line",value:"24px"},{id:"type.heading.section.size",value:"18px"},{id:"type.heading.section.weight",value:"600"},{id:"type.label.line",value:"16px"},{id:"type.label.size",value:"13px"},{id:"type.label.weight",value:"500"},{id:"weight.light",value:"100"},{id:"weight.medium",value:"500"},{id:"weight.regular",value:"400"},{id:"weight.semibold",value:"600"},{id:"z-index.base",value:"0"},{id:"z-index.modal",value:"300"},{id:"z-index.overlay",value:"100"},{id:"z-index.popover",value:"200"},{id:"z-index.raised",value:"1"},{id:"z-index.sticky",value:"10"},{id:"z-index.toast",value:"400"}]}}});var um={};Ur(um,{violetThemeBuiltInSet:()=>rs,violetThemeCssText:()=>m0,violetThemeDeclarations:()=>v0,violetThemeDeclarationsByPreset:()=>dm});var m0,dm,v0,hm=_t(()=>{"use strict";cm();Ka();is();m0=ts(rs),dm=Object.fromEntries(Object.entries(rs.presets).map(([t,e])=>[t,e.map(i=>`  ${es(i.id)}: ${i.value};`).join(`
`)])),v0=dm[Lr]});var Lm={};Ur(Lm,{default:()=>us});function us(){let t=Element.prototype;if(t.__fastAfRegistryOptionMapped)return;let e=t.attachShadow;t.attachShadow=function(i){let o=i,{customElementRegistry:r}=o,s=D_(o,["customElementRegistry"]);if(r===null)return e.call(this,i);r!==void 0&&s.registry===void 0&&s.customElements===void 0&&(s.registry=r);let a=e.call(this,s);if(a.registry!==void 0&&a.customElementRegistry!==a.registry)try{Object.defineProperty(a,"customElementRegistry",{configurable:!0,value:a.registry})}catch{}return a},Object.defineProperty(t,"__fastAfRegistryOptionMapped",{value:!0})}var D_,xl=_t(()=>{D_=function(t,e){var i={};for(var o in t)Object.prototype.hasOwnProperty.call(t,o)&&e.indexOf(o)<0&&(i[o]=t[o]);if(t!=null&&typeof Object.getOwnPropertySymbols=="function")for(var r=0,o=Object.getOwnPropertySymbols(t);r<o.length;r++)e.indexOf(o[r])<0&&Object.prototype.propertyIsEnumerable.call(t,o[r])&&(i[o[r]]=t[o[r]]);return i}});var Bm=_t(()=>{(function(){"use strict";function t(w){var C=0;return function(){return C<w.length?{done:!1,value:w[C++]}:{done:!0}}}var e=typeof Object.defineProperties=="function"?Object.defineProperty:function(w,C,E){return w==Array.prototype||w==Object.prototype||(w[C]=E.value),w};function i(w){w=[typeof globalThis=="object"&&globalThis,w,typeof window=="object"&&window,typeof self=="object"&&self,typeof global=="object"&&global];for(var C=0;C<w.length;++C){var E=w[C];if(E&&E.Math==Math)return E}throw Error("Cannot find global object")}var o=i(this);function r(w,C){if(C)e:{var E=o;w=w.split(".");for(var I=0;I<w.length-1;I++){var S=w[I];if(!(S in E))break e;E=E[S]}w=w[w.length-1],I=E[w],C=C(I),C!=I&&C!=null&&e(E,w,{configurable:!0,writable:!0,value:C})}}r("Symbol",function(w){function C(S){if(this instanceof C)throw new TypeError("Symbol is not a constructor");return new E("jscomp_symbol_"+(S||"")+"_"+I++,S)}function E(S,q){this.l=S,e(this,"description",{configurable:!0,writable:!0,value:q})}if(w)return w;E.prototype.toString=function(){return this.l};var I=0;return C}),r("Symbol.iterator",function(w){if(w)return w;w=Symbol("Symbol.iterator");for(var C="Array Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array".split(" "),E=0;E<C.length;E++){var I=o[C[E]];typeof I=="function"&&typeof I.prototype[w]!="function"&&e(I.prototype,w,{configurable:!0,writable:!0,value:function(){return n(t(this))}})}return w});function n(w){return w={next:w},w[Symbol.iterator]=function(){return this},w}function s(w){var C=typeof Symbol<"u"&&Symbol.iterator&&w[Symbol.iterator];return C?C.call(w):{next:t(w)}}function a(w){if(!(w instanceof Array)){w=s(w);for(var C,E=[];!(C=w.next()).done;)E.push(C.value);w=E}return w}var l=typeof Object.create=="function"?Object.create:function(w){function C(){}return C.prototype=w,new C},d=(function(){function w(){function E(){}return new E,Reflect.construct(E,[],function(){}),new E instanceof E}if(typeof Reflect<"u"&&Reflect.construct){if(w())return Reflect.construct;var C=Reflect.construct;return function(E,I,S){return E=C(E,I),S&&Reflect.setPrototypeOf(E,S.prototype),E}}return function(E,I,S){return S===void 0&&(S=E),S=l(S.prototype||Object.prototype),Function.prototype.apply.call(E,S,I)||S}})(),h;if(typeof Object.setPrototypeOf=="function")h=Object.setPrototypeOf;else{var p;e:{var m={a:!0},_={};try{_.__proto__=m,p=_.a;break e}catch{}p=!1}h=p?function(w,C){if(w.__proto__=C,w.__proto__!==C)throw new TypeError(w+" is not extensible");return w}:null}var y=h,A=window,M;if(((M=A.CustomElementRegistryPolyfill)==null?void 0:M.formAssociated)===void 0){var k={};A.CustomElementRegistryPolyfill=(k.formAssociated=new Set,k)}var F=window.HTMLElement,z=window.customElements.define,R=window.customElements.get,P=window.customElements,L=new WeakMap,j=new WeakMap,W=new WeakMap,te=new WeakMap;function re(){var w;this.promise=new Promise(function(C){w=C}),this.resolve=w}function he(){this.h=new Map,this.m=new Map,this.j=new Map,this.i=new Map}he.prototype.define=function(w,C){if(w=w.toLowerCase(),this.h.get(w)!==void 0)throw new DOMException(`Failed to execute 'define' on 'CustomElementRegistry': the name "`+w+'" has already been used with this registry');if(this.m.get(C)!==void 0)throw new DOMException("Failed to execute 'define' on 'CustomElementRegistry': this constructor has already been used with this registry");var E=C.prototype.attributeChangedCallback,I=new Set(C.observedAttributes||[]);ut(C,I,E);var S=R.call(P,w),q,K,Ae=(K=(q=S)==null?void 0:q.s)!=null?K:C.formAssociated||A.CustomElementRegistryPolyfill.formAssociated.has(w);if(Ae&&A.CustomElementRegistryPolyfill.formAssociated.add(w),Ae!=C.formAssociated)try{C.formAssociated=Ae}catch{}if(E={tagName:w,g:C,connectedCallback:C.prototype.connectedCallback,disconnectedCallback:C.prototype.disconnectedCallback,adoptedCallback:C.prototype.adoptedCallback,attributeChangedCallback:E,formAssociated:Ae,formAssociatedCallback:C.prototype.formAssociatedCallback,formDisabledCallback:C.prototype.formDisabledCallback,formResetCallback:C.prototype.formResetCallback,formStateRestoreCallback:C.prototype.formStateRestoreCallback,observedAttributes:I},this.h.set(w,E),this.m.set(C,E),S||(S=dt(w),z.call(P,w,S)),this===window.customElements&&(W.set(C,E),E.o=S),S=this.i.get(w))for(this.i.delete(w),S=s(S),I=S.next();!I.done;I=S.next())I=I.value,j.delete(I),Uo(I,E,!0);return S=this.j.get(w),S!==void 0&&(S.resolve(C),this.j.delete(w)),C},he.prototype.upgrade=function(w){for(var C=[],E=0;E<arguments.length;++E)C[E]=arguments[E];ui.push(this),P.upgrade.apply(P,a(C)),ui.pop()},he.prototype.get=function(w){var C;return(C=this.h.get(w))==null?void 0:C.g},he.prototype.whenDefined=function(w){var C=this.h.get(w);return C!==void 0?Promise.resolve(C.g):(C=this.j.get(w),C===void 0&&(C=new re,this.j.set(w,C)),C.promise)};function $e(w,C,E,I){var S=w.i.get(E);S||w.i.set(E,S=new Set),I?S.add(C):S.delete(C)}var pe;window.HTMLElement=function(){var w=pe;if(w)return pe=void 0,w;var C=W.get(this.constructor);if(!C)throw new TypeError("Illegal constructor (custom element class must be registered with global customElements registry to be newable)");return w=Reflect.construct(F,[],C.o),Object.setPrototypeOf(w,this.constructor.prototype),L.set(w,C),w},window.HTMLElement.prototype=F.prototype;function dt(w){function C(){var E=Reflect.construct(F,[],this.constructor);Object.setPrototypeOf(E,HTMLElement.prototype);e:{var I=E.getRootNode();if(!(I===document||I instanceof ShadowRoot)){if(I=ui[ui.length-1],I instanceof CustomElementRegistry){var S=I;break e}I=I.getRootNode(),I===document||I instanceof ShadowRoot||(I=((S=te.get(I))==null?void 0:S.getRootNode())||document)}S=I.registry}return S=S||window.customElements,(I=S.h.get(w))?Uo(E,I):j.set(E,S),E}return o.Object.defineProperty(C,"formAssociated",{configurable:!0,enumerable:!0,get:function(){return A.CustomElementRegistryPolyfill.formAssociated.has(w)}}),C.prototype.connectedCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];$i(this),(S=L.get(this))?S.connectedCallback&&S.connectedCallback.apply(this,I):$e(j.get(this),this,w,!0)},C.prototype.disconnectedCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];(S=L.get(this))?S.disconnectedCallback&&S.disconnectedCallback.apply(this,I):$e(j.get(this),this,w,!1)},C.prototype.adoptedCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];var q,K;(q=L.get(this))==null||(K=q.adoptedCallback)==null||K.apply(this,I)},C.prototype.formAssociatedCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];if(S=L.get(this),S!=null&&S.formAssociated){var q;S==null||(q=S.formAssociatedCallback)==null||q.apply(this,I)}},C.prototype.formDisabledCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];if(S=L.get(this),S!=null&&S.formAssociated){var q;S==null||(q=S.formDisabledCallback)==null||q.apply(this,I)}},C.prototype.formResetCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];if(S=L.get(this),S!=null&&S.formAssociated){var q;S==null||(q=S.formResetCallback)==null||q.apply(this,I)}},C.prototype.formStateRestoreCallback=function(E){for(var I=[],S=0;S<arguments.length;++S)I[S]=arguments[S];if(S=L.get(this),S!=null&&S.formAssociated){var q;S==null||(q=S.formStateRestoreCallback)==null||q.apply(this,I)}},C}window.CustomElementRegistry=he;function ut(w,C,E){if(C.size!==0&&E!==void 0){var I=w.prototype.setAttribute;I&&(w.prototype.setAttribute=function(K,Ae){if($i(this),K=K.toLowerCase(),C.has(K)){var Xo=this.getAttribute(K);I.call(this,K,Ae),E.call(this,K,Xo,Ae)}else I.call(this,K,Ae)});var S=w.prototype.removeAttribute;S&&(w.prototype.removeAttribute=function(K){if($i(this),K=K.toLowerCase(),C.has(K)){var Ae=this.getAttribute(K);S.call(this,K),E.call(this,K,Ae,null)}else S.call(this,K)});var q=w.prototype.toggleAttribute;q&&(w.prototype.toggleAttribute=function(K,Ae){if($i(this),K=K.toLowerCase(),C.has(K)){var Xo=this.getAttribute(K);q.call(this,K,Ae),Ae=this.getAttribute(K),Xo!==Ae&&E.call(this,K,Xo,Ae)}else q.call(this,K,Ae)})}}var Pe;document.readyState==="loading"&&(Pe=new Set,document.addEventListener("readystatechange",function(){Pe.forEach(function(w){return to(w,L.get(w))})},{once:!0}));function $i(w){var C;(C=Pe)!=null&&C.has(w)&&to(w,L.get(w))}function to(w,C){var E;(E=Pe)==null||E.delete(w),C.attributeChangedCallback&&C.observedAttributes.forEach(function(I){w.hasAttribute(I)&&C.attributeChangedCallback.call(w,I,null,w.getAttribute(I))})}function Go(w){var C=Object.getPrototypeOf(w);if(C!==window.HTMLElement)return C===F?Object.setPrototypeOf(w,window.HTMLElement):Go(C)}function Uo(w,C,E){E=E===void 0?!1:E,Object.setPrototypeOf(w,C.g.prototype),L.set(w,C),pe=w;try{new C.g}catch{Go(C.g),new C.g}C.attributeChangedCallback&&(Pe===void 0||w.hasAttributes()?to(w,C):Pe.add(w)),E&&C.connectedCallback&&w.isConnected&&C.connectedCallback.call(w)}var wl=Element.prototype.attachShadow;Element.prototype.attachShadow=function(w,C){for(var E=[],I=1;I<arguments.length;++I)E[I-1]=arguments[I];var S=Object.assign({},w);return I=w.customElements,I=w.registry===void 0?I:w.registry,S=(delete S.customElements,delete S.registry,S),E=wl.call.apply(wl,[this,S].concat(a(E))),I!==void 0&&(E.customElements=E.registry=I),E};var ui=[document];function Kr(w,C,E){var I=(E?Object.getPrototypeOf(E):w.prototype)[C];w.prototype[C]=function(S){for(var q=[],K=0;K<arguments.length;++K)q[K]=arguments[K];return ui.push(this),q=I.apply(E||this,q),q!==void 0&&te.set(q,this),ui.pop(),q}}Kr(ShadowRoot,"createElement",document),Kr(ShadowRoot,"createElementNS",document),Kr(ShadowRoot,"importNode",document),Kr(Element,"insertAdjacentHTML");function _l(w){var C=Object.getOwnPropertyDescriptor(w.prototype,"innerHTML");Object.defineProperty(w.prototype,"innerHTML",Object.assign({},C,{set:function(E){ui.push(this),C.set.call(this,E),ui.pop()}}))}if(_l(Element),_l(ShadowRoot),Object.defineProperty(window,"customElements",{value:new CustomElementRegistry,configurable:!0,writable:!0}),window.ElementInternals&&window.ElementInternals.prototype.setFormValue){var Cl=new WeakMap,kl=HTMLElement.prototype.attachInternals,Wm=["setFormValue","setValidity","checkValidity","reportValidity"];HTMLElement.prototype.attachInternals=function(w){for(var C=[],E=0;E<arguments.length;++E)C[E]=arguments[E];return C=kl.call.apply(kl,[this].concat(a(C))),Cl.set(C,this),C},Wm.forEach(function(w){var C=window.ElementInternals.prototype,E=C[w];C[w]=function(I){for(var S=[],q=0;q<arguments.length;++q)S[q]=arguments[q];if(q=Cl.get(this),L.get(q).formAssociated===!0)return E?.call.apply(E,[this].concat(a(S)));throw new DOMException("Failed to execute "+E+" on 'ElementInternals': The target element is not a form-associated custom element.")}});var hs=function(w){var C=d(Array,[].concat(a(w)),this.constructor);return C.l=w,C},Ai=hs,io=Array;if(Ai.prototype=l(io.prototype),Ai.prototype.constructor=Ai,y)y(Ai,io);else for(var Yo in io)if(Yo!="prototype")if(Object.defineProperties){var Sl=Object.getOwnPropertyDescriptor(io,Yo);Sl&&Object.defineProperty(Ai,Yo,Sl)}else Ai[Yo]=io[Yo];Ai.u=io.prototype,o.Object.defineProperty(hs.prototype,"value",{configurable:!0,enumerable:!0,get:function(){var w;return((w=this.l.find(function(C){return C.checked===!0}))==null?void 0:w.value)||""}});var Gr=function(w){var C=this,E=new Map;w.forEach(function(I,S){var q=I.getAttribute("name"),K=E.get(q)||[];C[+S]=I,K.push(I),E.set(q,K)}),this.length=w.length,E.forEach(function(I,S){I&&S!=="length"&&S!=="item"&&S!=="namedItem"&&(C[S]=I.length===1?I[0]:new hs(I))})};Gr.prototype.item=function(w){var C;return(C=this[w])!=null?C:null},Gr.prototype[Symbol.iterator]=function(){throw Error("Method not implemented.")},Gr.prototype.namedItem=function(w){var C;return(C=this[w])!=null?C:null};var Km=Object.getOwnPropertyDescriptor(HTMLFormElement.prototype,"elements");Object.defineProperty(HTMLFormElement.prototype,"elements",{get:function(){var w=Km.get.call(this),C=[];w=s(w);for(var E=w.next();!E.done;E=w.next()){E=E.value;var I=L.get(E);I&&I.formAssociated!==!0||C.push(E)}return new Gr(C)}})}}).call(typeof globalThis=="object"?globalThis:window)});var F_={};var Nm=_t(()=>{Bm();xl();us()});var zl=new WeakMap,Qo=new WeakMap;function El(t,e){zl.set(t,e)}function ps(t){return zl.get(t)}function Tl(t,e,i=customElements){Qo.has(i)||Qo.set(i,new Map),Qo.get(i).set(t,e)}function Il(t,e=customElements){var i;return(i=Qo.get(e))===null||i===void 0?void 0:i.get(t)}function $l(t=customElements){return Qo.get(t)}function Al(t,e=customElements){let i=Il(t,e);if(!i)return;let o=ps(i);if(o)return Object.assign(Object.assign({},o),{name:t})}function Rl(t=customElements){let e=new Map,i=$l(t);if(i)for(let[o,r]of i){let n=ps(r);n&&e.set(o,Object.assign(Object.assign({},n),{name:o}))}return e}var oe;(function(t){t[t.needsArrayObservation=1101]="needsArrayObservation",t[t.onlySetDOMPolicyOnce=1201]="onlySetDOMPolicyOnce",t[t.bindingInnerHTMLRequiresTrustedTypes=1202]="bindingInnerHTMLRequiresTrustedTypes",t[t.twoWayBindingRequiresObservables=1203]="twoWayBindingRequiresObservables",t[t.hostBindingWithoutHost=1204]="hostBindingWithoutHost",t[t.unsupportedBindingBehavior=1205]="unsupportedBindingBehavior",t[t.directCallToHTMLTagNotAllowed=1206]="directCallToHTMLTagNotAllowed",t[t.onlySetTemplatePolicyOnce=1207]="onlySetTemplatePolicyOnce",t[t.cannotSetTemplatePolicyAfterCompilation=1208]="cannotSetTemplatePolicyAfterCompilation",t[t.blockedByDOMPolicy=1209]="blockedByDOMPolicy",t[t.invalidHydrationAttributeMarker=1210]="invalidHydrationAttributeMarker",t[t.duplicateRenderInstruction=1211]="duplicateRenderInstruction",t[t.missingElementDefinition=1401]="missingElementDefinition",t[t.noRegistrationForContext=1501]="noRegistrationForContext",t[t.noFactoryForResolver=1502]="noFactoryForResolver",t[t.invalidResolverStrategy=1503]="invalidResolverStrategy",t[t.cannotAutoregisterDependency=1504]="cannotAutoregisterDependency",t[t.cannotResolveKey=1505]="cannotResolveKey",t[t.cannotConstructNativeFunction=1506]="cannotConstructNativeFunction",t[t.cannotJITRegisterNonConstructor=1507]="cannotJITRegisterNonConstructor",t[t.cannotJITRegisterIntrinsic=1508]="cannotJITRegisterIntrinsic",t[t.cannotJITRegisterInterface=1509]="cannotJITRegisterInterface",t[t.invalidResolver=1510]="invalidResolver",t[t.invalidKey=1511]="invalidKey",t[t.noDefaultResolver=1512]="noDefaultResolver",t[t.cyclicDependency=1513]="cyclicDependency",t[t.connectUpdateRequiresController=1514]="connectUpdateRequiresController"})(oe||(oe={}));var ne=t=>typeof t=="function",ke=t=>typeof t=="string",Dl=()=>{};var Fl=Object.create(null),se={warn(t,e){},error(t,e){return new Error(`Error ${t}`)},addMessages(t){Object.assign(Fl,t)}};function Ml(){return Fl}var oo=Object.freeze([]);function ro(){let t=new Map;return Object.freeze({register(e){return t.has(e.type)?!1:(t.set(e.type,e),!0)},getByType(e){return t.get(e)},getForInstance(e){if(e!=null)return t.get(e.constructor)}})}function Yr(){let t=new WeakMap;return function(e){let i=t.get(e);if(i===void 0){let o=Reflect.getPrototypeOf(e);for(;i===void 0&&o!==null;)i=t.get(o),o=Reflect.getPrototypeOf(o);i=i===void 0?[]:i.slice(0),t.set(e,i)}return i}}function Je(t){t.prototype.toJSON=Dl}var hi=class{constructor(e,i){this.sub1=void 0,this.sub2=void 0,this.spillover=void 0,this.subject=e,this.sub1=i}has(e){return this.spillover===void 0?this.sub1===e||this.sub2===e:this.spillover.has(e)}subscribe(e){let i=this.spillover;if(i===void 0){if(this.has(e))return;if(this.sub1===void 0){this.sub1=e;return}if(this.sub2===void 0){this.sub2=e;return}this.spillover=new Set([this.sub1,this.sub2,e]),this.sub1=void 0,this.sub2=void 0}else i.add(e)}unsubscribe(e){let i=this.spillover;i===void 0?this.sub1===e?this.sub1=void 0:this.sub2===e&&(this.sub2=void 0):i.delete(e)}notify(e){let i=this.spillover,o=this.subject;if(i===void 0){let r=this.sub1,n=this.sub2;r!==void 0&&r.handleChange(o,e),n!==void 0&&this.has(n)&&n.handleChange(o,e)}else{let r=Array.from(i);for(let n=0,s=r.length;n<s;++n){let a=r[n];i.has(a)&&a.handleChange(o,e)}}}},no=class{constructor(e){this.subscribers={},this.subjectSubscribers=null,this.subject=e}notify(e){var i,o;(i=this.subscribers[e])===null||i===void 0||i.notify(e),(o=this.subjectSubscribers)===null||o===void 0||o.notify(e)}subscribe(e,i){var o,r;let n;i?n=(o=this.subscribers[i])!==null&&o!==void 0?o:this.subscribers[i]=new hi(this.subject):n=(r=this.subjectSubscribers)!==null&&r!==void 0?r:this.subjectSubscribers=new hi(this.subject),n.subscribe(e)}unsubscribe(e,i){var o,r;i?(o=this.subscribers[i])===null||o===void 0||o.unsubscribe(e):(r=this.subjectSubscribers)===null||r===void 0||r.unsubscribe(e)}};var Ct=[],fs=[],Um=globalThis.requestAnimationFrame,vs=!0;function Ym(){if(fs.length)throw fs.shift()}function Xm(t){try{t.call()}catch(e){if(vs)fs.push(e),setTimeout(Ym,0);else throw Ct.length=0,e}}function ms(){let e=0;for(;e<Ct.length;)if(Xm(Ct[e]),e++,e>1024){for(let i=0,o=Ct.length-e;i<o;i++)Ct[i]=Ct[i+e];Ct.length-=e,e=0}Ct.length=0}function Vl(t){Ct.push(t),Ct.length<2&&(vs?Um(ms):ms())}var V=Object.freeze({enqueue:Vl,next:()=>new Promise(Vl),process:ms,setMode:t=>vs=t});var Ri=Object.freeze({unknown:void 0,coupled:1}),T=(()=>{let t=V.enqueue,e=/(:|&&|\|\||if|\?\.)/,i=new WeakMap,o,r=d=>{throw se.error(oe.needsArrayObservation)};function n(d){var h;let p=(h=d.$fastController)!==null&&h!==void 0?h:i.get(d);return p===void 0&&(Array.isArray(d)?p=r(d):i.set(d,p=new no(d))),p}let s=Yr();class a{constructor(h){this.name=h,this.field=`_${h}`,this.callback=`${h}Changed`}getValue(h){return o!==void 0&&o.watch(h,this.name),h[this.field]}setValue(h,p){let m=this.field,_=h[m];if(_!==p){h[m]=p;let y=h[this.callback];ne(y)&&y.call(h,_,p),n(h).notify(this.name)}}}class l extends hi{constructor(h,p,m=!1){super(h,p),this.expression=h,this.isVolatileBinding=m,this.needsRefresh=!0,this.needsQueue=!0,this.isAsync=!0,this.first=this,this.last=null,this.propertySource=void 0,this.propertyName=void 0,this.notifier=void 0,this.next=void 0}setMode(h){this.isAsync=this.needsQueue=h}bind(h){let p=this.observe(h.source,h.context);return!h.isBound&&this.requiresUnbind(h)&&h.onUnbind(this),p}requiresUnbind(h){return h.sourceLifetime!==Ri.coupled||this.first!==this.last||this.first.propertySource!==h.source}unbind(h){this.dispose()}observe(h,p){this.needsRefresh&&this.last!==null&&this.dispose();let m=o;o=this.needsRefresh?this:void 0,this.needsRefresh=this.isVolatileBinding;let _;try{_=this.expression(h,p)}finally{o=m}return _}disconnect(){this.dispose()}dispose(){if(this.last!==null){let h=this.first;for(;h!==void 0;)h.notifier.unsubscribe(this,h.propertyName),h=h.next;this.last=null,this.needsRefresh=!0,this.needsQueue=this.isAsync}}watch(h,p){let m=this.last,_=n(h),y=m===null?this.first:{};if(y.propertySource=h,y.propertyName=p,y.notifier=_,_.subscribe(this,p),m!==null){if(!this.needsRefresh){let A;o=void 0,A=m.propertySource[m.propertyName],o=this,h===A&&(this.needsRefresh=!0)}m.next=y}this.last=y}handleChange(){this.needsQueue?(this.needsQueue=!1,t(this)):this.isAsync||this.call()}call(){this.last!==null&&(this.needsQueue=this.isAsync,this.notify(this))}*records(){let h=this.first;for(;h!==void 0;)yield h,h=h.next}}return Je(l),Object.freeze({setArrayObserverFactory(d){r=d},getNotifier:n,track(d,h){o&&o.watch(d,h)},trackVolatile(){o&&(o.needsRefresh=!0)},notify(d,h){n(d).notify(h)},defineProperty(d,h){ke(h)&&(h=new a(h)),s(d).push(h),Reflect.defineProperty(d,h.name,{enumerable:!0,get(){return h.getValue(this)},set(p){h.setValue(this,p)}})},getAccessors:s,binding(d,h,p=this.isVolatileBinding(d)){return new l(d,h,p)},isVolatileBinding(d){return e.test(d.toString())}})})();function f(t,e){T.defineProperty(t,e)}var Ol=(()=>{let t=null;return{get(){return t},set(e){t=e}}})(),Ut=Object.freeze({default:{index:0,length:0,get event(){return Ut.getEvent()},eventDetail(){return this.event.detail},eventTarget(){return this.event.target}},getEvent(){return Ol.get()},setEvent(t){Ol.set(t)}});var gs;function Pl(t){return t.reduce((e,i)=>(i instanceof Le?e.push(...Pl(i.styles)):e.push(i),e),[])}var Le=class t{get strategy(){return this._strategy===null&&(gs||t.setDefaultStrategy(t.supportsAdoptedStyleSheets?Qm():Jm()),this.withStrategy(gs)),this._strategy}constructor(e){this.styles=e,this.targets=new WeakSet,this._strategy=null}addStylesTo(e){this.strategy.addStylesTo(e),this.targets.add(e)}removeStylesFrom(e){this.strategy.removeStylesFrom(e),this.targets.delete(e)}isAttachedTo(e){return this.targets.has(e)}withStrategy(e){return this._strategy=new e(Pl(this.styles)),this}static setDefaultStrategy(e){gs=e}static normalize(e){return e===void 0?void 0:Array.isArray(e)?new t(e):e instanceof t?e:new t([e])}};Le.supportsAdoptedStyleSheets=Array.isArray(document.adoptedStyleSheets)&&"replace"in CSSStyleSheet.prototype;function Qm(){let t=new Map;return class{constructor(i){this.sheets=i.map(o=>{if(o instanceof CSSStyleSheet)return o;let r=t.get(o);return r===void 0&&(r=new CSSStyleSheet,r.replaceSync(o),t.set(o,r)),r})}addStylesTo(i){let o=i;o.adoptedStyleSheets=[...o.adoptedStyleSheets,...this.sheets]}removeStylesFrom(i){let o=i;o.adoptedStyleSheets=o.adoptedStyleSheets.filter(r=>this.sheets.indexOf(r)===-1)}}}var Zm=0;function Jm(){return class{constructor(e){this.styles=e,this.styleClass=`fast-${++Zm}`}addStylesTo(e){let i=e===document?document.body:e;for(let o=0;o<this.styles.length;o++){let r=document.createElement("style");r.innerHTML=this.styles[o],r.className=this.styleClass,i.append(r)}}removeStylesFrom(e){let i=e===document?document.body:e,o=i.querySelectorAll(`.${this.styleClass}`);for(let r=0,n=o.length;r<n;++r)i.removeChild(o[r])}}}var Q=Object.freeze({none:0,attribute:1,booleanAttribute:2,property:3,content:4,tokenList:5,event:6});var ev=/^[\u0000-\u0020\u007F]+|[\u0000-\u0020\u007F]+$/g,tv=/[\u0000-\u0020\u007F]+/g,iv=/^(?:javascript|vbscript|data):/;function bs(t){return t.replace(ev,"")}function ov(t){try{return decodeURIComponent(t)}catch{return t}}function rv(t){let e=bs(t);for(let i=0;i<3;++i){let o=ov(e);if(o===e)break;e=bs(o)}return e=e.replace(tv,"").toLowerCase(),iv.test(e)}function nv(t){let e=bs(t);return rv(e)?"":e}function Yt(t,e,i,o){return(r,n,s,...a)=>{s!=null&&(s=nv(`${s}`)),o(r,n,s,...a)}}function D(t,e,i,o){throw se.error(oe.blockedByDOMPolicy,{aspectName:i,tagName:t??"text"})}var sv={"a.href":Yt,"area.href":Yt,"embed.src":D,"form.action":Yt,"frame.src":Yt,"iframe.src":Yt,"iframe.srcdoc":D,"link.href":D,"object.data":D,"script.src":D,"script.text":D},av={"button.formaction":Yt,"input.formaction":Yt,"object.codebase":D},lv={"button.formAction":Yt,"input.formAction":Yt,"object.codeBase":D,"script.innerText":D,"script.textContent":D,"style.innerText":D,"style.textContent":D};function cv(t,e,i){var o;let r=e===Q.attribute?av:e===Q.property?lv:void 0;if(r){let n=`${t}.${i}`;return(o=r[n])!==null&&o!==void 0?o:sv[n]}}var dv={onabort:D,onauxclick:D,onbeforeinput:D,onbeforematch:D,onblur:D,oncancel:D,oncanplay:D,oncanplaythrough:D,onchange:D,onclick:D,onclose:D,oncontextlost:D,oncontextmenu:D,oncontextrestored:D,oncopy:D,oncuechange:D,oncut:D,ondblclick:D,ondrag:D,ondragend:D,ondragenter:D,ondragleave:D,ondragover:D,ondragstart:D,ondrop:D,ondurationchange:D,onemptied:D,onended:D,onerror:D,onfocus:D,onformdata:D,oninput:D,oninvalid:D,onkeydown:D,onkeypress:D,onkeyup:D,onload:D,onloadeddata:D,onloadedmetadata:D,onloadstart:D,onmousedown:D,onmouseenter:D,onmouseleave:D,onmousemove:D,onmouseout:D,onmouseover:D,onmouseup:D,onpaste:D,onpause:D,onplay:D,onplaying:D,onprogress:D,onratechange:D,onreset:D,onresize:D,onscroll:D,onsecuritypolicyviolation:D,onseeked:D,onseeking:D,onselect:D,onslotchange:D,onstalled:D,onsubmit:D,onsuspend:D,ontimeupdate:D,ontoggle:D,onvolumechange:D,onwaiting:D,onwebkitanimationend:D,onwebkitanimationiteration:D,onwebkitanimationstart:D,onwebkittransitionend:D,onwheel:D};function uv(t,e){if(t===Q.property&&e==="innerHTML")return D;if(t===Q.attribute||t===Q.property||t===Q.event)return dv[e]}function Ll(t,e,i,o){var r;let n=(r=cv((t??"").toLowerCase(),e,i))!==null&&r!==void 0?r:uv(e,i);return n?n(t,e,i,o):o}var Bl=t=>t,hv=globalThis.trustedTypes?globalThis.trustedTypes.createPolicy("fast-html",{createHTML:Bl}):{createHTML:Bl},Nl=Object.freeze({createHTML(t){return hv.createHTML(t)},protect:Ll}),ys=Nl,Xt=Object.freeze({get policy(){return ys},setPolicy(t){if(ys!==Nl)throw se.error(oe.onlySetDOMPolicyOnce);ys=t},setAttribute(t,e,i){i==null?t.removeAttribute(e):t.setAttribute(e,i)},setBooleanAttribute(t,e,i){i?t.setAttribute(e,""):t.removeAttribute(e)}});var xs="boolean",Hl="reflect",ws=Object.freeze({locate:Yr()}),ql={toView(t){return t?"":null},fromView(t){return!!t}};function jl(t){if(t==null)return null;let e=t*1;return isNaN(e)?null:e}var Xr={toView(t){let e=jl(t);return e&&e.toString()},fromView:jl},Zo=class t{constructor(e,i,o=i.toLowerCase(),r=Hl,n){this.guards=new Set,this.Owner=e,this.name=i,this.attribute=o,this.mode=r,this.converter=n,this.fieldName=`_${i}`,this.callbackName=`${i}Changed`,this.hasCallback=this.callbackName in e.prototype,r===xs&&n===void 0&&(this.converter=ql)}setValue(e,i){let o=e[this.fieldName],r=this.converter;r!==void 0&&(i=r.fromView(i)),o!==i&&(e[this.fieldName]=i,this.tryReflectToAttribute(e),this.hasCallback&&e[this.callbackName](o,i),e.$fastController.notify(this.name))}getValue(e){return T.track(e,this.name),e[this.fieldName]}onAttributeChangedCallback(e,i){this.guards.has(e)||(this.guards.add(e),this.mode===xs?this.setValue(e,i!==null):this.setValue(e,i),this.guards.delete(e))}tryReflectToAttribute(e){let i=this.mode,o=this.guards;o.has(e)||i==="fromView"||V.enqueue(()=>{o.add(e);let r=e[this.fieldName];switch(i){case Hl:{let n=this.converter;Xt.setAttribute(e,this.attribute,n!==void 0?n.toView(r):r);break}case xs:Xt.setBooleanAttribute(e,this.attribute,r);break}o.delete(e)})}static collect(e,...i){let o=[];i.push(ws.locate(e));for(let r=0,n=i.length;r<n;++r){let s=i[r];if(s!==void 0)for(let a=0,l=s.length;a<l;++a){let d=s[a];ke(d)?o.push(new t(e,d)):o.push(new t(e,d.property,d.attribute,d.mode,d.converter))}}return o}};function c(t,e){let i;function o(r,n){arguments.length>1&&(i.property=n),ws.locate(r.constructor).push(i)}if(arguments.length>1){i={},o(t,e);return}return i=t===void 0?{}:t,o}var _s={define(t,e,i,o,r){o.define(t,e,i)}};var pv={},Wl=new WeakMap,Cs=ro(),Qr=new WeakMap,Kl=new WeakMap,so=Object.freeze({register(t){if(!Cs.register(t))return!1;let e=Ul(t.registry);return Object.prototype.hasOwnProperty.call(e,t.name)||T.defineProperty(e,t.name),e[t.name]=t.type,!0},getByType:Cs.getByType,getForInstance:Cs.getForInstance,whenRegistered:fv});function Ul(t=customElements){if(t===customElements)return pv;let e=Wl.get(t);return e||(e={},Wl.set(t,e)),e}function Gl(t){return t===void 0?void 0:so.getByType(t)}function fv(t,e=customElements){let i=Ul(e);Object.prototype.hasOwnProperty.call(i,t)||T.defineProperty(i,t);let o=Gl(i[t]);return o!==void 0?Promise.resolve(o):new Promise(r=>{let n=T.getNotifier(i),s={handleChange:()=>{let a=Gl(i[t]);a!==void 0&&(n.unsubscribe(s,t),r(a))}};n.subscribe(s,t)})}function Yl(t,e){if(Kl.has(e))return!1;let i=Qr.get(t),o=i===void 0;i===void 0&&(i=new Set,Qr.set(t,i));let r=new WeakRef(e);return i.add(r),Kl.set(e,r),o}function Xl(t,e){let i=Qr.get(t);if(i!==void 0){Qr.delete(t);for(let o of i){let r=o.deref();r!==void 0&&e(r)}}}var mv={mode:"open"},Ql={},Zl=new Set;function vv(t){if(t===null)return;let e=Object.assign(Object.assign({},mv),t);return e.customElementRegistry===void 0&&e.registry!==void 0&&(e.customElementRegistry=e.registry),e.registry===void 0&&e.customElementRegistry!==void 0&&(e.registry=e.customElementRegistry),e}var Jr=new WeakMap,Zr=new WeakMap,Di=new WeakMap,Jl=new WeakMap,Jo=new Set,gv=new WeakMap;function bv(t){return ne(t)}function yv(t){return typeof t?.then=="function"}function ec(t,e){if(Zr.delete(t),t.template===void 0&&e!==void 0&&(t.template=e),t.template!==void 0)return Di.delete(t),Jr.delete(t),t.template}function ks(t,e=t.registry,i){if(Jo.size===0&&!i?.length)return;let o=t,r=Jl.get(o);if(!r?.has(e)){r===void 0&&(r=new WeakSet,Jl.set(o,r)),r.add(e);for(let n of Jo)n(t,e);for(let n of i??[])Jo.has(n)||n(t,e)}}function tc(t){return Jo.add(t),()=>{Jo.delete(t)}}function en(t){var e;return(e=gv.get(t))!==null&&e!==void 0?e:null}function Ss(t){if(t.template!==void 0)return Di.delete(t),t.template;let e=Zr.get(t);if(e)return e;let i=Jr.get(t);if(!i)return;Di.delete(t);let o;try{o=i(t)}catch(r){throw Di.set(t,r),r}if(yv(o)){let r=Promise.resolve(o).then(n=>ec(t,n)).catch(n=>{throw Zr.delete(t),Di.set(t,n),n});return Zr.set(t,r),r}return ec(t,o)}function xv(t,e){let i=t;if(e===void 0){Di.delete(i);return}Di.set(i,e)}var Se=class t{get isDefined(){return this.platformDefined}constructor(e,i=e.definition){var o;this.platformDefined=!1,ke(i)&&(i={name:i}),this.type=e,this.name=i.name,this.registry=(o=i.registry)!==null&&o!==void 0?o:customElements,bv(i.template)?Jr.set(this,i.template):this.template=i.template;let r=e.prototype,n=Zo.collect(e,i.attributes),s=new Array(n.length),a={},l={};for(let d=0,h=n.length;d<h;++d){let p=n[d];s[d]=p.attribute,a[p.name]=p,l[p.attribute]=p,T.defineProperty(r,p)}Reflect.defineProperty(e,"observedAttributes",{value:s,enumerable:!0}),this.attributes=n,this.propertyLookup=a,this.attributeLookup=l,this.shadowOptions=vv(i.shadowOptions),this.elementOptions=i.elementOptions===void 0?Ql:Object.assign(Object.assign({},Ql),i.elementOptions),this.styles=Le.normalize(i.styles),this.schema=i.schema,so.register(this)}define(e=this.registry,i){let o=this.type;if(!e.get(this.name)){if(ks(this,e,i),this.template===void 0&&Jr.has(this))return Promise.resolve().then(()=>Ss(this)).then(n=>{if(n!==void 0&&!e.get(this.name)){let s=this.platformDefined;this.platformDefined=!0,_s.define(this.name,o,this.elementOptions,e,s)}}).catch(n=>{xv(this,n),T.notify(this,"template")}),this;let r=this.platformDefined;this.platformDefined=!0,_s.define(this.name,o,this.elementOptions,e,r)}return this}static compose(e,i){let o=Zl.has(e)||so.getByType(e)?new t(class extends e{},i):new t(e,i);return Promise.resolve(o)}static registerBaseType(e){Zl.add(e)}};Se.getByType=so.getByType;Se.getForInstance=so.getForInstance;T.defineProperty(Se.prototype,"template");function wv(t){return t==="boolean"?"boolean":"string"}function _v(t){let e=[],i=t.attributes;for(let o of i){let r={name:o.name,type:wv(o.mode),attribute:o.attribute};e.push(r)}return e}function Cv(t){var e,i;if(typeof document>"u"||!t)return[];let o=[];try{let r=document.createElement("div"),n=t.create(r);n.appendTo(r);for(let s of Array.from(r.querySelectorAll("slot"))){let a=(e=s.getAttribute("name"))!==null&&e!==void 0?e:"",l=(i=s.getAttribute("data-description"))!==null&&i!==void 0?i:void 0;o.push({name:a,description:l})}n.dispose()}catch{return[]}return o}var ic=/(--[\w-]+):\s*([^;]+)/g;function kv(t){if(!t)return[];let e=[],i=new Set;for(let o of t.styles){let r;if(typeof o=="string")r=o;else if(typeof CSSStyleSheet<"u"&&o instanceof CSSStyleSheet)try{let n=o.cssRules,s=[];for(let a=0;a<n.length;a++)s.push(n[a].cssText);r=s.join(`
`)}catch{continue}if(r){let n;for(ic.lastIndex=0;(n=ic.exec(r))!==null;){let s=n[1],a=n[2].trim();i.has(s)||(i.add(s),e.push({name:s,default:a}))}}}return e}function oc(t){let e=_v(t),i=Cv(t.template),o=kv(t.styles);return{name:t.name,version:void 0,description:void 0,properties:e,events:[],slots:i,cssProperties:o}}var zs=new WeakMap;function rc(t,e){El(t.type,oc(t)),Tl(t.name,t.type,e)}var Sv=(t,e)=>{if(rc(t,e),t.template!==void 0||zs.has(t))return;let i=T.getNotifier(t),o={handleChange(){t.template!==void 0&&(rc(t,e),i.unsubscribe(o,"template"),zs.delete(t))}};zs.set(t,o),i.subscribe(o,"template")},ao;function Es(){return ao===void 0&&(ao=tc(Sv)),nc}function nc(){ao?.(),ao=void 0}Es();var Vs={};Ur(Vs,{registerSystemArrowUpIcon:()=>$s,registerSystemAttachIcon:()=>er,registerSystemCalendarIcon:()=>tr,registerSystemCheckmarkIcon:()=>Ke,registerSystemChevronRightIcon:()=>ht,registerSystemClockIcon:()=>As,registerSystemCloseIcon:()=>pt,registerSystemDismissIcon:()=>ze,registerSystemDocumentIcon:()=>Qt,registerSystemFolderIcon:()=>Rs,registerSystemSearchIcon:()=>Tv,registerSystemSettingsIcon:()=>Ds,registerSystemSortAscendingIcon:()=>Fs,registerSystemSortDescendingIcon:()=>Ms,registerSystemStopIcon:()=>ir,registerSystemWarningIcon:()=>Zt,systemArrowUpIcon:()=>lc,systemAttachIcon:()=>cc,systemCalendarIcon:()=>dc,systemCheckmarkIcon:()=>uc,systemChevronRightIcon:()=>hc,systemClockIcon:()=>pc,systemCloseIcon:()=>fc,systemDismissIcon:()=>mc,systemDocumentIcon:()=>vc,systemFolderIcon:()=>gc,systemSearchIcon:()=>bc,systemSettingsIcon:()=>yc,systemSortAscendingIcon:()=>xc,systemSortDescendingIcon:()=>wc,systemStopIcon:()=>_c,systemWarningIcon:()=>Cc,violetIconSources:()=>zv});var zv=[{id:"system",title:"Violet System Icons",license:"MIT",attribution:"Lushly Dev",homepage:"",notes:"Original icons drawn from scratch for Violet: a 1.75 line on a 24-unit grid with round caps and joins. They replace the first seed set, four of whose icons carried Feather geometry (lushly-dev/afd#2542, #2567)."}];var Ts=new Map,Is={names:0};function Ev(){Is.names+=1,T.notify(Is,"names")}function G(t){let e=Ts.get(t.name);return Ts.set(t.name,t),e?.svg!==t.svg&&Ev(),t}function sc(t){return t.forEach(G),t}function ac(t){return T.track(Is,"names"),Ts.get(t)??null}var lc={name:"system/arrow-up",sourceId:"system",originalFile:"arrow-up.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19.5 L12 4.5"/><path d="M5.5 11 L12 4.5 L18.5 11"/></svg>'};function $s(){return G(lc)}var cc={name:"system/attach",sourceId:"system",originalFile:"attach.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.71 6.72 L5.37 11.89 A4.25 4.25 0 0 0 11.88 17.35 L19.35 8.45 A2.13 2.13 0 0 0 16.1 5.72 L8.79 14.43"/></svg>'};function er(){return G(cc)}var dc={name:"system/calendar",sourceId:"system",originalFile:"calendar.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 7.35 A2.25 2.25 0 0 1 6.15 5.1 L17.85 5.1 A2.25 2.25 0 0 1 20.1 7.35 L20.1 18.35 A2.25 2.25 0 0 1 17.85 20.6 L6.15 20.6 A2.25 2.25 0 0 1 3.9 18.35 Z"/><path d="M3.9 10 L20.1 10"/><path d="M8.5 3 L8.5 7"/><path d="M15.5 3 L15.5 7"/><circle cx="15.25" cy="15.25" r="1.4" fill="currentColor" stroke="none"/></svg>'};function tr(){return G(dc)}var uc={name:"system/checkmark",sourceId:"system",originalFile:"checkmark.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5 L9.5 17.5 L19.5 6.5"/></svg>'};function Ke(){return G(uc)}var hc={name:"system/chevron-right",sourceId:"system",originalFile:"chevron-right.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9.25 5.25 L15.75 12 L9.25 18.75"/></svg>'};function ht(){return G(hc)}var pc={name:"system/clock",sourceId:"system",originalFile:"clock.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.1"/><path d="M12 6.75 V12 L15.75 14.25"/></svg>'};function As(){return G(pc)}var fc={name:"system/close",sourceId:"system",originalFile:"close.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 5.5 L18.5 18.5"/><path d="M18.5 5.5 L5.5 18.5"/></svg>'};function pt(){return G(fc)}var mc={name:"system/dismiss",sourceId:"system",originalFile:"dismiss.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6.75 6.75 L17.25 17.25"/><path d="M17.25 6.75 L6.75 17.25"/></svg>'};function ze(){return G(mc)}var vc={name:"system/document",sourceId:"system",originalFile:"document.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 4.9 A2 2 0 0 1 6.9 2.9 L12.92 2.9 A2 2 0 0 1 14.34 3.49 L18.51 7.66 A2 2 0 0 1 19.1 9.08 L19.1 19.1 A2 2 0 0 1 17.1 21.1 L6.9 21.1 A2 2 0 0 1 4.9 19.1 Z"/><path d="M8.5 12.5 L15.5 12.5"/><path d="M8.5 16.5 L12.5 16.5"/></svg>'};function Qt(){return G(vc)}var gc={name:"system/folder",sourceId:"system",originalFile:"folder.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.9 6.4 A2 2 0 0 1 4.9 4.4 L8.5 4.4 A2 2 0 0 1 10 5.08 L11 6.22 A2 2 0 0 0 12.5 6.9 L19.1 6.9 A2 2 0 0 1 21.1 8.9 L21.1 17.6 A2 2 0 0 1 19.1 19.6 L4.9 19.6 A2 2 0 0 1 2.9 17.6 Z"/></svg>'};function Rs(){return G(gc)}var bc={name:"system/search",sourceId:"system",originalFile:"search.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.75"/><path d="M15.4 15.4 L20.5 20.5"/></svg>'};function Tv(){return G(bc)}var yc={name:"system/settings",sourceId:"system",originalFile:"settings.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 5.57 L10.5 3.1 L13.5 3.1 L13.5 5.57 A6.6 6.6 0 0 1 16.82 7.49 L18.96 6.25 L20.46 8.85 L18.32 10.09 A6.6 6.6 0 0 1 18.32 13.91 L20.46 15.15 L18.96 17.75 L16.82 16.51 A6.6 6.6 0 0 1 13.5 18.43 L13.5 20.9 L10.5 20.9 L10.5 18.43 A6.6 6.6 0 0 1 7.18 16.51 L5.04 17.75 L3.54 15.15 L5.68 13.91 A6.6 6.6 0 0 1 5.68 10.09 L3.54 8.85 L5.04 6.25 L7.18 7.49 A6.6 6.6 0 0 1 10.5 5.57 Z"/><circle cx="12" cy="12" r="2.6"/></svg>'};function Ds(){return G(yc)}var xc={name:"system/sort-ascending",sourceId:"system",originalFile:"sort-ascending.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18 L12 6"/><path d="M8 10 L12 6 L16 10"/></svg>'};function Fs(){return G(xc)}var wc={name:"system/sort-descending",sourceId:"system",originalFile:"sort-descending.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6 L12 18"/><path d="M8 14 L12 18 L16 14"/></svg>'};function Ms(){return G(wc)}var _c={name:"system/stop",sourceId:"system",originalFile:"stop.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8.5 A2.5 2.5 0 0 1 8.5 6 L15.5 6 A2.5 2.5 0 0 1 18 8.5 L18 15.5 A2.5 2.5 0 0 1 15.5 18 L8.5 18 A2.5 2.5 0 0 1 6 15.5 Z" fill="currentColor" stroke="none"/></svg>'};function ir(){return G(_c)}var Cc={name:"system/warning",sourceId:"system",originalFile:"warning.svg",svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M10.25 6.73 A2 2 0 0 1 13.75 6.73 L19.44 16.93 A2 2 0 0 1 17.69 19.9 L6.31 19.9 A2 2 0 0 1 4.56 16.93 Z"/><path d="M12 9.5 L12 13.5"/><circle cx="12" cy="16.6" r="1.1" fill="currentColor" stroke="none"/></svg>'};function Zt(){return G(Cc)}sc(Object.values(Vs).filter(t=>typeof t?.svg=="string"));var et=class{constructor(e,i,o=!1){this.evaluate=e,this.policy=i,this.isVolatile=o}};var tn=class extends et{createObserver(){return this}bind(e){return this.evaluate(e.source,e.context)}};Je(tn);function ft(t,e){return new tn(t,e)}var Os=class extends et{createObserver(e){return T.binding(this.evaluate,e,this.isVolatile)}};function pi(t,e,i=T.isVolatileBinding(t)){return new Os(t,e,i)}function or(t){return ne(t)?pi(t):t instanceof et?t:ft(()=>t)}var Iv={bubbles:!0,composed:!0,cancelable:!0},Ps="isConnected",zc=new WeakMap,Ls=Symbol("fast-late-attribute-observer");function on(t){var e,i;return(i=(e=t.shadowRoot)!==null&&e!==void 0?e:zc.get(t))!==null&&i!==void 0?i:null}var kc,U;(function(t){t[t.connecting=0]="connecting",t[t.connected=1]="connected",t[t.disconnecting=2]="disconnecting",t[t.disconnected=3]="disconnected"})(U||(U={}));var fi=class t{get isConnected(){return T.track(this,Ps),this.stage===U.connected}get context(){var e,i;return(i=(e=this.view)===null||e===void 0?void 0:e.context)!==null&&i!==void 0?i:Ut.default}get isBound(){var e,i;return(i=(e=this.view)===null||e===void 0?void 0:e.isBound)!==null&&i!==void 0?i:!1}get sourceLifetime(){var e;return(e=this.view)===null||e===void 0?void 0:e.sourceLifetime}get template(){var e;if(this._template===null){let i=this.definition;this.source.resolveTemplate?this._template=this.source.resolveTemplate():i.template&&(this._template=(e=i.template)!==null&&e!==void 0?e:null)}return this._template}set template(e){this._template!==e&&(this._template=e,this.needsInitialization||this.renderTemplate(e))}get shadowOptions(){return this._shadowRootOptions}set shadowOptions(e){if(this._shadowRootOptions===void 0&&e!==void 0){this._shadowRootOptions=e;let i=this.source.shadowRoot;i?(this.hasExistingShadowRoot=!0,$v(i,e)):(i=this.source.attachShadow(e),e.mode==="closed"&&zc.set(this.source,i))}}get mainStyles(){var e;if(this._mainStyles===null){let i=this.definition;this.source.resolveStyles?this._mainStyles=this.source.resolveStyles():i.styles&&(this._mainStyles=(e=i.styles)!==null&&e!==void 0?e:null)}return this._mainStyles}set mainStyles(e){this._mainStyles!==e&&(this._mainStyles!==null&&this.removeStyles(this._mainStyles),this._mainStyles=e,this.needsInitialization||this.addStyles(e))}constructor(e,i){var o;this.boundObservables=null,this.needsInitialization=!0,this.hasExistingShadowRoot=!1,this.isPrerendered=new Promise(a=>{this._resolvePrerendered=a}),this.isHydrated=new Promise(a=>{this._resolveHydrated=a}),this._template=null,this.stage=U.disconnected,this.guardBehaviorConnection=!1,this.behaviors=null,this.behaviorsConnected=!1,this.connectedBehaviors=null,this._mainStyles=null,this.$fastController=this,this.view=null;let r=e.$fastController;this._notifier=(o=r?._notifier)!==null&&o!==void 0?o:new no(e),this.source=e,this.definition=i,this.shadowOptions=i.shadowOptions;let n=Reflect.getPrototypeOf(e),s=n===null?[]:T.getAccessors(n);if(s.length>0){let a=this.boundObservables=Object.create(null);for(let l=0,d=s.length;l<d;++l){let h=s[l].name,p=e[h];p!==void 0&&(delete e[h],a[h]=p)}Object.keys(a).length===0&&(this.boundObservables=null)}this.captureBoundObservables()}get subject(){return this._notifier.subject}notify(e){this._notifier.notify(e)}subscribe(e,i){this._notifier.subscribe(e,i)}unsubscribe(e,i){this._notifier.unsubscribe(e,i)}onUnbind(e){var i;(i=this.view)===null||i===void 0||i.onUnbind(e)}addBehavior(e){var i,o,r;let n=(i=this.behaviors)!==null&&i!==void 0?i:this.behaviors=new Map,s=(o=n.get(e))!==null&&o!==void 0?o:0;s===0?(n.set(e,1),e.addedCallback&&e.addedCallback(this),n.has(e)&&!this.guardBehaviorConnection&&(this.stage===U.connected||this.stage===U.connecting)&&(((r=this.connectedBehaviors)!==null&&r!==void 0?r:this.connectedBehaviors=new Set).add(e),e.connectedCallback&&e.connectedCallback(this))):n.set(e,s+1)}removeBehavior(e,i=!1){var o,r;let n=this.behaviors;if(n===null)return;let s=n.get(e);if(s!==void 0)if(s===1||i){n.delete(e);let a=(r=(o=this.connectedBehaviors)===null||o===void 0?void 0:o.delete(e))!==null&&r!==void 0?r:!1;e.disconnectedCallback&&a&&e.disconnectedCallback(this),e.removedCallback&&e.removedCallback(this)}else n.set(e,s-1)}addStyles(e){var i;if(!e)return;let o=this.source;e instanceof HTMLElement?((i=on(o))!==null&&i!==void 0?i:this.source).append(e):e.isAttachedTo(o)||e.addStylesTo(o)}removeStyles(e){var i;if(!e)return;let o=this.source;e instanceof HTMLElement?((i=on(o))!==null&&i!==void 0?i:o).removeChild(e):e.isAttachedTo(o)&&e.removeStylesFrom(o)}connect(){if(this.stage===U.disconnected&&(this.stage=U.connecting,this.captureBoundObservables(),this.stage===U.connecting&&(this.syncLateAttributes(),this.stage===U.connecting&&(this.observeLateAttributes(),this.bindObservables(),this.stage===U.connecting&&(this.connectBehaviors(),this.stage===U.connecting))))){if(this.needsInitialization){let e=this.template;if(this.stage!==U.connecting)return;if(this.renderTemplate(e),this.stage!==U.connecting){this.view!==null&&(this.view.unbind(),this.view=null);return}let i=this.mainStyles;if(this.stage!==U.connecting)return;this.addStyles(i),this.needsInitialization=!1}else if(this.view!==null&&(this.view.bind(this.source),this.stage!==U.connecting)){this.view.unbind();return}this.stage=U.connected,T.notify(this,Ps)}}bindObservables(){if(this.boundObservables!==null){let e=this.source,i=this.boundObservables,o=Object.keys(i);for(let r=0,n=o.length;r<n;++r){let s=o[r];e[s]=i[s]}this.boundObservables=null}}captureBoundObservables(){let e=this.source,i=Object.getOwnPropertyNames(e),o=n=>{let s=Reflect.getPrototypeOf(e);for(;s!==null;){let a=Reflect.getOwnPropertyDescriptor(s,n);if(a?.get||a?.set)return!0;s=Reflect.getPrototypeOf(s)}return!1},r=this.boundObservables;for(let n=0,s=i.length;n<s;++n){let l=i[n];if(!o(l))continue;let d=e[l];if(d===void 0){delete e[l];continue}delete e[l],(r??(r=this.boundObservables=Object.create(null)))[l]=d}}syncLateAttributes(){let e=en(this.definition);if(e!==null)for(let i of Object.keys(e))this.source.hasAttribute(i)&&this.onAttributeChangedCallback(i,null,this.source.getAttribute(i))}observeLateAttributes(){let e=en(this.definition);if(e===null)return;let i=this.source;i[Ls]===void 0&&(i[Ls]=new MutationObserver(o=>{let r=i.$fastController,n=en(r.definition);if(n!==null)for(let s=0,a=o.length;s<a;++s){let l=o[s].attributeName;l===null||n[l]===void 0||r.onAttributeChangedCallback(l,null,i.getAttribute(l))}}),i[Ls].observe(i,{attributes:!0,attributeFilter:Object.keys(e)}))}connectBehaviors(){var e;if(this.behaviorsConnected===!1){let i=this.behaviors;if(i!==null){let o=(e=this.connectedBehaviors)!==null&&e!==void 0?e:this.connectedBehaviors=new Set;this.guardBehaviorConnection=!0;try{for(let r of i.keys()){if(this.stage!==U.connecting)return;o.has(r)||(o.add(r),r.connectedCallback&&r.connectedCallback(this))}}finally{this.guardBehaviorConnection=!1}}this.stage===U.connecting&&(this.behaviorsConnected=!0)}}disconnectBehaviors(){let e=this.connectedBehaviors;if(e!==null)for(let i of e)e.delete(i),i.disconnectedCallback&&i.disconnectedCallback(this);this.behaviorsConnected=!1}disconnect(){if(this.stage!==U.connected&&this.stage!==U.connecting)return;let e=this.stage===U.connected;this.stage=U.disconnecting,e&&T.notify(this,Ps),this.view!==null&&this.view.unbind(),this.disconnectBehaviors(),this.stage=U.disconnected}onAttributeChangedCallback(e,i,o){let r=this.definition.attributeLookup[e];r!==void 0&&r.onAttributeChangedCallback(this.source,o)}emit(e,i,o){return this.stage===U.connected?this.source.dispatchEvent(new CustomEvent(e,Object.assign(Object.assign({detail:i},Iv),o))):!1}renderTemplate(e){var i;let o=this.source,r=(i=on(o))!==null&&i!==void 0?i:o;if(this.view!==null)this.view.dispose(),this.view=null;else if((!this.needsInitialization||this.hasExistingShadowRoot)&&(!this.hasExistingShadowRoot||!this.needsInitialization))for(let n=r.firstChild;n!==null;n=r.firstChild)r.removeChild(n);if(e){let n=this.hasExistingShadowRoot&&this.needsInitialization,s=!1;n&&t.hydrationHook&&(s=t.hydrationHook(this,e,o,r)),s||this.renderClientSide(e,o,r),this._resolvePrerendered(n),this._resolveHydrated(s)}else this.needsInitialization&&(this._resolvePrerendered(!1),this._resolveHydrated(!1))}renderClientSide(e,i,o){var r;if(this.hasExistingShadowRoot){for(let l=o.firstChild;l!==null;l=o.firstChild)o.removeChild(l);this.hasExistingShadowRoot=!1}let n=((r=this._shadowRootOptions)===null||r===void 0?void 0:r.customElementRegistry)!==void 0?o:void 0,s=this.stage,a=e.render(i,o,i,n);if((s===U.connecting||s===U.connected)&&this.stage!==s){if(s===U.connected&&i.$fastController===this){a.unbind(),this.view=a,this.view.sourceLifetime=Ri.coupled;return}let l=a.firstChild,d=a.lastChild;l!=null&&l.parentNode===o&&d!=null&&d.parentNode===o?a.dispose():a.unbind();return}this.view=a,this.view.sourceLifetime=Ri.coupled}static forCustomElement(e,i=!1){let o=e.$fastController;if(o!==void 0&&!i)return o;let r=Se.getForInstance(e);if(r===void 0)throw se.error(oe.missingElementDefinition);if(r.template===void 0&&Yl(r,e)){let n=T.getNotifier(r),s={handleChange:()=>{n.unsubscribe(s,"template"),Xl(r,a=>{var l;let d=a;(l=d.$fastController)===null||l===void 0||l.disconnect(),t.forCustomElement(d,!0),d.isConnected&&d.$fastController.connect()})}};n.subscribe(s,"template")}return e.$fastController=new kc(e,r)}static setStrategy(e){kc=e}static installHydrationHook(e){t.hydrationHook=e}};fi.hydrationHook=null;Je(fi);function $v(t,e){let i=e.customElementRegistry;i!=null&&t.customElementRegistry===null&&typeof i.initialize=="function"&&i.initialize(t)}fi.setStrategy(fi);function rn(t){var e;return"adoptedStyleSheets"in t?t:(e=on(t))!==null&&e!==void 0?e:t.getRootNode()}var nn=class t{constructor(e){let i=t.styleSheetCache;this.sheets=e.map(o=>{if(o instanceof CSSStyleSheet)return o;let r=i.get(o);return r===void 0&&(r=new CSSStyleSheet,r.replaceSync(o),i.set(o,r)),r})}addStylesTo(e){Ec(rn(e),this.sheets)}removeStylesFrom(e){Tc(rn(e),this.sheets)}};nn.styleSheetCache=new Map;var Av=0,Rv=()=>`fast-${++Av}`;function Sc(t){return t===document?document.body:t}var Bs=class{constructor(e){this.styles=e,this.styleClass=Rv()}addStylesTo(e){e=Sc(rn(e));let i=this.styles,o=this.styleClass;for(let r=0;r<i.length;r++){let n=document.createElement("style");n.innerHTML=i[r],n.className=o,e.append(n)}}removeStylesFrom(e){e=Sc(rn(e));let i=e.querySelectorAll(`.${this.styleClass}`);for(let o=0,r=i.length;o<r;++o)e.removeChild(i[o])}},Ec=(t,e)=>{t.adoptedStyleSheets=[...t.adoptedStyleSheets,...e]},Tc=(t,e)=>{t.adoptedStyleSheets=t.adoptedStyleSheets.filter(i=>e.indexOf(i)===-1)};if(Le.supportsAdoptedStyleSheets){try{document.adoptedStyleSheets.push(),document.adoptedStyleSheets.splice(),Ec=(t,e)=>{t.adoptedStyleSheets.push(...e)},Tc=(t,e)=>{for(let i of e){let o=t.adoptedStyleSheets.indexOf(i);o!==-1&&t.adoptedStyleSheets.splice(o,1)}}}catch{}Le.setDefaultStrategy(nn)}else Le.setDefaultStrategy(Bs);function Ic(t){let e=class extends t{constructor(){super(),fi.forCustomElement(this)}$emit(i,o,r){return this.$fastController.emit(i,o,r)}connectedCallback(){this.$fastController.connect()}disconnectedCallback(){this.$fastController.disconnect()}attributeChangedCallback(i,o,r){this.$fastController.onAttributeChangedCallback(i,o,r)}};return Se.registerBaseType(e),e}function Dv(t){return typeof t?.then=="function"}function Fv(t,e,i){return Array.isArray(e)&&(i=e,e=void 0),(ne(t)?Se.compose(t,e):Se.compose(this,t)).then(r=>{ks(r,r.registry,i);let n=Ss(r);return Dv(n)?n.then(()=>r.define().type):r.define().type})}function Mv(t){return Ic(t)}var b=Object.assign(Ic(HTMLElement),{from:Mv,define:Fv});var Be=class{constructor(e,i,o){this.index=e,this.removed=i,this.addedCount=o}adjustTo(e){let i=this.index,o=e.length;return i>o?i=o-this.addedCount:i<0&&(i=o+this.removed.length+i-this.addedCount),this.index=i<0?0:i,this}},rr=class{constructor(e){this.sorted=e}},Ac=Object.freeze({reset:1,splice:2,optimized:3}),Rc=new Be(0,oo,0);Rc.reset=!0;var js=[Rc],tt;(function(t){t[t.leave=0]="leave",t[t.update=1]="update",t[t.add=2]="add",t[t.delete=3]="delete"})(tt||(tt={}));function Vv(t,e,i,o,r,n){let s=n-r+1,a=i-e+1,l=new Array(s),d,h;for(let p=0;p<s;++p)l[p]=new Array(a),l[p][0]=p;for(let p=0;p<a;++p)l[0][p]=p;for(let p=1;p<s;++p)for(let m=1;m<a;++m)t[e+m-1]===o[r+p-1]?l[p][m]=l[p-1][m-1]:(d=l[p-1][m]+1,h=l[p][m-1]+1,l[p][m]=d<h?d:h);return l}function Ov(t){let e=t.length-1,i=t[0].length-1,o=t[e][i],r=[];for(;e>0||i>0;){if(e===0){r.push(tt.add),i--;continue}if(i===0){r.push(tt.delete),e--;continue}let n=t[e-1][i-1],s=t[e-1][i],a=t[e][i-1],l;s<a?l=s<n?s:n:l=a<n?a:n,l===n?(n===o?r.push(tt.leave):(r.push(tt.update),o=n),e--,i--):l===s?(r.push(tt.delete),e--,o=s):(r.push(tt.add),i--,o=a)}return r.reverse()}function Pv(t,e,i){for(let o=0;o<i;++o)if(t[o]!==e[o])return o;return i}function Lv(t,e,i){let o=t.length,r=e.length,n=0;for(;n<i&&t[--o]===e[--r];)n++;return n}function Bv(t,e,i,o){return e<i||o<t?-1:e===i||o===t?0:t<i?e<o?e-i:o-i:o<e?o-t:e-t}function Nv(t,e,i,o,r,n){let s=0,a=0,l=Math.min(i-e,n-r);if(e===0&&r===0&&(s=Pv(t,o,l)),i===t.length&&n===o.length&&(a=Lv(t,o,l-s)),e+=s,r+=s,i-=a,n-=a,i-e===0&&n-r===0)return oo;if(e===i){let y=new Be(e,[],0);for(;r<n;)y.removed.push(o[r++]);return[y]}else if(r===n)return[new Be(e,[],i-e)];let d=Ov(Vv(t,e,i,o,r,n)),h=[],p,m=e,_=r;for(let y=0;y<d.length;++y)switch(d[y]){case tt.leave:p!==void 0&&(h.push(p),p=void 0),m++,_++;break;case tt.update:p===void 0&&(p=new Be(m,[],0)),p.addedCount++,m++,p.removed.push(o[_]),_++;break;case tt.add:p===void 0&&(p=new Be(m,[],0)),p.addedCount++,m++;break;case tt.delete:p===void 0&&(p=new Be(m,[],0)),p.removed.push(o[_]),_++;break}return p!==void 0&&h.push(p),h}function Hv(t,e){let i=!1,o=0;for(let r=0;r<e.length;r++){let n=e[r];if(n.index+=o,i)continue;let s=Bv(t.index,t.index+t.removed.length,n.index,n.index+n.addedCount);if(s>=0){e.splice(r,1),r--,o-=n.addedCount-n.removed.length,t.addedCount+=n.addedCount-s;let a=t.removed.length+n.removed.length-s;if(!t.addedCount&&!a)i=!0;else{let l=n.removed;if(t.index<n.index){let d=t.removed.slice(0,n.index-t.index);d.push(...l),l=d}if(t.index+t.removed.length>n.index+n.addedCount){let d=t.removed.slice(n.index+n.addedCount-t.index);l.push(...d)}t.removed=l,n.index<t.index&&(t.index=n.index)}}else if(t.index<n.index){i=!0,e.splice(r,0,t),r++;let a=t.addedCount-t.removed.length;n.index+=a,o+=a}}i||e.push(t)}function jv(t,e){let i=[],o=[];for(let r=0,n=e.length;r<n;r++)Hv(e[r],o);for(let r=0,n=o.length;r<n;++r){let s=o[r];if(s.addedCount===1&&s.removed.length===1){s.removed[0]!==t[s.index]&&i.push(s);continue}i=i.concat(Nv(t,s.index,s.index+s.addedCount,s.removed,0,s.removed.length))}return i}var qs=Object.freeze({support:Ac.optimized,normalize(t,e,i){return t===void 0?i===void 0?oo:jv(e,i):js},pop(t,e,i,o){let r=t.length>0,n=i.apply(t,o);return r&&e.addSplice(new Be(t.length,[n],0)),n},push(t,e,i,o){let r=i.apply(t,o);return e.addSplice(new Be(t.length-o.length,[],o.length).adjustTo(t)),r},reverse(t,e,i,o){let r=i.apply(t,o);t.sorted++;let n=[];for(let s=t.length-1;s>=0;s--)n.push(s);return e.addSort(new rr(n)),r},shift(t,e,i,o){let r=t.length>0,n=i.apply(t,o);return r&&e.addSplice(new Be(0,[n],0)),n},sort(t,e,i,o){let r=new Map;for(let a=0,l=t.length;a<l;++a){let d=r.get(t[a])||[];r.set(t[a],[...d,a])}let n=i.apply(t,o);t.sorted++;let s=[];for(let a=0,l=t.length;a<l;++a){let d=r.get(t[a]);s.push(d[0]),r.set(t[a],d.splice(1))}return e.addSort(new rr(s)),n},splice(t,e,i,o){let r=i.apply(t,o);return e.addSplice(new Be(+o[0],r,o.length>2?o.length-2:0).adjustTo(t)),r},unshift(t,e,i,o){let r=i.apply(t,o);return e.addSplice(new Be(0,[],o.length).adjustTo(t)),r}}),qv=Object.freeze({reset:js,setDefaultStrategy(t){qs=t}});function Ns(t,e,i,o=!0){Reflect.defineProperty(t,e,{value:i,enumerable:!1,writable:o})}var Hs=class extends hi{get strategy(){return this._strategy}set strategy(e){this._strategy=e}get lengthObserver(){let e=this._lengthObserver;if(e===void 0){let i=this.subject;this._lengthObserver=e={length:i.length,handleChange(){this.length!==i.length&&(this.length=i.length,T.notify(e,"length"))}},this.subscribe(e)}return e}get sortObserver(){let e=this._sortObserver;if(e===void 0){let i=this.subject;this._sortObserver=e={sorted:i.sorted,handleChange(){this.sorted!==i.sorted&&(this.sorted=i.sorted,T.notify(e,"sorted"))}},this.subscribe(e)}return e}constructor(e){super(e),this.oldCollection=void 0,this.splices=void 0,this.sorts=void 0,this.needsQueue=!0,this._strategy=null,this._lengthObserver=void 0,this._sortObserver=void 0,this.call=this.flush,Ns(e,"$fastController",this)}subscribe(e){this.flush(),super.subscribe(e)}addSplice(e){this.splices===void 0?this.splices=[e]:this.splices.push(e),this.enqueue()}addSort(e){this.sorts===void 0?this.sorts=[e]:this.sorts.push(e),this.enqueue()}reset(e){this.oldCollection=e,this.enqueue()}flush(){var e;let i=this.splices,o=this.sorts,r=this.oldCollection;i===void 0&&r===void 0&&o===void 0||(this.needsQueue=!0,this.splices=void 0,this.sorts=void 0,this.oldCollection=void 0,o!==void 0?this.notify(i===void 0&&r===void 0?o:js):this.notify(((e=this._strategy)!==null&&e!==void 0?e:qs).normalize(r,this.subject,i)))}enqueue(){this.needsQueue&&(this.needsQueue=!1,V.enqueue(this))}},$c=!1,sn=Object.freeze({sorted:0,enable(){if($c)return;$c=!0,T.setArrayObserverFactory(e=>new Hs(e));let t=Array.prototype;t.$fastPatch||(Ns(t,"$fastPatch",1),Ns(t,"sorted",0),[t.pop,t.push,t.reverse,t.shift,t.sort,t.splice,t.unshift].forEach(e=>{t[e.name]=function(...i){var o;let r=this.$fastController;return r===void 0?e.apply(this,i):((o=r.strategy)!==null&&o!==void 0?o:qs)[e.name](this,r,e,i)}}))}});function Ws(t){if(!t)return 0;let e=t.$fastController;return e===void 0&&(sn.enable(),e=T.getNotifier(t)),T.track(e.lengthObserver,"length"),t.length}var Ks=ro(),Gs=Object.freeze({getForInstance:Ks.getForInstance,getByType:Ks.getByType,define(t){return Ks.register({type:t}),t}});function Dc(t,e){let i=[],o="";for(let r=0,n=t.length-1;r<n;++r){o+=t[r];let s=e[r];Gs.getForInstance(s)!==void 0&&(s=s.createCSS()),s instanceof Le||s instanceof CSSStyleSheet?(o.trim()!==""&&(i.push(o),o=""),i.push(s)):o+=s}return o+=t[t.length-1],o.trim()!==""&&i.push(o),i}var g=((t,...e)=>new Le(Dc(t,e))),an=class{constructor(e){this.value=e.length===0?"":e.length===1?e[0]:new Le(e)}createCSS(){return this.value}};Gs.define(an);g.partial=(t,...e)=>new an(Dc(t,e));var Us=`fast-${Math.random().toString(36).substring(2,8)}`,ln=`${Us}{`,nr=`}${Us}`,Wv=nr.length,Kv=0,sr=()=>`${Us}-${++Kv}`,mi=Object.freeze({interpolation:t=>`${ln}${t}${nr}`,attribute:t=>`${sr()}="${ln}${t}${nr}"`,comment:t=>`<!--${ln}${t}${nr}-->`}),ar=Object.freeze({parse(t,e){let i=t.split(ln);if(i.length===1)return null;let o=[];for(let r=0,n=i.length;r<n;++r){let s=i[r],a=s.indexOf(nr),l;if(a===-1)l=s;else{let d=s.substring(0,a);o.push(e[d]),l=s.substring(a+Wv)}l!==""&&o.push(l)}return o}});var Ys=ro(),fe=Object.freeze({getForInstance:Ys.getForInstance,getByType:Ys.getByType,define(t,e){return e=e||{},e.type=t,Ys.register(e),t},assignAspect(t,e){if(!e){t.aspectType=Q.content;return}switch(t.sourceAspect=e,e[0]){case":":t.targetAspect=e.substring(1),t.aspectType=t.targetAspect==="classList"?Q.tokenList:Q.property;break;case"?":t.targetAspect=e.substring(1),t.aspectType=Q.booleanAttribute;break;case"@":t.targetAspect=e.substring(1),t.aspectType=Q.event;break;default:t.targetAspect=e,t.aspectType=Q.attribute;break}}});var vi=class{constructor(e){this.options=e}createHTML(e){return mi.attribute(e(this))}createBehavior(){return this}};Je(vi);var Gv=Symbol(),Vc=new WeakMap;function Uv(t){let e=Object.freeze(Object.assign(Object.assign({},t),{[Gv]:!0}));return Vc.set(e,e),e}function Fc(t){return t.nodeType===Node.COMMENT_NODE}function Mc(t){let e=t.getAttribute("data-fe");if(e===null)return null;let i=e.trim();if(!/^\d+$/.test(i))throw se.error(oe.invalidHydrationAttributeMarker,{value:e});let o=parseInt(i,10);if(o<1)throw se.error(oe.invalidHydrationAttributeMarker,{value:e});return o}var Yv=Uv({attributeMarkerName:"data-fe",contentBindingStartMarker(){return"fe:b"},contentBindingEndMarker(){return"fe:/b"},repeatStartMarker(){return"fe:r"},repeatEndMarker(){return"fe:/r"},elementBoundaryStartMarker(){return"fe:e"},elementBoundaryEndMarker(){return"fe:/e"},parseAttributeBindingCount:Mc,resolveAttributeBindings(t,e,i){let o=Mc(t);return o!==null?{factoryIndices:Array.from({length:o},(n,s)=>e+s),nextFactoryPointer:e+o,cleanup:()=>t.removeAttribute("data-fe")}:null},resolveContentBinding(t,e,i){return t==="fe:b"?{factoryIndices:[e],nextFactoryPointer:e+1}:null},isContentBindingStartMarker(t){return t==="fe:b"},isContentBindingEndMarker(t){return t==="fe:/b"},isRepeatViewStartMarker(t){return t==="fe:r"},isRepeatViewEndMarker(t){return t==="fe:/r"},isElementBoundaryStartMarker(t){return Fc(t)&&t.data==="fe:e"},isElementBoundaryEndMarker(t){return Fc(t)&&t.data==="fe:/e"}}),Xv=Vc.get(Yv);function Oc(){return Xv}var Pc=Symbol.for("fe-hydration");function kt(t){return t[Pc]===Pc}var Fi={unhydrated:"unhydrated",hydrating:"hydrating",hydrated:"hydrated"};function mt(t,e){let i=e._scope;return i===void 0?t.create():t.create(void 0,i)}function lo(t,e,i,o){let r=o._scope;return r===void 0?t.hydrate(e,i):t.hydrate(e,i,void 0,r)}function cn(t,e){let i=t.parentNode,o=t,r;for(;o!==e;){if(r=o.nextSibling,!r)throw new Error(`Unmatched first/last child inside "${e.getRootNode().host.nodeName}".`);i.removeChild(o),o=r}i.removeChild(e)}var Xs=class{constructor(){this.index=0,this.length=0}get event(){return Ut.getEvent()}get isEven(){return this.index%2===0}get isOdd(){return this.index%2!==0}get isFirst(){return this.index===0}get isInMiddle(){return!this.isFirst&&!this.isLast}get isLast(){return this.index===this.length-1}eventDetail(){return this.event.detail}eventTarget(){return this.event.target}},Jt=class extends Xs{constructor(e,i,o,r){super(),this.fragment=e,this.factories=i,this.targets=o,this._scope=r,this.behaviors=null,this.unbindables=[],this.source=null,this.isBound=!1,this.sourceLifetime=Ri.unknown,this._skipAttrUpdates=!1,this.isPrerendered=Promise.resolve(!1),this.isHydrated=Promise.resolve(!1),this.context=this,this.firstChild=e.firstChild,this.lastChild=e.lastChild}appendTo(e){e.appendChild(this.fragment)}insertBefore(e){if(this.fragment.hasChildNodes())e.parentNode.insertBefore(this.fragment,e);else{let i=this.lastChild;if(e.previousSibling===i)return;let o=e.parentNode,r=this.firstChild,n;for(;r!==i;)n=r.nextSibling,o.insertBefore(r,e),r=n;o.insertBefore(i,e)}}remove(){let e=this.fragment,i=this.lastChild,o=this.firstChild,r;for(;o!==i;)r=o.nextSibling,e.appendChild(o),o=r;e.appendChild(i)}dispose(){cn(this.firstChild,this.lastChild),this.unbind()}onUnbind(e){this.unbindables.push(e)}bind(e,i=this){if(this.source===e&&this.context===i)return;let o=this.behaviors;if(o===null){this.source=e,this.context=i,this.behaviors=o=new Array(this.factories.length);let r=this.factories;for(let n=0,s=r.length;n<s;++n){let a=r[n].createBehavior();a.bind(this),o[n]=a}}else{this.source!==null&&this.evaluateUnbindables(),this.isBound=!1,this.source=e,this.context=i;for(let r=0,n=o.length;r<n;++r)o[r].bind(this)}this.isBound=!0}unbind(){!this.isBound||this.source===null||(this.evaluateUnbindables(),this.source=null,this.context=this,this.isBound=!1)}evaluateUnbindables(){let e=this.unbindables;for(let i=0,o=e.length;i<o;++i)e[i].unbind(this);e.length=0}static disposeContiguousBatch(e){if(e.length!==0){cn(e[0].firstChild,e[e.length-1].lastChild);for(let i=0,o=e.length;i<o;++i)e[i].unbind()}}};Je(Jt);T.defineProperty(Jt.prototype,"index");T.defineProperty(Jt.prototype,"length");function Qv(t){return t.create!==void 0}function Lc(t,e){if(t.nodeType!==8){t.textContent=e;return}let i=t.$fastText;i!==void 0&&(i.textContent=e),e===""?i?.remove():(i===void 0&&(t.$fastText=i=document.createTextNode(e)),i.parentNode!==t.parentNode&&t.parentNode.insertBefore(i,t))}function Zv(t,e,i,o){if(i==null&&(i=""),Qv(i)){Lc(t,"");let r=t.$fastView;if(r===void 0)if(kt(o)&&kt(i)&&o.bindingViewBoundaries[this.targetNodeId]!==void 0&&o.hydrationStage!==Fi.hydrated){let n=o.bindingViewBoundaries[this.targetNodeId];r=lo(i,n.first,n.last,o)}else r=mt(i,o);else t.$fastTemplate!==i&&(r.isComposed&&(r.remove(),r.unbind()),r=mt(i,o));r.isComposed?r.needsBindOnly&&(r.needsBindOnly=!1,r.bind(o.source,o.context)):(r.isComposed=!0,r.bind(o.source,o.context),r.insertBefore(t),t.$fastView=r,t.$fastTemplate=i)}else{let r=t.$fastView;if(r!==void 0&&r.isComposed&&(r.isComposed=!1,r.remove(),r.needsBindOnly?r.needsBindOnly=!1:r.unbind()),r===void 0&&kt(o)&&o.hydrationStage!==Fi.hydrated){let n=o.bindingViewBoundaries[this.targetNodeId];n!==void 0&&(t.nodeType===8&&n.first===n.last&&n.first.nodeType===3?t.$fastText=n.first:cn(n.first,n.last),delete o.bindingViewBoundaries[this.targetNodeId])}Lc(t,i)}}function Jv(t,e,i){var o;let r=`${this.id}-t`,n=(o=t[r])!==null&&o!==void 0?o:t[r]={v:0,cv:Object.create(null)},s=n.cv,a=n.v,l=t[e];if(i!=null&&i.length){let d=i.split(/\s+/);for(let h=0,p=d.length;h<p;++h){let m=d[h];m!==""&&(s[m]=a,l.add(m))}}if(n.v=a+1,a!==0){a-=1;for(let d in s)s[d]===a&&l.remove(d)}}var eg={[Q.attribute]:Xt.setAttribute,[Q.booleanAttribute]:Xt.setBooleanAttribute,[Q.property]:(t,e,i)=>t[e]=i,[Q.content]:Zv,[Q.tokenList]:Jv,[Q.event]:()=>{}},vt=class{constructor(e){this.updateTarget=null,this.aspectType=Q.content,this.dataBinding=e}createHTML(e){return mi.interpolation(e(this))}createBehavior(){var e;if(this.updateTarget===null){let i=eg[this.aspectType],o=(e=this.dataBinding.policy)!==null&&e!==void 0?e:this.policy;if(!i)throw se.error(oe.unsupportedBindingBehavior);this.data=`${this.id}-d`,this.updateTarget=o.protect(this.targetTagName,this.aspectType,this.targetAspect,i)}return this}bind(e){var i;let o=e.targets[this.targetNodeId];switch(this.aspectType){case Q.event:o[this.data]=e,o.addEventListener(this.targetAspect,this,this.dataBinding.options);break;case Q.content:e.onUnbind(this);default:{let r=(i=o[this.data])!==null&&i!==void 0?i:o[this.data]=this.dataBinding.createObserver(this,this);r.target=o,r.controller=e;let n=r.bind(e);if(e._skipAttrUpdates&&(this.aspectType===Q.attribute||this.aspectType===Q.booleanAttribute))break;this.updateTarget(o,this.targetAspect,n,e);break}}}unbind(e){let o=e.targets[this.targetNodeId].$fastView;o!==void 0&&o.isComposed&&(o.unbind(),o.needsBindOnly=!0)}handleEvent(e){let i=e.currentTarget[this.data];if(i.isBound){Ut.setEvent(e);let o=this.dataBinding.evaluate(i.source,i.context);Ut.setEvent(null),o!==!0&&e.preventDefault()}}handleChange(e,i){let o=i.controller;if(!o.isBound)return;let r=i.target;this.updateTarget(r,this.targetAspect,i.bind(o),o)}};fe.define(vt,{aspected:!0});var qc=(t,e)=>`${t}.${e}`,Bc={},St={index:0,node:null};function Nc(t){t.startsWith("fast-")||se.warn(oe.hostBindingWithoutHost,{name:t})}var tg=new Proxy(document.createElement("div"),{get(t,e){Nc(e);let i=Reflect.get(t,e);return ne(i)?i.bind(t):i},set(t,e,i){return Nc(e),Reflect.set(t,e,i)}}),Qs=class{constructor(e,i,o){this.fragment=e,this.directives=i,this.policy=o,this.proto=null,this.nodeIds=new Set,this.descriptors={},this.factories=[]}addFactory(e,i,o,r,n){var s,a;this.nodeIds.has(o)||(this.nodeIds.add(o),this.addTargetDescriptor(i,o,r)),e.id=(s=e.id)!==null&&s!==void 0?s:sr(),e.targetNodeId=o,e.targetTagName=n,e.policy=(a=e.policy)!==null&&a!==void 0?a:this.policy,this.factories.push(e)}freeze(){return this.proto=Object.create(null,this.descriptors),this}addTargetDescriptor(e,i,o){let r=this.descriptors;if(i==="r"||i==="h"||r[i])return;if(!r[e]){let s=e.lastIndexOf("."),a=e.substring(0,s),l=parseInt(e.substring(s+1),10);this.addTargetDescriptor(a,e,l)}let n=Bc[i];if(!n){let s=`_${i}`;Bc[i]=n={get(){var a;return(a=this[s])!==null&&a!==void 0?a:this[s]=this[e].childNodes[o]}}}r[i]=n}createView(e,i){let o=i===void 0?this.fragment.cloneNode(!0):og(this.fragment,i),r=Object.create(this.proto);r.r=o,r.h=e??tg;for(let n of this.nodeIds)Reflect.get(r,n);return new Jt(o,this.factories,r,i)}},lr,Hc=new WeakMap;function ig(t){let e=Hc.get(t);return e===void 0&&(lr??(lr=document.implementation.createHTMLDocument("")),e=t.cloneNode(!0),lr.adoptNode(e),Hc.set(t,e)),e}function og(t,e){var i;let o=e,r=(i=o.customElementRegistry)!==null&&i!==void 0?i:o.registry;if(r){if(r!==globalThis.customElements&&typeof r.initialize=="function")return document.importNode(ig(t),{selfOnly:!1,customElementRegistry:r});if(typeof o.importNode=="function")return o.importNode(t,!0)}return t.cloneNode(!0)}function Wc(t,e,i,o,r,n=!1){let s=i.attributes,a=t.directives;for(let l=0,d=s.length;l<d;++l){let h=s[l],p=h.value,m=ar.parse(p,a),_=null;m===null?n&&(_=new vt(ft(()=>p,t.policy)),fe.assignAspect(_,h.name)):_=dn.aggregate(m,t.policy),_!==null&&(i.removeAttributeNode(h),l--,d--,t.addFactory(_,e,o,r,i.tagName))}}function rg(t,e,i,o,r){let n=ar.parse(e.textContent,t.directives);if(n===null)return St.node=e.nextSibling,St.index=r+1,St;let s,a=s=e;for(let l=0,d=n.length;l<d;++l){let h=n[l];if(l!==0&&(r++,o=qc(i,r),s=a.parentNode.insertBefore(document.createTextNode(""),a.nextSibling)),ke(h))s.textContent=h;else{if(fe.assignAspect(h),h instanceof vt){let p=document.createComment("");s.parentNode.replaceChild(p,s),s=p}else s.textContent=" ";t.addFactory(h,i,o,r,null)}a=s}return St.index=r+1,St.node=a.nextSibling,St}function Kc(t,e,i){let o=0,r=e.firstChild;for(;r;){let n=ng(t,i,r,o);r=n.node,o=n.index}}function ng(t,e,i,o){let r=qc(e,o);switch(i.nodeType){case 1:Wc(t,e,i,r,o),Kc(t,i,r);break;case 3:return rg(t,i,e,r,o);case 8:{let n=ar.parse(i.data,t.directives);n!==null&&t.addFactory(dn.aggregate(n),e,r,o,null);break}}return St.index=o+1,St.node=i.nextSibling,St}function sg(t,e){if(!t||t.nodeType!==8&&t.nodeType!==3)return!1;let i=ar.parse(t.data,e);return i!==null&&(t.nodeType===8||!ke(i[0]))}var jc="TEMPLATE",dn={compile(t,e,i=Xt.policy){let o;if(ke(t)){o=document.createElement(jc),o.innerHTML=i.createHTML(t);let s=o.content.firstElementChild;s!==null&&s.tagName===jc&&(o=s)}else o=t;!o.content.firstChild&&!o.content.lastChild&&o.content.appendChild(document.createComment(""));let r=document.adoptNode(o.content),n=new Qs(r,e,i);return Wc(n,"",o,"h",0,!0),(sg(r.firstChild,e)||r.childNodes.length===1&&Object.keys(e).length>0)&&r.insertBefore(document.createComment(""),r.firstChild),Kc(n,r,"r"),St.node=null,n.freeze()},setDefaultStrategy(t){this.compile=t},aggregate(t,e=Xt.policy){if(t.length===1)return t[0];let i,o=!1,r,n=t.length,s=t.map(d=>ke(d)?()=>d:(i=d.sourceAspect||i,o=o||d.dataBinding.isVolatile,r=r||d.dataBinding.policy,d.dataBinding.evaluate)),a=(d,h)=>{let p="";for(let m=0;m<n;++m)p+=s[m](d,h);return p},l=new vt(pi(a,r??e,o));return fe.assignAspect(l,i),l}};var cr=class extends vi{bind(e){e.source[this.options]=e.targets[this.targetNodeId]}};fe.define(cr);var un=t=>new cr(t);var ag=/([ \x09\x0a\x0c\x0d])([^\0-\x1F\x7F-\x9F "'>=/]+)([ \x09\x0a\x0c\x0d]*=[ \x09\x0a\x0c\x0d]*(?:[^ \x09\x0a\x0c\x0d"'`<>=]*|"[^"]*|'[^']*))$/,lg=Object.create(null),gi=class{constructor(e,i=lg){this.html=e,this.factories=i}createHTML(e){let i=this.factories;for(let o in i)e(i[o]);return this.html}};gi.empty=new gi("");fe.define(gi);function cg(t,e,i,o=fe.getForInstance(t)){if(o.aspected){let r=ag.exec(e);r!==null&&fe.assignAspect(t,r[2])}return t.createHTML(i)}var Mi=class t{constructor(e,i={},o){this.policy=o,this.result=null,this.html=e,this.factories=i}compile(){return this.result===null&&(this.result=dn.compile(this.html,this.factories,this.policy)),this.result}inline(){return new gi(ke(this.html)?this.html:this.html.innerHTML,this.factories)}withPolicy(e){if(this.result)throw se.error(oe.cannotSetTemplatePolicyAfterCompilation);if(this.policy)throw se.error(oe.onlySetTemplatePolicyOnce);return this.policy=e,this}render(e,i,o,r){let n=this.create(o,r);return n.bind(e),n.appendTo(i),n}create(e,i){return this.compile().createView(e,i)}static create(e,i,o){let r="",n=Object.create(null),s=a=>{var l;let d=(l=a.id)!==null&&l!==void 0?l:a.id=sr();return n[d]=a,d};for(let a=0,l=e.length-1;a<l;++a){let d=e[a],h=i[a],p;if(r+=d,ne(h))h=new vt(pi(h));else if(h instanceof et)h=new vt(h);else if(!(p=fe.getForInstance(h))){let m=h;h=new vt(ft(()=>m))}r+=cg(h,d,s,p)}return new t(r+e[e.length-1],n,o)}};Je(Mi);var u=((t,...e)=>{if(Array.isArray(t)&&Array.isArray(t.raw))return Mi.create(t,e);throw se.error(oe.directCallToHTMLTagNotAllowed)});u.partial=t=>new gi(t);var pn=class{constructor(e){this.directive=e,this.location=null,this.controller=null,this.view=null,this.data=null,this.dataBindingObserver=e.dataBinding.createObserver(this,e),this.templateBindingObserver=e.templateBinding.createObserver(this,e)}bind(e){if(this.location=e.targets[this.directive.targetNodeId],this.controller=e,this.data=this.dataBindingObserver.bind(e),this.template=this.templateBindingObserver.bind(e),e.onUnbind(this),kt(this.template)&&kt(e)&&e.hydrationStage!==Fi.hydrated&&!this.view){let i=e.bindingViewBoundaries[this.directive.targetNodeId];if(i){this.view=lo(this.template,i.first,i.last,e),this.bindView(this.view);return}}this.refreshView()}unbind(e){let i=this.view;i!==null&&i.isComposed&&(i.unbind(),i.needsBindOnly=!0)}handleChange(e,i){this.controller.isBound&&(i===this.dataBindingObserver&&(this.data=this.dataBindingObserver.bind(this.controller)),(this.directive.templateBindingDependsOnData||i===this.templateBindingObserver)&&(this.template=this.templateBindingObserver.bind(this.controller)),this.refreshView())}bindView(e){e.isComposed?e.needsBindOnly&&(e.needsBindOnly=!1,e.bind(this.data)):(e.isComposed=!0,e.bind(this.data),e.insertBefore(this.location),e.$fastTemplate=this.template)}refreshView(){let e=this.view,i=this.template;e===null?(this.view=e=mt(i,this.controller),this.view.context.parent=this.controller.source,this.view.context.parentContext=this.controller.context):e.$fastTemplate!==i&&(e.isComposed&&(e.remove(),e.unbind()),this.view=e=mt(i,this.controller),this.view.context.parent=this.controller.source,this.view.context.parentContext=this.controller.context),this.bindView(e)}},ur=class{constructor(e,i,o){this.dataBinding=e,this.templateBinding=i,this.templateBindingDependsOnData=o}createHTML(e){return mi.comment(e(this))}createBehavior(){return new pn(this)}};fe.define(ur);function dg(t){return!!t.element||!!t.tagName}var Zs=new Map,ug={":model":t=>t},Gc=Symbol("RenderInstruction"),Uc="default-view",hg=u`
    &nbsp;
`;function hn(t){return t===void 0?hg:t.template}function pg(t,e,i,o){var r;return ke(t)?hn(dr(e.evaluate(i,o),t)):t instanceof Node?(r=t.$fastTemplate)!==null&&r!==void 0?r:new co(t):t}function fg(t,e){let i=t.evaluate,o=Object.create(Object.getPrototypeOf(t));for(let r of Object.getOwnPropertyNames(t))r!=="evaluate"&&Object.defineProperty(o,r,Object.getOwnPropertyDescriptor(t,r));return Object.defineProperty(o,"evaluate",{configurable:!0,enumerable:!0,value:(r,n)=>pg(i(r,n),e,r,n),writable:!0}),o}function Yc(t,e){let i=[],o=[],{attributes:r,directives:n,content:s,policy:a}=e??{};if(i.push(`<${t}`),r){let l=Object.getOwnPropertyNames(r);for(let d=0,h=l.length;d<h;++d){let p=l[d];d===0?i[0]=`${i[0]} ${p}="`:i.push(`" ${p}="`),o.push(r[p])}i.push('"')}if(n){i[i.length-1]+=" ";for(let l=0,d=n.length;l<d;++l){let h=n[l];i.push(l>0?"":" "),o.push(h)}}if(i[i.length-1]+=">",s&&ne(s.create))o.push(s),i.push(`</${t}>`);else{let l=i.length-1;i[l]=`${i[l]}${s??""}</${t}>`}return Mi.create(i,o,a)}function Xc(t){var e;let i=(e=t.name)!==null&&e!==void 0?e:Uc,o;if(dg(t)){let r=t.tagName;if(!r){let n=Se.getByType(t.element);if(n)r=n.name;else throw new Error("Invalid element for model rendering.")}t.attributes||(t.attributes=ug),o=Yc(r,t)}else o=t.template;return{brand:Gc,type:t.type,name:i,template:o}}function Qc(t){return t&&t.brand===Gc}function mg(t){let e=Zs.get(t.type);e===void 0&&Zs.set(t.type,e=Object.create(null));let i=Qc(t)?t:Xc(t);if(e[i.name]!==void 0){let o=i.type.name||"(anonymous)";se.warn(oe.duplicateRenderInstruction,{type:o,name:i.name})}return e[i.name]=i}function Zc(t,e){let i=Zs.get(t);if(i!==void 0)return i[e??Uc]}function dr(t,e){if(t)return Zc(t.constructor,e)}var kz=Object.freeze({instanceOf:Qc,create:Xc,createElementTemplate:Yc,register:mg,getByType:Zc,getForInstance:dr});var co=class{constructor(e){this.node=e,e.$fastTemplate=this}get context(){return this}bind(e){}unbind(){}insertBefore(e){e.parentNode.insertBefore(this.node,e)}remove(){this.node.parentNode.removeChild(this.node)}create(){return this}hydrate(e,i){return this}};function Vi(t,e){let i;t===void 0?i=ft(n=>n):i=or(t);let o,r=!1;return e===void 0?(r=!0,o=ft((n,s)=>{var a;let l=i.evaluate(n,s);return l instanceof Node?(a=l.$fastTemplate)!==null&&a!==void 0?a:new co(l):hn(dr(l))})):ne(e)?o=pi((n,s)=>{var a;let l=e(n,s);return ke(l)?l=hn(dr(i.evaluate(n,s),l)):l instanceof Node&&(l=(a=l.$fastTemplate)!==null&&a!==void 0?a:new co(l)),l},void 0,!0):ke(e)?(r=!0,o=ft((n,s)=>{var a;let l=i.evaluate(n,s);return l instanceof Node?(a=l.$fastTemplate)!==null&&a!==void 0?a:new co(l):hn(dr(l,e))})):e instanceof et?o=fg(e,i):o=ft((n,s)=>e),new ur(i,o,r)}function Js(t){var e;return t?(e=t.getRootNode().host)===null||e===void 0?void 0:e.nodeName:void 0}function vg(t){return t.nodeType===Node.COMMENT_NODE}function Jc(t,e,i){let o=[],r=[],n=t;for(;n!==null&&n!==e;){if(vg(n)){let s=n.data;if(i.isRepeatViewStartMarker(s))r.push(n);else if(i.isRepeatViewEndMarker(s)){let a=r.pop();if(a===void 0){let l=n.previousSibling===null?"end should never be null.":"repeat start marker not found.";throw new Error(`Error when hydrating inside "${Js(e)}": ${l}`)}if(r.length===0){let l=a.nextSibling,d=n.previousSibling;o.push({start:l,end:d===a?l:d,startMarker:a,endMarker:n})}}}n=n.nextSibling}if(r.length!==0)throw new Error(`Error when hydrating inside "${Js(e)}": repeat end marker not found.`);return o}var ed=Object.freeze({positioning:!1,recycle:!0});function gg(t,e,i,o){t.context.parent=o.source,t.context.parentContext=o.context,t.bind(e[i])}function bg(t,e,i,o){t.context.parent=o.source,t.context.parentContext=o.context,t.context.length=e.length,t.context.index=i,t.bind(e[i])}function yg(t,e){let i=t.parentNode;if(i===null)return;let o=t;for(;o!==null;){let r=o.nextSibling;if(i.removeChild(o),o===e)break;o=r}}var fn=class extends Error{constructor(e,i){super(e),this.propertyBag=i}},mn=class{constructor(e){this.directive=e,this.isBound=!1,this.items=null,this.itemsObserver=null,this.bindView=gg,this.views=[],this.itemsBindingObserver=e.dataBinding.createObserver(this,e),this.templateBindingObserver=e.templateBinding.createObserver(this,e),e.options.positioning&&(this.bindView=bg)}bind(e){this.location=e.targets[this.directive.targetNodeId],this.controller=e,this.isBound=!0,this.items=this.itemsBindingObserver.bind(e),this.template=this.templateBindingObserver.bind(e),this.observeItems(!0),kt(this.template)&&kt(e)&&e.hydrationStage!==Fi.hydrated?this.hydrateViews(this.template):this.refreshAllViews(),e.onUnbind(this)}unbind(){this.isBound=!1,this.itemsObserver!==null&&this.itemsObserver.unsubscribe(this),this.unbindAllViews()}handleChange(e,i){if(this.isBound)if(i===this.itemsBindingObserver)this.items=this.itemsBindingObserver.bind(this.controller),this.observeItems(),this.refreshAllViews();else if(i===this.templateBindingObserver)this.template=this.templateBindingObserver.bind(this.controller),this.refreshAllViews(!0);else if(i[0])i[0].reset?this.refreshAllViews():i[0].sorted?this.updateSortedViews(i):this.updateSplicedViews(i);else return}observeItems(e=!1){if(!this.items){this.items=oo;return}let i=this.itemsObserver,o=this.itemsObserver=T.getNotifier(this.items),r=i!==o;r&&i!==null&&i.unsubscribe(this),(r||e)&&o.subscribe(this)}updateSortedViews(e){let i=this.views;for(let o=0,r=e.length;o<r;++o){let n=e[o].sorted.slice(),s=n.slice().sort((a,l)=>a-l);for(let a=0,l=n.length;a<l;++a){let d=n.find(h=>n[a]===s[h]);if(d!==a){let h=s.splice(d,1);s.splice(a,0,...h);let p=i[a],m=p?p.firstChild:this.location;i[d].remove(),i[d].insertBefore(m);let _=i.splice(d,1);i.splice(a,0,..._)}}}}updateSplicedViews(e){let i=this.views,o=this.bindView,r=this.items,n=this.template,s=this.controller,a=this.directive.options.recycle,l=[],d=0,h=-1,p=-1;for(let m=0,_=e.length;m<_;++m){let y=e[m],A=y.removed,M=0,k=y.index,F=k+y.addedCount,z=i.splice(y.index,A.length);for(;k<F;++k)if(a&&M<z.length){let R=z[M++];i.splice(k,0,R),o(R,r,k,s)}else i.splice(k,0,null),h===-1&&(h=k),p=k;if(M<z.length)for(let R=M,P=z.length;R<P;++R)l.push(z[R])}if(h!==-1){let m=this.location;for(let _=p+1,y=i.length;_<y;++_){let A=i[_];if(A!==null&&A.firstChild){m=A.firstChild;break}}for(let _=p;_>=h;--_){let y=i[_];if(y!==null)y.firstChild&&(m=y.firstChild);else{let A;a&&d<l.length?(A=l[d++],m.previousSibling!==A.lastChild&&A.remove()):A=mt(n,s),i[_]=A,o(A,r,_,s),A.insertBefore(m),A.firstChild&&(m=A.firstChild)}}}for(let m=d,_=l.length;m<_;++m)l[m].dispose();if(this.directive.options.positioning)for(let m=0,_=i.length;m<_;++m){let y=i[m].context;y.length=_,y.index=m}}refreshAllViews(e=!1){let i=this.items,o=this.template,r=this.location,n=this.bindView,s=this.controller,a=i.length,l=this.views,d=l.length;if((a===0||e||!this.directive.options.recycle)&&(Jt.disposeContiguousBatch(l),d=0),d===0){this.views=l=new Array(a);for(let h=0;h<a;++h){let p=mt(o,s);n(p,i,h,s),l[h]=p,p.insertBefore(r)}}else{let h=0;for(;h<a;++h)if(h<d){let m=l[h];if(!m){let _=new XMLSerializer;throw new fn(`View is null or undefined inside "${this.location.getRootNode().host.nodeName}".`,{index:h,hydrationStage:this.controller.hydrationStage,itemsLength:a,viewsState:l.map(y=>y?"hydrated":"empty"),viewTemplateString:_.serializeToString(o.create().fragment),rootNodeContent:_.serializeToString(this.location.getRootNode())})}n(m,i,h,s)}else{let m=mt(o,s);n(m,i,h,s),l.push(m),m.insertBefore(r)}let p=l.splice(h,d-h);for(h=0,a=p.length;h<a;++h)p[h].dispose()}}unbindAllViews(){let e=this.views;for(let i=0,o=e.length;i<o;++i){let r=e[i];if(!r){let n=new XMLSerializer;throw new fn(`View is null or undefined inside "${this.location.getRootNode().host.nodeName}".`,{index:i,hydrationStage:this.controller.hydrationStage,viewsState:e.map(s=>s?"hydrated":"empty"),rootNodeContent:n.serializeToString(this.location.getRootNode())})}r.unbind()}}hydrateViews(e){var i;if(!this.items)return;let o=this.items,r=o.length,n=this.views=new Array(r),s=Oc(),a=this.controller.bindingViewBoundaries[this.directive.targetNodeId],l=Jc((i=a?.first)!==null&&i!==void 0?i:this.location,this.location,s);for(let{startMarker:h,endMarker:p}of l)h.data="",p.data="";let d=Math.min(l.length,r);for(let h=0;h<d;h++){let{start:p,end:m}=l[h],_=lo(e,p,m,this.controller);n[h]=_,this.bindView(_,o,h,this.controller)}for(let h=d;h<r;h++){let p=mt(e,this.controller);n[h]=p,this.bindView(p,o,h,this.controller),p.insertBefore(this.location)}for(let h=r,p=l.length;h<p;h++){let{startMarker:m,endMarker:_}=l[h];yg(m,_)}}},hr=class{createHTML(e){return mi.comment(e(this))}constructor(e,i,o){this.dataBinding=e,this.templateBinding=i,this.options=o,sn.enable()}createBehavior(){return new mn(this)}};fe.define(hr);function B(t,e,i=ed){let o=or(t),r=or(e);return new hr(o,r,Object.assign(Object.assign({},ed),i))}var xg=()=>null;function td(t){return t===void 0?xg:ne(t)?t:()=>t}function v(t,e,i){if(!ne(e)&&!ne(i)){let s=e??null,a=i??null;if(!ne(t)){let l=t?s:a;return()=>l}return(l,d)=>t(l,d)?s:a}let o=ne(t)?t:()=>t,r=td(e),n=td(i);return(s,a)=>o(s,a)?r(s,a):n(s,a)}var Ne=g`
:host{
color:var(--violet-color-text-primary,#181b1a);
font-family:var(--violet-font-family,var(--violet-font-family-body));

--_action-primary-background:var(--violet-color-action-primary-background,#181b1a);
--_action-primary-text:var(--violet-color-action-primary-text,#f4f0ea);
--_action-primary-hover:var(--violet-color-action-primary-hover,#2f383e);
--_action-primary-pressed:var(--violet-color-action-primary-pressed,#262e33);
--_action-secondary-background:var(--violet-color-action-secondary-background,rgba(24,27,26,0.07));
--_action-secondary-text:var(--violet-color-action-secondary-text,#181b1a);
--_action-secondary-border:var(--violet-color-action-secondary-border,transparent);
--_action-secondary-hover:var(--violet-color-action-secondary-hover,rgba(24,27,26,0.11));
--_action-secondary-pressed:var(--violet-color-action-secondary-pressed,rgba(24,27,26,0.15));
--_action-danger-background:var(--violet-color-action-danger-background,#c42a1a);
--_action-danger-text:var(--violet-color-action-danger-text,#ffffff);
--_action-danger-hover:var(--violet-color-action-danger-hover,#ad2416);
--_action-danger-pressed:var(--violet-color-action-danger-pressed,#96200f);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-control:var(--violet-shadow-control,0 0 0 1px rgba(24,27,26,0.05),0 1px 2px rgba(24,27,26,0.10));
--_layer-base:var(--violet-z-index-base,0);
--_layer-raised:var(--violet-z-index-raised,1);
--_layer-sticky:var(--violet-z-index-sticky,10);
--_layer-overlay:var(--violet-z-index-overlay,100);
--_layer-popover:var(--violet-z-index-popover,200);
--_layer-modal:var(--violet-z-index-modal,300);
--_layer-toast:var(--violet-z-index-toast,400);
--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_space-inline-md:var(--violet-space-inline-group,8px);
--_type-body-size:var(--violet-type-body-size,14px);
--_type-body-line:var(--violet-type-body-line,20px);
--_target-size-compact:var(--violet-size-target-compact,24px);
--_target-size-natural:var(--violet-size-target-natural,32px);
--_target-size-comfortable:var(--violet-size-target-comfortable,44px);
--_auto-target-size:var(--_target-size-natural);
--_target-size:var(--violet-target-size,var(--_auto-target-size));
--_control-type-size:var(--violet-control-type-size,var(--_type-body-size));

--_control-body-size:var(--violet-control-body-size,var(--_control-type-size));
--_duration-fast:var(--violet-duration-fast,120ms);
--_duration-base:var(--violet-duration-base,180ms);
--_easing-standard:var(--violet-easing-standard,cubic-bezier(0.2,0,0,1));
}

@media (any-pointer:coarse){
:host{
--_auto-target-size:var(--_target-size-comfortable);
}
}
@media (prefers-reduced-motion:reduce){
:host{
--_duration-fast:0.01ms;
--_duration-base:0.01ms;
}
}
`,O=g`
:host{
color:var(--violet-color-text-primary,#181b1a);
font-family:var(--violet-font-family,var(--violet-font-family-body));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_field-border:var(--violet-color-field-border,#869089);

--_field-border-readonly:var(--violet-color-border-strong,#6b7d6e);
--_field-border-hover:var(--violet-color-field-border-hover,#48534b);
--_field-border-focus:var(--violet-color-field-border-focus,var(--_focus-ring));
--_field-background:var(--violet-color-field-background,#ffffff);
--_field-background-readonly:var(--violet-color-field-background-readonly,var(--_surface-subtle));
--_field-text:var(--violet-color-field-text,var(--violet-color-text-primary,#181b1a));
--_field-placeholder:var(--violet-color-field-placeholder,var(--_text-muted));
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_danger-border:var(--violet-color-field-border-invalid,#c42a1a);
--_danger-text:var(--violet-color-state-danger-text,#c42a1a);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_radius-md:var(--violet-radius-control,8px);
--_radius-lg:var(--violet-radius-floating,12px);
--_radius-round:var(--violet-radius-round,9999px);
--_shadow-control:var(--violet-shadow-control,0 0 0 1px rgba(24,27,26,0.05),0 1px 2px rgba(24,27,26,0.10));
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));






--_shadow-well:var(--violet-shadow-well,inset 0 2px 3px -1px rgba(0,0,0,0.1));
--_field-shadow:inset 0 1px 0 var(--_field-border),var(--_shadow-well);
--_field-shadow-hover:inset 0 1px 0 var(--_field-border-hover),var(--_shadow-well);
--_field-shadow-focus:
0 0 0 calc(var(--violet-size-focus-ring-width,2px) - 1px) var(--_field-border-focus),
0 0 0 4px color-mix(in srgb,var(--_focus-ring) 20%,transparent);
--_layer-base:var(--violet-z-index-base,0);
--_layer-raised:var(--violet-z-index-raised,1);
--_layer-sticky:var(--violet-z-index-sticky,10);
--_layer-overlay:var(--violet-z-index-overlay,100);
--_layer-popover:var(--violet-z-index-popover,200);
--_layer-modal:var(--violet-z-index-modal,300);
--_layer-toast:var(--violet-z-index-toast,400);
--_space-stack-xs:var(--violet-space-stack-tight,4px);
--_space-stack-sm:var(--violet-space-stack-group,8px);
--_space-stack-2xs:calc(var(--_space-stack-xs) / 2);

--_space-field-gap:calc(var(--_space-stack-xs) + var(--_space-stack-2xs));
--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_space-inline-md:var(--violet-space-inline-group,8px);
--_type-label-size:var(--violet-type-label-size,13px);
--_type-label-line:var(--violet-type-label-line,16px);
--_type-label-weight:var(--violet-type-label-weight,500);
--_type-body-size:var(--violet-type-body-size,14px);
--_type-body-line:var(--violet-type-body-line,20px);
--_type-caption-size:var(--violet-type-caption-size,12px);
--_type-caption-line:var(--violet-type-caption-line,16px);
--_type-label-size-compact:calc(var(--_type-label-size) - 1px);
--_type-body-size-compact:calc(var(--_type-body-size) - 1px);
--_type-caption-size-compact:calc(var(--_type-caption-size) - 1px);
--_target-size-compact:var(--violet-size-target-compact,24px);
--_target-size-natural:var(--violet-size-target-natural,32px);
--_target-size-comfortable:var(--violet-size-target-comfortable,44px);
--_auto-target-size:var(--_target-size-natural);
--_target-size:var(--violet-target-size,var(--_auto-target-size));
--_control-label-size:var(--violet-control-label-size,var(--_type-label-size));
--_control-body-size:var(--violet-control-body-size,var(--_type-body-size));
--_control-caption-size:var(--violet-control-caption-size,var(--_type-caption-size));
--_duration-fast:var(--violet-duration-fast,120ms);
--_duration-base:var(--violet-duration-base,180ms);
--_easing-standard:var(--violet-easing-standard,cubic-bezier(0.2,0,0,1));
}

@media (any-pointer:coarse){
:host{
--_auto-target-size:var(--_target-size-comfortable);
}
}
@media (prefers-reduced-motion:reduce){
:host{
--_duration-fast:0.01ms;
--_duration-base:0.01ms;
}
}
`,$=g`
:host{
color:var(--violet-color-text-primary,#181b1a);
font-family:var(--violet-font-family,var(--violet-font-family-body));

--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_surface-hover:var(--violet-color-action-secondary-hover,rgba(24,27,26,0.11));
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_danger-border:var(--violet-color-state-danger-border,transparent);
--_success-border:var(--violet-color-state-success-border,transparent);
--_shadow-control:var(--violet-shadow-control,0 0 0 1px rgba(24,27,26,0.05),0 1px 2px rgba(24,27,26,0.10));
--_shadow-card:var(--violet-shadow-card,0 0 0 1px rgba(24,27,26,0.06),0 1px 2px rgba(24,27,26,0.06),0 4px 10px -2px rgba(24,27,26,0.06));
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_layer-base:var(--violet-z-index-base,0);
--_layer-raised:var(--violet-z-index-raised,1);
--_layer-sticky:var(--violet-z-index-sticky,10);
--_layer-overlay:var(--violet-z-index-overlay,100);
--_layer-popover:var(--violet-z-index-popover,200);
--_layer-modal:var(--violet-z-index-modal,300);
--_layer-toast:var(--violet-z-index-toast,400);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_radius-sm:var(--violet-radius-inset,4px);
--_radius-md:var(--violet-radius-control,8px);
--_radius-lg:var(--violet-radius-floating,12px);
--_radius-round:var(--violet-radius-round,9999px);
--_space-stack-xs:var(--violet-space-stack-tight,4px);
--_space-stack-sm:var(--violet-space-stack-group,8px);
--_space-stack-2xs:calc(var(--_space-stack-xs) / 2);
--_space-sm:var(--violet-space-inline-group,8px);
--_space-md:var(--violet-space-layout-panel,12px);
--_space-lg:var(--violet-space-layout-page,24px);
--_body-size:var(--violet-type-body-size,14px);
--_body-line:var(--violet-type-body-line,20px);
--_type-label-weight:var(--violet-type-label-weight,500);
--_caption-size:var(--violet-type-caption-size,12px);
--_caption-line:var(--violet-type-caption-line,16px);
--_meta-size:var(--violet-type-caption-size,12px);
--_duration-fast:var(--violet-duration-fast,120ms);
--_duration-base:var(--violet-duration-base,180ms);
--_easing-standard:var(--violet-easing-standard,cubic-bezier(0.2,0,0,1));
}
@media (prefers-reduced-motion:reduce){
:host{
--_duration-fast:0.01ms;
--_duration-base:0.01ms;
}
}
`;var wg=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},_g=g`
    ${$}

:host{
display:block;
}


.root{
display:block;
border-radius:var(--_radius-lg);
background:var(--_surface-card);
box-shadow:var(--_shadow-control);
overflow:clip;
}

@media (forced-colors:active){
.root{
outline:1px solid ButtonText;
outline-offset:-1px;
}
}
`,Cg=u`
    <div class="root" part="root" @keydown="${(t,e)=>t.handleKeydown(e.event)}">
        <slot
            @slotchange="${t=>t.handleSlotChange()}"
            @change="${(t,e)=>t.handleItemChange(e.event)}"
        ></slot>
    </div>
`,uo=class extends b{constructor(){super(),this.slottedItems=[],this.expandMode="multi"}connectedCallback(){super.connectedCallback(),this.syncItems()}handleSlotChange(){let e=this.shadowRoot?.querySelector("slot");this.slottedItems=e?.assignedElements({flatten:!0})??[],this.syncItems()}handleItemChange(e){let i=e.target;if(this.expandMode!=="single"||!(e instanceof CustomEvent)||e.detail?.expanded!==!0||!this.items.includes(i))return!0;for(let o of this.items)o!==i&&o.expanded&&(o.expanded=!1,o.$emit("change",{expanded:!1}));return!0}handleKeydown(e){let i=e.composedPath().find(n=>n instanceof HTMLElement&&n.tagName.toLowerCase()==="violet-accordion-item");if(!i)return!0;let o=this.items.filter(n=>!n.disabled),r=o.indexOf(i);if(r<0)return!0;switch(e.key){case"ArrowDown":case"ArrowRight":return e.preventDefault(),o[(r+1)%o.length]?.focusTrigger(),!1;case"ArrowUp":case"ArrowLeft":return e.preventDefault(),o[(r-1+o.length)%o.length]?.focusTrigger(),!1;case"Home":return e.preventDefault(),o[0]?.focusTrigger(),!1;case"End":return e.preventDefault(),o.at(-1)?.focusTrigger(),!1}return!0}get items(){return Array.from(this.querySelectorAll("violet-accordion-item")).filter(e=>e.closest("violet-accordion")===this)}syncItems(){let e=this.items;this.expandMode==="single"&&e.filter(o=>o.expanded).slice(1).forEach(o=>{o.expanded=!1})}};wg([f],uo.prototype,"slottedItems",void 0);c({attribute:"expand-mode"})(uo.prototype,"expandMode");var id={name:"violet-accordion",template:Cg,styles:_g};var od=0,kg=g`
    ${$}

:host{
display:block;

--_target-size-natural:var(--violet-size-target-natural,32px);
--_target-size-comfortable:var(--violet-size-target-comfortable,44px);
--_auto-target-size:var(--_target-size-natural);
--_target-size:var(--violet-target-size,var(--_auto-target-size));
--_control-body-size:var(--violet-control-body-size,var(--_body-size));
--_accordion-item-border-width:var(--violet-accordion-item-border-width,1px);
--_accordion-item-border-color:var(--violet-accordion-item-border-color,var(--_border-subtle));
--_accordion-item-background:var(--violet-accordion-item-background,transparent);
--_accordion-item-background-hover:var(--violet-accordion-item-background-hover,var(--_surface-subtle));
--_accordion-item-background-expanded:var(--violet-accordion-item-background-expanded,transparent);
--_accordion-item-padding-inline:var(--violet-accordion-item-padding-inline,var(--_space-md));

--_accordion-item-padding-block:var(
--violet-accordion-item-padding-block,
calc((var(--_target-size) + var(--_space-sm) - var(--_body-line)) / 2)
);
--_accordion-item-gap:var(--violet-accordion-item-gap,var(--_space-sm));
}


.item{
border-block-start:var(--_accordion-item-border-width) solid var(--_accordion-item-border-color);
background:var(--_accordion-item-background);
overflow:clip;
}

:host(:first-of-type) .item{
border-block-start-width:0;
}

.heading{
margin:0;
}

.trigger{
box-sizing:border-box;
display:flex;
align-items:center;
justify-content:space-between;
gap:var(--_accordion-item-gap);
inline-size:100%;
min-block-size:var(--_target-size);
padding:var(--_accordion-item-padding-block) var(--_accordion-item-padding-inline);
border:0;
background:transparent;
color:inherit;
cursor:pointer;
font:inherit;
text-align:start;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard);
}

.trigger:hover{
background:var(--_accordion-item-background-hover);
}

.trigger:focus-visible{
outline:none;
box-shadow:inset 0 0 0 2px var(--_focus-ring);
}

:host([expanded]) .trigger{
background:var(--_accordion-item-background-expanded);
}

:host([disabled]) .trigger{
color:var(--_text-muted);
cursor:not-allowed;
opacity:0.7;
}

.heading-content{
min-inline-size:0;
font-size:var(--_control-body-size);
font-weight:var(--_type-label-weight);
line-height:var(--_body-line);
}

.indicator{
inline-size:0.4375rem;
block-size:0.4375rem;
flex:0 0 auto;
margin-inline-end:2px;

border-right:1.5px solid currentColor;
border-bottom:1.5px solid currentColor;
color:var(--_text-muted);
transform:rotate(45deg);
transition:transform var(--_duration-fast) var(--_easing-standard);
}

:host([expanded]) .indicator{
transform:rotate(225deg);
}

.panel{
background:var(--_accordion-item-background-expanded);
}

.panel[hidden]{
display:none;
}

.panel-content{
padding:0 var(--_accordion-item-padding-inline) var(--_space-md);
color:var(--_text-secondary);
font-size:var(--_control-body-size);
line-height:var(--_body-line);
}

@media (any-pointer:coarse){
:host{
--_auto-target-size:var(--_target-size-comfortable);
}
}

@media (forced-colors:active){
.item{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
}

.trigger:focus-visible{
box-shadow:inset 0 0 0 2px Highlight;
}
}
`,Sg=u`
    <div class="item" part="item">
        <div class="heading" part="heading" role="heading" aria-level="${t=>t.headingLevel}">
            <button
                class="trigger"
                part="trigger"
                id="${t=>t.buttonId}"
                type="button"
                ?disabled="${t=>t.disabled}"
                aria-expanded="${t=>String(t.expanded)}"
                aria-controls="${t=>t.panelId}"
                @click="${t=>t.handleTriggerClick()}"
            >
                <span class="heading-content" part="heading-content">
                    <slot name="heading"></slot>
                </span>
                <span class="indicator" part="indicator" aria-hidden="true"></span>
            </button>
        </div>
        <div
            class="panel"
            part="panel"
            id="${t=>t.panelId}"
            role="region"
            aria-labelledby="${t=>t.buttonId}"
            ?hidden="${t=>!t.expanded}"
        >
            <div class="panel-content" part="panel-content">
                <slot></slot>
            </div>
        </div>
    </div>
`,Oi=class extends b{constructor(){super();let e=od;od+=1,this.expanded=!1,this.disabled=!1,this.headingLevel=3,this.panelId=`violet-accordion-panel-${e}`,this.buttonId=`violet-accordion-button-${e}`}focusTrigger(){this.triggerElement?.focus()}handleTriggerClick(){this.disabled||(this.expanded=!this.expanded,this.$emit("change",{expanded:this.expanded}))}get triggerElement(){return this.shadowRoot?.querySelector(".trigger")??null}};c({mode:"boolean"})(Oi.prototype,"expanded");c({mode:"boolean"})(Oi.prototype,"disabled");c({attribute:"heading-level",converter:{fromView:t=>{let e=Number.parseInt(t,10);return Number.isFinite(e)&&e>=1&&e<=6?e:3},toView:t=>String(t)}})(Oi.prototype,"headingLevel");var rd={name:"violet-accordion-item",template:Sg,styles:kg,shadowOptions:{delegatesFocus:!0}};var vn=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},zg=g`
    ${$}

:host{
display:block;
color:var(--_text-primary);
--_alert-radius:var(--violet-alert-radius,var(--_radius-lg));
--_alert-padding:var(--violet-alert-padding,var(--_space-md));
--_alert-gap:var(--violet-alert-gap,var(--_space-sm));
--_alert-icon-size:var(--violet-alert-icon-size,1rem);
--_alert-title-size:var(--violet-alert-title-size,var(--_body-size));
--_alert-title-line:var(--violet-alert-title-line,var(--_body-line));
--_alert-body-size:var(--violet-alert-body-size,var(--_body-size));
--_alert-body-line:var(--violet-alert-body-line,var(--_body-line));
--_alert-meta-size:var(--violet-alert-meta-size,var(--_caption-size));

--_alert-border:var(--violet-alert-border,transparent);
--_alert-surface:var(--violet-alert-surface,var(--_surface-subtle));
--_alert-emphasis:var(--violet-alert-emphasis,var(--_text-secondary));
--_alert-shadow:var(--violet-alert-shadow,none);
}

:host([tone="info"]){
--_alert-emphasis:var(--_text-secondary);
}

:host([tone="success"]){
--_alert-surface:var(--violet-color-state-success-background,#dfeae3);
--_alert-border:var(--violet-color-state-success-border,transparent);
--_alert-emphasis:var(--violet-color-state-success-text,#2c5e4b);
}

:host([tone="warning"]){
--_alert-surface:var(--violet-color-state-warning-background,#f3e8d2);
--_alert-border:var(--violet-color-state-warning-border,transparent);
--_alert-emphasis:var(--violet-color-state-warning-text,#92400E);
}

:host([tone="danger"]){
--_alert-surface:var(--violet-color-state-danger-background,#f7e4df);
--_alert-border:var(--violet-color-state-danger-border,transparent);
--_alert-emphasis:var(--violet-color-state-danger-text,#c42a1a);
}

.frame{
--violet-card-radius:var(--_alert-radius);
--violet-card-padding:var(--_alert-padding);
--violet-card-background:var(--_alert-surface);
--violet-card-border-color:var(--_alert-border);
--violet-card-shadow:var(--_alert-shadow);
}

.layout{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:start;
gap:var(--_alert-gap);
}


.leading{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_alert-icon-size);
block-size:var(--_alert-title-line);
color:var(--_alert-emphasis);
flex:0 0 auto;
}

.leading[hidden]{
display:none;
}

.leading ::slotted(violet-icon){
--violet-icon-size:var(--_alert-icon-size);
color:currentColor;
}

.icon-slot{
display:contents;
}

.body{
display:grid;
gap:var(--_space-stack-2xs);
min-inline-size:0;
font-size:var(--_alert-body-size);
line-height:var(--_alert-body-line);
}

.copy{
display:grid;
gap:var(--_space-stack-2xs);
min-inline-size:0;
}

.title{
margin:0;
color:var(--_alert-emphasis);
font-size:var(--_alert-title-size);
line-height:var(--_alert-title-line);
font-weight:500;
}

.title[hidden]{
display:none;
}

.content{
display:grid;
gap:var(--_space-stack-2xs);
color:var(--_text-primary);
}

.content slot::slotted(*){
margin:0;
}

.actions{
display:flex;
flex-wrap:wrap;
align-items:center;
gap:var(--_space-sm);
margin-block-start:var(--_space-stack-xs);
}

.actions[hidden]{
display:none;
}

.actions slot::slotted(*){
margin:0;
}


.dismiss{
flex:0 0 auto;
margin-block-start:calc((var(--_alert-title-line) - var(--violet-size-target-natural,32px)) / 2);
margin-inline-end:calc(var(--_space-stack-xs) * -1);
color:var(--_alert-emphasis);
}

.dismiss[hidden]{
display:none;
}

@media (max-width:480px){
.layout{
grid-template-columns:auto minmax(0,1fr);
}

.actions[data-single-action] slot::slotted(*){
flex:1 1 100%;
inline-size:100%;
}

.dismiss{
grid-column:2;
justify-self:end;
margin-block-start:0;
}
}

@media (forced-colors:active){
.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:CanvasText;
}





.layout{
forced-color-adjust:none;
}

.title,
.content{
color:CanvasText;
}

.leading{
color:ButtonText;
}

slot{
forced-color-adjust:auto;
}
}
`,Eg=u`
    <violet-card class="frame" part="root" appearance="outline" padding="medium">
        <div class="layout" part="layout">
            <span class="leading" part="icon" ?hidden="${t=>!t.showLeading}">
                <slot class="icon-slot" name="icon" @slotchange="${t=>t.handleIconSlotChange()}"></slot>
                ${t=>t.hasIcon?u``:t.defaultIconTemplate}
            </span>

            <div class="body" part="body">
                <div
                    class="copy"
                    part="copy"
                    role="${t=>t.liveRegionRole||null}"
                    aria-live="${t=>t.liveRegionPoliteness||null}"
                >
                    <p class="title" part="title" ?hidden="${t=>!t.hasTitle}">
                        <slot name="title" @slotchange="${t=>t.handleTitleSlotChange()}"></slot>
                    </p>
                    <div class="content" part="content">
                        <slot></slot>
                    </div>
                </div>
                <div
                    class="actions"
                    part="actions"
                    ?hidden="${t=>!t.hasActions}"
                    ?data-single-action="${t=>t.hasSingleAction}"
                >
                    <slot name="actions" @slotchange="${t=>t.handleActionsSlotChange()}"></slot>
                </div>
            </div>

            <violet-icon-button
                class="dismiss"
                part="dismiss-button"
                appearance="transparent"
                label="Dismiss alert"
                ?hidden="${t=>!t.dismissible}"
                @click="${t=>t.handleDismiss()}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
    </violet-card>
`,gt=class extends b{constructor(){super(),this.hasTitle=!1,this.hasActions=!1,this.hasSingleAction=!1,this.hasIcon=!1,this.tone="default",this.announcement="off",this.dismissible=!1}connectedCallback(){Ke(),pt(),ze(),Zt(),super.connectedCallback(),this.handleTitleSlotChange(),this.handleActionsSlotChange(),this.handleIconSlotChange()}get showLeading(){return this.hasIcon||this.tone==="success"||this.tone==="warning"||this.tone==="danger"}get liveRegionRole(){return this.announcement==="assertive"?"alert":this.announcement==="polite"?"status":null}get liveRegionPoliteness(){return this.announcement==="assertive"?"assertive":this.announcement==="polite"?"polite":null}get defaultIconTemplate(){return this.tone==="success"?u`<violet-icon icon="system/checkmark" decorative></violet-icon>`:this.tone==="danger"?u`<violet-icon icon="system/dismiss" decorative></violet-icon>`:this.tone==="warning"?u`<violet-icon icon="system/warning" decorative></violet-icon>`:u``}handleTitleSlotChange(){this.hasTitle=this.#e('slot[name="title"]')}handleActionsSlotChange(){let i=(this.shadowRoot?.querySelector('slot[name="actions"]')?.assignedNodes({flatten:!0})??[]).filter(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():o.nodeType===Node.ELEMENT_NODE);this.hasActions=i.length>0,this.hasSingleAction=i.length===1&&i[0]?.nodeType===Node.ELEMENT_NODE}handleIconSlotChange(){this.hasIcon=this.#e('slot[name="icon"]')}handleDismiss(){this.$emit("dismiss")}#e(e){return(this.shadowRoot?.querySelector(e)?.assignedNodes({flatten:!0})??[]).some(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():!0)}};vn([f],gt.prototype,"hasTitle",void 0);vn([f],gt.prototype,"hasActions",void 0);vn([f],gt.prototype,"hasSingleAction",void 0);vn([f],gt.prototype,"hasIcon",void 0);c(gt.prototype,"tone");c(gt.prototype,"announcement");c({mode:"boolean"})(gt.prototype,"dismissible");var nd={name:"violet-alert",template:Eg,styles:zg,shadowOptions:{delegatesFocus:!0}};var Tg=g`
    ${$}

:host{
display:inline-flex;

--_badge-bg:color-mix(in srgb,var(--_text-primary) 8%,transparent);
--_badge-text:var(--_text-secondary);
--_badge-padding-inline:var(--_space-md);
--_badge-min-block:1.25rem;
--_badge-font-size:var(--_caption-size);
--_badge-line-height:var(--_caption-line);
}

:host([size="sm"]){
--_badge-padding-inline:var(--_space-sm);
--_badge-min-block:1.125rem;
}

:host([size="md"]){
--_badge-padding-inline:var(--_space-md);
--_badge-min-block:1.25rem;
}

:host([size="lg"]){
--_badge-padding-inline:var(--_space-lg);
--_badge-min-block:1.5rem;
--_badge-font-size:var(--_body-size);
--_badge-line-height:var(--_body-line);
}

:host([color="accent"]){
--_badge-bg:var(--violet-color-accent-background,#dfecf4);
--_badge-text:var(--violet-color-accent-text,#1b5f80);
}

:host([color="success"]){
--_badge-bg:var(--violet-color-state-success-background,#dfeae3);
--_badge-text:var(--violet-color-state-success-text,#2c5e4b);
}

:host([color="warning"]){
--_badge-bg:var(--violet-color-state-warning-background,#f3e8d2);
--_badge-text:var(--violet-color-state-warning-text,#92400E);
}

:host([color="danger"]){
--_badge-bg:var(--violet-color-state-danger-background,#f7e4df);
--_badge-text:var(--violet-color-state-danger-text,#c42a1a);
}

.badge{
box-sizing:border-box;
display:inline-flex;
align-items:center;
justify-content:center;
gap:var(--_space-sm);
min-block-size:var(--_badge-min-block);
min-inline-size:var(--_badge-min-block);
padding-inline:var(--_badge-padding-inline);
border:1px solid transparent;
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_badge-bg);
color:var(--_badge-text);
font-size:var(--_badge-font-size);
font-weight:var(--_type-label-weight);
line-height:var(--_badge-line-height);
white-space:nowrap;
}


:host([appearance="outline"]) .badge{
background:transparent;
border-color:color-mix(in srgb,currentColor 45%,transparent);
}

:host([appearance="subtle"]) .badge{
background:color-mix(in srgb,var(--_badge-bg) 65%,transparent);
}

.content{
display:inline-flex;
align-items:center;
}

.content::slotted(*){
margin:0;
}

violet-icon{
--violet-icon-size:0.9em;
}


@media (forced-colors:active){
.badge,
:host([appearance]) .badge{
forced-color-adjust:none;
background:Canvas;
color:CanvasText;
border-color:ButtonText;
}
}
`,Ig=u`
    <span class="badge" part="badge" aria-hidden="${t=>t.decorative?"true":"false"}">
        ${v(t=>!!t.icon,u`
                <violet-icon icon="${t=>t.icon}" decorative="true" part="icon"></violet-icon>
            `)}
        <span class="content" part="content">
            <slot></slot>
        </span>
    </span>
`,zt=class extends b{constructor(){super(),this.label="",this.appearance="filled",this.color="neutral",this.size="md",this.decorative=!1,this.icon=""}connectedCallback(){super.connectedCallback(),this.syncAccessibilityState()}decorativeChanged(){this.syncAccessibilityState()}labelChanged(){this.syncAccessibilityState()}syncAccessibilityState(){if(this.decorative){this.setAttribute("aria-hidden","true"),this.removeAttribute("aria-label"),this.removeAttribute("role");return}this.removeAttribute("aria-hidden");let e=(this.label??"").trim();if(e){this.setAttribute("role","img"),this.setAttribute("aria-label",e);return}this.removeAttribute("role"),this.removeAttribute("aria-label")}};c(zt.prototype,"appearance");c(zt.prototype,"color");c(zt.prototype,"size");c({mode:"boolean"})(zt.prototype,"decorative");c(zt.prototype,"icon");c(zt.prototype,"label");var sd={name:"violet-badge",template:Ig,styles:Tg};var $g=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Ag=g`
    ${$}

:host{
display:block;
}

.nav{
display:block;
}

.list{
display:flex;
flex-wrap:wrap;
align-items:center;
gap:0;
margin:0;
padding:0;
list-style:none;
}
`,Rg=u`
    <nav class="nav" part="nav" aria-label="${t=>t.label||"Breadcrumb"}">
        <div class="list" part="list" role="list">
            <slot @slotchange="${t=>t.handleSlotChange()}"></slot>
        </div>
    </nav>
`,ho=class extends b{constructor(){super(),this.items=[]}connectedCallback(){super.connectedCallback(),this.#o(),this.handleSlotChange()}handleSlotChange(){this.items=this.#e(),this.#t()}labelChanged(){this.#o()}#e(){return Array.from(this.querySelectorAll("violet-breadcrumb-item")).filter(e=>e.closest("violet-breadcrumb")===this)}#t(){let e=this.items.filter(o=>o.current),i=e[e.length-1]??this.items[this.items.length-1]??null;this.items.forEach(o=>{o.current=o===i})}#o(){this.ariaLabel=this.label||"Breadcrumb"}};$g([f],ho.prototype,"items",void 0);c(ho.prototype,"label");var ad={name:"violet-breadcrumb",template:Rg,styles:Ag};var Dg=new Set(["http:","https:","mailto:"]),Fg="http://violet.invalid/";function gn(t){if(!t)return!1;try{return Dg.has(new URL(t,Fg).protocol)}catch{return!1}}var Mg=g`
    ${$}

:host{
display:inline-flex;
align-items:center;
gap:0;
color:var(--_text-secondary);
font-size:var(--_caption-size);
line-height:var(--_caption-line);
}

.link,
.label,
.current{
display:inline-flex;
align-items:center;
min-inline-size:0;
color:inherit;
font:inherit;
text-decoration:none;
}

.link{
border-radius:var(--_radius-sm);
transition:
color var(--_duration-fast) var(--_easing-standard),
background-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard);
}

.link:hover{
color:var(--_text-primary);
background:var(--_surface-hover);
}

.link:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}

.current{
color:var(--_text-primary);
font-weight:500;
}

.separator{
color:var(--_text-muted);
margin-inline:var(--_space-stack-2xs);
}

:host([current]) .separator{
display:none;
}
`,Vg=u`
    ${t=>t.current?u`
                  <span class="current" part="current" aria-current="page">
                      <slot></slot>
                  </span>
              `:gn(t.href)?u`
                    <a class="link" part="link" href="${e=>e.href}">
                        <slot></slot>
                    </a>
                `:u`
                  <span class="label" part="label">
                      <slot></slot>
                  </span>
              `}
    <span class="separator" part="separator" aria-hidden="true">
        <slot name="separator">/</slot>
    </span>
`,po=class extends b{#e;constructor(){super(),this.#e=this.attachInternals(),this.href="",this.current=!1}connectedCallback(){super.connectedCallback(),this.#t()}currentChanged(){this.#t()}#t(){this.#e.role="listitem",this.#e.ariaCurrent=this.current?"page":null,this.$fastController.isConnected&&(this.setAttribute("role","listitem"),this.current?this.setAttribute("aria-current","page"):this.removeAttribute("aria-current"))}};c(po.prototype,"href");c({mode:"boolean"})(po.prototype,"current");var ld={name:"violet-breadcrumb-item",template:Vg,styles:Mg};var Og=g`
    ${Ne}

:host{
display:inline-flex;
vertical-align:middle;
--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_space-stack-sm:var(--violet-space-stack-group,8px);
}

.control{
box-sizing:border-box;
display:inline-flex;
align-items:center;
justify-content:center;

align-self:flex-start;
inline-size:100%;
min-block-size:var(--_target-size);
min-inline-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));

padding-block:max(0px,calc((var(--_target-size) - var(--_type-body-line)) / 2 - 1px));
border:thin solid transparent;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
box-shadow:none;
cursor:pointer;
font-family:inherit;
font-size:var(--_control-type-size);
line-height:var(--_type-body-line);
font-weight:500;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:calc(var(--_space-inline-sm) / 2);
}


.control[data-appearance="primary"]{
background:var(--_action-primary-background);
color:var(--_action-primary-text);
box-shadow:var(--_shadow-control);
}

.control[data-appearance="primary"]:hover{
background:var(--_action-primary-hover);
}

.control[data-appearance="primary"]:active{
background:var(--_action-primary-pressed);
box-shadow:none;
}

.control[data-appearance="secondary"]{
background:var(--_action-secondary-background);
color:var(--_action-secondary-text);
border-color:var(--_action-secondary-border);
}

.control[data-appearance="secondary"]:hover{
background:var(--_action-secondary-hover);
}

.control[data-appearance="secondary"]:active{
background:var(--_action-secondary-pressed);
}


.control[data-appearance="quiet"]{
color:var(--_text-secondary);
background:transparent;
}

.control[data-appearance="quiet"]:hover{
background:var(--_action-secondary-background);
}

.control[data-appearance="quiet"]:active{
background:var(--_action-secondary-pressed);
}

.control[data-appearance="danger"]{
background:var(--_action-danger-background);
color:var(--_action-danger-text);
box-shadow:var(--_shadow-control);
}

.control[data-appearance="danger"]:hover{
background:var(--_action-danger-hover);
}

.control[data-appearance="danger"]:active{
background:var(--_action-danger-pressed);
box-shadow:none;
}

.control[disabled]{
opacity:0.5;
cursor:not-allowed;
box-shadow:none;
}

.label{
display:inline-flex;
align-items:center;
text-align:center;
}

slot[name="before"],
slot[name="after"]{
display:inline-flex;
align-items:center;
flex:0 0 auto;
}

::slotted([slot="before"]){
margin-inline-end:var(--_space-inline-sm);
}

::slotted([slot="after"]){
margin-inline-start:var(--_space-inline-sm);
}

.control[data-appearance="transparent"]{
color:var(--_text-secondary);
background:transparent;
}

.control[data-appearance="transparent"]:hover{
background:var(--_action-secondary-background);
}

.control[data-appearance="transparent"]:active{
background:var(--_action-secondary-pressed);
}
`,Pg=u`
    <button
        class="control"
        part="control"
        type="${t=>t.type}"
        data-appearance="${t=>t.appearance}"
        ?disabled="${t=>t.disabled}"
        aria-label="${t=>t.ariaLabel||null}"
        aria-description="${t=>t.ariaDescription||null}"
        aria-expanded="${t=>t.ariaExpanded}"
        aria-haspopup="${t=>t.ariaHasPopup}"
        aria-keyshortcuts="${t=>t.ariaKeyShortcuts}"
        aria-pressed="${t=>t.ariaPressed}"
    >
        <slot name="before" part="before"></slot>
        <span class="label" part="label"><slot></slot></span>
        <slot name="after" part="after"></slot>
    </button>
`,Lg={"aria-labelledby":"ariaLabelledby","aria-describedby":"ariaDescribedby","aria-errormessage":"ariaErrormessage","aria-controls":"ariaControls"},Bg={"aria-labelledby":"ariaLabelledByElements","aria-describedby":"ariaDescribedByElements","aria-errormessage":"ariaErrorMessageElements","aria-controls":"ariaControlsElements"},Ee=class extends b{constructor(){super(),this.appearance="primary",this.type="button",this.disabled=!1,this.ariaLabel=""}connectedCallback(){super.connectedCallback(),this.#e("aria-labelledby",this.ariaLabelledby),this.#e("aria-describedby",this.ariaDescribedby),this.#e("aria-errormessage",this.ariaErrormessage),this.#e("aria-controls",this.ariaControls)}ariaLabelledbyChanged(e,i){this.#e("aria-labelledby",i)}ariaDescribedbyChanged(e,i){this.#e("aria-describedby",i)}ariaErrormessageChanged(e,i){this.#e("aria-errormessage",i)}ariaControlsChanged(e,i){this.#e("aria-controls",i)}ariaExpandedChanged(e,i){this.#t("aria-expanded",i)}ariaHasPopupChanged(e,i){this.#t("aria-haspopup",i)}ariaKeyShortcutsChanged(e,i){this.#t("aria-keyshortcuts",i)}ariaPressedChanged(e,i){this.#t("aria-pressed",i)}#e(e,i,o=!1){let r=this.shadowRoot?.querySelector("button");if(!r)return;let n=this.getRootNode(),s=(i??"").split(/\s+/).filter(Boolean),a=n instanceof Document||n instanceof ShadowRoot?s.map(l=>n.getElementById(l)).filter(l=>l!==null):[];r[Bg[e]]=a.length>0?a:null,!o&&a.length<s.length&&V.enqueue(()=>{this[Lg[e]]===i&&this.#e(e,i,!0)})}#t(e,i){let o=this.shadowRoot?.querySelector("button");o&&(i==null?o.removeAttribute(e):o.setAttribute(e,i))}};c(Ee.prototype,"appearance");c(Ee.prototype,"type");c({mode:"boolean"})(Ee.prototype,"disabled");f(Ee.prototype,"ariaLabel");c({attribute:"aria-labelledby"})(Ee.prototype,"ariaLabelledby");c({attribute:"aria-describedby"})(Ee.prototype,"ariaDescribedby");c({attribute:"aria-errormessage"})(Ee.prototype,"ariaErrormessage");c({attribute:"aria-controls"})(Ee.prototype,"ariaControls");c({attribute:"aria-description"})(Ee.prototype,"ariaDescription");c({attribute:"aria-expanded"})(Ee.prototype,"ariaExpanded");c({attribute:"aria-haspopup"})(Ee.prototype,"ariaHasPopup");c({attribute:"aria-keyshortcuts"})(Ee.prototype,"ariaKeyShortcuts");c({attribute:"aria-pressed"})(Ee.prototype,"ariaPressed");var cd={name:"violet-button",template:Pg,styles:Og,shadowOptions:{delegatesFocus:!0}};function ei(t,e,i){return new Date(t,e,i,12,0,0,0)}function He(t){if(!t)return null;let e=/^(\d{4})-(\d{2})-(\d{2})$/.exec(t.trim());if(!e)return null;let i=Number(e[1]),o=Number(e[2]),r=Number(e[3]),n=ei(i,o-1,r);return Number.isNaN(n.getTime())||n.getFullYear()!==i||n.getMonth()!==o-1||n.getDate()!==r?null:n}function bi(t){let e=t.getFullYear(),i=String(t.getMonth()+1).padStart(2,"0"),o=String(t.getDate()).padStart(2,"0");return`${e}-${i}-${o}`}function Et(t,e){let i=ei(t.getFullYear(),t.getMonth(),t.getDate());return i.setDate(i.getDate()+e),ei(i.getFullYear(),i.getMonth(),i.getDate())}function fo(t,e){let i=t.getFullYear(),o=t.getMonth(),r=ei(i,o+e,1),n=Math.min(t.getDate(),Hg(r.getFullYear(),r.getMonth()));return ei(r.getFullYear(),r.getMonth(),n)}function ea(t,e){return fo(t,e*12)}function Ng(t){return ei(t.getFullYear(),t.getMonth(),1)}function Hg(t,e){return ei(t,e+1,0).getDate()}function dd(t,e,i){let o=bi(t);return e&&o<e?He(e)??t:i&&o>i?He(i)??t:t}function ud(t,e){return t.localeCompare(e)}function hd(t,e){if(typeof e=="number"&&e>=0&&e<=6)return e;try{let o=new Intl.Locale(t||"en-US").getWeekInfo?.();if(o&&typeof o.firstDay=="number")return o.firstDay%7}catch{}return 0}function pd(t,e){let i=new Intl.DateTimeFormat(t||void 0,{weekday:"short"}),o=new Intl.DateTimeFormat(t||void 0,{weekday:"long"}),r=ei(2026,0,4);return Array.from({length:7},(n,s)=>{let a=Et(r,(e+s)%7);return{short:i.format(a),long:o.format(a)}})}function fd(t,e){return new Intl.DateTimeFormat(t||void 0,{month:"long",year:"numeric"}).format(e)}function pr(t,e){let i=He(e);return i?new Intl.DateTimeFormat(t||void 0,{dateStyle:"medium"}).format(i):e}function md(t){let{locale:e,monthDate:i,weekStartDay:o,value:r="",start:n="",end:s="",focused:a="",min:l="",max:d="",disabledDate:h=null}=t,p=Ng(i),m=(p.getDay()-o+7)%7,_=Et(p,-m),y=bi(ei(new Date().getFullYear(),new Date().getMonth(),new Date().getDate()));return Array.from({length:6},(A,M)=>Array.from({length:7},(k,F)=>{let z=Et(_,M*7+F),R=bi(z),P=!!(l&&R<l||d&&R>d||h?.(R)),L=!!(n&&s&&R>=n&&R<=s),j=r===R||n===R||s===R;return{iso:R,label:new Intl.DateTimeFormat(e||void 0,{day:"numeric"}).format(z),day:z.getDate(),currentMonth:z.getMonth()===i.getMonth(),disabled:P,selected:j,rangeStart:n===R,rangeEnd:s===R,inRange:L,today:y===R,tabIndex:a?a===R?0:-1:r===R?0:-1}}))}function ta(t){if(!t)return null;let e=/^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(t.trim());if(!e)return null;let i=Number(e[1]),o=Number(e[2]),r=Number(e[3]??"0");return i>23||o>59||r>59?null:{hour:i,minute:o,second:r}}function Me(t){return getComputedStyle(t).direction==="rtl"}function ye(t,e){return t!=="ArrowLeft"&&t!=="ArrowRight"||!Me(e)?t:t==="ArrowLeft"?"ArrowRight":"ArrowLeft"}function bn(t,e){if(t.key!=="ArrowLeft"&&t.key!=="ArrowRight"||t.altKey||t.ctrlKey||t.metaKey||e.disabled||e.step==="any"||!Me(e))return!1;t.preventDefault();let i=e.value;return ye(t.key,e)==="ArrowRight"?e.stepUp():e.stepDown(),e.value!==i&&(e.dispatchEvent(new Event("input",{bubbles:!0,composed:!0})),e.dispatchEvent(new Event("change",{bubbles:!0}))),!0}var ia=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},jg=g`
    ${$}

:host{
display:grid;
inline-size:min(100%,var(--violet-calendar-inline-size,18rem));
color:var(--_text-primary);
--_calendar-radius:var(--_radius-lg);
--_calendar-background:var(--violet-calendar-background,var(--_surface-card));
--_calendar-shadow:var(--violet-calendar-shadow,var(--_shadow-card));
--_calendar-cell-size:clamp(2rem,6vw,2.25rem);
--_calendar-accent:var(--violet-color-control-selected-foreground,#1b5f80);
--_calendar-accent-soft:color-mix(in srgb,var(--_calendar-accent) 16%,transparent);
--_calendar-selected-background:var(--violet-color-control-selected-background,#c0daeb);
--_calendar-selected-border:var(--violet-color-control-selected-border,rgba(27,95,128,0.5));
}

.root{
display:grid;
gap:var(--_space-md);
padding:var(--_space-md);

border:1px solid transparent;
border-radius:var(--_calendar-radius);
background:var(--_calendar-background);
box-shadow:var(--_calendar-shadow);
}

.header{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-sm);
}

.heading{
justify-self:center;
font-size:var(--_body-size);
font-weight:500;
line-height:var(--_body-line);
}

.nav{
box-sizing:border-box;
display:inline-grid;
place-items:center;
inline-size:var(--_calendar-cell-size);
block-size:var(--_calendar-cell-size);
border:1px solid transparent;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
font:inherit;
cursor:pointer;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
background-color var(--_duration-fast) var(--_easing-standard);
}

.nav:hover{
background:var(--_surface-hover);
}

.weekday-row,
.week{
display:grid;
grid-template-columns:repeat(7,minmax(0,1fr));
gap:2px;
}

.weekday{
display:grid;
place-items:center;
block-size:calc(var(--_calendar-cell-size) * 0.75);
color:var(--_text-muted);
font-size:var(--_caption-size);
line-height:var(--_caption-line);
}

.day-cell{
display:grid;
}

.day-cell.range{
background:var(--_calendar-accent-soft);
}

.day-button{
box-sizing:border-box;
display:inline-grid;
place-items:center;
inline-size:100%;
block-size:var(--_calendar-cell-size);
padding:0;
border:1px solid transparent;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
cursor:pointer;
font:inherit;
font-size:var(--_body-size);
font-variant-numeric:tabular-nums;
line-height:1;
}

.day-button.current-month{
color:var(--_text-primary);
}

.day-button.other-month{
color:var(--_text-muted);
}

.day-button:hover:not(:disabled){
background:color-mix(in srgb,var(--_calendar-accent) 10%,transparent);
}


.day-button.selected,
.day-button.range-start,
.day-button.range-end{
background:var(--_calendar-selected-background);
color:var(--_calendar-accent);
box-shadow:inset 0 0 0 1px var(--_calendar-selected-border);
font-weight:500;
}


.nav:focus-visible,
.day-button:focus-visible{
outline:none;
border-color:color-mix(in srgb,var(--_focus-ring) 48%,var(--_border-subtle));
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 35%,transparent);
}

.day-button.today:not(.selected):not(.range-start):not(.range-end){
border-color:color-mix(in srgb,var(--_calendar-accent) 35%,transparent);
}

.day-button:disabled{
cursor:not-allowed;
opacity:0.45;
}

@media (forced-colors:active){
.root,
.nav,
.day-button{
forced-color-adjust:none;
background:Canvas;
color:CanvasText;
border-color:ButtonText;
box-shadow:none;
}

.day-button.selected,
.day-button.range-start,
.day-button.range-end{
background:Highlight;
color:HighlightText;
border-color:Highlight;
box-shadow:none;
}

.day-cell.range{
background:Canvas;
}
}
`,qg=u`
    <div class="root" part="root">
        <div class="header" part="header">
            <button class="nav" part="previous-month" type="button" ?disabled="${t=>t.disabled}" aria-label="Previous month" @click="${t=>t.showPreviousMonth()}">
                &lsaquo;
            </button>
            <div class="heading" part="heading" aria-live="polite">${t=>t.monthLabel}</div>
            <button class="nav" part="next-month" type="button" ?disabled="${t=>t.disabled}" aria-label="Next month" @click="${t=>t.showNextMonth()}">
                &rsaquo;
            </button>
        </div>
        <div class="weekday-row" part="weekday-row">
            ${B(t=>t.weekdayLabels,u`
                    <div class="weekday" part="weekday" abbr="${t=>t.long}" aria-label="${t=>t.long}">${t=>t.short}</div>
                `)}
        </div>
        <div
            class="grid"
            part="grid"
            role="grid"
            aria-label="${t=>t.monthLabel}"
            @focusin="${(t,e)=>t.handleGridFocusIn(e.event)}"
            @click="${(t,e)=>t.handleGridClick(e.event)}"
            @keydown="${(t,e)=>t.handleGridKeydown(e.event)}"
        >
            ${B(t=>t.weeks,u`
                    <div class="week" part="week" role="row">
                        ${B(t=>t,u`
                                <div class="${t=>`day-cell${t.inRange?" range":""}`}" part="day-cell" role="gridcell" aria-selected="${t=>String(t.selected)}">
                                    <button
                                        class="${t=>["day-button",t.currentMonth?"current-month":"other-month",t.selected?"selected":"",t.rangeStart?"range-start":"",t.rangeEnd?"range-end":"",t.today?"today":""].filter(Boolean).join(" ")}"
                                        part="day-button"
                                        type="button"
                                        data-date="${t=>t.iso}"
                                        tabindex="${t=>String(t.tabIndex)}"
                                        ?disabled="${t=>t.disabled}"
                                        aria-label="${t=>t.label}"
                                    >
                                        ${t=>t.day}
                                    </button>
                                </div>
                            `)}
                    </div>
                `)}
        </div>
    </div>
`,Ve=class extends b{constructor(){super(),this.disabledDates=null,this.locale="",this.selectionMode="single",this.value="",this.start="",this.end="",this.min="",this.max="",this.disabled=!1,this.weekStartDay=-1;let e=new Date;this.monthDate=new Date(e.getFullYear(),e.getMonth(),1,12,0,0,0),this.focusedDate=bi(new Date(e.getFullYear(),e.getMonth(),e.getDate(),12,0,0,0))}connectedCallback(){super.connectedCallback(),this.#e(),this.#t()}get resolvedLocale(){return this.locale||document.documentElement.lang||navigator.language||"en-US"}get resolvedWeekStartDay(){return hd(this.resolvedLocale,this.weekStartDay>=0?this.weekStartDay:void 0)}get weekdayLabels(){return pd(this.resolvedLocale,this.resolvedWeekStartDay)}get monthLabel(){return fd(this.resolvedLocale,this.monthDate)}get weeks(){return md({locale:this.resolvedLocale,monthDate:this.monthDate,weekStartDay:this.resolvedWeekStartDay,value:this.selectionMode==="single"?this.value:"",start:this.selectionMode==="range"?this.start:"",end:this.selectionMode==="range"?this.end:"",focused:this.focusedDate,min:this.min,max:this.max,disabledDate:this.disabled?()=>!0:this.disabledDates})}valueChanged(){this.selectionMode==="single"&&(this.#e(),this.#t())}startChanged(){this.selectionMode==="range"&&(this.#e(),this.#t())}endChanged(){this.selectionMode==="range"&&this.#t()}localeChanged(){this.$emit("locale-change",{locale:this.resolvedLocale})}showPreviousMonth(){this.monthDate=fo(this.monthDate,-1),this.#o()}showNextMonth(){this.monthDate=fo(this.monthDate,1),this.#o()}handleDayFocus(e){this.focusedDate=e}handleDayFocusEvent(e){let o=e.currentTarget?.getAttribute("data-date")??"";o&&this.handleDayFocus(o)}handleGridFocusIn(e){let o=e.target?.closest("[data-date]")?.getAttribute("data-date")??"";o&&this.handleDayFocus(o)}handleDaySelect(e){if(!(this.disabled||this.#r(e))){if(this.focusedDate=e,this.selectionMode==="range"){let i=`${this.start}\0${this.end}`;!this.start||this.start&&this.end?(this.start=e,this.end=""):ud(e,this.start)<0?(this.start=e,this.end=""):this.end=e,`${this.start}\0${this.end}`!==i&&(this.$emit("input",{start:this.start,end:this.end}),this.$emit("change",{start:this.start,end:this.end}))}else this.value!==e&&(this.value=e,this.$emit("input",{value:this.value}),this.$emit("change",{value:this.value}));this.$emit("pick",{date:e},{composed:!1})}}handleDaySelectEvent(e){let o=e.currentTarget?.getAttribute("data-date")??"";o&&this.handleDaySelect(o)}handleGridClick(e){let o=e.target?.closest("[data-date]")?.getAttribute("data-date")??"";o&&this.handleDaySelect(o)}handleGridKeydown(e){if(this.disabled)return!0;let i=He(this.focusedDate)??He(this.value)??He(this.start)??new Date,o=null;switch(ye(e.key,this)){case"ArrowLeft":o=Et(i,-1);break;case"ArrowRight":o=Et(i,1);break;case"ArrowUp":o=Et(i,-7);break;case"ArrowDown":o=Et(i,7);break;case"Home":o=Et(i,-((i.getDay()-this.resolvedWeekStartDay+7)%7));break;case"End":o=Et(i,6-(i.getDay()-this.resolvedWeekStartDay+7)%7);break;case"PageUp":o=e.shiftKey?ea(i,-1):fo(i,-1);break;case"PageDown":o=e.shiftKey?ea(i,1):fo(i,1);break;case"Enter":case" ":return e.preventDefault(),this.handleDaySelect(this.focusedDate),!1;default:return!0}e.preventDefault();let r=dd(o??i,this.min,this.max);return this.focusedDate=bi(r),this.monthDate=new Date(r.getFullYear(),r.getMonth(),1,12,0,0,0),requestAnimationFrame(()=>this.#i()),!1}#e(){let e=He(this.selectionMode==="range"?this.start:this.value);e&&(this.monthDate=new Date(e.getFullYear(),e.getMonth(),1,12,0,0,0))}#t(){let e=this.selectionMode==="range"?this.end||this.start:this.value;if(e){this.focusedDate=e;return}if(!He(this.focusedDate)){let i=new Date;this.focusedDate=bi(new Date(i.getFullYear(),i.getMonth(),i.getDate(),12,0,0,0))}}#o(){let e=He(this.focusedDate);e&&((e.getMonth()!==this.monthDate.getMonth()||e.getFullYear()!==this.monthDate.getFullYear())&&(this.focusedDate=bi(new Date(this.monthDate.getFullYear(),this.monthDate.getMonth(),1,12,0,0,0))),requestAnimationFrame(()=>this.#i()))}#i(){this.shadowRoot?.querySelector(`[data-date="${this.focusedDate}"]`)?.focus()}#r(e){return!!(this.min&&e<this.min||this.max&&e>this.max||this.disabledDates?.(e))}};ia([f],Ve.prototype,"monthDate",void 0);ia([f],Ve.prototype,"focusedDate",void 0);ia([f],Ve.prototype,"weekStartDay",void 0);c({attribute:"selection-mode"})(Ve.prototype,"selectionMode");c(Ve.prototype,"locale");c(Ve.prototype,"value");c(Ve.prototype,"start");c(Ve.prototype,"end");c(Ve.prototype,"min");c(Ve.prototype,"max");c({mode:"boolean"})(Ve.prototype,"disabled");var vd={name:"violet-calendar",template:qg,styles:jg};var gd=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Wg=g`
    ${$}

:host{
display:block;

--_card-border-width:1px;
--_card-padding:var(--violet-card-padding,0);
--_card-radius:var(--violet-card-radius,var(--_radius-lg));
--_card-background:var(--violet-card-background,var(--_surface-card));
--_card-band-background:var(--violet-card-band-background,var(--_surface-subtle));
--_card-border-color:var(--violet-card-border-color,transparent);
--_card-shadow:var(--violet-card-shadow,var(--_shadow-card));
}

:host([padding="small"]){
--_card-padding:var(--violet-card-padding,var(--_space-sm));
}

:host([padding="medium"]){
--_card-padding:var(--violet-card-padding,var(--_space-md));
}

:host([padding="large"]){
--_card-padding:var(--violet-card-padding,var(--_space-lg));
}


:host([appearance="outline"]){
--_card-shadow:var(--violet-card-shadow,var(--_shadow-control));
}

:host([appearance="subtle"]){
--_card-background:var(--violet-card-background,var(--_surface-subtle));
--_card-border-color:var(--violet-card-border-color,transparent);
--_card-shadow:var(--violet-card-shadow,none);
}

.root{
box-sizing:border-box;
display:flex;
flex-direction:column;
border:var(--_card-border-width) solid var(--_card-border-color);
border-radius:var(--_card-radius);
background:var(--_card-background);
box-shadow:var(--_card-shadow);
overflow:hidden;
transition:box-shadow var(--_duration-base) var(--_easing-standard);
}

:host([orientation="horizontal"]) .root{
flex-direction:row;
}

:host([interactive]) .root{
cursor:pointer;
}

:host([interactive]) .root:hover{
box-shadow:
var(--_card-shadow),
0 0 0 1px var(--_border-subtle);
}

:host([interactive]:focus-visible) .root{
box-shadow:
var(--_card-shadow),
0 0 0 2px var(--_focus-ring);
}


.header,
.footer{
padding:var(--_card-padding);
background:var(--_card-band-background);
}

.header[hidden]{
display:none;
}

.header:not([hidden]) + .body{
border-block-start:var(--_card-border-width) solid var(--_border-subtle);
}

.body{
display:flex;
flex-direction:column;
padding:var(--_card-padding);
flex:1;
}

:host([orientation="horizontal"]) .body{
flex-direction:row;
}

.footer[hidden]{
display:none;
}

.footer:not([hidden]){
border-block-start:var(--_card-border-width) solid var(--_border-subtle);
}

@media (forced-colors:active){

.root{
forced-color-adjust:none;
border:var(--_card-border-width) solid ButtonText;
background:Canvas;
box-shadow:none;
color:CanvasText;
}

slot{
forced-color-adjust:auto;
}

.header,
.footer{
background:Canvas;
}

.header:not([hidden]) + .body{
border-block-start-color:ButtonText;
}

.footer:not([hidden]){
border-block-start-color:ButtonText;
}
}
`,Kg=u`
    <div class="root" part="root">
        <div class="header" part="header" ?hidden="${t=>!t.hasHeader}">
            <slot name="header" @slotchange="${t=>t.handleHeaderSlotChange()}"></slot>
        </div>
        <div class="body" part="body">
            <slot></slot>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.hasFooter}">
            <slot name="footer" @slotchange="${t=>t.handleFooterSlotChange()}"></slot>
        </div>
    </div>
`,Tt=class extends b{constructor(){super(),this.hasHeader=!1,this.hasFooter=!1,this.padding="none",this.appearance="filled",this.interactive=!1,this.orientation="vertical"}connectedCallback(){super.connectedCallback(),this.handleHeaderSlotChange(),this.handleFooterSlotChange(),this.#e()}interactiveChanged(){this.$fastController.isConnected&&this.#e()}handleHeaderSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="header"]');this.hasHeader=!!this.querySelector('[slot="header"]')||(e?.assignedNodes({flatten:!0})??[]).some(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():!0);let i=this.shadowRoot?.querySelector(".header");i&&(i.hidden=!this.hasHeader)}handleFooterSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="footer"]');this.hasFooter=!!this.querySelector('[slot="footer"]')||(e?.assignedNodes({flatten:!0})??[]).some(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():!0);let i=this.shadowRoot?.querySelector(".footer");i&&(i.hidden=!this.hasFooter)}#e(){this.interactive?(this.hasAttribute("tabindex")||this.setAttribute("tabindex","0"),this.hasAttribute("role")||this.setAttribute("role","group")):(this.getAttribute("tabindex")==="0"&&this.removeAttribute("tabindex"),this.getAttribute("role")==="group"&&this.removeAttribute("role"))}};gd([f],Tt.prototype,"hasHeader",void 0);gd([f],Tt.prototype,"hasFooter",void 0);c(Tt.prototype,"padding");c(Tt.prototype,"appearance");c({mode:"boolean"})(Tt.prototype,"interactive");c(Tt.prototype,"orientation");var bd={name:"violet-card",template:Kg,styles:Wg,shadowOptions:{delegatesFocus:!0}};var Gg=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},xd={fromView(t){let e=Number.parseInt(t,10);return Number.isFinite(e)?e:0},toView(t){return String(t)}};function yd(t,e,i){let o=t.getAttribute(e);if(!o)return i;let r=Number.parseInt(o,10);return Number.isFinite(r)?r:i}var Ug=g`
    ${$}

:host{
display:block;
min-inline-size:0;
color:var(--_text-primary);

--_carousel-gap:var(--_space-md);
--_carousel-slide-gap:var(--_space-sm);
--_carousel-slides-per-view:1;
--_carousel-radius:calc(var(--_radius-md) * 2);
--_carousel-surface:var(--_surface-card);
--_carousel-border:var(--_border-subtle);
--_carousel-shadow:var(--_shadow-card);
--_carousel-dot-size:0.625rem;

--_target-size-natural:var(--violet-size-target-natural,32px);
--_target-size-comfortable:var(--violet-size-target-comfortable,44px);
--_auto-target-size:var(--_target-size-natural);
--_target-size:var(--violet-target-size,var(--_auto-target-size));
--_carousel-dot-target-size:calc(var(--_target-size) * 0.75);
--_carousel-dot-active:var(--violet-color-state-success-foreground,#2c5e4b);
--_carousel-dot-idle:color-mix(in srgb,var(--_text-muted) 32%,transparent);
}

:host([appearance="plain"]){
--_carousel-surface:transparent;
--_carousel-border:transparent;
--_carousel-shadow:none;
}

.root{
display:grid;
gap:var(--_carousel-gap);
}

.viewport{
box-sizing:border-box;
overflow-x:auto;
overflow-y:hidden;
min-inline-size:0;
border:1px solid var(--_carousel-border);
border-radius:var(--_carousel-radius);
background:var(--_carousel-surface);
box-shadow:var(--_carousel-shadow);
scroll-behavior:smooth;
scroll-snap-type:x mandatory;
scrollbar-width:none;
overscroll-behavior-x:contain;
-webkit-overflow-scrolling:touch;
}

.viewport::-webkit-scrollbar{
display:none;
}

.viewport:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
}

.track{
display:block;
min-inline-size:0;
}

.slides{
display:flex;
gap:var(--_carousel-slide-gap);
min-inline-size:100%;
}

::slotted(*){
box-sizing:border-box;
flex:0 0 calc((100% - (var(--_carousel-slide-gap) * (var(--_carousel-slides-per-view) - 1))) / var(--_carousel-slides-per-view));
min-inline-size:calc((100% - (var(--_carousel-slide-gap) * (var(--_carousel-slides-per-view) - 1))) / var(--_carousel-slides-per-view));
inline-size:calc((100% - (var(--_carousel-slide-gap) * (var(--_carousel-slides-per-view) - 1))) / var(--_carousel-slides-per-view));
scroll-snap-align:start;
scroll-snap-stop:always;
}

.controls{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-sm);
min-inline-size:0;
}

.controls[hidden],
.pagination[hidden],
.status[hidden]{
display:none;
}

.previous-button violet-icon{
transform:rotate(180deg);
}

.pagination{
display:flex;
align-items:center;
justify-content:center;
gap:var(--_space-sm);
min-inline-size:0;
flex-wrap:wrap;
}

.dot{
box-sizing:border-box;
inline-size:var(--_carousel-dot-target-size);
block-size:var(--_carousel-dot-target-size);
min-inline-size:var(--_carousel-dot-target-size);
min-block-size:var(--_carousel-dot-target-size);
padding:0;
border:0;
border-radius:var(--_radius-round);
background:transparent;
color:inherit;
display:inline-grid;
place-items:center;
cursor:pointer;
}

.dot::before{
content: "";
inline-size:var(--_carousel-dot-size);
block-size:var(--_carousel-dot-size);
border-radius:var(--_radius-round);
background:var(--_carousel-dot-idle);
transition:
transform var(--_duration-fast) var(--_easing-standard),
background-color var(--_duration-fast) var(--_easing-standard);
}

.dot:hover::before{
transform:scale(1.08);
}

.dot[aria-pressed="true"]::before{
background:var(--_carousel-dot-active);
transform:scale(1.2);
}

.dot:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
}

.sr-only{
position:absolute;
inline-size:1px;
block-size:1px;
padding:0;
margin:-1px;
overflow:hidden;
clip:rect(0 0 0 0);
white-space:nowrap;
border:0;
}

@media (any-pointer:coarse){
:host{
--_auto-target-size:var(--_target-size-comfortable);
--_carousel-dot-target-size:var(--_target-size);
}
}

@media (prefers-reduced-motion:reduce){
.viewport{
scroll-behavior:auto;
}
}

@media (forced-colors:active){
.viewport{
forced-color-adjust:none;
background:Canvas;
border-color:ButtonText;
box-shadow:none;
}

.dot::before{
background:GrayText;
}

.dot[aria-pressed="true"]::before{
background:Highlight;
}
}
`,Yg=u`
    <section class="root" part="root" role="region" aria-roledescription="carousel" aria-label="${t=>t.label}">
        <div
            class="viewport"
            part="viewport"
            tabindex="0"
            @scroll="${t=>t.handleViewportScroll()}"
            @scrollend="${t=>t.handleViewportScrollEnd()}"
            @keydown="${(t,e)=>t.handleViewportKeydown(e.event)}"
        >
            <div class="track" part="track">
                <slot class="slides" @slotchange="${t=>t.handleSlidesSlotChange()}"></slot>
            </div>
        </div>

        <div class="controls" part="controls">
            <violet-icon-button
                class="previous-button"
                part="previous-button"
                appearance="quiet"
                label="Previous slide"
                @click="${t=>t.previous()}"
            >
                <violet-icon icon="system/chevron-right" decorative></violet-icon>
            </violet-icon-button>

            <div class="pagination" part="pagination" role="group" aria-label="${t=>`${t.label} slide navigation`}"></div>

            <violet-icon-button
                class="next-button"
                part="next-button"
                appearance="quiet"
                label="Next slide"
                @click="${t=>t.next()}"
            >
                <violet-icon icon="system/chevron-right" decorative></violet-icon>
            </violet-icon-button>
        </div>

        <div class="status sr-only" part="status" aria-live="polite" aria-atomic="true"></div>
    </section>
`;function Xg(){return"onscrollend"in globalThis}var It=class extends b{#e=!1;#t=!1;#o=0;#i=null;#r=null;#n=0;constructor(){super(),this.slides=[],this.slideCount=0,this.appearance="framed",this.label="Carousel",this.activeIndex=0,this.slidesPerView=1,this.loop=!1}connectedCallback(){super.connectedCallback(),this.activeIndex=yd(this,"active-index",this.activeIndex||0),this.slidesPerView=yd(this,"slides-per-view",this.slidesPerView||1),requestAnimationFrame(()=>{this.isConnected&&(this.#e=!0,this.#s(),this.#l({scroll:!1}))})}disconnectedCallback(){super.disconnectedCallback(),this.#e=!1,this.#i=null,this.#r=null,window.clearTimeout(this.#n),this.#o&&(cancelAnimationFrame(this.#o),this.#o=0)}activeIndexChanged(){this.#e&&(this.#t||(this.#r=null),this.#l({scroll:!this.#t}))}slidesPerViewChanged(){this.#e&&this.#l({scroll:!1})}handleSlidesSlotChange(){this.#s(),this.#l({scroll:!1})}handleViewportScroll(){Xg()||(window.clearTimeout(this.#n),this.#n=window.setTimeout(()=>this.handleViewportScrollEnd(),150)),!this.#o&&(this.#o=requestAnimationFrame(()=>{if(this.#o=0,this.#i!==null){this.#d()===this.#i&&(this.#i=null);return}this.#a({settled:!1})}))}handleViewportScrollEnd(){window.clearTimeout(this.#n),this.#i=null,this.#a({settled:!0})}handleViewportKeydown(e){if(e.defaultPrevented||this.slides.length<2)return!0;switch(ye(e.key,this)){case"ArrowRight":return e.preventDefault(),this.next(),!1;case"ArrowLeft":return e.preventDefault(),this.previous(),!1;case"Home":return e.preventDefault(),this.goTo(0),!1;case"End":return e.preventDefault(),this.goTo(this.#m),!1;default:return!0}}goTo(e){let i=this.#p(e);i!==this.activeIndex&&(this.activeIndex=i,this.#c())}next(){if(!(this.slides.length<2)){if(this.loop){this.goTo((this.activeIndex+1)%(this.#m+1));return}this.goTo(this.activeIndex+1)}}previous(){if(!(this.slides.length<2)){if(this.loop){this.goTo((this.activeIndex-1+this.#m+1)%(this.#m+1));return}this.goTo(this.activeIndex-1)}}get canGoPrevious(){return this.slideCount>1&&(this.loop||this.activeIndex>0)}get canGoNext(){return this.slideCount>1&&(this.loop||this.activeIndex<this.#m)}get currentSlideStatus(){if(this.slideCount<1)return"";let e=this.#p(this.activeIndex),i=this.#f,o=Math.min(this.slideCount,e+i),r=this.slides[e];return i===1?`${r?.label??`Slide ${e+1}`} (${e+1} of ${this.slideCount})`:`Showing slides ${e+1} through ${o} of ${this.slideCount}`}#s(){let e=this.slideElements;e.forEach((i,o)=>{i.dataset.carouselIndex=String(o),i.dataset.carouselLabel=this.#h(i,o)}),this.slides=e.map((i,o)=>({index:o,label:i.dataset.carouselLabel??`Slide ${o+1}`})),this.slideCount=this.slides.length,this.#g(),this.#w()}#a(e){let i=this.#p(this.#d());if(i!==this.activeIndex&&(this.#r??=this.activeIndex,this.#t=!0,this.activeIndex=i,this.#t=!1),!e.settled||this.#r===null)return;let o=this.#r;this.#r=null,this.activeIndex!==o&&this.#c()}#c(){this.$emit("change",{activeIndex:this.activeIndex})}#l(e){let i=this.#p(this.activeIndex);if(i!==this.activeIndex){this.activeIndex=i;return}let o=this.slideElements,r=o[i]??null;o.forEach((n,s)=>{let a=s>=i&&s<i+this.#f;n.toggleAttribute("data-active",a),n.toggleAttribute("inert",!a),n.setAttribute("aria-hidden",String(!a))}),this.#x(),this.#w(),e.scroll&&r&&this.#u(r,i)}#u(e,i){let o=this.viewportElement;if(!o)return;let r=Math.max(0,Math.min(e.offsetLeft,o.scrollWidth-o.clientWidth));if(window.clearTimeout(this.#n),this.#i=Math.abs(o.scrollLeft-r)<1?null:i,typeof o.scrollTo=="function"){o.scrollTo({left:r,behavior:window.matchMedia?.("(prefers-reduced-motion: reduce)").matches?"auto":"smooth"});return}o.scrollLeft=r}#d(){let e=this.viewportElement,i=this.slideElements;if(!e||i.length<2)return 0;let o=e.scrollLeft,r=0,n=Number.POSITIVE_INFINITY;return i.forEach((s,a)=>{let l=Math.abs(s.offsetLeft-o);l<n&&(n=l,r=a)}),r}#h(e,i){return e.getAttribute("data-label")??e.getAttribute("aria-label")??e.getAttribute("title")??`Slide ${i+1}`}#p(e){return this.slideCount<1?0:Math.max(0,Math.min(e,this.#m))}get#f(){return this.slideCount<1?Math.max(1,this.slidesPerView||1):Math.max(1,Math.min(this.slidesPerView||1,this.slideCount))}get#m(){return Math.max(0,this.slideCount-this.#f)}get#v(){return Array.from({length:this.#m+1},(e,i)=>i)}#g(){let e=this.paginationElement;e&&(e.replaceChildren(),this.#v.forEach(i=>{let o=document.createElement("button");o.className="dot",o.part.add("dot"),o.type="button";let r=i+1,n=Math.min(this.slideCount,i+this.#f);o.setAttribute("aria-label",this.#f===1?`Go to ${this.slides[i]?.label??`slide ${r}`}`:`Go to slides ${r} through ${n}`),o.addEventListener("click",()=>{this.goTo(i)}),e.append(o)}),this.#x())}#x(){Array.from(this.shadowRoot?.querySelectorAll(".dot")??[]).forEach((i,o)=>{i.setAttribute("aria-pressed",String(this.#v[o]===this.activeIndex))})}#w(){this.style.setProperty("--_carousel-slides-per-view",String(this.#f));let e=this.#m>0,i=this.controlsElement;i&&(i.hidden=!e);let o=this.previousButtonElement;o&&(o.disabled=!this.canGoPrevious);let r=this.nextButtonElement;r&&(r.disabled=!this.canGoNext);let n=this.statusElement;n&&(n.hidden=!e,n.textContent=this.currentSlideStatus)}get viewportElement(){return this.shadowRoot?.querySelector(".viewport")??null}get paginationElement(){return this.shadowRoot?.querySelector(".pagination")??null}get controlsElement(){return this.shadowRoot?.querySelector(".controls")??null}get previousButtonElement(){return this.shadowRoot?.querySelector(".previous-button")}get nextButtonElement(){return this.shadowRoot?.querySelector(".next-button")}get statusElement(){return this.shadowRoot?.querySelector(".status")??null}get slideElements(){return(this.shadowRoot?.querySelector("slot")?.assignedElements({flatten:!0})??[]).filter(i=>i instanceof HTMLElement)}};Gg([f],It.prototype,"slideCount",void 0);c(It.prototype,"appearance");c(It.prototype,"label");c({attribute:"active-index",converter:xd})(It.prototype,"activeIndex");c({attribute:"slides-per-view",converter:xd})(It.prototype,"slidesPerView");c({mode:"boolean"})(It.prototype,"loop");var wd={name:"violet-carousel",template:Yg,styles:Ug,shadowOptions:{delegatesFocus:!0}};function mo(t){for(let e=t.parentElement;e;e=e.parentElement){if(!(e instanceof HTMLFieldSetElement)||!e.hasAttribute("disabled"))continue;if(!Array.from(e.children).find(o=>o instanceof HTMLLegendElement)?.contains(t))return!0}return!1}function Y(t){let e=t,i=e.connectedCallback,o=e.disabledChanged;f(t,"fieldsetDisabled"),Object.defineProperty(t,"effectiveDisabled",{configurable:!0,get(){return!!this.disabled||!!this.fieldsetDisabled}}),Object.defineProperty(t,"formDisabledCallback",{configurable:!0,writable:!0,value(){this.fieldsetDisabled=mo(this)}}),Object.defineProperty(t,"fieldsetDisabledChanged",{configurable:!0,writable:!0,value(){o?.call(this)}}),Object.defineProperty(t,"disabledChanged",{configurable:!0,writable:!0,value(){this.fieldsetDisabled=mo(this),o?.call(this)}}),Object.defineProperty(t,"connectedCallback",{configurable:!0,writable:!0,value(){this.fieldsetDisabled=mo(this),i?.call(this)}})}var oa=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Qg=g`
    ${O}

:host{
display:inline-grid;

--_selection-background:var(--violet-color-control-selected-background,#c0daeb);
--_selection-text:var(--violet-color-control-selected-foreground,#1b5f80);
--_selection-border:var(--violet-color-control-selected-border,rgba(27,95,128,0.5));
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_radius-sm:var(--violet-radius-inset,4px);
--_size-font-md:var(--violet-type-body-size,14px);
--_control-size:max(var(--_size-font-md),calc(var(--_target-size) * 0.5));
--_type-body-line:var(--violet-type-body-line,20px);
--_type-caption-line:var(--violet-type-caption-line,16px);
}

:host([inline]){
--_target-size:var(--violet-checkbox-inline-target-size,var(--_target-size-compact));
--_space-inline-sm:var(--violet-checkbox-inline-gap,4px);
}

.root{
display:inline-grid;
grid-template-columns:auto 1fr;
gap:var(--_space-inline-md);
align-items:start;
min-block-size:var(--_target-size);
}

:host([inline]) .root{
grid-template-columns:auto;
gap:0;
align-items:center;
min-block-size:auto;
}






.input{
position:absolute;
inset:0;
inline-size:100%;
block-size:100%;
margin:0;
padding:0;
appearance:none;
opacity:0;
border:0;
cursor:inherit;
}

.control-shell{
position:relative;
display:inline-grid;
min-block-size:var(--_target-size);
align-items:center;
cursor:pointer;
}

:host([inline]) .control-shell{
min-block-size:auto;
line-height:0;
}


.box{
box-sizing:border-box;
position:relative;
display:inline-grid;
pointer-events:none;
place-items:center;
inline-size:var(--_control-size);
block-size:var(--_control-size);
border:1px solid var(--_border-strong);
border-radius:var(--_radius-sm);
background:var(--_surface-card);
transition:
background-color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.checkmark,
.mixed-mark{
display:block;
grid-area:1 / 1;
justify-self:center;
align-self:center;
background:var(--_selection-text);
opacity:0;
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

.checkmark{
inline-size:calc(var(--_control-size) * 0.72);
block-size:calc(var(--_control-size) * 0.72);
clip-path:polygon(14% 44%,0 59%,37% 100%,100% 16%,84% 0,35% 62%);
transform:scale(0.7);
}

.mixed-mark{
inline-size:calc(var(--_control-size) * 0.56);
block-size:2px;
border-radius:999px;
transform:scaleX(0.7);
}

.input:checked + .box{
background:var(--_selection-background);
border-color:var(--_selection-border);
}

.input:checked + .box .checkmark{
opacity:1;
transform:scale(1);
}

.input:indeterminate + .box{
background:var(--_selection-background);
border-color:var(--_selection-border);
}

.input:indeterminate + .box .mixed-mark{
opacity:1;
transform:scaleX(1);
}

.root:hover .input:not(:checked):not(:indeterminate):not(:disabled) + .box{
border-color:var(--_field-border-hover);
}

.input:focus-visible + .box{
box-shadow:
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}


:host([invalid]) .box{
border-color:var(--_danger-border);
}

:host([disabled]) .control-shell,
:host(:disabled) .control-shell,
:host([disabled]) .label,
:host(:disabled) .label{
cursor:not-allowed;
}


:host([disabled]) :is(.control-shell,.label),
:host(:disabled) :is(.control-shell,.label){
opacity:0.5;
}





.content{
box-sizing:border-box;
display:grid;
gap:var(--_space-stack-2xs);
min-block-size:var(--_target-size);
padding-block:calc((var(--_target-size) - var(--_type-body-line)) / 2);
align-content:start;
}

.content[hidden]{
display:none;
}

:host([inline]) .content{
min-block-size:auto;
padding-block:0;
align-content:center;
}

.label{
color:var(--violet-color-text-primary,#181b1a);
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
overflow-wrap:break-word;
cursor:pointer;
}

.supporting{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
overflow-wrap:break-word;
}

.supporting[hidden]{
display:none;
}

.error{
color:var(--_danger-text);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
overflow-wrap:break-word;
}

@media (forced-colors:active){
.box,
.root:hover .input:not(:checked):not(:indeterminate):not(:disabled) + .box{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
box-shadow:none;
}

.checkmark,
.mixed-mark{
forced-color-adjust:none;
background:HighlightText;
}

.input:checked + .box,
.input:indeterminate + .box{
border-color:Highlight;
background:Highlight;
}

.input:focus-visible + .box{
outline:2px solid Highlight;
outline-offset:2px;
box-shadow:none;
}

:host([disabled]) .box,
:host(:disabled) .box{
border-color:GrayText;
}
}
`,Zg=u`
    <div class="root" part="root">
        <label class="control-shell">
            <input
                class="input"
                part="input"
                id="control"
                type="checkbox"
                :checked="${t=>t.checked}"
                name="${t=>t.name}"
                value="${t=>t.value}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?required="${t=>t.required}"
                aria-label="${t=>t.explicitAriaLabel}"
                aria-invalid="${t=>t.invalid?"true":"false"}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleChange(e.event)}"
            />
            <span class="box" part="control" aria-hidden="true">
                <span class="checkmark" part="mark checkmark"></span>
                <span class="mixed-mark" part="mark mixed-mark"></span>
            </span>
        </label>
        <span class="content" ?hidden="${t=>t.inline&&!t.hasLabel&&!t.hasSupporting&&!t.displayErrorText}">
            <label class="label" part="label" for="control" ?hidden="${t=>t.inline&&!t.hasLabel}">
                <slot @slotchange="${t=>t.handleDefaultSlotChange()}"></slot>
            </label>
            <span
                class="supporting"
                part="supporting-text"
                id="supporting-text"
                ?hidden="${t=>!t.hasSupporting||!!t.displayErrorText}"
            >
                <slot name="supporting" @slotchange="${t=>t.handleSupportingSlotChange()}"></slot>
            </span>
            ${v(t=>!!t.displayErrorText,u`
                    <span class="error" part="error-message" id="error-message" role="alert">${t=>t.displayErrorText}</span>
                `)}
        </span>
    </div>
`,Te=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;get displayErrorText(){return this._displayErrorText}constructor(){super(),this.#t=new MutationObserver(()=>this.#u()),this.#o=()=>this.#d(),this._displayErrorText="",this.#e=this.attachInternals(),this.hasSupporting=!1,this.hasLabel=!1,this.checked=!1,this.indeterminate=!1,this.disabled=!1,this.inline=!1,this.invalid=!1,this.errorText="",this.name="",this.value="on",this.required=!1,this.#i=!1,this.#r=!1}connectedCallback(){super.connectedCallback(),this.#i=this.hasAttribute("checked")?this.getAttribute("checked")!=="false":this.checked,this.#r=this.hasAttribute("indeterminate")?this.getAttribute("indeterminate")!=="false":this.indeterminate,this.#a(),this.#c(),this.#u(),this.#h(),this.#t.observe(this,{attributes:!0,attributeFilter:["aria-describedby","aria-label"]}),this.addEventListener("focusin",this.#o),V.enqueue(()=>this.#d())}disconnectedCallback(){super.disconnectedCallback(),this.#t.disconnect(),this.removeEventListener("focusin",this.#o)}handleInput(e){e.stopPropagation(),this.#n(e),this.$emit("input",{checked:this.checked})}handleChange(e){this.#n(e),this.$emit("change",{checked:this.checked})}#n(e){let i=e.currentTarget;this.checked=i?.checked??!1,this.indeterminate=!1}handleDefaultSlotChange(){this.#a()}handleSupportingSlotChange(){this.#c(),this.#d()}formStateRestoreCallback(e){(e==="checked"||e==="unchecked")&&(this.checked=e==="checked")}formResetCallback(){this.checked=this.#i,this.indeterminate=this.#r}get explicitAriaLabel(){return this.getAttribute("aria-label")?.trim()||null}get controlAriaLabel(){let e=this.explicitAriaLabel;return e||this.#l()||null}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}checkedChanged(){this.#u(),this.#h()}indeterminateChanged(){this.#u(),this.#h()}disabledChanged(){this.#u(),this.#h()}invalidChanged(){this.#u(),this.#h()}errorTextChanged(){this.#h()}#s(e){this._displayErrorText!==e&&(this._displayErrorText=e,this.$fastController.isConnected&&V.enqueue(()=>{V.enqueue(()=>{this.#d()})}))}requiredChanged(){this.#u(),this.#h()}valueChanged(){this.#u(),this.#h()}nameChanged(){this.#u()}#a(){this.hasLabel=this.#l().length>0}#c(){let e=this.shadowRoot?.querySelector('slot[name="supporting"]');this.hasSupporting=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}#l(){return Array.from(this.childNodes).filter(e=>e.nodeType!==Node.ELEMENT_NODE?!0:!e.hasAttribute("slot")).map(e=>e.textContent??"").join(" ").trim()}#u(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector('input[type="checkbox"]');if(!e)return;e.checked=this.checked,e.indeterminate=this.indeterminate,e.disabled=this.effectiveDisabled,e.required=this.required,e.name=this.name,e.value=this.value,e.setAttribute("aria-invalid",this.invalid?"true":"false");let i=this.explicitAriaLabel;i?e.setAttribute("aria-label",i):e.removeAttribute("aria-label"),this.#d()}#d(){let e=this.shadowRoot?.querySelector('input[type="checkbox"]');if(!e)return;let i=[],o=this.getRootNode();for(let l of(this.getAttribute("aria-describedby")??"").split(/\s+/).filter(Boolean)){let d=o.getElementById?.(l)??null;d&&!i.includes(d)&&i.push(d)}let r=this.displayErrorText?this.shadowRoot?.getElementById("error-message")??null:null,n=!r&&this.hasSupporting?this.shadowRoot?.getElementById("supporting-text")??null:null,s=r??n;if(s&&i.push(s),"ariaDescribedByElements"in e){e.removeAttribute("aria-describedby"),e.ariaDescribedByElements=i.length?i:null;return}s?e.setAttribute("aria-describedby",s.id):e.removeAttribute("aria-describedby")}#h(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector('input[type="checkbox"]');if(this.#e.ariaInvalid=this.invalid?"true":"false",this.#e.setFormValue(!this.effectiveDisabled&&this.checked?this.value:null,this.checked?"checked":"unchecked"),this.effectiveDisabled){this.#s(""),this.#e.setValidity({});return}if(this.invalid){let i=(this.errorText??"").trim();this.#s(i||e?.validationMessage||""),this.#e.setValidity({customError:!0},i||"Please correct this field.",e??void 0);return}if(this.#s(""),this.required&&!this.checked){this.#e.setValidity({valueMissing:!0},"Please select this option.",e??void 0);return}this.#e.setValidity({})}};oa([f],Te.prototype,"hasSupporting",void 0);oa([f],Te.prototype,"hasLabel",void 0);oa([f],Te.prototype,"_displayErrorText",void 0);c({mode:"boolean"})(Te.prototype,"checked");c({mode:"boolean"})(Te.prototype,"indeterminate");c({mode:"boolean"})(Te.prototype,"disabled");Y(Te.prototype);c({mode:"boolean"})(Te.prototype,"inline");c({mode:"boolean"})(Te.prototype,"invalid");c({attribute:"error-text"})(Te.prototype,"errorText");c(Te.prototype,"name");c(Te.prototype,"value");c({mode:"boolean"})(Te.prototype,"required");var _d={name:"violet-checkbox",template:Zg,styles:Qg,shadowOptions:{delegatesFocus:!0}};var Jg=new Set(["loading","ready","empty","error"]),eb=g`
    ${$}

:host{
display:block;
min-inline-size:0;
}

:host([hidden]){
display:none;
}

.status{
position:absolute;
inline-size:1px;
block-size:1px;
overflow:hidden;
clip-path:inset(50%);
white-space:nowrap;
}

.content[hidden]{
display:none;
}
`,tb=u`
    ${v(t=>t.current!=="empty",u`<span class="status" part="status" role="status">${t=>t.current==="loading"?t.loadingLabel:""}</span>`)}
    ${v(t=>t.current==="loading",u`
            <div class="loading" part="loading">
                <violet-skeleton shape="text" lines="3" animated></violet-skeleton>
            </div>
        `)}
    ${v(t=>t.current==="empty",u`
            <div class="empty" part="empty">
                <slot name="empty">
                    <violet-empty-state
                        heading="${t=>t.emptyHeading}"
                        message="${t=>t.emptyMessage}"
                        appearance="plain"
                    ></violet-empty-state>
                </slot>
            </div>
        `)}
    ${v(t=>t.current==="error",u`
            <violet-error-notice
                part="error"
                heading="${t=>t.errorHeading}"
                message="${t=>t.errorMessage}"
                suggestion="${t=>t.suggestion}"
                retry-label="${t=>t.retryLabel}"
                ?retryable="${t=>t.retryable}"
                ?busy="${t=>t.busy}"
                @retry="${(t,e)=>t.handleRetry(e.event)}"
            ></violet-error-notice>
        `)}
    <div class="content" part="content" ?hidden="${t=>t.current!=="ready"}">
        <slot></slot>
    </div>
`,je=class extends b{constructor(){super(),this.state="ready",this.loadingLabel="Loading",this.emptyHeading="Nothing here yet",this.emptyMessage="",this.errorHeading="",this.errorMessage="",this.suggestion="",this.retryable=!1,this.retryLabel="Retry",this.busy=!1}get current(){return Jg.has(this.state)?this.state:"ready"}handleRetry(e){e.stopPropagation(),this.$emit("retry")}};c(je.prototype,"state");c({attribute:"loading-label"})(je.prototype,"loadingLabel");c({attribute:"empty-heading"})(je.prototype,"emptyHeading");c({attribute:"empty-message"})(je.prototype,"emptyMessage");c({attribute:"error-heading"})(je.prototype,"errorHeading");c({attribute:"error-message"})(je.prototype,"errorMessage");c(je.prototype,"suggestion");c({mode:"boolean"})(je.prototype,"retryable");c({attribute:"retry-label"})(je.prototype,"retryLabel");c({mode:"boolean"})(je.prototype,"busy");var Cd={name:"violet-collection-state",template:tb,styles:eb};function Z(t){if(!t.invalid||t.disabled||t.readonly)return"";let e=(t.errorText??"").trim();return e||(t.fallbackValidationMessage??"").trim()}var ib=/^#?([\da-f]{3}|[\da-f]{6})$/i;function $t(t,e,i){return Math.min(i,Math.max(e,t))}function At(t){let e=t.trim(),i=ib.exec(e);if(!i)return null;let o=i[1].toLowerCase();return o.length===3?`#${o.split("").map(r=>`${r}${r}`).join("")}`:`#${o}`}function ob(t){return`#${[t.r,t.g,t.b].map(e=>$t(Math.round(e),0,255).toString(16).padStart(2,"0")).join("")}`}function rb(t){let e=At(t);return e?{r:Number.parseInt(e.slice(1,3),16),g:Number.parseInt(e.slice(3,5),16),b:Number.parseInt(e.slice(5,7),16)}:null}function nb(t){let e=$t(t.r,0,255)/255,i=$t(t.g,0,255)/255,o=$t(t.b,0,255)/255,r=Math.max(e,i,o),n=Math.min(e,i,o),s=r-n,a=0,l=(r+n)/2;if(s>0)switch(r){case e:a=((i-o)/s+(i<o?6:0))*60;break;case i:a=((o-e)/s+2)*60;break;default:a=((e-i)/s+4)*60;break}let d=s===0?0:s/(1-Math.abs(2*l-1));return{h:Math.round((a%360+360)%360),s:Math.round(d*100),l:Math.round(l*100)}}function ra(t,e,i){let o=i;return o<0&&(o+=1),o>1&&(o-=1),o<1/6?t+(e-t)*6*o:o<1/2?e:o<2/3?t+(e-t)*(2/3-o)*6:t}function sb(t){let e=(t.h%360+360)%360/360,i=$t(t.s,0,100)/100,o=$t(t.l,0,100)/100;if(i===0){let s=Math.round(o*255);return{r:s,g:s,b:s}}let r=o<.5?o*(1+i):o+i-o*i,n=2*o-r;return{r:Math.round(ra(n,r,e+1/3)*255),g:Math.round(ra(n,r,e)*255),b:Math.round(ra(n,r,e-1/3)*255)}}function kd(t){let e=rb(t);return e?nb(e):null}function yi(t){return ob(sb(t))}function Sd(t,e){return`linear-gradient(90deg, ${yi({h:t,s:0,l:e})} 0%, ${yi({h:t,s:100,l:e})} 100%)`}function zd(t,e){return`linear-gradient(90deg, ${yi({h:t,s:e,l:0})} 0%, ${yi({h:t,s:e,l:50})} 50%, ${yi({h:t,s:e,l:100})} 100%)`}var ab="#146ba0",lb=["#181b1a","#2c5e4b","#a3ebcd","#146ba0","#c42a1a","#f96e5b","#92400e","#6b7d6e"],Ed=0,cb=g`
    ${O}

:host{
position:relative;
display:grid;
}

:host([size="compact"]){
--violet-target-size:var(--_target-size-compact);
--violet-control-label-size:var(--_type-label-size-compact);
--violet-control-body-size:var(--_type-body-size-compact);
--violet-control-caption-size:var(--_type-caption-size-compact);
}

:host([size="natural"]){
--violet-target-size:var(--_target-size-natural);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

:host([size="comfortable"]){
--violet-target-size:var(--_target-size-comfortable);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-shell{
position:relative;
display:grid;
}

.control-shell.open{
z-index:var(--_layer-raised);
}

.trigger{
box-sizing:border-box;
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-inline-md);
inline-size:100%;
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
padding-block:calc(var(--_space-stack-xs) + 2px);
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
cursor:pointer;
text-align:start;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.trigger:hover{
box-shadow:var(--_field-shadow-hover);
}

.trigger:focus-visible,
.control-shell.open .trigger{
outline:none;
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .trigger,
:host(:disabled) .trigger{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .trigger,
:host([data-invalid]) .trigger{
border-color:var(--_danger-border);
}

.swatch{
flex:0 0 auto;
}

.trigger-copy{
display:grid;
gap:1px;
min-inline-size:0;
}

.trigger-value{
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
color:var(--violet-color-text-primary,#181b1a);
}

.trigger-value.placeholder{
color:var(--_text-muted);
}

.trigger-meta{
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
color:var(--_text-muted);
}

.trigger-icon{
display:inline-grid;
place-items:center;
color:var(--_text-muted);
transition:transform var(--_duration-base) var(--_easing-standard);
}

.control-shell.open .trigger-icon{
transform:rotate(90deg);
}

.trigger-icon violet-icon{
--violet-icon-size:1rem;
}

.panel{
box-sizing:border-box;
position:fixed;
inset:unset;
inline-size:min(26rem,calc(100vw - 8px));
max-inline-size:calc(100vw - 16px);
padding:var(--_space-stack-sm);
border:1px solid var(--_border-subtle);
border-radius:calc(var(--_radius-md) * 2);
background:var(--_surface-card);
box-shadow:var(--_shadow-floating);
color:inherit;
z-index:var(--_layer-popover);
gap:var(--_space-stack-sm);
opacity:0;
transform:translateY(calc(var(--_space-stack-xs) * -1));
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard),
display var(--_duration-fast) var(--_easing-standard) allow-discrete,
overlay var(--_duration-fast) var(--_easing-standard) allow-discrete;
}







.panel:popover-open,
.panel.open{
display:grid;
opacity:1;
transform:translateY(0);

@starting-style{
opacity:0;
transform:translateY(calc(var(--_space-stack-xs) * -1));
}
}

.panel::backdrop{
background:transparent;
}

.panel-header{
display:flex;
align-items:center;
gap:var(--_space-inline-md);
}

.preview-copy{
display:grid;
gap:0;
min-inline-size:0;
}

.panel-title{
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
font-weight:600;
color:var(--violet-color-text-primary,#181b1a);
}

.hex-field{
display:grid;
gap:var(--_space-stack-2xs);
}

.field-label{
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
color:var(--_text-secondary);
}

.hex-input{
box-sizing:border-box;
inline-size:100%;
min-block-size:calc(var(--_target-size) - 4px);
padding-inline:max(var(--_space-inline-md),0.75rem);
border:1px solid var(--_field-border);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
font:inherit;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
box-shadow:var(--_shadow-control);
}

.hex-input:hover{
border-color:var(--_field-border-hover);
}

.hex-input:focus{
outline:none;
}

.hex-input:focus-visible{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

.hex-hint{
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
color:var(--_text-muted);
}

.channels{
display:grid;
gap:var(--_space-stack-sm);
}

.channel{
display:grid;
gap:var(--_space-stack-2xs);
}

.channel-header{
display:flex;
align-items:baseline;
justify-content:space-between;
gap:var(--_space-inline-md);
}

.channel-value{
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
color:var(--_text-muted);
}

.channel-input{
appearance:none;
-webkit-appearance:none;
inline-size:100%;
block-size:1.125rem;
margin:0;
border:0;
background:transparent;
}

.channel-input:focus{
outline:none;
}

.channel-input::-webkit-slider-runnable-track{
block-size:0.625rem;
border-radius:var(--_radius-round,9999px);
background:var(--_channel-track,var(--_surface-subtle));
}

.channel-input::-moz-range-track{
block-size:0.625rem;
border-radius:var(--_radius-round,9999px);
background:var(--_channel-track,var(--_surface-subtle));
}

.channel-input::-webkit-slider-thumb{
appearance:none;
-webkit-appearance:none;
inline-size:1rem;
block-size:1rem;
margin-block-start:-0.1875rem;
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-round,9999px);
background:var(--_surface-page);
box-shadow:var(--_shadow-control);
}

.channel-input::-moz-range-thumb{
inline-size:1rem;
block-size:1rem;
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-round,9999px);
background:var(--_surface-page);
box-shadow:var(--_shadow-control);
}

.channel-input:focus-visible::-webkit-slider-thumb{
box-shadow:
var(--_shadow-control),
0 0 0 2px var(--_focus-ring);
}

.channel-input:focus-visible::-moz-range-thumb{
box-shadow:
var(--_shadow-control),
0 0 0 2px var(--_focus-ring);
}

.presets{
display:grid;
gap:var(--_space-stack-2xs);
}

.preset-grid{
display:flex;
flex-wrap:wrap;
gap:var(--_space-inline-md);
}

.preset-button{
display:inline-grid;
place-items:center;
padding:0;
border:1px solid transparent;
background:transparent;
cursor:pointer;
border-radius:var(--_radius-round,9999px);
}

.preset-button[aria-pressed="true"]{
border-color:color-mix(in srgb,var(--_focus-ring) 48%,var(--_border-subtle));
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 25%,transparent);
}

.preset-button:focus-visible{
outline:none;
border-color:color-mix(in srgb,var(--_focus-ring) 48%,var(--_border-subtle));
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 25%,transparent);
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

.control-shell.open ~ .supporting,
.control-shell.open ~ .error{
visibility:hidden;
}
`,db=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`<label class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</label>`)}
        <div class="${t=>t.controlShellClass}" part="control-shell">
            <button
                id="${t=>t.triggerId}"
                class="trigger"
                part="trigger"
                type="button"
                ?disabled="${t=>t.effectiveDisabled}"
                aria-controls="${t=>t.panelId}"
                aria-describedby="${t=>t.describedBy||null}"
                aria-expanded="${t=>t.expandedText}"
                aria-haspopup="dialog"
                aria-invalid="${t=>t.ariaInvalidText}"
                aria-labelledby="${t=>t.labelledBy}"
                @click="${t=>t.toggleOpen()}"
            >
                <violet-color-swatch
                    class="swatch"
                    part="swatch"
                    decorative
                    size="${t=>t.swatchSize}"
                    value="${t=>t.currentSelectedColor}"
                ></violet-color-swatch>
                <span class="trigger-copy">
                    <span class="${t=>t.triggerValueClass}" id="${t=>t.valueId}">${t=>t.triggerValueText}</span>
                    <span class="trigger-meta" id="${t=>t.metaId}">${t=>t.triggerMetaText}</span>
                </span>
                <span class="trigger-icon" aria-hidden="true">
                    <violet-icon icon="system/chevron-right" decorative></violet-icon>
                </span>
            </button>
            <div
                id="${t=>t.panelId}"
                class="${t=>t.panelClass}"
                part="panel"
                popover="auto"
                role="dialog"
                aria-label="${t=>t.panelLabel}"
                @toggle="${(t,e)=>t.handleToggle(e.event)}"
            >
                <div class="panel-header" part="panel-header">
                    <violet-color-swatch value="${t=>t.currentSelectedColor}" size="comfortable" decorative></violet-color-swatch>
                    <div class="preview-copy">
                        <div class="panel-title">${t=>t.panelTitleText}</div>
                    </div>
                </div>
                <div class="hex-field">
                    <label class="field-label" for="${t=>t.hexInputId}">Hex value</label>
                    <input
                        id="${t=>t.hexInputId}"
                        class="hex-input"
                        part="hex-input"
                        type="text"
                        name="${t=>t.name}"
                        inputmode="text"
                        spellcheck="false"
                        autocapitalize="off"
                        autocomplete="off"
                        ?disabled="${t=>t.effectiveDisabled}"
                        ?required="${t=>t.required}"
                        aria-invalid="${t=>t.invalid?"true":"false"}"
                        aria-describedby="${t=>t.hexHintId}"
                        @input="${(t,e)=>t.handleInput(e.event)}"
                        @change="${(t,e)=>t.handleCommit(e.event)}"
                        @blur="${(t,e)=>t.handleCommit(e.event)}"
                    />
                    <div class="hex-hint" id="${t=>t.hexHintId}">Use a 3- or 6-digit hex color.</div>
                </div>
                <div class="channels" part="channels">
                    <div class="channel">
                        <div class="channel-header">
                            <label class="field-label" for="${t=>t.hueInputId}">Hue</label>
                            <span class="channel-value">${t=>Math.round(t.hue)}deg</span>
                        </div>
                        <input
                            id="${t=>t.hueInputId}"
                            class="channel-input"
                            style="--_channel-track: linear-gradient(90deg, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%);"
                            type="range"
                            min="0"
                            max="360"
                            step="1"
                            :value="${t=>t.hue}"
                            @input="${(t,e)=>t.handleHueInput(e.event)}"
                            @change="${(t,e)=>t.handleHueCommit(e.event)}"
                        />
                    </div>
                    <div class="channel">
                        <div class="channel-header">
                            <label class="field-label" for="${t=>t.saturationInputId}">Saturation</label>
                            <span class="channel-value">${t=>Math.round(t.saturation)}%</span>
                        </div>
                        <input
                            id="${t=>t.saturationInputId}"
                            class="channel-input"
                            style="${t=>t.saturationTrackStyle}"
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            :value="${t=>t.saturation}"
                            @input="${(t,e)=>t.handleSaturationInput(e.event)}"
                            @change="${(t,e)=>t.handleSaturationCommit(e.event)}"
                        />
                    </div>
                    <div class="channel">
                        <div class="channel-header">
                            <label class="field-label" for="${t=>t.lightnessInputId}">Lightness</label>
                            <span class="channel-value">${t=>Math.round(t.lightness)}%</span>
                        </div>
                        <input
                            id="${t=>t.lightnessInputId}"
                            class="channel-input"
                            style="${t=>t.lightnessTrackStyle}"
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            :value="${t=>t.lightness}"
                            @input="${(t,e)=>t.handleLightnessInput(e.event)}"
                            @change="${(t,e)=>t.handleLightnessCommit(e.event)}"
                        />
                    </div>
                </div>
                <div class="presets" part="presets">
                    <div class="field-label">Suggested swatches</div>
                    <div class="preset-grid">
                        ${B(t=>t.presets,u`
                                <button
                                    class="preset-button"
                                    type="button"
                                    aria-label="${(t,e)=>e.parent.presetAriaLabel(t)}"
                                    aria-pressed="${(t,e)=>String(e.parent.currentDisplayColor===t)}"
                                    @click="${(t,e)=>e.parent.applyPreset(t)}"
                                >
                                    <violet-color-swatch decorative shape="circle" value="${t=>t}"></violet-color-swatch>
                                </button>
                            `)}
                    </div>
                </div>
                <slot name="presets"></slot>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`<p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>`)}
        ${v(t=>!!t.displayErrorText,u`<p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>`)}
    </div>
`,me=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;constructor(){super(),this.#t="",this.#o="",this.#i=!1,this.#r=()=>{this.open&&this.positionPanel()},this.open=!1,this.hue=0,this.saturation=0,this.lightness=0,this.hexDraft="",this.validationInvalid=!1;let e=Ed;Ed+=1,this.#e=this.attachInternals(),this.labelId=`violet-color-picker-label-${e}`,this.triggerId=`violet-color-picker-trigger-${e}`,this.valueId=`violet-color-picker-value-${e}`,this.metaId=`violet-color-picker-meta-${e}`,this.panelId=`violet-color-picker-panel-${e}`,this.supportingId=`violet-color-picker-supporting-${e}`,this.errorId=`violet-color-picker-error-${e}`,this.hexInputId=`violet-color-picker-hex-${e}`,this.hexHintId=`violet-color-picker-hex-hint-${e}`,this.hueInputId=`violet-color-picker-hue-${e}`,this.saturationInputId=`violet-color-picker-saturation-${e}`,this.lightnessInputId=`violet-color-picker-lightness-${e}`,this.label="",this.value="",this.name="",this.supportingText="",this.errorText="",this.disabled=!1,this.required=!1,this.invalid=!1,this.size="natural",this.syncFromColor(this.value)}connectedCallback(){super.connectedCallback(),this.#o=this.value,this.#t=this.currentSelectedColor,this.syncFromColor(this.value),this.#n(),this.syncOpenState(),window.addEventListener("resize",this.#r),window.addEventListener("scroll",this.#r,!0)}disconnectedCallback(){window.removeEventListener("resize",this.#r),window.removeEventListener("scroll",this.#r,!0),super.disconnectedCallback()}valueChanged(){this.$fastController.isConnected&&(this.#i||(this.#t=this.currentSelectedColor),this.syncFromColor(this.value),this.#n())}disabledChanged(){this.effectiveDisabled&&this.open&&this.close(),this.$fastController.isConnected&&this.#n()}requiredChanged(){this.$fastController.isConnected&&this.#n()}invalidChanged(){this.$fastController.isConnected&&this.#n()}errorTextChanged(){this.$fastController.isConnected&&this.#n()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}get presets(){return lb}get currentDisplayColor(){return At(this.value)??yi({h:this.hue,s:this.saturation,l:this.lightness})}get currentSelectedColor(){return At(this.value)??""}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText})}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get labelledBy(){let e=[];return this.label&&e.push(this.labelId),e.push(this.valueId,this.metaId),e.join(" ")}get panelLabel(){return this.label?`${this.label} color picker`:"Color picker"}get panelTitleText(){return this.value?"Selected color":"No color selected"}get controlShellClass(){return`control-shell${this.open?" open":""}`}get panelClass(){return`panel${this.open?" open":""}`}get expandedText(){return String(this.open)}get ariaInvalidText(){return this.invalid&&!this.effectiveDisabled?"true":"false"}get isInvalid(){return!this.effectiveDisabled&&this.invalid}get swatchSize(){return this.size}get triggerValueClass(){return this.value?"trigger-value":"trigger-value placeholder"}get triggerValueText(){return this.value||"Choose color"}get triggerMetaText(){return this.value?"Adjust color":"Select a color"}get saturationTrackStyle(){return`--_channel-track: ${Sd(this.hue,this.lightness)};`}get lightnessTrackStyle(){return`--_channel-track: ${zd(this.hue,this.saturation)};`}toggleOpen(){if(this.effectiveDisabled)return;let e=this.panelElement;e&&(e.matches(":popover-open")?e.hidePopover():e.showPopover())}close(){this.panelElement?.matches(":popover-open")&&this.panelElement.hidePopover()}handleToggle(e){this.open=e.newState==="open",this.syncOpenState(),this.open?(this.positionPanel(),requestAnimationFrame(()=>{this.positionPanel(),this.hexInputElement?.focus(),this.hexInputElement?.select()})):(this.hexDraft=this.currentSelectedColor,this.syncHexInputValue())}handleHexInput(e){e.stopPropagation();let i=e.currentTarget;this.hexDraft=i.value;let o=At(i.value);!o||i.value.trim().replace(/^#/,"").length!==6||this.applyColor(o,!0,!1)}handleInput(e){this.handleHexInput(e)}handleHexCommit(e){let i=e.currentTarget,o=At(i.value);if(!o){this.hexDraft=this.currentSelectedColor,this.syncHexInputValue();return}this.applyColor(o,!0,!0)}handleCommit(e){this.handleHexCommit(e)}handleChannelInput(e,i){i.stopPropagation();let o=i.currentTarget,r=Number(o.value);this.updateChannel(e,r),this.commitFromChannels(!0,!1)}handleChannelCommit(e,i){let o=i.currentTarget,r=Number(o.value);this.updateChannel(e,r),this.commitFromChannels(!0,!0)}handleHueInput(e){this.handleChannelInput("h",e)}handleHueCommit(e){this.handleChannelCommit("h",e)}handleSaturationInput(e){this.handleChannelInput("s",e)}handleSaturationCommit(e){this.handleChannelCommit("s",e)}handleLightnessInput(e){this.handleChannelInput("l",e)}handleLightnessCommit(e){this.handleChannelCommit("l",e)}applyPreset(e){this.applyColor(e,!0,!0)}presetAriaLabel(e){return`Use ${e}`}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#o,this.syncFromColor(this.value),this.#n()}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}get panelElement(){return this.shadowRoot?.querySelector(".panel")??null}get controlShellElement(){return this.shadowRoot?.querySelector(".control-shell")??null}get hexInputElement(){return this.shadowRoot?.querySelector(".hex-input")??null}syncFromColor(e){let i=At(e),o=kd(i||ab);o&&(this.hue=o.h,this.saturation=o.s,this.lightness=o.l,this.hexDraft=i??"",this.syncHexInputValue())}updateChannel(e,i){switch(e){case"h":this.hue=$t(i,0,360);break;case"s":this.saturation=$t(i,0,100);break;case"l":this.lightness=$t(i,0,100);break}}commitFromChannels(e,i){let o=yi({h:this.hue,s:this.saturation,l:this.lightness});this.applyColor(o,e,i)}applyColor(e,i,o){let r=At(e);if(!r)return;let n=r!==this.currentSelectedColor;n&&(this.#i=!0,this.value=r,this.#i=!1),this.hexDraft=r,this.syncFromColor(r),this.#n(),i&&n&&this.$emit("input",{value:r}),o&&r!==this.#t&&(this.#t=r,this.$emit("change",{value:r}))}#n(){if(this.#e.setFormValue(this.value||null),this.effectiveDisabled){this.validationInvalid=!1,this.removeAttribute("data-invalid"),this.#e.setValidity({});return}if(this.invalid){this.validationInvalid=!0,this.setAttribute("data-invalid",""),this.#e.setValidity({customError:!0},(this.errorText??"").trim()||"The selected color is invalid.");return}if(this.validationInvalid=!1,this.removeAttribute("data-invalid"),this.required&&!this.value){this.#e.setValidity({valueMissing:!0},(this.errorText??"").trim()||"Select a color.");return}this.#e.setValidity({})}syncHexInputValue(){let e=this.hexInputElement;!e||e.value===this.hexDraft||(e.value=this.hexDraft)}syncOpenState(){this.controlShellElement?.classList.toggle("open",this.open),this.panelElement?.classList.toggle("open",this.open),this.panelElement&&(this.panelElement.style.opacity=this.open?"1":"0",this.panelElement.style.transform=this.open?"translateY(0)":"translateY(calc(var(--_space-stack-xs) * -1))")}positionPanel(){let e=this.panelElement,i=this.shadowRoot?.querySelector(".trigger");if(!e||!i)return;let o=i.getBoundingClientRect(),r=8,n=6,s=o.left,a=o.bottom+n,l=Math.min(Math.max(o.width,320),window.innerWidth-r*2);e.style.width=`${l}px`,e.style.left=`${Math.max(r,s)}px`,e.style.top=`${Math.max(r,a)}px`,requestAnimationFrame(()=>{let d=e.getBoundingClientRect();d.right>window.innerWidth-r&&(s=Math.max(r,window.innerWidth-d.width-r)),d.bottom>window.innerHeight-r&&(a=Math.max(r,o.top-d.height-n)),e.style.left=`${s}px`,e.style.top=`${a}px`})}};c(me.prototype,"label");c(me.prototype,"value");c(me.prototype,"name");c({attribute:"supporting-text"})(me.prototype,"supportingText");c({attribute:"error-text"})(me.prototype,"errorText");c({mode:"boolean"})(me.prototype,"disabled");Y(me.prototype);c({mode:"boolean"})(me.prototype,"required");c({mode:"boolean"})(me.prototype,"invalid");c(me.prototype,"size");f(me.prototype,"open");f(me.prototype,"hue");f(me.prototype,"saturation");f(me.prototype,"lightness");f(me.prototype,"hexDraft");f(me.prototype,"validationInvalid");var Td={name:"violet-color-picker",template:db,styles:cb,shadowOptions:{delegatesFocus:!0}};var ub=g`
    ${$}

:host{
display:inline-grid;
color:inherit;
}

:host([size="compact"]){
--_swatch-size:1rem;
}

:host([size="natural"]){
--_swatch-size:1.25rem;
}

:host([size="comfortable"]){
--_swatch-size:1.5rem;
}

.swatch{
position:relative;
inline-size:var(--_swatch-size,1.25rem);
block-size:var(--_swatch-size,1.25rem);
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
box-shadow:inset 0 0 0 1px color-mix(in srgb,white 24%,transparent);
overflow:hidden;
background:
linear-gradient(45deg,color-mix(in srgb,var(--_text-primary) 6%,transparent) 25%,transparent 25%,transparent 75%,color-mix(in srgb,var(--_text-primary) 6%,transparent) 75%),
linear-gradient(45deg,color-mix(in srgb,var(--_text-primary) 6%,transparent) 25%,transparent 25%,transparent 75%,color-mix(in srgb,var(--_text-primary) 6%,transparent) 75%),
var(--_swatch-color,transparent);
background-position:
0 0,
0.375rem 0.375rem,
0 0;
background-size:
0.75rem 0.75rem,
0.75rem 0.75rem,
auto;
}

:host([shape="circle"]) .swatch{
border-radius:var(--_radius-round);
}
`,hb=u`
    <span
        class="swatch"
        part="swatch"
        role="${t=>t.decorative?"presentation":"img"}"
        aria-label="${t=>t.decorative?null:t.ariaLabel}"
        style="${t=>`--_swatch-color: ${t.normalizedValue||"transparent"};`}"
    ></span>
`,ti=class extends b{constructor(){super(),this.value="",this.label="",this.decorative=!1,this.shape="square",this.size="natural"}get normalizedValue(){return At(this.value)??""}get ariaLabel(){return this.label||this.normalizedValue||"No color selected"}};c(ti.prototype,"value");c(ti.prototype,"label");c({mode:"boolean"})(ti.prototype,"decorative");c(ti.prototype,"shape");c(ti.prototype,"size");var Id={name:"violet-color-swatch",template:hb,styles:ub};function it(t){return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"")}function qe(t){let e=t.closest("violet-option-group");return!!(t.disabled||e?.disabled)}function vo(t){let e=t.localName,i=customElements.get("violet-option");return Array.from(t.querySelectorAll("violet-option")).filter(o=>o.closest(e)!==t?!1:(i&&!(o instanceof i)&&customElements.upgrade(o),!0))}function ve(t){return t.filter(e=>!qe(e))}function bt(t,e){return e===null?t.find(i=>i.selected&&!qe(i))??null:t.find(i=>i.value===e&&!qe(i))??null}function go(t,e,i){if(t.length===0)return-1;let o=e;for(let r=0;r<t.length;r+=1)if(o=(o+i+t.length)%t.length,t[o]&&!qe(t[o]))return o;return-1}function yn(t,e,i){let o=ve(t);if(o.length===0||!e)return null;let r=it(e.trim()),n=i===null?-1:typeof i=="string"?o.findIndex(a=>a.value===i):o.indexOf(i);return(n>=0?[...o.slice(n+1),...o.slice(0,n+1)]:o).find(a=>it(a.labelText).startsWith(r))??null}function bo(t){return e=>{let i=e.type.observedAttributes;i.includes(t)||i.push(t)}}function yo(t,e,i){i===null?t.hasAttribute(e)&&t.removeAttribute(e):t.getAttribute(e)!==i&&t.setAttribute(e,i)}function xo(t,e,i,o){return e&&t.includes(e)?e:e?t.find(r=>r.value===e.value)??o:i!==""?t.find(r=>r.value===i)??o:o}function wo(t,e){for(let i of t.composedPath())if(i instanceof Element&&i.localName==="violet-option"){let o=i;return e.includes(o)&&!qe(o)?o:null}return null}function _o(t,e,i){let o=new Set(e);for(let r of t)r.groupDisabled=!!r.closest("violet-option-group")?.disabled,r.selected=o.has(r),r.active=i!==null&&r===i}var xn=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Co=0,pb=g`
    ${O}

:host{
position:relative;
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
}

.field{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
gap:0;
}

.control-shell{
position:relative;
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
}

.control-shell.open{
z-index:var(--_layer-raised);
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-frame{
box-sizing:border-box;
display:flex;
align-items:center;
gap:var(--_space-inline-sm);
inline-size:100%;
min-inline-size:0;
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control-frame:hover{
box-shadow:var(--_field-shadow-hover);
}

.control-frame:focus-within,
.control-shell.open .control-frame{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .control-frame{
border-color:var(--_danger-border);
}

.input{
flex:1 1 auto;
min-inline-size:0;
border:0;
background:transparent;
color:inherit;
font:inherit;
font-size:var(--_control-body-size);
line-height:1;
outline:none;
}

.input::placeholder{
color:var(--_field-placeholder);
}

.caret{
inline-size:0.4375rem;
block-size:0.4375rem;
flex:0 0 auto;
margin-inline-end:2px;

border-right:1.5px solid currentColor;
border-bottom:1.5px solid currentColor;
color:var(--_text-muted);
transform:translateY(-1px) rotate(45deg);
pointer-events:none;
}






.panel{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
z-index:var(--_layer-popover);
inline-size:var(--_panel-inline-size,auto);
max-inline-size:calc(100vw - 8px);
max-block-size:min(18rem,60vh);
padding:var(--_space-inline-sm);

border:thin solid transparent;
border-radius:var(--_radius-lg);
overflow:hidden;
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
color:inherit;
}

.panel[hidden]{
display:none;
}

.listbox{

--_option-active-ring:var(--_focus-ring);
display:grid;
gap:2px;
max-block-size:inherit;
overflow:auto;
}

.empty{
padding:var(--_space-inline-sm) var(--_space-inline-md);
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

.control-shell.open ~ .supporting,
.control-shell.open ~ .error{
visibility:hidden;
}

@media (forced-colors:active){
.control-frame{
border-color:ButtonText;
}

.control-frame:focus-within,
.control-shell.open .control-frame{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
border-color:GrayText;
}
}
`,fb=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <div class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</div>
            `)}
        <div class="control-shell" part="control-shell">
            <div class="control-frame" part="control-frame" @click="${t=>t.handleControlClick()}">
                <input
                    id="${t=>t.inputId}"
                    class="input"
                    part="input"
                    type="text"
                    name="${t=>t.name}"
                    placeholder="${t=>t.placeholder}"
                    :value="${t=>t.value}"
                    ?disabled="${t=>t.effectiveDisabled}"
                    ?required="${t=>t.required}"
                    role="combobox"
                    autocomplete="off"
                    aria-autocomplete="list"
                    aria-expanded="false"
                    aria-controls="${t=>t.listboxId}"
                    aria-labelledby="${t=>t.label?t.labelId:null}"
                    aria-describedby="${t=>t.describedBy||null}"
                    aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                    @focus="${t=>t.handleInputFocus()}"
                    @focusout="${(t,e)=>t.handleFocusOut(e.event)}"
                    @input="${(t,e)=>t.handleInput(e.event)}"
                    @change="${(t,e)=>t.handleCommit(e.event)}"
                    @keydown="${(t,e)=>t.handleKeydown(e.event)}"
                />
                <span class="caret" part="caret" aria-hidden="true"></span>
            </div>

            <div class="panel" part="panel" popover="manual" hidden>
                <div
                    id="${t=>t.listboxId}"
                    class="listbox"
                    part="listbox"
                    role="listbox"
                    aria-label="${t=>t.label||t.placeholder||"Options"}"
                >
                    <slot
                        @slotchange="${t=>t.handleSlotChange()}"
                        @request-select="${(t,e)=>t.handleRequestSelect(e.event)}"
                    ></slot>
                </div>
                ${v(t=>t.visibleOptions.length===0,u`
                        <div class="empty" part="empty-state">No matching options</div>
                    `)}
            </div>
        </div>

        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,ge=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i=!1;#r=null;#n=null;#s=null;#a=!1;#c=!1;#l=!1;#u="";#d=!1;#h=!1;#p=()=>{this.open&&this.#z()};#f=e=>{this.open&&(e.composedPath().includes(this)||this.#g())};#m=new MutationObserver(e=>{e.some(i=>i.target!==this)&&this.handleSlotChange()});constructor(){super(),this.#e=this.attachInternals(),this.#t="",this.#o=null,this.open=!1,this.validationMessageText="",this.label="",this.placeholder="",this.supportingText="",this.errorText="",this.value="",this.activeValue="",this.selectedOptionValue="",this.name="",this.required=!1,this.disabled=!1,this.invalid=!1,this.openOnFocus=!1,Co+=1,this.inputId=`violet-combobox-input-${Co}`,this.labelId=`violet-combobox-label-${Co}`,this.listboxId=`violet-combobox-listbox-${Co}`,this.supportingId=`violet-combobox-supporting-${Co}`,this.errorId=`violet-combobox-error-${Co}`}connectedCallback(){super.connectedCallback(),this.ownerDocument.addEventListener("pointerdown",this.#f,!0),window.addEventListener("resize",this.#p),window.addEventListener("scroll",this.#p,!0),this.#m.observe(this,{childList:!0,subtree:!0,characterData:!0,attributes:!0,attributeFilter:["value","label","disabled"]}),this.#i=this.hasAttribute("value")&&this.getAttribute("value")==="",this.#a=this.#i,this.handleSlotChange(),this.#t=this.getAttribute("value")??this.value,this.#o=this.#r?this.#r.value:null,this.#u=this.#b(),this.#_(),this.openChanged()}disconnectedCallback(){this.#m.disconnect(),this.ownerDocument.removeEventListener("pointerdown",this.#f,!0),window.removeEventListener("resize",this.#p),window.removeEventListener("scroll",this.#p,!0),this.#h=!1,this.#d=!1,super.disconnectedCallback()}get options(){return vo(this)}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}get visibleOptions(){T.track(this,"visibleOptions");let e=it(this.value.trim());return e?this.options.filter(i=>it(i.labelText).includes(e)):this.options}get activeOptionId(){return this.#s&&this.visibleOptions.includes(this.#s)?this.#s.optionId:""}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get displayErrorText(){T.track(this,"displayErrorText");let e=this.required&&this.#r===null&&!this.value.trim();return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:e?"Please choose an option.":""})}formStateRestoreCallback(e){typeof e=="string"&&(this.#S(null),this.options.forEach(i=>{i.selected=!1}),this.#a=e==="",this.value=e,this.handleSlotChange(),this.#u=this.#b())}formResetCallback(){if(this.#S(null),this.#k(null),this.open=!1,this.options.forEach(e=>{e.selected=!1}),this.#o!==null){let e=bt(this.options,this.#o);this.#a=e===null&&this.#o==="",e?(this.#S(e),this.value=e.labelText):this.value=this.#t}else this.#i?(this.#a=!0,this.value=""):(this.#a=!1,this.value=this.#t);this.handleSlotChange(),this.#u=this.#b()}handleSlotChange(){let e=this.options,i=this.open&&this.#r===null&&this.#n===null,o=this.#r&&e.includes(this.#r)&&!qe(this.#r)&&(this.#r.value===this.#n||!this.#r.hasAttribute("value"))?this.#r:null,r=o,n=o!==null||this.#n!==null;if(!r&&this.#n!==null&&!i&&(r=bt(e,this.#n)),!r&&!i){let l=this.value!==""?this.value:this.#a?"":null;r=bt(e,l),!r&&it(this.value)!==""&&(r=e.find(d=>!qe(d)&&it(d.labelText??d.textContent??"")===it(this.value))??null)}if(r)this.#a=!1,this.#S(r),(!this.open||n||!this.value||this.value===r.value||it(this.value)===it(r.labelText))&&(this.value=r.labelText),this.open||(this.#u=this.#b());else if(this.#r!==null||this.#n!==null||!this.open&&!this.value){let l=this.#b();this.#S(null),!this.open&&this.#b()!==l&&(this.#u=this.#b())}let s=this.visibleOptions,a=xo(s,this.#s,this.activeValue,s[0]??null);a===this.#s?this.#T():this.#k(a),this.#_(),T.notify(this,"visibleOptions")}handleInputFocus(){this.#h=!0,this.#d=!1,!this.effectiveDisabled&&this.openOnFocus&&this.show()}handleControlClick(){return this.effectiveDisabled||(this.#D?.focus(),this.show()),!0}handleFocusOut(e){let i=e.relatedTarget,o=this.#d;this.#d=!1,this.#h=!1;let r=this.open&&i&&!this.contains(i)&&!this.shadowRoot?.contains(i)?this.#g():!1;return o&&!r&&this.#v(),!0}handleInput(e){e.stopPropagation();let i=e.currentTarget;this.#a=!1,this.value=i?.value??"",this.open=!0;let o=this.selectedOptionValue,r=this.#r?.labelText??"";if((!this.#r||it(r)!==it(this.value))&&this.#S(null),this.#k(this.visibleOptions[0]??null),this.#_(),this.selectedOptionValue!==o){let n=this.#w();this.$emit("input",n),this.#y("change",n);return}this.$emit("input",{value:this.value})}handleCommit(e){let i=e.currentTarget;if(this.value=i?.value??"",this.#_(),this.open&&this.#h&&i&&this.shadowRoot?.activeElement!==i){this.#d=!0;return}this.#v()}#v(){this.#b()!==this.#u&&this.#y("change",{value:this.value})}handleKeydown(e){switch(e.key){case"ArrowDown":return e.preventDefault(),e.altKey?this.show():(this.show(),this.#E(1)),!1;case"ArrowUp":return e.preventDefault(),e.altKey?this.open&&this.#g():(this.show(),this.#E(-1)),!1;case"Enter":if(this.open&&this.#s&&this.visibleOptions.includes(this.#s)&&!qe(this.#s))return e.preventDefault(),this.#x(this.#s),!1;break;case"Tab":this.open&&this.#g();break;case"Escape":if(this.open)return e.preventDefault(),this.#g(),!1;break}return!0}handleRequestSelect(e){e.stopPropagation();let i=wo(e,this.options);if(i)return this.#x(i),!0;let o=e.detail?.value??"";return this.selectValue(o),!0}valueChanged(){if(this.value!==""&&(this.#a=!1),this.$fastController.isConnected){let e=this.visibleOptions;this.#s&&!e.includes(this.#s)?this.#k(e[0]??null):this.#T(),this.#_()}T.notify(this,"visibleOptions")}activeValueChanged(){this.#c||!this.$fastController.isConnected||(this.#s=this.visibleOptions.find(e=>e.value===this.activeValue&&!qe(e))??null,this.#T())}selectedOptionValueChanged(){this.#l||(this.#n=this.selectedOptionValue===""?null:this.selectedOptionValue,this.$fastController.isConnected&&(this.#r=this.#n===null?null:bt(this.options,this.#n),(this.#r||this.#n===null)&&(this.value=this.#r?.labelText??""),this.#u=this.#b(),this.#T(),this.#_()))}requiredChanged(){this.#_()}disabledChanged(){this.#_()}invalidChanged(){this.#_()}errorTextChanged(){this.#_()}openChanged(){let e=this.#B,i=this.#j,o=this.#D;e?.classList.toggle("open",this.open),i?.toggleAttribute("hidden",!this.open),i?.isConnected&&i.matches(":popover-open")!==this.open&&(this.open?i.showPopover():i.hidePopover()),this.open&&this.#z(),o?.setAttribute("aria-expanded",String(this.open)),this.open&&requestAnimationFrame(()=>{this.#z()})}show(){if(this.effectiveDisabled)return;let e=this.open;this.open=!0;let i=this.visibleOptions,o=this.#s!==null&&i.includes(this.#s);if(!e||!o){let r=this.#r!==null&&i.includes(this.#r)?this.#r:null;this.#k(r??i[0]??null)}else this.#T()}hide(e){if(this.open=!1,e){this.value=this.#r?.labelText??"";let i=this.#D;i&&i.value!==this.value&&(i.value=this.value)}this.#T(),this.#_(),T.notify(this,"visibleOptions")}#g(){let e=this.value;return this.hide(!0),this.value===e?!1:(this.$emit("input",{value:this.value}),this.#y("change",{value:this.value}),!0)}selectValue(e){let i=ve(this.options).find(o=>o.value===e)??null;i&&this.#x(i)}#x(e){this.#a=!1;let i=this.selectedOptionValue!==e.value,o=!i&&this.value===e.labelText;if(this.#S(e),this.value=e.labelText,this.#k(e),this.hide(!1),this.#T(),this.#_(),o)return;let r=i?{...this.#w(),label:e.labelText}:{value:this.value};this.$emit("input",r),this.#y("change",r)}#w(){return{value:this.value,selectedOptionValue:this.selectedOptionValue}}#b(){return`${this.value}\0${this.selectedOptionValue}`}#y(e,i){this.#u=this.#b(),this.$emit(e,i)}#S(e){this.#r=e,this.#n=e?e.value:null,this.#l=!0;try{this.selectedOptionValue=e?.value??""}finally{this.#l=!1}}#k(e){this.#s=e,this.#T(),this.#c=!0;try{this.activeValue=e?.value??""}finally{this.#c=!1}}#E(e){let i=this.visibleOptions,o=this.#s?i.indexOf(this.#s):-1,r=go(i,o<0?e===1?-1:0:o,e);this.#k(r>=0?i[r]??null:null),this.#$()}#$(){this.#s?.shadowRoot?.querySelector('[part="control"]')?.scrollIntoView({block:"nearest"})}#T(){let e=new Set(this.visibleOptions);for(let o of this.options)o.hidden=!e.has(o);let i=this.#s&&e.has(this.#s)?this.#s:null;_o(this.options,this.#r?[this.#r]:[],i),this.#F()}#F(){let e=this.#D;e&&(e.ariaActiveDescendantElement=this.open&&this.#s&&this.visibleOptions.includes(this.#s)?this.#s:null)}#z(){let e=this.#j,i=this.#M;if(!e||!i)return;let o=i.getBoundingClientRect(),r=4,n=-1,s=o.left,a=o.bottom+n,l=Math.min(o.width,window.innerWidth-r*2);e.style.width=`${l}px`,e.style.left=`${Math.max(r,s)}px`,e.style.top=`${Math.max(r,a)}px`,requestAnimationFrame(()=>{let d=e.getBoundingClientRect();d.right>window.innerWidth-r&&(s=Math.max(r,window.innerWidth-d.width-r)),d.bottom>window.innerHeight-r&&(a=Math.max(r,o.top-d.height+1)),e.style.left=`${s}px`,e.style.top=`${a}px`})}get#B(){return this.shadowRoot?.querySelector(".control-shell")??null}get#j(){return this.shadowRoot?.querySelector(".panel")??null}get#M(){return this.shadowRoot?.querySelector(".control-frame")??null}get#D(){return this.shadowRoot?.querySelector('input[role="combobox"]')??null}get#A(){return this.effectiveDisabled?null:this.#r?this.#r.value:this.value||null}#_(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector('input[role="combobox"]'),i=this.displayErrorText,o=i||(this.errorText??"").trim()||"Please choose an option.",r=this.#A,n=!this.effectiveDisabled&&this.invalid;if(this.validationMessageText!==i&&(this.validationMessageText=i,T.notify(this,"displayErrorText")),this.#e.ariaInvalid=n?"true":"false",this.#e.setFormValue(r,r),this.effectiveDisabled){this.#e.setValidity({});return}if(this.invalid){this.#e.setValidity({customError:!0},o,e??void 0);return}if(this.required&&this.#r===null&&!this.value.trim()){this.#e.setValidity({valueMissing:!0},o,e??void 0);return}this.#e.setValidity({})}};xn([f],ge.prototype,"open",void 0);xn([f],ge.prototype,"validationMessageText",void 0);xn([f],ge.prototype,"activeValue",void 0);xn([f],ge.prototype,"selectedOptionValue",void 0);c(ge.prototype,"label");c(ge.prototype,"placeholder");c({attribute:"supporting-text"})(ge.prototype,"supportingText");c({attribute:"error-text"})(ge.prototype,"errorText");c({mode:"fromView"})(ge.prototype,"value");c(ge.prototype,"name");c({mode:"boolean"})(ge.prototype,"required");c({mode:"boolean"})(ge.prototype,"disabled");Y(ge.prototype);c({mode:"boolean"})(ge.prototype,"invalid");c({mode:"boolean"})(ge.prototype,"open");c({attribute:"open-on-focus",mode:"boolean"})(ge.prototype,"openOnFocus");var $d={name:"violet-combobox",template:fb,styles:pb,shadowOptions:{delegatesFocus:!0}};var mb=g`
    ${$}

:host{
display:contents;
}

.message{
margin:0;
overflow-wrap:anywhere;
}

.error{
margin-block-start:var(--_space-md);
}

.error[hidden]{
display:none;
}

.footer{
display:flex;
flex-wrap:wrap;
justify-content:flex-end;
gap:var(--_space-sm);
}

.confirm violet-spinner{
color:currentColor;
}
`,vb=u`
    <violet-dialog
        class="dialog"
        part="dialog"
        type="alert"
        no-close-button
        :returnFocusTo="${t=>t.returnFocusTo}"
        ?open="${t=>t.open}"
        @open-change="${(t,e)=>t.handleOpenChange(e.event)}"
        @request-close="${(t,e)=>t.handleRequestClose(e.event)}"
    >
        ${v(t=>!!t.heading,u`<span slot="title" part="heading">${t=>t.heading}</span>`)}
        <p class="message" part="message" ?hidden="${t=>!t.message}">${t=>t.message}</p>
        <violet-alert
            class="error"
            part="error"
            tone="danger"
            announcement="assertive"
            ?hidden="${t=>!t.errorMessage}"
        >${t=>t.errorMessage}</violet-alert>
        <div class="footer" slot="footer" part="footer">
            <violet-button
                class="cancel"
                part="cancel-button"
                appearance="secondary"
                ?disabled="${t=>t.busy}"
                @click="${t=>t.handleCancel()}"
            >${t=>t.cancelLabel}</violet-button>
            <violet-button
                class="confirm"
                part="confirm-button"
                appearance="${t=>t.destructive?"danger":"primary"}"
                aria-description="${t=>t.busy?"Working":null}"
                @click="${t=>t.handleConfirm()}"
            >
                ${v(t=>t.busy,u`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
                ${t=>t.confirmLabel}
            </violet-button>
        </div>
    </violet-dialog>
`,Ge=class extends b{#e=void 0;constructor(){super(),this.open=!1,this.heading="",this.message="",this.confirmLabel="Confirm",this.cancelLabel="Cancel",this.destructive=!1,this.busy=!1,this.errorMessage="",this.returnFocusTo=null}show(){this.open=!0}hide(){this.open=!1}openChanged(){this.$fastController.isConnected&&this.#e===void 0&&(this.#e=null)}disconnectedCallback(){super.disconnectedCallback(),this.#e=void 0}handleOpenChange(e){if(e.target!==this.#i)return;if(e.stopPropagation(),e.detail.open){this.#o(),this.#e!==void 0&&this.#t(!0);return}if(!this.open){this.#e!==void 0&&this.#t(!1);return}if(this.busy){this.#e=void 0,queueMicrotask(()=>{this.open&&this.isConnected&&this.#i?.show()});return}let i=e.detail.reason??(typeof this.#e=="string"?this.#e:"cancel");this.#e=i,this.open=!1,this.#e=void 0,this.$emit("cancel"),this.$emit("open-change",{open:!1,reason:i})}handleRequestClose(e){return e.target!==this.#i||(e.stopPropagation(),this.busy&&e.preventDefault()),!0}handleCancel(){let e=this.#i;this.busy||!this.open||!e?.open||(this.#e="cancel",e.hide())}handleConfirm(){this.busy||!this.open||this.$emit("confirm")}#t(e){let i=this.#e;this.#e=void 0,this.$emit("open-change",i?{open:e,reason:i}:{open:e})}#o(){let e=this.busy?this.#r:this.#n;e?.focus(),!(!e||this.shadowRoot?.activeElement===e)&&requestAnimationFrame(()=>{this.open&&this.isConnected&&this.shadowRoot?.activeElement!==e&&e.focus()})}get#i(){return this.shadowRoot?.querySelector("violet-dialog")??null}get#r(){return this.shadowRoot?.querySelector(".confirm")??null}get#n(){return this.shadowRoot?.querySelector(".cancel")??null}};c({mode:"boolean"})(Ge.prototype,"open");c(Ge.prototype,"heading");c(Ge.prototype,"message");c({attribute:"confirm-label"})(Ge.prototype,"confirmLabel");c({attribute:"cancel-label"})(Ge.prototype,"cancelLabel");c({mode:"boolean"})(Ge.prototype,"destructive");c({mode:"boolean"})(Ge.prototype,"busy");c({attribute:"error-message"})(Ge.prototype,"errorMessage");var Ad={name:"violet-confirm-dialog",template:vb,styles:mb};f(Ge.prototype,"returnFocusTo");var Rd=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},gb=g`
    ${$}

:host{
display:block;
--_approval-font-size:var(--violet-approval-font-size,var(--_body-size));
--_approval-line-height:var(--violet-approval-line-height,var(--_body-line));
--_approval-caption-size:var(--violet-approval-caption-size,var(--_caption-size));
--_warning-bg-subtle:var(--violet-color-state-warning-background,#f3e8d2);
--_warning-text:var(--violet-color-state-warning-text,#92400e);
--_success-bg-subtle:var(--violet-color-state-success-background,#dfeae3);
--_success-text:var(--violet-color-state-success-text,#2c5e4b);
--_danger-bg-subtle:var(--violet-color-state-danger-background,#f7e4df);
--_danger-text:var(--violet-color-state-danger-text,#c42a1a);
}


.frame{
display:block;
--violet-card-border-color:transparent;
--violet-card-background:var(--_surface-card);
--violet-card-shadow:var(--_shadow-card);
}

.frame::part(root){
overflow:hidden;
}


.frame::part(header){
padding:0;
}

.frame::part(body){
border-block-start-color:transparent;
}


:host(:not([state="pending"])) .frame::part(footer){
display:none;
}

.header{
display:flex;
align-items:center;
justify-content:space-between;
gap:var(--_space-sm);
padding:var(--_space-sm) var(--_space-md);
background:var(--_warning-bg-subtle);
font-size:var(--violet-type-label-size,13px);
line-height:var(--_approval-line-height);
font-weight:500;
color:var(--_warning-text);
}

:host([state="approved"]) .header{
background:var(--_success-bg-subtle);
color:var(--_success-text);
}

:host([state="denied"]) .header{
background:var(--_danger-bg-subtle);
color:var(--_danger-text);
}

.header-leading{
display:flex;
align-items:center;
gap:var(--_space-sm);
min-inline-size:0;
}

.header-icon{
flex-shrink:0;
display:inline-flex;
align-items:center;
justify-content:center;
--violet-icon-size:1rem;
}

.header-title{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.status-chip{
flex-shrink:0;
margin-inline-start:auto;
padding:var(--_space-stack-2xs) var(--_space-sm);

border:1px solid transparent;
border-radius:calc(var(--_radius-md) - 2px);
background:color-mix(in srgb,currentColor 12%,transparent);
font-size:var(--_approval-caption-size);
font-weight:500;
line-height:var(--_caption-line);
color:inherit;
}



:host([state="denied"]) .status-chip{
background:transparent;
border-color:color-mix(in srgb,currentColor 40%,transparent);
}

.summary{
display:grid;
gap:var(--_space-stack-2xs);
font-size:var(--_approval-font-size);
line-height:var(--_approval-line-height);
color:var(--_text-primary);
}

.detail{
display:grid;
gap:var(--_space-stack-2xs);
margin-block-start:var(--_space-stack-xs);
font-size:var(--_approval-caption-size);
line-height:var(--_caption-line);
color:var(--_text-muted);
}

slot[name="summary"]::slotted(*),
slot[name="detail"]::slotted(*){
margin:0;
}

.detail[hidden]{
display:none;
}

.actions{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:0;
}

.actions[hidden]{
display:none;
}

@media (forced-colors:active){




.frame > *{
forced-color-adjust:none;
}


slot{
forced-color-adjust:auto;
color:CanvasText;
}

.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
}

.status-chip{
border-color:currentColor;
}

.frame::part(body){
border-block-start-color:ButtonText;
}


.header,
:host([state]) .header,
.summary,
.detail{
background:Canvas;
color:CanvasText;
}

violet-button,
violet-icon,
::slotted(violet-button),
::slotted(violet-icon){
forced-color-adjust:auto;
}
}
`,bb=u`
    <violet-card class="frame" part="root" appearance="outline" padding="medium" aria-label="Action requires approval">
        <div class="header" part="header" slot="header">
            <span class="header-leading">
                <span class="header-icon">
                    ${t=>t.state==="approved"?u`<violet-icon icon="system/checkmark" decorative></violet-icon>`:t.state==="denied"?u`<violet-icon icon="system/dismiss" decorative></violet-icon>`:u`<violet-icon icon="system/warning" decorative></violet-icon>`}
                </span>
                <span class="header-title">
                    ${t=>t.state==="approved"?"Approved":t.state==="denied"?"Denied":"Approval required"}
                </span>
            </span>
            <span class="status-chip" part="status-chip">
                ${t=>t.state==="approved"?"Confirmed":t.state==="denied"?"Blocked":"Pending"}
            </span>
        </div>
        <div class="summary" part="summary" ?hidden="${t=>!t.hasSummary}">
            <slot name="summary" @slotchange="${t=>t.handleSummarySlotChange()}"></slot>
        </div>
        <div class="detail" part="detail" ?hidden="${t=>!t.hasDetail}">
            <slot name="detail" @slotchange="${t=>t.handleDetailSlotChange()}"></slot>
        </div>
        <div class="actions" part="actions" slot="footer" ?hidden="${t=>t.state!=="pending"}">
            <slot name="actions">
                <violet-button
                    appearance="primary"
                    part="approve-button"
                    @click="${t=>t.handleApprove()}"
                >Approve</violet-button>
                <violet-button
                    appearance="secondary"
                    part="deny-button"
                    @click="${t=>t.handleDeny()}"
                >Deny</violet-button>
            </slot>
        </div>
    </violet-card>
`,Pi=class extends b{constructor(){super(),this.state="pending",this.hasSummary=!1,this.hasDetail=!1}connectedCallback(){super.connectedCallback(),Ke(),ze(),Zt(),this.handleSummarySlotChange(),this.handleDetailSlotChange()}handleApprove(){this.$emit("approve")}handleDeny(){this.$emit("deny")}handleSummarySlotChange(){let e=this.shadowRoot?.querySelector('slot[name="summary"]');this.hasSummary=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}handleDetailSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="detail"]');this.hasDetail=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}};Rd([f],Pi.prototype,"hasSummary",void 0);Rd([f],Pi.prototype,"hasDetail",void 0);c(Pi.prototype,"state");var Dd={name:"violet-approval-card",template:bb,styles:gb};var na=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},yb=g`
    ${$}

:host{
display:block;
--_composer-font-size:var(--violet-composer-font-size,var(--_body-size));
--_composer-line-height:var(--violet-composer-line-height,var(--_body-line));
--_composer-min-rows:var(--violet-composer-min-rows,3);
--_composer-max-rows:var(--violet-composer-max-rows,8);
}

.root{
display:flex;
flex-direction:column;

border:var(--_card-border-width,1px) solid transparent;
border-radius:var(--_radius-lg);
background:var(--_surface-card);
box-shadow:var(--_shadow-card);
overflow:hidden;
transition:box-shadow 0.15s ease;
}

.root:focus-within{
box-shadow:
var(--_shadow-card),
0 0 0 2px var(--_focus-ring);
}

.input-row{
display:flex;
align-items:flex-end;
gap:var(--_space-sm);
padding:var(--_space-sm) var(--_space-md);
}

.input-field{
flex:1;
min-inline-size:0;
--_surface-page:transparent;
--_surface-subtle:transparent;
--_border-subtle:transparent;
--_shadow-control:none;
--_focus-ring:transparent;
}

.input-field::part(control-frame){
min-block-size:auto;
padding:0;
border:0;
background:transparent;
box-shadow:none;
}

.input-field::part(label){
position:absolute;
inline-size:1px;
block-size:1px;
padding:0;
margin:-1px;
overflow:hidden;
clip:rect(0 0 0 0);
clip-path:inset(50%);
white-space:nowrap;
border:0;
}

.input-field::part(control){
min-block-size:calc(var(--_composer-line-height) * var(--_composer-min-rows));
max-block-size:calc(var(--_composer-line-height) * var(--_composer-max-rows));
padding-block:var(--_space-stack-xs);
resize:none;
overflow-y:auto;
field-sizing:content;
}

.actions{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:0 var(--_space-md) var(--_space-sm);
}

.actions[hidden]{
display:none;
}

.footer{
padding:var(--_space-stack-xs) var(--_space-md);
border-block-start:var(--_card-border-width,1px) solid transparent;
font-size:var(--_caption-size);
color:var(--_text-muted);
}

.footer[hidden]{
display:none;
}

@media (forced-colors:active){
.root{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
box-shadow:none;
}

.root:focus-within{
box-shadow:0 0 0 2px Highlight;
}
}
`,xb=u`
    <div class="root" part="root">
        <div class="input-row">
            <violet-text-area
                class="input-field"
                part="input"
                label="${t=>t.label}"
                placeholder="${t=>t.placeholder}"
                value="${t=>t.value}"
                ?disabled="${t=>t.disabled||t.status==="submitted"||t.status==="streaming"}"
                rows="3"
                @keydown="${(t,e)=>t.handleKeydown(e.event)}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleFieldChange(e.event)}"
            ></violet-text-area>
            ${t=>t.status==="streaming"?u`
                    <violet-icon-button
                        appearance="primary"
                        label="Stop generating"
                        part="stop-button"
                        @click="${e=>e.handleStop()}"
                    >
                        <violet-icon icon="system/stop" decorative></violet-icon>
                    </violet-icon-button>
                `:u`
                    <violet-icon-button
                        appearance="primary"
                        label="Send message"
                        part="submit-button"
                        ?disabled="${e=>!e.canSubmit}"
                        @click="${e=>e.handleSubmit()}"
                    >
                        <violet-icon icon="system/arrow-up" decorative></violet-icon>
                    </violet-icon-button>
                `}
        </div>
        <div class="actions" part="actions" ?hidden="${t=>!t.hasActions}">
            <slot name="actions" @slotchange="${t=>t.handleActionsSlotChange()}"></slot>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.hasFooter}">
            <slot name="footer" @slotchange="${t=>t.handleFooterSlotChange()}"></slot>
        </div>
    </div>
`,ot=class extends b{constructor(){super(),this.status="ready",this.placeholder="Send a message\u2026",this.label="Message",this.disabled=!1,this.value="",this.hasInput=!1,this.hasActions=!1,this.hasFooter=!1}connectedCallback(){super.connectedCallback(),$s(),ir(),this.syncInputState(),queueMicrotask(()=>this.syncTextareaHeight())}get textAreaField(){return this.shadowRoot?.querySelector("violet-text-area")}get textareaEl(){return this.textAreaField?.shadowRoot?.querySelector("textarea")}get canSubmit(){return!this.disabled&&this.status!=="submitted"&&this.status!=="streaming"&&!!this.value.trim()}handleKeydown(e){return e.isComposing||e.keyCode===229?!0:e.key==="Enter"&&!e.shiftKey?(e.preventDefault(),this.status!=="streaming"&&this.handleSubmit(),!1):!0}handleInput(e){e.stopPropagation();let i=this.textAreaField;this.value=i?.value??"",this.hasInput=!!this.value.trim(),this.syncTextareaHeight(),this.$emit("input",{value:this.value})}handleFieldChange(e){return e.stopPropagation(),!0}handleSubmit(){let e=this.textAreaField,i=e?.value.trim();if(!i||this.disabled||this.status==="submitted"||this.status==="streaming")return;this.$emit("submit",{text:i}),e&&(e.value="");let o=this.value!=="";this.value="",this.hasInput=!1,this.syncTextareaHeight(),o&&this.$emit("input",{value:this.value})}handleStop(){this.$emit("stop")}handleActionsSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="actions"]');this.hasActions=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}handleFooterSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="footer"]');this.hasFooter=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}valueChanged(){this.$fastController.isConnected&&(this.syncInputState(),queueMicrotask(()=>this.syncTextareaHeight()))}syncInputState(){this.hasInput=!!this.value.trim()}syncTextareaHeight(){let e=this.textareaEl;if(!e)return;let i=Number.parseFloat(getComputedStyle(e).lineHeight)||20,o=Number.parseFloat(getComputedStyle(this).getPropertyValue("--_composer-max-rows"))||8,r=i*o;e.style.height="auto",e.style.height=`${Math.min(e.scrollHeight,r)}px`,e.style.overflowY=e.scrollHeight>r?"auto":"hidden"}};na([f],ot.prototype,"hasInput",void 0);na([f],ot.prototype,"hasActions",void 0);na([f],ot.prototype,"hasFooter",void 0);c(ot.prototype,"status");c(ot.prototype,"placeholder");c(ot.prototype,"label");c({mode:"fromView"})(ot.prototype,"value");c({mode:"boolean"})(ot.prototype,"disabled");var Fd={name:"violet-chat-composer",template:xb,styles:yb,shadowOptions:{delegatesFocus:!0}};var wb=g`
    ${$}

:host{
display:block;
--_suggestion-font-size:var(--violet-suggestion-font-size,var(--_body-size));
--_suggestion-line-height:var(--violet-suggestion-line-height,var(--_body-line));
}

.root{
display:flex;
flex-wrap:wrap;
gap:var(--_space-sm);
}

:host([orientation="vertical"]) .root{
flex-direction:column;
flex-wrap:nowrap;
}


::slotted(*){
all:unset;
box-sizing:border-box;
display:inline-flex;
align-items:center;
min-block-size:var(--violet-size-target-natural,32px);
padding:0 var(--_space-md);
border:var(--_card-border-width,1px) solid var(--violet-color-action-secondary-border,transparent);
border-radius:var(--_radius-round);
background:var(--violet-color-action-secondary-background,var(--_surface-subtle));
font-size:var(--_suggestion-font-size);
line-height:var(--_suggestion-line-height);
color:var(--_text-primary);
cursor:pointer;
transition:background 0.15s ease,border-color 0.15s ease;
white-space:nowrap;
}

::slotted(*:hover){
background:var(--_surface-hover);
}

::slotted(*:focus-visible){
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}

@media (forced-colors:active){
::slotted(*){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
}

::slotted(*:hover){
background:Highlight;
color:HighlightText;
}
}
`,_b=u`
    <div class="root" part="root" role="group" aria-label="Suggested prompts">
        <slot @slotchange="${t=>t.ensureChipRoles()}" @click="${(t,e)=>t.handleClick(e.event)}" @keydown="${(t,e)=>t.handleKeydown(e.event)}"></slot>
    </div>
`,fr=class extends b{constructor(){super(),this.orientation="horizontal"}connectedCallback(){super.connectedCallback(),this.ensureChipRoles()}chipOf(e){let i=e;for(;i&&i.parentNode!==this;)i=i.parentNode;return i instanceof HTMLElement?i:null}handleClick(e){let i=this.chipOf(e.target);if(i){let o=i.textContent?.trim()??"";o&&this.$emit("select",{text:o})}}handleKeydown(e){let i=this.chipOf(e.target)??e.target;if((e.key==="Enter"||e.key===" ")&&this.chipOf(e.target)){e.preventDefault();let o=i.textContent?.trim()??"";return o&&this.$emit("select",{text:o}),!1}return e.key==="ArrowRight"||e.key==="ArrowDown"?(e.preventDefault(),this.focusNextChip(i,1),!1):e.key==="ArrowLeft"||e.key==="ArrowUp"?(e.preventDefault(),this.focusNextChip(i,-1),!1):!0}ensureChipRoles(){for(let e of Array.from(this.children))e.getAttribute("role")||e.setAttribute("role","button"),e.hasAttribute("tabindex")||e.setAttribute("tabindex","0")}focusNextChip(e,i){let o=Array.from(this.children),r=o.indexOf(e);if(r===-1)return;let n=o[r+i];n&&n.focus()}};c(fr.prototype,"orientation");var Md={name:"violet-chat-suggestions",template:_b,styles:wb};var Vd=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Cb=g`
    ${$}

:host{
display:flex;
flex-direction:column;
min-block-size:0;
position:relative;
overflow:hidden;
}

.scroll-region{
flex:1;
overflow-y:auto;
overflow-x:hidden;
scroll-behavior:smooth;
overscroll-behavior-y:contain;
}

.scroll-region:focus-visible{
outline:none;
box-shadow:inset 0 0 0 2px var(--_focus-ring);
}

.content{
display:flex;
flex-direction:column;
gap:var(--_space-md);
padding:var(--_space-sm);
}

.empty{
display:flex;
flex-direction:column;
align-items:center;
justify-content:center;
flex:1;
padding:var(--_space-lg);
color:var(--_text-secondary);
text-align:center;
}

.empty[hidden]{
display:none;
}

.scroll-anchor{
block-size:0;
overflow:hidden;
}
`,kb=u`
    <div class="empty" part="empty" ?hidden="${t=>!t.empty}">
        <slot name="empty"></slot>
    </div>
    <div
        class="scroll-region"
        part="scroll-region"
        role="log"
        aria-live="${t=>t.busy?"off":"polite"}"
        aria-busy="${t=>t.busy?"true":"false"}"
        tabindex="0"
        ?hidden="${t=>t.empty}"
        @scroll="${(t,e)=>t.handleScroll(e.event)}"
        @wheel="${t=>t.cancelAutoScroll()}"
        @touchstart="${t=>t.cancelAutoScroll()}"
        @pointerdown="${t=>t.cancelAutoScroll()}"
        @keydown="${t=>t.cancelAutoScroll()}"
    >
        <div class="content" part="content">
            <slot></slot>
        </div>
        <div class="scroll-anchor" id="scroll-anchor"></div>
    </div>
`,xi=class extends b{constructor(){super(),this.busy=!1,this.empty=!1,this.isOverflowing=!1,this.userScrolledAway=!1}get#e(){return this.shadowRoot?.querySelector(".scroll-region")??null}connectedCallback(){super.connectedCallback(),this.#r(),this.#n(),this.#s()}scrollToBottom(){let e=this.#e;e&&(e.scrollTop=e.scrollHeight,this.userScrolledAway=!1,this.#t=e.scrollHeight-e.scrollTop-e.clientHeight>1)}cancelAutoScroll(){return this.#t=!1,!0}#t=!1;handleScroll(e){let i=this.#e;if(!i)return;let o=i.scrollHeight-i.scrollTop-i.clientHeight;if(this.#t){o<=1&&(this.#t=!1);return}this.userScrolledAway=o>50}#o=null;#i=null;#r(){this.#o=new MutationObserver(()=>{this.#s(),this.userScrolledAway||requestAnimationFrame(()=>this.scrollToBottom())});let e=this.shadowRoot?.querySelector("slot:not([name])");e&&e.addEventListener("slotchange",()=>{this.#s(),this.userScrolledAway||requestAnimationFrame(()=>this.scrollToBottom())}),this.#o.observe(this,{childList:!0,subtree:!0,characterData:!0})}#n(){let e=this.#e;!e||typeof ResizeObserver>"u"||(this.#i=new ResizeObserver(()=>{this.#s()}),this.#i.observe(e))}#s(){requestAnimationFrame(()=>this.#a())}#a(){let e=this.#e;if(!e||this.empty){this.isOverflowing=!1;return}this.isOverflowing=e.scrollHeight-e.clientHeight>1}disconnectedCallback(){super.disconnectedCallback(),this.#o?.disconnect(),this.#o=null,this.#i?.disconnect(),this.#i=null}};Vd([f],xi.prototype,"isOverflowing",void 0);Vd([f],xi.prototype,"userScrolledAway",void 0);c({mode:"boolean"})(xi.prototype,"busy");c({mode:"boolean"})(xi.prototype,"empty");var Od={name:"violet-conversation-thread",template:kb,styles:Cb};var Pd=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Sb=g`
    ${$}

:host{
display:block;
--_msg-border-width:var(--_card-border-width,1px);
--_msg-body-size:var(--violet-message-body-size,var(--_body-size));
--_msg-body-line:var(--violet-message-body-line,var(--_body-line));
--_msg-system-size:var(--violet-message-system-size,var(--_caption-size));
--_msg-meta-size:var(--violet-message-meta-size,var(--_meta-size));
}

.root{
display:flex;
gap:var(--_space-sm);
align-items:flex-start;
}

:host([message-role="user"]) .root{
flex-direction:row-reverse;
}

.avatar{
flex-shrink:0;
}

.avatar[hidden]{
display:none;
}

.surface{
box-sizing:border-box;
display:flex;
flex-direction:column;
gap:var(--_space-sm);
max-inline-size:85%;
min-inline-size:0;
padding:var(--_space-sm) var(--_space-md);
border-radius:var(--_radius-lg);
font-size:var(--_msg-body-size);
line-height:var(--_msg-body-line);
}


:host([message-role="assistant"]) .surface{
flex:1 1 auto;
max-inline-size:100%;
padding:0;
border:var(--_msg-border-width) solid transparent;
}

:host([message-role="user"]) .surface{
background:var(--_surface-subtle);
border:var(--_msg-border-width) solid transparent;
}

:host([message-role="system"]) .surface{
background:transparent;
border:var(--_msg-border-width) solid transparent;
max-inline-size:100%;
text-align:center;
font-size:var(--_msg-system-size);
color:var(--_text-muted);
}


:host([tone="error"]) .surface{
padding:var(--_space-sm) var(--_space-md);
border-color:var(--_danger-border);
background:var(--violet-color-state-danger-background,#f7e4df);
}

:host([tone="success"]) .surface{
padding:var(--_space-sm) var(--_space-md);
border-color:var(--_success-border);
background:var(--violet-color-state-success-background,#dfeae3);
}

:host([tone="muted"]) .surface{
opacity:0.7;
}

.meta{
display:flex;
align-items:center;
gap:var(--_space-sm);
font-size:var(--_msg-meta-size);
color:var(--_text-secondary);
}

.meta[hidden]{
display:none;
}

.body{
display:flex;
flex-direction:column;
gap:var(--_space-md);
min-inline-size:0;
}

@media (forced-colors:active){
.surface{
forced-color-adjust:none;
border:var(--_msg-border-width) solid ButtonText;
background:Canvas;
}
}
`,zb=u`
    <article
        class="root"
        part="root"
        aria-label="${t=>`${t.messageRole} message`}"
        aria-busy="${t=>t.streaming?"true":null}"
    >
        <div class="avatar" part="avatar" ?hidden="${t=>!t.hasAvatar}">
            <slot name="avatar" @slotchange="${t=>t.handleAvatarSlotChange()}"></slot>
        </div>
        <div class="surface" part="surface">
            <div class="meta" part="meta" ?hidden="${t=>!t.hasMeta}">
                <slot name="meta" @slotchange="${t=>t.handleMetaSlotChange()}"></slot>
            </div>
            <div class="body" part="body">
                <slot></slot>
            </div>
        </div>
    </article>
`,ii=class extends b{constructor(){super(),this.hasAvatar=!1,this.hasMeta=!1,this.messageRole="assistant",this.tone="default",this.streaming=!1}handleAvatarSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="avatar"]');this.hasAvatar=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}handleMetaSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="meta"]');this.hasMeta=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}};Pd([f],ii.prototype,"hasAvatar",void 0);Pd([f],ii.prototype,"hasMeta",void 0);c({attribute:"message-role"})(ii.prototype,"messageRole");c(ii.prototype,"tone");c({mode:"boolean"})(ii.prototype,"streaming");var Ld={name:"violet-message",template:zb,styles:Sb};var Eb=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Tb=g`
    ${$}

:host{
display:block;
--_media-max-width:var(--violet-media-max-width,100%);
--_media-max-height:var(--violet-media-max-height,300px);
--_media-font-size:var(--violet-media-font-size,var(--_caption-size));
--_media-line-height:var(--violet-media-line-height,var(--_caption-line));
}

.root{
display:flex;
flex-direction:column;
gap:var(--_space-sm);
max-inline-size:var(--_media-max-width);
}

.preview{
border-radius:var(--_radius-md);
overflow:hidden;
}

.preview img{
display:block;
max-inline-size:100%;
max-block-size:var(--_media-max-height);
object-fit:contain;
border-radius:var(--_radius-md);
}

.preview audio{
display:block;
inline-size:100%;
}

.preview video{
display:block;
max-inline-size:100%;
max-block-size:var(--_media-max-height);
border-radius:var(--_radius-md);
}

.file-row{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:var(--_space-sm) var(--_space-md);
border:var(--_card-border-width,1px) solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_surface-card);
}

.file-icon{
flex-shrink:0;
--violet-icon-size:var(--_media-line-height);
}

.file-info{
display:flex;
flex-direction:column;
min-inline-size:0;
}

.file-name{
font-size:var(--_media-font-size);
line-height:var(--_media-line-height);
color:var(--_text-primary);
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.file-type{
font-size:calc(var(--_media-font-size) * 0.85);
color:var(--_text-secondary);
}

@media (forced-colors:active){
.file-row{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
}
}
`,Ib=u`
    <div class="root" part="root">
        ${t=>t.renderMedia()}
    </div>
`,Rt=class extends b{constructor(){super(),this.failedSrc="",this.src="",this.mediaType="",this.filename="",this.alt="",this.allowedOrigins=""}connectedCallback(){super.connectedCallback(),er()}isSourceAllowed(){let e=this.allowedOrigins.trim();if(!e)return!0;let i;try{i=new URL(this.src,document.baseURI)}catch{return!1}return i.protocol==="data:"||i.protocol==="blob:"||i.origin===location.origin?!0:i.protocol!=="http:"&&i.protocol!=="https:"?!1:e.split(/\s+/).some(o=>{try{return new URL(o).origin===i.origin}catch{return!1}})}handleImageError(){this.failedSrc=this.src}renderMedia(){if(!this.src)return u``;if(!this.isSourceAllowed()||this.failedSrc===this.src)return this.renderFileRow();let e=this.mediaType.split("/")[0].toLowerCase();return e==="image"?u`
                <div class="preview" part="preview">
                    <img src="${i=>i.src}" alt="${i=>i.alt||i.filename||"Image"}" loading="lazy" referrerpolicy="no-referrer" @error="${i=>i.handleImageError()}" />
                </div>
            `:e==="audio"?u`
                <div class="preview" part="preview">
                    <audio controls preload="metadata">
                        <source src="${i=>i.src}" type="${i=>i.mediaType}" />
                    </audio>
                </div>
            `:e==="video"?u`
                <div class="preview" part="preview">
                    <video controls preload="metadata">
                        <source src="${i=>i.src}" type="${i=>i.mediaType}" />
                    </video>
                </div>
            `:this.renderFileRow()}renderFileRow(){return u`
            <div class="file-row">
                <span class="file-icon" part="icon"><violet-icon icon="system/attach" decorative></violet-icon></span>
                <div class="file-info">
                    <span class="file-name" part="filename">${e=>e.filename||"File"}</span>
                    <span class="file-type">${e=>e.mediaType||"Unknown type"}</span>
                </div>
            </div>
        `}};Eb([f],Rt.prototype,"failedSrc",void 0);c(Rt.prototype,"src");c({attribute:"media-type"})(Rt.prototype,"mediaType");c(Rt.prototype,"filename");c(Rt.prototype,"alt");c({attribute:"allowed-origins"})(Rt.prototype,"allowedOrigins");var Bd={name:"violet-message-media",template:Ib,styles:Tb};var $b=g`
    ${$}

:host{
display:block;
--_danger-text:var(--violet-color-state-danger-text,#c42a1a);
--_status-font-size:var(--violet-status-font-size,var(--_caption-size));
--_status-line-height:var(--violet-status-line-height,var(--_caption-line));
--_status-indicator-size:var(--violet-status-indicator-size,var(--_caption-line));
--_status-dot-size:calc(var(--_status-indicator-size) * 0.375);
--_status-streaming-dot-size:calc(var(--_status-indicator-size) * 0.25);
--_status-streaming-gap:calc(var(--_status-streaming-dot-size) * 0.75);
}

.root{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:var(--_space-sm) 0;
font-size:var(--_status-font-size);
line-height:var(--_status-line-height);
color:var(--_text-secondary);
}

.indicator{
display:inline-flex;
align-items:center;
justify-content:center;
flex-shrink:0;
inline-size:var(--_status-indicator-size);
block-size:var(--_status-indicator-size);
}

.dot{
inline-size:var(--_status-dot-size);
block-size:var(--_status-dot-size);
border-radius:var(--_radius-round);
background:currentColor;
}

:host([status="submitted"]) .dot{
animation:pulse 1.4s ease-in-out infinite;
}

:host([status="streaming"]) .indicator,
:host([status="retrying"]) .indicator{
display:inline-flex;
gap:var(--_status-streaming-gap);
}

.streaming-dot{
inline-size:var(--_status-streaming-dot-size);
block-size:var(--_status-streaming-dot-size);
border-radius:var(--_radius-round);
background:currentColor;
animation:bounce 1.2s ease-in-out infinite;
}

.streaming-dot:nth-child(2){
animation-delay:0.15s;
}

.streaming-dot:nth-child(3){
animation-delay:0.3s;
}

:host([status="error"]) .root{
color:var(--_danger-text);
}

:host([status="error"]) .dot{
background:var(--_danger-text);
}

.text{
min-inline-size:0;
}

@keyframes pulse{
0%,100%{opacity:1;}
50%{opacity:0.3;}
}

@keyframes bounce{
0%,60%,100%{transform:translateY(0);}
30%{transform:translateY(-4px);}
}

@media (prefers-reduced-motion:reduce){
:host([status="submitted"]) .dot,
.streaming-dot{
animation:none;
}
}

@media (forced-colors:active){
.root{
color:ButtonText;
}

:host([status="error"]) .root{
color:LinkText;
}
}
`,Ab=u`
    <div class="root" part="root" role="status" aria-live="polite">
        <span class="indicator" part="indicator">
            ${t=>t.status==="streaming"||t.status==="retrying"?u`
                        <span class="streaming-dot" aria-hidden="true"></span>
                        <span class="streaming-dot" aria-hidden="true"></span>
                        <span class="streaming-dot" aria-hidden="true"></span>
                    `:u`<span class="dot" aria-hidden="true"></span>`}
        </span>
        <span class="text" part="text">
            <slot>${t=>t.defaultText()}</slot>
        </span>
    </div>
`,mr=class extends b{constructor(){super(),this.status="streaming"}defaultText(){switch(this.status){case"submitted":return"Thinking\u2026";case"streaming":return"Responding\u2026";case"error":return"Something went wrong";case"cancelled":return"Stopped";case"retrying":return"Retrying\u2026";default:return""}}};c(mr.prototype,"status");var Nd={name:"violet-message-status",template:Ab,styles:$b};var Rb=g`
    ${$}

:host{
display:block;
--_cursor-width:var(--violet-cursor-width,0.125em);
--_cursor-height:var(--violet-cursor-height,1em);
--_cursor-gap:var(--violet-cursor-gap,0.125em);
}

.text{
display:grid;
align-content:start;
gap:var(--_space-stack-xs);
white-space:pre-wrap;
word-break:break-word;
margin:0;
line-height:inherit;
}

.content-slot{
display:block;
}

.content-slot::slotted(*){
margin:0;
}

.cursor{
display:inline-block;
inline-size:var(--_cursor-width);
block-size:var(--_cursor-height);
background:currentColor;
vertical-align:text-bottom;
margin-inline-start:var(--_cursor-gap);
animation:blink 0.8s step-end infinite;
}

.cursor[hidden]{
display:none;
}

@keyframes blink{
50%{opacity:0;}
}

@media (prefers-reduced-motion:reduce){
.cursor{
animation:none;
}
}
`,Db=u`
    <div class="text" part="text">
        <slot class="content-slot"></slot><span class="cursor" part="cursor" ?hidden="${t=>t.state!=="streaming"}" aria-hidden="true"></span>
    </div>
`,vr=class extends b{constructor(){super(),this.state="done"}};c(vr.prototype,"state");var Hd={name:"violet-message-text",template:Db,styles:Rb};var Fb=g`
    ${$}

:host{
display:block;
--_reasoning-bg:var(--violet-reasoning-bg,transparent);
--_reasoning-border:var(--violet-reasoning-border,transparent);
--_reasoning-font-size:var(--violet-reasoning-font-size,var(--_caption-size));
--_reasoning-line-height:var(--violet-reasoning-line-height,var(--_caption-line));
--_reasoning-toggle-size:var(--violet-reasoning-toggle-size,var(--_body-size));
}





.root{
border-radius:var(--_radius-md);
background:var(--_reasoning-bg);
box-shadow:0 0 0 var(--_card-border-width,1px) var(--_reasoning-border);
}

.toggle{
all:unset;
box-sizing:border-box;
display:flex;
align-items:center;
gap:var(--_space-sm);
border-radius:var(--_radius-sm);
font-size:var(--_reasoning-toggle-size);
color:var(--_text-muted);
cursor:pointer;
}

.toggle:hover{
color:var(--_text-primary);
}

.toggle:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}

.chevron{
display:inline-flex;
transition:transform 0.2s ease;
--violet-icon-size:var(--_reasoning-line-height);
}

:host([expanded]) .chevron{
transform:rotate(90deg);
}

.streaming-indicator{
display:none;
inline-size:var(--_reasoning-font-size);
block-size:var(--_reasoning-font-size);
border-radius:var(--_radius-round);
background:currentColor;
animation:pulse 1.4s ease-in-out infinite;
}

:host([state="streaming"]) .streaming-indicator{
display:inline-block;
}


.content{
padding-block-start:var(--_space-stack-xs);
padding-inline-start:calc(var(--_reasoning-line-height) + var(--_space-sm));
font-size:var(--_reasoning-font-size);
line-height:var(--_reasoning-line-height);
color:var(--_text-muted);
white-space:pre-wrap;
word-break:break-word;
}

.content[hidden]{
display:none;
}

@keyframes pulse{
0%,100%{opacity:1;}
50%{opacity:0.3;}
}

@media (prefers-reduced-motion:reduce){
.streaming-indicator{
animation:none;
}

.chevron{
transition:none;
}
}

@media (forced-colors:active){
.root{
forced-color-adjust:none;
background:Canvas;
box-shadow:0 0 0 var(--_card-border-width,1px) ButtonText;
}

.toggle:hover{
background:Highlight;
color:HighlightText;
}
}
`,Mb=u`
    <div class="root" part="root">
        <button
            class="toggle"
            part="toggle"
            type="button"
            aria-expanded="${t=>String(t.expanded)}"
            aria-controls="reasoning-content"
            @click="${t=>t.handleToggleClick()}"
        >
            <span class="chevron"><violet-icon icon="system/chevron-right" decorative></violet-icon></span>
            ${t=>t.label}
            <span class="streaming-indicator" aria-hidden="true"></span>
        </button>
        <div
            class="content"
            part="content"
            id="reasoning-content"
            role="region"
            ?hidden="${t=>!t.expanded}"
        >
            <slot></slot>
        </div>
    </div>
`,Li=class extends b{constructor(){super(),this.expanded=!1,this.state="done",this.label="Thinking"}connectedCallback(){super.connectedCallback(),ht()}toggleExpanded(){this.expanded=!this.expanded}handleToggleClick(){this.toggleExpanded(),this.$emit("change",{expanded:this.expanded})}};c({mode:"boolean"})(Li.prototype,"expanded");c(Li.prototype,"state");c(Li.prototype,"label");var jd={name:"violet-reasoning-block",template:Mb,styles:Fb};var Vb=g`
    ${$}

:host{
display:inline-flex;
--_citation-font-size:var(--violet-citation-font-size,var(--_caption-size));
--_citation-line-height:var(--violet-citation-line-height,var(--_caption-line));
--_citation-badge-size:var(--violet-citation-badge-size,var(--_caption-line));
--_citation-max-width:var(--violet-citation-max-width,200px);
--_hc-border:var(--violet-hc-border,1px solid ButtonText);
}

.root{
display:inline-flex;
align-items:center;
gap:var(--_space-stack-xs);
font-size:var(--_citation-font-size);
line-height:var(--_citation-line-height);
}

.badge{
display:inline-flex;
align-items:center;
justify-content:center;
min-inline-size:var(--_citation-badge-size);
block-size:var(--_citation-badge-size);
padding-inline:var(--_space-stack-xs);
border-radius:var(--_radius-sm);
background:var(--_surface-subtle);
font-size:var(--_citation-font-size);
font-variant-numeric:tabular-nums;
font-weight:500;
color:var(--_text-secondary);
}

.badge[hidden]{
display:none;
}

.link{
color:var(--_text-link,var(--violet-color-accent-text,#1b5f80));
text-decoration:none;
max-inline-size:var(--_citation-max-width);
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.link:hover{
text-decoration:underline;
}

.link:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
border-radius:var(--_radius-sm);
}

.title{
color:var(--_text-primary);
max-inline-size:var(--_citation-max-width);
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.doc-icon{
display:inline-flex;
color:var(--_text-secondary);
--violet-icon-size:var(--_citation-line-height);
}

@media (forced-colors:active){
.link{
color:LinkText;
}

.badge{
forced-color-adjust:none;
border:var(--_hc-border);
background:Canvas;
}
}
`,Ob=u`
    <span class="root" part="root">
        <span class="badge" part="badge" ?hidden="${t=>!t.index}" aria-hidden="true">${t=>t.index}</span>
        ${t=>t.type==="url"&&t.href?gn(t.href)?u`
                    <a class="link" part="link" href="${e=>e.href}" target="_blank" rel="noopener noreferrer">
                        ${e=>e.sourceTitle||e.href}
                    </a>
                `:u`
                        <span class="title" part="title">${e=>e.sourceTitle||e.href}</span>
                    `:u`
                <span class="doc-icon" part="icon"><violet-icon icon="system/document" decorative></violet-icon></span>
                <span class="title" part="title">${e=>e.sourceTitle||"Document"}</span>
            `}
        <slot></slot>
    </span>
`,Dt=class extends b{constructor(){super(),this.type="url",this.href="",this.sourceTitle="",this.sourceId="",this.mediaType="",this.index=""}connectedCallback(){super.connectedCallback(),Qt()}};c(Dt.prototype,"type");c(Dt.prototype,"href");c({attribute:"source-title"})(Dt.prototype,"sourceTitle");c({attribute:"source-id"})(Dt.prototype,"sourceId");c({attribute:"media-type"})(Dt.prototype,"mediaType");c(Dt.prototype,"index");var qd={name:"violet-source-citation",template:Ob,styles:Vb};var Wd=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Pb=g`
    ${$}

:host{
display:block;
--_tool-font-size:var(--violet-tool-font-size,var(--_caption-size));
--_tool-line-height:var(--violet-tool-line-height,var(--_caption-line));
--_tool-name-size:var(--violet-tool-name-size,var(--violet-type-label-size,13px));
--_tool-icon-size:var(--violet-tool-name-size,var(--_body-size));
--_warning-bg:var(--violet-color-state-warning-background,#f3e8d2);
--_warning-text:var(--violet-color-state-warning-text,#92400e);
--_success-bg:var(--violet-color-state-success-background,#dfeae3);
--_success-text:var(--violet-color-state-success-text,#2c5e4b);
--_danger-bg:var(--violet-color-state-danger-background,#f7e4df);
--_danger-text-local:var(--violet-color-state-danger-text,#c42a1a);
}


.frame{
display:block;
--violet-card-radius:var(--_radius-md);
--violet-card-border-color:transparent;
--violet-card-background:var(--_surface-subtle);
--violet-card-shadow:none;
}

.frame::part(root){
overflow:hidden;
}

.approval-frame{
display:block;
}

.header{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:var(--_space-sm) var(--_space-md);
border-block-end:var(--_card-border-width,1px) solid transparent;
}

.icon{
flex-shrink:0;
display:inline-flex;
--violet-icon-size:var(--_tool-icon-size);
}


.name{
font-family: var(--violet-font-family-mono, "IBM Plex Mono", ui-monospace, Consolas, monospace);
font-size:var(--_tool-name-size);
font-weight:500;
color:var(--_text-primary);
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.badge{
flex-shrink:0;
margin-inline-start:auto;
padding:0 var(--_space-sm);
border-radius:var(--_radius-sm);
font-size:var(--_tool-font-size);
font-weight:500;
line-height:var(--_tool-line-height);
}

:host([state="pending"]) .badge,
:host([state="executing"]) .badge{
background:var(--_surface-subtle);
color:var(--_text-secondary);
}

:host([state="approval-requested"]) .badge{
background:var(--_warning-bg);
color:var(--_warning-text);
}

:host([state="output-available"]) .badge{
background:var(--_success-bg);
color:var(--_success-text);
}

:host([state="output-error"]) .badge{
background:var(--_danger-bg);
color:var(--_danger-text-local);
}

:host([state="cancelled"]) .badge{
background:var(--_surface-subtle);
color:var(--_text-secondary);
}

.body{
display:grid;
gap:var(--_space-stack-2xs);
padding:var(--_space-sm) var(--_space-md);
font-size:var(--_tool-font-size);
line-height:var(--_tool-line-height);
color:var(--_text-secondary);
}

.body:empty,
.body[hidden]{
display:none;
}

slot[name="summary"]::slotted(*),
slot[name="input"]::slotted(*),
slot[name="output"]::slotted(*),
.body slot::slotted(*){
margin:0;
}

.approval-summary{
display:grid;
gap:var(--_space-stack-2xs);
}

.approval-tool-name{
font-family: var(--violet-font-family-mono, "IBM Plex Mono", ui-monospace, Consolas, monospace);
font-size:var(--_tool-name-size);
font-weight:500;
line-height:var(--_body-line);
color:var(--_text-primary);
}

.approval-detail{
display:grid;
gap:var(--_space-stack-2xs);
}

.shimmer{
display:flex;
flex-direction:column;
gap:var(--_space-stack-xs);
}

.shimmer-line{
block-size:var(--_tool-line-height);
border-radius:var(--_radius-sm);
background:linear-gradient(90deg,
var(--_surface-subtle) 25%,
var(--_surface-hover) 50%,
var(--_surface-subtle) 75%);
background-size:200% 100%;
animation:shimmer 1.5s ease-in-out infinite;
}

.shimmer-line:last-child{
inline-size:60%;
}

.spinner{
display:inline-block;
inline-size:var(--_tool-line-height);
block-size:var(--_tool-line-height);
border:calc(var(--_tool-line-height) * 0.125) solid var(--_border-subtle);
border-block-start-color:var(--_text-secondary);
border-radius:var(--_radius-round);
animation:spin 0.8s linear infinite;
}

@keyframes shimmer{
0%{background-position:-200% 0;}
100%{background-position:200% 0;}
}

@keyframes spin{
to{transform:rotate(360deg);}
}

@media (prefers-reduced-motion:reduce){
.shimmer-line{
animation:none;
}

.spinner{
animation-duration:1.6s;
}
}

@media (forced-colors:active){




.frame > *{
forced-color-adjust:none;
}


slot{
forced-color-adjust:auto;
color:CanvasText;
}

.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
}

.badge{
border:var(--_card-border-width,1px) solid currentColor;
background:Canvas;
}


.header{
border-block-end-color:ButtonText;
}


.name,
.badge,
.body,
.approval-tool-name{
color:CanvasText;
}

violet-button,
violet-icon,
::slotted(violet-button),
::slotted(violet-icon){
forced-color-adjust:auto;
}
}
`,Lb=u`
    ${t=>t.state==="approval-requested"?u`
            <violet-approval-card
                class="approval-frame"
                part="root"
                state="pending"
                @approve="${(e,i)=>e.handleApprove(i.event)}"
                @deny="${(e,i)=>e.handleDeny(i.event)}"
            >
                <div slot="summary" class="approval-summary">
                    <span class="approval-tool-name">${e=>e.toolName}</span>
                    <slot name="summary" @slotchange="${e=>e.updateHasBody()}"></slot>
                </div>
                <div slot="detail" class="approval-detail" ?hidden="${e=>!e.hasDetailContent}">
                    <slot name="input" @slotchange="${e=>e.updateHasBody()}"></slot>
                    <slot name="output" @slotchange="${e=>e.updateHasBody()}"></slot>
                    <slot @slotchange="${e=>e.updateHasBody()}"></slot>
                </div>
            </violet-approval-card>
        `:u`
            <violet-card class="frame" part="root" appearance="outline" role="region" aria-label="${e=>`Tool: ${e.toolName}`}">
                <div class="header" part="header">
                    <span class="icon" part="icon">
                        <slot name="icon"><violet-icon icon="system/settings" decorative></violet-icon></slot>
                    </span>
                    <span class="name" part="name">${e=>e.toolName}</span>
                    <span class="badge" part="badge">${e=>e.badgeText()}</span>
                </div>
                <div class="body" part="body" ?hidden="${e=>e.state==="pending"||!e.hasBody}">
                    ${e=>e.state==="executing"?u`<span class="spinner" role="status" aria-label="Running"></span>`:""}
                    <slot name="summary" @slotchange="${e=>e.updateHasBody()}"></slot>
                    <slot name="input" @slotchange="${e=>e.updateHasBody()}"></slot>
                    <slot name="output" @slotchange="${e=>e.updateHasBody()}"></slot>
                    <slot @slotchange="${e=>e.updateHasBody()}"></slot>
                </div>
                ${e=>e.state==="pending"?u`
                    <div class="body">
                        <div class="shimmer" role="status" aria-label="Loading">
                            <div class="shimmer-line"></div>
                            <div class="shimmer-line"></div>
                        </div>
                    </div>
                `:""}
                ${e=>e.state==="executing"&&!e.hasBody?u`
                    <div class="body">
                        <span class="spinner" role="status" aria-label="Running"></span>
                    </div>
                `:""}
            </violet-card>
        `}
`,oi=class extends b{constructor(){super(),this.toolName="",this.toolCallId="",this.state="pending",this.hasBody=!1,this.hasDetailContent=!1}connectedCallback(){super.connectedCallback(),Ds(),this.updateHasBody()}updateHasBody(){let e=this.shadowRoot?.querySelector('slot[name="summary"]'),i=this.shadowRoot?.querySelectorAll('slot[name="input"], slot[name="output"], .body > slot:not([name]), .approval-detail > slot:not([name])')??[],o=(e?.assignedNodes({flatten:!0})??[]).some(n=>n.nodeType===Node.TEXT_NODE?!!n.textContent?.trim():!0),r=!1;for(let n of i)if(n.assignedNodes({flatten:!0}).some(a=>a.nodeType!==Node.TEXT_NODE||!!a.textContent?.trim())){r=!0;break}this.hasBody=o||r,this.hasDetailContent=r}badgeText(){switch(this.state){case"pending":return"Preparing\u2026";case"executing":return"Running\u2026";case"approval-requested":return"Needs approval";case"output-available":return"Complete";case"output-error":return"Error";case"cancelled":return"Cancelled";default:return""}}handleApprove(e){e?.stopPropagation(),this.$emit("approve",{toolCallId:this.toolCallId})}handleDeny(e){e?.stopPropagation(),this.$emit("deny",{toolCallId:this.toolCallId})}};Wd([f],oi.prototype,"hasBody",void 0);Wd([f],oi.prototype,"hasDetailContent",void 0);c({attribute:"tool-name"})(oi.prototype,"toolName");c({attribute:"tool-call-id"})(oi.prototype,"toolCallId");c(oi.prototype,"state");var Kd={name:"violet-tool-call-card",template:Lb,styles:Pb};var Bb=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Nb=g`
    ${$}

:host{
display:block;
--_result-font-size:var(--violet-result-font-size,var(--_caption-size));
--_result-line-height:var(--violet-result-line-height,var(--_caption-line));
--_success-text:var(--violet-color-state-success-text,#2c5e4b);
}


.frame{
display:block;
--violet-card-radius:var(--_radius-md);
--violet-card-border-color:transparent;
--violet-card-background:transparent;
--violet-card-shadow:none;
}


.frame::part(root){
overflow:visible;
}

.summary{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:0;
font-family:inherit;
font-size:var(--_result-font-size);
line-height:var(--_result-line-height);
color:var(--_text-muted);
cursor:pointer;
border:none;
border-radius:var(--_radius-sm);
background:none;
text-align:start;
}

.summary:hover{
color:var(--_text-primary);
}

.summary:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}

.status-icon{
flex-shrink:0;
display:inline-flex;
--violet-icon-size:var(--_result-line-height);
}

:host([state="output-available"]) .status-icon{
color:var(--_success-text);
}

:host([state="output-error"]) .status-icon{
color:var(--violet-color-state-danger-text,#c42a1a);
}

.summary-text{
flex:1;
min-inline-size:0;
}

slot[name="summary"]::slotted(*){
margin:0;
}

.chevron{
flex-shrink:0;
display:inline-flex;
transition:transform 0.2s ease;
--violet-icon-size:var(--_result-line-height);
}

:host([expanded]) .chevron{
transform:rotate(90deg);
}

.body{
display:grid;
gap:var(--_space-stack-2xs);
margin-block-start:var(--_space-stack-xs);
padding:var(--_space-sm) var(--_space-md);
border-block-start:var(--_card-border-width,1px) solid transparent;
border-radius:var(--_radius-md);
background:var(--_surface-subtle);
font-size:var(--_result-font-size);
line-height:var(--_result-line-height);
color:var(--_text-primary);
white-space:pre-wrap;
word-break:break-word;
}

.body[hidden]{
display:none;
}

.footer{
display:grid;
gap:var(--_space-stack-2xs);
margin-block-start:var(--_space-stack-xs);
padding:var(--_space-sm) var(--_space-md);
border-block-start:var(--_card-border-width,1px) solid transparent;
border-radius:var(--_radius-md);
background:var(--_surface-subtle);
font-size:var(--_result-font-size);
color:var(--_text-secondary);
}

.footer[hidden]{
display:none;
}

.body slot::slotted(*),
slot[name="footer"]::slotted(*){
margin:0;
}

.spinner{
display:inline-block;
inline-size:var(--_result-line-height);
block-size:var(--_result-line-height);
border:calc(var(--_result-line-height) * 0.125) solid var(--_border-subtle);
border-block-start-color:var(--_text-secondary);
border-radius:var(--_radius-round);
animation:spin 0.8s linear infinite;
}

@keyframes spin{
to{transform:rotate(360deg);}
}

@media (prefers-reduced-motion:reduce){
.spinner{
animation-duration:1.6s;
}

.chevron{
transition:none;
}
}

@media (forced-colors:active){




.frame > *{
forced-color-adjust:none;
}


slot{
forced-color-adjust:auto;
color:CanvasText;
}

.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
}


.body,
.footer{
border-block-start-color:ButtonText;
}


.summary,
.summary:hover,
.status-icon,
.body,
.footer{
color:CanvasText;
}

violet-button,
violet-icon,
::slotted(violet-button),
::slotted(violet-icon){
forced-color-adjust:auto;
}
}
`,Hb=u`
    <violet-card class="frame" part="root" appearance="outline">
        <button
            class="summary"
            part="summary"
            type="button"
            aria-expanded="${t=>String(t.expanded)}"
            @click="${t=>t.handleToggleClick()}"
        >
            <span class="status-icon" part="status-icon">
                ${t=>t.state==="output-error"?u`<violet-icon icon="system/dismiss" decorative></violet-icon>`:t.state==="output-available"?u`<violet-icon icon="system/checkmark" decorative></violet-icon>`:u`<span class="spinner" aria-hidden="true"></span>`}
            </span>
            <span class="summary-text">
                <slot name="summary">
                    ${t=>t.state==="output-error"?"Tool failed":t.state==="output-available"?"Tool completed":t.state==="executing"?"Tool running":"Waiting for output"}
                </slot>
            </span>
            <span class="chevron">
                <violet-icon icon="system/chevron-right" decorative></violet-icon>
            </span>
        </button>
        <div class="body" part="body" ?hidden="${t=>!t.expanded}">
            <slot></slot>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.expanded||!t.hasFooter}">
            <slot name="footer" @slotchange="${t=>t.handleFooterSlotChange()}"></slot>
        </div>
    </violet-card>
`,Bi=class extends b{constructor(){super(),this.state="pending",this.expanded=!1,this.hasFooter=!1}connectedCallback(){super.connectedCallback(),Ke(),ze(),ht()}toggleExpanded(){this.expanded=!this.expanded}handleToggleClick(){this.toggleExpanded(),this.$emit("change",{expanded:this.expanded})}handleFooterSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="footer"]');this.hasFooter=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}};Bb([f],Bi.prototype,"hasFooter",void 0);c(Bi.prototype,"state");c({mode:"boolean"})(Bi.prototype,"expanded");var Gd={name:"violet-tool-result-card",template:Hb,styles:Nb};function Ud(t){return typeof t=="object"?t.key:t}function Yd(t,e){let i=t.length;return new Proxy(t,{get(o,r,n){if(typeof r=="string"){let s=r.charCodeAt(0);if(s>=48&&s<=57){let a=+r;if(Number.isInteger(a)&&a>=0&&a<i){let l=o[a];if(typeof l!="object"){let d=e[a*2];l=o[a]={index:a,key:l,start:d,size:e[a*2+1],end:d+e[a*2+1],lane:0}}return l}}if(r==="length")return i}return Reflect.get(o,r,n)}})}function Ni(t,e,i){let o=i.initialDeps??[],r,n=!0;function s(){var a;let d=0,h=t();if(!(h.length!==o.length||h.some((_,y)=>o[y]!==_)))return r;o=h;let m=0;return r=e(...h),i?.onChange&&!(n&&i.skipInitialOnChange)&&i.onChange(r),n=!1,r}return s.updateDeps=a=>{o=a},s}function sa(t,e){if(t===void 0)throw new Error(`Unexpected undefined${e?`: ${e}`:""}`);return t}var ri=(t,e)=>Math.abs(t-e)<1.01,Xd=(t,e,i)=>{let o;return Object.assign(function(...r){t.clearTimeout(o),o=t.setTimeout(()=>e.apply(this,r),i)},{cancel:()=>{t.clearTimeout(o)}})};function Qd({offset:t,isScrolling:e,elementMax:i,holdOffset:o,scrollOffset:r,pendingWrite:n,clampedMaxAtWrite:s,ownWriteAt:a}){var l;return e&&n===null&&t===r?"spurious":n!==null&&Math.abs(t-n.target)<1.5?"readBack":n!==null&&!n.smooth&&i!==null&&n.target>i+o+.5&&Math.abs(t-(i+o))<1.5||n!==null&&!n.smooth&&((l=n.lowMaxes)!=null&&l.some(d=>Math.abs(t-d)<1.5))?"clampedReadBack":s!==null&&Math.abs(t-s)<1.5?"clampedEcho":!e&&a!==null&&Math.abs(t-a)<1.5?"restEcho":"external"}var jb=t=>t==="smooth"||t==="smoothFinishing";function Zd({kind:t,offset:e,command:i,target:o}){let r,n=()=>r??(r=o());return t!=="spurious"&&t!=="readBack"&&t!=="clampedReadBack"&&i?.index!=null&&i.phase!=="queued"&&!jb(i.phase)&&!ri(e,i.lastTargetOffset)&&!ri(e,n())&&(t!=="restEcho"||n()===i.lastTargetOffset)&&t!=="clampedEcho"}var aa=40;function Jd(t){let e=t[t.length-1];if(e===void 0)return!1;let i=t.length-2;for(;i>=0&&e.t-t[i].t<aa;)i--;if(i<0)return!1;let o=t[i],r=i-1;for(;r>=0&&o.t-t[r].t<aa;)r--;if(r<0)return!1;let n=t[r],s=(e.offset-o.offset)/(e.t-o.t),a=(o.offset-n.offset)/(o.t-n.t);return s*a>=0&&Math.abs(s)>=2*Math.abs(a)&&Math.abs(s)-Math.abs(a)>=.8}function eu(t){let e=t[t.length-1];if(e===void 0)return!1;let i=t.length-2;for(;i>=0&&e.t-t[i].t<aa;)i--;if(i<0)return!1;let o=t[i];return Math.abs(e.offset-o.offset)/(e.t-o.t)>=.05}var gr,br=()=>{if(gr!==void 0)return gr;if(typeof navigator>"u")return gr=!1;if(/iP(hone|od|ad)/.test(navigator.userAgent))return gr=!0;let t=navigator.maxTouchPoints;return gr=navigator.platform==="MacIntel"&&t!==void 0&&t>0},la,qb=()=>la!==void 0?la:la=br()&&typeof CSS<"u"&&typeof CSS.supports=="function"&&CSS.supports("overflow-anchor: auto"),tu=()=>!br()||qb();var ko={capture:!0,passive:!0},wn=class{constructor(e){this.host=e,this._touch=null,this.inMotion=()=>this._touch!==null&&this._touch.phase!=="lateFling",this.dragging=()=>{var i;return((i=this._touch)==null?void 0:i.phase)==="down"&&this._touch.moved},this.tail=()=>{var i;return((i=this._touch)==null?void 0:i.phase)==="tail"?this._touch.moved?"fling":"tap":null},this.onScroll=({isScrolling:i,ownReadBack:o,moved:r,external:n})=>{var s,a,l;return i&&((s=this._touch)==null?void 0:s.phase)==="tail"?this._openTail(this._touch.moved||!o,!1):((a=this._touch)==null?void 0:a.phase)==="lateFling"&&(this.host.now()>this._touch.until?this._touch=null:n&&i&&r&&this._openTail(!0,!1)),!o&&i&&r&&((l=this._touch)==null?void 0:l.phase)==="down"?(this._touch.moved=!0,!0):!1},this.touchStart=()=>{this.end(),this._touch={phase:"down",moved:!1}},this.touchEnd=()=>{var i;let o=((i=this._touch)==null?void 0:i.phase)==="down"&&this._touch.moved;this.end(),this._openTail(o,o)},this.end=()=>{var i;let o=this.host.getWindow();((i=this._touch)==null?void 0:i.phase)==="tail"&&o!=null&&o.clearTimeout(this._touch.timerId),this._touch=null},this.listen=i=>{let o=()=>this.touchStart(),r=()=>this.touchEnd();return i.addEventListener("touchstart",o,ko),i.addEventListener("touchend",r,ko),i.addEventListener("touchcancel",r,ko),()=>{i.removeEventListener("touchstart",o,ko),i.removeEventListener("touchend",r,ko),i.removeEventListener("touchcancel",r,ko),this.end()}},this._openTail=(i,o)=>{let r=this.host.getWindow();if(r==null)return;this.end();let n={phase:"tail",moved:i,awaitingFling:o,timerId:r.setTimeout(()=>{if(this.host.tailStillMoving()){this._openTail(n.moved,n.awaitingFling);return}this._touch=n.awaitingFling?{phase:"lateFling",until:this.host.now()+1e3}:null,this.host.onTailClosed()},150)};this._touch=n}}get touch(){return this._touch}};var iu=t=>{let{clientWidth:e,clientHeight:i}=t;return{width:e,height:i}},nu=t=>{let e=new Set;return{schedule:i=>{let o=t.requestAnimationFrame(()=>{e.delete(o),i()});e.add(o)},cancel:()=>{e.forEach(i=>t.cancelAnimationFrame(i)),e.clear()}}},Wb=t=>t,Kb=t=>{let e=t.overscan*Math.max(t.lanes??1,1),i=Math.max(t.startIndex-e,0),r=Math.min(t.endIndex+e,t.count-1)-i+1,n=new Array(r);for(let s=0;s<r;s++)n[s]=i+s;return n},ca=(t,e)=>{let i=t.scrollElement;if(!i)return;let o=t.targetWindow;if(!o)return;let r=a=>{let{width:l,height:d}=a;e({width:Math.round(l),height:Math.round(d)})};if(r(iu(i)),!o.ResizeObserver)return()=>{};let n=nu(o),s=new o.ResizeObserver(()=>{let a=()=>{r(iu(i))};t.options.useAnimationFrameWithResizeObserver?n.schedule(a):a()});return s.observe(i,{box:"content-box"}),()=>{s.unobserve(i),n.cancel()}},ou={passive:!0};var Gb=typeof window>"u"?!0:"onscrollend"in window,Ub=(t,e,i)=>{let o=t.scrollElement;if(!o)return;let r=t.targetWindow;if(!r)return;let n=t.options.useScrollendEvent&&Gb,s=0,a=n?null:Xd(r,()=>e(i(o),!1),t.options.isScrollingResetDelay),l=p=>()=>{s=i(o),a?.(),e(s,p)},d=l(!0),h=l(!1);return o.addEventListener("scroll",d,ou),n&&o.addEventListener("scrollend",h,ou),()=>{o.removeEventListener("scroll",d),n&&o.removeEventListener("scrollend",h),a?.cancel()}},da=(t,e)=>Ub(t,e,i=>{let{horizontal:o,isRtl:r}=t.options;return o?i.scrollLeft*(r&&-1||1):i.scrollTop});var Yb=(t,e,i)=>{if(i.options.useCachedMeasurements){let o=i.indexFromElement(t),r=i.options.getItemKey(o);return i.itemSizeCache.get(r)??i.options.estimateSize(o)}if(e?.borderBoxSize){let o=e.borderBoxSize[0];if(o)return Math.round(o[i.options.horizontal?"inlineSize":"blockSize"])}if(!e){let o=i.indexFromElement(t),r=i.options.getItemKey(o),n=i.itemSizeCache.get(r);if(n!==void 0)return n}return t[i.options.horizontal?"offsetWidth":"offsetHeight"]},Xb=(t,{adjustments:e=0,behavior:i},o)=>{var r;let{scrollElement:n,options:s}=o,a=t+e,l=s.horizontal&&s.isRtl&&n!==null&&"ownerDocument"in n;(r=n?.scrollTo)==null||r.call(n,{[s.horizontal?"left":"top"]:l?-a:a,behavior:i})};var ua=Xb,ru=(t,e)=>t==="smooth"?e?"smoothLanded":"smooth":"instant",yr=t=>t?.phase==="smooth"||t?.phase==="smoothLanded";function Qb(t,e,i,o){if(e===0)return!1;let r=o(0),n=new Set,s=0;for(;s<t;){let l=i(s);if(l===r)break;n.add(l),s++}let a=t-s;if(a===0||a>=e)return!1;for(let l=0;l<a;l++)if(o(l)!==i(s+l))return!1;for(let l=a;l<e;l++)if(n.has(o(l)))return!1;return!0}var xr=class{constructor(e){this.unsubs=[],this.scrollElement=null,this.targetWindow=null,this.isScrolling=!1,this.scrollState=null,this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache=new Map,this.itemSizeCacheVersion=0,this.builtMeasurementOptions=null,this.builtItemSizeCacheVersion=-1,this.pendingResizes=[],this.laneAssignments=new Map,this.pendingMin=null,this.prevLanes=void 0,this.lanesChangedFlag=!1,this.lanesSettling=!1,this.initialMeasurementsCacheApplied=!1,this.pendingScrollAnchor=null,this.scrollRect=null,this.scrollOffset=null,this.scrollDirection=null,this._holdOffset=0,this._reportedOverscroll=!1,this._trailing=0,this._drawnListEnd=1/0,this._iosGesture=new wn({getWindow:()=>this.targetWindow,now:()=>this.now(),tailStillMoving:()=>{let i=this.scrollState;if(i?.phase!=="queued"||this.pendingWrite!==null)return!1;let o=this._readElementOffset();return o===null||this._lastElementOffset===null||Math.abs(o-this._lastElementOffset)<1?!1:(this._lastElementOffset=o,i.samples=[...i.samples??[],{t:this.now(),offset:o}],!0)},onTailClosed:()=>{let i=this.scrollState;i?.phase==="queued"&&eu(i.samples??[])&&(this.scrollState=null),this._flushHoldIfReady(!0),this._writeAwaitingCommand(),this._retryClampedAdjustment()}}),this._lastElementOffset=null,this.pendingWrite=null,this._ownWriteAt=null,this._clampedAdjustment=null,this.elementsCache=new Map,this._resizeBatch=null,this.now=()=>{var i,o,r;return((r=(o=(i=this.targetWindow)==null?void 0:i.performance)==null?void 0:o.now)==null?void 0:r.call(o))??Date.now()},this.observer=(()=>{let i=null,o=null,r=!1,n=!1,s=new Set,a=()=>{if(i)return i;let d=this.targetWindow;if(!d||!d.ResizeObserver)return null;let h=o=nu(d);return i=new d.ResizeObserver(p=>{let m=()=>{let _={sync:!1};this._resizeBatch=_;try{p.forEach(l)}finally{this._resizeBatch=null,_.notify&&(this.notify(_.sync),this._noteClampMax(),this._flushHoldIfReady(!0),this._retryClampedAdjustment(),this.measureElement(null))}};if(this.options.useAnimationFrameWithResizeObserver)h.schedule(m);else{r=!0;try{m()}finally{r=!1}}})},l=d=>{let h=d.target,p=this.indexFromElement(h);if(!h.isConnected){this.observer.unobserve(h);for(let[m,_]of this.elementsCache)if(_===h){this.elementsCache.delete(m);break}return}this.isIndexInRange(p)&&this.shouldMeasureDuringScroll(p)&&this.resizeItem(p,this.options.measureElement(h,d,this))};return{disconnect:()=>{var d;(d=a())==null||d.disconnect(),o?.cancel(),s.clear(),n=!1,i=null,o=null},observe:d=>{let h=a();if(h){if(!r){h.observe(d,{box:"border-box"});return}s.add(d),n||(n=!0,o?.schedule(()=>{n=!1,s.forEach(p=>{p.isConnected&&i?.observe(p,{box:"border-box"})}),s.clear()}))}},unobserve:d=>{var h;s.delete(d),(h=a())==null||h.unobserve(d)}}})(),this.range=null,this.setOptions=i=>{var o;let r={debug:!1,initialOffset:0,overscan:1,paddingStart:0,paddingEnd:0,scrollPaddingStart:0,scrollPaddingEnd:0,horizontal:!1,getItemKey:Wb,rangeExtractor:Kb,onChange:()=>{},measureElement:Yb,initialRect:{width:0,height:0},scrollMargin:0,gap:0,indexAttribute:"data-index",initialMeasurementsCache:[],lanes:1,anchorTo:"start",followOnAppend:!1,scrollEndThreshold:1,isScrollingResetDelay:150,enabled:!0,isRtl:!1,useScrollendEvent:!1,useAnimationFrameWithResizeObserver:!1,laneAssignmentMode:"estimate",useCachedMeasurements:!1};for(let h in i){let p=i[h];p!==void 0&&(r[h]=p)}let n=this.options,s=null,a=null,l=!1;if(n!==void 0&&n.enabled&&r.enabled&&r.anchorTo==="end"&&this.scrollElement!==null){let h=n.count,p=r.count,m=this.getMeasurements(),_=((o=this._singleLaneMeasurements)==null?void 0:o.items)??m,y=z=>Ud(_[z]),A=h>0?y(0):null,M=h>0?y(h-1):null;if(p!==h||h>0&&p>0&&(r.getItemKey(0)!==A||r.getItemKey(p-1)!==M)){l=!0;let z=h>0?this.getVirtualItemForOffset(this.getScrollOffset())??m[0]:null;z&&(s=[z.key,this.getScrollOffset()-z.start]);let R=r.followOnAppend===!0?"auto":r.followOnAppend||null;R&&p>0&&this.isAtEnd(n.scrollEndThreshold)&&(h===0||r.getItemKey(p-1)!==M)&&(p>h||Qb(h,p,y,r.getItemKey))&&(a=R)}}this.options=r,l&&(this.pendingMin=0,this.itemSizeCacheVersion++);let d=null;if(s&&this.scrollOffset!==null&&!this._awaitingCommandReadBack()){let[h,p]=s,m=this.getMeasurements(),{count:_,getItemKey:y}=this.options,A=0;for(;A<_&&y(A)!==h;)A++;if(A<_){let M=m[A];if(M){let k=Math.max(0,M.start+p);!a&&k!==this.scrollOffset&&(d=k-this.scrollOffset,this.scrollOffset=k)}}}a?this.pendingScrollAnchor={kind:"follow",behavior:a}:d!==null&&(this._canWriteScroll()?this.pendingScrollAnchor={kind:"anchor",delta:d}:(this._holdOffset+=d,this._followAnchor(d)))},this.notify=i=>{var o,r;(r=(o=this.options).onChange)==null||r.call(o,this,i)},this.maybeNotify=Ni(()=>(this.calculateRange(),[this.isScrolling,this.range?this.range.startIndex:null,this.range?this.range.endIndex:null]),i=>{this.notify(i)},{key:!1,debug:()=>this.options.debug,initialDeps:[this.isScrolling,this.range?this.range.startIndex:null,this.range?this.range.endIndex:null]}),this.cleanup=()=>{var i;this.unsubs.filter(Boolean).forEach(o=>o()),this.unsubs=[],this.observer.disconnect(),this.rafId!=null&&this.targetWindow&&(this.targetWindow.cancelAnimationFrame(this.rafId),this.rafId=null),this.scrollState=null,(i=this._momentumStop)==null||i.restore(),this._momentumStop=null,this.isScrolling=!1,this.scrollDirection=null,this._holdOffset=0,this._reportedOverscroll=!1,this._trailing=0,this._clampedAdjustment=null,this.pendingWrite=null,this._ownWriteAt=null,this.scrollElement=null,this.targetWindow=null},this._didMount=()=>()=>{this.cleanup()},this._willUpdate=()=>{var i;let o=this.options.enabled?this.options.getScrollElement():null;if(this.scrollElement!==o){if(this.cleanup(),!o){this.maybeNotify();return}this.scrollElement=o,this.scrollElement&&"ownerDocument"in this.scrollElement?this.targetWindow=this.scrollElement.ownerDocument.defaultView:this.targetWindow=((i=this.scrollElement)==null?void 0:i.window)??null,this.elementsCache.forEach(n=>{this.observer.observe(n)}),this.unsubs.push(this.options.observeElementRect(this,n=>{this.scrollRect=n,this.maybeNotify()})),this.unsubs.push(this.options.observeElementOffset(this,(n,s)=>{var a,l,d,h;let p=s?this._elementMaxScrollOffset():null;this._readTrailing(p);let m=this._reportedOverscroll;this._reportedOverscroll=n<0||p!==null&&n>p+1;let _=n;this._lastElementOffset=_,n=this._toLayoutOffset(n);let y=this._classifyScrollEvent(n,s,p);if(y==="spurious")return;y==="readBack"?n=this.pendingWrite.target:y==="clampedReadBack"&&((a=this.scrollState)==null?void 0:a.index)!=null&&n<this.getMaxScrollOffset()-1.5?this.scrollState.lastTargetOffset=n:Zd({kind:y,offset:n,command:this.scrollState,target:()=>this.getScrollStateTarget(this.scrollState)})&&(this.scrollState=null),this.pendingWrite=null,y==="readBack"||y==="clampedReadBack"||y==="clampedEcho"?this._ownWriteAt=n:y!=="restEcho"&&(this._ownWriteAt=null),this._clampedAdjustment!==null&&Math.abs(n-this._clampedAdjustment.maxAtWrite)>=1.5&&(this._clampedAdjustment=null);let A=this.getScrollOffset(),M=this.scrollDirection;this.scrollDirection=s?A===n?this.scrollDirection:A<n?"forward":"backward":null,this.scrollOffset=n,this.isScrolling=s;let k=this.scrollState;if(k?.phase==="queued"&&y==="external"&&s)if(m||this._reportedOverscroll)k.samples=[];else{let F=this.now();k.samples=[...(k.samples??[]).filter(z=>F-z.t<=200),{t:F,offset:_}],(M!==null&&this.scrollDirection!==M||Jd(k.samples))&&(this.scrollState=null)}this._iosGesture.onScroll({isScrolling:s,ownReadBack:y==="readBack",moved:n!==A,external:y==="external"&&((l=this.scrollState)==null?void 0:l.phase)!=="smooth"&&((d=this.scrollState)==null?void 0:d.phase)!=="smoothFinishing"})&&((h=this.scrollState)==null?void 0:h.phase)==="queued"&&(this.scrollState=null),this._flushHoldIfReady(!0),this.scrollState&&this.scheduleScrollReconcile(),this.maybeNotify()})),"addEventListener"in this.scrollElement&&this.unsubs.push(this._iosGesture.listen(this.scrollElement)),this._scrollToOffset(this.getScrollOffset()),this._readTrailing(this._elementMaxScrollOffset()),this.maybeNotify()}this._noteClampMax();let r=this.pendingScrollAnchor;this.pendingScrollAnchor=null,r&&this.scrollElement&&this.options.enabled&&(r.kind==="anchor"?this._canWriteScroll()?yr(this.scrollState)&&!this._landedBeforeAnchor(this.scrollState,r.delta)||(this._followAnchor(r.delta),this._scrollToOffset(this.getScrollOffset())):(this._holdOffset+=r.delta,this._followAnchor(r.delta),this.notify(!1)):this.scrollToEnd({behavior:r.behavior})),this._flushHoldIfReady(!1),this._retryClampedAdjustment()},this._classifyScrollEvent=(i,o,r)=>{var n;return Qd({offset:i,isScrolling:o,elementMax:r,holdOffset:this._holdOffset,scrollOffset:this.scrollOffset,pendingWrite:this.pendingWrite,clampedMaxAtWrite:((n=this._clampedAdjustment)==null?void 0:n.maxAtWrite)??null,ownWriteAt:this._ownWriteAt})},this._retryClampedAdjustment=()=>{if(this._clampedAdjustment===null||!this.scrollElement||!this.options.enabled||!this._canWriteScroll())return;let{target:i,maxAtWrite:o}=this._clampedAdjustment,r=this.getMaxScrollOffset();r>o+.5&&(this._clampedAdjustment=i>r+.5?{target:i,maxAtWrite:r}:null,this._scrollToOffset(i))},this._writeAwaitingCommand=()=>{let i=this.scrollState;if(i===null||i.phase!=="queued")return;let{behavior:o}=i;this.getMeasurements();let r=this.getScrollStateTarget(i);i.lastTargetOffset=r,this._clampedAdjustment=null,i.phase=ru(o,i.index!=null&&ri(r,this.getScrollOffset())),this._scrollToOffset(r,{behavior:o}),this.scheduleScrollReconcile()},this._readElementOffset=()=>{let i=this.scrollElement;if(i==null)return null;let{horizontal:o,isRtl:r}=this.options;return typeof i.scrollTop=="number"?o?i.scrollLeft*(r&&-1||1):i.scrollTop:typeof i.scrollY=="number"?o?i.scrollX:i.scrollY:null},this._canWriteScroll=()=>!(br()&&this._iosGesture.inMotion())&&!this._reportedOverscroll,this._flushHoldIfReady=i=>{var o;if(this._holdOffset===0||!this.scrollElement||!this.options.enabled||!this._canWriteScroll()||((o=this.scrollState)==null?void 0:o.phase)==="smooth")return;this._holdOffset=0,this.scrollOffset!==null&&this.scrollOffset<0&&(this.scrollOffset=0),this.notify(i);let r=this.getCommandWrittenOffset()??this.getScrollOffset();this._clampedAdjustment=this._clampedBy(r),this._scrollToOffset(r)},this.rafId=null,this.getSize=()=>this.options.enabled?(this.scrollRect=this.scrollRect??this.options.initialRect,this.scrollRect[this.options.horizontal?"width":"height"]):(this.scrollRect=null,0),this.getScrollOffset=()=>this.options.enabled?(this.scrollOffset=this.scrollOffset??(typeof this.options.initialOffset=="function"?this.options.initialOffset():this.options.initialOffset),this.scrollOffset):(this.scrollOffset=null,0),this.getMeasurementOptions=Ni(()=>[this.options.count,this.options.paddingStart,this.options.scrollMargin,this.options.getItemKey,this.options.enabled,this.options.lanes,this.options.laneAssignmentMode,this.options.gap],(i,o,r,n,s,a,l,d)=>(this.prevLanes!==void 0&&this.prevLanes!==a&&(this.lanesChangedFlag=!0),this.prevLanes=a,this.pendingMin=null,{count:i,paddingStart:o,scrollMargin:r,getItemKey:n,enabled:s,lanes:a,laneAssignmentMode:l,gap:d}),{key:!1}),this.isIndexInRange=i=>i>=0&&i<this.options.count,this.getMeasurements=Ni(()=>[this.getMeasurementOptions(),this.itemSizeCacheVersion],(i,o)=>{var r;let{count:n,paddingStart:s,scrollMargin:a,getItemKey:l,enabled:d,lanes:h,laneAssignmentMode:p,gap:m}=i;this.builtMeasurementOptions=i,this.builtItemSizeCacheVersion=o,this.pendingResizes=[];let _=this.itemSizeCache;if(!d)return this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.initialMeasurementsCacheApplied=!1,[];if(this.laneAssignments.size>n)for(let z of this.laneAssignments.keys())z>=n&&this.laneAssignments.delete(z);this.lanesChangedFlag&&(this.lanesChangedFlag=!1,this.lanesSettling=!0,this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.pendingMin=null),!this.initialMeasurementsCacheApplied&&this.measurementsCache.length===0&&!this.lanesSettling&&(this.initialMeasurementsCacheApplied=!0,this.measurementsCache=this.options.initialMeasurementsCache,this.measurementsCache.forEach(z=>{this.itemSizeCache.set(z.key,z.size)}));let y=this.lanesSettling?0:this.pendingMin??0;if(this.pendingMin=null,this.lanesSettling&&this.measurementsCache.length===n&&(this.lanesSettling=!1),h===1){let z=n*2,R=(r=this._singleLaneMeasurements)==null?void 0:r.flat;if(!R||R.length<z){let W=new Float64Array(z);R&&y>0&&W.set(R.subarray(0,y*2)),R=W}let P=y===0?new Array(n):this._singleLaneMeasurements.items.slice(),L;if(y===0)L=s+a;else{let W=y-1;L=R[W*2]+R[W*2+1]+m}for(let W=y;W<n;W++){let te=l(W);P[W]=te;let re=_.get(te),he=typeof re=="number"?re:this.options.estimateSize(W);R[W*2]=L,R[W*2+1]=he,L+=he+m}this._singleLaneMeasurements={flat:R,items:P};let j=Yd(P,R);return this.measurementsCache=j,j}let A=this.measurementsCache.slice(0,y),M=new Array(h).fill(void 0),k=new Float64Array(h),F=0;for(let z=0;z<y;z++){let R=A[z];R&&(M[R.lane]===void 0&&F++,M[R.lane]=z,k[R.lane]=R.end)}for(let z=y;z<n;z++){let R=l(z),P=this.laneAssignments.get(z),L,j,W=p==="estimate"||_.has(R);if(P!==void 0&&this.options.lanes>1){L=P;let $e=M[L],pe=$e!==void 0?A[$e]:void 0;j=pe?pe.end+m:s+a}else if(F===h){let $e=0,pe=k[0],dt=M[0];for(let ut=1;ut<h;ut++){let Pe=k[ut];(Pe<pe||Pe===pe&&M[ut]<dt)&&($e=ut,pe=Pe,dt=M[ut])}L=$e,j=pe+m,W&&this.laneAssignments.set(z,L)}else L=z%this.options.lanes,j=s+a,W&&this.laneAssignments.set(z,L);let te=_.get(R),re=typeof te=="number"?te:this.options.estimateSize(z),he=j+re;A[z]={index:z,start:j,size:re,end:he,key:R,lane:L},M[L]===void 0&&F++,M[L]=z,k[L]=he}return this.measurementsCache=A,A},{key:!1,debug:()=>this.options.debug}),this.calculateRange=Ni(()=>[this.getMeasurements(),this.getSize(),this.getScrollOffset(),this.options.lanes,this._getLayoutTotalSize()+this.options.scrollMargin,this._trailing],(i,o,r,n,s,a)=>{if(i.length===0||o===0)return this.range=null,null;let l=Math.max(s+a-o,0);return this.range=Jb(i,o,Math.min(r,l),n,n===1&&this._singleLaneMeasurements!==null?this._singleLaneMeasurements.flat:null),this.range},{key:!1,debug:()=>this.options.debug}),this.getVirtualIndexes=Ni(()=>{let i=null,o=null,r=this.calculateRange();return r&&(i=r.startIndex,o=r.endIndex),this.maybeNotify.updateDeps([this.isScrolling,i,o]),[this.options.rangeExtractor,this.options.overscan,this.options.count,i,o,this.options.lanes]},(i,o,r,n,s,a)=>n===null||s===null?[]:i({startIndex:n,endIndex:s,overscan:o,count:r,lanes:a}),{key:!1,debug:()=>this.options.debug}),this.indexFromElement=i=>{let o=this.options.indexAttribute,r=i.getAttribute(o);return r?parseInt(r,10):(console.warn(`Missing attribute name '${o}={index}' on measured element.`),-1)},this.shouldMeasureDuringScroll=i=>{var o;if(!yr(this.scrollState))return!0;let r=this.scrollState.index??((o=this.getVirtualItemForOffset(this.scrollState.lastTargetOffset))==null?void 0:o.index);if(r!==void 0&&this.range){let n=Math.max(this.options.overscan,Math.ceil((this.range.endIndex-this.range.startIndex)/2)),s=Math.max(0,r-n),a=Math.min(this.options.count-1,r+n);return i>=s&&i<=a}return!0},this.measureElement=i=>{if(!i){this.elementsCache.forEach((s,a)=>{s.isConnected||(this.observer.unobserve(s),this.elementsCache.delete(a))});return}let o=this.indexFromElement(i);if(!this.isIndexInRange(o))return;let r=this.options.getItemKey(o),n=this.elementsCache.get(r);n!==i&&(n&&this.observer.unobserve(n),this.observer.observe(i),this.elementsCache.set(r,i)),i.isConnected&&(!this.isScrolling||this.scrollState)&&this.shouldMeasureDuringScroll(o)&&this.resizeItem(o,this.options.measureElement(i,void 0,this))},this.canShiftFromPendingResizes=()=>this.options.lanes===1&&this._singleLaneMeasurements!==null&&this.shouldAdjustScrollPositionOnItemSizeChange===void 0&&!this.lanesChangedFlag&&!this.lanesSettling&&this.getMeasurementOptions()===this.builtMeasurementOptions&&this.itemSizeCacheVersion===this.builtItemSizeCacheVersion+this.pendingResizes.length,this.resizeItem=(i,o)=>{var r,n,s;if(!this.isIndexInRange(i))return;let a=0;if((r=this._resizeBatch)!=null&&r.sync)if(this.canShiftFromPendingResizes())for(let y of this.pendingResizes)y.index<i&&(a+=y.delta);else this.getMeasurements();let l,d,h,p=(n=this._singleLaneMeasurements)==null?void 0:n.flat;if(this.options.lanes===1&&p!=null)h=this.options.getItemKey(i),d=p[i*2]+a,l=p[i*2+1];else{let y=this.measurementsCache[i];if(!y)return;h=y.key,d=y.start,l=y.size}let m=this.itemSizeCache.get(h)??l,_=o-m;if(_!==0){let y=this.options.anchorTo==="end"&&!yr(this.scrollState)&&this.getVirtualDistanceFromEnd()<=this.options.scrollEndThreshold,A=y?this._getLayoutTotalSize():0,M=this.getScrollOffset(),F=!this.itemSizeCache.has(h)?d<M:d+m<=M&&this.scrollDirection!=="backward",z=!yr(this.scrollState)&&(this.shouldAdjustScrollPositionOnItemSizeChange!==void 0?this.shouldAdjustScrollPositionOnItemSizeChange(this.measurementsCache[i]??{index:i,key:h,start:d,size:l,end:d+l,lane:0},_,this):F);(this.pendingMin===null||i<this.pendingMin)&&(this.pendingMin=i),this.itemSizeCache.set(h,o),this.itemSizeCacheVersion++,this.pendingResizes.push({index:i,delta:_});let R=!1;if(this._awaitingCommandReadBack()||(y?R=this.applyScrollAdjustment(this._getLayoutTotalSize()-A):z&&(R=this.applyScrollAdjustment(_))),this._resizeBatch){this._resizeBatch.notify=!0,(s=this._resizeBatch).sync||(s.sync=R);return}this.notify(R),this._noteClampMax(),this._flushHoldIfReady(!0),this._retryClampedAdjustment()}else if(this.options.lanes>1&&!this.options.useCachedMeasurements&&!this.laneAssignments.has(i)){let y=this.getMeasurements()[i];y&&this.laneAssignments.set(i,y.lane)}},this.getVirtualItems=Ni(()=>[this.getVirtualIndexes(),this.getMeasurements(),this._holdOffset],(i,o,r)=>{let n=[];for(let s=0,a=i.length;s<a;s++){let l=i[s],d=o[l];n.push(r===0?d:{...d,start:d.start-r,end:d.end-r})}return n},{key:!1,debug:()=>this.options.debug}),this.getVirtualItemForOffset=i=>{var o;let r=this.getMeasurements();if(r.length===0)return;let n=(o=this._singleLaneMeasurements)==null?void 0:o.flat,s=this.options.lanes===1&&n!=null,a=su(0,r.length-1,s?l=>n[l*2]:l=>sa(r[l]).start,i);return sa(r[a])},this._noteClampMax=()=>{if(!this._awaitingCommandReadBack())return;let i=this._elementMaxScrollOffset();if(i===null)return;let o=this.pendingWrite,r=Math.max(i,0)+this._holdOffset;if(r>=o.target)return;let n=o.lowMaxes??(o.lowMaxes=[]);n[n.length-1]!==r&&n.push(r)},this.getMaxScrollOffset=()=>(this._elementMaxScrollOffset()??0)+this._holdOffset,this._toLayoutOffset=i=>{var o;let r=i+this._holdOffset;return((o=this.pendingScrollAnchor)==null?void 0:o.kind)==="anchor"&&(r+=this.pendingScrollAnchor.delta),r},this._readTrailing=i=>{if(i===null)return;let o=i+this.getSize()-this._drawnListEnd;this._trailing=o>0?o:0},this._elementMaxScrollOffset=()=>{let i=this.scrollElement;if(i===null)return null;if("scrollHeight"in i)return this.options.horizontal?i.scrollWidth-i.clientWidth:i.scrollHeight-i.clientHeight;if("document"in i){let o=i.document.documentElement;return this.options.horizontal?o.scrollWidth-i.innerWidth:o.scrollHeight-i.innerHeight}return null},this._momentumStop=null,this._stopMomentum=i=>{let o=this.scrollElement,r=this.targetWindow;if(o===null||r===null)return;let n="document"in o?o.document.scrollingElement:o;if(!n?.style)return;if(this._momentumStop){this._momentumStop.done=i;return}let{style:s}=n,a=this.options.horizontal?"overflow-x":"overflow-y",l=s.getPropertyValue(a),d=s.getPropertyPriority(a),h=()=>this.options.horizontal?n.clientHeight:n.clientWidth,p=h();if(s.setProperty(a,"hidden","important"),h()!==p){s.setProperty(a,l,d);return}let m={restore:()=>s.getPropertyValue(a)!=="hidden"||s.getPropertyPriority(a)!=="important"?!1:(s.setProperty(a,l,d),!0),done:i};this._momentumStop=m,r.requestAnimationFrame(()=>r.requestAnimationFrame(()=>{this._momentumStop===m&&(this._momentumStop=null,m.restore()&&m.done())}))},this._clampedBy=i=>{let o=this._elementMaxScrollOffset();if(o===null)return null;let r=o+this._holdOffset;return i>r+.5?{target:i,maxAtWrite:r}:null},this.getVirtualDistanceFromEnd=()=>Math.max(this._getLayoutTotalSize()+this.options.scrollMargin-this.getSize()-this.getScrollOffset(),0),this.getDistanceFromEnd=()=>Math.max(this.getMaxScrollOffset()-this.getScrollOffset(),0),this.isAtEnd=(i=this.options.scrollEndThreshold)=>this.getDistanceFromEnd()<=i,this.getOffsetForAlignment=(i,o,r=0)=>{if(!this.scrollElement)return 0;let n=this.getSize(),s=this.getScrollOffset();o==="auto"&&(o=i>=s+n?"end":"start"),o==="center"?i+=(r-n)/2:o==="end"&&(i-=n);let a=this.getMaxScrollOffset();return Math.max(Math.min(a,i),0)},this.getOffsetForIndex=(i,o="auto")=>{i=Math.max(0,Math.min(i,this.options.count-1));let r=this.getSize(),n=this.getScrollOffset(),s=this.getMeasurements()[i];if(!s)return;if(o==="auto")if(s.end>=n+r-this.options.scrollPaddingEnd)o="end";else if(s.start<=n+this.options.scrollPaddingStart)o="start";else return[n,o];if(o==="end"&&i===this.options.count-1){let l=this.getMaxScrollOffset(),d=l-this.options.paddingEnd+this.options.scrollPaddingEnd;return[Math.max(Math.min(d,l),0),o]}let a=o==="end"?s.end+this.options.scrollPaddingEnd:s.start-this.options.scrollPaddingStart;return[this.getOffsetForAlignment(a,o,s.size),o]},this.scrollToOffset=(i,{align:o="start",behavior:r="auto"}={})=>{this._startScroll({index:null,align:o},this.getOffsetForAlignment(i,o),r,"absolute")},this.scrollToIndex=(i,{align:o="auto",behavior:r="auto"}={})=>{i=Math.max(0,Math.min(i,this.options.count-1));let n=this.getOffsetForIndex(i,o);if(!n)return;let[s,a]=n;this._startScroll({index:i,align:a},s,r,"absolute")},this.scrollBy=(i,{behavior:o="auto"}={})=>{let r=this.getOffsetForAlignment((this.getCommandWrittenOffset()??this.getScrollOffset())+i,"start");this._startScroll({index:null,align:"start"},r,o,"relative")},this.scrollToEnd=({behavior:i="auto"}={})=>{if(this.options.count>0){this._startScroll({index:this.options.count-1,align:"end",toEnd:!0},Math.max(this.getMaxScrollOffset(),0),i,"absolute");return}this.scrollToOffset(Math.max(this.getTotalSize()-this.getSize(),0),{behavior:i})},this.cancelScroll=()=>{this.rafId!=null&&this.targetWindow&&(this.targetWindow.cancelAnimationFrame(this.rafId),this.rafId=null),this.scrollState=null},this.getTotalSize=()=>{let i=Math.max(this._getLayoutTotalSize()-this._holdOffset,0);return this._drawnListEnd=i+this.options.scrollMargin,i},this._getLayoutTotalSize=()=>{var i,o;let r=this.getMeasurements(),n;if(r.length===0)n=this.options.scrollMargin+this.options.paddingStart;else if(this.options.lanes===1){let s=r.length-1,a=(i=this._singleLaneMeasurements)==null?void 0:i.flat;a!=null?n=a[s*2]+a[s*2+1]:n=((o=r[s])==null?void 0:o.end)??0}else{let s=Array(this.options.lanes).fill(null),a=r.length-1;for(;a>=0&&s.some(l=>l===null);){let l=r[a];s[l.lane]===null&&(s[l.lane]=l.end),a--}n=Math.max(...s.filter(l=>l!==null))}return Math.max(n-this.options.scrollMargin+this.options.paddingEnd,0)},this.takeSnapshot=()=>{let i=[];if(this.itemSizeCache.size===0)return i;let o=this.getMeasurements();for(let r of o)r&&this.itemSizeCache.has(r.key)&&i.push({index:r.index,key:r.key,start:r.start,size:r.size,end:r.end,lane:r.lane});return i},this._scrollToOffset=(i,{adjustments:o,behavior:r}={})=>{let n={target:i+(o??0),smooth:r==="smooth"};return this.pendingWrite=n,this.options.scrollToFn(i-this._holdOffset,{behavior:r,adjustments:o},this),n},this.getCommandWrittenOffset=()=>this.scrollState!==null&&this.pendingWrite!==null&&!this.pendingWrite.smooth?this.pendingWrite.target:null,this._awaitingCommandReadBack=()=>{let i=this.getCommandWrittenOffset();return!(br()&&this._iosGesture.dragging())&&i!==null&&!ri(i,this.getScrollOffset())},this._followOffsetTarget=i=>{this.scrollState!==null&&this.scrollState.index==null&&(this.scrollState.lastTargetOffset+=i)},this._landedBeforeAnchor=(i,o)=>i.phase!=="queued"&&(i.stableFrames>0||ri(this.getScrollOffset()-o,i.lastTargetOffset)),this._followAnchor=i=>{this._followOffsetTarget(i);let o=this.scrollState;o?.index!=null&&!o.toEnd&&this._landedBeforeAnchor(o,i)&&(this.scrollState=null)},this.measure=()=>{this.pendingMin=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.itemSizeCacheVersion++,this.notify(!1)},this.setOptions(e)}get scrollAdjustments(){return 0}applyScrollAdjustment(e,i){if(e===0)return!1;if(this._followOffsetTarget(e),this._canWriteScroll()){let o=this.getScrollOffset();this._clampedAdjustment=this._clampedBy(o+e);let r=this._scrollToOffset(o,{adjustments:e,behavior:i});return this.scrollOffset!==null&&(this.pendingWrite===r&&(this.scrollOffset+=e),this.scrollOffset<0&&(this.scrollOffset=0)),!0}else return this._holdOffset+=e,this.scrollOffset!==null&&(this.scrollOffset+=e),!0}scheduleScrollReconcile(){if(!this.targetWindow){this.scrollState=null;return}this.rafId==null&&(this.rafId=this.targetWindow.requestAnimationFrame(()=>{this.rafId=null,this.reconcileScroll()}))}getScrollStateTarget(e){let i=e.toEnd?[Math.max(this.getMaxScrollOffset(),0)]:e.index!=null?this.getOffsetForIndex(e.index,e.align):void 0;return i?i[0]:e.lastTargetOffset}reconcileScroll(){if(!this.scrollState||!this.scrollElement)return;if(this.now()-this.scrollState.startedAt>5e3){this.scrollState=null;return}if(this.scrollState.phase==="queued"){this.scheduleScrollReconcile();return}this.getMeasurements();let o=this.getScrollStateTarget(this.scrollState),r=this.scrollState.index==null?1:this.options.useAnimationFrameWithResizeObserver?3:2,n=o!==this.scrollState.lastTargetOffset;if(!n&&ri(o,this.getScrollOffset())){if(this.scrollState.phase==="smooth"?this.scrollState.phase="smoothLanded":this.scrollState.phase==="smoothFinishing"&&(this.scrollState.phase="instant"),this.scrollState.stableFrames++,this.scrollState.stableFrames>=r){this.getScrollOffset()!==o&&this._scrollToOffset(o,{behavior:"auto"}),this.scrollState=null;return}}else if(this.scrollState.stableFrames=0,n){let s=this.getSize()||600,a=Math.abs(o-this.getScrollOffset()),l=yr(this.scrollState)&&a>s;this.scrollState.lastTargetOffset=o,l?this.scrollState.phase="smooth":this.scrollState.phase==="smooth"?this.scrollState.phase="smoothFinishing":this.scrollState.phase==="smoothLanded"&&(this.scrollState.phase="instant"),this._scrollToOffset(o,{behavior:l?"smooth":"auto"})}this.scheduleScrollReconcile()}_startScroll(e,i,o,r){this.pendingScrollAnchor=null,this._clampedAdjustment=null;let n=this._iosGesture.tail();if(r==="absolute"&&n!==null){if(n==="fling"&&tu()){this._stopMomentum(()=>{let s=this.scrollState;s?.phase!=="queued"||this._iosGesture.tail()!=="fling"||this._reportedOverscroll||(this._iosGesture.end(),this._flushHoldIfReady(!0),this._writeAwaitingCommand())}),this.scrollState={...e,startedAt:this.now(),lastTargetOffset:i,stableFrames:0,phase:"queued",behavior:o,samples:[]},this.scheduleScrollReconcile();return}this._iosGesture.end()}this.scrollState={...e,startedAt:this.now(),lastTargetOffset:i,stableFrames:0,behavior:o,phase:ru(o,e.index!=null&&ri(i,this.getScrollOffset()))},this._scrollToOffset(i,{behavior:o}),this.scheduleScrollReconcile()}},su=(t,e,i,o)=>{for(;t<=e;){let r=(t+e)/2|0,n=i(r);if(n<o)t=r+1;else if(n>o)e=r-1;else return r}return t>0?t-1:0};function Zb(t,e,i){let o=0;for(;o<=e;){let r=(o+e)/2|0,n=t[r*2];if(n<i)o=r+1;else if(n>i)e=r-1;else return r}return o>0?o-1:0}function Jb(t,e,i,o,r){let n=t.length-1;if(t.length<=o)return{startIndex:0,endIndex:n};if(o===1&&r!==null){let d=Zb(r,n,i),h=d,p=i+e;for(;h<n&&r[h*2]+r[h*2+1]<p;)h++;return{startIndex:d,endIndex:h}}let a=su(0,n,d=>t[d].start,i),l=a;if(o===1)for(;l<n&&t[l].end<i+e;)l++;else if(o>1){let d=Array(o).fill(0);for(;l<n&&d.some(p=>p<i+e);){let p=t[l];d[p.lane]=p.end,l++}let h=Array(o).fill(i+e);for(;a>=0&&h.some(p=>p>=i);){let p=t[a];h[p.lane]=p.start,a--}a=Math.max(0,a-a%o),l=Math.min(n,l+(o-1-l%o))}return{startIndex:a,endIndex:l}}var au=g`
:host{
display:block;
container-type:inline-size;
color:var(--violet-color-text-primary,#181b1a);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_surface-selected:var(--violet-color-surface-selected,#dfecf4);
--_control-selected-background:var(--violet-color-control-selected-background,#c0daeb);
--_control-selected-foreground:var(--violet-color-control-selected-foreground,#1b5f80);
--_control-selected-border:var(--violet-color-control-selected-border,rgba(27,95,128,0.5));
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_error-background:var(--violet-color-state-danger-background,#f7e4df);
--_error-border:var(--violet-color-state-danger-border,transparent);
--_error-text:var(--violet-color-state-danger-text,#c42a1a);
--_active-cell-ring:var(--violet-data-grid-active-cell-ring,color-mix(in srgb,var(--_focus-ring) 82%,transparent));
--_active-cell-ring-width:var(--violet-data-grid-active-cell-ring-width,var(--violet-size-focus-ring-width,2px));
--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_space-inline-md:var(--violet-space-inline-group,8px);
--_space-stack-xs:var(--violet-space-stack-tight,4px);
--_space-stack-sm:var(--violet-space-stack-group,8px);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-card:var(--violet-shadow-card,0 0 0 1px rgba(24,27,26,0.06),0 1px 2px rgba(24,27,26,0.06),0 4px 10px -2px rgba(24,27,26,0.06));





--_layer-raised:var(--violet-z-index-raised,1);
--_layer-sticky:var(--violet-z-index-sticky,10);
--_focus-outline-offset:2px;
--_type-meta-size:0.875rem;
--_type-cell-size:0.9375rem;
--_target-size-compact:var(--violet-size-target-compact,24px);
--_target-size-natural:var(--violet-size-target-natural,32px);
--_target-size-comfortable:var(--violet-size-target-comfortable,44px);
--_row-target-size:var(--_target-size-natural);
--_column-resizer-target-size:var(--_target-size-compact);
--_filter-max-inline:min(24rem,100%);
--_toolbar-primary-column:20rem;
--_selection-column-size:3.25rem;
--_selection-control-size:1rem;
--_loading-min-block-size:10rem;
--_overlay-blur:4px;
--_visually-hidden-size:1px;
--_row-padding-inline:var(--violet-data-grid-row-padding-inline,0.875rem);
--_virtualized-max-block-size:var(--violet-data-grid-virtualized-max-block-size,32rem);
}

:host([density="compact"]){
--_row-target-size:var(--_target-size-compact);
--_row-padding-inline:var(--violet-data-grid-row-padding-inline-compact,0.875rem);
}

:host([density="comfortable"]){
--_row-target-size:var(--_target-size-comfortable);
--_row-padding-inline:var(--violet-data-grid-row-padding-inline-comfortable,1rem);
}

:host(:focus-visible){
outline:2px solid var(--_focus-ring);
outline-offset:var(--_focus-outline-offset);
}

:host([busy]) .table-scroll{
cursor:progress;
}

.grid-shell{
display:grid;
gap:var(--_space-stack-sm);
min-inline-size:0;
min-block-size:0;
block-size:100%;
}

.toolbar{
display:grid;
gap:var(--_space-inline-sm);
align-items:start;
}

.fill-actions{
display:flex;
flex-wrap:wrap;
gap:var(--_space-inline-sm);
}

.fill-status{
align-self:center;
color:var(--_text-secondary);
font-size:var(--_type-meta-size);
}

.fill-action{
min-inline-size:24px;
min-block-size:32px;
padding:var(--_space-stack-xs) var(--_space-inline-md);
border:1px solid var(--_border-strong);
border-radius:var(--_radius-md);
background:var(--_surface-card);
color:var(--_text-primary);
font:inherit;
font-size:var(--_type-meta-size);
cursor:pointer;
}

.fill-action:disabled{
color:var(--_text-muted);
cursor:default;
}

.fill-action:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:var(--_focus-outline-offset);
}

.toolbar-meta{
display:flex;
justify-content:space-between;
align-items:center;
gap:var(--_space-inline-sm);
color:var(--_text-secondary);
font-size:var(--_type-meta-size);
}

.toolbar-slot{
display:flex;
flex-wrap:wrap;
gap:var(--_space-inline-sm);
}

.filter-shell{
display:grid;
max-inline-size:var(--_filter-max-inline);
}

.filter-field{
inline-size:100%;
}

.table-region{
position:relative;
min-inline-size:0;
min-block-size:0;
}

.edit-status{
position:absolute;
z-index:var(--_layer-sticky);
inset-block-start:var(--_space-stack-xs);
inset-inline-end:var(--_space-inline-sm);
max-inline-size:min(24rem,calc(100% - (var(--_space-inline-sm) * 2)));
padding:var(--_space-stack-xs) var(--_space-inline-sm);
border:1px solid var(--_error-border);
border-radius:calc(var(--_radius-md) / 2);
background:var(--_error-background);
color:var(--_error-text);
box-shadow:var(--_shadow-card);
font-size:0.8125rem;
line-height:1.35;
pointer-events:none;
}

.edit-status:empty{
display:none;
}

.table-scroll{
box-sizing:border-box;
max-inline-size:100%;
min-inline-size:0;
overflow:auto;
border:1px solid var(--_border-subtle);
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_surface-card);
scrollbar-color:color-mix(in srgb,var(--_border-strong) 65%,transparent) transparent;
outline:none;
}

.table-scroll:focus-visible{
box-shadow:0 0 0 2px var(--_focus-ring);
}

:host([virtualize]) .table-scroll{
block-size:100%;
max-block-size:var(--_virtualized-max-block-size);
overflow-anchor:none;
}

.table-canvas{
--_virtual-total-size:0px;
min-inline-size:100%;
overflow:visible;
}

:host([virtualize]) .table-canvas{
min-block-size:calc(var(--_virtual-total-size,0px) + var(--_row-target-size));
}

.table-scroll::-webkit-scrollbar{
inline-size:0.625rem;
block-size:0.625rem;
}

.table-scroll::-webkit-scrollbar-track{
background:transparent;
}

.table-scroll::-webkit-scrollbar-thumb{
background:color-mix(in srgb,var(--_border-strong) 72%,transparent);
border-radius:999px;
border:2px solid transparent;
background-clip:padding-box;
}

.table-scroll::-webkit-scrollbar-corner{
background:transparent;
}

.table-full-table{
min-inline-size:100%;
inline-size:max-content;
border-collapse:separate;
border-spacing:0;
table-layout:fixed;
}

thead{
background:var(--_surface-subtle);
}

:host([sticky-header]) .table-full-table thead th{
position:sticky;
inset-block-start:0;
z-index:var(--_layer-raised);
background:var(--_surface-subtle);
}

th,
td{
box-sizing:border-box;
block-size:var(--_row-target-size);
border-block-end:1px solid var(--_border-subtle);
padding-inline:var(--_row-padding-inline);
padding-block:0;
text-align:start;
vertical-align:middle;
}

tbody tr:last-of-type td{
border-block-end:none;
}

.virtual-spacer-row,
.virtual-spacer-row td{
padding:0;
border:0;
background:transparent;
overflow-anchor:none;
}

.virtual-spacer-row td{
min-block-size:0;
}

th{
color:var(--_text-secondary);
font-size:var(--_type-meta-size);
font-weight:600;
position:relative;
}

th[data-column-id]{
padding-inline-end:var(--_column-resizer-target-size);
}

th:not(:last-child):not(.virtual-col-spacer),
td:not(:last-child):not(.virtual-col-spacer){
border-inline-end:1px solid var(--_border-subtle);
}

th:not(.virtual-col-spacer):has(+ th.virtual-col-spacer[hidden]),
td:not(.virtual-col-spacer):has(+ td.virtual-col-spacer[hidden]){
border-inline-end:none;
}

th.virtual-col-spacer,
td.virtual-col-spacer{
padding:0;
border:0;
background:transparent;
pointer-events:none;
}

.header-button{
display:inline-flex;
align-items:center;
justify-content:space-between;
gap:var(--_space-inline-sm);
inline-size:100%;
block-size:100%;
padding:0;
padding-inline-end:calc(var(--_space-inline-sm) + 0.5rem);
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:inherit;
cursor:pointer;
}

.header-button:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:var(--_focus-outline-offset);
border-radius:calc(var(--_radius-md) / 2);
}

th[tabindex]:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:-2px;
}

.header-label{
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.sort-indicator{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
color:var(--_text-muted);
flex:0 0 auto;
transition:
opacity 120ms ease,
color 120ms ease;
}

.sort-indicator[data-sorted="false"]{
opacity:0;
color:color-mix(in srgb,var(--_text-muted) 72%,var(--_surface-card));
}

th:hover .sort-indicator[data-sorted="false"],
.header-button:hover .sort-indicator[data-sorted="false"],
.header-button:focus-visible .sort-indicator[data-sorted="false"]{
opacity:1;
}

.column-resizer{
position:absolute;
inset-block:0;
inset-inline-end:0;
box-sizing:border-box;
inline-size:var(--_column-resizer-target-size);
padding:0;
border:none;
background:transparent;
cursor:col-resize;
touch-action:none;
z-index:var(--_layer-sticky);
}

.column-resizer::before{
content: "";
position:absolute;
inset-block:0;
inset-inline-end:0;
inline-size:1px;
background:color-mix(in srgb,var(--_border-strong) 58%,transparent);
opacity:0;
transition:opacity 120ms ease;
}

th:hover .column-resizer::before,
.column-resizer:focus-visible::before{
opacity:1;
}

.column-resizer:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:1px;
border-radius:999px;
}

td{
background:var(--_surface-page);
color:var(--_text-primary);
font-size:var(--_type-cell-size);
position:relative;
user-select:text;
-webkit-user-select:text;
}

td:not(.selection-cell):not(.virtual-col-spacer){
max-inline-size:0;
}

:host([focus-mode="cell"]) td{
user-select:none;
-webkit-user-select:none;
}

td[data-selected="true"]{
background:color-mix(in srgb,var(--_surface-selected) 48%,var(--_surface-page));
}

td[data-fill-preview="true"]{
background:color-mix(in srgb,var(--_surface-selected) 62%,var(--_surface-page));
}

td[data-active="true"]::after{
content: "";
position:absolute;
inset:calc(-1 * var(--_active-cell-ring-width));
pointer-events:none;
z-index:var(--_layer-raised);
border:var(--_active-cell-ring-width) solid var(--_active-cell-ring);
box-sizing:border-box;
}

td[tabindex]:focus{
outline:none;
}

td[tabindex]:focus-visible::after{
border-color:var(--_focus-ring);
}

td[data-active="true"]{
background:color-mix(in srgb,var(--_surface-selected) 70%,var(--_surface-page));
}


.fill-handle{
position:absolute;
inset-inline-end:0;
inset-block-end:0;
inline-size:24px;
block-size:24px;
touch-action:none;
cursor:crosshair;
z-index:var(--_layer-sticky);
}

.fill-handle::after{
content: "";
position:absolute;
inset-inline-end:-3px;
inset-block-end:-3px;
inline-size:6px;
block-size:6px;
border:1px solid var(--_active-cell-ring);
border-radius:2px;
background:var(--_surface-card);
pointer-events:none;
box-shadow:0 0 0 1px var(--_surface-card);
}

.cell-content{
display:block;
inline-size:0;
min-inline-size:100%;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.cell-widget{
display:inline-grid;
align-items:center;
justify-items:start;
inline-size:100%;
min-inline-size:0;
}

.cell-sizing-content{
display:block;
visibility:hidden;
pointer-events:none;
}

.cell-widget[data-align="center"]{
justify-items:center;
}

.cell-checkbox{
display:inline-grid;
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
line-height:0;
--violet-checkbox-inline-target-size:var(--_selection-control-size);
}

.cell-radio{
display:inline-grid;
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
line-height:0;
--violet-radio-inline-target-size:var(--_selection-control-size);
--violet-radio-inline-gap:0;
}

.cell-editor{
position:absolute;
inset-inline-start:var(--_row-padding-inline);
inset-inline-end:var(--_row-padding-inline);
inset-block-start:50%;
transform:translateY(-50%);
display:block;
box-sizing:border-box;
inline-size:auto;
min-inline-size:0;
max-inline-size:calc(100% - (var(--_row-padding-inline) * 2));
padding:0;
border:none;
background:transparent;
color:var(--_text-primary);
font:inherit;
line-height:inherit;
text-align:inherit;
outline:none;
appearance:none;
}

violet-data-grid-pill-select.cell-editor{
inset-inline-start:var(--_row-padding-inline);
inset-inline-end:auto;
inset-block-start:50%;
transform:translateY(-50%);
display:inline-grid;
inline-size:fit-content;
max-inline-size:calc(100% - (var(--_row-padding-inline) * 2));
justify-self:start;
z-index:var(--_layer-raised);
}

input.cell-editor[type="number"]{
appearance:textfield;
-moz-appearance:textfield;
}

input.cell-editor[type="number"]::-webkit-outer-spin-button,
input.cell-editor[type="number"]::-webkit-inner-spin-button{
margin:0;
-webkit-appearance:none;
}

.cell-editor:focus{
outline:none;
}

.cell-editor-hint{
box-sizing:border-box;
position:absolute;

z-index:calc(var(--_layer-sticky) + 1);
inset-inline-start:var(--_row-padding-inline);
inset-block-start:calc(100% - var(--_space-stack-xs));

inline-size:max-content;
max-inline-size:18rem;
overflow-y:auto;
padding:2px var(--_space-stack-xs);
border:1px solid var(--_border-strong);
border-radius:calc(var(--_radius-md) / 2);
background:var(--_surface-floating);
color:var(--_text-primary);
box-shadow:var(--_shadow-card);
font-size:0.75rem;
line-height:1.25;
white-space:normal;
}

.cell-editor-error{
box-sizing:border-box;
position:absolute;
z-index:calc(var(--_layer-sticky) + 1);
inset-inline-start:var(--_row-padding-inline);
inset-block-start:calc(100% - var(--_space-stack-xs));
max-inline-size:calc(100% - (var(--_row-padding-inline) * 2));
overflow-y:auto;
padding:2px var(--_space-stack-xs);
border:1px solid var(--_error-border);
border-radius:calc(var(--_radius-md) / 2);
background:var(--_error-background);
color:var(--_error-text);
box-shadow:var(--_shadow-card);
font-size:0.75rem;
line-height:1.25;
white-space:normal;
}

.cell-editor-hint[data-placement="above"],
.cell-editor-error[data-placement="above"]{
inset-block-start:auto;
inset-block-end:calc(100% - var(--_space-stack-xs));
}

.selection-cell,
.selection-header{
inline-size:var(--_selection-column-size);
padding-inline:0;
line-height:0;
text-align:center;
}

.selection-control{
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
accent-color:var(--_control-selected-foreground);
user-select:auto;
-webkit-user-select:auto;
}

.selection-checkbox{
display:block;
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
line-height:0;
justify-self:center;
--violet-checkbox-inline-target-size:var(--_selection-control-size);
user-select:auto;
-webkit-user-select:auto;
}

.selection-radio{
display:block;
inline-size:var(--_selection-control-size);
block-size:var(--_selection-control-size);
line-height:0;
justify-self:center;
--violet-radio-inline-target-size:var(--_selection-control-size);
--violet-radio-inline-gap:0;
user-select:auto;
-webkit-user-select:auto;
}

tbody tr[data-selected="true"]{
background:var(--_surface-selected);
}

tbody tr[data-selected="true"] td{
color:var(--_text-primary);
}

.loading-state,
.empty-state{
display:grid;
place-items:center;
gap:var(--_space-stack-xs);
min-block-size:var(--_loading-min-block-size);
padding:calc(var(--_row-padding-inline) * 1.5);
text-align:center;
color:var(--_text-secondary);
background:var(--_surface-card);
}

.loading-overlay{
position:absolute;
inset:1px;
display:grid;
place-items:center;
padding:var(--_space-inline-md);
border-radius:calc(var(--_radius-md) - 2px);
background:var(
--violet-data-grid-loading-overlay-background,
color-mix(in srgb,var(--_surface-card) 58%,transparent)
);
color:var(--_text-secondary);
backdrop-filter:blur(calc(var(--_overlay-blur) * 1.75));
-webkit-backdrop-filter:blur(calc(var(--_overlay-blur) * 1.75));
}

.default-slot{
display:contents;
}

.visually-hidden{
position:absolute;
inline-size:var(--_visually-hidden-size);
block-size:var(--_visually-hidden-size);
padding:0;
margin:-1px;
overflow:hidden;
clip:rect(0,0,0,0);
white-space:nowrap;
border:0;
}

th[data-align="center"],
td[data-align="center"]{
text-align:center;
}

th[data-align="end"],
td[data-align="end"]{
text-align:end;
}

@container (min-width:48rem){
.toolbar{
grid-template-columns:minmax(0,var(--_toolbar-primary-column)) minmax(0,1fr);
align-items:end;
}

.toolbar-meta{
justify-content:flex-end;
}
}








@media (forced-colors:active){
td[data-selected="true"],
td[data-fill-preview="true"],
tbody tr[data-selected="true"] td{
background-color:Highlight;
color:HighlightText;
}





td[data-selected="true"] .cell-content,
td[data-fill-preview="true"] .cell-content,
tbody tr[data-selected="true"] td .cell-content{
forced-color-adjust:none;
}

tbody tr td[data-active="true"]{
background-color:Canvas;
color:CanvasText;
}

tbody tr td[data-active="true"] .cell-content{
forced-color-adjust:auto;
}


tbody tr[data-selected="true"] td.selection-cell{
background-color:Canvas;
color:CanvasText;
}

td[data-active="true"]::after,
td[tabindex]:focus-visible::after{
border-color:Highlight;
}

td[tabindex]:focus-visible{
outline:2px solid Highlight;
outline-offset:-2px;
}

.column-resizer::before{
background:CanvasText;
}


.table-scroll:focus-visible{
outline:2px solid Highlight;
outline-offset:-2px;
}
}
`;var lu=Symbol("violetDataGridPrevCell"),ha=Symbol("violetDataGridTextSpan"),pa=Symbol("violetDataGridFillHandle");function Ft(t,e,i){i===null?t.removeAttribute(e):t.setAttribute(e,i)}var _n=class extends vi{bind(e){let i=e.targets[this.targetNodeId],o=e.source;if(!i||!o)return;let r=i[lu];if(r===o){o.tabIndex==="0"&&i.getAttribute("tabindex")!=="0"&&i.setAttribute("tabindex","0");return}if(r===void 0?(i.id=o.cellId,Ft(i,"role",o.cellRole),i.setAttribute("aria-colindex",o.ariaColIndex),Ft(i,"aria-selected",o.ariaSelected),Ft(i,"tabindex",o.tabIndex),Ft(i,"aria-keyshortcuts",o.ariaKeyShortcuts),Ft(i,"aria-describedby",o.ariaDescribedBy),i.setAttribute("headers",o.headerId),i.setAttribute("part",o.resolvedCellPartText),i.setAttribute("data-align",o.align),i.setAttribute("data-row-id",o.rowId),i.setAttribute("data-column-id",o.columnId),i.setAttribute("data-active",o.active?"true":"false"),i.setAttribute("data-selected",o.selected?"true":"false"),i.setAttribute("data-fill-preview",o.fillPreview?"true":"false"),i.setAttribute("data-editing",o.editing?"true":"false"),i.setAttribute("data-range-edge",o.rangeEdge)):(r.cellId!==o.cellId&&(i.id=o.cellId),r.cellRole!==o.cellRole&&Ft(i,"role",o.cellRole),r.ariaColIndex!==o.ariaColIndex&&i.setAttribute("aria-colindex",o.ariaColIndex),r.ariaSelected!==o.ariaSelected&&Ft(i,"aria-selected",o.ariaSelected),(r.tabIndex!==o.tabIndex||o.tabIndex==="0"&&i.getAttribute("tabindex")!=="0")&&Ft(i,"tabindex",o.tabIndex),r.ariaKeyShortcuts!==o.ariaKeyShortcuts&&Ft(i,"aria-keyshortcuts",o.ariaKeyShortcuts),r.ariaDescribedBy!==o.ariaDescribedBy&&Ft(i,"aria-describedby",o.ariaDescribedBy),r.headerId!==o.headerId&&i.setAttribute("headers",o.headerId),r.resolvedCellPartText!==o.resolvedCellPartText&&i.setAttribute("part",o.resolvedCellPartText),r.align!==o.align&&i.setAttribute("data-align",o.align),r.rowId!==o.rowId&&i.setAttribute("data-row-id",o.rowId),r.columnId!==o.columnId&&i.setAttribute("data-column-id",o.columnId),r.active!==o.active&&i.setAttribute("data-active",o.active?"true":"false"),r.selected!==o.selected&&i.setAttribute("data-selected",o.selected?"true":"false"),r.fillPreview!==o.fillPreview&&i.setAttribute("data-fill-preview",o.fillPreview?"true":"false"),r.editing!==o.editing&&i.setAttribute("data-editing",o.editing?"true":"false"),r.rangeEdge!==o.rangeEdge&&i.setAttribute("data-range-edge",o.rangeEdge)),o.hasRichBody){let n=i[ha];n&&n.parentNode===i&&n.remove()}else{let n=i[ha];n||(n=i.ownerDocument.createElement("span"),n.className="cell-content",i[ha]=n),n.parentNode!==i&&i.insertBefore(n,i.firstChild),(!r||r.hasRichBody||r.text!==o.text)&&(n.textContent=o.text)}if(o.showFillHandle){let n=i[pa];n||(n=i.ownerDocument.createElement("span"),n.className="fill-handle",n.setAttribute("data-fill-handle","true"),n.setAttribute("aria-hidden","true"),i[pa]=n),n.parentNode!==i&&i.appendChild(n)}else if(r?.showFillHandle){let n=i[pa];n&&n.parentNode===i&&n.remove()}i[lu]=o}};fe.define(_n);var ey=new _n(void 0);function cu(){return ey}var So=u`
    <span class="cell-content">${t=>t.text}</span>
`,du=u`
    <input
        class="cell-editor"
        data-cell-editor="${t=>t.editor}"
        data-row-id="${t=>t.rowId}"
        data-column-id="${t=>t.columnId}"
        aria-label="${t=>`Edit ${t.columnLabel} for ${t.rowLabel}`}"
        aria-invalid="${t=>t.editingError?"true":"false"}"
        aria-errormessage="${t=>t.editingError?t.editingErrorId:null}"
        aria-describedby="${t=>t.editingHint?t.editingHintId:null}"
        inputmode="${t=>t.editor==="number"?"decimal":null}"
        type="text"
    />
`,uu=u`
    <select
        class="cell-editor"
        data-cell-editor="select"
        data-row-id="${t=>t.rowId}"
        data-column-id="${t=>t.columnId}"
        aria-label="${t=>`Edit ${t.columnLabel} for ${t.rowLabel}`}"
        aria-invalid="${t=>t.editingError?"true":"false"}"
        aria-errormessage="${t=>t.editingError?t.editingErrorId:null}"
        aria-describedby="${t=>t.editingHint?t.editingHintId:null}"
        :value="${t=>t.editValue}"
    >
        ${B(t=>t.editorOptions,u`
                <option value="${t=>t.value}">${t=>t.label}</option>
            `)}
    </select>
`;var ty=/^var\(\s*--violet-data-grid-default-column-width(?:\s*,\s*([^)]+))?\)$/u,iy=/^(\d+(?:\.\d+)?)px$/u,oy=/^(\d+(?:\.\d+)?)rem$/u;function wr(t,e){let i=t.trim(),o=iy.exec(i);if(o){let n=Number.parseFloat(o[1]);return Number.isFinite(n)&&n>0?n:null}let r=oy.exec(i);if(r){let s=Number.parseFloat(r[1])*e;return Number.isFinite(s)&&s>0?s:null}return null}function ry(t,e,i,o){if(!t)return i;let r=t.trim(),n=ty.exec(r);return n?o!==void 0?o:n[1]?wr(n[1],e):i:wr(r,e)}function hu(t,e,i,o){if(t.length<12)return null;let r=new Array(t.length),n=new Array(t.length+1);n[0]=0;for(let s=0;s<t.length;s+=1){let a=ry(t[s].width,e,i,o);if(a===null)return null;r[s]=a,n[s+1]=n[s]+a}return{widths:r,prefixSums:n,totalWidth:n[t.length]}}function pu(t,e,i){if(e<0||e>=t.widths.length||!Number.isFinite(i)||i<=0||t.widths[e]===i)return!1;t.widths[e]=i;for(let o=e;o<t.widths.length;o+=1)t.prefixSums[o+1]=t.prefixSums[o]+t.widths[o];return t.totalWidth=t.prefixSums[t.widths.length],!0}function fu(t){let e=16,i=12*e,o=3.25*e,r;if(typeof getComputedStyle=="function"){let n=t.ownerDocument?.documentElement?getComputedStyle(t.ownerDocument.documentElement):null,s=n?Number.parseFloat(n.fontSize):Number.NaN;Number.isFinite(s)&&s>0&&(e=s,i=12*e,o=3.25*e);let l=getComputedStyle(t).getPropertyValue("--violet-data-grid-default-column-width").trim();if(l){let d=wr(l,e);r=d,i=d}}return{rootFontSizePx:e,customDefaultColumnWidthPx:r,defaultColumnWidthPx:i,selectionColumnWidthPx:o}}function mu(t){let{virtualize:e,columns:i,metrics:o,virtualItems:r}=t;if(!e||!o||o.widths.length!==i.length||r.length===0||r.length>=i.length)return{startIndex:0,endIndex:i.length,renderedColumns:i,horizontalPaddingStart:0,horizontalPaddingEnd:0,isColumnVirtualized:!1};let n=r[0].index,s=r[r.length-1].index+1;if(n>=i.length||s<=0)return{startIndex:0,endIndex:i.length,renderedColumns:i,horizontalPaddingStart:0,horizontalPaddingEnd:0,isColumnVirtualized:!1};let a=Math.max(0,n),l=Math.min(i.length,s),d=o.prefixSums[a]??0,h=Math.max(0,o.totalWidth-(o.prefixSums[l]??o.totalWidth));return{startIndex:a,endIndex:l,renderedColumns:i.slice(a,l),horizontalPaddingStart:d,horizontalPaddingEnd:h,isColumnVirtualized:a>0||l<i.length}}function vu(t){let{bounds:e,startCellRect:i,endCellRect:o,startHeaderRect:r=null,endHeaderRect:n=null,scrollContainer:s,columnMetrics:a,selectionColumnWidthPx:l,headerHeightPx:d,rowStartOffset:h,rowEndOffset:p,rtl:m}=t;if(i&&o){let F=Math.min(i.left,o.left),z=Math.max(i.right,o.right),R=Math.min(i.top,o.top),P=Math.max(i.bottom,o.bottom);return new DOMRect(F,R,Math.max(0,z-F),Math.max(0,P-R))}if(!s)return i??o;let _=s.getBoundingClientRect(),y=null,A=null;if(a&&e.columnEnd<a.widths.length){let F=l+a.prefixSums[e.columnStart],z=l+a.prefixSums[e.columnEnd+1];if(m){let R=Math.abs(s.scrollLeft);A=_.right+R-F,y=_.right+R-z}else y=_.left-s.scrollLeft+F,A=_.left-s.scrollLeft+z}else if(r&&n)y=Math.min(r.left,n.left),A=Math.max(r.right,n.right);else if(i||o||r||n){let F=i??r??o??n,z=o??n??i??r;y=F&&z?Math.min(F.left,z.left):F?.left??null,A=F&&z?Math.max(F.right,z.right):z?.right??null}if(y===null||A===null)return null;let M=i?.top??_.top+d-s.scrollTop+h(e.rowStart),k=o?.bottom??_.top+d-s.scrollTop+p(e.rowEnd);return new DOMRect(Math.min(y,A),Math.min(M,k),Math.abs(A-y),Math.abs(k-M))}function _r(t){return`width:${t}px;inline-size:${t}px;min-inline-size:${t}px;max-inline-size:${t}px;`}function gu(t){return t.button!==0?null:{pointerId:t.pointerId,columnId:t.columnId,startX:t.clientX,startWidth:t.startWidth,rtl:Me(t.element)}}function Cn(t,e){return t.pointerId!==null&&t.columnId!==null&&e===t.pointerId}function fa(t){let e=t.clientX-t.session.startX,i=t.session.rtl?-e:e;return Math.max(t.minimumWidth,Math.round(t.session.startWidth+i))}var ny=8,sy=32;function bu(t){if(t.key!=="ArrowLeft"&&t.key!=="ArrowRight")return null;let e=t.shiftKey?sy:ny,i=t.key==="ArrowRight"!==t.rtl;return Math.max(t.minimumWidth,Math.round(t.currentWidth+(i?e:-e)))}function ma(){return{pointerId:null,columnId:null,startX:0,startWidth:0,rtl:!1}}var Cr="Control+Alt+R";function kn(t){return t.ctrlKey&&t.altKey&&!t.metaKey&&!t.shiftKey&&t.code==="KeyR"}function yu(t){return t==null?"":String(t)}function kr(t){if(typeof t=="boolean")return t;if(typeof t=="number")return Number.isFinite(t)&&t!==0;if(typeof t=="string"){let e=t.trim().toLowerCase();return e==="true"||e==="1"||e==="yes"||e==="on"}return!1}function va(t,e){if(t.parse)return t.parse(e,t.rowData);if(t.editor==="checkbox")return kr(e);if(t.editor==="number"){let i=String(e??"");if(i.trim()==="")return null;let o=Number(i);return Number.isNaN(o)?i:o}return e}function xu(t,e){if(t.editor==="number"&&!t.parse){let i=String(e??"");if(i.trim()!==""&&!Number.isFinite(Number(i)))return{valid:!1,message:"Enter a valid number."}}try{return{valid:!0,value:va(t,e)}}catch(i){return{valid:!1,message:i instanceof Error&&i.message.trim()?i.message:"Enter a valid value."}}}function wu(t){return t==="select"||t==="custom"}var zo=Object.freeze([]),Eo=Object.freeze([1]),ay=u`
    ${v(t=>t.editing&&(t.editor==="text"||t.editor==="number"),u`
            <span class="cell-sizing-content" aria-hidden="true">
                ${Vi(t=>t,t=>t.cellTemplate??So)}
            </span>
            ${du}
        `)}
    ${v(t=>t.editing&&t.editor==="select",u`
            <span class="cell-sizing-content" aria-hidden="true">
                ${Vi(t=>t,t=>t.cellTemplate??So)}
            </span>
            ${uu}
        `)}
    ${v(t=>t.editing&&t.editor==="custom",u`
            <span class="cell-sizing-content" aria-hidden="true">
                ${Vi(t=>t,t=>t.cellTemplate??So)}
            </span>
            ${Vi(t=>t,t=>t.editorTemplate??So)}
        `)}
    ${v(t=>!t.editing&&t.editor==="checkbox",u`
            <span class="cell-widget" data-align="${t=>t.align}">
                <violet-checkbox
                    class="cell-checkbox"
                    data-cell-widget="checkbox"
                    inline
                    tabindex="${(t,e)=>String(e.parentContext.parent.cellCheckboxTabIndexFor(t.rowId,t.columnId))}"
                    aria-label="${t=>`${t.columnLabel} for ${t.rowLabel}`}"
                    :checked="${t=>kr(t.rawValue)}"
                    ?disabled="${t=>!t.editable}"
                    @click="${(t,e)=>e.parentContext.parent.handleCellCheckboxClick(t.rowId,t.columnId,e.event)}"
                ></violet-checkbox>
            </span>
        `)}
    ${v(t=>t.editing&&!!t.editingError,u`
          <span
              class="cell-editor-error"
              id="${t=>t.editingErrorId}"
              role="alert"
          >${t=>t.editingError}</span>
      `)}
    ${v(t=>t.editing&&!!t.editingHint,u`
          <span class="cell-editor-hint" id="${t=>t.editingHintId}"
          >${t=>t.editingHint}</span>
      `)}
    ${v(t=>!t.editing&&t.editor!=="checkbox",u`
            ${Vi(t=>t,t=>t.cellTemplate??So)}
        `)}
`,ly=u`
    <tr
        part="row"
        data-index="${t=>String(t.item.index)}"
        data-selected="${(t,e)=>String(e.parent.isRowSelected(t.row.id))}"
        data-row-index="${t=>String(t.item.index)}"
        aria-rowindex="${t=>String(t.item.index+2)}"
        aria-selected="${(t,e)=>e.parent.selectionMode==="none"?null:String(e.parent.isRowSelected(t.row.id))}"
    >
        <td
            class="selection-cell"
            part="${(t,e)=>e.parent.focusMode==="cell"&&e.parent.isSelectionCellActive(t.row.id)?"cell active-cell":"cell"}"
            role="${(t,e)=>e.parent.focusMode==="cell"&&e.parent.selectionMode!=="none"?"gridcell":null}"
            aria-colindex="${(t,e)=>e.parent.selectionMode==="none"?null:"1"}"
            tabindex="${(t,e)=>e.parent.selectionCellTabIndexFor(t.row.id)}"
            data-selection-row-id="${t=>t.row.id}"
            data-active="${(t,e)=>e.parent.focusMode==="cell"?String(e.parent.isSelectionCellActive(t.row.id)):null}"
            headers="${(t,e)=>e.parent.selectionHeaderId}"
            ?hidden="${(t,e)=>e.parent.selectionMode==="none"}"
        >
            ${v((t,e)=>e.parent.selectionMode==="single",u`
                    <violet-radio
                        class="selection-radio"
                        inline
                        value="${t=>t.row.id}"
                        name="${(t,e)=>e.parent.selectionControlName}"
                        aria-label="${(t,e)=>e.parent.selectionLabelFor(t.row.id,t.row.label)}"
                        :checked="${(t,e)=>e.parent.isRowSelected(t.row.id)}"
                        :managedTabIndex="${(t,e)=>e.parent.rowSelectionControlTabIndexFor(t.row.id)}"
                        @pointerdown="${(t,e)=>e.parent.handleSelectionControlPointerDown(e.event)}"
                        @click="${(t,e)=>e.parent.handleSelectionControlClick(e.event)}"
                        @change="${(t,e)=>e.parent.handleRowSelection(t.row.id,e.event)}"
                    ></violet-radio>
                `)}
            ${v((t,e)=>e.parent.selectionMode==="multiple",u`
                    <violet-checkbox
                        class="selection-checkbox"
                        inline
                        tabindex="${(t,e)=>String(e.parent.rowSelectionControlTabIndexFor(t.row.id))}"
                        aria-label="${(t,e)=>e.parent.selectionLabelFor(t.row.id,t.row.label)}"
                        :checked="${(t,e)=>e.parent.isRowSelected(t.row.id)}"
                        @pointerdown="${(t,e)=>e.parent.handleSelectionControlPointerDown(e.event)}"
                        @click="${(t,e)=>e.parent.handleRowCheckboxClick(t.row.id,e.event)}"
                    ></violet-checkbox>
                `)}
        </td>
        ${B((t,e)=>e.parent.virtualize&&e.parent.horizontalPaddingStart>0?Eo:zo,u`<td class="virtual-col-spacer" aria-hidden="true"></td>`)}
        ${B(t=>t.cells,u`
                <td ${cu()}>${v(t=>t.hasRichBody,ay)}</td>
            `)}
        ${B((t,e)=>e.parent.virtualize&&e.parent.horizontalPaddingEnd>0?Eo:zo,u`<td class="virtual-col-spacer" aria-hidden="true"></td>`)}
    </tr>
`,cy=u`
    <div class="table-canvas" style="--_virtual-total-size:${t=>`${t.virtualTotalSize}px`};">
        <table
            class="table-full-table"
            part="table"
            role="${t=>t.focusMode==="cell"?"grid":null}"
            aria-multiselectable="${t=>t.focusMode==="cell"?"true":null}"
            aria-label="${t=>t.hostAriaLabel}"
            aria-rowcount="${t=>String(t.logicalRowCount)}"
            aria-colcount="${t=>String(t.logicalColumnCount)}"
        >
        <colgroup>
            <!-- With selection off the selection cells are hidden, so the column is hidden too: a hidden <col>
                 creates no column slot, and a visible one would shift every cell one slot to the left. -->
            <col
                class="selection-column"
                ?hidden="${t=>t.selectionMode==="none"}"
                style="width:var(--_selection-column-size);inline-size:var(--_selection-column-size);min-inline-size:var(--_selection-column-size);max-inline-size:var(--_selection-column-size);"
            />
            ${B(t=>t.virtualize&&t.horizontalPaddingStart>0?Eo:zo,u`
                    <col
                        class="virtual-col-spacer"
                        style="${(t,e)=>_r(e.parent.horizontalPaddingStart)}"
                    />
                `)}
                ${B(t=>t.renderedColumns,u`
                    <col data-column-id="${t=>t.id}" style="${t=>t.widthStyle}" />
                `)}
            ${B(t=>t.virtualize&&t.horizontalPaddingEnd>0?Eo:zo,u`
                    <col
                        class="virtual-col-spacer"
                        style="${(t,e)=>_r(e.parent.horizontalPaddingEnd)}"
                    />
                `)}
        </colgroup>
        <thead part="head">
            <tr part="header-row" aria-rowindex="1">
                <th
                    id="${t=>t.selectionHeaderId}"
                    class="selection-header"
                    part="header-cell selection-header-cell"
                    scope="col"
                    aria-colindex="${t=>t.selectionMode==="none"?null:"1"}"
                    aria-label="${t=>t.selectionHeaderLabel}"
                    tabindex="${t=>t.selectionHeaderCellTabIndex}"
                    ?hidden="${t=>t.selectionMode==="none"}"
                    @keydown="${(t,e)=>t.handleSelectionHeaderKeydown(e.event)}"
                    @focusin="${(t,e)=>t.handleSelectionHeaderFocus(e.event)}"
                >
                    <span class="visually-hidden">${t=>t.selectionHeaderLabel}</span>
                    ${v(t=>t.selectionMode==="multiple"&&t.presentedRows.length>0,u`
                            <violet-checkbox
                                class="selection-checkbox"
                                inline
                                tabindex="${t=>t.selectAllTabIndex}"
                                aria-label="Select all rows"
                                :checked="${t=>t.allRowsSelected}"
                                :indeterminate="${t=>t.partiallySelected}"
                                @pointerdown="${(t,e)=>t.handleSelectionControlPointerDown(e.event)}"
                                @click="${(t,e)=>t.handleToggleAllCheckboxClick(e.event)}"
                            ></violet-checkbox>
                        `)}
                </th>
                ${B(t=>t.virtualize&&t.horizontalPaddingStart>0?Eo:zo,u`
                        <th
                            class="virtual-col-spacer"
                            aria-hidden="true"
                            style="${(t,e)=>_r(e.parent.horizontalPaddingStart)}"
                        ></th>
                    `)}
                ${B(t=>t.renderedColumns,u`
                        <th
                            id="${t=>t.headerId}"
                            part="${t=>t.headerPartText}"
                            scope="col"
                            aria-colindex="${t=>t.ariaColIndex}"
                            data-column-id="${t=>t.id}"
                            data-align="${t=>t.align}"
                            aria-sort="${(t,e)=>e.parent.sortStateFor(t.id)}"
                            style="${t=>t.widthStyle}"
                            tabindex="${(t,e)=>t.sortable?null:e.parent.columnHeaderTabIndexFor(t.id)}"
                            aria-keyshortcuts="${t=>t.sortable?null:Cr}"
                            @keydown="${(t,e)=>e.parent.handleColumnHeaderKeydown(t.id,e.event)}"
                            @focusin="${(t,e)=>e.parent.handleColumnHeaderFocus(t.id,e.event)}"
                        >
                            ${v(t=>t.sortable,u`
                                    <button
                                        class="header-button"
                                        type="button"
                                        tabindex="${(t,e)=>e.parent.columnHeaderTabIndexFor(t.id)}"
                                        aria-keyshortcuts="${()=>Cr}"
                                        @click="${(t,e)=>e.parent.handleSortRequest(t.id)}"
                                    >
                                        <span class="header-label">${t=>t.label}</span>
                                        <violet-icon
                                            class="sort-indicator"
                                            data-sorted="${(t,e)=>String(e.parent.isSortedColumn(t.id))}"
                                            icon="${(t,e)=>e.parent.sortIconNameFor(t.id)}"
                                            decorative
                                        ></violet-icon>
                                    </button>
                                `)}
                            ${v(t=>!t.sortable,u`
                                    <span class="header-label">${t=>t.label}</span>
                                `)}
                            <button
                                class="column-resizer"
                                type="button"
                                tabindex="-1"
                                aria-label="${t=>`Resize ${t.label} column`}"
                                data-column-resizer="${t=>t.id}"
                                @pointerdown="${(t,e)=>e.parent.handleColumnResizePointerDown(t.id,e.event)}"
                                @pointermove="${(t,e)=>e.parent.handleColumnResizePointerMove(e.event)}"
                                @pointerup="${(t,e)=>e.parent.handleColumnResizePointerUp(e.event)}"
                                @pointercancel="${(t,e)=>e.parent.handleColumnResizePointerCancel(e.event)}"
                                @dblclick="${(t,e)=>e.parent.handleColumnResizeDoubleClick(t.id,e.event)}"
                                @keydown="${(t,e)=>e.parent.handleColumnResizeKeyDown(t.id,e.event)}"
                            ></button>
                        </th>
                    `)}
                ${B(t=>t.virtualize&&t.horizontalPaddingEnd>0?Eo:zo,u`
                        <th
                            class="virtual-col-spacer"
                            aria-hidden="true"
                            style="${(t,e)=>_r(e.parent.horizontalPaddingEnd)}"
                        ></th>
                    `)}
            </tr>
        </thead>
        <tbody part="body">
            <tr
                class="virtual-spacer-row"
                aria-hidden="true"
                ?hidden="${t=>!t.virtualize||t.virtualPaddingStart<=0}"
            >
                <td
                    colspan="${t=>String(t.columnSpan)}"
                    style="block-size:${t=>`${t.virtualPaddingStart}px`};"
                ></td>
            </tr>
            ${B(t=>t.renderedRows,ly)}
            <tr
                class="virtual-spacer-row"
                aria-hidden="true"
                ?hidden="${t=>!t.virtualize||t.virtualPaddingEnd<=0}"
            >
                <td
                    colspan="${t=>String(t.columnSpan)}"
                    style="block-size:${t=>`${t.virtualPaddingEnd}px`};"
                ></td>
            </tr>
        </tbody>
    </table>
    </div>
`,_u=u`
    <div class="grid-shell">
        ${v(t=>t.shouldShowToolbar,u`
                <div class="toolbar" part="toolbar">
                    ${v(t=>t.showsBuiltInFilter,u`
                            <div class="filter-shell">
                                <violet-text-field
                                    class="filter-field"
                                    aria-label="Filter rows"
                                    type="search"
                                    :value="${t=>t.filterState.query??""}"
                                    placeholder="Filter visible rows"
                                    @input="${(t,e)=>t.handleFilterInput(e.event)}"
                                ></violet-text-field>
                            </div>
                        `)}
                    ${v(t=>t.focusMode==="cell",u`
                          <div class="fill-actions" role="group" aria-label="Fill selection">
                              <button class="fill-action" type="button"
                                  ?disabled="${t=>!t.canFillSelection("down")}"
                                  @click="${t=>t.handleFillAction("down")}"
                              >Fill down</button>
                              <button class="fill-action" type="button"
                                  ?disabled="${t=>!t.canFillSelection("right")}"
                                  @click="${t=>t.handleFillAction("right")}"
                              >Fill right</button>
                              <span class="fill-status" role="status" aria-live="polite" aria-atomic="true"
                              >${t=>t.fillAnnouncement}</span>
                          </div>
                      `)}
                    <div class="toolbar-meta">
                        <span>${t=>t.rowSummary}</span>
                        <div class="toolbar-slot">
                            <slot
                                name="toolbar"
                                @slotchange="${(t,e)=>t.handleToolbarSlotChange(e.event)}"
                            ></slot>
                        </div>
                    </div>
                </div>
            `)}

        <slot class="default-slot"></slot>

        <div class="table-region">
            <div
                class="edit-status"
                part="edit-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
            >${t=>t.editAnnouncement}</div>
            ${v(t=>t.presentedRows.length>0,u`
                            <div
                                class="table-scroll"
                                tabindex="${t=>t.scrollContainerTabIndex}"
                                @focus="${(t,e)=>t.handleGridFocus(e.event)}"
                                @focusin="${(t,e)=>t.handleGridFocusIn(e.event)}"
                                @scroll="${t=>t.handleGridScroll()}"
                                @click="${(t,e)=>t.handleGridClick(e.event)}"
                                @dblclick="${(t,e)=>t.handleGridDoubleClick(e.event)}"
                                @pointerdown="${(t,e)=>t.handleGridPointerDown(e.event)}"
                                @pointermove="${(t,e)=>t.handleGridPointerMove(e.event)}"
                                @pointerup="${(t,e)=>t.handleGridPointerUp(e.event)}"
                                @pointercancel="${(t,e)=>t.handleGridPointerCancel(e.event)}"
                                @focusout="${(t,e)=>t.handleGridFocusOut(e.event)}"
                                @input="${(t,e)=>t.handleGridInput(e.event)}"
                                @change="${(t,e)=>t.handleGridChange(e.event)}"
                                @copy="${(t,e)=>t.handleGridCopy(e.event)}"
                                @paste="${(t,e)=>t.handleGridPaste(e.event)}"
                                @keydown="${(t,e)=>t.handleGridKeydown(e.event)}"
                            >
                                ${v(t=>t.focusMode==="cell",u`
                                        <span class="visually-hidden" id="${t=>t.activeCellLabelId}" aria-hidden="true">
                                            ${t=>t.activeCellDescription}
                                        </span>
                                        <span class="visually-hidden" id="${t=>t.activeCellDescribeId}">
                                            ${t=>t.activeCellDescribeText}
                                        </span>
                                    `)}
                                ${cy}
                            </div>
                `)}

            ${v(t=>t.presentedRows.length===0&&!t.busy,u`
                    <div class="empty-state" part="empty-state">
                        <slot name="empty">No rows available.</slot>
                    </div>
                `)}

            ${v(t=>t.busy,u`
                    <div class="loading-overlay" part="loading-state">
                        <slot name="loading">Loading rows...</slot>
                    </div>
                `)}
        </div>
    </div>
`;function Cu(t,e){let i=e.target;if(i){if(t.focusMode==="cell"){if(t.editingCell)return;if(i instanceof HTMLTableCellElement&&i.classList.contains("selection-cell")){let o=i.dataset.selectionRowId;o&&t.focusedSelectionRowId!==o&&t.setFocusedSelectionRow(o);return}if(i instanceof HTMLTableCellElement&&i.dataset.rowId&&i.dataset.columnId){let o={rowId:i.dataset.rowId,columnId:i.dataset.columnId};(t.focusedSelectionRowId!==null||!t.sameEditingLocation(t.activeCell,o))&&(t.focusedSelectionRowId=null,t.setActiveCellDirect(o))}return}if(i.matches("violet-radio.selection-radio, violet-checkbox.selection-checkbox")){let o=t.selectionControlRowId(i);o&&(t.rowModeFocusRowId=o,t.rowModeFocusColumnId=null);return}if(i.matches("violet-checkbox.cell-checkbox")){let o=i.closest("td[data-row-id][data-column-id]");o?.dataset.rowId&&o.dataset.columnId&&(t.rowModeFocusRowId=o.dataset.rowId,t.rowModeFocusColumnId=o.dataset.columnId)}}}function ku(t,e){if(t.focusMode!=="cell")return t.handleRowModeBodyKeydown(e);if(e.isComposing||e.keyCode===229)return!0;let i=e.target;if(t.isEditorElement(i))return e.key==="Enter"?(e.preventDefault(),t.commitActiveEdit()?t.focusActiveCell({preventScroll:!0}):t.refocusActiveEditor(),!1):e.key==="Tab"?(e.preventDefault(),t.commitEditingCellAndMove(e.shiftKey?-1:1),!1):e.key==="Escape"?(e.preventDefault(),t.cancelActiveEdit(),t.focusActiveCell({preventScroll:!0}),!1):!0;let o=t.customCellWidgetFromTarget(i);if(o)return t.handleCustomCellWidgetKeydown(o,e);let r=t.getScrollContainer(),n=i instanceof HTMLTableCellElement&&i.classList.contains("selection-cell"),s=i instanceof HTMLTableCellElement&&!!(i.dataset.rowId&&i.dataset.columnId);if(i&&i!==r&&!s&&!n)return!0;let a=s||n||t.shadowActiveElement===r;if(n||i===r&&t.focusedSelectionRowId)return t.handleSelectionCellKeydown(e,i,a);if(kn(e)&&t.activeCell)return e.preventDefault(),!t.focusColumnResizer(t.activeCell.columnId,t.getActiveGridCellElement()??r);if((e.metaKey||e.ctrlKey)&&!e.shiftKey&&!e.altKey&&e.key.toLowerCase()==="c")return t.scheduleNativeCopyFallback(),!0;if((e.key===" "||e.key==="Spacebar"||e.key==="Enter")&&t.activeCell){let h=t.presentedCellAt(t.activeCell);if(h?.editable&&h.editor==="checkbox")return e.preventDefault(),t.commitCheckboxCellToggle(t.activeCell,!t.booleanCellValue(h.rawValue)),!1}if((e.key==="Enter"||e.key==="F2")&&t.activeCell){if(e.key==="Enter"){let p=t.getActiveCellElement(),m=p?t.customCellWidgetsInCell(p):[];if(m.length>0)return e.preventDefault(),m[0]?.focus({preventScroll:!0}),!1}return t.presentedCellAt(t.activeCell)?.editable?(e.preventDefault(),t.startEditingCell(t.activeCell),!1):!0}let l=ye(e.key,t.element);if(l==="ArrowUp"&&!e.shiftKey&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&t.activeCell&&t.activeCell.rowId===t.presentedRows[0]?.id&&t.focusColumnHeader(t.activeCell.columnId))return e.preventDefault(),!1;if(t.selectionMode!=="none"&&!e.shiftKey&&!e.altKey&&t.activeCell){let h=t.columnIndexForId(t.activeCell.columnId);if(l==="ArrowLeft"&&!e.ctrlKey&&!e.metaKey&&h===0)return e.preventDefault(),t.setFocusedSelectionRow(t.activeCell.rowId),a&&t.focusActiveCell({preventScroll:!0}),!1}let d=t.nextCellLocationForKey(e,l);return d?(e.preventDefault(),t.setActiveCell(d,{extendRange:e.shiftKey}),a&&t.focusActiveCell({preventScroll:!0}),!1):!0}function Su(t,e){if(t.focusMode!=="cell")return!0;if(t.suppressNextGridClick)return t.suppressNextGridClick=!1,!0;let i=e.target;if(t.isEditorEvent(e)||t.isEditorElement(i)||t.isInteractiveCellWidgetEvent(e)||t.isInteractiveCellWidgetTarget(i))return!0;let o=e,r=i instanceof Element?i.closest("td.selection-cell[data-selection-row-id]"):null;if(r?.dataset.selectionRowId)return t.editingCell&&!t.commitActiveEdit()?(t.refocusActiveEditor(),!0):(t.setFocusedSelectionRow(r.dataset.selectionRowId),t.focusActiveCell({preventScroll:!0}),!0);let n=t.locationFromMouseEvent(o)??t.locationFromEvent(e)??t.locationFromTarget(i);if(!n){if(o.detail>=2&&t.activeCell){let p=t.presentedCellAt(t.activeCell);p?.editable&&p.editor!=="checkbox"&&t.startEditingCell(t.activeCell)}return!0}if(t.editingCell&&!t.sameEditingLocation(t.editingCell,n)&&!t.commitActiveEdit())return t.refocusActiveEditor(),!0;let s=t.activeCell?.rowId===n.rowId&&t.activeCell?.columnId===n.columnId,a=t.presentedCellAt(n);if(s&&a?.editable&&t.opensOnSingleActiveClick(a.editor))return t.startEditingCell(n),!0;t.handleCellPointerActivate(n.rowId,n.columnId,o.shiftKey);let l=typeof o.timeStamp=="number"?o.timeStamp:performance.now(),d=t.lastCellClickLocation?.rowId===n.rowId&&t.lastCellClickLocation?.columnId===n.columnId,h=l-t.lastCellClickTimestamp<=350;if(o.detail>=2||d&&h){let p=t.presentedCellAt(n);p?.editable&&p.editor!=="checkbox"&&t.startEditingCell(n)}return t.lastCellClickLocation=n,t.lastCellClickTimestamp=l,!0}function zu(t,e){if(t.focusMode!=="cell")return!0;let i=e.target;if(!i&&!t.locationFromEvent(e)||t.isEditorEvent(e)||t.isEditorElement(i)||t.isInteractiveCellWidgetEvent(e)||t.isInteractiveCellWidgetTarget(i)||t.isFillHandleEvent(e)||t.isFillHandleTarget(i))return!0;let o=t.locationFromMouseEvent(e)??t.locationFromEvent(e)??t.locationFromTarget(i);if(!o){if(t.activeCell){let n=t.presentedCellAt(t.activeCell);if(n?.editable&&n.editor!=="checkbox")return e.preventDefault(),t.startEditingCell(t.activeCell),!1}return!0}return t.presentedCellAt(o)?.editor==="checkbox"?!0:(e.preventDefault(),t.handleCellPointerActivate(o.rowId,o.columnId,!1),t.startEditingCell(o),!1)}function Tu(t){if(t.length<=150)return t;let e=t.slice(0,100),i=t.length-100,o=Math.max(1,Math.floor(i/50));for(let n=100;n<t.length&&e.length<150;n+=o){let s=t[n];s&&e.push(s)}let r=t[t.length-1];return r&&!e.includes(r)&&e.push(r),e}function Eu(t){return/[\t\r\n"]/.test(t)?`"${t.replace(/"/g,'""')}"`:t}function Iu(t){let e=[],i=[],o="",r=0,n=!0;for(;r<t.length;){let s=t[r];if(n&&s==='"'){for(r+=1;r<t.length;){if(t[r]==='"'){if(t[r+1]==='"'){o+='"',r+=2;continue}r+=1;break}o+=t[r],r+=1}n=!1;continue}s==="	"?(i.push(o),o="",n=!0):s===`
`?(i.push(o),e.push(i),i=[],o="",n=!0):(o+=s,n=!1),r+=1}return i.push(o),e.push(i),e}function $u(t){let{selection:e,locations:i,rows:o,columns:r,getCellText:n}=t;if(!i.length)return"";if(!e)return Eu(n(i[0]));let s=[];for(let a=e.rowStart;a<=e.rowEnd;a+=1){let l=[];for(let d=e.columnStart;d<=e.columnEnd;d+=1){let h=o[a],p=r[d];!h||!p||l.push(Eu(n({rowId:h.id,columnId:p.id})))}s.push(l.join("	"))}return s.join(`
`)}function Au(t){let e=t.replace(/\r\n/g,`
`).replace(/\r/g,`
`);return e.endsWith(`
`)?e.slice(0,-1):e}function Ru(t){let{selection:e,rows:i,columns:o,activeCell:r}=t;if(!e)return r;let n=i[e.rowStart],s=o[e.columnStart];return!n||!s?r:{rowId:n.id,columnId:s.id}}function Sn(t,e){return e.render?.(t.data)??e.value?.(t.data)??(e.id in Object(t.data)?t.data[e.id]:void 0)}var dy=Object.freeze([]);function Fu(t,e){return t.editorOptions?typeof t.editorOptions=="function"?t.editorOptions(e):t.editorOptions:dy}function Mu(t){return Number.isNaN(t.getTime())?"":t.toISOString()}function ga(t){if(t==null)return"";if(typeof t=="string")return t;if(typeof t=="number"||typeof t=="boolean"||typeof t=="bigint")return String(t);if(t instanceof Date)return Mu(t);if(typeof Node<"u"&&t instanceof Node)return t.textContent??"";if(Array.isArray(t))return t.map(e=>ga(e)).join(", ");try{return JSON.stringify(t)}catch{return String(t)}}function ba(t){return t==null?"":typeof t=="string"||typeof t=="number"||typeof t=="boolean"||typeof t=="bigint"?String(t):t instanceof Date?Mu(t):Array.isArray(t)?t.map(e=>ga(e)).join(", "):ga(t)}function Vu(t){return t.column.serialize?t.column.serialize(t.rawValue,t.rowData):t.column.editor==="checkbox"?t.booleanCellValue(t.rawValue)?"true":"false":ba(t.rawValue)}var uy=new Intl.Collator(void 0,{numeric:!0,sensitivity:"base"});function hy(t,e,i,o){if(i&&!o){let n=i.get(e),s=n?.get(t);if(s)return s;let a=ba(Sn(t,e));return s={key:a,number:Du(a)},n||(n=new WeakMap,i.set(e,n)),n.set(t,s),s}let r=o?o(t,e):ba(Sn(t,e));return{key:r,number:Du(r)}}function Ou(t){let e=t.rows??[];if(!t.sort||t.sortMode==="external")return[...e];let i=t.columns.find(l=>l.id===t.sort?.columnId);if(!i?.sortable)return[...e];let o=t.sort.direction==="ascending"?1:-1,r=e.length,n=new Array(r),s=!0;for(let l=0;l<r;l+=1){let d=e[l],h=hy(d,i,t.sortCache,t.getSortKey);h.number===null&&(s=!1),n[l]={row:d,key:h.key,number:h.number}}s?n.sort((l,d)=>vy(l.number,d.number)*o):n.sort((l,d)=>uy.compare(l.key,d.key)*o);let a=new Array(r);for(let l=0;l<r;l+=1)a[l]=n[l].row;return a}var py=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/,fy=/^[+-]?\d+$/,my=/^[+-]?Infinity$/;function Du(t){let e=t.trim();if(e===""||e==="NaN")return"blank";if(!py.test(e)&&!my.test(e))return null;let i=Number(e);return!Number.isInteger(i)||Number.isSafeInteger(i)?{value:i}:{value:i,exact:fy.test(e)?BigInt(e):BigInt(i)}}function vy(t,e){return t==="blank"||e==="blank"?(t==="blank"?0:1)-(e==="blank"?0:1):t.value!==e.value?t.value<e.value?-1:1:t.exact!==void 0&&e.exact!==void 0&&t.exact!==e.exact?t.exact<e.exact?-1:1:0}function Pu(t,e,i){return!e?.editable||e.editor==="checkbox"?null:{editingCell:t,editingValue:i}}function Lu(t){return{nextState:gy(),cancelledCell:t}}function gy(){return{editingCell:null,editingValue:""}}function Bu(t){return typeof t?.value=="string"?t.value:""}function ya(t,e){let i=t;i&&(i.value=e)}function Nu(t){if(t?.focus?.({preventScroll:!0}),t instanceof HTMLTextAreaElement){let i=t.value.length;t.setSelectionRange(i,i);return}if(t instanceof HTMLInputElement){let i=t.value.length;try{t.setSelectionRange(i,i)}catch{}}}function Hu(t,e,i){let r=t.getBoundingClientRect().top+t.clientTop,n=r+t.clientHeight,s=e.getBoundingClientRect(),a=i.getBoundingClientRect(),l=i.offsetHeight-i.clientHeight,d=Math.max(a.height,i.scrollHeight+l),h=i.dataset.placement==="above"?Math.max(0,a.bottom-s.top):Math.max(0,s.bottom-a.top),p=n-s.bottom+h,m=s.top+h-r,_=p<d&&m>p,y=_?m:p;_?i.dataset.placement="above":delete i.dataset.placement,d>y&&y>0?i.style.maxBlockSize=`${Math.floor(y)}px`:i.style.maxBlockSize=""}function ju(t,e,i){let o=new Set(i);for(let r of e)o.has(r)||(t.unobserve(r),e.delete(r));for(let r of o)e.has(r)||(t.observe(r),e.add(r))}function qu(t,e,i){if(!t||!(i instanceof Node))return!1;if(t.contains(i)||t.shadowRoot?.contains(i))return!0;let r=(i instanceof HTMLElement?i:i.parentElement)?.closest("[data-cell-widget]")??null;if(!r)return!1;let n=r.closest("td[data-row-id][data-column-id]");return!!(n&&e&&n.dataset.rowId===e.rowId&&n.dataset.columnId===e.columnId)}function Wu(t,e,i,o){if(i!==null||t?.matches?.(":focus-within")||t?.open||t?.shadowRoot?.activeElement)return!0;let n=e?.activeElement;return!!(n&&o(n))}function by(t){let e=typeof t.composedPath=="function"?t.composedPath():[],i=[],o=new Set,r=n=>{o.has(n)||(o.add(n),i.push(n))};for(let n of e){if(n instanceof HTMLElement){r(n);continue}n instanceof Node&&n.parentElement instanceof HTMLElement&&r(n.parentElement)}return i}function xa(t,e){for(let i of by(t)){let o=i.closest(e);if(o instanceof HTMLElement)return o}return null}function Ku(t){let e=t instanceof HTMLElement?t:t instanceof Node?t.parentElement:null;return e?e.closest("td[data-row-id][data-column-id]"):null}function Gu(t){return xa(t,"td[data-row-id][data-column-id]")}function yy(t,e,i){let o=t.find(n=>n.id===i.rowId),r=e.findIndex(n=>n.id===i.columnId);return!o||r<0?null:o.cells[r]??null}function Yu(t,e){if(!e)return!1;for(let i=e.rowStart;i<=e.rowEnd;i+=1){let o=t[i];if(o){for(let r=e.columnStart;r<=e.columnEnd;r+=1)if(o.cells[r]?.editable)return!0}}return!1}function zn(t,e,i,o,r){for(let n=e;n<=i;n+=1){let s=t[n];if(!s)return!1;for(let a=o;a<=r;a+=1)if(!s.cells[a]?.editable)return!1}return!0}function Xu(t,e,i){let o={...i};for(let r=i.rowStart-1;r>=e.rowStart&&zn(t,r,r,o.columnStart,o.columnEnd);r-=1)o.rowStart=r;for(let r=i.rowEnd+1;r<=e.rowEnd&&zn(t,r,r,o.columnStart,o.columnEnd);r+=1)o.rowEnd=r;for(let r=i.columnStart-1;r>=e.columnStart&&zn(t,o.rowStart,o.rowEnd,r,r);r-=1)o.columnStart=r;for(let r=i.columnEnd+1;r<=e.columnEnd&&zn(t,o.rowStart,o.rowEnd,r,r);r+=1)o.columnEnd=r;return o}function Qu(t){let{text:e,originIndices:i,selection:o,selectedLocations:r,rows:n,columns:s,normalizeValue:a}=t,l=Iu(e),d=l.length===1&&(l[0]?.length??0)===1;if(o&&d)return r.flatMap(p=>{let m=yy(n,s,p);return m?.editable?[{rowId:p.rowId,columnId:p.columnId,value:a(m,l[0]?.[0]??"")}]:[]});let h=[];for(let p=0;p<l.length;p+=1){let m=l[p]??[],_=n[i.rowIndex+p];if(!_)break;for(let y=0;y<m.length;y+=1){let A=s[i.columnIndex+y],M=_.cells[i.columnIndex+y];if(!A||!M)break;M.editable&&h.push({rowId:_.id,columnId:A.id,value:a(M,m[y]??"")})}}return h}function Uu(t,e){return(t%e+e)%e}function Zu(t){let{rows:e,columns:i,sourceBounds:o,targetBounds:r,normalizeValue:n}=t,s=o.rowEnd-o.rowStart+1,a=o.columnEnd-o.columnStart+1,l=[];for(let d=r.rowStart;d<=r.rowEnd;d+=1)for(let h=r.columnStart;h<=r.columnEnd;h+=1){if(d>=o.rowStart&&d<=o.rowEnd&&h>=o.columnStart&&h<=o.columnEnd)continue;let m=e[d],_=i[h],y=m?.cells[h];if(!m||!_||!y?.editable)continue;let A=o.rowStart+Uu(d-o.rowStart,s),M=o.columnStart+Uu(h-o.columnStart,a),k=e[A]?.cells[M];if(!k)continue;let F=k.rawValue??k.text;l.push({rowId:m.id,columnId:_.id,value:y.editor==="number"?n(y,String(F??"")):F})}return l}function Ju(t,e,i,o,r){let n=e==="down"?Math.min(o,t.rowEnd+i):e==="up"?Math.max(0,t.rowStart-i):t.rowEnd,s=e==="right"?Math.min(r,t.columnEnd+i):e==="left"?Math.max(0,t.columnStart-i):t.columnEnd;return{rowIndex:n,columnIndex:s}}function eh(t){let{clientX:e,clientY:i,sourceBounds:o,locationFromPoint:r,locationWithinBounds:n,preferredAxisForPoint:s,nearestLocationForPoint:a,cellIndicesFor:l}=t,d=r(e,i);if(d&&(!o||!n(d,o)))return d;let h=o?s(e,i,o):null;if(h){let p=a(e,i,m=>{if(o&&n(m,o))return!1;let _=l(m);return!_||!o?!0:h==="horizontal"?_.rowIndex>=o.rowStart&&_.rowIndex<=o.rowEnd:_.columnIndex>=o.columnStart&&_.columnIndex<=o.columnEnd});if(p)return p}return a(e,i,p=>o?!n(p,o):!0)}function Sr(t){return t?.closest("tr[data-row-index]")?.querySelector("td[data-row-id]")?.getAttribute("data-row-id")??void 0}function th(t,e){let i=t?.activeElement;if(!(i instanceof HTMLElement))return null;let o=i.matches("violet-radio.selection-radio")?"violet-radio.selection-radio":i.matches("violet-checkbox.selection-checkbox")?"violet-checkbox.selection-checkbox":null,r=o?Sr(i):void 0;return o&&r?{element:i,focusGeneration:e,rowId:r,selector:o}:null}function xy(t,e){if(!t)return;let i=e?.scrollTop??0,o=e?.scrollLeft??0;(t.shadowRoot?.querySelector("input:not(:disabled)")??t).focus({preventScroll:!0}),e&&(e.scrollTop!==i&&(e.scrollTop=i),e.scrollLeft!==o&&(e.scrollLeft=o))}function wa(t,e,i){if(!t||!e)return;let o=t.getBoundingClientRect(),r=e.getBoundingClientRect();o.left<r.left?e.scrollLeft+=o.left-r.left:o.right>r.right&&(e.scrollLeft+=o.right-r.right),i||(o.top<r.top?e.scrollTop+=o.top-r.top:o.bottom>r.bottom&&(e.scrollTop+=o.bottom-r.bottom))}function zr(t,e){let i=e.activeElement;return!i||i===t||i===e.body}function En(t){return t instanceof HTMLTableCellElement&&(t.classList.contains("selection-cell")||!!(t.dataset.rowId&&t.dataset.columnId))}function ih(t,e){let i=Array.from(t?.querySelectorAll('tbody td[tabindex="0"]')??[]);if(i.length!==0){for(let o of i)o.setAttribute("tabindex","-1");setTimeout(()=>{let o=e();o&&o.setAttribute("tabindex","0")},0)}}function oh(t,e,i){return{hadGridCellFocus:e||!!t?.hadGridCellFocus,focusGeneration:t?Math.min(i,t.focusGeneration):i}}function rh(t){let{grid:e,ownerDocument:i,shadowRoot:o,pending:r,focusGeneration:n,gridCellFocusGeneration:s,activeCell:a,parkFocusOnScrollContainer:l}=t;if(!(r.hadGridCellFocus&&n===r.focusGeneration||s>r.focusGeneration&&n===s))return;let h=o?.activeElement;h?.isConnected&&(!En(h)||a&&h===a)||zr(e,i)&&(a?a.focus({preventScroll:!0}):l())}function nh(t){let{grid:e,ownerDocument:i,shadowRoot:o,scrollContainer:r,focused:n,focusGeneration:s,virtualize:a,focusMode:l,rowModeMountedRowId:d}=t,h=o?.activeElement;if(h&&h!==n.element)return;let p=i.activeElement;if(!h&&p&&p!==i.body&&p!==e||h===n.element&&Sr(h)===n.rowId||s!==n.focusGeneration||a&&l==="row"&&d!==n.rowId)return;let m=Array.from(o?.querySelectorAll(n.selector)??[]).find(_=>Sr(_)===n.rowId);xy(m,r)}function sh(t){let{grid:e,ownerDocument:i,shadowRoot:o,current:r,preventScroll:n}=t,s=o?.activeElement;s?.isConnected&&(!En(s)||s===r)||r&&s!==r&&zr(e,i)&&r.focus({preventScroll:n})}function Tn(t){let e=t.dataset.rowId,i=t.dataset.columnId;return!e||!i?null:{rowId:e,columnId:i}}function ah(t){let{cells:e,clientX:i,clientY:o,predicate:r}=t;if(!e.length)return null;let n=null,s=Number.POSITIVE_INFINITY;for(let a of e){let l=Tn(a);if(!l||r&&!r(l))continue;let d=a.getBoundingClientRect(),h=Math.min(Math.max(i,d.left),d.right),p=Math.min(Math.max(o,d.top),d.bottom),m=Math.hypot(i-h,o-p);m<s&&(s=m,n=a)}return n?Tn(n):null}function lh(t,e,i){if(!i)return null;let o=t<i.left?i.left-t:t>i.right?t-i.right:0,r=e<i.top?i.top-e:e>i.bottom?e-i.bottom:0;return o===0&&r===0?null:o>=r?"horizontal":"vertical"}function ch(t,e){if(!t||!e)return null;let i=t.getBoundingClientRect(),o=e.getBoundingClientRect();return new DOMRect(Math.min(i.left,o.left),Math.min(i.top,o.top),Math.max(i.right,o.right)-Math.min(i.left,o.left),Math.max(i.bottom,o.bottom)-Math.min(i.top,o.top))}function hh(t,e,i){let o=i.find(r=>r.id===t);return e?.[t]??o?.width}function _a(t){let e=getComputedStyle(t);return parseFloat(e.paddingInlineStart||"0")+parseFloat(e.paddingInlineEnd||"0")}function dh(t,e=null){if(!t)return`500 14px ${(e?getComputedStyle(e).fontFamily:"")||"sans-serif"}`;let i=getComputedStyle(t);return i.font||`${i.fontStyle} ${i.fontVariant} ${i.fontWeight} ${i.fontSize} / ${i.lineHeight} ${i.fontFamily}`}function uh(t,e,i){let r=(i??document.createElement("canvas")).getContext("2d");return r?(r.font=e,r.measureText(t).width):t.length*8}function Ca(t){if(!t)return null;if(t.endsWith("px"))return Number.parseFloat(t);let e=document.createElement("div");e.style.position="absolute",e.style.visibility="hidden",e.style.inlineSize=t,document.body.append(e);let i=e.getBoundingClientRect().width;return e.remove(),i||null}function Er(t){let e=t?_a(t):0;return Math.max(72,Math.ceil(32+e))}function ph(t){let{headerCell:e,resolvedWidth:i}=t,o=e?.getBoundingClientRect().width;return o&&o>0?o:Ca(i)??Er(e)}function fh(t){let{columnId:e,column:i,headerCell:o,sampleCell:r,getCellText:n,sampleRows:s,measurementCanvas:a,fontSource:l=null}=t;if(!i)return Er(o);let d=dh(o,l),h=dh(r,l),p=o?_a(o):0,m=r?_a(r):p,_=i.sortable?24:0,y=14,A=0;for(let F of s){let z=uh(n({rowId:F.id,columnId:e}),h,a);z>A&&(A=z)}let M=uh(i.label,d,a),k=Math.ceil(Math.max(M+p+_+y,A+m));return Math.max(Er(o),k)}function mh(t,e,i){if(i.key==="Escape")return i.preventDefault(),i.stopPropagation(),t.returnFocusFromColumnResizer(e),!1;if(i.key==="Tab")return t.returnFocusFromColumnResizer(e),!0;if(i.altKey||i.ctrlKey||i.metaKey)return!0;if(i.key==="Enter")return t.handleColumnResizeDoubleClick(e,i),!1;let o=t.resolvedColumnWidth(e)?.trim(),r=o&&/^\d+(\.\d+)?(px|rem)$/.test(o)?Ca(o):null,n=bu({key:i.key,shiftKey:i.shiftKey,currentWidth:r??t.renderedColumnWidth(e),minimumWidth:t.minimumColumnWidth(e),rtl:Me(t.element)});return n===null?!0:(i.preventDefault(),i.stopPropagation(),t.applyLiveColumnWidth(e,`${n}px`),t.commitColumnWidth(e,`${n}px`),!1)}function vh(t,e){let i=t.selectionHeaderFocusTarget();if(!i||e.target!==i)return!0;if(e.key==="Tab"&&!e.ctrlKey&&!e.metaKey)return t.focusMode!=="cell"?(e.shiftKey||t.syncVirtualizerScrollIfStale?.(),!0):e.shiftKey?(e.preventDefault(),t.focusActiveCell({preventScroll:!0}),!1):(t.temporarilySuspendRovingCellTabStop(),!0);if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return!0;switch(ye(e.key,t.element)){case"ArrowRight":{e.preventDefault();let o=t.presentedColumns[0]?.id;return o&&(t.focusColumnHeader?t.focusColumnHeader(o):t.columnHeaderFocusTargetFor(o)?.focus()),!1}case"ArrowLeft":case"Home":return e.preventDefault(),!1;case"End":{e.preventDefault();let o=t.presentedColumns.at(-1)?.id;return o&&(t.focusColumnHeader?t.focusColumnHeader(o):t.columnHeaderFocusTargetFor(o)?.focus()),!1}case"ArrowDown":{let o=t.presentedRows[0]?.id;return t.focusMode!=="cell"||!o?!0:(e.preventDefault(),t.setFocusedSelectionRow(o),t.focusActiveCell({preventScroll:!0}),!1)}default:return!0}}function gh(t,e,i){let o=t.columnHeaderFocusTargetFor(e);if(!o||i.target!==o)return!0;if(kn(i))return i.preventDefault(),!t.focusColumnResizer(e,o);if(i.key==="Tab"&&!i.ctrlKey&&!i.metaKey)return t.focusMode!=="cell"?(i.shiftKey||t.syncVirtualizerScrollIfStale?.(),!0):i.shiftKey?(i.preventDefault(),t.focusActiveCell({preventScroll:!0}),!1):(t.temporarilySuspendRovingCellTabStop(),!0);if(i.altKey||i.ctrlKey||i.metaKey||i.shiftKey)return!0;let r=t.presentedColumns,n=r.findIndex(a=>a.id===e),s;switch(ye(i.key,t.element)){case"ArrowLeft":if(n===0){let a=t.selectionHeaderFocusTarget();if(a)return i.preventDefault(),a.focus(),!1}s=r[Math.max(0,n-1)]?.id;break;case"ArrowRight":s=r[Math.min(r.length-1,n+1)]?.id;break;case"Home":{let a=t.selectionHeaderFocusTarget();if(a)return i.preventDefault(),a.focus(),!1;s=r[0]?.id;break}case"End":s=r.at(-1)?.id;break;case"ArrowDown":return t.focusFirstRowFromHeader(e,i);default:return!0}return i.preventDefault(),s&&(t.focusColumnHeader?t.focusColumnHeader(s):t.columnHeaderFocusTargetFor(s)?.focus()),!1}function bh(t,e){return!t||!e?!1:e.rowIndex>=t.rowStart&&e.rowIndex<=t.rowEnd&&e.columnIndex>=t.columnStart&&e.columnIndex<=t.columnEnd}function yh(t,e){if(!t||!e)return"";let i=[];return e.rowIndex===t.rowStart&&i.push("top"),e.rowIndex===t.rowEnd&&i.push("bottom"),e.columnIndex===t.columnStart&&i.push("left"),e.columnIndex===t.columnEnd&&i.push("right"),i.join(" ")}function xh(t,e,i){return!t||!i||!(i.rowIndex>=t.rowStart&&i.rowIndex<=t.rowEnd&&i.columnIndex>=t.columnStart&&i.columnIndex<=t.columnEnd)?!1:e?!(i.rowIndex>=e.rowStart&&i.rowIndex<=e.rowEnd&&i.columnIndex>=e.columnStart&&i.columnIndex<=e.columnEnd):!0}function wh(t,e){let i=[t];return e.selected&&(i.push("selected-cell"),e.rangeEdge&&i.push("selected-range-edge")),e.fillPreview&&i.push("fill-preview-cell"),e.active&&i.push("active-cell"),e.editing&&i.push("editing-cell"),i.join(" ")}function _h(t){let e=!1;if(t.rangeBounds&&t.rangeBounds.rowStart<=t.rangeBounds.rowEnd&&t.hasRows){for(let i=t.rangeBounds.columnStart;i<=t.rangeBounds.columnEnd;i+=1)if(t.presentedColumns[i]?.source.editable){e=!0;break}}return{selectionBounds:t.selectionBounds,fillPreviewBounds:t.fillPreviewBounds,fillSourceBounds:t.fillSourceBounds,hasCellSelection:t.isCellMode&&t.hasCellSelection,activeCell:t.isCellMode?t.activeCell:null,editingCell:t.isCellMode?t.editingCell:null,rovingDataTarget:t.rovingDataTarget,fillHandleLocation:e?t.fillCandidate:null,activeCellDescribedBy:t.isCellMode?t.activeCellDescribedBy:null}}function In(t,e,i){return!!(i.hasCellSelection||i.activeCell?.rowId===t||i.editingCell?.rowId===t||i.rovingDataTarget?.rowId===t||i.fillHandleLocation?.rowId===t||i.selectionBounds!==null&&e>=i.selectionBounds.rowStart&&e<=i.selectionBounds.rowEnd||i.fillPreviewBounds!==null&&e>=i.fillPreviewBounds.rowStart&&e<=i.fillPreviewBounds.rowEnd)}function ka(t,e,i,o,r,n){let{activeCell:s,editingCell:a,rovingDataTarget:l,fillHandleLocation:d,selectionBounds:h,fillPreviewBounds:p,fillSourceBounds:m,hasCellSelection:_,activeCellDescribedBy:y}=r,A=s?.rowId===t?s.columnId:null,M=a?.rowId===t?a.columnId:null,k=l?.rowId===t?l.columnId:null,F=d?.rowId===t?d.columnId:null,z=h!==null&&o>=h.rowStart&&o<=h.rowEnd,R=p!==null&&o>=p.rowStart&&o<=p.rowEnd;return e.map((P,L)=>{let j=i+L,W=P.columnId,te=A===W,re=M===W,he=k===W,$e=F===W,pe=z||R?{rowIndex:o,columnIndex:j}:null,dt=z&&pe?bh(h,pe):!1,ut=z&&pe?yh(h,pe):"",Pe=R&&pe?xh(p,m,pe):!1,$i=dt?"true":_?"false":null;if(!te&&!re&&!he&&!$e&&!dt&&!Pe&&$i===P.ariaSelected)return P;let to=n.previousCellsByColId?.get(W);if(to)return to;let Go=re&&!n.editingError?n.editingHintFor(P):"",Uo=re||P.editor==="checkbox"||!!P.cellTemplate;return{...P,active:te,selected:dt,fillPreview:Pe,rangeEdge:ut,editing:re,showFillHandle:$e,hasRichBody:Uo,isPlainTextCell:!Uo,tabIndex:he?"0":"-1",ariaSelected:$i,ariaDescribedBy:te?y:null,editValue:re?n.editingValue:"",editingError:re?n.editingError:"",editingHint:Go,editingHintId:Go?n.editingHintIdFor(P.rowId,W):"",resolvedCellPartText:wh(P.cellPartText,{selected:dt,rangeEdge:ut,fillPreview:Pe,active:te,editing:re})}})}function Ch(t,e,i,o,r){return{id:t.id,label:t.label,data:t.data,cells:ka(t.id,e,0,i,o,r)}}function Tr(t,e){let i=t.length,o=e.length,r=0,n=Math.min(i,o);for(;r<n&&t[r]===e[r];)r+=1;if(r===i&&r===o)return!1;let s=i-1,a=o-1;for(;s>=r&&a>=r&&t[s]===e[a];)s-=1,a-=1;if(r===0&&s===i-1&&i>0&&o>0){let h=t.indexOf(e[0]);if(h>0){let m=0;for(;h+m<i&&m<o&&t[h+m]===e[m];)m+=1;if(m>=2){t.splice(0,h);let _=t.length-m,y=e.slice(m);return(_>0||y.length>0)&&t.splice(m,_,...y),!0}}let p=e.indexOf(t[0]);if(p>0){let m=0;for(;m<i&&p+m<o&&t[m]===e[p+m];)m+=1;if(m>=2){let _=i-m;_>0&&t.splice(m,_),t.splice(0,0,...e.slice(0,p));let y=p+m;return y<o&&t.push(...e.slice(y)),!0}}}let l=s-r+1,d=e.slice(r,a+1);return t.splice(r,l,...d),!0}function Ir(t,e){let i=t[0]?.id,o=e[0]?.id;return!i||!o?null:{rowId:i,columnId:o}}function kh(t,e){return t.rowId===e.rowId&&t.columnId===e.columnId?null:{anchor:t,focus:e}}function Sh(t){let e=Ir(t.rows,t.columns),i=t.activeCell??e;if(!i||!t.rows.length||!t.columns.length)return null;let o=t.rows.findIndex(d=>d.id===i.rowId),r=t.columns.findIndex(d=>d.id===i.columnId);if(o<0||r<0)return e;let n=t.rows.length-1,s=t.columns.length-1,a=o,l=r;switch(t.key){case"ArrowUp":a=Math.max(0,o-1);break;case"ArrowDown":a=Math.min(n,o+1);break;case"ArrowLeft":l=Math.max(0,r-1);break;case"ArrowRight":l=Math.min(s,r+1);break;case"Home":t.metaKey&&(a=0),l=0;break;case"End":t.metaKey&&(a=n),l=s;break;default:return null}return{rowId:t.rows[a]?.id??i.rowId,columnId:t.columns[l]?.id??i.columnId}}function zh(t,e){return{anchor:e,pointerId:t,moved:!1}}function $n(t,e){return t.pointerId!==null&&t.anchor!==null&&t.pointerId===e}function Eh(t){return{...t,moved:!0}}function Sa(){return{anchor:null,pointerId:null,moved:!1}}function Th(t,e){return e&&t.moved}function Ih(t,e){return e?{pointerId:t,sourceRange:e}:null}function An(t,e){return t.pointerId!==null&&t.pointerId===e}function za(){return{pointerId:null,sourceRange:null}}function Rn(t,e){try{t?.setPointerCapture(e)}catch{}}function Dn(t,e){if(!(!t||e===null||!t.hasPointerCapture?.(e)))try{t.releasePointerCapture(e)}catch{}}function To(t,e){if(typeof e!="string")return;let i=e.trim();if(!(!i||/[;{}\\]|\/\*|url\s*\(|expression\s*\(/i.test(i))&&!(typeof CSS<"u"&&typeof CSS.supports=="function"&&!CSS.supports(t,i)))return i}function $h(t){let{focusMode:e,rows:i,columns:o,activeCell:r}=t;if(e!=="cell"||!i.length||!o.length||!r)return null;let n=i.some(a=>a.id===r.rowId),s=o.some(a=>a.id===r.columnId);return!n||!s?Ir(i,o):r}function Ah(t){let{focusMode:e,activeCell:i,cellSelection:o,isValidLocation:r}=t;return e!=="cell"?null:!i||!o?o:!r(o.anchor)||!r(o.focus)?null:o}function Rh(t){let{focusMode:e,fillPreview:i,isValidLocation:o}=t;return e!=="cell"||!i||!o(i.anchor)||!o(i.focus)?null:i}function Dh(t){let{focusMode:e,editingCell:i,editingValue:o,isEditableLocation:r}=t;return e!=="cell"?{editingCell:null,editingValue:""}:i?r(i)?{editingCell:i,editingValue:o}:{editingCell:null,editingValue:""}:{editingCell:i,editingValue:o}}function Fh(t,e){let i=To("width",e.resolvedWidth)??"var(--violet-data-grid-default-column-width, 12rem)";return{id:t.id,sanitizedId:e.sanitizedId,label:t.label,sortable:t.sortable??!1,width:i,widthStyle:`width:${i};inline-size:${i};min-inline-size:${i};max-inline-size:${i};`,align:t.align??"start",headerId:e.headerId,ariaColIndex:e.ariaColIndex,headerPart:t.headerPart,headerPartText:e.mergePartNames("header-cell",t.headerPart),cellPart:t.cellPart,cellPartText:e.mergePartNames("cell",t.cellPart),source:t}}function wy(t,e,i,o,r){let n=r.cellValueFor(t,i),s=i.source.editor??"text",a=r.cellIdPrefixForRow!==void 0&&i.sanitizedId!==void 0?`${r.cellIdPrefixForRow}-${i.sanitizedId}`:r.cellIdFor(t.id,i.id);return{rowId:t.id,rowLabel:e,columnId:i.id,columnLabel:i.label,rowData:t.data,align:i.align,rawValue:n,text:r.serializeCellValue(i.source,t.data,n),widthStyle:i.widthStyle,cellId:a,headerId:i.headerId??"",ariaColIndex:i.ariaColIndex??String(o+1),cellRole:r.cellRole??null,ariaKeyShortcuts:r.ariaKeyShortcuts??null,tabIndex:r.defaultTabIndex??null,ariaSelected:null,ariaDescribedBy:null,showFillHandle:!1,hasRichBody:s==="checkbox"||!!i.source.cellTemplate,isPlainTextCell:s!=="checkbox"&&!i.source.cellTemplate,active:!1,selected:!1,rangeEdge:"",editable:i.source.editable??!1,editor:s,editing:!1,editValue:"",editingError:"",editingErrorId:r.cellIdPrefixForRow!==void 0&&i.sanitizedId!==void 0?`${a}-edit-error`:r.editingErrorIdFor(t.id,i.id),fillPreview:!1,cellPart:i.cellPart,cellPartText:i.cellPartText,resolvedCellPartText:i.cellPartText,cellTemplate:i.source.cellTemplate,editorTemplate:i.source.editorTemplate,editorOptions:r.editorOptionsForColumn(i.source,t.data),parse:i.source.parse}}var _y={configurable:!1,enumerable:!0,get(){return this.getDecoratedCells()}},wi=class{#e;#t;#o=null;#i=0;#r=null;#n=null;constructor(e,i){this.id=e.id,this.label=e.label?.trim()||e.id,this.data=e.data,this.#e=e,this.#t=i,Object.defineProperty(this,"cells",_y)}baseCellAt(e){let i=this.#t.columns;if(e<0||e>=i.length)return;let o=this.#o;o||(o=new Array(i.length),this.#o=o);let r=o[e];return r||(this.#r||(this.#r=this.#t.createCellOptions(this.#e)),r=wy(this.#e,this.label,i[e],e,this.#r),o[e]=r,this.#i+=1),r}baseCellsAll(){if(this.#n)return this.#n;let e=this.#t.columns.length;if(this.#o||(this.#o=new Array(e)),this.#i<e)for(let i=0;i<e;i+=1)this.baseCellAt(i);return this.#n=this.#o,this.#n}baseCellsRangeCopy(e,i){let o=Math.max(0,Math.min(i,this.#t.columns.length)-Math.max(0,e)),r=Math.max(0,e),n=[];for(let s=0;s<o;s+=1){let a=this.baseCellAt(r+s);a!==void 0&&n.push(a)}return n}getDecoratedCells(){return this.#t.decorateRowCells(this,this.baseCellsAll())}};function Ea(t){let e=new Map;for(let i=0;i<t.length;i+=1)e.set(t[i].id,i);return e}function Mh(t,e,i,o){let r=t.length,n=new Array(r);for(let s=0;s<r;s+=1){let a=t[s],l=i.get(a);if(l&&l.columnRevision===e)n[s]=l.row;else{let d=new wi(a,o);i.set(a,{columnRevision:e,row:d}),n[s]=d}}return n}var Fn=["a[href]","area[href]","button",'input:not([type="hidden"])',"select","textarea","summary","audio[controls]","video[controls]",'[contenteditable]:not([contenteditable="false"])',"[data-cell-widget]"].join(","),Cy=["a[href]","area[href]","button",'input:not([type="hidden"])',"select","textarea","label","summary","audio[controls]","video[controls]",'[contenteditable]:not([contenteditable="false"])'].join(",");function Vh(t){return t instanceof Element?t:t instanceof Node?t.parentElement:null}function Oh(t){return t instanceof HTMLElement&&t.classList.contains("cell-editor")}function ky(t){let e=Vh(t);return e!==null&&e.closest(Cy)!==null}function Ta(t){let e=Vh(t);return e?e.closest("[data-cell-widget]")!==null||ky(e):!1}function Ph(t){return t instanceof HTMLElement&&t.closest('[data-fill-handle="true"]')!==null}function Bh(t,e,i,o){let r=(i instanceof HTMLTableCellElement?i.dataset.selectionRowId:void 0)??t.focusedSelectionRowId??t.presentedRows[0]?.id;if(!r)return!0;let n=t.rowIndexForId(r);if(n===void 0)return!0;if(e.key===" "||e.key==="Spacebar")return e.preventDefault(),t.toggleRowSelectionFromKeyboard(r),!1;if(e.altKey||e.shiftKey)return!0;let s=t.presentedRows.length-1,a=t.presentedColumns[0]?.id,l=t.presentedColumns.at(-1)?.id;switch(ye(e.key,t.element)){case"ArrowUp":{if(e.ctrlKey||e.metaKey)return!0;if(e.preventDefault(),n===0){let p=t.selectionHeaderFocusTarget();return p?p.focus():a&&(t.focusColumnHeader?t.focusColumnHeader(a):t.columnHeaderFocusTargetFor(a)?.focus()),!1}let h=t.presentedRows[n-1]?.id;return h&&(t.setFocusedSelectionRow(h),o&&t.focusActiveCell({preventScroll:!0})),!1}case"ArrowDown":{if(e.ctrlKey||e.metaKey)return!0;e.preventDefault();let h=t.presentedRows[Math.min(s,n+1)]?.id;return h&&(t.setFocusedSelectionRow(h),o&&t.focusActiveCell({preventScroll:!0})),!1}case"ArrowRight":return e.ctrlKey||e.metaKey||!a?!0:(e.preventDefault(),t.setActiveCell({rowId:r,columnId:a}),o&&t.focusActiveCell({preventScroll:!0}),!1);case"ArrowLeft":return e.ctrlKey||e.metaKey?!0:(e.preventDefault(),!1);case"Home":{e.preventDefault();let h=e.ctrlKey||e.metaKey?t.presentedRows[0]?.id??r:r;return t.setFocusedSelectionRow(h),o&&t.focusActiveCell({preventScroll:!0}),!1}case"End":{if(!l)return!0;e.preventDefault();let h=e.ctrlKey||e.metaKey?t.presentedRows[s]?.id??r:r;return t.setActiveCell({rowId:h,columnId:l}),o&&t.focusActiveCell({preventScroll:!0}),!1}default:return!0}}function Nh(t,e){if(e.altKey||e.shiftKey)return!0;let i=e.target;if(!i)return!0;let o=i.matches("violet-radio.selection-radio, violet-checkbox.selection-checkbox")&&i.closest("tbody")!==null,r=i.matches("violet-checkbox.cell-checkbox");if(!o&&!r)return!0;let n=t.rowModeInteractiveColumns();if(n.length===0||t.presentedRows.length===0)return!0;let s=o?t.selectionControlRowId(i):i.closest("td[data-row-id][data-column-id]")?.dataset.rowId,a=o?null:i.closest("td[data-row-id][data-column-id]")?.dataset.columnId??null;if(!s)return!0;let l=t.rowIndexForId(s),d=n.indexOf(a);if(l===void 0||d<0)return!0;let h=t.presentedRows.length-1,p=n.length-1,m=l,_=d;switch(ye(e.key,t.element)){case"ArrowUp":if(e.ctrlKey||e.metaKey)return!0;m=Math.max(0,l-1);break;case"ArrowDown":if(e.ctrlKey||e.metaKey)return!0;m=Math.min(h,l+1);break;case"ArrowLeft":if(e.ctrlKey||e.metaKey)return!0;_=Math.max(0,d-1);break;case"ArrowRight":if(e.ctrlKey||e.metaKey)return!0;_=Math.min(p,d+1);break;case"Home":(e.ctrlKey||e.metaKey)&&(m=0),_=0;break;case"End":(e.ctrlKey||e.metaKey)&&(m=h),_=p;break;default:return!0}let y=t.presentedRows[m]?.id,A=n[_];return!y||A===void 0?!0:(e.preventDefault(),t.setRowModeFocusTarget(y,A,m),!1)}function Hh(t,e,i,o={}){let r=o.preventScroll??!0,n=CSS.escape(e);if(i===null){let d=t?.querySelector(`td.selection-cell[data-selection-row-id="${n}"]`)?.querySelector("violet-radio.selection-radio, violet-checkbox.selection-checkbox");return d?(d.focus({preventScroll:r}),!0):!1}let s=CSS.escape(i),a=t?.querySelector(`td[data-row-id="${n}"][data-column-id="${s}"] violet-checkbox.cell-checkbox`);return a?(a.focus({preventScroll:r}),!0):!1}function Ia(t){return Array.from(t.querySelectorAll(Fn)).filter(e=>!e.classList.contains("cell-editor")&&!e.classList.contains("cell-checkbox")&&!e.disabled&&e.getAttribute("aria-disabled")!=="true")}function jh(t){if(!t)return null;let e=t.closest("td[data-row-id][data-column-id]");if(!e)return null;let i=t.closest(Fn);return!i||!e.contains(i)||i.classList.contains("cell-editor")||i.classList.contains("cell-checkbox")?null:i}function qh(t,e,i){let o=e.closest("td[data-row-id][data-column-id]");if(i.key==="Escape")return i.preventDefault(),o?.dataset.rowId&&o.dataset.columnId&&t.setActiveCell({rowId:o.dataset.rowId,columnId:o.dataset.columnId}),t.focusActiveCell({preventScroll:!0}),!1;if(i.key==="Tab"&&!i.ctrlKey&&!i.metaKey){let r=o?Ia(o):[],n=r.indexOf(e);return i.shiftKey?n>0?(i.preventDefault(),r[n-1]?.focus({preventScroll:!0}),!1):(t.temporarilySuspendRovingCellTabStop(),!0):n>=0&&n<r.length-1?(i.preventDefault(),r[n+1]?.focus({preventScroll:!0}),!1):(t.temporarilySuspendRovingCellTabStop(),!0)}return!0}function Wh(t,e,i,o=!0){if(!o&&e==="cell")return;let r=t?.querySelector("tbody");if(!r)return;let n=r.querySelectorAll(Fn);for(let s of n)if(!(s.classList.contains("cell-editor")||s.classList.contains("cell-checkbox"))&&s.closest("td[data-row-id][data-column-id]")){if(e==="cell")i.has(s)||i.set(s,s.getAttribute("tabindex")),s.getAttribute("tabindex")!=="-1"&&s.setAttribute("tabindex","-1");else if(i.has(s)){let a=i.get(s);i.delete(s),a==null?s.removeAttribute("tabindex"):s.setAttribute("tabindex",a)}}}function Lh(t,e,i){return!(t.item.end<=e||i>0&&t.item.start>=e+i)}function Kh(t,e,i,o,r=0){if(!i)return e&&t.some(a=>a.row.id===e)?e:t[0]?.row.id??null;if(e){let a=t.find(l=>l.row.id===e);if(a&&Lh(a,o,r))return e}let n=o+r;return(t.find(a=>a.item.start>=o&&(r<=0||a.item.start<n))??t.find(a=>Lh(a,o,r))??t[0])?.row.id??null}function Mn(t,e,i,o){if(!t||!e)return!1;let r=Math.abs(e.scrollTop-(i??0))>.5;return r&&e.dispatchEvent(new Event("scroll")),o?.(),r}function Gh(t){let e=t.presentedRows[0],i=t.columns[0];if(t.focusMode!=="row"||!e||i===void 0)return null;let o=t.rowModeFocusRowId&&t.rowIndexById.has(t.rowModeFocusRowId)?t.rowModeFocusRowId:e.id,r=t.virtualize&&t.rowModeMountedRowId&&t.rowIndexById.has(t.rowModeMountedRowId)?t.rowModeMountedRowId:o,n=t.columns.includes(t.rowModeFocusColumnId)?t.rowModeFocusColumnId:i;if(t.virtualize&&n!==null&&t.mountedColumnIds&&t.mountedColumnIds.size>0&&!t.mountedColumnIds.has(n)){let s=t.mountedColumnIds,a=t.columns.find(l=>l===null||s.has(l));a!==void 0&&(n=a)}return{rowId:r,columnId:n}}function Sy(t,e,i){let o=t.findIndex(n=>n.id===i.rowId),r=e.findIndex(n=>n.id===i.columnId);return o<0||r<0?null:{rowIndex:o,columnIndex:r}}function $r(t,e,i,o){let r=t[i],n=e[o];return!r||!n?null:{rowId:r.id,columnId:n.id}}function Uh(t,e,i){let o=$r(t,e,i.rowStart,i.columnStart),r=$r(t,e,i.rowEnd,i.columnEnd);return o&&r?{anchor:o,focus:r}:null}function Yh(t,e,i,o){if(!i)return o?[o]:[];let r=[];for(let n=i.rowStart;n<=i.rowEnd;n+=1){let s=t[n];if(s)for(let a=i.columnStart;a<=i.columnEnd;a+=1){let l=e[a];l&&r.push({rowId:s.id,columnId:l.id})}}return r}function Xh(t,e,i,o){let r=Sy(t,e,i);if(!r)return null;let s=r.rowIndex*e.length+r.columnIndex+o;if(s<0||s>=t.length*e.length)return null;let a=Math.floor(s/e.length),l=s%e.length;return $r(t,e,a,l)}function Qh(t){if(!t.virtualize)return{renderedRows:t.rows.map((o,r)=>({item:{key:o.id,index:r,start:r*t.estimatedRowHeight,end:(r+1)*t.estimatedRowHeight,size:t.estimatedRowHeight,lane:0},row:o})),virtualPaddingStart:0,virtualPaddingEnd:0};let e=t.virtualItems[0],i=t.virtualItems[t.virtualItems.length-1];return{renderedRows:t.virtualItems.map(o=>{let r=t.rows[o.index];return r?{item:o,row:r}:null}).filter(o=>o!==null),virtualPaddingStart:e?.start??0,virtualPaddingEnd:Math.max(0,t.totalSize-(i?.end??0))}}function Zh(t){return{count:t.rows.length,estimateSize:()=>t.estimatedRowHeight,overscan:t.overscanCount,enabled:t.virtualize&&t.rows.length>0,getItemKey:e=>t.rows[e]?.id??e}}function zy(t,e,i){let o=t.length;if(o===0)return;let r=e-t[0].item.index;if(r>=0&&r<o){let n=t[r];if(n.item.index===e&&n.row===i)return n}for(let n=0;n<o;n+=1){let s=t[n];if(s.item.index===e&&s.row===i)return s}}function Ey(t,e,i){return t instanceof wi?t.baseCellsRangeCopy(e,i):t.cells.slice(e,i)}function Jh(t){let{currentRenderedRows:e,nextBaseRows:i,colStart:o,colEnd:r,focusMode:n,snapshot:s,canReuseRowWrappers:a,interactionRevision:l,editingValue:d,editingError:h,editingHintFor:p,editingHintIdFor:m}=t,_=i.length,y=new Array(_),A=[],M=!1;for(let k=0;k<_;k+=1){let F=i[k],z=F.row,R=F.item.index,P=n==="cell"&&In(z.id,R,s),L=P?l:-1,j=a?zy(e,R,z):void 0;if(j&&j.colStart===o&&j.colEnd===r&&j.interactionRevision===L){j.item=F.item,y[k]=j;continue}let W=Ey(z,o,r),te=null;if(j&&P&&j.interactionRevision===l&&j.cells.length>0){te=new Map;for(let he=0;he<j.cells.length;he+=1){let $e=j.cells[he];te.set($e.columnId,$e)}}let re=P?ka(z.id,W,o,R,s,{editingValue:d,editingError:h,editingHintFor:p,editingHintIdFor:m,previousCellsByColId:te}):W;if(j){j.item=F.item,j.colStart=o,j.colEnd=r,j.interactionRevision=L,Tr(j.cells,re)&&(M=!0),y[k]=j;continue}A.push(R),y[k]={item:F.item,row:z,cells:re,colStart:o,colEnd:r,interactionRevision:L}}return{nextRenderedRows:y,newlyCreatedIndices:A,anyRowCellsPatched:M}}function Aa(t,e){let i=t.length;if(i===0)return!1;let o=t[0].item.index,r=t[i-1].item.index;if(e<o||e>r)return!1;if(r-o+1===i)return!0;for(let n=0;n<i;n+=1)if(t[n].item.index===e)return!0;return!1}function ep(t,e){let i=t?.activeElement;return e(i)?i:i instanceof Element?i.closest("td[data-row-id][data-column-id], td.selection-cell"):null}function tp(t,e,i){let o=i??"",r=CSS.escape(e);t?.querySelectorAll(`col[data-column-id="${r}"], th[data-column-id="${r}"]`).forEach(n=>{let s=n.style;s.width=o,s.inlineSize=o,s.minInlineSize=o,s.maxInlineSize=o})}function ip(t){let{presentedColumns:e,renderedColumns:i,headerFocusColumnId:o,virtualize:r}=t,n=e.some(s=>s.id===o)?o??void 0:e[0]?.id;return r&&i.length>0&&(!n||!i.some(s=>s.id===n))&&(n=i[0]?.id),n}function op(t){let{nextRows:e,colStart:i,colEnd:o,hasColumnVirtualization:r,editingRowIndex:n,editingColIndex:s,focusedCell:a,shadowActiveElement:l,columnIndexById:d}=t,h=z=>e instanceof Set?e.has(z):Aa(e,z),p=(a??l)?.closest?.("tr[data-row-index]"),m=p?Number.parseInt(p.dataset.rowIndex??"",10):Number.NaN,_=a?.dataset.columnId??l?.closest?.("th[data-column-id]")?.dataset.columnId,y=_?d.get(_):void 0,A=Number.isFinite(m)&&!h(m),M=r&&y!==void 0&&(y<i||y>=o),k=n!==void 0&&!h(n),F=r&&s!==void 0&&(s<i||s>=o);return{focusedEvicted:A||M,editingRowEvicted:k,editingColEvicted:F}}function rp(t,e,i,o){if(i){e(null),t?.querySelectorAll("tbody tr[data-index]")?.forEach(s=>{e(s)});return}if(!o||o.length===0)return;let r=t?.querySelector("tbody");if(r)for(let n=0;n<o.length;n+=1){let s=r.querySelector(`tr[data-index="${o[n]}"]`);s&&e(s)}}function np(t){let{host:e,virtualizer:i,presentedColumns:o,virtualize:r,selectionMode:n,rtl:s}=t,a=fu(e),l=r?hu(o,a.rootFontSizePx,a.defaultColumnWidthPx,a.customDefaultColumnWidthPx):null;return i.setOptions({...i.options,horizontal:!0,isRtl:s,count:l?o.length:0,estimateSize:d=>l?.widths[d]??192,overscan:3,enabled:r&&l!==null,scrollMargin:n==="none"?0:a.selectionColumnWidthPx,getItemKey:d=>o[d]?.id??d}),i._willUpdate(),i.measure(),{metrics:l,rootFontSizePx:a.rootFontSizePx,selectionColumnWidthPx:a.selectionColumnWidthPx}}function sp(t){if(!t.isConnected||t.hasEditingCell||t.focusGeneration!==t.capturedFocusGeneration)return;let e=t.ownerDocument.activeElement;if(e&&e!==t.grid&&e!==t.ownerDocument.body)return;let i=t.getActiveGridCellElement();i?i.focus({preventScroll:!0}):t.parkFocusOnScrollContainer()}function ap(t){if(t.focusGeneration!==t.pending.focusGeneration)return"cancelled";let e=t.ownerDocument.activeElement;if(!(!e||e===t.grid||e===t.ownerDocument.body||!!t.shadowRoot?.activeElement))return"cancelled";let o=t.pending.kind==="header"?t.getHeaderTarget(t.pending.columnId):t.getResizerTarget(t.pending.columnId);return o?(o.focus(),"focused"):"waiting"}var H=class extends b{#e;#t;#o;#i;#r;#n;#s;#a;#c;#l;#u;#d;#h;#p;#f;#m;#v;#g;#x;#w;#b;#y;#S;#k;#E;#$;#T;#F;#z;#B;#j;#M;#D;#A;#_;#q;#O;#P;#N;#le;#ce;#U;#ie;#K;#V;#Y;#oe;#re;#X;#J;#H;#R;#ne;#Q;#G;#ee;#W;#se;#ae;#C;#L;#I;#de;constructor(){super(),this.instanceId=++Ty,this.#i=null,this.#r=null,this.#n=null,this.#s=null,this.#a=null,this.#c=Sa(),this.#l=!1,this.#u=null,this.#d=e=>{e.pointerId===this.#u&&(this.#u=null)},this.#h=!1,this.#p=za(),this.#f=null,this.#m=null,this.#v=0,this.#g=ma(),this.#x=null,this.#w=null,this.#b=new Map,this.#y=new Map,this.#S=new Set,this.#k=0,this.#E=new WeakMap,this.#$=new WeakMap,this.#T=new WeakMap,this.#F=null,this.#z=null,this.#B=52,this.#j=16,this.#M=!1,this.#D=null,this.#A=0,this.#_=new Set,this.#q=!1,this.#O=!1,this.#P=0,this.#N=0,this.#le=-1,this.#ce=!0,this.#U=!1,this.#ie=!1,this.#K=null,this.#V=0,this.#Y=0,this.#oe=0,this.#re=0,this.#X=null,this.#J=0,this.#H=!1,this.#R=null,this.#ne=0,this.#Q=new WeakMap,this.#G=!1,this.#ee=null,this.#W=null,this.#se=null,this.#ae=0,this.#C=null,this.#L=null,this.#I=null,this.#de=null,this.#ue=null,this.#Z=null,this.#he=new Set,this.#pe=()=>{this.editingCell&&this.positionEditingOverlay()},this.#te=e=>{e.type==="focusin"&&this.#G&&this.shadowRoot?.activeElement===this.getScrollContainer()||(this.#V+=1,e.type==="focusin"&&this.isGridCellElement(this.shadowRoot?.activeElement)&&(this.#Y=this.#V))},this.#e=this.attachInternals(),this.selectionMode="none",this.stickyHeader=!1,this.busy=!1,this.virtualize=!1,this.density="natural",this.focusMode="row",this.sortMode="local",this.columns=[],this.columnWidths={},this.rows=[],this.showFilter=!1,this.sort=null,this.filterState={},this.selectedRowIds=[],this.presentedColumns=[],this.renderedColumns=[],this.horizontalPaddingStart=0,this.horizontalPaddingEnd=0,this.presentedRows=[],this.renderedRows=[],this.activeCell=null,this.cellSelection=null,this.editingCell=null,this.editingValue="",this.editingError="",this.editAnnouncement="",this.fillPreview=null,this.fillAnnouncement="",this.#U=!0,this.estimatedRowHeight=this.rowHeightForDensity(this.density),this.#U=!1,this.overscanCount=5,this.virtualPaddingStart=0,this.virtualPaddingEnd=0,this.virtualTotalSize=0,this.hasToolbarSlotContent=!1,this.headerFocusColumnId=null,this.headerFocusSelection=!1,this.hostAriaLabel=null,this.focusedSelectionRowId=null,this.rowModeFocusRowId=null,this.rowModeFocusColumnId=null,this.rowModeMountedRowId=null,this.rovingCellMounted=!1,this.#t=new xr({count:0,getScrollElement:()=>this.getScrollContainer(),estimateSize:()=>this.estimatedRowHeight,scrollToFn:ua,observeElementRect:ca,observeElementOffset:da,overscan:this.overscanCount,getItemKey:e=>this.presentedRows[e]?.id??e,enabled:!1,onChange:()=>{this.#O||this.syncRenderedRows()}}),this.#o=new xr({horizontal:!0,isRtl:!1,count:0,getScrollElement:()=>this.getScrollContainer(),estimateSize:e=>this.#n?.widths[e]??192,scrollToFn:ua,observeElementRect:ca,observeElementOffset:(e,i)=>da(e,(o,r)=>{let n=Me(this);if(e.options.isRtl!==n){e.options.isRtl=n;let s=e.scrollElement;if(s){i(s.scrollLeft*(n?-1:1),r);return}}i(o,r)}),overscan:3,getItemKey:e=>this.presentedColumns[e]?.id??e,enabled:!1,onChange:()=>{this.#O||this.syncRenderedRows()}})}#ue;#Z;#he;#pe;connectedCallback(){this.hostAriaLabel=this.getAttribute("aria-label"),this.refreshPresentation(),super.connectedCallback(),this.#ee??=new MutationObserver(()=>{this.hostAriaLabel=this.getAttribute("aria-label")}),this.#ee.observe(this,{attributes:!0,attributeFilter:["aria-label"]}),this.ownerDocument.addEventListener("focusin",this.#te,!0),this.shadowRoot?.addEventListener("focusin",this.#te,!0),this.ownerDocument.addEventListener("pointerdown",this.#te,!0),this.ownerDocument.addEventListener("pointerup",this.#d,!0),this.ownerDocument.addEventListener("pointercancel",this.#d,!0),window.addEventListener("resize",this.#pe),this.#i??=this.#t._didMount(),this.#r??=this.#o._didMount(),this.hasToolbarSlotContent=this.querySelector('[slot="toolbar"]')!==null,this.syncHostStates(),this.scheduleVirtualizerUpdate()}disconnectedCallback(){this.cancelActiveEdit(),this.disconnectOverlayResizeObserver(),this.#ee?.disconnect(),this.#ee=null,this.ownerDocument.removeEventListener("focusin",this.#te,!0),this.shadowRoot?.removeEventListener("focusin",this.#te,!0),this.ownerDocument.removeEventListener("pointerdown",this.#te,!0),this.ownerDocument.removeEventListener("pointerup",this.#d,!0),this.ownerDocument.removeEventListener("pointercancel",this.#d,!0),this.#u=null,window.removeEventListener("resize",this.#pe);for(let e of[this.#s,this.#K,this.#W,this.#a])e!==null&&cancelAnimationFrame(e);this.#s=null,this.#K=null,this.#W=null,this.#a=null,this.#oe+=1,this.#re+=1,this.#J+=1,this.#A+=1,this.#D=null,this.#H=!1,this.#X=null,this.#_.clear(),this.#q=!1,this.#t.measureElement(null),this.#i?.(),this.#i=null,this.#r?.(),this.#r=null,super.disconnectedCallback()}selectionModeChanged(){this.selectionMode==="none"?(this.focusedSelectionRowId=null,this.headerFocusSelection=!1,this.selectedRowIds=[]):(this.selectionMode!=="multiple"&&(this.headerFocusSelection=!1),this.selectionMode==="single"&&this.selectedRowIds.length>1&&(this.selectedRowIds=this.selectedRowIds.slice(0,1))),this.#k+=1,this.schedulePresentationRefresh()}stickyHeaderChanged(){this.syncHostStates()}busyChanged(){this.syncHostStates()}virtualizeChanged(){this.syncHostStates(),this.syncRenderedRows(),this.scheduleVirtualizerUpdate()}focusModeChanged(){if(this.#R=null,this.focusMode!=="cell"){this.cancelActiveEdit(),this.focusedSelectionRowId=null,this.activeCell=null,this.cellSelection=null,this.fillPreview=null,this.#k+=1,this.schedulePresentationRefresh(),V.enqueue(()=>this.syncCustomCellWidgetTabIndexes());return}this.headerFocusSelection=!1,!this.activeCell&&this.presentedRows.length>0&&this.presentedColumns.length>0&&(this.activeCell=this.firstCellLocation()),this.#k+=1,this.schedulePresentationRefresh(),V.enqueue(()=>this.syncCustomCellWidgetTabIndexes())}sortModeChanged(){this.schedulePresentationRefresh()}columnsChanged(){this.captureActiveEditorSelection(),this.cancelEditIfSourceTargetInvalidated(),this.#I=this.#C?.id??null,this.#k+=1,this.#E=new WeakMap,this.#$=new WeakMap,this.#z=null,this.schedulePresentationRefresh()}columnWidthsChanged(){this.#k+=1,this.schedulePresentationRefresh()}rowsChanged(){this.rows.length===0&&(this.editAnnouncement=""),this.captureActiveEditorSelection(),this.cancelEditIfSourceTargetInvalidated(),this.#I=this.#C?.id??null,this.#E=new WeakMap,this.#$=new WeakMap,this.#z=null,this.schedulePresentationRefresh()}showFilterChanged(){this.syncHostStates()}sortChanged(){this.commitActiveEdit(),this.clearRangeSelectionState(),this.schedulePresentationRefresh()}selectedRowIdsChanged(){this.#S=new Set(this.selectedRowIds??[]),this.#N+=1,this.syncRenderedRows()}activeCellChanged(){this.focusMode==="cell"&&(this.activeCell&&this.focusedSelectionRowId!==null&&(this.focusedSelectionRowId=null),this.updateInteractionState(),this.ensureActiveCellVisible(),this.$emit("active-cell-change",this.activeCell))}focusedSelectionRowIdChanged(){this.focusMode==="cell"&&(this.updateInteractionState(),this.focusedSelectionRowId&&this.ensureRovingRowVisible())}cellSelectionChanged(){this.focusMode==="cell"&&(this.updateInteractionState(),this.$emit("cell-selection-change",this.cellSelection))}editingCellChanged(){if(this.editingCell?this.sameEditingLocation(this.#C?.location,this.editingCell)||(this.#C={id:++this.#ae,location:{...this.editingCell}},this.editingError=""):(this.#C=null,this.editingError=""),this.updateInteractionState(),!this.editingCell||!this.#C){this.disconnectOverlayResizeObserver();return}this.scheduleEditorRestore(this.#C.id)}fillPreviewChanged(){this.focusMode==="cell"&&this.updateInteractionState()}estimatedRowHeightChanged(){this.#U||(this.#ce=!1),this.syncRenderedRows(),this.scheduleVirtualizerUpdate()}densityChanged(){this.#ce&&(this.#U=!0,this.estimatedRowHeight=this.rowHeightForDensity(this.density),this.#U=!1),this.syncRenderedRows(),this.scheduleVirtualizerUpdate(),this.editingCell&&this.scheduleOverlayPosition()}overscanCountChanged(){this.syncRenderedRows(),this.scheduleVirtualizerUpdate()}get hasRows(){return this.presentedRows.length>0}get columnSpan(){return(this.selectionMode==="none"?0:1)+(this.virtualize&&this.horizontalPaddingStart>0?1:0)+Ws(this.renderedColumns)+(this.virtualize&&this.horizontalPaddingEnd>0?1:0)}get logicalRowCount(){return this.presentedRows.length+1}get logicalColumnCount(){return this.presentedColumns.length+(this.selectionMode==="none"?0:1)}get selectionHeaderId(){return`${this.localName}-selection-header-${this.instanceId}`}columnHeaderIdFor(e){return`${this.localName}-header-${this.instanceId}-${this.sanitizeForId(e)}`}get filterQuery(){return this.filterState.query??""}get showsBuiltInFilter(){return this.showFilter}get shouldShowToolbar(){return this.focusMode==="cell"||this.showsBuiltInFilter||this.hasToolbarSlotContent}get activeCellLabelId(){return`${this.localName}-active-cell-${this.instanceId}`}get activeCellDescribeId(){return`${this.localName}-active-cell-describe-${this.instanceId}`}get activeCellDescribeText(){if(!this.activeCell||this.focusedSelectionRowId)return"";let e=this.#b.get(this.activeCell.rowId)??-1;return this.columnAccessoryText(this.activeCell.columnId,this.presentedRows[e]?.data,"describe")}columnAriaColIndexFor(e){return(this.#y.get(e)??0)+(this.selectionMode==="none"?1:2)}isSelectionCellActive(e){return this.focusMode==="cell"&&this.selectionMode!=="none"&&this.focusedSelectionRowId===e}get hasSelectAllHeaderControl(){return this.selectionMode==="multiple"&&this.presentedRows.length>0}get selectionHeaderCellTabIndex(){return this.focusMode==="cell"&&this.selectionMode==="single"?"-1":null}get selectAllTabIndex(){return this.focusMode==="cell"?"-1":this.headerFocusSelection&&this.hasSelectAllHeaderControl?"0":"-1"}focus(e){this.#V+=1,!(this.focusMode==="cell"&&(!this.focusedSelectionRowId&&!this.activeCell&&this.presentedRows.length>0&&this.presentedColumns.length>0&&(this.activeCell=this.firstCellLocation()),this.focusActiveCell({preventScroll:e?.preventScroll??!1})))&&super.focus(e)}get scrollContainerTabIndex(){return this.focusMode!=="cell"||this.presentedRows.length===0||!this.rovingCellTarget()||this.rovingCellMounted?"-1":"0"}selectionCellTabIndexFor(e){if(this.focusMode!=="cell"||this.selectionMode==="none")return null;let i=this.rovingCellTarget();return i?.kind==="selection"&&i.rowId===e?"0":"-1"}cellTabIndexFor(e,i){if(this.focusMode!=="cell")return null;let o=this.rovingCellTarget();return o?.kind==="data"&&o.rowId===e&&o.columnId===i?"0":"-1"}cellAriaSelectedFor(e){return this.focusMode!=="cell"?null:e.selected?"true":this.cellSelection?"false":null}cellAriaDescribedByFor(e){return this.focusMode!=="cell"||!e.active?null:this.activeCellDescribeText?this.activeCellDescribeId:null}rowSelectionControlTabIndexFor(e){if(this.focusMode!=="row")return-1;let i=this.resolveRowModeBodyTarget();return i&&i.rowId===e&&i.columnId===null?0:-1}cellCheckboxTabIndexFor(e,i){if(this.focusMode!=="row")return-1;let o=this.resolveRowModeBodyTarget();return o&&o.rowId===e&&o.columnId===i?0:-1}rovingCellTarget(){if(this.focusMode!=="cell"||this.presentedRows.length===0)return null;if(this.selectionMode!=="none"&&this.focusedSelectionRowId&&this.#b.has(this.focusedSelectionRowId))return{kind:"selection",rowId:this.focusedSelectionRowId};if(this.activeCell&&this.isValidCellLocation(this.activeCell))return{kind:"data",rowId:this.activeCell.rowId,columnId:this.activeCell.columnId};let e=this.firstCellLocation();return e?{kind:"data",rowId:e.rowId,columnId:e.columnId}:null}rowModeInteractiveColumns(){let e=[];this.selectionMode!=="none"&&e.push(null);for(let i of this.presentedColumns)i.source.editor==="checkbox"&&i.source.editable&&e.push(i.id);return e}resolveRowModeBodyTarget(){this.horizontalPaddingStart,this.horizontalPaddingEnd;let e=this.virtualize&&this.#n?new Set(this.renderedColumns.map(i=>i.id)):null;return Gh({focusMode:this.focusMode,presentedRows:this.presentedRows,columns:this.rowModeInteractiveColumns(),rowIndexById:this.#b,rowModeFocusRowId:this.rowModeFocusRowId,rowModeFocusColumnId:this.rowModeFocusColumnId,rowModeMountedRowId:this.rowModeMountedRowId,virtualize:this.virtualize,mountedColumnIds:e})}get activeCellDescription(){if(!this.activeCell)return"No active cell.";let e=this.#b.get(this.activeCell.rowId)??-1,i=this.#y.get(this.activeCell.columnId)??-1,o=this.presentedColumns[i]?.label??this.activeCell.columnId,r=this.cellTextAt(this.activeCell)||"empty",n=this.columnAccessoryText(this.activeCell.columnId,this.presentedRows[e]?.data,"describe");return`Active cell row ${e+1}, column ${o}, value ${r}${n?`, ${n}`:""}.`}get rowSummary(){let e=this.presentedRows.length,i=this.selectedRowIds.filter(o=>this.#b.has(o)).length;return this.selectionMode==="none"?`${e} row${e===1?"":"s"}`:`${i} selected / ${e} row${e===1?"":"s"}`}get selectionHeaderLabel(){return this.selectionMode==="multiple"?"Select rows":this.selectionLabel?.trim()||"Selected row"}get selectionControlName(){return`${this.localName}-selection-${this.instanceId}`}get allRowsSelected(){let e=this.selectedRowIds??[];return this.hasRows&&e.length>=this.presentedRows.length&&this.presentedRows.every(i=>this.#S.has(i.id))}get partiallySelected(){if((this.selectedRowIds??[]).length===0)return!1;let i=this.presentedRows.filter(o=>this.#S.has(o.id)).length;return i>0&&i<this.presentedRows.length}sortStateFor(e){return!this.sort||this.sort.columnId!==e?"none":this.sort.direction}sortDirectionFor(e){return!this.sort||this.sort.columnId!==e?"ascending":this.sort.direction}isSortedColumn(e){return this.sort?.columnId===e}sortIconNameFor(e){return this.sortDirectionFor(e)==="descending"?"system/sort-descending":"system/sort-ascending"}isRowSelected(e){return this.selectedRowIds,this.#S.has(e)}selectionLabelFor(e,i){let o=i?.trim()||e,r=this.selectionLabel?.trim();return r&&this.selectionMode==="single"?`${r} ${o}`:`Select row ${o}`}handleToolbarSlotChange(e){let i=e.target;this.hasToolbarSlotContent=!!i?.assignedNodes({flatten:!0}).length}handleFilterInput(e){let i=e.currentTarget;if(this.editingCell&&!this.commitActiveEdit()){i&&(i.value=this.filterState.query??""),this.refocusActiveEditor();return}let o={...this.filterState,query:i?.value??""};this.clearRangeSelectionState(),this.filterState=o,this.$emit("filter-change",o)}handleSelectionControlPointerDown(e){e.stopPropagation()}handleSelectionControlClick(e){e.stopPropagation()}applyCheckboxToggleVisual(e,i){e&&(e.checked=i,"indeterminate"in e&&(e.indeterminate=!1))}handleToggleAllCheckboxClick(e){e.stopPropagation();let i=!this.allRowsSelected;this.applyCheckboxToggleVisual(e.currentTarget,i),this.updateSelection(i?this.presentedRows.map(o=>o.id):[])}handleRowCheckboxClick(e,i){i.stopPropagation();let o=i.currentTarget,r=!(o?.checked??!1);this.applyCheckboxToggleVisual(o,r);let n=new Set(this.selectedRowIds);r?n.add(e):n.delete(e),this.updateSelection([...n])}handleCellCheckboxClick(e,i,o){o.stopPropagation();let r={rowId:e,columnId:i};if(this.editingCell&&!this.sameEditingLocation(this.editingCell,r)&&!this.commitActiveEdit()){this.refocusActiveEditor();return}let n=this.presentedCellAt(r);if(!n?.editable||n.editor!=="checkbox")return;let s=!this.booleanCellValue(n.rawValue);this.applyCheckboxToggleVisual(o.currentTarget,s),this.commitCheckboxCellToggle(r,s)}handleGridFocus(e){this.focusMode!=="cell"||this.#G||e&&e.target!==this.getScrollContainer()||(!this.focusedSelectionRowId&&!this.activeCell&&this.presentedRows.length>0&&this.presentedColumns.length>0&&(this.activeCell=this.firstCellLocation()),this.focusActiveCell({preventScroll:!0}))}handleGridFocusIn(e){let i=this;Cu({focusMode:this.focusMode,editingCell:this.editingCell,activeCell:this.activeCell,get focusedSelectionRowId(){return i.focusedSelectionRowId},set focusedSelectionRowId(o){i.focusedSelectionRowId=o},get rowModeFocusRowId(){return i.rowModeFocusRowId},set rowModeFocusRowId(o){i.rowModeFocusRowId=o},get rowModeFocusColumnId(){return i.rowModeFocusColumnId},set rowModeFocusColumnId(o){i.rowModeFocusColumnId=o},setActiveCellDirect:o=>{this.activeCell=o},setFocusedSelectionRow:o=>this.setFocusedSelectionRow(o),sameEditingLocation:(o,r)=>this.sameEditingLocation(o,r),selectionControlRowId:o=>this.selectionControlRowId(o)},e)}handleGridKeydown(e){return ku({element:this,focusMode:this.focusMode,selectionMode:this.selectionMode,activeCell:this.activeCell,focusedSelectionRowId:this.focusedSelectionRowId,presentedRows:this.presentedRows,shadowActiveElement:this.shadowRoot?.activeElement??null,handleRowModeBodyKeydown:i=>this.handleRowModeBodyKeydown(i),isEditorElement:i=>this.isEditorElement(i),commitActiveEdit:()=>this.commitActiveEdit(),focusActiveCell:i=>this.focusActiveCell(i),refocusActiveEditor:()=>this.refocusActiveEditor(),commitEditingCellAndMove:i=>this.commitEditingCellAndMove(i),cancelActiveEdit:()=>this.cancelActiveEdit(),customCellWidgetFromTarget:i=>this.customCellWidgetFromTarget(i),handleCustomCellWidgetKeydown:(i,o)=>this.handleCustomCellWidgetKeydown(i,o),getScrollContainer:()=>this.getScrollContainer(),handleSelectionCellKeydown:(i,o,r)=>this.handleSelectionCellKeydown(i,o,r),focusColumnResizer:(i,o)=>this.focusColumnResizer(i,o),getActiveGridCellElement:()=>this.getActiveGridCellElement(),scheduleNativeCopyFallback:()=>{this.#h=!0,setTimeout(()=>{this.#h&&(this.#h=!1,this.handleCopyRequest())},0)},presentedCellAt:i=>this.presentedCellAt(i),booleanCellValue:i=>this.booleanCellValue(i),commitCheckboxCellToggle:(i,o)=>this.commitCheckboxCellToggle(i,o),getActiveCellElement:()=>this.getActiveCellElement(),customCellWidgetsInCell:i=>this.customCellWidgetsInCell(i),startEditingCell:i=>this.startEditingCell(i),columnHeaderFocusTargetFor:i=>this.columnHeaderFocusTargetFor(i),focusColumnHeader:i=>this.focusColumnHeader(i),columnIndexForId:i=>this.#y.get(i)??-1,setFocusedSelectionRow:i=>this.setFocusedSelectionRow(i),nextCellLocationForKey:(i,o)=>this.nextCellLocationForKey(i,o),setActiveCell:(i,o)=>this.setActiveCell(i,o)},e)}handleGridClick(e){let i=this;return Su({focusMode:this.focusMode,get editingCell(){return i.editingCell},get activeCell(){return i.activeCell},get suppressNextGridClick(){return i.#l},set suppressNextGridClick(o){i.#l=o},get lastCellClickLocation(){return i.#m},set lastCellClickLocation(o){i.#m=o},get lastCellClickTimestamp(){return i.#v},set lastCellClickTimestamp(o){i.#v=o},isEditorEvent:o=>this.isEditorEvent(o),isEditorElement:o=>this.isEditorElement(o),isInteractiveCellWidgetEvent:o=>this.isInteractiveCellWidgetEvent(o),isInteractiveCellWidgetTarget:o=>this.isInteractiveCellWidgetTarget(o),commitActiveEdit:()=>this.commitActiveEdit(),refocusActiveEditor:()=>this.refocusActiveEditor(),setFocusedSelectionRow:o=>this.setFocusedSelectionRow(o),focusActiveCell:o=>this.focusActiveCell(o),locationFromMouseEvent:o=>this.locationFromMouseEvent(o),locationFromEvent:o=>this.locationFromEvent(o),locationFromTarget:o=>this.locationFromTarget(o),presentedCellAt:o=>this.presentedCellAt(o),startEditingCell:o=>this.startEditingCell(o),sameEditingLocation:(o,r)=>this.sameEditingLocation(o,r),opensOnSingleActiveClick:o=>this.opensOnSingleActiveClick(o),handleCellPointerActivate:(o,r,n)=>this.handleCellPointerActivate(o,r,n)},e)}handleGridDoubleClick(e){return zu({focusMode:this.focusMode,activeCell:this.activeCell,isEditorEvent:i=>this.isEditorEvent(i),isEditorElement:i=>this.isEditorElement(i),isInteractiveCellWidgetEvent:i=>this.isInteractiveCellWidgetEvent(i),isInteractiveCellWidgetTarget:i=>this.isInteractiveCellWidgetTarget(i),isFillHandleEvent:i=>this.isFillHandleEvent(i),isFillHandleTarget:i=>this.isFillHandleTarget(i),locationFromMouseEvent:i=>this.locationFromMouseEvent(i),locationFromEvent:i=>this.locationFromEvent(i),locationFromTarget:i=>this.locationFromTarget(i),presentedCellAt:i=>this.presentedCellAt(i),handleCellPointerActivate:(i,o,r)=>this.handleCellPointerActivate(i,o,r),startEditingCell:i=>this.startEditingCell(i)},e)}handleGridPointerDown(e){if(this.isEditorEvent(e)||this.isEditorElement(e.target))return this.#u=e.pointerId,!0;if(this.focusMode!=="cell"||e.button!==0||this.isInteractiveCellWidgetEvent(e)||this.isInteractiveCellWidgetTarget(e.target))return!0;if(e.shiftKey)return this.locationFromEvent(e)??this.locationFromTarget(e.target)?(e.preventDefault(),!1):!0;if(this.isFillHandleEvent(e)||this.isFillHandleTarget(e.target))return this.beginFillDrag(e),!1;let i=this.locationFromEvent(e)??this.locationFromTarget(e.target);return i?(this.#c=zh(e.pointerId,i),this.setActiveCell(i),this.focusActiveCell({preventScroll:!0}),Rn(this.getScrollContainer(),e.pointerId),e.preventDefault(),!1):!0}handleGridPointerMove(e){if(An(this.#p,e.pointerId)){this.handleFillPointerMove(e);return}let i=this.#c;if(this.focusMode!=="cell"||!$n(i,e.pointerId))return;let o=this.locationFromPointerEvent(e);if(!o)return;let r=i.anchor;if(!r)return;let n=this.cellSelection?.focus??r;n.rowId===o.rowId&&n.columnId===o.columnId||(this.#c=Eh(i),this.cellSelection=this.createCellSelection(r,o),this.updateInteractionState())}handleGridPointerUp(e){if(An(this.#p,e.pointerId)){e.isTrusted&&(e.clientX||e.clientY)&&this.handleFillPointerMove(e),this.handleFillPointerUp();return}$n(this.#c,e.pointerId)&&this.endPointerSelection(!0)}handleGridPointerCancel(e){if(An(this.#p,e.pointerId)){this.endFillDrag(!1);return}$n(this.#c,e.pointerId)&&this.endPointerSelection(!1)}handleGridInput(e){let i=e.target;!this.isEditorElement(i)||!this.editingCell||(this.editingValue=this.editorValueFromTarget(i),this.editingError&&(this.editingError="",this.updateInteractionState(),this.scheduleEditorRestore(this.#C?.id??null)))}handleGridChange(e){let i=e.target;if(this.isEditorElement(i)&&this.editingCell){this.editingValue=this.editorValueFromTarget(i),(this.presentedCellAt(this.editingCell)?.editor==="select"||i.dataset.commitOnChange==="true")&&(this.commitActiveEdit()?this.focusActiveCell({preventScroll:!0}):this.refocusActiveEditor());return}}handleGridPaste(e){if(this.focusMode!=="cell"||this.focusedSelectionRowId!==null||this.isEditorEvent(e)||this.isEditorElement(e.target)||this.isInteractiveCellWidgetEvent(e)||this.isInteractiveCellWidgetTarget(e.target))return!0;let i=e.clipboardData?.getData("text/plain")??"",o=this.pasteDetailForText(i);return o?(e.preventDefault(),this.$emit("cell-paste",o),!1):!0}handleGridFocusOut(e){let i=e.target;if(!this.isEditorElement(i))return;let o=this.#C?.id??null,r=e.relatedTarget;if(!(this.isTargetWithinEditingOwnership(r)||this.#u!==null&&(!r||r===this.getScrollContainer()))){if(r){this.commitActiveEdit()||this.refocusActiveEditor();return}if(o&&this.#I===o){this.captureEditorSelection(i,o),this.scheduleEditorRestore(o,!0);return}requestAnimationFrame(()=>{if(!this.editingCell||!o||this.#C?.id!==o)return;let n=this.getActiveEditorElement();if(n&&n!==i){ya(n,this.editingValue),this.restoreEditorSelection(n,o);return}if(this.#I===o&&n!==i&&this.presentedCellAt(this.#C.location)?.editable){this.captureEditorSelection(i,o),this.scheduleEditorRestore(o,!0);return}Wu(n,this.shadowRoot,this.#u,s=>this.isEditorElement(s))||this.commitActiveEdit()||this.refocusActiveEditor()})}}async handleCopyRequest(){if(this.focusedSelectionRowId!==null)return;let e=this.copyDetailForCurrentSelection();if(!e)return;this.$emit("cell-copy",e);let i=globalThis.navigator?.clipboard;if(!i?.writeText){this.$emit("cell-copy-error",{...e,error:new Error("Clipboard API is unavailable.")});return}try{await i.writeText(e.text)}catch(o){this.$emit("cell-copy-error",{...e,error:o})}}handleGridCopy(e){if(this.focusMode!=="cell"||this.focusedSelectionRowId!==null||this.isEditorEvent(e)||this.isEditorElement(e.target)||this.isInteractiveCellWidgetEvent(e)||this.isInteractiveCellWidgetTarget(e.target))return!0;this.#h=!1;let i=this.copyDetailForCurrentSelection();return!i||!e.clipboardData?!0:(e.clipboardData.setData("text/plain",i.text),e.preventDefault(),this.$emit("cell-copy",i),!1)}handleSortRequest(e){if(this.editingCell&&!this.commitActiveEdit()){this.refocusActiveEditor();return}let i=this.sort?.columnId===e?this.sort.direction:null,o;i===null?o={columnId:e,direction:"ascending"}:i==="ascending"?o={columnId:e,direction:"descending"}:o=null,this.sort=o,this.$emit("sort-change",o)}handleColumnResizePointerDown(e,i){let o=gu({button:i.button,pointerId:i.pointerId,columnId:e,clientX:i.clientX,startWidth:this.renderedColumnWidth(e),element:this});if(!o)return;i.preventDefault(),i.stopPropagation();let r=i.currentTarget;this.#g=o,this.#x=r,Rn(r,i.pointerId)}handleColumnResizePointerMove(e){let i=this.#g;if(!Cn(i,e.pointerId)||!i.columnId)return;e.preventDefault(),e.stopPropagation();let o=fa({session:i,clientX:e.clientX,minimumWidth:this.minimumColumnWidth(i.columnId)});this.applyLiveColumnWidth(i.columnId,`${o}px`)}handleColumnResizePointerUp(e){let i=this.#g;if(!Cn(i,e.pointerId)||!i.columnId)return;e.preventDefault(),e.stopPropagation();let o=fa({session:i,clientX:e.clientX,minimumWidth:this.minimumColumnWidth(i.columnId)});this.commitColumnWidth(i.columnId,`${o}px`),this.endColumnResize()}handleColumnResizePointerCancel(e){let i=this.#g;if(!Cn(i,e.pointerId)||!i.columnId)return;e.preventDefault(),e.stopPropagation();let o=this.resolvedColumnWidth(i.columnId)??this.presentedColumns[this.#y.get(i.columnId)??-1]?.width;this.applyLiveColumnWidth(i.columnId,o),this.endColumnResize()}handleColumnResizeKeyDown(e,i){return mh({element:this,returnFocusFromColumnResizer:o=>this.returnFocusFromColumnResizer(o),handleColumnResizeDoubleClick:(o,r)=>this.handleColumnResizeDoubleClick(o,r),resolvedColumnWidth:o=>this.resolvedColumnWidth(o),renderedColumnWidth:o=>this.renderedColumnWidth(o),minimumColumnWidth:o=>this.minimumColumnWidth(o),applyLiveColumnWidth:(o,r)=>this.applyLiveColumnWidth(o,r),commitColumnWidth:(o,r)=>this.commitColumnWidth(o,r)},e,i)}columnHeaderTabIndexFor(e){if(this.focusMode==="cell"||this.headerFocusSelection&&this.hasSelectAllHeaderControl)return"-1";this.horizontalPaddingStart,this.horizontalPaddingEnd;let i=ip({presentedColumns:this.presentedColumns,renderedColumns:this.renderedColumns,headerFocusColumnId:this.headerFocusColumnId,virtualize:this.virtualize});return e===i?"0":"-1"}handleSelectionHeaderFocus(e){this.hasSelectAllHeaderControl&&e.target===this.selectionHeaderFocusTarget()&&(this.headerFocusSelection=!0,Mn(this.virtualize,this.getScrollContainer(),this.#t.scrollOffset,()=>V.process()))}headerKeyboardHost(){return{element:this,focusMode:this.focusMode,presentedColumns:this.presentedColumns,presentedRows:this.presentedRows,selectionHeaderFocusTarget:()=>this.selectionHeaderFocusTarget(),columnHeaderFocusTargetFor:e=>this.columnHeaderFocusTargetFor(e),focusColumnHeader:e=>this.focusColumnHeader(e),focusColumnResizer:(e,i)=>this.focusColumnResizer(e,i),temporarilySuspendRovingCellTabStop:()=>this.temporarilySuspendRovingCellTabStop(),focusActiveCell:e=>this.focusActiveCell(e),setFocusedSelectionRow:e=>this.setFocusedSelectionRow(e),focusFirstRowFromHeader:(e,i)=>this.focusFirstRowFromHeader(e,i),syncVirtualizerScrollIfStale:()=>Mn(this.virtualize,this.getScrollContainer(),this.#t.scrollOffset,()=>V.process())}}handleSelectionHeaderKeydown(e){return vh(this.headerKeyboardHost(),e)}handleColumnHeaderFocus(e,i){i.target===this.columnHeaderFocusTargetFor(e)&&(this.headerFocusSelection=!1,this.headerFocusColumnId=e,Mn(this.virtualize,this.getScrollContainer(),this.#t.scrollOffset,()=>V.process()))}handleColumnHeaderKeydown(e,i){return gh(this.headerKeyboardHost(),e,i)}handleColumnResizeDoubleClick(e,i){i.preventDefault(),i.stopPropagation();let o=`${this.autosizedColumnWidth(e)}px`;this.applyLiveColumnWidth(e,o),this.commitColumnWidth(e,o)}columnResizerFor(e){return this.shadowRoot?.querySelector(`[data-column-resizer="${CSS.escape(e)}"]`)??null}columnHeaderFocusTargetFor(e){let i=this.shadowRoot?.querySelector(`th[data-column-id="${CSS.escape(e)}"]`);return i?i.querySelector(".header-button")??i:null}selectionHeaderFocusTarget(){return this.hasSelectAllHeaderControl?this.shadowRoot?.querySelector("th.selection-header violet-checkbox.selection-checkbox")??null:this.focusMode==="cell"&&this.selectionMode==="single"?this.shadowRoot?.querySelector("th.selection-header")??null:null}focusFirstRowFromHeader(e,i){let o=this.presentedRows[0]?.id;return this.focusMode!=="cell"||!o?!0:(i.preventDefault(),this.focusedSelectionRowId=null,this.setActiveCell({rowId:o,columnId:e}),this.focusActiveCell({preventScroll:!0}),!1)}focusColumnHeader(e){return this.focusOrScrollToColumnTarget("header",e,this.columnHeaderFocusTargetFor(e))}focusColumnResizer(e,i){return this.#f=i,this.focusOrScrollToColumnTarget("resizer",e,this.columnResizerFor(e))}focusOrScrollToColumnTarget(e,i,o){if(o)return this.#D=null,o.focus(),!0;let r=this.#y.get(i);return!this.virtualize||!this.#n||r===void 0?!1:(this.#D={kind:e,columnId:i,focusGeneration:this.#V},this.syncColumnVirtualizerDirection(),this.#o.scrollToIndex(r,{align:"auto"}),this.syncRenderedRows(),this.recheckPendingColumnFocusAfterRender(),!0)}returnFocusFromColumnResizer(e){let i=this.#f;this.#f=null;let o=this.columnHeaderFocusTargetFor(e)??this.getScrollContainer();(i?.isConnected?i:o)?.focus({preventScroll:!0})}handleToggleAll(e){let o=e.currentTarget?.checked?this.presentedRows.map(r=>r.id):[];this.updateSelection(o)}handleRowSelection(e,i){if(this.selectionMode==="none")return;let r=!!i.currentTarget?.checked;if(this.selectionMode==="single"){this.updateSelection(r?[e]:[]);return}let n=new Set(this.selectedRowIds);r?n.add(e):n.delete(e),this.updateSelection([...n])}handleCellPointerActivate(e,i,o=!1){this.focusMode==="cell"&&(this.editAnnouncement="",this.fillAnnouncement="",this.focusedSelectionRowId=null,this.setActiveCell({rowId:e,columnId:i},{extendRange:o}),this.focusActiveCell({preventScroll:!0}))}updateSelection(e){let i=[...new Set(e)];this.selectedRowIds=i,this.$emit("selection-change",{selectedRowIds:i})}clearRangeSelectionState(){this.cellSelection&&(this.cellSelection=null),this.fillPreview&&(this.fillPreview=null)}commitColumnWidth(e,i){let o={...this.columnWidths??{},[e]:i};this.columnWidths=o,this.$emit("column-width-change",{columnId:e,width:i,columnWidths:o})}endColumnResize(){Dn(this.#x,this.#g.pointerId),this.#g=ma(),this.#x=null}schedulePresentationRefresh(){this.$fastController.isConnected&&this.refreshPresentation()}refreshPresentation(){this.#P+=1,this.#F=null;let e=this.columns??[],i=this.rows??[],o=this.selectedRowIds??[],r=e.map((h,p)=>this.createPresentedColumn(h,p));this.#M=r.some(h=>!!(h.source.cellTemplate||h.source.editorTemplate)),this.#y=Ea(r);let n=this.sortRows(i,r),s=Ea(n);this.#b=s;let a=o.length===0?o:o.filter(h=>s.has(h));a.length!==o.length&&(this.selectedRowIds=a,this.$emit("selection-change",{selectedRowIds:a})),this.presentedColumns=r,this.#S=new Set(a);let l=this.focusMode==="cell",d={columns:r,createCellOptions:h=>({cellValueFor:(p,m)=>this.cellValueFor(p,m),serializeCellValue:(p,m,_)=>this.serializeCellValue(p,m,_),cellIdFor:(p,m)=>this.cellIdFor(p,m),cellIdPrefixForRow:`${this.localName}-cell-${this.instanceId}-${this.sanitizeForId(h.id)}`,editingErrorIdFor:(p,m)=>this.cellEditorErrorIdFor(p,m),editorOptionsForColumn:(p,m)=>this.editorOptionsForColumn(p,m),cellRole:l?"gridcell":null,ariaKeyShortcuts:l?Cr:null,defaultTabIndex:l?"-1":null}),decorateRowCells:(h,p)=>{if(this.focusMode!=="cell")return p;let m=this.#b.get(h.id);if(m===void 0)return p;let _=this.withInteractionState(h,m,this.interactionSnapshot());return _===h?p:_.cells}};this.presentedRows=Mh(n,this.#k,this.#E,d),this.syncActiveCell(),this.focusedSelectionRowId&&(this.focusMode!=="cell"||this.selectionMode==="none"||!this.#b.has(this.focusedSelectionRowId))&&(this.focusedSelectionRowId=null),this.syncCellSelection(),this.syncEditingCell(),this.syncFillPreview(),this.#N+=1,this.#F=null,this.syncColumnVirtualizerOptions(),this.syncRenderedRows(),this.scheduleVirtualizerUpdate(),this.syncHostStates()}createPresentedColumn(e,i=0){let o=this.sanitizeForId(e.id);return Fh(e,{resolvedWidth:this.columnWidths?.[e.id]??e.width,sanitizedId:o,headerId:`${this.localName}-header-${this.instanceId}-${o}`,ariaColIndex:String(i+(this.selectionMode==="none"?1:2)),mergePartNames:(r,n)=>this.mergePartNames(r,n)})}updateInteractionState(){this.#N+=1,this.#F=null,this.syncRenderedRows()}withInteractionState(e,i,o){if(this.focusMode!=="cell"||!In(e.id,i,o))return e;let r=this.#T.get(e);if(r&&r.interactionRevision===this.#N)return r.row;let n=e instanceof wi?e.baseCellsAll():e.cells,s=Ch(e,n,i,o,{editingValue:this.editingValue,editingError:this.editingError,editingHintFor:a=>this.columnAccessoryText(a.columnId,a.rowData,"editorHint"),editingHintIdFor:(a,l)=>this.cellEditorHintIdFor(a,l)});return this.#T.set(e,{interactionRevision:this.#N,row:s}),s}resolvedColumnWidth(e){return hh(e,this.columnWidths,this.columns)}renderedColumnWidth(e){let i=this.headerCellElement(e);return ph({headerCell:i,resolvedWidth:this.resolvedColumnWidth(e)})}minimumColumnWidth(e){let i=this.headerCellElement(e);return Er(i)}applyLiveColumnWidth(e,i){if(tp(this.shadowRoot,e,i),!this.#n)return;let o=this.#y.get(e);if(o===void 0)return;let r=i?wr(i,this.#j):null;r!==null?pu(this.#n,o,r)&&(this.#o.measure(),this.syncRenderedRows()):(this.syncColumnVirtualizerOptions(),this.syncRenderedRows())}headerCellElement(e){let i=CSS.escape(e);return this.shadowRoot?.querySelector(`th[data-column-id="${i}"]`)}autosizedColumnWidth(e){let i=this.#y.get(e),o=i===void 0?void 0:this.presentedColumns[i],r=this.headerCellElement(e),n=this.cellElementForLocation(this.presentedRows[0]?{rowId:this.presentedRows[0].id,columnId:e}:null);this.#w||(this.#w=document.createElement("canvas"));let s=this.#w;return fh({columnId:e,column:o??null,rows:this.presentedRows,headerCell:r,sampleCell:n,getCellText:a=>this.cellTextAt(a),sampleRows:Tu(this.presentedRows),measurementCanvas:s,fontSource:this})}cellValueFor(e,i){return Sn(e,i.source)}editorOptionsForColumn(e,i){return Fu(e,i)}serializeCellValue(e,i,o){return Vu({column:e,rowData:i,rawValue:o,booleanCellValue:r=>this.booleanCellValue(r)})}sortRows(e,i){let o=e??[],r=this.sort?.columnId??null,n=this.sort?.direction??null,s=r?i[this.#y.get(r)??-1]?.source:void 0,a=this.#z;if(a&&a.rows===o&&a.sortColumnId===r&&a.sortDirection===n&&a.sortMode===this.sortMode&&a.sortColumnSource===s)return a.result;let l=Ou({rows:o,columns:i.map(d=>d.source),sort:this.sort,sortMode:this.sortMode,sortCache:this.#$});return this.#z={rows:o,sortColumnId:r,sortDirection:n,sortMode:this.sortMode,sortColumnSource:s,result:l},l}syncActiveCell(){this.activeCell=$h({focusMode:this.focusMode,rows:this.presentedRows,columns:this.presentedColumns,activeCell:this.activeCell})}syncCellSelection(){this.cellSelection=Ah({focusMode:this.focusMode,activeCell:this.activeCell,cellSelection:this.cellSelection,isValidLocation:e=>this.isValidCellLocation(e)})}syncFillPreview(){this.fillPreview=Rh({focusMode:this.focusMode,fillPreview:this.fillPreview,isValidLocation:e=>this.isValidCellLocation(e)})}syncEditingCell(){let e=Dh({focusMode:this.focusMode,editingCell:this.editingCell,editingValue:this.editingValue,isEditableLocation:i=>!!this.presentedCellAt(i)?.editable});if(this.editingCell&&!e.editingCell){this.cancelActiveEdit();return}this.editingCell=e.editingCell,this.editingValue=e.editingValue,this.#C&&this.scheduleEditorRestore(this.#C.id)}firstCellLocation(){return Ir(this.presentedRows,this.presentedColumns)}nextCellLocationForKey(e,i=e.key){return Sh({rows:this.presentedRows,columns:this.presentedColumns,activeCell:this.activeCell,key:i,metaKey:e.ctrlKey||e.metaKey})}setActiveCell(e,i={}){let o=i.extendRange??!1;if(this.sameEditingLocation(this.activeCell,e)||(this.editAnnouncement=""),this.focusedSelectionRowId=null,o){let r=this.cellSelection?.anchor??this.activeCell??e;this.cellSelection=this.createCellSelection(r,e)}else this.cellSelection&&(this.cellSelection=null);this.activeCell=e,this.updateInteractionState()}setFocusedSelectionRow(e){this.selectionMode==="none"||!this.#b.has(e)||(this.editAnnouncement="",this.fillAnnouncement="",this.cellSelection&&(this.cellSelection=null),this.focusedSelectionRowId=e,this.updateInteractionState())}toggleRowSelectionFromKeyboard(e){if(this.selectionMode==="none"||!this.#b.has(e))return;if(this.selectionMode==="single"){this.updateSelection([e]);return}let i=new Set(this.selectedRowIds);i.has(e)?i.delete(e):i.add(e),this.updateSelection([...i])}handleSelectionCellKeydown(e,i,o){return Bh({element:this,focusedSelectionRowId:this.focusedSelectionRowId,presentedRows:this.presentedRows,presentedColumns:this.presentedColumns,rowIndexForId:r=>this.#b.get(r),toggleRowSelectionFromKeyboard:r=>this.toggleRowSelectionFromKeyboard(r),selectionHeaderFocusTarget:()=>this.selectionHeaderFocusTarget(),columnHeaderFocusTargetFor:r=>this.columnHeaderFocusTargetFor(r),focusColumnHeader:r=>this.focusColumnHeader(r),setFocusedSelectionRow:r=>this.setFocusedSelectionRow(r),setActiveCell:r=>this.setActiveCell(r),focusActiveCell:r=>this.focusActiveCell(r)},e,i,o)}handleRowModeBodyKeydown(e){return Nh({element:this,presentedRows:this.presentedRows,rowModeInteractiveColumns:()=>this.rowModeInteractiveColumns(),selectionControlRowId:i=>this.selectionControlRowId(i),rowIndexForId:i=>this.#b.get(i),setRowModeFocusTarget:(i,o,r)=>{if(this.rowModeFocusRowId=i,this.rowModeFocusColumnId=o,this.virtualize){let n=this.#V;if(this.#R={rowId:i,columnId:o,focusGeneration:n},this.#t.scrollToIndex(r,{align:"auto"}),o!==null&&this.#n){let s=this.#y.get(o);s!==void 0&&(this.syncColumnVirtualizerDirection(),this.#o.scrollToIndex(s,{align:"auto"}))}this.focusRowModeBodyControl(i,o,{preventScroll:!1})&&(this.#R=null)}else this.#R=null,this.focusRowModeBodyControl(i,o,{preventScroll:!1})}},e)}focusRowModeBodyControl(e,i,o={}){return Hh(this.shadowRoot,e,i,o)}temporarilySuspendRovingCellTabStop(){ih(this.shadowRoot,()=>this.$fastController.isConnected&&this.focusMode==="cell"?this.getActiveGridCellElement():null)}customCellWidgetsInCell(e){return Ia(e)}customCellWidgetFromTarget(e){return jh(e)}handleCustomCellWidgetKeydown(e,i){return qh({setActiveCell:o=>this.setActiveCell(o),focusActiveCell:o=>this.focusActiveCell(o),temporarilySuspendRovingCellTabStop:()=>this.temporarilySuspendRovingCellTabStop()},e,i)}syncCustomCellWidgetTabIndexes(){this.$fastController.isConnected&&Wh(this.shadowRoot,this.focusMode,this.#Q,this.#M)}startEditingCell(e){if(this.editingCell){if(this.sameEditingLocation(this.editingCell,e)){this.refocusActiveEditor();return}if(!this.commitActiveEdit()){this.refocusActiveEditor();return}}let i=this.presentedCellAt(e),o=Pu(e,i,i?this.editStringForCell(i):"");o&&(this.cellSelection=null,this.editAnnouncement="",this.editingError="",this.#C={id:++this.#ae,location:{...e}},this.editingValue=o.editingValue,this.editingCell=o.editingCell,this.$emit("edit-start",e))}opensOnSingleActiveClick(e){return wu(e)}commitActiveEdit(){let e=this.currentEditingSession();if(!e||this.#L===e.id)return!1;let i=this.presentedCellAt(e.location);if(!i?.editable||i.editor==="checkbox")return this.cancelActiveEdit();let o=this.getActiveEditorElement();o&&(this.editingValue=this.editorValueFromTarget(o)),this.#L=e.id;let r=xu(i,this.editingValue);if(this.#L=null,this.#C?.id!==e.id)return!1;if(!r.valid)return this.editingError=r.message,this.updateInteractionState(),this.scheduleEditorRestore(e.id),!1;let n={rowId:e.location.rowId,columnId:e.location.columnId,value:r.value};return this.clearEditingSession(e.id),this.$emit("cell-change",n),!0}commitEditingCell(){return this.commitActiveEdit()}commitEditingCellAndMove(e){let i=this.editingCell;if(!i)return;if(!this.commitActiveEdit()){this.refocusActiveEditor();return}let o=this.nextTabCellLocation(i,e);this.setActiveCell(o??i),this.focusActiveCell({preventScroll:!0})}cancelActiveEdit(){let e=this.currentEditingSession();if(!e)return!1;let i=Lu(e.location);return this.clearEditingSession(e.id),this.$emit("edit-cancel",i.cancelledCell),!0}fillSelection(e,i=1){let o=this.fillSelectionRanges(e,i),r=o?this.fillDetailFor(o.source,o.target):null;return r&&(this.$emit("cell-fill",r),this.cellSelection=this.createCellSelection(r.target.anchor,r.target.focus)),r}canFillSelection(e){return this.fillSelectionRanges(e,1)!==null}handleFillAction(e){let i=this.fillSelection(e);if(i){let o=this.cellIndicesFor(i.target.focus),r=o?`row ${o.rowIndex+1}, column ${this.presentedColumns[o.columnIndex]?.label??i.target.focus.columnId}`:`row ${i.target.focus.rowId}, column ${i.target.focus.columnId}`;this.fillAnnouncement=`Filled ${i.changes.length} cell${i.changes.length===1?"":"s"} ${e}. Selection ends at ${r}.`}}fillSelectionRanges(e,i){if(this.focusMode!=="cell"||this.editingCell)return null;let o=this.currentFillSourceRange(),r=this.boundsForRange(o),n=Math.floor(i);if(!o||!r||!(n>=1)||!this.hasEditableCellsInRange(o))return null;let{rowIndex:s,columnIndex:a}=Ju(r,e,n,this.presentedRows.length-1,this.presentedColumns.length-1),l=this.locationForIndices(s,a),d=l?this.fillPreviewRangeForLocation(l,o):null;if(!d)return null;let h=this.boundsForRange(d);return!h||h.rowStart===r.rowStart&&h.rowEnd===r.rowEnd&&h.columnStart===r.columnStart&&h.columnEnd===r.columnEnd?null:{source:o,target:d}}currentEditingSession(){return this.editingCell?this.sameEditingLocation(this.#C?.location,this.editingCell)?this.#C:(this.#C={id:++this.#ae,location:{...this.editingCell}},this.#C):null}clearEditingSession(e){this.#C?.id===e&&(this.#C=null,this.#se=null,this.#de=null,this.#I=null,this.#L=null,this.editingCell=null,this.editingValue="",this.editingError="")}sameEditingLocation(e,i){return!!(e&&i&&e.rowId===i.rowId&&e.columnId===i.columnId)}cancelEditIfSourceTargetInvalidated(){let e=this.editingCell;if(!e)return;let i=(this.rows??[]).some(r=>r.id===e.rowId),o=(this.columns??[]).find(r=>r.id===e.columnId);(!i||!o?.editable||o.editor==="checkbox")&&this.cancelActiveEdit()}handleGridScroll(){this.editingCell&&this.positionEditingOverlay(),this.virtualize&&this.focusMode==="row"&&this.syncRowModeMountedRowId(this.renderedRows)}disconnectOverlayResizeObserver(){this.#Z!==null&&(cancelAnimationFrame(this.#Z),this.#Z=null),this.#ue?.disconnect(),this.#he.clear()}scheduleOverlayPosition(){this.#Z!==null&&cancelAnimationFrame(this.#Z),this.#Z=requestAnimationFrame(()=>{this.#Z=null,this.editingCell&&this.positionEditingOverlay()})}observeOverlayGeometry(e){typeof ResizeObserver>"u"||(this.#ue??=new ResizeObserver(()=>{this.editingCell&&this.scheduleOverlayPosition()}),ju(this.#ue,this.#he,e))}positionEditingOverlay(){let e=this.getScrollContainer(),i=this.cellElementForLocation(this.editingCell),o=i?.querySelector(".cell-editor-error, .cell-editor-hint")??null;if(!e||!i||!o){this.disconnectOverlayResizeObserver();return}this.observeOverlayGeometry([e,i,o]),Hu(e,i,o)}scheduleEditorRestore(e,i=!1,o=0){e&&(V.enqueue(()=>{this.#C?.id===e&&this.positionEditingOverlay()}),this.#W!==null&&cancelAnimationFrame(this.#W),this.#W=requestAnimationFrame(()=>{if(this.#W=null,this.#C?.id!==e)return;this.positionEditingOverlay();let r=this.getActiveEditorElement();if(!r){if(this.#I===e&&o<3){this.scheduleEditorRestore(e,i,o+1);return}this.#I===e&&this.cancelActiveEdit();return}if(r===this.#se){if((i||this.#I===e)&&r?.focus?.({preventScroll:!0}),this.#I===e&&o<3){this.scheduleEditorRestore(e,i,o+1);return}this.#I=null;return}if(ya(r,this.editingValue),this.restoreEditorSelection(r,e),this.#se=r,this.#I===e&&o<3){this.scheduleEditorRestore(e,!0,o+1);return}this.#I=null}))}captureActiveEditorSelection(){let e=this.#C?.id,i=this.getActiveEditorElement();e&&i&&this.captureEditorSelection(i,e)}captureEditorSelection(e,i){e.selectionStart===null||e.selectionStart===void 0||(this.#de={sessionId:i,start:e.selectionStart,end:e.selectionEnd??e.selectionStart,direction:e.selectionDirection??void 0})}restoreEditorSelection(e,i){if(!e)return;let o=this.#de;if(e.focus?.({preventScroll:!0}),o?.sessionId===i&&e.setSelectionRange){e.setSelectionRange(o.start,o.end,o.direction),this.#de=null;return}Nu(e)}refocusActiveEditor(){this.scheduleEditorRestore(this.#C?.id??null,!0)}isTargetWithinEditingOwnership(e){return qu(this.getActiveEditorElement(),this.editingCell,e)}ensureActiveCellVisible(){if(!this.activeCell)return;let e=this.#b.get(this.activeCell.rowId);if(e!==void 0){if(this.virtualize){this.#t.scrollToIndex(e,{align:"auto"});let i=this.#y.get(this.activeCell.columnId);this.#n&&i!==void 0&&(this.syncColumnVirtualizerDirection(),this.#o.scrollToIndex(i,{align:"auto"}))}requestAnimationFrame(()=>{wa(this.getActiveCellElement(),this.getScrollContainer(),this.virtualize)})}}cellTextAt(e){return this.presentedCellAt(e)?.text??""}createCellSelection(e,i){return kh(e,i)}isValidCellLocation(e){return!!(e&&this.#b.has(e.rowId)&&this.#y.has(e.columnId))}normalizedCellSelection(){return this.boundsForRange(this.cellSelection)}visualSelectionBounds(){return this.fillPreview?this.boundsForRange(this.fillPreview):this.normalizedCellSelection()}selectedCellLocations(){return Yh(this.presentedRows,this.presentedColumns,this.normalizedCellSelection(),this.activeCell)}copyTextForLocations(e){return $u({selection:this.normalizedCellSelection(),locations:e,rows:this.presentedRows,columns:this.presentedColumns,getCellText:i=>this.cellTextAt(i)})}copyDetailForCurrentSelection(){if(this.focusedSelectionRowId!==null)return null;let e=this.selectedCellLocations();return e.length?{cells:e,text:this.copyTextForLocations(e)}:null}pasteDetailForText(e){let i=this.normalizePastedText(e);if(!i)return null;let o=this.pasteOriginLocation();if(!o)return null;let r=this.pasteChangesForText(o,i);return r.length?{origin:o,text:i,changes:r}:null}normalizePastedText(e){return Au(e)}pasteOriginLocation(){return this.focusedSelectionRowId!==null?null:Ru({selection:this.normalizedCellSelection(),rows:this.presentedRows,columns:this.presentedColumns,activeCell:this.activeCell})}pasteChangesForText(e,i){let o=this.cellIndicesFor(e);return o?Qu({text:i,originIndices:o,selection:this.normalizedCellSelection(),selectedLocations:this.selectedCellLocations(),rows:this.presentedRows,columns:this.presentedColumns,normalizeValue:(r,n)=>this.normalizedEditingValue(r,n)}):[]}currentFillSourceRange(){if(this.focusedSelectionRowId!==null)return null;let e=this.normalizedCellSelection();return e?this.rangeFromBounds(e):this.activeCell?{anchor:this.activeCell,focus:this.activeCell}:null}hasEditableCellsInRange(e){return Yu(this.presentedRows,this.boundsForRange(e))}shouldShowFillHandleForCell(e,i){if(this.focusMode!=="cell")return!1;let o=this.currentFillSourceRange();if(!o)return!1;let r=this.visualSelectionBounds()??this.boundsForRange(o),n=r?this.locationForIndices(r.rowEnd,r.columnEnd):null;return!n||n.rowId!==e||n.columnId!==i?!1:this.hasEditableCellsInRange(o)}currentFillSourceBounds(){let e=this.currentFillSourceRange();return e?this.boundsForRange(e):null}boundsForRange(e){if(!e)return null;let i=this.cellIndicesFor(e.anchor),o=this.cellIndicesFor(e.focus);return!i||!o?null:{rowStart:Math.min(i.rowIndex,o.rowIndex),rowEnd:Math.max(i.rowIndex,o.rowIndex),columnStart:Math.min(i.columnIndex,o.columnIndex),columnEnd:Math.max(i.columnIndex,o.columnIndex)}}rangeFromBounds(e){return Uh(this.presentedRows,this.presentedColumns,e)}locationForIndices(e,i){return $r(this.presentedRows,this.presentedColumns,e,i)}beginFillDrag(e){let i=this.currentFillSourceRange();if(!i||!this.hasEditableCellsInRange(i))return;let o=Ih(e.pointerId,i);o&&(this.#p=o,this.fillPreview=null,this.focusActiveCell({preventScroll:!0}),Rn(this.getScrollContainer(),e.pointerId),e.preventDefault())}handleFillPointerMove(e){let i=this.#p.sourceRange;if(!i)return;let o=this.boundsForRange(i),r=this.fillTargetLocationForPoint(e.clientX,e.clientY,o);this.fillPreview=r?this.fillPreviewRangeForLocation(r,i):null}handleFillPointerUp(){let e=this.fillDetailForPreview(),i=e?.target??this.fillPreview;e&&this.$emit("cell-fill",e),this.endFillDrag(!0),i&&(this.cellSelection=this.createCellSelection(i.anchor,i.focus))}endFillDrag(e){Dn(this.getScrollContainer(),this.#p.pointerId),this.#l=e,this.#p=za(),this.fillPreview=null}fillPreviewRangeForLocation(e,i){let o=this.boundsForRange(i),r=this.cellIndicesFor(e);if(!o||!r)return null;let n={rowStart:Math.min(o.rowStart,r.rowIndex),rowEnd:Math.max(o.rowEnd,r.rowIndex),columnStart:Math.min(o.columnStart,r.columnIndex),columnEnd:Math.max(o.columnEnd,r.columnIndex)},s=this.clampFillBoundsToEditableTargets(n,o);return s.rowStart===o.rowStart&&s.rowEnd===o.rowEnd&&s.columnStart===o.columnStart&&s.columnEnd===o.columnEnd?null:this.rangeFromBounds(s)}clampFillBoundsToEditableTargets(e,i){return Xu(this.presentedRows,e,i)}fillTargetLocationForPoint(e,i,o){return eh({clientX:e,clientY:i,sourceBounds:o,locationFromPoint:(r,n)=>this.locationFromPointerEventLike(r,n),locationWithinBounds:(r,n)=>this.locationWithinBounds(r,n),preferredAxisForPoint:(r,n,s)=>this.fillPreferredAxisForPoint(r,n,s),nearestLocationForPoint:(r,n,s)=>this.nearestLocationForPoint(r,n,s),cellIndicesFor:r=>this.cellIndicesFor(r)})}fillPreferredAxisForPoint(e,i,o){return lh(e,i,this.rectForBounds(o))}rectForBounds(e){let i=this.locationForIndices(e.rowStart,e.columnStart),o=this.locationForIndices(e.rowEnd,e.columnEnd),r=this.cellElementForLocation(i),n=this.cellElementForLocation(o),s=ch(r,n);if(s)return s;let a=this.getScrollContainer(),l=this.shadowRoot?.querySelector("thead")?.getBoundingClientRect().height??0,d=this.estimatedRowHeight;return vu({bounds:e,startCellRect:r?.getBoundingClientRect()??null,endCellRect:n?.getBoundingClientRect()??null,startHeaderRect:i?this.headerCellElement(i.columnId)?.getBoundingClientRect()??null:null,endHeaderRect:o?this.headerCellElement(o.columnId)?.getBoundingClientRect()??null:null,scrollContainer:a,columnMetrics:this.#n,selectionColumnWidthPx:this.selectionMode==="none"?0:this.#B,headerHeightPx:l,estimatedRowHeight:d,rowStartOffset:h=>this.#t.measurementsCache[h]?.start??h*d,rowEndOffset:h=>this.#t.measurementsCache[h]?.end??(h+1)*d,rtl:Me(this)})}fillDetailForPreview(){let e=this.#p.sourceRange,i=this.fillPreview;return!e||!i?null:this.fillDetailFor(e,i)}fillDetailFor(e,i){let o=this.boundsForRange(e),r=this.boundsForRange(i);if(!o||!r)return null;let n=Zu({rows:this.presentedRows,columns:this.presentedColumns,sourceBounds:o,targetBounds:r,normalizeValue:(s,a)=>this.normalizedEditingValue(s,a)});return n.length?{source:e,target:i,changes:n}:null}presentedCellAt(e){if(!e)return null;let i=this.#b.get(e.rowId),o=this.#y.get(e.columnId);if(i===void 0||o===void 0)return null;let r=this.presentedRows[i];return r?r instanceof wi?r.baseCellAt(o)??null:r.cells[o]??null:null}editStringForCell(e){return yu(e.rawValue)}normalizedEditingValue(e,i){return va(e,i)}booleanCellValue(e){return kr(e)}nextTabCellLocation(e,i){return Xh(this.presentedRows,this.presentedColumns,e,i)}cellIndicesFor(e){let i=this.#b.get(e.rowId),o=this.#y.get(e.columnId);return i===void 0||o===void 0?null:{rowIndex:i,columnIndex:o}}isEditorElement(e){return Oh(e)}editorValueFromTarget(e){return Bu(e)}isInteractiveCellWidgetTarget(e){return Ta(e)}commitCheckboxCellToggle(e,i){let o=this.presentedCellAt(e);!o?.editable||o.editor!=="checkbox"||this.$emit("cell-change",{rowId:e.rowId,columnId:e.columnId,value:this.normalizedEditingValue(o,i)})}isFillHandleTarget(e){return Ph(e)}closestFromEventPath(e,i){return xa(e,i)}isEditorEvent(e){return this.closestFromEventPath(e,".cell-editor")!==null}isInteractiveCellWidgetEvent(e){return e.composedPath().some(i=>Ta(i))}isFillHandleEvent(e){return this.closestFromEventPath(e,'[data-fill-handle="true"]')!==null}isActiveCell(e,i){return!this.focusedSelectionRowId&&this.activeCell?.rowId===e&&this.activeCell?.columnId===i}locationFromTarget(e){let i=this.cellElementFromTarget(e);return i?this.locationFromCellElement(i):null}locationFromEvent(e){let i=Gu(e);return i?this.locationFromCellElement(i):null}cellElementFromTarget(e){return Ku(e)}locationFromPointerEvent(e){let i=this.locationFromPointerEventLike(e.clientX,e.clientY);if(i)return i;let o=this.locationFromTarget(e.target);return o||this.nearestLocationForPoint(e.clientX,e.clientY)}locationFromMouseEvent(e){let i=this.locationFromPointerEventLike(e.clientX,e.clientY);return i||this.nearestLocationForPoint(e.clientX,e.clientY)}locationFromPointerEventLike(e,i){let o=this.shadowRoot?.elementFromPoint(e,i);return this.locationFromTarget(o??null)}nearestLocationForPoint(e,i,o){let r=Array.from(this.shadowRoot?.querySelectorAll("td[data-row-id][data-column-id]")??[]);return ah({cells:r,clientX:e,clientY:i,predicate:o})}locationWithinBounds(e,i){let o=this.#b.get(e.rowId),r=this.#y.get(e.columnId);return o!==void 0&&r!==void 0&&o>=i.rowStart&&o<=i.rowEnd&&r>=i.columnStart&&r<=i.columnEnd}locationFromCellElement(e){return Tn(e)}cellElementForLocation(e){if(!e)return null;let i=CSS.escape(e.rowId),o=CSS.escape(e.columnId);return this.shadowRoot?.querySelector(`td[data-row-id="${i}"][data-column-id="${o}"]`)}endPointerSelection(e){Dn(this.getScrollContainer(),this.#c.pointerId),this.#l=Th(this.#c,e),this.#c=Sa()}cellIdFor(e,i){return`${this.localName}-cell-${this.instanceId}-${this.sanitizeForId(e)}-${this.sanitizeForId(i)}`}cellEditorErrorIdFor(e,i){return`${this.cellIdFor(e,i)}-edit-error`}cellEditorHintIdFor(e,i){return`${this.cellIdFor(e,i)}-edit-hint`}columnAccessoryText(e,i,o){let r=this.presentedColumns[this.#y.get(e)??-1]?.source;if(!r||i===void 0)return"";let n=r[o]?.(i);return typeof n=="string"?n.trim():""}getActiveCellElement(){return this.activeCell?this.shadowRoot?.getElementById(this.cellIdFor(this.activeCell.rowId,this.activeCell.columnId)):null}selectionCellElementForRow(e){return e?this.shadowRoot?.querySelector(`td.selection-cell[data-selection-row-id="${CSS.escape(e)}"]`)??null:null}getActiveGridCellElement(){return this.focusedSelectionRowId?this.selectionCellElementForRow(this.focusedSelectionRowId):this.getActiveCellElement()}parkFocusOnScrollContainer(){let e=this.getScrollContainer();if(e){this.#G=!0;try{e.focus({preventScroll:!0})}finally{this.#G=!1}}}focusActiveCell(e={}){let i=e.preventScroll??!0,o=++this.#J,r=this.getActiveGridCellElement();if(r){this.#H=!1,r.focus({preventScroll:i});let n=this.#V;return V.enqueue(()=>{o!==this.#J||!this.$fastController.isConnected||this.editingCell||this.#V!==n||sh({grid:this,ownerDocument:this.ownerDocument,shadowRoot:this.shadowRoot,current:this.getActiveGridCellElement(),preventScroll:i})}),!0}return this.focusMode==="cell"&&this.rovingCellTarget()&&(this.#H=!0,this.ensureRovingRowVisible(),this.shadowRoot?.activeElement!==this.getScrollContainer()&&this.parkFocusOnScrollContainer()),!1}ensureRovingRowVisible(){if(this.focusedSelectionRowId){let e=this.#b.get(this.focusedSelectionRowId);if(e===void 0)return;this.virtualize&&this.#t.scrollToIndex(e,{align:"auto"}),requestAnimationFrame(()=>{wa(this.selectionCellElementForRow(this.focusedSelectionRowId),this.getScrollContainer(),this.virtualize)});return}this.ensureActiveCellVisible()}isGridCellElement(e){return En(e)}getActiveEditorElement(){if(!this.editingCell)return null;let e=CSS.escape(this.editingCell.rowId),i=CSS.escape(this.editingCell.columnId);return this.shadowRoot?.querySelector(`.cell-editor[data-row-id="${e}"][data-column-id="${i}"]`)}sanitizeForId(e){return e.replace(/[^a-zA-Z0-9]/gu,i=>`_${i.codePointAt(0)?.toString(16)}_`)}syncHostStates(){this.toggleState("busy",this.busy),this.toggleState("sticky-header",this.stickyHeader),this.toggleState("virtualize",this.virtualize),this.toggleState("empty",!(this.presentedRows?.length??0)),this.#e.ariaBusy=this.busy?"true":"false"}syncRenderedRows(){if(!(!Array.isArray(this.presentedRows)||!Array.isArray(this.presentedColumns))&&!this.#O){this.#O=!0;try{let e=this.focusedSelectionControl(),i=ep(this.shadowRoot,z=>this.isGridCellElement(z)),o=i!==null,r=this.#V,n=this.virtualize?this.#t.getVirtualItems():[],s=this.virtualize?this.#t.getTotalSize():0,a=Qh({virtualize:this.virtualize,rows:this.presentedRows,estimatedRowHeight:this.estimatedRowHeight,virtualItems:n,totalSize:s}),l=mu({virtualize:this.virtualize,columns:this.presentedColumns,metrics:this.#n,virtualItems:this.virtualize&&this.#n?this.#o.getVirtualItems():[]}),d=this.#P;if(this.recycleFocusedRowIfNeeded(a.renderedRows,l.startIndex,l.endIndex,i),this.#P!==d){this.#O=!1,this.syncRenderedRows();return}let h=this.interactionSnapshot();Tr(this.renderedColumns,l.renderedColumns),this.horizontalPaddingStart!==l.horizontalPaddingStart&&(this.horizontalPaddingStart=l.horizontalPaddingStart),this.horizontalPaddingEnd!==l.horizontalPaddingEnd&&(this.horizontalPaddingEnd=l.horizontalPaddingEnd),this.virtualTotalSize!==s&&(this.virtualTotalSize=s);let p=this.#le===this.#P,m=Jh({currentRenderedRows:this.renderedRows,nextBaseRows:a.renderedRows,colStart:l.startIndex,colEnd:l.endIndex,focusMode:this.focusMode,snapshot:h,canReuseRowWrappers:p,interactionRevision:this.#N,editingValue:this.editingValue,editingError:this.editingError,editingHintFor:z=>this.columnAccessoryText(z.columnId,z.rowData,"editorHint"),editingHintIdFor:(z,R)=>this.cellEditorHintIdFor(z,R)}),_=Tr(this.renderedRows,m.nextRenderedRows);this.#le=this.#P,this.virtualPaddingStart!==a.virtualPaddingStart&&(this.virtualPaddingStart=a.virtualPaddingStart),this.virtualPaddingEnd!==a.virtualPaddingEnd&&(this.virtualPaddingEnd=a.virtualPaddingEnd);let y=this.rovingCellTarget(),A=y?.kind==="data"?this.#y.get(y.columnId):void 0,M=y?.kind!=="data"||A!==void 0&&A>=l.startIndex&&A<l.endIndex,k=y?this.#b.get(y.rowId):void 0,F=!!(y&&M&&k!==void 0&&Aa(m.nextRenderedRows,k));this.rovingCellMounted!==F&&(this.rovingCellMounted=F),this.focusMode==="row"&&this.syncRowModeMountedRowId(m.nextRenderedRows),p?m.newlyCreatedIndices.length>0&&this.scheduleRenderedRowMeasurement(!1,m.newlyCreatedIndices):this.scheduleRenderedRowMeasurement(!0),this.restoreSelectionControlFocus(e),this.recheckCellFocusAfterRender(o,r,_||m.anyRowCellsPatched),this.recheckPendingColumnFocusAfterRender(),this.recheckRowModeFocusAfterRender(),this.#M&&V.enqueue(()=>this.syncCustomCellWidgetTabIndexes())}finally{this.#O=!1}}}recheckPendingColumnFocusAfterRender(){if(!this.#D)return;let e=++this.#A;V.enqueue(()=>{if(e!==this.#A||!this.$fastController.isConnected||!this.#D)return;ap({grid:this,ownerDocument:this.ownerDocument,shadowRoot:this.shadowRoot,pending:this.#D,focusGeneration:this.#V,getHeaderTarget:o=>this.columnHeaderFocusTargetFor(o),getResizerTarget:o=>this.columnResizerFor(o)})!=="waiting"&&(this.#D=null)})}recheckRowModeFocusAfterRender(){if(!this.#R||this.focusMode!=="row")return;let i=++this.#ne;V.enqueue(()=>{if(i!==this.#ne||!this.$fastController.isConnected||this.focusMode!=="row")return;let o=this.#R;if(o){if(this.#V!==o.focusGeneration){this.#R=null;return}if(!zr(this,this.ownerDocument)){this.#R=null;return}this.focusRowModeBodyControl(o.rowId,o.columnId,{preventScroll:!1})&&(this.#R=null)}})}recheckCellFocusAfterRender(e,i,o){if(this.focusMode!=="cell"||!e&&!o&&!this.#H&&!this.#X)return;let r=oh(this.#X,e,i);this.#X=r;let n=++this.#re;V.enqueue(()=>{if(n===this.#re&&(this.#X=null,!(!this.$fastController.isConnected||this.editingCell))){if(this.#H){let s=this.getActiveGridCellElement();s&&(this.#H=!1,(zr(this,this.ownerDocument)||this.shadowRoot?.activeElement)&&s.focus({preventScroll:!0}));return}rh({grid:this,ownerDocument:this.ownerDocument,shadowRoot:this.shadowRoot,pending:r,focusGeneration:this.#V,gridCellFocusGeneration:this.#Y,activeCell:this.getActiveGridCellElement(),parkFocusOnScrollContainer:()=>this.parkFocusOnScrollContainer()})}})}focusedSelectionControl(){return th(this.shadowRoot,this.#V)}selectionControlRowId(e){return Sr(e)}syncRowModeMountedRowId(e){let i=this.getScrollContainer();this.rowModeMountedRowId=Kh(e,this.rowModeFocusRowId,this.virtualize,i?.scrollTop??0,Math.max(0,i?.clientHeight??0))}restoreSelectionControlFocus(e){if(!e)return;let i=++this.#oe;V.enqueue(()=>{i!==this.#oe||!this.$fastController.isConnected||nh({grid:this,ownerDocument:this.ownerDocument,shadowRoot:this.shadowRoot,scrollContainer:this.getScrollContainer(),focused:e,focusGeneration:this.#V,virtualize:this.virtualize,focusMode:this.focusMode,rowModeMountedRowId:this.rowModeMountedRowId})})}#te;interactionSnapshot(){let e=this.#F;if(e&&e.presentationRevision===this.#P&&e.interactionRevision===this.#N)return e.snapshot;let i=this.focusMode==="cell",o=this.visualSelectionBounds(),r=this.rovingCellTarget(),n=i?this.currentFillSourceRange():null,s=n?this.boundsForRange(n):null,a=n?o??s:null,l=_h({isCellMode:i,selectionBounds:o,fillPreviewBounds:this.fillPreview?this.boundsForRange(this.fillPreview):null,fillSourceBounds:this.#p.sourceRange?this.boundsForRange(this.#p.sourceRange):this.currentFillSourceBounds(),hasCellSelection:this.cellSelection!==null,activeCell:this.focusedSelectionRowId?null:this.activeCell,editingCell:this.editingCell,rovingDataTarget:r?.kind==="data"?{rowId:r.rowId,columnId:r.columnId}:null,rangeBounds:s,fillCandidate:a?this.locationForIndices(a.rowEnd,a.columnEnd):null,presentedColumns:this.presentedColumns,hasRows:this.presentedRows.length>0,activeCellDescribedBy:this.activeCellDescribeText?this.activeCellDescribeId:null});return this.#F={presentationRevision:this.#P,interactionRevision:this.#N,snapshot:l},l}scheduleRenderedRowMeasurement(e=!1,i){if(!(!this.virtualize||!this.$fastController.isConnected)){if(e)this.#q=!0,this.#_.clear();else if(!this.#q&&i)for(let o=0;o<i.length;o+=1)this.#_.add(i[o]);this.#a===null&&(this.#a=requestAnimationFrame(()=>{this.#a=null;let o=this.#q,r=o?null:Array.from(this.#_);this.#q=!1,this.#_.clear(),this.$fastController.isConnected&&rp(this.shadowRoot,n=>this.#t.measureElement(n),o,r)}))}}recycleFocusedRowIfNeeded(e,i=0,o=this.presentedColumns.length,r=null){let n=e instanceof Set?e.size===0:e.length===0;if(!this.virtualize||this.#ie||n&&this.presentedRows.length>0)return;let{focusedEvicted:s,editingRowEvicted:a,editingColEvicted:l}=op({nextRows:e,colStart:i,colEnd:o,hasColumnVirtualization:this.#n!==null,editingRowIndex:this.editingCell?this.#b.get(this.editingCell.rowId):void 0,editingColIndex:this.editingCell?this.#y.get(this.editingCell.columnId):void 0,focusedCell:r,shadowActiveElement:this.shadowRoot?.activeElement,columnIndexById:this.#y}),d=s;if(a||l){this.#ie=!0;let p=this.editingCell,m=p?this.presentedCellAt(p):null,_=this.#C?.id;if(!this.commitEditingCell()&&_&&this.#C?.id===_){let A=m?.columnLabel??p?.columnId??"cell",M=a?"row":"column";this.editAnnouncement=`Unsaved invalid edit in ${A} was cancelled because its ${M} left the visible grid.`,this.cancelActiveEdit()}this.#ie=!1,d=!0}if(!d)return;this.#K!==null&&cancelAnimationFrame(this.#K);let h=this.#V;this.#K=requestAnimationFrame(()=>{this.#K=null,sp({grid:this,ownerDocument:this.ownerDocument,isConnected:this.$fastController.isConnected,hasEditingCell:!!this.editingCell,focusGeneration:this.#V,capturedFocusGeneration:h,getActiveGridCellElement:()=>this.getActiveGridCellElement(),parkFocusOnScrollContainer:()=>this.parkFocusOnScrollContainer()})})}syncColumnVirtualizerDirection(){let e=Me(this);this.#o.options.isRtl!==e&&this.#o.setOptions({...this.#o.options,isRtl:e})}syncColumnVirtualizerOptions(){let e=np({host:this,virtualizer:this.#o,presentedColumns:this.presentedColumns,virtualize:this.virtualize,selectionMode:this.selectionMode,rtl:Me(this)});this.#n=e.metrics,this.#j=e.rootFontSizePx,this.#B=e.selectionColumnWidthPx}scheduleVirtualizerUpdate(){this.$fastController.isConnected&&(this.#s!==null&&cancelAnimationFrame(this.#s),this.#s=requestAnimationFrame(()=>{this.#s=null,this.#t.setOptions({...this.#t.options,...Zh({rows:this.presentedRows,estimatedRowHeight:this.estimatedRowHeight,overscanCount:this.overscanCount,virtualize:this.virtualize})}),this.#t._willUpdate(),this.#t.measure(),this.syncColumnVirtualizerOptions(),this.syncRenderedRows()}))}getScrollContainer(){return this.shadowRoot?.querySelector(".table-scroll")}rowHeightForDensity(e){switch(e){case"compact":return 24;case"comfortable":return 44;default:return 32}}toggleState(e,i){if(i){this.#e.states.add(e);return}this.#e.states.delete(e)}mergePartNames(e,i){return i?`${e} ${i}`:e}},Ty=0;c({attribute:"selection-mode"})(H.prototype,"selectionMode");c({attribute:"selection-label"})(H.prototype,"selectionLabel");c({attribute:"sticky-header",mode:"boolean"})(H.prototype,"stickyHeader");c({mode:"boolean"})(H.prototype,"busy");c({mode:"boolean"})(H.prototype,"virtualize");c({attribute:"show-filter",mode:"boolean"})(H.prototype,"showFilter");c(H.prototype,"density");c({attribute:"focus-mode"})(H.prototype,"focusMode");c({attribute:"sort-mode"})(H.prototype,"sortMode");f(H.prototype,"columns");f(H.prototype,"columnWidths");f(H.prototype,"rows");f(H.prototype,"sort");f(H.prototype,"filterState");f(H.prototype,"selectedRowIds");f(H.prototype,"presentedColumns");f(H.prototype,"renderedColumns");f(H.prototype,"horizontalPaddingStart");f(H.prototype,"horizontalPaddingEnd");f(H.prototype,"presentedRows");f(H.prototype,"renderedRows");f(H.prototype,"activeCell");f(H.prototype,"cellSelection");f(H.prototype,"editingCell");f(H.prototype,"editingValue");f(H.prototype,"editingError");f(H.prototype,"editAnnouncement");f(H.prototype,"fillPreview");f(H.prototype,"fillAnnouncement");f(H.prototype,"estimatedRowHeight");f(H.prototype,"overscanCount");f(H.prototype,"virtualPaddingStart");f(H.prototype,"virtualPaddingEnd");f(H.prototype,"virtualTotalSize");f(H.prototype,"hasToolbarSlotContent");f(H.prototype,"headerFocusColumnId");f(H.prototype,"headerFocusSelection");f(H.prototype,"hostAriaLabel");f(H.prototype,"focusedSelectionRowId");f(H.prototype,"rowModeFocusRowId");f(H.prototype,"rowModeFocusColumnId");f(H.prototype,"rowModeMountedRowId");f(H.prototype,"rovingCellMounted");var lp={name:"violet-data-grid",template:_u,styles:au,shadowOptions:{delegatesFocus:!0}};var Ar=Symbol("ownedPreviewUrl");function Io(t){let e=new Set,i=[];return t.forEach((o,r)=>{if(!o||typeof o!="object")return;let n=o,s=String(n.label??n.name??"").trim();if(!s)return;let a=String(n.id??s??`attachment-${r+1}`).trim()||`attachment-${r+1}`;if(e.has(a))return;let l=typeof n.previewSrc=="string"?n.previewSrc.trim():"",d=typeof n.meta=="string"?n.meta:"",h=up(n);e.add(a),i.push({id:a,label:s,kind:n.kind==="image"?"image":"document",...l?{previewSrc:l}:{},...d?{meta:d}:{},...h&&h===l?{[Ar]:h}:{}})}),i}function Vn(t){if(Array.isArray(t))return Io(t);if(typeof t!="string")return[];let e=t.trim();if(!e)return[];try{let i=JSON.parse(e);if(Array.isArray(i))return Io(i)}catch{}return[]}function On(t){return JSON.stringify(Io(t).map(e=>{if(!Pn(e))return e;let{previewSrc:i,...o}=e;return o}))}function cp(t){return t.map(e=>{let i=e.type.startsWith("image/")?"image":"document",o=i==="image"?URL.createObjectURL(e):"";return{id:`${e.name}:${e.size}:${e.lastModified}`,label:e.name,kind:i,previewSrc:o,meta:`${e.type||"File"} \xB7 ${Iy(e.size)}`,...o?{[Ar]:o}:{}}})}function Ra(t){return t.kind==="image"&&!!t.previewSrc}function Pn(t){return up(t)}function dp(t){let e=t,i=e[Ar];i&&(e.previewSrc===i&&delete e.previewSrc,delete e[Ar])}function Iy(t){return!Number.isFinite(t)||t<=0?"0 B":t<1024?`${t} B`:t<1024*1024?`${Math.round(t/1024)} KB`:`${(t/(1024*1024)).toFixed(1)} MB`}function up(t){if(!t||typeof t!="object")return;let e=t[Ar];return typeof e=="string"&&e.trim()?e:void 0}var $y=0,hp=2;function Ln(t){return t.kind==="image"&&!Ra(t)}var Ay=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_text-primary);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_size-font-md:var(--violet-type-body-size,14px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

:host([disabled]){
opacity:0.7;
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.trigger{
display:inline-flex;
align-items:center;
justify-content:flex-start;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding:0;
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:start;
cursor:pointer;
}

.trigger:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
border-radius:var(--_radius-md);
}

.trigger:disabled{
cursor:not-allowed;
}

.selection{
display:inline-flex;
align-items:center;
gap:0.5rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.25rem 0.5625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:0.8125rem;
font-weight:400;
line-height:1.15;
}

.selection[data-empty="true"]{
background:var(--_surface-subtle);
border-color:color-mix(in srgb,var(--_border-subtle) 85%,transparent);
color:var(--_text-secondary);
}

.preview-stack{
display:inline-flex;
align-items:center;
gap:0.25rem;
min-inline-size:0;
max-inline-size:100%;
overflow:hidden;
}

violet-image.preview-thumb{
inline-size:1.625rem;
block-size:1.625rem;
flex:0 0 auto;
}

.preview-thumb-fallback{
inline-size:1.625rem;
block-size:1.625rem;
}

.file-chip,
.overflow-chip{
display:inline-flex;
align-items:center;
gap:0.3125rem;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.625rem;
border:1px solid color-mix(in srgb,var(--_border-subtle) 80%,transparent);
border-radius:999px;
background:color-mix(in srgb,var(--_surface-subtle) 82%,white);
color:var(--_text-primary);
box-sizing:border-box;
white-space:nowrap;
}

.overflow-chip{
color:var(--_text-secondary);
}

.chip-label,
.placeholder,
.summary{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

violet-icon.file-icon{
--violet-icon-size:0.875rem;
color:var(--_text-secondary);
flex:0 0 auto;
}

.preview-thumb-fallback,
.row-thumb-fallback{
display:inline-flex;
align-items:center;
justify-content:center;
flex:0 0 auto;
border-radius:calc(var(--_radius-md) - 2px);
background:color-mix(in srgb,var(--_surface-subtle) 90%,white);
color:var(--_text-secondary);
}

violet-icon.preview-icon{
--violet-icon-size:0.9375rem;
flex:0 0 auto;
}

.caret{
inline-size:0.375rem;
block-size:0.375rem;
flex:0 0 auto;
margin-inline-start:0.0625rem;

border-right:1.25px solid currentColor;
border-bottom:1.25px solid currentColor;
transform:translateY(-2.5px) rotate(45deg);
opacity:0.78;
}

.panel{
position:fixed;
inset:unset;
margin:0;
box-sizing:border-box;
z-index:var(--_layer-popover);
display:none;
gap:0.625rem;
inline-size:min(22rem,calc(100vw - 16px));
max-block-size:calc(100vh - 16px);
overflow:auto;
min-inline-size:0;
padding:0.625rem;
border:1px solid color-mix(in srgb,var(--_border-strong) 50%,transparent);
border-radius:var(--_radius-md);
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
color:var(--_text-primary);
}

.panel:popover-open{
display:grid;
}

@media (forced-colors:active){
.trigger:focus-visible,
.panel:focus-visible{
outline:2px solid Highlight;
}

.panel{
border-color:CanvasText;
}
}

.selection-summary{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
line-height:1.2;
padding-inline:0.125rem;
}

.attachment-list{
display:grid;
gap:0.5rem;
min-inline-size:0;
}

.attachment-row{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:0.625rem;
padding:0.5rem;
border:1px solid color-mix(in srgb,var(--_border-subtle) 88%,transparent);
border-radius:calc(var(--_radius-md) - 2px);
background:color-mix(in srgb,var(--_surface-subtle) 42%,var(--_surface-page));
}

.attachment-preview{
inline-size:2rem;
block-size:2rem;
display:inline-flex;
align-items:center;
justify-content:center;
flex:0 0 auto;
border-radius:calc(var(--_radius-md) - 2px);
background:color-mix(in srgb,var(--_surface-subtle) 90%,white);
overflow:hidden;
}

violet-image.row-thumb{
inline-size:2rem;
block-size:2rem;
}

.row-thumb-fallback{
inline-size:2rem;
block-size:2rem;
}

.attachment-copy{
display:grid;
gap:2px;
min-inline-size:0;
}

.attachment-label{
margin:0;
color:var(--_text-primary);
font-size:var(--_size-font-md);
line-height:1.25;
font-weight:500;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.attachment-meta{
margin:0;
color:var(--_text-muted);
font-size:var(--_size-font-sm);
line-height:1.25;
}

.remove-button{
align-self:center;
}

.add-upload{
min-inline-size:0;
}

.add-upload::part(label),
.add-upload::part(selection),
.add-upload::part(supporting-text),
.add-upload::part(error-message),
.add-upload::part(button-copy){
display:none;
}

.add-upload::part(surface){
padding:0;
border:none;
background:transparent;
box-shadow:none;
}

.add-upload::part(button-layout){
min-block-size:auto;
}

.empty{
padding:0.25rem 0.125rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
}
`,Ry=u`
    <div class="root" part="base">
        <span id="trigger-label" hidden>${t=>t.triggerLabel}</span>
        <button
            class="trigger"
            type="button"
            part="trigger"
            ?disabled="${t=>t.disabled}"
            aria-labelledby="${t=>t.triggerLabelledBy}"
            aria-haspopup="dialog"
            aria-controls="${t=>t.panelId}"
            aria-expanded="${t=>String(t.open)}"
            @click="${t=>(t.handleTriggerClick(),!0)}"
        >
            <span class="selection" id="trigger-value" part="selection" data-empty="${t=>String(t.attachments.length===0)}">
                <span class="preview-stack">
                    ${v(t=>t.attachments.length===0,u`
                            <span class="placeholder">${t=>t.placeholder||"Add attachments"}</span>
                        `)}
                    ${B(t=>t.visibleAttachments,u`
                            ${v((t,e)=>e.parent.isImageItem(t),u`
                                    <violet-image
                                        class="preview-thumb"
                                        decorative
                                        shape="rounded"
                                        ratio="square"
                                        fit="cover"
                                        src="${t=>t.previewSrc??""}"
                                        alt="${t=>t.label}"
                                    >
                                        <violet-icon slot="fallback" class="preview-icon" icon="system/document" decorative></violet-icon>
                                    </violet-image>
                                `)}
                            ${v(t=>Ln(t),u`
                                    <span class="preview-thumb-fallback" aria-hidden="true">
                                        <violet-icon class="preview-icon" icon="system/document" decorative></violet-icon>
                                    </span>
                                `)}
                            ${v((t,e)=>!e.parent.isImageItem(t)&&!Ln(t),u`
                                    <span class="file-chip">
                                        <violet-icon class="file-icon" icon="system/document" decorative></violet-icon>
                                        <span class="chip-label">${t=>t.label}</span>
                                    </span>
                                `)}
                        `)}
                    ${v(t=>t.overflowCount>0,u`
                            <span class="overflow-chip" part="overflow-pill">+${t=>t.overflowCount}</span>
                        `)}
                </span>
                ${v(t=>t.attachments.length>0,u`
                        <span class="summary">${t=>t.selectionLabel}</span>
                    `)}
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${v(t=>t.open,u`
                <div
                    class="panel"
                    id="${t=>t.panelId}"
                    part="panel"
                    popover="manual"
                    role="dialog"
                    tabindex="-1"
                    aria-label="${t=>t.getAttribute("aria-label")||t.placeholder||"Attachments"}"
                    @toggle="${(t,e)=>(t.handlePanelToggle(e.event),!0)}"
                    @keydown="${(t,e)=>(t.handlePanelKeydown(e.event),!0)}"
                >
                    <div class="selection-summary" part="selection-summary">${t=>t.selectionSummary}</div>
                    ${v(t=>t.attachments.length>0,u`
                            <div class="attachment-list" part="attachment-list">
                                ${B(t=>t.attachments,u`
                                        <div class="attachment-row" part="attachment-row">
                                            <span class="attachment-preview">
                                                ${v((t,e)=>e.parent.isImageItem(t),u`
                                                        <violet-image
                                                            class="row-thumb"
                                                            decorative
                                                            shape="rounded"
                                                            ratio="square"
                                                            fit="cover"
                                                            src="${t=>t.previewSrc??""}"
                                                            alt="${t=>t.label}"
                                                        ></violet-image>
                                                    `)}
                                                ${v(t=>Ln(t),u`
                                                        <span class="row-thumb-fallback" aria-hidden="true">
                                                            <violet-icon class="preview-icon" icon="system/document" decorative></violet-icon>
                                                        </span>
                                                    `)}
                                                ${v((t,e)=>!e.parent.isImageItem(t)&&!Ln(t),u`
                                                        <violet-icon class="file-icon" icon="system/document" decorative></violet-icon>
                                                    `)}
                                            </span>
                                            <div class="attachment-copy">
                                                <p class="attachment-label" title="${t=>t.label}">${t=>t.label}</p>
                                                <p class="attachment-meta">${t=>t.meta||"Attachment"}</p>
                                            </div>
                                            ${v((t,e)=>!e.parent.readonly,u`
                                                    <violet-icon-button
                                                        class="remove-button"
                                                        part="remove-button"
                                                        appearance="transparent"
                                                        label="${t=>`Remove ${t.label}`}"
                                                        ?disabled="${(t,e)=>e.parent.disabled}"
                                                        @click="${(t,e)=>(e.parent.removeAttachmentById(t.id),!0)}"
                                                    >
                                                        <violet-icon icon="system/dismiss" decorative></violet-icon>
                                                    </violet-icon-button>
                                                `)}
                                        </div>
                                    `)}
                            </div>
                        `)}
                    ${v(t=>t.attachments.length===0,u`
                            <div class="empty" part="empty-state">No attachments yet</div>
                        `)}
                    ${v(t=>!t.readonly,u`
                            <violet-file-upload
                                class="add-upload"
                                part="add-control"
                                appearance="button"
                                size="compact"
                                multiple
                                ?disabled="${t=>t.disabled}"
                                @input="${(t,e)=>(e.event.stopPropagation(),!0)}"
                                @change="${(t,e)=>(t.handleUploadChange(e.event),!0)}"
                            ></violet-file-upload>
                        `)}
                </div>
            `)}
    </div>
`,ni=class extends b{#e=++$y;#t="[]";#o=new Set;#i=!1;#r=0;#n=null;#s=[];#a=()=>this.positionPanel();#c=e=>{let i=e.relatedTarget;i&&i!==this&&!this.shadowRoot?.contains(i)&&this.close(!0)};#l=e=>{!this.open||e.composedPath().includes(this)||this.close(!0)};constructor(){super(),this.placeholder="",this.disabled=!1,this.readonly=!1,this.attachments=[],this.open=!1}connectedCallback(){super.connectedCallback(),this.addEventListener("focusout",this.#c),this.ownerDocument.addEventListener("pointerdown",this.#l,!0)}disconnectedCallback(){this.ownerDocument.removeEventListener("pointerdown",this.#l,!0),this.removeEventListener("focusout",this.#c),this.close(!1),super.disconnectedCallback(),this.attachments.forEach(dp),this.releaseAllOwnedPreviewUrls()}get value(){return On(this.attachments)}set value(e){let i=Vn(e);On(i)!==this.value&&this.setAttachments(i)}get triggerLabel(){return this.getAttribute("aria-label")||this.placeholder||"Edit attachments"}get triggerLabelledBy(){return this.attachments.length===0&&this.triggerLabel===(this.placeholder||"Add attachments")?"trigger-value":"trigger-label trigger-value"}get panelId(){return`${this.localName}-panel-${this.#e}`}get visibleAttachments(){return this.attachments.slice(0,hp)}get overflowCount(){return Math.max(0,this.attachments.length-hp)}get selectionLabel(){return this.attachments.length===0?this.placeholder||"Add attachments":this.attachments.length===1?this.attachments[0]?.label??"1 attachment":`${this.attachments[0]?.label??`${this.attachments.length} attachments`} +${this.attachments.length-1}`}get selectionSummary(){return this.attachments.length===0?"No attachments":`${this.attachments.length} attachment${this.attachments.length===1?"":"s"}`}attachmentsChanged(e,i){this.#i||this.syncOwnedPreviewUrls(e??[],i??[])}handleTriggerClick(){if(this.disabled)return;if(this.open){this.close(!0),this.focusTrigger();return}this.#t=this.value,this.open=!0;let e=++this.#r;V.next().then(()=>{if(!this.open||!this.$fastController.isConnected||e!==this.#r)return;let i=this.panelElement();i&&(i.showPopover(),this.startPanelTracking(),this.positionPanel(),this.#n=requestAnimationFrame(()=>{this.#n=null,this.open&&this.$fastController.isConnected&&e===this.#r&&i.focus({preventScroll:!0})}))})}disabledChanged(){this.disabled&&this.close(!0)}handlePanelToggle(e){e.newState==="closed"&&e.currentTarget===this.panelElement()&&!this.panelElement()?.matches(":popover-open")&&this.close(!0)}handlePanelKeydown(e){e.stopPropagation(),!(e.isComposing||e.keyCode===229||e.key!=="Escape")&&(e.preventDefault(),this.close(!0),this.focusTrigger())}handleUploadChange(e){if(e.stopPropagation(),this.disabled||this.readonly)return;let i=e.detail,o=e.currentTarget,r=i?.files??[];r.length!==0&&(this.appendFiles(r),o?.clearFiles())}appendFiles(e){if(this.disabled||this.readonly||e.length===0)return;let i=cp(e);this.appendAttachments(i),this.$emit("upload-request",{files:[...e],attachments:Vn(On(i))})}appendAttachments(e){if(this.disabled||this.readonly)return;let i=Io([...this.attachments,...e]);this.syncOwnedPreviewUrls([...this.attachments,...e],i),this.applyAttachments(i,"input")}removeAttachmentById(e){this.disabled||this.readonly||this.applyAttachments(this.attachments.filter(i=>i.id!==e),"input")}isImageItem(e){return Ra(e)}applyAttachments(e,i){this.setAttachments(Io(e)),this.$emit(i,{attachments:[...this.attachments],value:this.value})}close(e){this.#r+=1,this.stopPanelTracking();let i=this.panelElement();if(i?.matches(":popover-open")&&i.hidePopover(),!this.open)return;let o=this.value,r=o!==this.#t;this.open=!1,e&&r&&this.$emit("change",{attachments:Vn(o),value:o})}focusTrigger(){this.#n=requestAnimationFrame(()=>{this.#n=null,!(this.open||this.disabled||!this.$fastController.isConnected)&&this.shadowRoot?.querySelector(".trigger")?.focus()})}panelElement(){return this.shadowRoot?.querySelector(".panel")??null}startPanelTracking(){this.stopPanelTracking();let e=this.getRootNode();for(;e instanceof ShadowRoot;)this.#s.push(e),e=e.host.getRootNode();this.#s.push(this.ownerDocument),this.#s.forEach(i=>{i.addEventListener("scroll",this.#a,!0)}),this.ownerDocument.defaultView?.addEventListener("resize",this.#a)}stopPanelTracking(){this.#s.forEach(e=>{e.removeEventListener("scroll",this.#a,!0)}),this.#s.length=0,this.ownerDocument.defaultView?.removeEventListener("resize",this.#a),this.#n!==null&&(cancelAnimationFrame(this.#n),this.#n=null)}positionPanel(){let e=this.panelElement(),i=this.shadowRoot?.querySelector(".trigger"),o=this.ownerDocument.defaultView;if(!this.open||!e?.matches(":popover-open")||!i||!o)return;let r=i.getBoundingClientRect(),n=e.getBoundingClientRect(),s=8,a=r.bottom+6,l=a+n.height<=o.innerHeight-s?a:r.top-n.height-6;e.style.left=`${Math.max(s,Math.min(r.left,o.innerWidth-n.width-s))}px`,e.style.top=`${Math.max(s,l)}px`}setAttachments(e){this.syncOwnedPreviewUrls(this.attachments,e),this.#i=!0;try{this.attachments=e}finally{this.#i=!1}}syncOwnedPreviewUrls(e,i){let o=new Set(i.map(r=>Pn(r)).filter(r=>!!r));e.map(r=>Pn(r)).filter(r=>!!r).forEach(r=>{o.has(r)||(URL.revokeObjectURL(r),this.#o.delete(r))}),o.forEach(r=>{this.#o.add(r)})}releaseAllOwnedPreviewUrls(){this.#o.forEach(e=>{URL.revokeObjectURL(e)}),this.#o.clear()}};c(ni.prototype,"placeholder");c({mode:"boolean"})(ni.prototype,"disabled");c({mode:"boolean"})(ni.prototype,"readonly");f(ni.prototype,"attachments");f(ni.prototype,"open");var pp={name:"violet-data-grid-attachment-cell",template:Ry,styles:Ay,shadowOptions:{delegatesFocus:!0}};function $o(t,e){let i=e.trim().toLowerCase();return i?t.filter(o=>[o.label,o.value,o.description??"",...o.keywords??[]].join(" ").toLowerCase().includes(i)):t}function Dy(t,e){return t.find(i=>i.value===e)??null}function Ao(t,e){return Dy(t,e)??{label:e,value:e}}function Da(t){let e=Ro(t);return`background:${e.background};color:${e.foreground};border-color:${e.borderColor};`}function Ro(t){if(t.background||t.foreground||t.borderColor)return{background:t.background??"var(--_surface-subtle)",foreground:t.foreground??"var(--_text-primary)",borderColor:t.borderColor??"transparent"};switch(t.tone){case"teal":return{background:"#0b7280",foreground:"#ffffff",borderColor:"transparent"};case"green":return{background:"#176c27",foreground:"#ffffff",borderColor:"transparent"};case"olive":return{background:"#547d46",foreground:"#f5fbf2",borderColor:"transparent"};case"gold":return{background:"#8b6b24",foreground:"#fff7de",borderColor:"transparent"};case"blue":return{background:"#416b89",foreground:"#ffffff",borderColor:"transparent"};case"gray":return{background:"#606672",foreground:"#f6f7fa",borderColor:"transparent"};default:return{background:"color-mix(in srgb, var(--_surface-subtle) 90%, white)",foreground:"var(--_text-primary)",borderColor:"color-mix(in srgb, var(--_border-subtle) 80%, transparent)"}}}function Do(t){let e=new Set,i=[];for(let o of t){let r=String(o??"").trim();!r||e.has(r)||(e.add(r),i.push(r))}return i}function fp(t){if(Array.isArray(t))return Do(t);if(typeof t!="string")return[];let e=t.trim();if(!e)return[];try{let i=JSON.parse(e);if(Array.isArray(i))return Do(i)}catch{}return Do(e.split(/\s*,\s*/u))}function Bn(t){return JSON.stringify(Do(t))}var Fy=0,mp=2,My=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_text-primary);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_radius-sm:var(--violet-radius-inset,4px);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_pill-font-size:var(--violet-data-grid-pill-font-size,0.8125rem);
--_size-font-md:var(--violet-type-body-size,14px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

:host([disabled]){
opacity:0.7;
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.trigger{
display:inline-flex;
align-items:center;
justify-content:flex-start;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding:0;
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:start;
cursor:pointer;
}

.trigger:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
border-radius:var(--_radius-sm);
}

.trigger:disabled{
cursor:not-allowed;
}

.selection{
display:inline-flex;
align-items:center;
gap:0.25rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.25rem 0.5625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:var(--_pill-font-size);
font-weight:400;
line-height:1;
}

.selection[data-empty="true"]{
background:var(--_surface-subtle);
border-color:color-mix(in srgb,var(--_border-subtle) 85%,transparent);
color:var(--_text-secondary);
}

.pills{
display:inline-flex;
align-items:center;
gap:0.25rem;
min-inline-size:0;
max-inline-size:100%;
overflow:hidden;
}

.pill{
display:inline-flex;
align-items:center;
justify-content:center;
gap:0.25rem;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.375rem;
padding-inline:0.625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:var(--_pill-font-size);
font-weight:400;
line-height:1;
}

.pill-label,
.placeholder{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.overflow-pill{
background:color-mix(in srgb,var(--_surface-subtle) 88%,white);
border-color:color-mix(in srgb,var(--_border-subtle) 80%,transparent);
color:var(--_text-secondary);
}

.caret{
inline-size:0.375rem;
block-size:0.375rem;
flex:0 0 auto;
margin-inline-start:0.0625rem;

border-right:1.25px solid currentColor;
border-bottom:1.25px solid currentColor;
transform:translateY(-2.5px) rotate(45deg);
opacity:0.78;
}

.panel{
position:fixed;
inset:unset;
margin:0;
box-sizing:border-box;
max-inline-size:calc(100vw - 16px);
max-block-size:calc(100vh - 16px);
overflow:auto;
z-index:var(--_layer-popover);
display:grid;
gap:0.5rem;
inline-size:min(18rem,max(14rem,100%));
min-inline-size:0;
padding:0.5rem;
border:1px solid color-mix(in srgb,var(--_border-strong) 50%,transparent);
border-radius:var(--_radius-md);
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
}

.search{
inline-size:100%;
min-inline-size:0;
padding:0.5rem 0.625rem;
border:1px solid var(--_field-border);
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_field-background);
color:var(--_field-text);
font:inherit;
font-size:var(--_size-font-md);
outline:none;
box-sizing:border-box;
}

.search:hover{
border-color:var(--_field-border-hover);
}

.search:focus-visible{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

.selection-summary{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
line-height:1.2;
padding-inline:0.125rem;
}

.listbox{
--violet-listbox-min-inline-size:100%;
--violet-listbox-max-block-size:12rem;
--violet-listbox-padding:0.25rem;
}

.option-swatch{
inline-size:0.625rem;
block-size:0.625rem;
border-radius:999px;
border:1px solid color-mix(in srgb,var(--_border-subtle) 75%,transparent);
box-sizing:border-box;
}

.option-check{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
font-weight:700;
line-height:1;
}

.empty{
padding:0.5rem 0.25rem 0.25rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
}
`,Vy=u`
    <div class="root" part="base">
        <span id="trigger-label" hidden>${t=>t.triggerLabel}</span>
        <button
            class="trigger"
            type="button"
            part="trigger"
            ?disabled="${t=>t.disabled}"
            aria-labelledby="${t=>t.triggerLabelledBy}"
            aria-haspopup="listbox"
            aria-controls="${t=>t.panelId}"
            aria-expanded="${t=>String(t.open)}"
            @click="${t=>(t.handleTriggerClick(),!0)}"
            @keydown="${(t,e)=>(t.handleTriggerKeydown(e.event),!0)}"
        >
            <span class="selection" id="trigger-value" part="selection" data-empty="${t=>String(t.selectedValues.length===0)}">
                <span class="pills">
                    ${v(t=>t.selectedValues.length===0,u`
                            <span class="placeholder">${t=>t.placeholder||"Add options"}</span>
                        `)}
                    ${B(t=>t.visibleSelectedEntries,u`
                            <span class="pill" part="pill" style="${(t,e)=>e.parent.pillStyleForValue(t.value)}">
                                <span class="pill-label">${t=>t.label}</span>
                            </span>
                        `)}
                    ${v(t=>t.overflowCount>0,u`
                            <span class="pill overflow-pill" part="overflow-pill">+${t=>t.overflowCount}</span>
                        `)}
                </span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${v(t=>t.open,u`
                <div class="panel" id="${t=>t.panelId}" part="panel" popover="manual"
                    @toggle="${(t,e)=>(t.handlePanelToggle(e.event),!0)}">
                    <input
                        class="search"
                        part="search"
                        type="search"
                        placeholder="Find options"
                        aria-label="Find options"
                        aria-controls="${t=>t.listboxId}"
                        :value="${t=>t.filterQuery}"
                        @input="${(t,e)=>(t.handleSearchInput(e.event),!0)}"
                        @keydown="${(t,e)=>(t.handleSearchKeydown(e.event),!0)}"
                    />
                    <div class="selection-summary" part="selection-summary" role="status">${t=>t.selectionSummary}</div>
                            <violet-listbox
                                id="${t=>t.listboxId}"
                                class="listbox"
                                part="listbox"
                                multiple
                                ?disabled="${t=>t.disabled}"
                                aria-label="${t=>t.getAttribute("aria-label")||t.placeholder||"Options"}"
                                :selectedValues="${t=>t.selectedValues}"
                                @input="${(t,e)=>(t.handleListboxInput(e.event),!0)}"
                                @change="${(t,e)=>(t.handleListboxChange(e.event),!0)}"
                                @keydown="${(t,e)=>(t.handleListboxKeydown(e.event),!0)}"
                            >
                                ${B(t=>t.filteredOptions,u`
                                        <violet-option value="${t=>t.value}" label="${t=>t.label}">
                                            <span
                                                slot="before"
                                                class="option-swatch"
                                                style="${(t,e)=>e.parent.optionSwatchStyle(t)}"
                                            ></span>
                                            <span
                                                slot="after"
                                                class="option-check"
                                                ?hidden="${(t,e)=>!e.parent.isSelected(t.value)}"
                                            >Selected</span>
                                            ${t=>t.label}
                                        </violet-option>
                                    `)}
                            </violet-listbox>
                    ${v(t=>t.filteredOptions.length===0,u`
                            <div class="empty" part="empty-state" role="status">No matching options</div>
                        `)}
                </div>
            `)}
    </div>
`,Mt=class extends b{#e=++Fy;#t="[]";#o=null;#i=0;#r=null;#n=null;#s=e=>{let i=this.panelElement();i&&!e.composedPath().includes(i)&&this.positionPanel()};#a=e=>{let i=e.relatedTarget;i&&(i===this||this.shadowRoot?.contains(i))||!i&&this.#n!==null||this.close(!0)};#c=e=>{if(e.pointerId!==this.#n)return;this.#n=null;let i=this.listboxElement();if(!this.open||!i||!this.$fastController.isConnected)return;let o=e.composedPath();if(e.type==="pointerup"&&o.includes(i)){let n=i.options.find(s=>o.includes(s));n&&!n.isDisabled&&(i.activeValue=n.value),i.shadowRoot?.querySelector('[role="listbox"]')?.focus();return}this.getRootNode().activeElement!==this&&this.close(!0)};#l=e=>{let i=this.listboxElement();i&&(e.isComposing||e.keyCode===229||e.key==="Tab")&&e.composedPath().includes(i)&&e.stopPropagation()};#u=e=>{if(!this.open)return;let i=e.composedPath();if(i.includes(this)){let o=this.listboxElement();e.button===0&&o&&!this.disabled&&i.includes(o)&&(this.#n=e.pointerId);return}this.close(!0)};constructor(){super(),this.placeholder="",this.disabled=!1,this.selectedValues=[],this.options=[],this.open=!1,this.filterQuery=""}connectedCallback(){super.connectedCallback(),this.addEventListener("focusout",this.#a),this.addEventListener("keydown",this.#l,!0),this.ownerDocument.addEventListener("pointerdown",this.#u,!0),this.ownerDocument.addEventListener("pointerup",this.#c,!0),this.ownerDocument.addEventListener("pointercancel",this.#c,!0)}disconnectedCallback(){this.close(!1),this.removeViewportListeners(),this.#i+=1,this.removeEventListener("focusout",this.#a),this.removeEventListener("keydown",this.#l,!0),this.ownerDocument.removeEventListener("pointerdown",this.#u,!0),this.ownerDocument.removeEventListener("pointerup",this.#c,!0),this.ownerDocument.removeEventListener("pointercancel",this.#c,!0),super.disconnectedCallback()}get value(){return Bn(this.selectedValues)}set value(e){this.syncSelectionFromValue(e)}get triggerLabel(){return this.getAttribute("aria-label")||this.placeholder||"Select options"}get triggerLabelledBy(){return this.selectedValues.length===0&&this.triggerLabel===(this.placeholder||"Add options")?"trigger-value":"trigger-label trigger-value"}get panelId(){return`${this.localName}-panel-${this.#e}`}get listboxId(){return`${this.panelId}-listbox`}disabledChanged(){this.disabled&&this.open&&this.close(!0)}handlePanelToggle(e){let i=this.panelElement();e.newState==="closed"&&i&&!i.matches(":popover-open")&&this.close(!0)}filterQueryChanged(){V.next().then(()=>this.positionPanel())}get selectedEntries(){return this.selectedValues.map(e=>{let i=Ao(this.options,e);return{label:i.label,option:i.value===e?i:null,value:e}})}get visibleSelectedEntries(){return this.selectedEntries.slice(0,mp)}get overflowCount(){return Math.max(0,this.selectedValues.length-mp)}get selectionSummary(){return this.selectedValues.length===0?"No options selected":`${this.selectedValues.length} option${this.selectedValues.length===1?"":"s"} selected`}get filteredOptions(){return $o(this.options,this.filterQuery)}handleTriggerClick(){if(!this.disabled){if(this.open){this.close(!0),this.focusTrigger();return}this.openPanel("search")}}handleTriggerKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key===" "||e.key==="Enter"){e.preventDefault(),e.stopPropagation(),this.open?this.close(!0):this.openPanel("search");return}(e.key==="ArrowDown"||e.key==="ArrowUp")&&(e.preventDefault(),e.stopPropagation(),this.openPanel(e.key==="ArrowUp"?"last":"listbox"))}}handleSearchInput(e){e.stopPropagation();let i=e.target;this.filterQuery=i?.value??""}handleSearchKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key==="Escape"){e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger();return}if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault(),e.stopPropagation(),this.focusListboxControl(e.key==="ArrowUp");return}e.key==="Backspace"&&!this.filterQuery&&this.selectedValues.length>0&&(e.preventDefault(),e.stopPropagation(),this.applySelection(this.selectedValues.slice(0,-1),"input"))}}handleListboxInput(e){if(e.stopPropagation(),this.disabled)return;let i=e.detail,o=new Set(this.filteredOptions.map(n=>n.value)),r=this.selectedValues.filter(n=>!o.has(n));this.applySelection([...r,...i?.selectedValues??[]],"input")}handleListboxChange(e){e.stopPropagation()}handleListboxKeydown(e){e.isComposing||e.keyCode===229||e.key==="Escape"&&(e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger())}toggleValue(e){if(this.disabled)return;let i=new Set(this.selectedValues);i.has(e)?i.delete(e):i.add(e),this.applySelection(this.orderedSelectedValues(i),"input")}toggleOption(e){this.toggleValue(e)}isSelected(e){return this.selectedValues.includes(e)}pillStyleForValue(e){let i=this.options.find(o=>o.value===e)??null;return this.optionStyle(i)}optionSwatchStyle(e){return`background:${Ro(e).background};`}syncSelectionFromValue(e){let i=fp(e);i.length===this.selectedValues.length&&i.every((o,r)=>o===this.selectedValues[r])||(this.selectedValues=i)}applySelection(e,i){this.selectedValues=this.orderedSelectedValues(new Set(Do(e))),this.$emit(i,{value:this.value,selectedValues:[...this.selectedValues]})}orderedSelectedValues(e){let i=this.options.filter(r=>e.has(r.value)).map(r=>r.value),o=[...e].filter(r=>!this.options.some(n=>n.value===r));return[...i,...o]}optionStyle(e){return e?Da(e):Da({label:"",value:""})}close(e){if(this.#n=null,!this.open)return;this.#i+=1;let i=Bn(this.selectedValues),o=i!==this.#t;this.#o=null,this.open=!1;let r=this.panelElement();r?.matches(":popover-open")&&r.hidePopover(),this.removeViewportListeners(),this.filterQuery="",e&&o&&this.$emit("change",{value:i,selectedValues:[...this.selectedValues]})}openPanel(e){if(this.disabled)return;this.#i+=1,this.open||(this.#t=Bn(this.selectedValues)),this.#o=e,this.open=!0;let i=this.getRootNode();this.#r=i instanceof ShadowRoot?i:null,this.#r?.addEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.addEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.addEventListener("resize",this.#s),this.queueOpenFocus()}queueOpenFocus(){let e=this.#i,i=this.#o;this.#o=null,i&&V.next().then(()=>{e!==this.#i||!this.open||!this.$fastController.isConnected||requestAnimationFrame(()=>{if(e!==this.#i||!this.open||!this.$fastController.isConnected)return;let o=this.panelElement();if(o&&!o.matches(":popover-open")&&o.showPopover(),this.positionPanel(),i!=="search"&&this.filteredOptions.length>0){this.focusListboxControl(i==="last");return}this.focusSearch(!0)})})}focusTrigger(){this.triggerElement()?.focus()}removeViewportListeners(){this.#r?.removeEventListener("scroll",this.#s,!0),this.#r=null,this.ownerDocument.defaultView?.removeEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.removeEventListener("resize",this.#s)}panelElement(){return this.shadowRoot?.querySelector(".panel")??null}positionPanel(){let e=this.panelElement(),i=this.triggerElement(),o=this.ownerDocument.defaultView;if(!this.open||!e?.matches(":popover-open")||!i||!o)return;let r=i.getBoundingClientRect(),n=8,s=6;e.style.inlineSize=`${Math.min(Math.max(r.width,288),o.innerWidth-n*2)}px`;let a=e.getBoundingClientRect(),l=Math.max(n,Math.min(r.left,o.innerWidth-a.width-n)),d=r.bottom+s,h=d+a.height<=o.innerHeight-n?d:r.top-a.height-s;e.style.left=`${l}px`,e.style.top=`${Math.max(n,Math.min(h,o.innerHeight-a.height-n))}px`}focusSearch(e=!1){let i=this.searchElement();i?.focus(),e&&i?.select()}focusListboxControl(e=!1){let i=this.listboxElement(),o=i?.shadowRoot?.querySelector('[role="listbox"]');i&&this.filteredOptions.length>0&&(i.activeValue=(e?this.filteredOptions.at(-1):this.filteredOptions[0])?.value??""),o?.focus()}triggerElement(){return this.shadowRoot?.querySelector(".trigger")}searchElement(){return this.shadowRoot?.querySelector(".search")}listboxElement(){return this.shadowRoot?.querySelector("violet-listbox")??null}};c(Mt.prototype,"placeholder");c({mode:"boolean"})(Mt.prototype,"disabled");f(Mt.prototype,"selectedValues");f(Mt.prototype,"options");f(Mt.prototype,"open");f(Mt.prototype,"filterQuery");var vp={name:"violet-data-grid-multi-picker",template:Vy,styles:My,shadowOptions:{delegatesFocus:!0}};function Fo(t){let e=new Set,i=[];for(let o of t){let r=String(o??"").trim();!r||e.has(r)||(e.add(r),i.push(r))}return i}function gp(t){if(Array.isArray(t))return Fo(t);if(typeof t!="string")return[];let e=t.trim();if(!e)return[];try{let i=JSON.parse(e);if(Array.isArray(i))return Fo(i)}catch{}return Fo(e.split(/\s*,\s*/u))}function Nn(t){return JSON.stringify(Fo(t))}var Oy=0,bp=3,Py=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_text-primary);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_size-font-md:var(--violet-type-body-size,14px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

:host([disabled]){
opacity:0.7;
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.trigger{
display:inline-flex;
align-items:center;
justify-content:flex-start;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding:0;
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:start;
cursor:pointer;
}

.trigger:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
border-radius:var(--_radius-md);
}

.trigger:disabled{
cursor:not-allowed;
}

.selection{
display:inline-flex;
align-items:center;
gap:0.5rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.25rem 0.5625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:0.8125rem;
font-weight:400;
line-height:1;
}

.selection[data-empty="true"]{
background:var(--_surface-subtle);
border-color:color-mix(in srgb,var(--_border-subtle) 85%,transparent);
color:var(--_text-secondary);
}

.summary{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.persona-stack{
display:inline-flex;
align-items:center;
min-inline-size:0;
flex:0 0 auto;
}

.stack-item{
display:inline-flex;
align-items:center;
justify-content:center;
margin-inline-start:-0.375rem;
border-radius:999px;
background:var(--_surface-page);
}

.stack-item:first-child{
margin-inline-start:0;
}

.stack-overflow{
display:inline-flex;
align-items:center;
justify-content:center;
min-inline-size:1.5rem;
min-block-size:1.5rem;
margin-inline-start:-0.375rem;
padding-inline:0.375rem;
border:1px solid color-mix(in srgb,var(--_border-subtle) 80%,transparent);
border-radius:999px;
background:color-mix(in srgb,var(--_surface-subtle) 88%,white);
color:var(--_text-secondary);
font-size:0.75rem;
line-height:1;
}

violet-persona.stack-persona,
violet-persona.option-persona{
--violet-persona-size:1.5rem;
--violet-persona-font-size:0.625rem;
}

violet-persona.option-persona{
--violet-persona-size:1.75rem;
--violet-persona-font-size:0.75rem;
}

.caret{
inline-size:0.375rem;
block-size:0.375rem;
flex:0 0 auto;
margin-inline-start:0.0625rem;

border-right:1.25px solid currentColor;
border-bottom:1.25px solid currentColor;
transform:translateY(-2.5px) rotate(45deg);
opacity:0.78;
}

.panel{
position:fixed;
inset:unset;
margin:0;
box-sizing:border-box;
z-index:var(--_layer-popover);
display:none;
gap:0.5rem;
inline-size:min(20rem,calc(100vw - 16px));
max-block-size:calc(100vh - 16px);
overflow:auto;
min-inline-size:0;
padding:0.5rem;
border:1px solid color-mix(in srgb,var(--_border-strong) 50%,transparent);
border-radius:var(--_radius-md);
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
color:var(--_text-primary);
}

.panel:popover-open{
display:grid;
}

@media (forced-colors:active){
.trigger:focus-visible,
.search:focus-visible{
outline:2px solid Highlight;
}

.panel{
border-color:CanvasText;
}
}

.search{
inline-size:100%;
min-inline-size:0;
padding:0.5rem 0.625rem;
border:1px solid var(--_field-border);
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_field-background);
color:var(--_field-text);
font:inherit;
font-size:var(--_size-font-md);
outline:none;
box-sizing:border-box;
}

.search:hover{
border-color:var(--_field-border-hover);
}

.search:focus-visible{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

.selection-summary{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
line-height:1.2;
padding-inline:0.125rem;
}

.listbox{
--violet-listbox-min-inline-size:100%;
--violet-listbox-max-block-size:13rem;
--violet-listbox-padding:0.25rem;
}

.option-check{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
font-weight:700;
line-height:1;
}

.empty{
padding:0.5rem 0.25rem 0.25rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
}
`,Ly=u`
    <div class="root" part="base" @keydown="${(t,e)=>(t.handlePanelKeydown(e.event),!0)}">
        <span id="trigger-label" hidden>${t=>t.triggerLabel}</span>
        <button
            class="trigger"
            type="button"
            part="trigger"
            ?disabled="${t=>t.disabled}"
            aria-labelledby="${t=>t.triggerLabelledBy}"
            aria-haspopup="dialog"
            aria-controls="${t=>t.panelId}"
            aria-expanded="${t=>String(t.open)}"
            @click="${t=>(t.handleTriggerClick(),!0)}"
            @keydown="${(t,e)=>(t.handleTriggerKeydown(e.event),!0)}"
        >
            <span class="selection" id="trigger-value" part="selection" data-empty="${t=>String(t.selectedValues.length===0)}">
                ${v(t=>t.selectedValues.length>0,u`
                        <span class="persona-stack">
                            ${B(t=>t.visibleSelectedEntries,u`
                                    <span class="stack-item">
                                        <violet-persona
                                            class="stack-persona"
                                            decorative
                                            size="xs"
                                            label="${t=>t.option?.label??t.label}"
                                            initials="${t=>t.option?.initials??""}"
                                            src="${t=>t.option?.src??""}"
                                        ></violet-persona>
                                    </span>
                                `)}
                            ${v(t=>t.overflowCount>0,u`
                                    <span class="stack-overflow" part="overflow-pill">+${t=>t.overflowCount}</span>
                                `)}
                        </span>
                    `)}
                <span class="summary">${t=>t.selectionLabel}</span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${v(t=>t.open,u`
                <div
                    class="panel"
                    id="${t=>t.panelId}"
                    part="panel"
                    popover="manual"
                    role="dialog"
                    aria-label="${t=>t.getAttribute("aria-label")||t.placeholder||"Assign people"}"
                    @toggle="${(t,e)=>(t.handlePanelToggle(e.event),!0)}"
                >
                    <input
                        class="search"
                        part="search"
                        type="search"
                        placeholder="Find people"
                        aria-label="Find people"
                        :value="${t=>t.filterQuery}"
                        @input="${(t,e)=>(t.handleSearchInput(e.event),!0)}"
                        @keydown="${(t,e)=>(t.handleSearchKeydown(e.event),!0)}"
                    />
                    <div class="selection-summary" part="selection-summary">${t=>t.selectionSummary}</div>
                    ${v(t=>t.filteredOptions.length>0,u`
                            <violet-listbox
                                class="listbox"
                                part="listbox"
                                ?multiple="${t=>t.multiple}"
                                ?disabled="${t=>t.disabled}"
                                aria-label="${t=>t.getAttribute("aria-label")||t.placeholder||"People"}"
                                :value="${t=>t.selectedValues[0]??""}"
                                :selectedValues="${t=>t.selectedValues}"
                                @input="${(t,e)=>(t.handleListboxInput(e.event),!0)}"
                                @change="${(t,e)=>(t.handleListboxChange(e.event),!0)}"
                                @keydown="${(t,e)=>(t.handleListboxKeydown(e.event),!0)}"
                            >
                                ${B(t=>t.filteredOptions,u`
                                        <violet-option value="${t=>t.value}" label="${t=>t.label}">
                                            <violet-persona
                                                slot="before"
                                                class="option-persona"
                                                decorative
                                                size="sm"
                                                label="${t=>t.label}"
                                                initials="${t=>t.initials??""}"
                                                src="${t=>t.src??""}"
                                            ></violet-persona>
                                            ${v(t=>!!t.description,u`
                                                    <span slot="description">${t=>t.description}</span>
                                                `)}
                                            <span
                                                slot="after"
                                                class="option-check"
                                                ?hidden="${(t,e)=>!e.parent.isSelected(t.value)}"
                                            >Assigned</span>
                                            ${t=>t.label}
                                        </violet-option>
                                    `)}
                            </violet-listbox>
                        `)}
                    ${v(t=>t.filteredOptions.length===0,u`
                            <div class="empty" part="empty-state">No matching people</div>
                        `)}
                </div>
            `)}
    </div>
`,yt=class extends b{#e=++Oy;#t="[]";#o=null;#i=0;#r=null;#n=null;#s=[];#a=()=>this.positionPanel();#c=e=>{let i=e.relatedTarget;i&&(i===this||this.shadowRoot?.contains(i))||!i&&this.#n!==null||this.close(!0)};#l=e=>{if(e.pointerId!==this.#n)return;this.#n=null;let i=this.listboxElement();if(!this.open||!i||!this.$fastController.isConnected)return;let o=e.composedPath();if(e.type==="pointerup"&&o.includes(i)){let n=i.options.find(s=>o.includes(s));n&&!n.isDisabled&&(i.activeValue=n.value),i.shadowRoot?.querySelector('[role="listbox"]')?.focus();return}this.getRootNode().activeElement!==this&&this.close(!0)};#u=e=>{let i=this.listboxElement();i&&(e.isComposing||e.keyCode===229||e.key==="Tab")&&e.composedPath().includes(i)&&e.stopPropagation()};#d=e=>{if(!this.open)return;let i=e.composedPath();if(i.includes(this)){let o=this.listboxElement();e.button===0&&o&&!this.disabled&&i.includes(o)&&(this.#n=e.pointerId);return}this.close(!0)};constructor(){super(),this.placeholder="",this.disabled=!1,this.multiple=!0,this.selectedValues=[],this.options=[],this.open=!1,this.filterQuery=""}connectedCallback(){super.connectedCallback(),this.addEventListener("keydown",this.#u,!0),this.addEventListener("focusout",this.#c),this.ownerDocument.addEventListener("pointerdown",this.#d,!0),this.ownerDocument.addEventListener("pointerup",this.#l,!0),this.ownerDocument.addEventListener("pointercancel",this.#l,!0)}disconnectedCallback(){this.ownerDocument.removeEventListener("pointerdown",this.#d,!0),this.ownerDocument.removeEventListener("pointerup",this.#l,!0),this.ownerDocument.removeEventListener("pointercancel",this.#l,!0),this.removeEventListener("keydown",this.#u,!0),this.removeEventListener("focusout",this.#c),this.close(!1),super.disconnectedCallback()}disabledChanged(){this.disabled&&this.close(!0)}handlePanelToggle(e){e.newState==="closed"&&e.currentTarget===this.panelElement()&&!this.panelElement()?.matches(":popover-open")&&this.close(!0)}handlePanelKeydown(e){this.open&&(e.stopPropagation(),e.key==="Escape"&&!e.isComposing&&e.keyCode!==229&&(e.preventDefault(),this.close(!0),this.focusTrigger()))}get value(){return Nn(this.selectedValues)}set value(e){this.syncSelectionFromValue(e)}get triggerLabel(){return this.getAttribute("aria-label")||this.placeholder||"Assign people"}get triggerLabelledBy(){return this.selectedValues.length===0&&this.triggerLabel===(this.placeholder||"Assign people")?"trigger-value":"trigger-label trigger-value"}get panelId(){return`${this.localName}-panel-${this.#e}`}get selectedEntries(){return this.selectedValues.map(e=>{let i=Ao(this.options,e);return{label:i.label,option:i.value===e?i:null,value:e}})}get visibleSelectedEntries(){return this.selectedEntries.slice(0,bp)}get overflowCount(){return Math.max(0,this.selectedValues.length-bp)}get selectionLabel(){return this.selectedValues.length===0?this.placeholder||"Assign people":this.selectedValues.length===1?this.selectedEntries[0]?.label??"1 assignee":`${this.selectedEntries[0]?.label??`${this.selectedValues.length} assignees`} +${this.selectedValues.length-1}`}get selectionSummary(){return this.selectedValues.length===0?"No assignees":`${this.selectedValues.length} assignee${this.selectedValues.length===1?"":"s"}`}get filteredOptions(){return $o(this.options,this.filterQuery)}handleTriggerClick(){if(!this.disabled){if(this.open){this.close(!0),this.focusTrigger();return}this.openPanel("search")}}handleTriggerKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key===" "||e.key==="Enter"){e.preventDefault(),e.stopPropagation(),this.open?this.close(!0):this.openPanel("search");return}(e.key==="ArrowDown"||e.key==="ArrowUp")&&(e.preventDefault(),e.stopPropagation(),this.openPanel("listbox"))}}handleSearchInput(e){e.stopPropagation();let i=e.target;this.filterQuery=i?.value??""}handleSearchKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key==="Escape"){e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger();return}if(e.key==="ArrowDown"){e.preventDefault(),e.stopPropagation(),this.focusListboxControl();return}e.key==="Backspace"&&!this.filterQuery&&this.selectedValues.length>0&&(e.preventDefault(),e.stopPropagation(),this.applySelection(this.selectedValues.slice(0,-1),"input"))}}handleListboxInput(e){if(e.stopPropagation(),this.disabled)return;let i=e.detail,o=new Set(this.filteredOptions.map(s=>s.value)),r=this.selectedValues.filter(s=>!o.has(s)),n=this.multiple?[...r,...i?.selectedValues??[]]:i?.value?[i.value]:[];this.applySelection(n,"input"),this.multiple||(this.close(!0),this.focusTrigger())}handleListboxChange(e){e.stopPropagation()}handleListboxKeydown(e){e.isComposing||e.keyCode===229||e.key==="Escape"&&(e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger())}toggleValue(e){if(this.disabled)return;if(!this.multiple){let o=this.selectedValues.length===1&&this.selectedValues[0]===e;this.applySelection(o?[]:[e],"input");return}let i=new Set(this.selectedValues);i.has(e)?i.delete(e):i.add(e),this.applySelection(this.orderedSelectedValues(i),"input")}toggleOption(e){this.toggleValue(e)}isSelected(e){return this.selectedValues.includes(e)}syncSelectionFromValue(e){let i=gp(e),o=this.multiple?i:i.slice(0,1);o.length===this.selectedValues.length&&o.every((r,n)=>r===this.selectedValues[n])||(this.selectedValues=o)}applySelection(e,i){let o=Fo(e);this.selectedValues=this.multiple?this.orderedSelectedValues(new Set(o)):o.slice(0,1),this.$emit(i,{value:this.value,selectedValues:[...this.selectedValues]})}orderedSelectedValues(e){let i=this.options.filter(r=>e.has(r.value)).map(r=>r.value),o=[...e].filter(r=>!this.options.some(n=>n.value===r));return[...i,...o]}close(e){this.#n=null,this.#i+=1,this.stopPanelTracking();let i=this.panelElement();if(i?.matches(":popover-open")&&i.hidePopover(),!this.open)return;let o=Nn(this.selectedValues),r=o!==this.#t;this.#o=null,this.open=!1,this.filterQuery="",e&&r&&this.$emit("change",{value:o,selectedValues:[...this.selectedValues]})}openPanel(e){this.open||(this.#t=Nn(this.selectedValues)),this.#o=e,this.open=!0,this.queueOpenFocus()}queueOpenFocus(){let e=this.#o;if(this.#o=null,!e)return;let i=++this.#i;V.next().then(()=>{if(!this.open||!this.$fastController.isConnected||i!==this.#i)return;let o=this.panelElement();o&&(o.matches(":popover-open")||o.showPopover(),this.startPanelTracking(),this.positionPanel(),this.#r=requestAnimationFrame(()=>{if(this.#r=null,!(!this.open||!this.$fastController.isConnected||i!==this.#i)){if(e==="listbox"&&this.filteredOptions.length>0){this.focusListboxControl();return}this.focusSearch(!0)}}))})}focusTrigger(){this.#r=requestAnimationFrame(()=>{this.#r=null,!(this.open||this.disabled||!this.$fastController.isConnected)&&this.triggerElement()?.focus()})}panelElement(){return this.shadowRoot?.querySelector(".panel")??null}startPanelTracking(){this.stopPanelTracking();let e=this.getRootNode();for(;e instanceof ShadowRoot;)this.#s.push(e),e=e.host.getRootNode();this.#s.push(this.ownerDocument),this.#s.forEach(i=>{i.addEventListener("scroll",this.#a,!0)}),this.ownerDocument.defaultView?.addEventListener("resize",this.#a)}stopPanelTracking(){this.#s.forEach(e=>{e.removeEventListener("scroll",this.#a,!0)}),this.#s.length=0,this.ownerDocument.defaultView?.removeEventListener("resize",this.#a),this.#r!==null&&(cancelAnimationFrame(this.#r),this.#r=null)}positionPanel(){let e=this.panelElement(),i=this.triggerElement(),o=this.ownerDocument.defaultView;if(!this.open||!e?.matches(":popover-open")||!i||!o)return;let r=i.getBoundingClientRect(),n=e.getBoundingClientRect(),s=8,a=r.bottom+6,l=a+n.height<=o.innerHeight-s?a:r.top-n.height-6;e.style.left=`${Math.max(s,Math.min(r.left,o.innerWidth-n.width-s))}px`,e.style.top=`${Math.max(s,l)}px`}focusSearch(e=!1){let i=this.searchElement();i?.focus(),e&&i?.select()}focusListboxControl(){this.listboxElement()?.shadowRoot?.querySelector(".control")?.focus()}triggerElement(){return this.shadowRoot?.querySelector(".trigger")}searchElement(){return this.shadowRoot?.querySelector(".search")}listboxElement(){return this.shadowRoot?.querySelector("violet-listbox")??null}};c(yt.prototype,"placeholder");c({mode:"boolean"})(yt.prototype,"disabled");c({mode:"boolean"})(yt.prototype,"multiple");f(yt.prototype,"selectedValues");f(yt.prototype,"options");f(yt.prototype,"open");f(yt.prototype,"filterQuery");var yp={name:"violet-data-grid-persona-picker",template:Ly,styles:Py,shadowOptions:{delegatesFocus:!0}};var By=0;function Fa(t){return t.isComposing||t.keyCode===229}var Ny=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_text-primary);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_radius-sm:var(--violet-radius-inset,4px);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_pill-font-size:var(--violet-data-grid-pill-font-size,0.8125rem);
--_size-font-md:var(--violet-type-body-size,14px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.trigger{
display:inline-flex;
align-items:center;
justify-content:flex-start;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding:0;
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:start;
cursor:pointer;
}

.trigger:focus-visible{
outline:none;
}

.pill{
display:inline-flex;
align-items:center;
justify-content:center;
gap:0.3125rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.625rem 0.5625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:var(--_pill-font-size);
font-weight:400;
line-height:1;
}

.pill-label{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.pill[data-empty="true"]{
background:var(--_surface-subtle);
border-color:color-mix(in srgb,var(--_border-subtle) 85%,transparent);
color:var(--_text-secondary);
}

.caret{
inline-size:0.375rem;
block-size:0.375rem;
flex:0 0 auto;
margin-inline-start:0.0625rem;

border-right:1.25px solid currentColor;
border-bottom:1.25px solid currentColor;
transform:translateY(-2.5px) rotate(45deg);
opacity:0.78;
}

.panel{
position:absolute;
inset-inline-start:0;
inset-block-start:calc(100% + 0.375rem);
z-index:var(--_layer-popover);
display:grid;
gap:0.5rem;
inline-size:min(16rem,max(12rem,100%));
min-inline-size:0;
padding:0.5rem;
border:1px solid color-mix(in srgb,var(--_border-strong) 50%,transparent);
border-radius:var(--_radius-md);
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
}

.search{
inline-size:100%;
min-inline-size:0;
padding:0.5rem 0.625rem;
border:1px solid var(--_field-border);
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_field-background);
color:var(--_field-text);
font:inherit;
font-size:var(--_size-font-md);
outline:none;
box-sizing:border-box;
}

.search:hover{
border-color:var(--_field-border-hover);
}

.search:focus-visible{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

.options{
display:grid;
gap:0.375rem;
max-block-size:12rem;
overflow:auto;
padding:0.125rem;
}

.option{
display:grid;
justify-items:start;
padding:0;
border:none;
background:transparent;
color:inherit;
text-align:start;
cursor:pointer;
}

.option:focus-visible{
outline:none;
}

.option:focus-visible .option-pill{
box-shadow:0 0 0 2px var(--_focus-ring);
}

.option-pill{
display:inline-flex;
align-items:center;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.625rem;
padding-inline:0.75rem;
border:1px solid transparent;
border-radius:999px;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
font-size:var(--_pill-font-size);
font-weight:400;
line-height:1;
}

.empty{
padding:0.5rem 0.25rem 0.25rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
}

.error-text{
display:block;
color:var(--_danger-text);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
margin-block-start:var(--_space-field-gap);
}

:host([error-announcement="external"]) .error-text{
position:absolute;
inline-size:1px;
block-size:1px;
padding:0;
margin:-1px;
overflow:hidden;
clip:rect(0 0 0 0);
white-space:nowrap;
border:0;
}
`,Hy=u`
    <div
        class="root"
        part="base"
        @focusout="${(t,e)=>t.handleFocusOut(e.event)}"
    >
        <button
            class="trigger"
            type="button"
            part="trigger"
            aria-label="${t=>t.triggerLabel}"
            aria-haspopup="listbox"
            aria-controls="${t=>t.panelId}"
            aria-expanded="${t=>String(t.open)}"
            aria-invalid="${t=>t.invalid?"true":null}"
            aria-describedby="${t=>t.displayErrorText?t.errorTextId:null}"
            aria-errormessage="${t=>t.displayErrorText?t.errorTextId:null}"
            @click="${t=>t.handleTriggerClick()}"
            @keydown="${(t,e)=>t.handleTriggerKeydown(e.event)}"
        >
            <span
                class="pill"
                part="pill"
                data-empty="${t=>String(!t.selectedOption)}"
                style="${t=>t.selectedOptionStyle}"
            >
                <span class="pill-label">${t=>t.selectedLabel}</span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${v(t=>!!t.displayErrorText,u`
                <span
                    class="error-text"
                    part="error-message"
                    role="${t=>t.errorAnnouncement==="self"?"alert":null}"
                    id="${t=>t.errorTextId}"
                >
                    ${t=>t.displayErrorText}
                </span>
            `)}

        ${v(t=>t.open,u`
                <div class="panel" id="${t=>t.panelId}" part="panel">
                    <input
                        class="search"
                        part="search"
                        type="search"
                        placeholder="Find an option"
                        aria-label="Find an option"
                        :value="${t=>t.filterQuery}"
                        @input="${(t,e)=>t.handleSearchInput(e.event)}"
                        @keydown="${(t,e)=>t.handleSearchKeydown(e.event)}"
                    />
                    <div class="options" part="options" role="listbox" aria-label="${t=>t.controlLabel||t.placeholder||"Options"}">
                        ${B(t=>t.filteredOptions,u`
                                <button
                                    class="option"
                                    type="button"
                                    part="option"
                                    tabindex="-1"
                                    role="option"
                                    aria-selected="${(t,e)=>String(e.parent.value===t.value)}"
                                    data-option-value="${t=>t.value}"
                                    @click="${(t,e)=>e.parent.selectOption(t.value)}"
                                    @keydown="${(t,e)=>e.parent.handleOptionKeydown(e.event,t.value)}"
                                >
                                    <span class="option-pill" part="option-pill" style="${(t,e)=>e.parent.optionStyle(t)}">
                                        ${t=>t.label}
                                    </span>
                                </button>
                            `)}
                        ${v(t=>t.filteredOptions.length===0,u`
                                <div class="empty">No matching options</div>
                            `)}
                    </div>
                </div>
            `)}
    </div>
`,Ue=class extends b{#e;#t;constructor(){super(),this.instanceId=++By,this.#e=e=>{!this.open||e.composedPath().includes(this)||this.close()},this.#t=e=>{this.handleFocusOut(e)},this.options=[],this.invalid=!1,this.errorText="",this.errorAnnouncement="self",this.open=!1,this.filterQuery=""}connectedCallback(){super.connectedCallback(),this.addEventListener("focusout",this.#t),this.ownerDocument.addEventListener("pointerdown",this.#e,!0),this.openChanged()}disconnectedCallback(){this.ownerDocument.removeEventListener("pointerdown",this.#e,!0),this.removeEventListener("focusout",this.#t),super.disconnectedCallback()}get selectedOption(){return this.options.find(e=>e.value===this.value)??null}get selectedLabel(){return this.selectedOption?.label||this.value||this.placeholder||"Select an option"}get triggerLabel(){return this.controlLabel?`${this.controlLabel}: ${this.selectedLabel}`:this.selectedLabel}get selectedOptionStyle(){return this.selectedOption?this.optionStyle(this.selectedOption):""}get filteredOptions(){let e=this.filterQuery.trim().toLowerCase();return e?this.options.filter(i=>[i.label,i.value,...i.keywords??[]].join(" ").toLowerCase().includes(e)):this.options}get panelId(){return`${this.localName}-panel-${this.instanceId}`}get displayErrorText(){return Z({invalid:this.invalid,errorText:this.errorText})}get errorTextId(){return`${this.localName}-error-${this.instanceId}`}handleTriggerClick(){if(this.open){this.close();return}this.openPanel("search")}handleTriggerKeydown(e){return Fa(e)?!0:e.key==="ArrowDown"?(e.preventDefault(),e.stopPropagation(),this.openPanel(this.value?"selected":"first"),!1):e.key==="ArrowUp"?(e.preventDefault(),e.stopPropagation(),this.openPanel(this.value?"selected":"last"),!1):e.key===" "||e.key==="Enter"?(e.preventDefault(),e.stopPropagation(),this.open?this.close():this.openPanel("search"),!1):!0}handleSearchInput(e){let i=e.target;return this.filterQuery=i?.value??"",!0}handleSearchKeydown(e){return Fa(e)?!0:e.key==="Escape"?(e.preventDefault(),e.stopPropagation(),this.close(),this.focusTrigger(),!1):e.key==="ArrowDown"?(e.preventDefault(),e.stopPropagation(),this.focusOptionByIndex(0),!1):e.key==="ArrowUp"?(e.preventDefault(),e.stopPropagation(),this.focusOptionByIndex(this.filteredOptions.length-1),!1):!0}handleOptionKeydown(e,i){if(Fa(e))return!0;let o=this.filteredOptions.findIndex(r=>r.value===i);return e.key==="ArrowDown"?(e.preventDefault(),e.stopPropagation(),this.focusOptionByIndex(Math.min(o+1,this.filteredOptions.length-1)),!1):e.key==="ArrowUp"?(e.preventDefault(),e.stopPropagation(),o<=0?(this.focusSearch(),!1):(this.focusOptionByIndex(o-1),!1)):e.key==="Home"?(e.preventDefault(),e.stopPropagation(),this.focusOptionByIndex(0),!1):e.key==="End"?(e.preventDefault(),e.stopPropagation(),this.focusOptionByIndex(this.filteredOptions.length-1),!1):e.key==="Escape"?(e.preventDefault(),e.stopPropagation(),this.close(),this.focusTrigger(),!1):e.key===" "||e.key==="Enter"?(e.preventDefault(),e.stopPropagation(),this.selectOption(i),!1):!0}handleFocusOut(e){let i=e.relatedTarget;return i&&(i===this||this.shadowRoot?.contains(i))||this.close(),!0}openChanged(){this.triggerElement()?.setAttribute("tabindex",this.open?"-1":"0")}selectOption(e){if(this.value===e){this.close(),this.focusTrigger();return}this.value=e,this.close(),this.$emit("input"),this.$emit("change"),this.focusTrigger()}optionStyle(e){let i=this.resolveOptionVisuals(e);return`background:${i.background};color:${i.foreground};border-color:${i.borderColor};`}close(){this.open=!1,this.filterQuery=""}focusTrigger(){requestAnimationFrame(()=>{this.triggerElement()?.focus()})}openPanel(e){this.open=!0,requestAnimationFrame(()=>{switch(e){case"search":this.focusSearch(!0);break;case"first":this.focusOptionByIndex(0);break;case"last":this.focusOptionByIndex(this.filteredOptions.length-1);break;case"selected":{this.focusOptionByIndex(this.selectedOptionIndex());break}}})}focusSearch(e=!1){let i=this.searchElement();i?.focus(),e&&i?.select()}focusOptionByIndex(e){let i=this.optionElements();if(!i.length)return;let o=Math.max(0,Math.min(e,i.length-1));i[o]?.focus()}triggerElement(){return this.shadowRoot?.querySelector(".trigger")}searchElement(){return this.shadowRoot?.querySelector(".search")}optionElements(){return Array.from(this.shadowRoot?.querySelectorAll(".option")??[])}selectedOptionIndex(){let e=this.filteredOptions.findIndex(i=>i.value===this.value);return e>=0?e:0}resolveOptionVisuals(e){if(e.background||e.foreground||e.borderColor)return{background:To("background",e.background)??"var(--_surface-subtle)",foreground:To("color",e.foreground)??"var(--_text-primary)",borderColor:To("border-color",e.borderColor)??"transparent"};switch(e.tone){case"teal":return{background:"#0b7280",foreground:"#ffffff",borderColor:"transparent"};case"green":return{background:"#176c27",foreground:"#ffffff",borderColor:"transparent"};case"olive":return{background:"#547d46",foreground:"#f5fbf2",borderColor:"transparent"};case"gold":return{background:"#8b6b24",foreground:"#fff7de",borderColor:"transparent"};case"blue":return{background:"#416b89",foreground:"#ffffff",borderColor:"transparent"};case"gray":return{background:"#606672",foreground:"#f6f7fa",borderColor:"transparent"};default:return{background:"color-mix(in srgb, var(--_surface-subtle) 90%, white)",foreground:"var(--_text-primary)",borderColor:"color-mix(in srgb, var(--_border-subtle) 80%, transparent)"}}}};c(Ue.prototype,"value");c({attribute:"control-label"})(Ue.prototype,"controlLabel");c(Ue.prototype,"placeholder");c({mode:"boolean"})(Ue.prototype,"invalid");c({attribute:"error-text"})(Ue.prototype,"errorText");c({attribute:"error-announcement"})(Ue.prototype,"errorAnnouncement");f(Ue.prototype,"options");f(Ue.prototype,"open");f(Ue.prototype,"filterQuery");var xp={name:"violet-data-grid-pill-select",template:Hy,styles:Ny,shadowOptions:{delegatesFocus:!0}};function Rr(t){let e=Number(t);return Number.isFinite(e)?Math.min(10,Math.max(1,Math.round(e))):5}function _i(t,e=5){if(t==null||typeof t=="string"&&t.trim()==="")return null;let i=Number(t);if(!Number.isFinite(i))return null;let o=Math.round(i);return o<=0?null:Math.min(Rr(e),o)}function wp(t,e=5){let i=_i(t,e);return i===null?"":String(i)}var _p="M12 2.2 14.9 8.2 21.5 9.1 16.8 13.6 17.9 20 12 16.8 6.1 20 7.2 13.6 2.5 9.1 9.1 8.2 12 2.2Z",jy=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_rating-filled);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_rating-filled:var(--violet-color-state-warning-text,#92400E);
--_rating-empty:color-mix(in srgb,var(--_text-muted) 36%,transparent);
--_rating-hover:color-mix(in srgb,var(--_rating-filled) 82%,var(--_surface-page));
--_radius-md:var(--violet-radius-control,8px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

:host([disabled]){
opacity:0.68;
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.control{
display:inline-flex;
align-items:center;
gap:0.125rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding-inline:0.125rem;
border-radius:999px;
outline:none;
user-select:none;
-webkit-user-select:none;
}

.control[data-interactive="true"]{
cursor:pointer;
}

.control[data-interactive="true"]:hover .star[data-filled="false"]{
color:color-mix(in srgb,var(--_rating-empty) 70%,var(--_rating-hover));
}

.control:focus-visible{
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 28%,transparent);
background:color-mix(in srgb,var(--_surface-subtle) 52%,transparent);
}

.star{
inline-size:1.125rem;
block-size:1.125rem;
display:inline-flex;
align-items:center;
justify-content:center;
flex:0 0 auto;
color:var(--_rating-empty);
transition:
color var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

.star[data-filled="true"]{
color:var(--_rating-filled);
}

.control[data-interactive="true"] .star[data-filled="true"]{
transform:translateY(-0.5px);
}

.star[data-current="true"]{
transform:translateY(-1px) scale(1.02);
}

.star-shape{
inline-size:100%;
block-size:100%;
fill:currentColor;
stroke:color-mix(in srgb,currentColor 92%,var(--_surface-page));
stroke-width:1.25;
vector-effect:non-scaling-stroke;
}

.summary{
margin-inline-start:0.25rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
line-height:1;
white-space:nowrap;
}
`,qy=u`
    <div
        class="control"
        part="control"
        data-interactive="true"
        role="slider"
        tabindex="0"
        aria-label="${t=>t.controlLabel}"
        aria-valuemin="0"
        aria-valuemax="${t=>String(t.resolvedMax)}"
        aria-valuenow="${t=>String(t.rating??0)}"
        aria-valuetext="${t=>t.accessibleValueText}"
        @click="${(t,e)=>(t.handleControlClick(e.event),!0)}"
        @keydown="${(t,e)=>(t.handleControlKeydown(e.event),!0)}"
    >
        ${B(t=>t.starValues,u`
                <span
                    class="star"
                    part="star"
                    data-index="${t=>String(t)}"
                    data-filled="${(t,e)=>String(e.parent.isFilled(t))}"
                    data-current="${(t,e)=>String(e.parent.rating===t)}"
                    aria-hidden="true"
                >
                    <svg class="star-shape" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                        <path d="${_p}"></path>
                    </svg>
                </span>
            `)}
        <span class="summary" part="summary">${t=>t.selectionSummary}</span>
    </div>
`,Wy=u`
    <div
        class="control"
        part="control"
        data-interactive="false"
        role="img"
        aria-label="${t=>t.readonlyLabel}"
        aria-disabled="${t=>t.disabled?"true":null}"
    >
        ${B(t=>t.starValues,u`
                <span
                    class="star"
                    part="star"
                    data-index="${t=>String(t)}"
                    data-filled="${(t,e)=>String(e.parent.isFilled(t))}"
                    data-current="${(t,e)=>String(e.parent.rating===t)}"
                    aria-hidden="true"
                >
                    <svg class="star-shape" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                        <path d="${_p}"></path>
                    </svg>
                </span>
            `)}
    </div>
`,Ky=u`
    <div class="root" part="base">
        ${v(t=>t.interactive,qy,Wy)}
    </div>
`,si=class extends b{constructor(){super(),this.disabled=!1,this.readonly=!1,this.ariaLabel="",this.rating=null,this.max=5}connectedCallback(){super.connectedCallback(),this.max=Rr(this.max),this.rating=_i(this.rating,this.max)}ratingChanged(){let e=_i(this.rating,this.max);e!==this.rating&&(this.rating=e)}maxChanged(){let e=Rr(this.max);if(e!==this.max){this.max=e;return}let i=_i(this.rating,e);i!==this.rating&&(this.rating=i)}get value(){return wp(this.rating,this.max)}set value(e){let i=_i(e,this.max);i!==this.rating&&(this.rating=i)}focus(e){this.shadowRoot?.querySelector('.control[tabindex="0"]')?.focus(e)}get resolvedMax(){return Rr(this.max)}get starValues(){return Array.from({length:this.resolvedMax},(e,i)=>i+1)}get interactive(){return!this.disabled&&!this.readonly}get selectionSummary(){return this.rating===null?"No rating":`${this.rating}/${this.resolvedMax}`}get controlLabel(){return this.ariaLabel||"Rating"}get accessibleValueText(){return this.rating===null?`No rating, out of ${this.resolvedMax}`:`${this.rating} of ${this.resolvedMax}`}get readonlyLabel(){return`${this.controlLabel}: ${this.accessibleValueText}`}isFilled(e){return this.rating!==null&&e<=this.rating}selectRating(e){if(!this.interactive)return;let i=_i(e,this.resolvedMax);i!==this.rating&&(this.rating=i,this.emitSelectionChange())}clearRating(){this.selectRating(null)}handleControlClick(e){if(!this.interactive)return;let i=e.composedPath().find(r=>r instanceof HTMLElement&&typeof r.dataset.index=="string");if(!i)return;let o=_i(i.dataset.index,this.resolvedMax);this.selectRating(o!==null&&o===this.rating?null:o)}handleControlKeydown(e){if(this.interactive)switch(e.key){case"ArrowRight":case"ArrowUp":e.preventDefault(),this.selectRating(Math.min(this.resolvedMax,(this.rating??0)+1));break;case"ArrowLeft":case"ArrowDown":if(e.preventDefault(),this.rating===null)return;this.selectRating(this.rating>1?this.rating-1:null);break;case"Home":e.preventDefault(),this.selectRating(1);break;case"End":e.preventDefault(),this.selectRating(this.resolvedMax);break;case"Backspace":case"Delete":e.preventDefault(),this.clearRating();break;default:break}}emitSelectionChange(){let e={rating:this.rating,value:this.value};this.$emit("input",e),this.$emit("change",e)}};c({mode:"boolean"})(si.prototype,"disabled");c({mode:"boolean"})(si.prototype,"readonly");c({attribute:"aria-label",mode:"fromView"})(si.prototype,"ariaLabel");f(si.prototype,"rating");f(si.prototype,"max");var Cp={name:"violet-data-grid-rating",template:Ky,styles:jy,shadowOptions:{delegatesFocus:!0}};function Mo(t){let e=new Set,i=[];for(let o of t){let r=String(o??"").trim();!r||e.has(r)||(e.add(r),i.push(r))}return i}function kp(t){if(Array.isArray(t))return Mo(t);if(typeof t!="string")return[];let e=t.trim();if(!e)return[];try{let i=JSON.parse(e);if(Array.isArray(i))return Mo(i)}catch{}return Mo(e.split(/\s*,\s*/u))}function Hn(t){return JSON.stringify(Mo(t))}var Gy=0,Sp=2,Uy=g`
    ${O}

:host{
position:relative;
display:inline-grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
color:var(--_text-primary);
font-family:var(--violet-data-grid-font-family,var(--violet-font-family,var(--violet-font-family-body)));

--_surface-page:var(--violet-color-surface-page,#f4f0ea);
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_surface-floating:var(--violet-color-surface-floating,#ffffff);
--_surface-subtle:var(--violet-color-surface-subtle,#e9e5de);
--_border-subtle:var(--violet-color-border-subtle,rgba(24,27,26,0.10));
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_text-primary:var(--violet-color-text-primary,#181b1a);
--_text-secondary:var(--violet-color-text-secondary,#48534b);
--_text-muted:var(--violet-color-text-muted,#5e6460);
--_focus-ring:var(--violet-color-focus-ring,#28769e);
--_radius-sm:var(--violet-radius-inset,4px);
--_radius-md:var(--violet-radius-control,8px);
--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_pill-font-size:var(--violet-data-grid-pill-font-size,0.8125rem);
--_size-font-md:var(--violet-type-body-size,14px);
--_size-font-sm:var(--violet-type-caption-size,12px);
}

:host([disabled]){
opacity:0.7;
}

.root{
position:relative;
display:grid;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
}

.trigger{
display:inline-flex;
align-items:center;
justify-content:flex-start;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.75rem;
padding:0;
border:none;
background:transparent;
color:inherit;
font:inherit;
text-align:start;
cursor:pointer;
}

.trigger:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
border-radius:var(--_radius-sm);
}

.trigger:disabled{
cursor:not-allowed;
}

.selection{
display:inline-flex;
align-items:center;
gap:0.25rem;
inline-size:fit-content;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.5rem;
padding-inline:0.25rem 0.5625rem;
border:1px solid transparent;
border-radius:999px;
box-sizing:border-box;
font-size:var(--_pill-font-size);
font-weight:400;
line-height:1;
}

.selection[data-empty="true"]{
background:var(--_surface-subtle);
border-color:color-mix(in srgb,var(--_border-subtle) 85%,transparent);
color:var(--_text-secondary);
}

.references{
display:inline-flex;
align-items:center;
gap:0.25rem;
min-inline-size:0;
max-inline-size:100%;
overflow:hidden;
}

.reference-pill{
display:inline-flex;
align-items:center;
gap:0.375rem;
min-inline-size:0;
max-inline-size:100%;
min-block-size:1.375rem;
padding-inline:0.625rem;
border:1px solid color-mix(in srgb,var(--_border-subtle) 80%,transparent);
border-radius:999px;
box-sizing:border-box;
background:color-mix(in srgb,var(--_surface-subtle) 82%,white);
color:var(--_text-primary);
font-size:var(--_pill-font-size);
line-height:1;
}

.pill-label,
.placeholder{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.pill-dot{
inline-size:0.5rem;
block-size:0.5rem;
flex:0 0 auto;
border-radius:999px;
border:1px solid color-mix(in srgb,var(--_border-subtle) 75%,transparent);
box-sizing:border-box;
}

.overflow-pill{
background:color-mix(in srgb,var(--_surface-subtle) 88%,white);
border-color:color-mix(in srgb,var(--_border-subtle) 80%,transparent);
color:var(--_text-secondary);
}

.caret{
inline-size:0.375rem;
block-size:0.375rem;
flex:0 0 auto;
margin-inline-start:0.0625rem;

border-right:1.25px solid currentColor;
border-bottom:1.25px solid currentColor;
transform:translateY(-2.5px) rotate(45deg);
opacity:0.78;
}

.panel{
position:fixed;
inset:unset;
margin:0;
box-sizing:border-box;
max-inline-size:calc(100vw - 16px);
max-block-size:calc(100vh - 16px);
overflow:auto;
z-index:var(--_layer-popover);
display:grid;
gap:0.5rem;
inline-size:min(20rem,max(15rem,100%));
min-inline-size:0;
padding:0.5rem;
border:1px solid color-mix(in srgb,var(--_border-strong) 50%,transparent);
border-radius:var(--_radius-md);
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
}

.search{
inline-size:100%;
min-inline-size:0;
padding:0.5rem 0.625rem;
border:1px solid var(--_field-border);
border-radius:calc(var(--_radius-md) - 2px);
background:var(--_field-background);
color:var(--_field-text);
font:inherit;
font-size:var(--_size-font-md);
outline:none;
box-sizing:border-box;
}

.search:hover{
border-color:var(--_field-border-hover);
}

.search:focus-visible{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

.selection-summary{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
line-height:1.2;
padding-inline:0.125rem;
}

.listbox{
--violet-listbox-min-inline-size:100%;
--violet-listbox-max-block-size:13rem;
--violet-listbox-padding:0.25rem;
}

.option-token{
inline-size:1.5rem;
block-size:1.5rem;
display:inline-flex;
align-items:center;
justify-content:center;
flex:0 0 auto;
border-radius:999px;
border:1px solid transparent;
box-sizing:border-box;
font-size:0.6875rem;
font-weight:700;
line-height:1;
text-transform:uppercase;
}

.option-check{
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
font-weight:700;
line-height:1;
}

.create-action{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:100%;
min-block-size:2rem;
padding-inline:0.75rem;
border:1px dashed color-mix(in srgb,var(--_border-strong) 45%,transparent);
border-radius:calc(var(--_radius-md) - 2px);
background:color-mix(in srgb,var(--_surface-subtle) 48%,white);
color:var(--_text-primary);
font:inherit;
font-size:var(--_size-font-sm);
cursor:pointer;
}

.create-action:focus-visible{
outline:none;
border-color:color-mix(in srgb,var(--_focus-ring) 55%,transparent);
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 25%,transparent);
}

.empty{
padding:0.5rem 0.25rem 0.25rem;
color:var(--_text-secondary);
font-size:var(--_size-font-sm);
}
`,Yy=u`
    <div class="root" part="base">
        <span id="trigger-label" hidden>${t=>t.triggerLabel}</span>
        <button
            class="trigger"
            type="button"
            part="trigger"
            ?disabled="${t=>t.disabled}"
            aria-labelledby="${t=>t.triggerLabelledBy}"
            aria-haspopup="listbox"
            aria-controls="${t=>t.panelId}"
            aria-expanded="${t=>String(t.open)}"
            @click="${t=>(t.handleTriggerClick(),!0)}"
            @keydown="${(t,e)=>(t.handleTriggerKeydown(e.event),!0)}"
        >
            <span class="selection" id="trigger-value" part="selection" data-empty="${t=>String(t.selectedValues.length===0)}">
                <span class="references">
                    ${v(t=>t.selectedValues.length===0,u`
                            <span class="placeholder">${t=>t.placeholder||"Link records"}</span>
                        `)}
                    ${B(t=>t.visibleSelectedEntries,u`
                            <span class="reference-pill" part="pill">
                                <span class="pill-dot" style="${(t,e)=>e.parent.pillDotStyleForValue(t.value)}"></span>
                                <span class="pill-label">${t=>t.label}</span>
                            </span>
                        `)}
                    ${v(t=>t.overflowCount>0,u`
                            <span class="reference-pill overflow-pill" part="overflow-pill">+${t=>t.overflowCount}</span>
                        `)}
                </span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${v(t=>t.open,u`
                <div class="panel" id="${t=>t.panelId}" part="panel" popover="manual"
                    @toggle="${(t,e)=>(t.handlePanelToggle(e.event),!0)}">
                    <input
                        class="search"
                        part="search"
                        type="search"
                        placeholder="Find records"
                        aria-label="Find records"
                        aria-controls="${t=>t.listboxId}"
                        :value="${t=>t.filterQuery}"
                        @input="${(t,e)=>(t.handleSearchInput(e.event),!0)}"
                        @keydown="${(t,e)=>(t.handleSearchKeydown(e.event),!0)}"
                    />
                    <div class="selection-summary" part="selection-summary" role="status">${t=>t.selectionSummary}</div>
                            <violet-listbox
                                id="${t=>t.listboxId}"
                                class="listbox"
                                part="listbox"
                                ?multiple="${t=>t.multiple}"
                                ?disabled="${t=>t.disabled}"
                                aria-label="${t=>t.getAttribute("aria-label")||t.placeholder||"Records"}"
                                :value="${t=>t.selectedValues[0]??""}"
                                :selectedValues="${t=>t.selectedValues}"
                                @input="${(t,e)=>(t.handleListboxInput(e.event),!0)}"
                                @change="${(t,e)=>(t.handleListboxChange(e.event),!0)}"
                                @keydown="${(t,e)=>(t.handleListboxKeydown(e.event),!0)}"
                            >
                                ${B(t=>t.filteredOptions,u`
                                        <violet-option value="${t=>t.value}" label="${t=>t.label}">
                                            <span
                                                slot="before"
                                                class="option-token"
                                                style="${(t,e)=>e.parent.optionTokenStyle(t)}"
                                            >
                                                ${(t,e)=>e.parent.optionTokenText(t)}
                                            </span>
                                            ${v(t=>!!t.description,u`
                                                    <span slot="description">${t=>t.description}</span>
                                                `)}
                                            <span
                                                slot="after"
                                                class="option-check"
                                                ?hidden="${(t,e)=>!e.parent.isSelected(t.value)}"
                                            >Linked</span>
                                            ${t=>t.label}
                                        </violet-option>
                                    `)}
                            </violet-listbox>
                    ${v(t=>t.filteredOptions.length===0&&!t.hasCreateAction,u`
                            <div class="empty" part="empty-state" role="status">No matching records</div>
                        `)}
                    ${v(t=>t.hasCreateAction,u`
                            <button
                                class="create-action"
                                part="create-action"
                                type="button"
                                @keydown="${(t,e)=>(t.handleListboxKeydown(e.event),!0)}"
                                @click="${t=>(t.handleCreateAction(),!0)}"
                            >
                                ${t=>t.createActionText}
                            </button>
                        `)}
                </div>
            `)}
    </div>
`,rt=class extends b{#e=++Gy;#t="[]";#o=null;#i=0;#r=null;#n=null;#s=e=>{let i=this.panelElement();i&&!e.composedPath().includes(i)&&this.positionPanel()};#a=e=>{let i=e.relatedTarget;i&&(i===this||this.shadowRoot?.contains(i))||!i&&this.#n!==null||this.close(!0)};#c=e=>{if(e.pointerId!==this.#n)return;this.#n=null;let i=this.listboxElement();if(!this.open||!i||!this.$fastController.isConnected)return;let o=e.composedPath();if(e.type==="pointerup"&&o.includes(i)){let n=i.options.find(s=>o.includes(s));n&&!n.isDisabled&&(i.activeValue=n.value),i.shadowRoot?.querySelector('[role="listbox"]')?.focus();return}this.getRootNode().activeElement!==this&&this.close(!0)};#l=e=>{let i=this.listboxElement();i&&(e.isComposing||e.keyCode===229||e.key==="Tab")&&e.composedPath().includes(i)&&e.stopPropagation()};#u=e=>{if(!this.open)return;let i=e.composedPath();if(i.includes(this)){let o=this.listboxElement();e.button===0&&o&&!this.disabled&&i.includes(o)&&(this.#n=e.pointerId);return}this.close(!0)};constructor(){super(),this.placeholder="",this.disabled=!1,this.multiple=!0,this.allowCreate=!1,this.selectedValues=[],this.options=[],this.open=!1,this.filterQuery=""}connectedCallback(){super.connectedCallback(),this.addEventListener("focusout",this.#a),this.addEventListener("keydown",this.#l,!0),this.ownerDocument.addEventListener("pointerdown",this.#u,!0),this.ownerDocument.addEventListener("pointerup",this.#c,!0),this.ownerDocument.addEventListener("pointercancel",this.#c,!0)}disconnectedCallback(){this.close(!1),this.removeViewportListeners(),this.#i+=1,this.removeEventListener("focusout",this.#a),this.removeEventListener("keydown",this.#l,!0),this.ownerDocument.removeEventListener("pointerdown",this.#u,!0),this.ownerDocument.removeEventListener("pointerup",this.#c,!0),this.ownerDocument.removeEventListener("pointercancel",this.#c,!0),super.disconnectedCallback()}get value(){return Hn(this.selectedValues)}set value(e){this.syncSelectionFromValue(e)}get triggerLabel(){return this.getAttribute("aria-label")||this.placeholder||"Link records"}get triggerLabelledBy(){return this.selectedValues.length===0&&this.triggerLabel===(this.placeholder||"Link records")?"trigger-value":"trigger-label trigger-value"}get panelId(){return`${this.localName}-panel-${this.#e}`}get listboxId(){return`${this.panelId}-listbox`}disabledChanged(){this.disabled&&this.open&&this.close(!0)}handlePanelToggle(e){let i=this.panelElement();e.newState==="closed"&&i&&!i.matches(":popover-open")&&this.close(!0)}filterQueryChanged(){V.next().then(()=>this.positionPanel())}get selectedEntries(){return this.selectedValues.map(e=>{let i=Ao(this.options,e);return{label:i.label,option:i.value===e?i:null,value:e}})}get visibleSelectedEntries(){return this.selectedEntries.slice(0,Sp)}get overflowCount(){return Math.max(0,this.selectedValues.length-Sp)}get selectionSummary(){return this.selectedValues.length===0?"No linked records":`${this.selectedValues.length} linked record${this.selectedValues.length===1?"":"s"}`}get filteredOptions(){return $o(this.options,this.filterQuery)}get hasCreateAction(){let e=this.normalizedQuery();return!this.allowCreate||!e?!1:!this.options.some(i=>{let o=i.label.trim().toLowerCase(),r=i.value.trim().toLowerCase();return o===e||r===e})}get createActionText(){return`Create "${this.filterQuery.trim()}"`}handleTriggerClick(){if(!this.disabled){if(this.open){this.close(!0),this.focusTrigger();return}this.openPanel("search")}}handleTriggerKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key===" "||e.key==="Enter"){e.preventDefault(),e.stopPropagation(),this.open?this.close(!0):this.openPanel("search");return}(e.key==="ArrowDown"||e.key==="ArrowUp")&&(e.preventDefault(),e.stopPropagation(),this.openPanel(e.key==="ArrowUp"?"last":"listbox"))}}handleSearchInput(e){e.stopPropagation();let i=e.target;this.filterQuery=i?.value??"",this.$emit("query-change",{query:this.filterQuery})}handleSearchKeydown(e){if(!(this.disabled||e.isComposing||e.keyCode===229)){if(e.key==="Escape"){e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger();return}if(e.key==="ArrowDown"||e.key==="ArrowUp"){if(e.preventDefault(),e.stopPropagation(),this.filteredOptions.length>0){this.focusListboxControl(e.key==="ArrowUp");return}this.hasCreateAction&&this.focusCreateAction();return}if(e.key==="Enter"&&this.hasCreateAction&&this.filteredOptions.length===0){e.preventDefault(),e.stopPropagation(),this.handleCreateAction();return}e.key==="Backspace"&&!this.filterQuery&&this.selectedValues.length>0&&(e.preventDefault(),e.stopPropagation(),this.applySelection(this.selectedValues.slice(0,-1),"input"))}}handleListboxInput(e){if(e.stopPropagation(),this.disabled)return;let i=e.detail,o=new Set(this.filteredOptions.map(s=>s.value)),r=this.selectedValues.filter(s=>!o.has(s)),n=this.multiple?[...r,...i?.selectedValues??[]]:i?.value?[i.value]:[];this.applySelection(n,"input"),this.multiple||(this.close(!0),this.focusTrigger())}handleListboxChange(e){e.stopPropagation()}handleListboxKeydown(e){e.isComposing||e.keyCode===229||e.key==="Escape"&&(e.preventDefault(),e.stopPropagation(),this.close(!0),this.focusTrigger())}handleCreateAction(){let e=this.filterQuery.trim();this.disabled||!e||!this.hasCreateAction||this.$emit("create-request",{query:e})}toggleValue(e){if(this.disabled)return;if(!this.multiple){let o=this.selectedValues.length===1&&this.selectedValues[0]===e;this.applySelection(o?[]:[e],"input");return}let i=new Set(this.selectedValues);i.has(e)?i.delete(e):i.add(e),this.applySelection(this.orderedSelectedValues(i),"input")}toggleOption(e){this.toggleValue(e)}isSelected(e){return this.selectedValues.includes(e)}optionTokenStyle(e){let i=Ro(e);return`background:${i.background};color:${i.foreground};border-color:${i.borderColor};`}optionTokenText(e){let i=e.label.trim().split(/\s+/u).filter(Boolean);return i.length===0?"?":i.length===1?i[0].slice(0,2):`${i[0][0]??""}${i[1][0]??""}`}pillDotStyleForValue(e){let i=this.options.find(r=>r.value===e);return`background:${Ro(i??{label:e,value:e}).background};`}normalizedQuery(){return this.filterQuery.trim().toLowerCase()}syncSelectionFromValue(e){let i=kp(e),o=this.multiple?i:i.slice(0,1);o.length===this.selectedValues.length&&o.every((r,n)=>r===this.selectedValues[n])||(this.selectedValues=o)}applySelection(e,i){let o=Mo(e);this.selectedValues=this.multiple?this.orderedSelectedValues(new Set(o)):o.slice(0,1),this.$emit(i,{value:this.value,selectedValues:[...this.selectedValues]})}orderedSelectedValues(e){let i=this.options.filter(r=>e.has(r.value)).map(r=>r.value),o=[...e].filter(r=>!this.options.some(n=>n.value===r));return[...i,...o]}close(e){if(this.#n=null,!this.open)return;this.#i+=1;let i=Hn(this.selectedValues),o=i!==this.#t;this.#o=null,this.open=!1;let r=this.panelElement();r?.matches(":popover-open")&&r.hidePopover(),this.removeViewportListeners(),this.filterQuery="",e&&o&&this.$emit("change",{value:i,selectedValues:[...this.selectedValues]})}openPanel(e){if(this.disabled)return;this.#i+=1,this.open||(this.#t=Hn(this.selectedValues)),this.#o=e,this.open=!0;let i=this.getRootNode();this.#r=i instanceof ShadowRoot?i:null,this.#r?.addEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.addEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.addEventListener("resize",this.#s),this.queueOpenFocus()}queueOpenFocus(){let e=this.#i,i=this.#o;this.#o=null,i&&V.next().then(()=>{e!==this.#i||!this.open||!this.$fastController.isConnected||requestAnimationFrame(()=>{if(e!==this.#i||!this.open||!this.$fastController.isConnected)return;let o=this.panelElement();if(o&&!o.matches(":popover-open")&&o.showPopover(),this.positionPanel(),i!=="search"&&this.filteredOptions.length>0){this.focusListboxControl(i==="last");return}this.focusSearch(!0)})})}focusTrigger(){this.triggerElement()?.focus()}removeViewportListeners(){this.#r?.removeEventListener("scroll",this.#s,!0),this.#r=null,this.ownerDocument.defaultView?.removeEventListener("scroll",this.#s,!0),this.ownerDocument.defaultView?.removeEventListener("resize",this.#s)}panelElement(){return this.shadowRoot?.querySelector(".panel")??null}positionPanel(){let e=this.panelElement(),i=this.triggerElement(),o=this.ownerDocument.defaultView;if(!this.open||!e?.matches(":popover-open")||!i||!o)return;let r=i.getBoundingClientRect(),n=8,s=6;e.style.inlineSize=`${Math.min(Math.max(r.width,288),o.innerWidth-n*2)}px`;let a=e.getBoundingClientRect(),l=Math.max(n,Math.min(r.left,o.innerWidth-a.width-n)),d=r.bottom+s,h=d+a.height<=o.innerHeight-n?d:r.top-a.height-s;e.style.left=`${l}px`,e.style.top=`${Math.max(n,Math.min(h,o.innerHeight-a.height-n))}px`}focusSearch(e=!1){let i=this.searchElement();i?.focus(),e&&i?.select()}focusListboxControl(e=!1){let i=this.listboxElement(),o=i?.shadowRoot?.querySelector('[role="listbox"]');i&&this.filteredOptions.length>0&&(i.activeValue=(e?this.filteredOptions.at(-1):this.filteredOptions[0])?.value??""),o?.focus()}focusCreateAction(){this.createActionElement()?.focus()}triggerElement(){return this.shadowRoot?.querySelector(".trigger")}searchElement(){return this.shadowRoot?.querySelector(".search")}listboxElement(){return this.shadowRoot?.querySelector("violet-listbox")??null}createActionElement(){return this.shadowRoot?.querySelector(".create-action")}};c(rt.prototype,"placeholder");c({mode:"boolean"})(rt.prototype,"disabled");c({mode:"boolean"})(rt.prototype,"multiple");c({mode:"boolean",attribute:"allow-create"})(rt.prototype,"allowCreate");f(rt.prototype,"selectedValues");f(rt.prototype,"options");f(rt.prototype,"open");f(rt.prototype,"filterQuery");var zp={name:"violet-data-grid-reference-picker",template:Yy,styles:Uy,shadowOptions:{delegatesFocus:!0}};function jn(t){let e=t.parentNode;for(;e;)if(e instanceof Element){if(e instanceof HTMLElement&&(e.localName==="dialog"||e.localName==="violet-dialog"))return e;e=e.parentNode}else if(e instanceof ShadowRoot)e=e.host;else break;return null}function Hi(t){if(t instanceof HTMLDialogElement)return t.open;let e=t.shadowRoot?.querySelector("dialog");return e instanceof HTMLDialogElement?e.open:t.hasAttribute("open")}function qn(t,e=!1){if(t.hidden=!1,!(!t.isConnected||typeof t.showPopover!="function")){if(t.matches(":popover-open")){if(!e)return;t.hidePopover()}t.showPopover()}}function Ci(t){typeof t.hidePopover=="function"&&t.matches(":popover-open")&&t.hidePopover(),t.hidden=!0}function Wn(t,e){let i=Hi(t),o=()=>{let a=Hi(t);a!==i&&(i=a,e(a))},r=new MutationObserver(o);r.observe(t,{attributes:!0,attributeFilter:["open"]});let n=t.shadowRoot?.querySelector("dialog");n instanceof HTMLDialogElement&&r.observe(n,{attributes:!0,attributeFilter:["open"]});let s=a=>{if(a.target===t){let l=Hi(t);i=l,e(l)}};return t.addEventListener("open-change",s),()=>{r.disconnect(),t.removeEventListener("open-change",s)}}var Ma=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Dr=0,Xy=g`
    ${O}

:host{
position:relative;
display:grid;
}

:host([size="compact"]){
--violet-target-size:var(--_target-size-compact);
--violet-control-label-size:var(--_type-label-size-compact);
--violet-control-body-size:var(--_type-body-size-compact);
--violet-control-caption-size:var(--_type-caption-size-compact);
}

:host([size="natural"]){
--violet-target-size:var(--_target-size-natural);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

:host([size="comfortable"]){
--violet-target-size:var(--_target-size-comfortable);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-shell{
position:relative;
display:grid;
}

.control-shell.open{
z-index:var(--_layer-raised);
}

.control-frame{
box-sizing:border-box;
display:flex;
align-items:center;
gap:var(--_space-inline-sm);
inline-size:100%;
block-size:var(--_target-size);
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control-frame:hover{
box-shadow:var(--_field-shadow-hover);
}

.control-frame:focus-within,
.control-shell.open .control-frame{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .control-frame{
border-color:var(--_danger-border);
}

.input{
flex:1 1 auto;
min-inline-size:0;
border:0;
background:transparent;
color:inherit;
font:inherit;
font-size:var(--_control-body-size);
line-height:1;
outline:none;
}

.input::-webkit-calendar-picker-indicator{
display:none;
}

.toggle{
display:inline-grid;
place-items:center;
inline-size:calc(var(--_target-size) * 0.75);
block-size:calc(var(--_target-size) * 0.75);
padding:0;
border:1px solid transparent;
border-radius:var(--_radius-round,9999px);
background:transparent;
color:inherit;
cursor:pointer;
}

.toggle:hover{
background:color-mix(in srgb,var(--_focus-ring) 10%,transparent);
}

.toggle:focus-visible{
outline:none;
border-color:color-mix(in srgb,var(--_focus-ring) 48%,var(--_border-subtle));
box-shadow:0 0 0 2px color-mix(in srgb,var(--_focus-ring) 35%,transparent);
}

.icon{
display:inline-grid;
place-items:center;
}

.icon violet-icon{
--violet-icon-size:max(0.9rem,calc(var(--_target-size) * 0.33));
}

.display{
display:none;
}

.panel{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
z-index:var(--_layer-popover);
inline-size:var(--_panel-inline-size,auto);
max-inline-size:calc(100vw - 8px);
padding:0;
border:0;
overflow:visible;
background:transparent;
color:inherit;

--violet-calendar-background:var(--_surface-floating);
--violet-calendar-shadow:var(--_shadow-floating);
}

.panel[hidden]{
display:none;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

.control-shell.open ~ .supporting,
.control-shell.open ~ .error{
visibility:hidden;
}

@media (forced-colors:active){
.control-frame{
border-color:ButtonText;
}

.control-frame:focus-within,
.control-shell.open .control-frame{
outline:2px solid Highlight;
outline-offset:1px;
}

.toggle:focus-visible{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
border-color:GrayText;
}
}
`,Qy=u`
    <div class="field" part="field" @focusout="${(t,e)=>t.handleFocusOut(e.event)}">
        ${v(t=>!!t.label,u`<label class="label" part="label" for="${t=>t.inputId}">${t=>t.label}</label>`)}
        <div class="${t=>`control-shell${t.open?" open":""}`}" part="control-shell">
            <div class="control-frame" part="control-frame">
                <input
                    id="${t=>t.inputId}"
                    class="input"
                    part="input"
                    type="date"
                    name="${t=>t.name}"
                    min="${t=>t.min}"
                    max="${t=>t.max}"
                    ?disabled="${t=>t.effectiveDisabled}"
                    ?required="${t=>t.required}"
                    aria-describedby="${t=>t.describedBy||null}"
                    aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                    @input="${(t,e)=>t.handleInput(e.event)}"
                    @change="${(t,e)=>t.handleCommit(e.event)}"
                    @keydown="${(t,e)=>t.handleInputKeydown(e.event)}"
                />
                <button
                    class="toggle"
                    part="toggle"
                    type="button"
                    ?disabled="${t=>t.effectiveDisabled}"
                    aria-label="${t=>t.value?"Change date":"Choose date"}"
                    aria-haspopup="dialog"
                    aria-expanded="${t=>String(t.open)}"
                    aria-controls="${t=>t.panelId}"
                    @click="${t=>t.toggleOpen()}"
                >
                    <span class="icon" aria-hidden="true">
                        <violet-icon icon="system/calendar" decorative></violet-icon>
                    </span>
                </button>
            </div>

            <div
                id="${t=>t.panelId}"
                class="panel"
                part="panel"
                role="dialog"
                aria-label="${t=>t.label?`${t.label} calendar`:"Choose date"}"
                popover="manual"
                hidden
                @keydown="${(t,e)=>t.handlePanelKeydown(e.event)}"
            >
                <violet-calendar
                    selection-mode="single"
                    locale="${t=>t.locale}"
                    value="${t=>t.value}"
                    min="${t=>t.min}"
                    max="${t=>t.max}"
                    @input="${(t,e)=>t.handleCalendarInput(e.event)}"
                    @pick="${(t,e)=>t.handleCalendarPick(e.event)}"
                    @change="${(t,e)=>t.handleCalendarChange(e.event)}"
                ></violet-calendar>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`<p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>`)}
        ${v(t=>!!t.displayErrorText,u`<p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>`)}
    </div>
`,ae=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;#n;#s;constructor(){super(),this.#t="",this.#o=null,this.#i=()=>{this.open&&!this.panelElement?.hidden&&this.#u()},this.#r=!1,this.#n=e=>{let i=e.composedPath().includes(this);this.#r=i,this.open&&!this.panelElement?.hidden&&!i&&this.hide()},this.#s=()=>{this.#r=!1},this.nativeValidationMessage="",this.#e=this.attachInternals(),this.open=!1,this.validationMessageText="",this.label="",this.supportingText="",this.errorText="",this.value="",this.name="",this.required=!1,this.disabled=!1,this.invalid=!1,this.min="",this.max="",this.locale="",this.size="natural",Dr+=1,this.inputId=`violet-date-picker-input-${Dr}`,this.supportingId=`violet-date-picker-supporting-${Dr}`,this.errorId=`violet-date-picker-error-${Dr}`,this.panelId=`violet-date-picker-panel-${Dr}`}connectedCallback(){super.connectedCallback(),this.ownerDocument.addEventListener("pointerdown",this.#n,!0),this.ownerDocument.addEventListener("click",this.#s,!0),this.ownerDocument.addEventListener("pointercancel",this.#s,!0),this.ownerDocument.addEventListener("keydown",this.#s,!0),window.addEventListener("resize",this.#i),window.addEventListener("scroll",this.#i,!0),this.#c(),this.#t=this.value,this.#l(),this.#a(!1)}disconnectedCallback(){this.#o?.(),this.#o=null,this.ownerDocument.removeEventListener("pointerdown",this.#n,!0),this.ownerDocument.removeEventListener("click",this.#s,!0),this.ownerDocument.removeEventListener("pointercancel",this.#s,!0),this.ownerDocument.removeEventListener("keydown",this.#s,!0),this.#r=!1,window.removeEventListener("resize",this.#i),window.removeEventListener("scroll",this.#i,!0),super.disconnectedCallback()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}get displayValue(){return this.value?pr(this.locale,this.value):""}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:this.nativeValidationMessage})}valueChanged(){this.#c(),this.#l()}disabledChanged(){this.#l()}requiredChanged(){this.#l()}invalidChanged(){this.#l()}errorTextChanged(){this.#l()}minChanged(){this.#l()}maxChanged(){this.#l()}openChanged(){this.#a(!0)}#a(e){if(!this.$fastController.isConnected)return;let i=this.panelElement;if(!i)return;if(this.shadowRoot?.querySelector(".control-shell")?.classList.toggle("open",this.open),this.#o?.(),this.#o=null,this.open){let r=jn(this),n=s=>{qn(i,s),this.#u()};r&&(this.#o=Wn(r,s=>{!this.open||!this.$fastController.isConnected||(s?n(!0):Ci(i))})),!r||Hi(r)?(n(!1),e&&requestAnimationFrame(()=>{this.open&&!this.panelElement?.hidden&&this.calendarElement?.shadowRoot?.querySelector('[tabindex="0"]')?.focus()})):Ci(i)}else Ci(i);e&&this.$emit("open-change",{open:this.open})}handleInput(e){e.stopPropagation();let i=e.currentTarget;this.value=i?.value??"",this.#l(),this.$emit("input",{value:this.value})}handleCommit(e){let i=e.currentTarget;this.value=i?.value??"",this.#l(),this.$emit("change",{value:this.value})}handleInputKeydown(e){return this.effectiveDisabled?!0:e.key==="ArrowDown"&&e.altKey?(e.preventDefault(),this.show(),!1):e.key==="Escape"&&this.open?(e.preventDefault(),this.hide(),!1):!0}handlePanelKeydown(e){return e.key==="Escape"&&this.open?(e.preventDefault(),e.stopPropagation(),this.hide(),this.inputElement?.focus(),!1):!0}handleFocusOut(e){let i=e.relatedTarget;return this.open&&!this.panelElement?.hidden&&!this.#r&&i instanceof Node&&i!==this&&!this.shadowRoot?.contains(i)&&this.hide(),!0}handleCalendarInput(e){return e.stopPropagation(),!0}handleCalendarChange(e){e.stopPropagation();let i=e.detail?.value??"";!i||i===this.value||(this.value=i,this.#l(),this.hide(),this.$emit("input",{value:this.value}),this.$emit("change",{value:this.value}),this.inputElement?.focus())}handleCalendarPick(e){return this.open&&(this.hide(),this.inputElement?.focus()),!0}show(){this.effectiveDisabled||(this.open=!0)}hide(){this.open=!1}toggleOpen(){this.open?this.hide():this.show()}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#t,this.#c(!0),this.#l()}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}get inputElement(){return this.shadowRoot?.querySelector(".input")}get panelElement(){return this.shadowRoot?.querySelector(".panel")}get calendarElement(){return this.shadowRoot?.querySelector("violet-calendar")}#c(e=!1){let i=this.inputElement;i&&(e||i.value!==this.value)&&(i.value=this.value)}#l(){if(this.effectiveDisabled){this.nativeValidationMessage="",this.validationMessageText="",this.#e.setFormValue(null),this.#e.setValidity({});return}let e=this.inputElement,i=this.required&&!this.value,o=(this.errorText??"").trim(),r=this.invalid?o||"Select a valid date.":"",n=this.value?!He(this.value):!1,s=this.value&&!n,a=!!(s&&He(this.min)&&this.value<this.min),l=!!(s&&He(this.max)&&this.value>this.max),d=i?"Please choose a date.":n?"Enter a valid date.":a?`Choose a date on or after ${this.min}.`:l?`Choose a date on or before ${this.max}.`:"";this.nativeValidationMessage=d,this.validationMessageText=r||d,this.#e.setFormValue(this.value||null),this.#e.setValidity({valueMissing:i,customError:!!r,badInput:n,rangeUnderflow:a,rangeOverflow:l},this.validationMessageText,e??void 0)}#u(){let e=this.panelElement,i=this.shadowRoot?.querySelector(".control-frame");if(!e||!i)return;let o=i.getBoundingClientRect(),r=Math.max(o.width,280);e.style.inlineSize=`${r}px`,e.style.left=`${Math.max(4,Math.min(o.left,window.innerWidth-r-4))}px`,e.style.top=`${Math.max(4,Math.min(o.bottom+4,window.innerHeight-320))}px`}};Ma([f],ae.prototype,"open",void 0);Ma([f],ae.prototype,"validationMessageText",void 0);Ma([f],ae.prototype,"nativeValidationMessage",void 0);c({mode:"boolean"})(ae.prototype,"open");c(ae.prototype,"label");c({attribute:"supporting-text"})(ae.prototype,"supportingText");c({attribute:"error-text"})(ae.prototype,"errorText");c(ae.prototype,"value");c(ae.prototype,"name");c({mode:"boolean"})(ae.prototype,"required");c({mode:"boolean"})(ae.prototype,"disabled");Y(ae.prototype);c({mode:"boolean"})(ae.prototype,"invalid");c(ae.prototype,"min");c(ae.prototype,"max");c(ae.prototype,"locale");c(ae.prototype,"size");var Ep={name:"violet-date-picker",template:Qy,styles:Xy,shadowOptions:{delegatesFocus:!0}};var Zy=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Vo=0,Jy=g`
    ${O}

:host{
position:relative;
display:grid;
}

:host([size="compact"]){
--violet-target-size:var(--_target-size-compact);
--violet-control-label-size:var(--_type-label-size-compact);
--violet-control-body-size:var(--_type-body-size-compact);
--violet-control-caption-size:var(--_type-caption-size-compact);
}

:host([size="natural"]){
--violet-target-size:var(--_target-size-natural);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

:host([size="comfortable"]){
--violet-target-size:var(--_target-size-comfortable);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-shell{
position:relative;
display:grid;
}

.control-shell.open{
z-index:var(--_layer-raised);
}

.trigger{
box-sizing:border-box;
display:grid;
grid-template-columns:minmax(0,1fr) auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-inline-sm);
inline-size:100%;
block-size:var(--_target-size);
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
cursor:pointer;
font-family:inherit;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
text-align:start;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.trigger:hover{
box-shadow:var(--_field-shadow-hover);
}

.trigger:focus-visible,
.control-shell.open .trigger{
outline:none;
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .trigger{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .trigger{
border-color:var(--_danger-border);
}

.segment{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.segment.placeholder{
color:var(--_field-placeholder);
}

.separator{
color:var(--_text-muted);
}

.icon{
display:inline-grid;
place-items:center;
color:var(--_text-muted);
}

.icon violet-icon{
--violet-icon-size:max(0.9rem,calc(var(--_target-size) * 0.33));
}

.panel{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
z-index:var(--_layer-popover);
inline-size:var(--_panel-inline-size,auto);
max-inline-size:calc(100vw - 8px);
padding:0;
border:0;
overflow:visible;
background:transparent;
color:inherit;

--violet-calendar-background:var(--_surface-floating);
--violet-calendar-shadow:var(--_shadow-floating);
}

.panel[hidden]{
display:none;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

.control-shell.open ~ .supporting,
.control-shell.open ~ .error{
visibility:hidden;
}

@media (forced-colors:active){
.trigger{
border-color:ButtonText;
}

.trigger:focus-visible,
.control-shell.open .trigger{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .trigger{
border-color:GrayText;
}
}
`,ex=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`<div class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</div>`)}
        <div class="${t=>`control-shell${t.open?" open":""}`}" part="control-shell">
            <button
                id="${t=>t.triggerId}"
                class="trigger"
                part="trigger"
                type="button"
                ?disabled="${t=>t.disabled}"
                aria-haspopup="dialog"
                aria-expanded="${t=>String(t.open)}"
                aria-controls="${t=>t.panelId}"
                aria-labelledby="${t=>t.labelledBy}"
                aria-describedby="${t=>t.describedBy||null}"
                aria-invalid="${t=>!t.disabled&&t.invalid?"true":"false"}"
                @click="${t=>t.toggleOpen()}"
                @keydown="${(t,e)=>t.handleTriggerKeydown(e.event)}"
            >
                <span class="${t=>`segment${t.start?"":" placeholder"}`}">${t=>t.startDisplay}</span>
                <span class="separator" aria-hidden="true">-</span>
                <span class="${t=>`segment${t.end?"":" placeholder"}`}">${t=>t.endDisplay}</span>
                <span class="icon" aria-hidden="true">
                    <violet-icon icon="system/calendar" decorative></violet-icon>
                </span>
            </button>

            <div
                id="${t=>t.panelId}"
                class="panel"
                part="panel"
                popover="manual"
                hidden
                @keydown="${(t,e)=>t.handlePanelKeydown(e.event)}"
            >
                <violet-calendar
                    selection-mode="range"
                    locale="${t=>t.locale}"
                    start="${t=>t.start}"
                    end="${t=>t.end}"
                    min="${t=>t.min}"
                    max="${t=>t.max}"
                    @input="${(t,e)=>t.handleCalendarInput(e.event)}"
                    @change="${(t,e)=>t.handleCalendarChange(e.event)}"
                ></violet-calendar>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`<p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>`)}
        ${v(t=>!!t.displayErrorText,u`<p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>`)}
    </div>
`,_e=class extends b{#e=null;#t=()=>{this.open&&!this.panelElement?.hidden&&this.#r()};#o=e=>{!this.open||this.panelElement?.hidden||e.composedPath().includes(this)||this.hide()};constructor(){super(),this.open=!1,this.label="",this.supportingText="",this.errorText="",this.start="",this.end="",this.min="",this.max="",this.locale="",this.required=!1,this.disabled=!1,this.invalid=!1,this.size="natural",Vo+=1,this.triggerId=`violet-date-range-picker-trigger-${Vo}`,this.labelId=`violet-date-range-picker-label-${Vo}`,this.supportingId=`violet-date-range-picker-supporting-${Vo}`,this.errorId=`violet-date-range-picker-error-${Vo}`,this.panelId=`violet-date-range-picker-panel-${Vo}`}connectedCallback(){super.connectedCallback(),this.ownerDocument.addEventListener("pointerdown",this.#o,!0),window.addEventListener("resize",this.#t),window.addEventListener("scroll",this.#t,!0),this.#i(!1)}disconnectedCallback(){this.#e?.(),this.#e=null,this.ownerDocument.removeEventListener("pointerdown",this.#o,!0),window.removeEventListener("resize",this.#t),window.removeEventListener("scroll",this.#t,!0),super.disconnectedCallback()}get value(){return{start:this.start||null,end:this.end||null}}get labelledBy(){return this.label?`${this.labelId} ${this.triggerId}`:this.triggerId}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.disabled,errorText:this.errorText})}get startDisplay(){return this.start?pr(this.locale,this.start):"Start date"}get endDisplay(){return this.end?pr(this.locale,this.end):"End date"}openChanged(){this.#i(!0)}#i(e){if(!this.$fastController.isConnected)return;let i=this.panelElement;if(i){if(this.#e?.(),this.#e=null,this.open){let o=jn(this),r=n=>{qn(i,n),this.#r()};o&&(this.#e=Wn(o,n=>{!this.open||!this.$fastController.isConnected||(n?r(!0):Ci(i))})),!o||Hi(o)?(r(!1),e&&requestAnimationFrame(()=>{this.open&&!this.panelElement?.hidden&&this.calendarElement?.shadowRoot?.querySelector('[tabindex="0"]')?.focus()})):Ci(i)}else Ci(i);e&&this.$emit("open-change",{open:this.open})}}toggleOpen(){this.disabled||(this.open?this.hide():this.show())}show(){this.disabled||(this.open=!0)}hide(){this.open=!1}handleTriggerKeydown(e){return this.disabled?!0:e.key==="ArrowDown"||e.key==="Enter"||e.key===" "?(e.preventDefault(),this.show(),!1):e.key==="Escape"&&this.open?(e.preventDefault(),this.hide(),!1):!0}handlePanelKeydown(e){return e.key==="Escape"&&this.open?(e.preventDefault(),e.stopPropagation(),this.hide(),this.shadowRoot?.getElementById(this.triggerId)?.focus(),!1):!0}handleCalendarInput(e){return e.stopPropagation(),!0}handleCalendarChange(e){e.stopPropagation();let i=e.detail?.start??"",o=e.detail?.end??"";i===this.start&&o===this.end||(this.start=i,this.end=o,this.$emit("input",{start:this.start,end:this.end}),this.$emit("change",{start:this.start,end:this.end}),this.start&&this.end&&(this.hide(),this.shadowRoot?.getElementById(this.triggerId)?.focus()))}checkValidity(){return!(this.invalid||this.required&&(!this.start||!this.end)||this.start&&this.end&&this.start>this.end)}get panelElement(){return this.shadowRoot?.querySelector(".panel")}get calendarElement(){return this.shadowRoot?.querySelector("violet-calendar")}#r(){let e=this.panelElement,i=this.shadowRoot?.querySelector(".trigger");if(!e||!i)return;let o=i.getBoundingClientRect(),r=Math.max(o.width,320);e.style.inlineSize=`${r}px`,e.style.left=`${Math.max(4,Math.min(o.left,window.innerWidth-r-4))}px`,e.style.top=`${Math.max(4,Math.min(o.bottom+4,window.innerHeight-360))}px`}};Zy([f],_e.prototype,"open",void 0);c({mode:"boolean"})(_e.prototype,"open");c(_e.prototype,"label");c({attribute:"supporting-text"})(_e.prototype,"supportingText");c({attribute:"error-text"})(_e.prototype,"errorText");c(_e.prototype,"start");c(_e.prototype,"end");c(_e.prototype,"min");c(_e.prototype,"max");c(_e.prototype,"locale");c({mode:"boolean"})(_e.prototype,"required");c({mode:"boolean"})(_e.prototype,"disabled");c({mode:"boolean"})(_e.prototype,"invalid");c(_e.prototype,"size");var Tp={name:"violet-date-range-picker",template:ex,styles:Jy,shadowOptions:{delegatesFocus:!0}};var Ap=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Ip=0,tx=g`
    ${$}

:host{
--_dialog-border-width:var(--violet-dialog-border-width,var(--_card-border-width,1px));
--_dialog-padding:var(--violet-dialog-padding,var(--_space-md));
--_dialog-width:var(--violet-dialog-width,35rem);
--_dialog-margin:var(--violet-dialog-margin,2rem);
--_dialog-max-height:var(--violet-dialog-max-height,85vh);
--_dialog-radius:var(--violet-dialog-radius,calc(var(--_radius-lg) + 4px));
--_dialog-background:var(--violet-dialog-background,var(--_surface-floating));
--_dialog-shadow:var(--violet-dialog-shadow,var(--_shadow-floating));
--_dialog-backdrop:var(--violet-dialog-backdrop,rgba(0,0,0,0.4));
--_dialog-backdrop-off:transparent;
}

:host([no-backdrop]){
--_dialog-backdrop:transparent;
}

:host([padding="none"]){
--_dialog-padding:var(--violet-dialog-padding,0);
}

:host([padding="small"]){
--_dialog-padding:var(--violet-dialog-padding,var(--_space-sm));
}

:host([padding="large"]){
--_dialog-padding:var(--violet-dialog-padding,var(--_space-lg));
}

dialog{
box-sizing:border-box;
flex-direction:column;
inline-size:var(--_dialog-width);
max-inline-size:calc(100vw - var(--_dialog-margin));
max-block-size:min(var(--_dialog-max-height),calc(100vh - var(--_dialog-margin)));
margin:auto;
padding:0;

border:var(--_dialog-border-width) solid transparent;
border-radius:var(--_dialog-radius);
background:var(--_dialog-background);
box-shadow:var(--_dialog-shadow);
color:inherit;
font-family:inherit;
overflow:hidden;






opacity:0;
transition:
opacity var(--_duration-base) var(--_easing-standard),
display var(--_duration-base) var(--_easing-standard) allow-discrete,
overlay var(--_duration-base) var(--_easing-standard) allow-discrete;
}







dialog[open]{
display:flex;
opacity:1;

@starting-style{
opacity:0;
}
}


dialog[open][data-initial-open]{
transition:none;

@starting-style{
opacity:1;
}
}

dialog::backdrop{
background:var(--_dialog-backdrop-off);
transition:
background var(--_duration-base) var(--_easing-standard),
display var(--_duration-base) var(--_easing-standard) allow-discrete,
overlay var(--_duration-base) var(--_easing-standard) allow-discrete;
}

dialog[open]::backdrop{
background:var(--_dialog-backdrop);

@starting-style{
background:var(--_dialog-backdrop-off);
}
}

dialog[open][data-initial-open]::backdrop{
transition:none;

@starting-style{
background:var(--_dialog-backdrop);
}
}

.header{
display:flex;
align-items:center;
gap:var(--_space-sm);

padding:var(--_dialog-padding) var(--_dialog-padding) 0;
border-block-end:var(--_dialog-border-width) solid transparent;
}

.header[hidden]{
display:none;
}

.title{
flex:1;
font-family:var(--violet-font-family-heading,var(--violet-font-family,var(--violet-font-family-body)));
font-size:var(--violet-type-heading-section-size,18px);
line-height:var(--violet-type-heading-section-line,24px);
font-weight:var(--violet-type-heading-section-weight,600);
letter-spacing:-0.01em;
min-inline-size:0;
}

.close-button{
flex-shrink:0;
}

.close-button[hidden]{
display:none;
}

.body{
flex:1;
padding:var(--_dialog-padding);
overflow-y:auto;
font-size:var(--_body-size);
line-height:var(--_body-line);
}

.footer{
display:flex;
align-items:center;
justify-content:flex-end;
gap:var(--_space-sm);
padding:var(--_dialog-padding);
border-block-start:var(--_dialog-border-width) solid var(--_border-subtle);

background:var(--_surface-subtle);
}

.footer[hidden]{
display:none;
}

@media (forced-colors:active){

dialog{
forced-color-adjust:none;
border:var(--_dialog-border-width) solid ButtonText;
background:Canvas;
box-shadow:none;
color:CanvasText;
}

slot{
forced-color-adjust:auto;
}

dialog::backdrop{
background:var(--_dialog-backdrop);
}

.header{
border-block-end-color:ButtonText;
}

.footer{
border-block-start-color:ButtonText;
background:Canvas;
}
}
`,ix=u`
    <dialog
        part="dialog"
        id="${t=>t.dialogId}"
        aria-labelledby="${t=>t.hasTitle?t.titleId:void 0}"
        aria-label="${t=>t.hasTitle?void 0:"Dialog"}"
        @close="${(t,e)=>t.handleClose(e.event)}"
        @cancel="${(t,e)=>t.handleCancel(e.event)}"
    >
        <div class="header" part="header" ?hidden="${t=>!t.hasTitle&&t.noCloseButton}">
            <span class="title" part="title" id="${t=>t.titleId}">
                <slot name="title" @slotchange="${t=>t.handleTitleSlotChange()}"></slot>
            </span>
            <violet-icon-button
                class="close-button"
                part="close-button"
                ?hidden="${t=>t.noCloseButton}"
                appearance="quiet"
                label="Close"
                @click="${t=>t.requestClose("close-button")}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
        <div class="body" part="body" id="${t=>t.bodyId}" tabindex="${t=>t.bodyScrollable?"0":null}">
            <slot @slotchange="${t=>t.handleBodySlotChange()}"></slot>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.hasFooter}">
            <slot name="footer" @slotchange="${t=>t.handleFooterSlotChange()}"></slot>
        </div>
    </dialog>
`;function $p(){let t=document.activeElement;for(;t?.shadowRoot?.activeElement;)t=t.shadowRoot.activeElement;return t}function ox(t,e){let i=e;for(;i;){if(i===t)return!0;let o=i.getRootNode();i=i.parentNode??(o instanceof ShadowRoot?o.host:null)}return!1}var nt=class extends b{#e;#t;#o;#i;#r;#n;#s;#a;constructor(){super(),this.returnFocusTo=null,this.#e=null,this.#t=!1,this.#o=!1,this.#i=void 0,this.#r=0,this.#n=!1,this.#s=null,this.#a=0,this.#p=i=>{i.key!=="Escape"||i.isComposing||(this.#n=!0,window.clearTimeout(this.#r),this.#r=window.setTimeout(()=>{this.#n=!1}))},this.hasTitle=!1,this.hasFooter=!1,this.bodyScrollable=!1,this.open=!1,this.type="modal",this.padding="medium",this.noCloseButton=!1,this.noBackdrop=!1;let e=Ip;Ip+=1,this.dialogId=`violet-dialog-${e}`,this.titleId=`violet-dialog-title-${e}`,this.bodyId=`violet-dialog-body-${e}`}get returnValue(){return this.#c?.returnValue??""}set returnValue(e){let i=this.#c;i&&(i.returnValue=e)}get#c(){return this.shadowRoot?.querySelector("dialog")??null}show(){this.open=!0}hide(e){let i=this.#c;i&&e!==void 0&&(i.returnValue=e),this.open=!1}openChanged(){this.$fastController.isConnected&&(this.#i===void 0&&(this.#i=null),this.open?this.#l():this.#u())}typeChanged(){this.#w()}connectedCallback(){super.connectedCallback(),this.open&&this.#l(!0)}disconnectedCallback(){this.#h(!1),this.#i=void 0,this.#v(),this.#c&&delete this.#c.dataset.initialOpen,this.#s?.disconnect(),this.#s=null,super.disconnectedCallback()}handleClose(e){this.#c?.open||(this.#s?.disconnect(),this.bodyScrollable=!1,this.open&&(this.#h(!1),this.#i===void 0&&(this.#i="keyboard"),this.#o=!0,this.open=!1,this.#o=!1,this.#s?.disconnect(),this.bodyScrollable=!1,this.#m(!this.#f(!0)),this.#d(!1)))}handleBodySlotChange(){this.open&&this.#g()}handleCancel(e){e.preventDefault();let i=!this.#n&&this.#c?.getAttribute("closedby")==="any";this.requestClose(i?"overlay":"keyboard")}requestClose(e){let i=new CustomEvent("request-close",{bubbles:!0,composed:!0,cancelable:!0,detail:{source:e}});this.dispatchEvent(i),i.defaultPrevented||(this.open&&this.#c?.open&&(this.#i=e),this.hide())}handleTitleSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="title"]');this.hasTitle=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}handleFooterSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="footer"]');this.hasFooter=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}#l(e=!1){let i=this.#c;if(!i||i.open){this.#i=void 0,i?.open&&this.isConnected&&this.#h(!0);return}this.#v(),e?i.dataset.initialOpen="":delete i.dataset.initialOpen,this.#e=$p(),this.#t=!0;let o=this.returnFocusTo;o?.isConnected&&!o.matches(":focus-within")&&o.focus({preventScroll:!0}),this.#w(),this.type==="non-modal"?i.show():i.showModal(),e&&(this.#a=requestAnimationFrame(()=>{this.#a=requestAnimationFrame(()=>{this.#a=0,this.isConnected&&i.open&&delete i.dataset.initialOpen})})),this.#g(),this.#h(!0),this.#d(!0)}#u(){let e=this.#c;if(this.#v(),e&&delete e.dataset.initialOpen,!e?.open){this.#o||(this.#h(!1),this.#d(!1));return}if(!this.#o){let i=this.#f(!1);e.close(),this.#m(!i),this.#h(!1),this.#d(!1)}}#d(e){let i=this.#i;this.#i=void 0,this.$emit("open-change",i?{open:e,reason:i}:{open:e})}#h(e){let i=this.ownerDocument;i.removeEventListener("keydown",this.#p,!0),window.clearTimeout(this.#r),this.#n=!1,e&&i.addEventListener("keydown",this.#p,!0)}#p;#f(e){let i=$p();if(!i||i===document.body||!i.isConnected)return!1;let o=r=>!!(r&&ox(r,i));return!o(this)&&!(e&&i===this.#e)&&!o(this.returnFocusTo)}#m(e=!0){if(!this.#t)return;this.#t=!1;let i=this.#e;if(this.#e=null,!e)return;let o=this.returnFocusTo?.isConnected?this.returnFocusTo:i;o instanceof HTMLElement&&o.isConnected&&o.focus()}#v(){this.#a&&(cancelAnimationFrame(this.#a),this.#a=0)}#g(){let e=this.shadowRoot?.querySelector(".body");if(!e)return;this.#s??=new ResizeObserver(()=>this.#x()),this.#s.disconnect(),this.#s.observe(e);let i=e.querySelector("slot");for(let o of i?.assignedElements({flatten:!0})??[])this.#s.observe(o);this.#x()}#x(){let e=this.shadowRoot?.querySelector(".body");this.bodyScrollable=!!(e&&e.scrollHeight>e.clientHeight)}#w(){let e=this.#c;e&&(this.type==="alert"?(e.setAttribute("role","alertdialog"),e.setAttribute("aria-describedby",this.bodyId),e.setAttribute("closedby","closerequest")):this.type==="non-modal"?(e.removeAttribute("role"),e.removeAttribute("aria-describedby"),e.setAttribute("closedby","any")):(e.removeAttribute("role"),e.removeAttribute("aria-describedby"),e.setAttribute("closedby","closerequest")))}};Ap([f],nt.prototype,"hasTitle",void 0);Ap([f],nt.prototype,"hasFooter",void 0);f(nt.prototype,"bodyScrollable");c({mode:"boolean"})(nt.prototype,"open");c(nt.prototype,"type");c(nt.prototype,"padding");c({attribute:"no-close-button",mode:"boolean"})(nt.prototype,"noCloseButton");c({attribute:"no-backdrop",mode:"boolean"})(nt.prototype,"noBackdrop");var Rp={name:"violet-dialog",template:ix,styles:tx};var rx=g`
    ${$}

:host{
display:block;
--_divider-color:var(--_border-subtle);
--_divider-thickness:1px;
--_divider-min-block-size:1.5rem;
}

:host([appearance="strong"]){
--_divider-color:color-mix(in srgb,var(--_border-subtle) 45%,var(--_text-secondary));
}

:host([orientation="vertical"]){
display:inline-flex;
align-self:stretch;
}

.rule{
margin:0;
border:0;
background:var(--_divider-color);
color:inherit;
flex:none;
}

.rule.horizontal{
display:block;
inline-size:100%;
block-size:var(--_divider-thickness);
}

.rule.vertical{
display:block;
inline-size:var(--_divider-thickness);
min-block-size:var(--_divider-min-block-size);
block-size:100%;
}

@media (forced-colors:active){
.rule{
forced-color-adjust:none;
background:ButtonText;
}
}
`,nx=u`
    ${v(t=>t.orientation==="vertical",u`
            <div
                class="rule vertical"
                part="rule"
                role="${t=>t.decorative?"presentation":"separator"}"
                aria-hidden="${t=>t.decorative?"true":"false"}"
                aria-orientation="${t=>t.decorative?null:"vertical"}"
            ></div>
        `)}
    ${v(t=>t.orientation!=="vertical",u`
            <hr class="rule horizontal" part="rule" aria-hidden="${t=>t.decorative?"true":"false"}" />
        `)}
`,ji=class extends b{constructor(){super(),this.appearance="subtle",this.orientation="horizontal",this.decorative=!1}};c(ji.prototype,"appearance");c(ji.prototype,"orientation");c({mode:"boolean"})(ji.prototype,"decorative");var Dp={name:"violet-divider",template:nx,styles:rx};var Fp=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},sx=g`
    ${$}

:host{
display:block;
--_empty-padding:var(--_space-lg);
--_empty-gap:var(--_space-md);
--_empty-background:transparent;
--_empty-border:transparent;
--_empty-shadow:none;
--_empty-align:center;
}

:host([appearance="subtle"]){
--_empty-background:color-mix(in srgb,var(--_surface-subtle) 60%,var(--_surface-card));
--_empty-border:transparent;
}


:host([appearance="outline"]){
--_empty-background:transparent;
--_empty-border:color-mix(in srgb,var(--violet-color-border-strong,#6b7d6e) 60%,transparent);
}

:host([orientation="horizontal"]){
--_empty-align:start;
}

.root{
box-sizing:border-box;
display:grid;
gap:var(--_empty-gap);
justify-items:var(--_empty-align);
padding:var(--_empty-padding);
border:1px solid var(--_empty-border);
border-radius:var(--_radius-lg);
background:var(--_empty-background);
box-shadow:var(--_empty-shadow);
text-align:var(--_empty-align);
}

:host([appearance="outline"]) .root{
border-style:dashed;
}

:host([orientation="horizontal"]) .root{
grid-template-columns:auto minmax(0,1fr);
align-items:center;
text-align:start;
}

.media{
display:grid;
justify-items:inherit;
min-inline-size:0;
}

.media[hidden]{
display:none;
}

.body{
display:grid;
gap:var(--_space-stack-xs);
min-inline-size:0;
}

.heading,
.message{
justify-self:inherit;
}

.heading[hidden],
.message[hidden],
.actions[hidden]{
display:none;
}

.body-slot::slotted(*){
margin:0;
}

.actions{
display:flex;
flex-wrap:wrap;
gap:var(--_space-sm);
justify-content:inherit;
margin-block-start:var(--_space-stack-sm);
}

@media (forced-colors:active){
.root{
forced-color-adjust:none;
background:Canvas;
border-color:ButtonText;
box-shadow:none;
}
}
`,ax=u`
    <div class="root" part="root">
        <div class="media" part="media" ?hidden="${t=>!t.hasMedia}">
            <slot name="media" @slotchange="${t=>t.handleMediaSlotChange()}"></slot>
        </div>
        <div class="body" part="body">
            <violet-text class="heading" part="heading" as="h3" variant="title-sm" ?hidden="${t=>!t.heading}">
                ${t=>t.heading}
            </violet-text>
            <violet-text class="message" part="message" as="p" variant="body" tone="secondary" ?hidden="${t=>!t.message}">
                ${t=>t.message}
            </violet-text>
            <slot class="body-slot" @slotchange="${t=>t.handleDefaultSlotChange()}"></slot>
            <div class="actions" part="actions" ?hidden="${t=>!t.hasActions}">
                <slot name="actions" @slotchange="${t=>t.handleActionsSlotChange()}"></slot>
            </div>
        </div>
    </div>
`,Vt=class extends b{constructor(){super(),this.hasMedia=!1,this.hasActions=!1,this.heading="",this.message="",this.appearance="plain",this.orientation="vertical"}handleMediaSlotChange(){this.hasMedia=this.#e('slot[name="media"]')}handleActionsSlotChange(){this.hasActions=this.#e('slot[name="actions"]')}handleDefaultSlotChange(){}#e(e){return(this.shadowRoot?.querySelector(e)?.assignedNodes({flatten:!0})??[]).some(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():!0)}};Fp([f],Vt.prototype,"hasMedia",void 0);Fp([f],Vt.prototype,"hasActions",void 0);c(Vt.prototype,"heading");c(Vt.prototype,"message");c(Vt.prototype,"appearance");c(Vt.prototype,"orientation");var Mp={name:"violet-empty-state",template:ax,styles:sx};var lx=g`
    ${$}

:host{
display:block;
min-inline-size:0;
}

:host([hidden]){
display:none;
}

.message,
.suggestion{
margin:0;
overflow-wrap:anywhere;
}

.suggestion{
color:var(--_text-secondary);
}

.retry violet-spinner{
color:currentColor;
}
`,cx=u`
    <violet-alert class="alert" part="alert" tone="danger" announcement="assertive">
        ${v(t=>!!t.heading,u`<span slot="title" part="heading">${t=>t.heading}</span>`)}
        <p class="message" part="message" ?hidden="${t=>!t.message}">${t=>t.message}</p>
        <p class="suggestion" part="suggestion" ?hidden="${t=>!t.suggestion}">${t=>t.suggestion}</p>
        ${v(t=>t.retryable,u`
                <violet-button
                    class="retry"
                    part="retry-button"
                    slot="actions"
                    appearance="secondary"
                    aria-description="${t=>t.busy?"Working":null}"
                    @click="${t=>t.handleRetry()}"
                >
                    ${v(t=>t.busy,u`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
                    ${t=>t.retryLabel}
                </violet-button>
            `)}
    </violet-alert>
`,Ot=class extends b{constructor(){super(),this.heading="",this.message="",this.suggestion="",this.retryable=!1,this.retryLabel="Retry",this.busy=!1}handleRetry(){this.busy||this.$emit("retry")}};c(Ot.prototype,"heading");c(Ot.prototype,"message");c(Ot.prototype,"suggestion");c({mode:"boolean"})(Ot.prototype,"retryable");c({attribute:"retry-label"})(Ot.prototype,"retryLabel");c({mode:"boolean"})(Ot.prototype,"busy");var Vp={name:"violet-error-notice",template:cx,styles:lx};var J=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Fr="__violet-file-explorer-root__",ki=class{constructor(e){this.value=e,this.name="",this.expanded=!1,this.expandable=!1,this.children=[]}};J([f],ki.prototype,"value",void 0);J([f],ki.prototype,"name",void 0);J([f],ki.prototype,"expanded",void 0);J([f],ki.prototype,"expandable",void 0);J([f],ki.prototype,"children",void 0);var Mr=class{constructor(e,i){this.id=e,this.name=i}};J([f],Mr.prototype,"id",void 0);J([f],Mr.prototype,"name",void 0);var xt=class{constructor(e){this.id=e,this.name="",this.kind="file",this.meta="",this.icon="",this.selected=!1,this.disabled=!1,this.active=!1}get accessibleName(){return[this.name,this.meta,this.kind==="folder"?"folder":""].filter(Boolean).join(", ")}};J([f],xt.prototype,"id",void 0);J([f],xt.prototype,"name",void 0);J([f],xt.prototype,"kind",void 0);J([f],xt.prototype,"meta",void 0);J([f],xt.prototype,"icon",void 0);J([f],xt.prototype,"selected",void 0);J([f],xt.prototype,"disabled",void 0);J([f],xt.prototype,"active",void 0);var dx=g`
    ${O}
    ${$}

:host{
display:block;
container-type:inline-size;
block-size:var(--violet-file-explorer-block-size,24rem);
min-inline-size:0;

--_explorer-nav-size:var(--violet-file-explorer-nav-inline-size,14rem);
--_explorer-radius:var(--violet-file-explorer-radius,var(--_radius-lg));
--_explorer-padding:var(--violet-file-explorer-padding,var(--_space-stack-sm));
--_row-radius:var(--violet-file-explorer-row-radius,var(--_radius-md));
--_row-background-hover:var(--violet-file-explorer-row-background-hover,var(--_surface-subtle));
--_row-background-selected:var(--violet-file-explorer-row-background-selected,var(--_surface-hover));
--_row-border-selected:var(--violet-file-explorer-row-border-selected,var(--_border-subtle));
--_danger-text:var(--violet-color-state-danger-foreground,#c42a1a);
}

.explorer{
box-sizing:border-box;
display:grid;
grid-template-rows:auto minmax(0,1fr) auto;
block-size:100%;
min-block-size:0;
border:1px solid var(--_border-subtle);
border-radius:var(--_explorer-radius);
background:var(--_surface-card);
overflow:hidden;
}

.toolbar{
display:flex;
flex-wrap:wrap;
align-items:center;
justify-content:space-between;
gap:var(--_space-inline-md);
padding:var(--_space-stack-xs) var(--_explorer-padding);
border-block-end:1px solid var(--_border-subtle);
min-block-size:var(--_target-size);
}

.actions{
display:flex;
align-items:center;
gap:var(--_space-inline-md);
margin-inline-start:auto;
}

.body{
display:grid;
grid-template-columns:minmax(8rem,var(--_explorer-nav-size)) minmax(0,1fr);
min-block-size:0;
}

violet-tree{
--violet-tree-row-background-selected:var(--_row-background-selected);
--violet-tree-row-background-hover:var(--_row-background-hover);
--violet-tree-row-border-selected:var(--_row-border-selected);
}

.nav{
min-inline-size:0;
min-block-size:0;
overflow:auto;
padding:var(--_space-stack-xs);
border-inline-end:1px solid var(--_border-subtle);
}

.content{
position:relative;
display:flex;
flex-direction:column;
min-inline-size:0;
min-block-size:0;
overflow:auto;
padding:var(--_space-stack-xs);
outline:none;
}

.list{
display:grid;
gap:0;
outline:none;
}

.row{
box-sizing:border-box;
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-inline-md);
min-block-size:var(--_target-size);
padding-block:var(--_space-stack-2xs);
padding-inline:var(--_space-inline-md);
border-radius:var(--_row-radius);
color:var(--_text-primary);
cursor:pointer;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
outline:none;
user-select:none;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard);
}

.row:hover{
background:var(--_row-background-hover);
}

.row[aria-selected="true"]{
background:var(--_row-background-selected);
box-shadow:inset 0 0 0 1px var(--_row-border-selected);
}

.row:focus-visible{
box-shadow:inset 0 0 0 2px var(--_focus-ring);
}

.row[aria-selected="true"]:focus-visible{
box-shadow:
inset 0 0 0 1px var(--_row-border-selected),
inset 0 0 0 3px var(--_focus-ring);
}

.row[aria-disabled="true"]{
color:var(--_text-muted);
cursor:not-allowed;
opacity:0.75;
}

.row-icon{
--violet-icon-size:1.125rem;
color:var(--_text-secondary);
}

.name{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.meta{
color:var(--_text-secondary);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
white-space:nowrap;
}

.state{
display:grid;
flex:1;
place-content:center;
justify-items:center;
gap:var(--_space-stack-sm);
padding:var(--_space-stack-sm);
color:var(--_text-secondary);
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
text-align:center;
}

.state.loading{
display:flex;
flex:none;
align-items:center;
justify-content:center;
gap:var(--_space-inline-md);
}

.state.loading:only-child{
flex:1;
}

.error-message{
margin:0;
color:var(--_danger-text);
}

.footer{
padding:var(--_space-stack-xs) var(--_explorer-padding);
border-block-start:1px solid var(--_border-subtle);
}

.footer[hidden]{
display:none;
}

.sr-only{
position:absolute;
inline-size:1px;
block-size:1px;
margin:-1px;
padding:0;
overflow:hidden;
clip-path:inset(50%);
white-space:nowrap;
border:0;
}

@container (max-width:34rem){
.body{
grid-template-columns:minmax(0,1fr);
grid-template-rows:minmax(0,auto) minmax(0,1fr);
}

.nav{
max-block-size:8rem;
border-inline-end:0;
border-block-end:1px solid var(--_border-subtle);
}
}

@media (forced-colors:active){
.explorer{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:CanvasText;
}

.row{
forced-color-adjust:none;
color:CanvasText;
}

.row[aria-selected="true"]{
background:Canvas;
box-shadow:inset 0 0 0 2px Highlight;
}

.row:focus-visible{
box-shadow:inset 0 0 0 2px Highlight;
outline:2px solid Highlight;
}
}
`,Op=u`
    <violet-tree-item
        value="${t=>t.value}"
        ?expanded="${t=>t.expanded}"
        ?expandable="${t=>t.expandable}"
    >
        <violet-icon slot="start" icon="system/folder" decorative></violet-icon>
        ${t=>t.name}
        ${B(t=>t.children,(t,e)=>Op,{recycle:!1})}
    </violet-tree-item>
`,ux=u`
    <violet-breadcrumb-item
        href="#"
        data-folder-id="${t=>t.id}"
        @click="${(t,e)=>e.parent.handleCrumbClick(t,e.event)}"
    >
        ${t=>t.name}
    </violet-breadcrumb-item>
`,hx=u`
    <div
        class="row"
        part="row"
        role="option"
        data-item-id="${t=>t.id}"
        data-kind="${t=>t.kind}"
        tabindex="${t=>t.active?"0":"-1"}"
        aria-label="${t=>t.accessibleName}"
        aria-selected="${(t,e)=>e.parent.selectionMode==="none"?null:String(t.selected)}"
        aria-disabled="${t=>t.disabled?"true":null}"
        @click="${(t,e)=>e.parent.handleRowClick(t,e.event)}"
        @dblclick="${(t,e)=>e.parent.handleRowDoubleClick(t)}"
    >
        <violet-icon
            class="row-icon"
            part="row-icon"
            icon="${t=>t.icon}"
            decorative
        ></violet-icon>
        <span class="name" part="name">${t=>t.name}</span>
        <span class="meta" part="meta">${t=>t.meta}</span>
    </div>
`,px=u`
    <div class="explorer" part="explorer" role="group" aria-label="${t=>t.label||"File explorer"}">
        <div class="toolbar" part="toolbar">
            <violet-breadcrumb part="breadcrumb" label="Folder path">
                ${B(t=>t.crumbs,ux,{recycle:!1})}
            </violet-breadcrumb>
            <div class="actions" part="actions">
                <slot name="actions"></slot>
            </div>
        </div>
        <div class="body" part="body">
            <div class="nav" part="navigation">
                <violet-tree
                    part="tree"
                    aria-label="Folders"
                    value="${t=>t.treeValue}"
                    @change="${(t,e)=>t.handleTreeChange(e.event)}"
                    @expanded-change="${(t,e)=>t.handleTreeExpandedChange(e.event)}"
                >
                    ${B(t=>t.folderTree,Op,{recycle:!1})}
                </violet-tree>
            </div>
            <div
                class="content"
                part="content"
                tabindex="-1"
                aria-busy="${t=>t.isLoading?"true":"false"}"
            >
                ${v(t=>t.isLoading,u`
                        <div class="state loading" part="loading-state" role="status">
                            <violet-spinner size="sm" label="Loading folder contents"></violet-spinner>
                            <span>Loading…</span>
                        </div>
                    `)}
                ${v(t=>!!t.loadError,u`
                        <div class="state" part="error-state" role="alert">
                            <p class="error-message" part="error-text">${t=>t.loadError}</p>
                            <violet-button appearance="secondary" @click="${t=>t.handleRetry()}">
                                Try again
                            </violet-button>
                        </div>
                    `)}
                ${v(t=>t.isEmpty,u`
                        <div class="state" part="empty-state">
                            <slot name="empty">
                                <violet-empty-state
                                    heading="This folder is empty"
                                    appearance="plain"
                                ></violet-empty-state>
                            </slot>
                        </div>
                    `)}
                ${v(t=>t.rows.length>0&&!t.loadError,u`
                        <div
                            class="list"
                            part="list"
                            role="listbox"
                            aria-label="${t=>t.listLabel}"
                            aria-multiselectable="${t=>t.selectionMode==="multiple"?"true":null}"
                            @keydown="${(t,e)=>t.handleListKeydown(e.event)}"
                            @focusin="${(t,e)=>t.handleListFocusIn(e.event)}"
                        >
                            ${B(t=>t.rows,hx,{recycle:!1})}
                        </div>
                    `)}
            </div>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.hasFooter}">
            <slot name="footer" @slotchange="${(t,e)=>t.handleFooterSlotChange(e.event)}"></slot>
        </div>
        <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">${t=>t.statusMessage}</div>
    </div>
`,le=class extends b{#e=!1;#t=new Set([""]);#o=new Set;#i=new Map;#r=new Map;#n=new Map;#s="";#a="";#c=null;#l="";#u=!1;constructor(){super(),this.items=[],this.selectedIds=[],this.crumbs=[],this.folderTree=[],this.rows=[],this.statusMessage="",this.isLoading=!1,this.isEmpty=!1,this.treeValue=Fr,this.listLabel="Folder contents",this.hasFooter=!1,this.currentFolderId="",this.rootLabel="Files",this.selectionMode="single",this.busy=!1,this.loadError="",this.label=""}connectedCallback(){super.connectedCallback(),this.#e=!0,this.#x(),this.#m(this.currentFolderId,"navigate")}disconnectedCallback(){this.#e=!1,super.disconnectedCallback()}itemsChanged(){for(let e of[...this.#o])this.#d(e)?.loaded!==!1&&this.#o.delete(e);this.#g()}selectedIdsChanged(){this.#g()}currentFolderIdChanged(){this.#e&&(this.#f(this.currentFolderId),this.#g(),this.#m(this.currentFolderId,"navigate"))}rootLabelChanged(){this.#g()}selectionModeChanged(){this.#g()}busyChanged(){this.#g()}loadErrorChanged(){this.#g()}focusList(){this.#O()}handleFooterSlotChange(e){this.hasFooter=e.target.assignedNodes().length>0}handleCrumbClick(e,i){this.#z(e.id,{kind:"first"})}handleTreeChange(e){e.stopPropagation();let i=e.detail?.value;typeof i=="string"&&this.#z(i===Fr?"":i,null)}handleTreeExpandedChange(e){e.stopPropagation();let{value:i,expanded:o}=e.detail??{};if(typeof i!="string")return;let r=i===Fr?"":i;o?(this.#t.add(r),this.#m(r,"expand")):this.#t.delete(r);let n=this.#r.get(r);n&&(n.expanded=o)}handleRetry(){this.#o.delete(this.currentFolderId),this.#v(this.currentFolderId,"retry")}handleRowClick(e,i){if(!e.disabled){if(this.#_(e.id),this.selectionMode==="none"){this.#F(e.id);return}if(this.selectionMode==="multiple"&&i.shiftKey&&this.#a){this.#T(this.#a,e.id);return}if(this.selectionMode==="multiple"&&(i.ctrlKey||i.metaKey)){this.#$(e.id);return}this.#a=e.id,this.#E([e.id])}}handleRowDoubleClick(e){e.disabled||this.selectionMode==="none"||this.#F(e.id)}handleListFocusIn(e){let i=this.#D(e);return i&&this.#_(i),!0}handleListKeydown(e){let i=this.#D(e),o=this.rows,r=o.findIndex(l=>l.id===i);if(r<0||e.isComposing)return!0;let n=o[r],s=e.shiftKey&&this.selectionMode==="multiple",a=l=>{let d=o[Math.max(0,Math.min(o.length-1,l))];e.preventDefault(),d&&(s&&(this.#a||=n.id,this.#T(this.#a,d.id)),this.#q(d.id))};switch(e.key){case"ArrowDown":a(r+1);break;case"ArrowUp":a(r-1);break;case"Home":a(0);break;case"End":a(o.length-1);break;case"Enter":e.preventDefault(),n.disabled||this.#F(n.id);break;case" ":e.preventDefault(),!n.disabled&&this.selectionMode!=="none"&&(this.#a=n.id,this.selectionMode==="multiple"?this.#$(n.id):this.#E([n.id]));break;case"Escape":this.selectedIds.length>0&&this.selectionMode!=="none"&&(e.preventDefault(),this.#E([]));break;case"Backspace":this.#B(e);break;case"ArrowLeft":e.altKey&&this.#B(e);break;case"a":case"A":(e.ctrlKey||e.metaKey)&&this.selectionMode==="multiple"&&(e.preventDefault(),this.#E(o.filter(l=>!l.disabled).map(l=>l.id)));break;default:break}return!0}#d(e){return this.items.find(i=>i.id===e)}#h(e){return e.parentId??""}#p(e){let i=[],o=new Set,r=e;for(;r&&!o.has(r);){o.add(r),i.unshift(r);let n=this.#d(r);if(!n)break;r=this.#h(n)}return i}#f(e){this.#t.add("");for(let i of this.#p(e).slice(0,-1))this.#t.add(i)}#m(e,i){if(!e||this.#o.has(e))return;let o=this.#d(e);o?.kind==="folder"&&o.loaded===!1&&(this.#o.add(e),this.#v(e,i))}#v(e,i){this.$emit("folder-request",{folderId:e||null,reason:i})}#g(){!this.#e||this.#u||(this.#u=!0,queueMicrotask(()=>{this.#u=!1,this.#e&&this.#x()}))}#x(){let e=this.currentFolderId??"",i=this.#A(),o=this.#s,r=this.rows.findIndex(n=>n.id===o);this.#w(e),this.#y(e),this.#S(e),this.#k(e),this.#P(i,r,o)}#w(e){let i=[this.#b("",this.rootLabel||"Files")];for(let o of this.#p(e))i.push(this.#b(o,this.#d(o)?.name??o));this.crumbs=i}#b(e,i){let o=this.#n.get(e);return o||(o=new Mr(e,i),this.#n.set(e,o)),o.name=i,o}#y(e){let i=this.items.filter(s=>s.kind==="folder"),o=new Map;for(let s of i){let a=this.#h(s),l=o.get(a)??[];l.push(s),o.set(a,l)}let r=new Set,n=(s,a)=>{let l=this.#r.get(s);l||(l=new ki(s===""?Fr:s),this.#r.set(s,l));let d=s?this.#d(s):void 0,h=r.has(s)?[]:o.get(s)??[];return r.add(s),l.name=a,l.expandable=d?.loaded===!1,l.expanded=this.#t.has(s),l.children=h.map(p=>n(p.id,p.name)),r.delete(s),l};this.folderTree=[n("",this.rootLabel||"Files")],this.treeValue=e===""?Fr:e,V.next().then(()=>{let s=this.shadowRoot?.querySelector("violet-tree");s&&(s.value=this.treeValue,s.handleSlotChange())})}#S(e){let i=new Set(this.selectedIds),o=this.items.filter(a=>this.#h(a)===e),r=o.map(a=>{let l=this.#i.get(a.id);return l||(l=new xt(a.id),this.#i.set(a.id,l)),l.name=a.name,l.kind=a.kind,l.meta=a.meta??"",l.icon=a.icon||(a.kind==="folder"?"system/folder":"system/document"),l.disabled=!!a.disabled,l.selected=this.selectionMode!=="none"&&i.has(a.id),l});for(let a of[...this.#i.keys()])o.some(l=>l.id===a)||this.#i.delete(a);r.some(a=>a.id===this.#s)||(this.#s=(r.find(a=>a.selected)??r[0])?.id??"");for(let a of r)a.active=a.id===this.#s;let n=e?this.#d(e):void 0,s=n?.kind==="folder"&&n.loaded===!1;this.isLoading=(this.busy||s)&&!this.loadError,this.isEmpty=r.length===0&&!this.isLoading&&!this.loadError,this.listLabel=`Contents of ${n?.name??(this.rootLabel||"Files")}`,this.rows=r}#k(e){let i=e?this.#d(e)?.name??e:this.rootLabel||"Files",o;if(this.loadError)o=`${i}: ${this.loadError}`;else if(this.isLoading)o=`Loading ${i}`;else if(this.isEmpty)o=`${i} is empty`;else{let r=this.rows.length;o=`${i}: ${r} ${r===1?"item":"items"}`}o!==this.#l&&(this.#l=o,this.statusMessage=o)}#E(e){let i=this.selectionMode==="single"?e.slice(-1):e,o=this.selectedIds;i.length===o.length&&i.every((r,n)=>r===o[n])||(this.selectedIds=i,this.$emit("selection-change",{selectedIds:i,items:i.map(r=>this.#d(r)).filter(r=>!!r)}))}#$(e){let i=this.selectedIds;this.#a=e,this.#E(i.includes(e)?i.filter(o=>o!==e):[...i,e])}#T(e,i){let o=this.rows,r=o.findIndex(l=>l.id===e),n=o.findIndex(l=>l.id===i);if(r<0||n<0)return;let[s,a]=r<=n?[r,n]:[n,r];this.#E(o.slice(s,a+1).filter(l=>!l.disabled).map(l=>l.id))}#F(e){let i=this.#d(e);if(!i||i.disabled)return;this.$emit("item-activate",{id:i.id,kind:i.kind,item:i})!==!1&&i.kind==="folder"&&this.#z(i.id,{kind:"first"})}#z(e,i){if(e===this.currentFolderId){i&&(this.#c=i,this.#g());return}this.selectedIds.length>0&&this.#E([]),this.#c=i,this.#a="",this.#s="",this.currentFolderId=e,this.$emit("folder-change",{folderId:e||null,path:this.#p(e)})}#B(e){let i=this.currentFolderId;if(!i)return;e.preventDefault();let o=this.#d(i);this.#z(o?this.#h(o):"",{kind:"id",id:i})}#j(){return this.shadowRoot?.querySelector(".list")??null}#M(e){let i=this.#j();return i?Array.from(i.querySelectorAll("[data-item-id]")).find(o=>o.dataset.itemId===e)??null:null}#D(e){for(let i of e.composedPath())if(i instanceof HTMLElement&&i.dataset.itemId!==void 0)return i.dataset.itemId;return""}#A(){let e=this.#j(),i=this.shadowRoot?.activeElement??null;return!!(e&&i&&e.contains(i))}#_(e){this.#s=e;for(let i of this.rows)i.active=i.id===e}#q(e){this.#_(e),this.#M(e)?.focus()}#O(){V.next().then(()=>{let e=this.#M(this.#s);if(e){e.focus();return}this.shadowRoot?.querySelector(".content")?.focus()})}#P(e,i,o){let r=this.#c;if(this.isLoading||(this.#c=null),r){let n=this.rows,s=r.kind==="id"?n.find(a=>a.id===r.id)??n[0]:n[0];s&&this.#_(s.id),this.isLoading?V.next().then(()=>this.shadowRoot?.querySelector(".content")?.focus()):this.#O();return}if(e&&!this.rows.some(n=>n.id===o)){let n=this.rows[Math.min(Math.max(i,0),this.rows.length-1)];n&&this.#_(n.id),this.#O();return}e&&this.#O()}};J([f],le.prototype,"items",void 0);J([f],le.prototype,"selectedIds",void 0);J([f],le.prototype,"crumbs",void 0);J([f],le.prototype,"folderTree",void 0);J([f],le.prototype,"rows",void 0);J([f],le.prototype,"statusMessage",void 0);J([f],le.prototype,"isLoading",void 0);J([f],le.prototype,"isEmpty",void 0);J([f],le.prototype,"treeValue",void 0);J([f],le.prototype,"listLabel",void 0);J([f],le.prototype,"hasFooter",void 0);c({attribute:"current-folder-id"})(le.prototype,"currentFolderId");c({attribute:"root-label"})(le.prototype,"rootLabel");c({attribute:"selection-mode"})(le.prototype,"selectionMode");c({mode:"boolean"})(le.prototype,"busy");c({attribute:"load-error"})(le.prototype,"loadError");c(le.prototype,"label");var Pp={name:"violet-file-explorer",template:px,styles:dx};var fx=g`
    ${O}

:host{
display:grid;
--violet-target-size:var(--_target-size-natural);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
--_upload-surface:var(--_field-background);
--_upload-surface-hover:color-mix(in srgb,var(--_field-background) 76%,var(--_surface-subtle));
--_upload-surface-active:color-mix(in srgb,var(--_focus-ring) 10%,var(--_field-background));
--_upload-border:var(--_field-border);
--_upload-gap:var(--_space-stack-sm);
--_upload-radius:calc(var(--_radius-md) * 1.5);
--_upload-space-2xs:var(--_space-stack-2xs);
--_upload-space-sm:var(--_space-inline-sm);
--_upload-space-md:calc(var(--_space-inline-md) * 1.5);
--_upload-space-lg:calc(var(--_space-inline-md) * 2.5);
--_upload-stack-md:calc(var(--_space-stack-sm) * 1.5);
--_upload-stack-lg:calc(var(--_space-stack-sm) * 2);
--_upload-padding:clamp(var(--_upload-space-md),2vw,var(--_upload-space-lg));
--_upload-title-size:var(--_control-body-size);
--_upload-summary-size:var(--_control-caption-size);
--_upload-icon-size:max(1rem,calc(var(--_target-size) * 0.4));
color:var(--violet-color-text-primary,#181b1a);
}

:host([size="compact"]){
--violet-target-size:var(--_target-size-compact);
--violet-control-label-size:var(--_type-label-size-compact);
--violet-control-body-size:var(--_type-body-size-compact);
--violet-control-caption-size:var(--_type-caption-size-compact);
}

:host([size="natural"]){
--violet-target-size:var(--_target-size-natural);
}

:host([size="comfortable"]){
--violet-target-size:var(--_target-size-comfortable);
}

.field{
display:grid;
gap:var(--_space-stack-sm);
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin:0;
}

.surface{
box-sizing:border-box;
display:grid;
gap:var(--_upload-stack-md);
inline-size:100%;
padding:var(--_upload-padding);
border:1px solid var(--_upload-border);
border-radius:var(--_upload-radius);
background:var(--_upload-surface);
box-shadow:var(--_shadow-control);
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard),
background-color var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

.surface:hover{
border-color:var(--_field-border-hover);
background:var(--_upload-surface-hover);
}

.surface:focus-within{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
transform:translateY(calc(var(--_space-inline-sm) / -4));
}

:host([invalid]) .surface,
:host([data-invalid]) .surface{
border-color:var(--_danger-border);
}

:host([disabled]) .surface,
:host(:disabled) .surface{
cursor:not-allowed;
transform:none;
box-shadow:none;
}

.surface.dropzone{
min-block-size:calc(var(--_target-size) * 4.15);
border-style:dashed;
align-content:center;
justify-items:stretch;
padding:max(var(--_upload-space-lg),calc(var(--_target-size) * 0.5));
}

:host([data-drag-active]) .surface.dropzone{
border-color:var(--_field-border-focus);
background:var(--_upload-surface-active);
box-shadow:var(--_field-shadow-focus);
}

.button-layout{
display:grid;
grid-template-columns:auto minmax(0,1fr);
align-items:center;
gap:var(--_upload-space-lg);
min-block-size:calc(var(--_target-size) * 1.45);
}

.dropzone-layout{
display:grid;
grid-template-columns:auto minmax(0,1fr);
column-gap:var(--_upload-space-lg);
row-gap:var(--_upload-stack-md);
align-items:start;
min-inline-size:0;
min-block-size:100%;
}

.browse-button{
align-self:center;
}

.browse-button::part(control){
min-inline-size:max-content;
}

.button-copy{
align-content:center;
min-inline-size:0;
}

.dropzone-copy,
.button-copy,
.selection,
.file-copy{
display:grid;
min-inline-size:0;
}

.leading-icon{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:calc(var(--_target-size) * 0.95);
block-size:calc(var(--_target-size) * 0.95);
border-radius:calc(var(--_radius-md) * 1.25);
background:color-mix(in srgb,var(--_focus-ring) 10%,var(--_surface-subtle));
color:var(--_text-secondary);
flex:0 0 auto;
}

.leading-icon violet-icon{
--violet-icon-size:var(--_upload-icon-size);
color:currentColor;
}

.trigger-copy,
.dropzone-title{
margin:0;
color:var(--violet-color-text-primary,#181b1a);
font-size:var(--_upload-title-size);
line-height:1.25;
font-weight:600;
}

.summary,
.dropzone-message,
.selection-summary,
.meta,
.supporting,
.error{
margin:0;
color:var(--_text-muted);
font-size:var(--_upload-summary-size);
line-height:var(--_type-caption-line);
}

.button-copy{
gap:var(--_space-stack-2xs);
}

.dropzone-copy{
gap:var(--_space-stack-xs);
align-content:start;
max-inline-size:34rem;
padding-block-start:var(--_upload-space-2xs);
}

.dropzone-actions{
display:flex;
flex-wrap:wrap;
align-items:center;
gap:var(--_upload-space-md);
grid-column:2;
}

.native-input{
position:absolute;
inline-size:1px;
block-size:1px;
margin:-1px;
padding:0;
overflow:hidden;
opacity:0;
pointer-events:none;
clip:rect(0 0 0 0);
clip-path:inset(50%);
white-space:nowrap;
border:0;
}

.selection{
gap:var(--_space-stack-xs);
}

.selection[hidden],
.supporting[hidden],
.error[hidden]{
display:none;
}

.file-list{
display:grid;
gap:var(--_upload-stack-md);
margin:0;
padding:0;
list-style:none;
}

.file-item{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:start;
gap:var(--_upload-space-md);
padding:var(--_upload-space-md) var(--_upload-space-lg);
border:1px solid var(--_border-subtle);
border-radius:calc(var(--_radius-md) * 1.25);
background:color-mix(in srgb,var(--_surface-subtle) 45%,var(--_surface-page));
box-shadow:var(--_shadow-control);
}

.file-item-icon{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:calc(var(--_target-size) * 0.8);
block-size:calc(var(--_target-size) * 0.8);
border-radius:calc(var(--_radius-md) * 1.15);
background:color-mix(in srgb,var(--_focus-ring) 8%,var(--_surface-page));
color:var(--_text-secondary);
}

.file-item-icon violet-icon{
--violet-icon-size:var(--_upload-icon-size);
color:currentColor;
}

.file-copy{
gap:2px;
}

.filename{
margin:0;
color:var(--violet-color-text-primary,#181b1a);
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
font-weight:500;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.remove-button{
align-self:center;
}

@media (max-width:40rem){
.button-layout,
.dropzone-layout{
grid-template-columns:minmax(0,1fr);
}

.dropzone-actions{
grid-column:auto;
}

.button-copy,
.dropzone-copy{
max-inline-size:none;
}
}

.error{
color:var(--_danger-text);
}

@media (forced-colors:active){
.surface,
.file-item{
forced-color-adjust:none;
background:Canvas;
border-color:ButtonText;
box-shadow:none;
color:CanvasText;
}


:is(.surface,.file-item) :where(p,span,strong,small){
color:CanvasText;
}


:is(.surface,.file-item) :is(violet-button,violet-icon-button){
forced-color-adjust:auto;
}

.surface:hover{
border-color:ButtonText;
background:Canvas;
}

.surface:focus-within{
border-color:Highlight;
box-shadow:none;
}

:host([invalid]) .surface,
:host([data-invalid]) .surface{
border-color:LinkText;
}

:host([disabled]) .surface,
:host(:disabled) .surface{
border-color:GrayText;
}

:host([data-drag-active]) .surface.dropzone{
background:Canvas;
border-color:Highlight;
box-shadow:none;
outline:2px solid Highlight;
}

.leading-icon,
.file-item-icon{
background:Canvas;
color:ButtonText;
}

.error{
color:LinkText;
}
}
`,mx=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <p class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</p>
            `)}

        <input
            id="${t=>t.inputId}"
            class="native-input"
            part="native-input"
            type="file"
            tabindex="-1"
            aria-hidden="true"
            accept="${t=>t.accept}"
            name="${t=>t.name}"
            :value="${t=>t.value}"
            ?multiple="${t=>t.multiple}"
            ?disabled="${t=>t.effectiveDisabled}"
            ?required="${t=>t.required}"
            aria-invalid="${t=>t.invalid?"true":"false"}"
            @input="${(t,e)=>t.handleInput(e.event)}"
            @change="${(t,e)=>t.handleCommit(e.event)}"
        />

        <div
            class="${t=>`surface ${t.appearance}`}"
            part="surface"
            role="group"
            aria-labelledby="${t=>t.label?t.labelId:null}"
            aria-describedby="${t=>t.describedBy||null}"
            @dragenter="${(t,e)=>t.handleDragEnter(e.event)}"
            @dragover="${(t,e)=>t.handleDragOver(e.event)}"
            @dragleave="${(t,e)=>t.handleDragLeave(e.event)}"
            @drop="${(t,e)=>t.handleDrop(e.event)}"
            @click="${(t,e)=>t.handleSurfaceClick(e.event)}"
        >
            ${v(t=>t.appearance==="button",u`
                    <div class="button-layout" part="button-layout">
                        <violet-button
                            class="browse-button"
                            part="browse-button"
                            appearance="secondary"
                            :ariaLabel="${t=>t.triggerAriaLabel}"
                            :ariaDescribedby="${t=>t.describedBy}"
                            :ariaErrormessage="${t=>t.errorMessageId}"
                            ?disabled="${t=>t.effectiveDisabled}"
                            @click="${(t,e)=>t.handleBrowseButtonClick(e.event)}"
                        >
                            <violet-icon slot="before" icon="system/attach" decorative></violet-icon>
                            ${t=>t.browseButtonLabel}
                        </violet-button>
                        <div class="button-copy" part="button-copy">
                            <p class="trigger-copy" part="trigger-copy">${t=>t.buttonTitle}</p>
                            <p class="summary" part="summary" id="${t=>t.summaryId}" role="status" aria-live="polite">${t=>t.summaryText}</p>
                        </div>
                    </div>
                `)}

            ${v(t=>t.appearance==="dropzone",u`
                    <div class="dropzone-layout" part="dropzone-layout">
                        <span class="leading-icon" part="leading-icon">
                            <violet-icon icon="system/attach" decorative></violet-icon>
                        </span>
                        <div class="dropzone-copy" part="dropzone-copy">
                            <p class="dropzone-title" part="dropzone-title">${t=>t.dropzoneTitle}</p>
                            <p class="dropzone-message" part="dropzone-message" id="${t=>t.summaryId}" role="status" aria-live="polite">${t=>t.dropzoneMessage}</p>
                        </div>
                        <div class="dropzone-actions" part="dropzone-actions">
                            <violet-button
                                class="browse-button"
                                part="browse-button"
                                appearance="secondary"
                                :ariaLabel="${t=>t.triggerAriaLabel}"
                                :ariaDescribedby="${t=>t.describedBy}"
                                :ariaErrormessage="${t=>t.errorMessageId}"
                                ?disabled="${t=>t.effectiveDisabled}"
                                @click="${(t,e)=>t.handleBrowseButtonClick(e.event)}"
                            >
                                ${t=>t.browseButtonLabel}
                            </violet-button>
                        </div>
                    </div>
                `)}
        </div>

        <div class="selection" part="selection" ?hidden="${t=>!t.hasFiles}">
            <p class="selection-summary" part="selection-summary">${t=>t.selectionSummaryText}</p>
            <ul class="file-list" part="file-list">
                ${B(t=>t.fileItems,u`
                        <li class="file-item" part="file-item">
                            <span class="file-item-icon" part="file-icon">
                                <violet-icon icon="system/document" decorative></violet-icon>
                            </span>
                            <div class="file-copy" part="file-copy">
                                <p class="filename" part="filename" title="${t=>t.file.name}">${t=>t.file.name}</p>
                                <p class="meta" part="file-meta">${t=>t.meta}</p>
                            </div>
                            <violet-icon-button
                                class="remove-button"
                                part="remove-button"
                                appearance="transparent"
                                label="${t=>`Remove ${t.file.name}`}"
                                @click="${(t,e)=>e.parent.removeFileAt(t.index)}"
                            >
                                <violet-icon icon="system/dismiss" decorative></violet-icon>
                            </violet-icon-button>
                        </li>
                    `,{positioning:!0})}
            </ul>
        </div>

        <p class="supporting" part="supporting-text" id="${t=>t.supportingId}" ?hidden="${t=>!t.showSupportingText}">
            ${t=>t.supportingText}
        </p>
        ${v(t=>t.showErrorText,u`
                <p class="error" part="error-message" id="${t=>t.errorId}" role="alert">
                    ${t=>t.effectiveErrorText}
                </p>
            `)}
    </div>
`,Oo=0,ce=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;constructor(){super(),this.#e=this.attachInternals(),Oo+=1,this.inputId=`violet-file-upload-input-${Oo}`,this.labelId=`violet-file-upload-label-${Oo}`,this.supportingId=`violet-file-upload-supporting-${Oo}`,this.errorId=`violet-file-upload-error-${Oo}`,this.summaryId=`violet-file-upload-summary-${Oo}`,this.#t=[],this.#o=0,this.#i="",this.#r=!1,this.label="",this.supportingText="",this.errorText="",this.dragActive=!1,this.files=[],this.customValidationMessage="",this.appearance="button",this.size="natural",this.accept="",this.name="",this.disabled=!1,this.required=!1,this.invalid=!1,this.multiple=!1,this.maxFiles="",this.maxFileSize="",er(),Qt(),ze()}connectedCallback(){super.connectedCallback(),this.#t=[...this.files],this.#p(),this.#f(),V.enqueue(()=>this.#f())}filesChanged(){this.#p(),this.#f()}disabledChanged(){this.#p(),this.#f()}requiredChanged(){this.#f()}invalidChanged(){this.invalid||(this.customValidationMessage="",this.#r=!1),this.#p(),this.#f()}errorTextChanged(){this.#f()}customValidationMessageChanged(){this.#p(),this.#f()}dragActiveChanged(){this.#p()}multipleChanged(){if(!this.multiple&&this.files.length>1){this.files=this.files.slice(0,1);return}this.#f()}formResetCallback(){this.files=[...this.#t],this.customValidationMessage="",this.#r&&(this.#r=!1,this.invalid=!1),this.dragActive=!1,this.#i="",this.#g()}focus(e){this.shadowRoot?.querySelector('[part~="browse-button"]')?.focus(e)}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}get value(){return""}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}setFiles(e){let i=[...e],o=this.#l(i);if(o)return this.customValidationMessage=o,this.invalid||(this.#r=!0,this.invalid=!0),!1;this.customValidationMessage="",this.#r&&(this.#r=!1,this.invalid=!1);let r=this.#c(i),n=r!==this.#c(this.files);return this.#i=r,this.files=i,this.#g(),n&&(this.$emit("input",{files:[...this.files]}),this.$emit("change",{files:[...this.files]})),!0}clearFiles(){let e=this.files.length>0;this.files=[],this.customValidationMessage="",this.#r&&(this.#r=!1,this.invalid=!1),this.#i="",this.#g(),e&&(this.$emit("input",{files:[]}),this.$emit("change",{files:[]}))}removeFileAt(e){let i=this.files[e];i&&(this.files=this.files.filter((o,r)=>r!==e),this.customValidationMessage="",this.#r&&(this.#r=!1,this.invalid=!1),this.#i=this.#c(this.files),this.#g(),this.$emit("remove",{file:i,index:e}),this.$emit("input",{files:[...this.files]}),this.$emit("change",{files:[...this.files]}))}handleInput(e){e.stopPropagation();let i=e.currentTarget,o=Array.from(i?.files??[]);this.#i=this.#c(o)}handleCommit(e){e.stopPropagation(),this.handleInputChange(e)}handleBrowseButtonClick(e){e.preventDefault(),e.stopPropagation(),this.openPicker()}handleSurfaceClick(e){if(this.effectiveDisabled||this.appearance!=="dropzone")return;e.composedPath().some(r=>r instanceof HTMLElement?r.tagName==="BUTTON"||r.tagName==="VIOLET-BUTTON"||r.tagName==="VIOLET-ICON-BUTTON":!1)||this.openPicker()}handleInputChange(e){let i=e.currentTarget,o=Array.from(i?.files??[]);this.#n(o)}handleDragEnter(e){this.#v(e)&&(e.preventDefault(),this.#o+=1,this.dragActive=!0)}handleDragOver(e){this.#v(e)&&(e.preventDefault(),e.dataTransfer&&(e.dataTransfer.dropEffect="copy"),this.dragActive=!0)}handleDragLeave(e){this.appearance!=="dropzone"||this.effectiveDisabled||(e.preventDefault(),this.#o=Math.max(0,this.#o-1),this.#o===0&&(this.dragActive=!1))}handleDrop(e){if(!this.#v(e))return;e.preventDefault(),this.dragActive=!1,this.#o=0;let i=Array.from(e.dataTransfer?.files??[]);this.#n(i)}openPicker(){if(this.effectiveDisabled)return;this.shadowRoot?.getElementById(this.inputId)?.click()}get hasFiles(){return T.trackVolatile(),this.files.length>0}get fileItems(){return T.trackVolatile(),this.files.map((e,i)=>({file:e,index:i,key:`${e.name}:${e.size}:${e.lastModified}:${e.type}:${i}`,meta:this.formatFileMeta(e)}))}get browseButtonLabel(){return T.trackVolatile(),!this.multiple&&this.hasFiles?"Replace file":this.multiple?"Browse files":"Browse file"}get buttonTitle(){return T.trackVolatile(),this.hasFiles?this.multiple?"Add or replace selected files":"Replace the selected file":this.multiple?"Select files to upload":"Select a file to upload"}get summaryText(){return T.trackVolatile(),this.hasFiles?this.files.length===1?this.files[0].name:`${this.files.length} files selected`:this.multiple?"No files selected yet.":"No file selected yet."}get dropzoneTitle(){return T.trackVolatile(),this.dragActive?this.multiple?"Drop files to add them":"Drop a file to select it":this.multiple?"Drop files here":"Drop a file here"}get dropzoneMessage(){return T.trackVolatile(),this.hasFiles?this.summaryText:this.multiple?"Or browse from your device to select multiple files.":"Or browse from your device to select one file."}get selectionSummaryText(){return T.trackVolatile(),this.hasFiles?this.files.length===1?"Selected file":`${this.files.length} selected files`:""}get triggerAriaLabel(){return T.trackVolatile(),this.label?`${this.label}: ${this.browseButtonLabel}`:this.browseButtonLabel}get describedBy(){T.trackVolatile();let e=[this.summaryId];return this.showErrorText?e.push(this.errorId):this.supportingText&&e.push(this.supportingId),e.join(" ")||null}get errorMessageId(){return T.trackVolatile(),this.showErrorText?this.errorId:null}get displayErrorText(){return this.effectiveErrorText}get effectiveErrorText(){T.trackVolatile();let e=(this.customValidationMessage??"").trim();return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:e||this.errorText,fallbackValidationMessage:this.errorText})}get showErrorText(){return T.trackVolatile(),!!this.effectiveErrorText}get showSupportingText(){return T.trackVolatile(),!!this.supportingText&&!this.showErrorText}formatFileMeta(e){let i=[this.#m(e.size)];return e.type&&i.push(e.type),i.join(" \u2022 ")}#n(e){let i=this.#c(e);if(i===this.#i&&i===this.#c(this.files))return;this.#i=i;let o=this.multiple?this.#s(this.files,e):e.slice(0,1);this.setFiles(o)}#s(e,i){let o=[...e],r=new Set(e.map(n=>this.#a(n)));for(let n of i){let s=this.#a(n);r.has(s)||(r.add(s),o.push(n))}return o}#a(e){return`${e.name}:${e.size}:${e.type}:${e.lastModified}`}#c(e){return e.map(i=>this.#a(i)).join("|")}#l(e){if(!this.multiple&&e.length>1)return"Only one file can be selected.";let i=this.#d;if(i>0&&e.length>i)return i===1?"Only one file can be selected.":`Select no more than ${i} files.`;let o=this.#h;if(o>0){let r=e.find(n=>n.size>o);if(r)return`${r.name} exceeds the ${this.#m(o)} limit.`}if(this.accept.trim()){let r=e.find(n=>!this.#u(n));if(r)return`${r.name} does not match the accepted file types.`}return""}#u(e){let i=this.accept.split(",").map(n=>n.trim().toLowerCase()).filter(Boolean);if(i.length===0)return!0;let o=e.name.toLowerCase(),r=e.type.toLowerCase();return i.some(n=>{if(n.startsWith("."))return o.endsWith(n);if(n.endsWith("/*")){let s=n.slice(0,-1);return r.startsWith(s)}return r===n})}get#d(){let e=Number.parseInt(this.maxFiles,10);return Number.isFinite(e)&&e>0?e:0}get#h(){let e=Number.parseInt(this.maxFileSize,10);return Number.isFinite(e)&&e>0?e:0}#p(){this.toggleAttribute("data-invalid",!this.effectiveDisabled&&this.invalid),this.toggleAttribute("data-drag-active",this.dragActive)}#f(){if(!this.$fastController.isConnected)return;if(this.effectiveDisabled){this.#e.ariaInvalid="false",this.#e.setValidity({}),this.#e.setFormValue(null);return}let e=this.files??[],i=this.required&&e.length===0,o=this.invalid,r=this.effectiveErrorText||(this.invalid?"Invalid file selection.":"")||(i?"Select a file to continue.":""),s=this.shadowRoot?.querySelector('[part~="browse-button"]')?.shadowRoot?.querySelector("button")??this.shadowRoot?.querySelector("input");if(this.#e.ariaInvalid=this.invalid||this.customValidationMessage?"true":"false",this.#e.setValidity({valueMissing:i,customError:o},r||void 0,s??void 0),this.effectiveDisabled||e.length===0||!this.name){this.#e.setFormValue(null);return}let a=new FormData;for(let l of e)a.append(this.name,l);this.#e.setFormValue(a)}#m(e){return e<1024?`${e} B`:e<1024*1024?`${Math.round(e/102.4)/10} KB`:`${Math.round(e/104857.6)/10} MB`}#v(e){if(this.appearance!=="dropzone"||this.effectiveDisabled)return!1;let i=e.dataTransfer?.types;return i?Array.from(i).includes("Files"):!0}#g(){let e=this.shadowRoot?.getElementById(this.inputId);e&&(e.value="")}};c(ce.prototype,"label");c({attribute:"supporting-text"})(ce.prototype,"supportingText");c({attribute:"error-text"})(ce.prototype,"errorText");c(ce.prototype,"appearance");c(ce.prototype,"size");c(ce.prototype,"accept");c(ce.prototype,"name");c({mode:"boolean"})(ce.prototype,"disabled");Y(ce.prototype);c({mode:"boolean"})(ce.prototype,"required");c({mode:"boolean"})(ce.prototype,"invalid");c({mode:"boolean"})(ce.prototype,"multiple");c({attribute:"max-files"})(ce.prototype,"maxFiles");c({attribute:"max-file-size"})(ce.prototype,"maxFileSize");f(ce.prototype,"files");f(ce.prototype,"customValidationMessage");f(ce.prototype,"dragActive");var Lp={name:"violet-file-upload",template:mx,styles:fx};var Bp=g`
  ${$}

:host{
display:block;
min-block-size:0;
block-size:100%;
container-type:inline-size;

--_gantt-name-width:var(--violet-gantt-name-column-width,16rem);
--_gantt-row-height:64px;
--_gantt-header-height:52px;
--_gantt-work:var(--violet-gantt-work-background,#526b4e);
--_gantt-work-text:var(--violet-gantt-work-foreground,#ffffff);
--_gantt-window:var(--violet-gantt-window-background,#dde7da);
--_gantt-window-text:var(--violet-gantt-window-foreground,#253823);
--_gantt-actual:var(--violet-gantt-actual-border,#186f83);
--_gantt-advisory:var(--violet-gantt-advisory-border,#9a6700);
--_gantt-selection:var(--violet-gantt-selection-ring,#4b67b0);
--_gantt-axis-size:var(--violet-type-label-size,13px);
--_gantt-axis-line:var(--violet-type-label-line,16px);
--_gantt-content-size:var(--violet-control-type-size,13px);
--_gantt-content-line:var(--violet-type-label-line,16px);
--_gantt-type-weight:var(--violet-type-label-weight,500);
--_gantt-expander-width:24px;
--_gantt-tree-gap:calc(var(--_space-sm) / 2);
}

:host([density="compact"]){
--_gantt-row-height:36px;
}

:host([density="comfortable"]){
--_gantt-row-height:76px;
}

.root{
display:grid;
grid-template-rows:auto minmax(0,1fr);
block-size:100%;
min-block-size:0;
overflow:hidden;
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_surface-card);
color:var(--_text-primary);
--_gantt-name-width:var(--violet-gantt-name-column-width,16rem);
}

.toolbar[hidden]{
display:none;
}

.toolbar{
padding:var(--_space-sm);
border-block-end:1px solid var(--_border-subtle);
background:var(--_surface-card);
}

.viewport{
grid-row:2;
position:relative;
min-block-size:0;
overflow:auto;
overscroll-behavior:contain;
background:var(--_surface-page);
scrollbar-gutter:stable;
direction:ltr;
}

.grid{
position:relative;
min-inline-size:100%;
}

.header,
.row{
display:grid;
grid-template-columns:var(--_gantt-name-width) minmax(0,1fr);
min-inline-size:max-content;
}

.header{
position:sticky;
inset-block-start:0;
z-index:var(--_layer-sticky);
block-size:var(--_gantt-header-height);
background:var(--_surface-card);
border-block-end:1px solid var(--_border-subtle);
}

.name-header,
.row-header{
position:sticky;
left:0;
z-index:var(--_layer-raised);
box-sizing:border-box;
inline-size:var(--_gantt-name-width);
background:var(--_surface-card);
border-inline-end:1px solid var(--_border-subtle);
}

.name-header{
display:flex;
align-items:center;
padding-inline:calc(
var(--_space-sm) + var(--_gantt-expander-width) + var(--_gantt-tree-gap)
)
var(--_space-sm);
font-size:var(--_gantt-axis-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-axis-line);
color:var(--_text-secondary);
}

.time-header,
.chart{
position:relative;
direction:ltr;
inline-size:var(--_gantt-chart-width);
min-inline-size:var(--_gantt-chart-width);
}

.axis-context{
position:absolute;
inset-block-start:4px;
inset-inline-start:var(--_axis-context-left);
z-index:1;
min-inline-size:10rem;
color:var(--_text-secondary);
font-size:var(--_gantt-axis-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-axis-line);
white-space:nowrap;
pointer-events:none;
}

.day{
position:absolute;
inset-block:26px 0;
inset-inline-start:var(--_day-left);
box-sizing:border-box;
inline-size:var(--_day-width);
overflow:visible;
color:var(--_text-primary);
font-size:var(--_gantt-axis-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-axis-line);
white-space:nowrap;
}

.day.grid-boundary{
box-shadow:inset 1px 0 0 var(--_border-subtle);
}

.day-label{
display:block;
box-sizing:border-box;
inline-size:var(--_day-label-width);
overflow:hidden;
padding:3px min(4px,calc(var(--_day-label-width) / 2));
text-overflow:ellipsis;
}

.day-label:empty{
display:none;
}

.body{
position:relative;
block-size:var(--_gantt-body-height);
min-inline-size:max-content;
}

.body-grid{
position:absolute;
inset-block:0;
inset-inline-start:var(--_gantt-name-width);
inline-size:var(--_gantt-chart-width);
overflow:hidden;
pointer-events:none;
}

.grid-line{
position:absolute;
inset-block:0;
inset-inline-start:var(--_grid-left);
border-inline-start:1px solid var(--_border-subtle);
}

.grid-line[hidden]{
display:none;
}

.row{
position:absolute;
inset-block-start:var(--_row-top);
inset-inline-start:0;
box-sizing:border-box;
block-size:var(--_row-height,var(--_gantt-row-height));
inline-size:calc(var(--_gantt-name-width) + var(--_gantt-chart-width));
border-block-end:1px solid var(--_border-subtle);
outline:none;
}

.row:focus-visible{
z-index:var(--_layer-raised);
box-shadow:inset 0 0 0 2px var(--_focus-ring);
}

.row-header{
display:grid;
grid-template-columns:var(--_gantt-expander-width) minmax(0,1fr) auto;
grid-template-rows:minmax(24px,1fr) auto;
align-items:center;
column-gap:var(--_gantt-tree-gap);
block-size:100%;
padding-inline:calc(var(--_space-sm) + var(--_row-indent)) var(--_space-sm);
overflow:hidden;
font-size:var(--_gantt-content-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-content-line);
}

:host(:dir(rtl)) .name-header,
:host(:dir(rtl)) .row-header{
direction:rtl;
}

.expander,
.row-label{
border:0;
background:transparent;
color:inherit;
font:inherit;
}

.expander{
display:grid;
grid-column:1;
grid-row:1;
place-items:center;
flex:0 0 var(--_gantt-expander-width);
block-size:var(--_gantt-expander-width);
padding:0;
border-radius:var(--_radius-sm);
cursor:pointer;
}

.expander:hover{
background:var(--_surface-hover);
}

.expander-placeholder{
grid-column:1;
grid-row:1;
inline-size:var(--_gantt-expander-width);
}

.row-label{
grid-column:2;
grid-row:1;
min-inline-size:0;
padding:0;
overflow:hidden;
text-align:start;
text-overflow:ellipsis;
white-space:nowrap;
cursor:pointer;
}

.chart{
block-size:100%;
overflow:hidden;
}

.item{
position:absolute;
display:flex;
align-items:center;
inset-block-start:var(--_item-top);
inset-inline-start:var(--_item-left);
box-sizing:border-box;
block-size:var(--_item-height);
min-block-size:24px;
overflow:hidden;
border:1px solid transparent;
border-radius:var(--_radius-sm);
background:var(--_gantt-work);
color:var(--_gantt-work-text);
font-size:var(--_gantt-content-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-content-line);
text-overflow:ellipsis;
white-space:nowrap;
cursor:pointer;
}

.item-label{
display:block;
min-inline-size:0;
overflow:hidden;
padding-inline:4px;
text-overflow:ellipsis;
white-space:nowrap;
}

.item[data-presentation="window"]{
background:var(--_gantt-window);
color:var(--_gantt-window-text);
border-block-start:1px dashed
color-mix(in srgb,currentColor 35%,transparent);
}

.item-geometry{
display:none;
}

.narrow-interval{
overflow:visible;
padding-inline-start:calc(var(--_item-geometry-width) + 4px);
border:0;
background:transparent;
color:var(--_text-primary);
}

.item.narrow-interval[data-presentation="window"]{
border-block-start:0;
background:transparent;
color:var(--_text-primary);
}

.narrow-interval .item-geometry{
position:absolute;
inset-block:0;
inset-inline-start:0;
display:block;
box-sizing:border-box;
inline-size:var(--_item-geometry-width);
border:1px solid transparent;
border-radius:var(--_radius-sm);
background:var(--_gantt-work);
}

.narrow-interval .item-label{
flex:0 0 auto;
max-inline-size:12rem;
background:var(--_surface-page);
color:var(--_text-primary);
}

.narrow-interval[data-presentation="window"] .item-geometry{
background:var(--_gantt-window);
border-block-start:1px dashed
color-mix(in srgb,currentColor 35%,transparent);
}

.narrow-interval[data-provenance="actual"] .item-geometry{
border-block-end:3px solid var(--_gantt-actual);
}

.item[data-provenance="actual"]{
border-block-end:3px solid var(--_gantt-actual);
}

.item.narrow-interval[data-provenance="actual"]{
border-block-end:0;
}

.item[data-provenance="planned"]::before,
.item[data-provenance="derived"]::before,
.item[data-provenance="advisory"]::before{
content: "≈";
flex:0 0 auto;
padding-inline-start:3px;
font-size:1em;
}

.item[data-provenance="planned"]::before{
content: "○";
}

.item[data-provenance="advisory"]::before{
content: "!";
font-weight:700;
}

.item[data-provenance="advisory"]:not(.milestone):not(.narrow-interval){
border-inline-start:3px solid var(--_gantt-advisory);
}

.narrow-interval[data-provenance="advisory"]{
border-inline-start:0;
}

.narrow-interval[data-provenance="advisory"] .item-geometry{
border-inline-start:3px solid var(--_gantt-advisory);
}

.item[aria-pressed="true"]{
box-shadow:0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_gantt-selection);
}

.item[data-active="true"]{
outline:2px solid var(--_focus-ring);
outline-offset:1px;
}

.milestone{
overflow:hidden;
padding:0;
border:0;
background:transparent;
color:var(--_text-primary);
}

.item.milestone::before{
content: "◆";
display:block;
flex:0 0 12px;
inline-size:12px;
padding:0;
margin-inline-end:4px;
color:var(--_gantt-work);
text-align:center;
}

.milestone.label-before{
flex-direction:row-reverse;
}

.milestone.label-before::before{
margin-inline:4px 0;
}

.unscheduled{
border-style:dotted;
background:var(--_surface-subtle);
color:var(--_text-secondary);
}

.unscheduled::before{
content: "Unscheduled · ";
font-weight:600;
}

.overflow-controls{
display:flex;
grid-column:2;
grid-row:2;
align-items:center;
justify-self:start;
gap:2px;
margin-block-start:2px;
}

.single-item-overflow{
grid-column:3;
grid-row:1;
}

.overflow-step,
.item-overflow{
display:inline-grid;
place-items:center;
box-sizing:border-box;
min-inline-size:24px;
min-block-size:24px;
border:1px solid var(--_border-subtle);
background:var(--_surface-subtle);
color:var(--_text-secondary);
font-size:var(--_gantt-axis-size);
font-weight:var(--_gantt-type-weight);
line-height:var(--_gantt-axis-line);
}

.overflow-step{
padding:0;
border-radius:var(--_radius-md);
font:inherit;
cursor:pointer;
}

.overflow-step:hover,
.overflow-step:focus-visible{
background:var(--_surface-hover);
outline:2px solid var(--_focus-ring);
outline-offset:1px;
}

.item-overflow{
padding-inline:4px;
border-radius:var(--_radius-sm);
}

.sr-only{
position:absolute;
inline-size:1px;
block-size:1px;
padding:0;
margin:-1px;
overflow:hidden;
clip:rect(0,0,0,0);
white-space:nowrap;
border:0;
}

.clipped-start{
border-start-start-radius:0;
border-end-start-radius:0;
}

.clipped-end{
border-start-end-radius:0;
border-end-end-radius:0;
}

.status{
position:sticky;
inset-inline-start:0;
box-sizing:border-box;
inline-size:min(100%,34rem);
margin:var(--_space-md);
padding:var(--_space-sm) var(--_space-md);
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_surface-card);
color:var(--_text-secondary);
font-size:var(--_body-size);
}

.status[data-kind="error"]{
border-color:var(--_danger-border);
}

@container (inline-size < 34rem){
.root{
--_gantt-name-width:var(--violet-gantt-name-column-width-narrow,10rem);
}
}

@media (prefers-reduced-motion:reduce){
.viewport{
scroll-behavior:auto;
}
}

@media (forced-colors:active){
.item[data-presentation="window"],
.narrow-interval[data-presentation="window"] .item-geometry{
border-block-start-color:CanvasText;
}

.root,
.header,
.name-header,
.row-header,
.status,
.item,
.item-geometry,
.item-overflow,
.overflow-step{
forced-color-adjust:none;
border-color:CanvasText;
background:Canvas;
color:CanvasText;
}

.item[aria-pressed="true"],
.item[data-active="true"],
.row:focus-visible{
outline:2px solid Highlight;
box-shadow:none;
}
}
`;var vx=/^(\d{4})-(\d{2})-(\d{2})$/;function ie(t){let e=vx.exec(t);if(!e)return null;let i=Number(e[1]),o=Number(e[2]),r=Number(e[3]),n=new Date(0);return n.setUTCHours(0,0,0,0),n.setUTCFullYear(i,o-1,r),n.getUTCFullYear()!==i||n.getUTCMonth()!==o-1||n.getUTCDate()!==r?null:Math.floor(n.getTime()/864e5)}function ai(t){let e=new Date(t*864e5),i=String(e.getUTCFullYear()).padStart(4,"0"),o=String(e.getUTCMonth()+1).padStart(2,"0"),r=String(e.getUTCDate()).padStart(2,"0");return`${i}-${o}-${r}`}function Po(t){if(t.kind==="day-point"){let o=ie(t.at);return o===null?null:{start:o,endExclusive:o,point:!0}}let e=ie(t.start),i=ie(t.endExclusive);return e===null||i===null||i<=e?null:{start:e,endExclusive:i,point:!1}}function Lo(t,e,i){let o=Po(t);return o?o.point?o.start>=e&&o.start<i:o.start<i&&o.endExclusive>e:!1}function Np(t,e,i,o){let r=Po(t);if(!r||!Lo(t,e,i))return null;if(r.point)return{left:(r.start-e+.5)*o,width:0,clippedStart:!1,clippedEnd:!1,point:!0};let n=Math.max(r.start,e),s=Math.min(r.endExclusive,i);return{left:(n-e)*o,width:(s-n)*o,clippedStart:r.start<e,clippedEnd:r.endExclusive>i,point:!1}}var Re=Object.freeze({min:"0000-01-01",max:"9999-12-30",endExclusive:"9999-12-31",maxViewportDays:36600}),Vr=52,Hp=5,Kn=2,gx=256,qi=24,bx=12,yx=6,xx=192,li=864e5,Gn={day:40,week:16,month:4},jp={compact:36,natural:64,comfortable:76},wx=0,qp=new Map;function Bo(t,e){let i=`${t}|${JSON.stringify(e)}`,o=qp.get(i);return o||(o=new Intl.DateTimeFormat(t,e),qp.set(i,o)),o}function Un(t,e){return t.composedPath().find(i=>i instanceof HTMLElement&&i.hasAttribute(e))??null}var _x=u`
  <div
    id="${t=>t.elementId}"
    class="${t=>t.className}"
    part="${t=>t.partName}"
    style="${t=>t.style}"
    role="button"
    tabindex="-1"
    data-item-id="${t=>t.item.id}"
    data-presentation="${t=>t.item.presentation}"
    data-provenance="${t=>t.item.provenance}"
    data-active="${t=>String(t.active)}"
    aria-pressed="${t=>String(t.selected)}"
    aria-label="${t=>t.title}"
  >
    <span class="item-geometry" aria-hidden="true"></span>
    <span class="item-label">${t=>t.item.label}</span>
  </div>
`,Cx=u`
  <div
    class="row"
    part="row"
    style="${t=>t.style}"
    role="row"
    tabindex="${t=>t.tabIndex}"
    data-row-id="${t=>t.row.id}"
    aria-rowindex="${t=>String(t.logicalIndex+2)}"
    aria-level="${t=>String(t.level)}"
    aria-posinset="${t=>String(t.positionInSet)}"
    aria-setsize="${t=>String(t.setSize)}"
    aria-expanded="${t=>t.hasChildren?String(t.expanded):null}"
    aria-activedescendant="${t=>t.activeDescendant}"
  >
    <div
      class="row-header"
      part="row-header"
      role="rowheader"
      style="${t=>t.indentStyle}"
    >
      ${v(t=>t.hasChildren,u`
          <button
            class="expander"
            type="button"
            tabindex="-1"
            data-action="toggle"
            data-row-id="${t=>t.row.id}"
            aria-label="${t=>`${t.expanded?"Collapse":"Expand"} ${t.row.label}`}"
            aria-expanded="${t=>String(t.expanded)}"
          >
            ${t=>t.expanded?"\u25BE":"\u25B8"}
          </button>
        `,u`<span class="expander-placeholder" aria-hidden="true"></span>`)}
      <button
        class="row-label"
        part="row-label"
        type="button"
        tabindex="-1"
        data-action="inspect-row"
        data-row-id="${t=>t.row.id}"
        title="${t=>t.row.description||null}"
      >
        ${t=>t.row.label}
      </button>
      ${v(t=>t.singleItemOverflow,u`
          <button
            class="overflow-step single-item-overflow"
            part="overflow"
            type="button"
            data-action="cycle-overflow"
            data-direction="next"
            data-row-id="${t=>t.row.id}"
            aria-label="${t=>`Reveal item in ${t.row.label}`}"
          >
            ›
          </button>
        `)}
      ${v(t=>t.overflowCount>0&&!t.singleItemOverflow,u`
          <div
            class="overflow-controls"
            role="group"
            aria-label="${t=>`Review ${t.overflowCount} additional item${t.overflowCount===1?"":"s"} in ${t.row.label}`}"
          >
            <button
              class="overflow-step"
              type="button"
              data-action="cycle-overflow"
              data-direction="previous"
              data-row-id="${t=>t.row.id}"
              aria-label="${t=>`Previous item in ${t.row.label}`}"
            >
              ‹
            </button>
            <span class="item-overflow" part="overflow"
              >+${t=>t.overflowCount}</span
            >
            <button
              class="overflow-step"
              type="button"
              data-action="cycle-overflow"
              data-direction="next"
              data-row-id="${t=>t.row.id}"
              aria-label="${t=>`Next item in ${t.row.label}`}"
            >
              ›
            </button>
          </div>
        `)}
    </div>
    <div class="chart" part="chart" role="gridcell">
      ${B(t=>t.items,_x)}
    </div>
  </div>
`,kx=u`
  <div
    class="${t=>`day${t.gridBoundary?" grid-boundary":""}`}"
    part="day"
    style="${t=>t.style}"
    aria-hidden="true"
    title="${t=>t.title}"
  >
    <span class="day-label">${t=>t.label}</span>
  </div>
`,Sx=u`
  <span
    class="grid-line"
    style="${t=>t.gridStyle}"
    aria-hidden="true"
    ?hidden="${t=>!t.gridBoundary}"
  ></span>
`,zx=u`
  <section class="root" part="root">
    <div
      class="toolbar"
      part="toolbar"
      ?hidden="${t=>!t.hasToolbarContent}"
    >
      <slot
        name="toolbar"
        @slotchange="${(t,e)=>t.handleToolbarSlotChange(e.event)}"
      ></slot>
    </div>
    <div
      class="viewport"
      part="viewport"
      tabindex="${t=>t.renderedRows.length===0?"0":null}"
      @scroll="${t=>(t.handleScroll(),!0)}"
      @click="${(t,e)=>(t.handleClick(e.event),!0)}"
      @keydown="${(t,e)=>(t.handleKeydown(e.event),!0)}"
      @focusin="${(t,e)=>(t.handleFocusIn(e.event),!0)}"
    >
      <div
        class="grid"
        part="canvas"
        role="treegrid"
        aria-label="${t=>t.ariaLabel}"
        aria-rowcount="${t=>String(t.logicalRowCount)}"
        aria-colcount="2"
        aria-describedby="${t=>t.instructionsId}"
        style="${t=>t.gridStyle}"
      >
        <p class="sr-only" id="${t=>t.instructionsId}">
          Use Up and Down to move between rows. Use Right and Left to expand or
          collapse groups. Use Alt plus Right or Left to move between items in a
          row, Enter to activate an item, Shift plus Enter to inspect the row,
          and Escape to return to the row.
        </p>
        <div class="header" part="header" role="row" aria-rowindex="1">
          <div class="name-header" part="name-header" role="columnheader">
            Name
          </div>
          <div
            class="time-header"
            part="time-header"
            role="columnheader"
            aria-label="Timeline"
          >
            <span class="sr-only">Timeline</span>
            <span
              class="axis-context"
              part="axis-context"
              style="${t=>t.axisContextStyle}"
            >
              ${t=>t.axisContextLabel}
            </span>
            ${B(t=>t?.renderedDays??[],kx)}
          </div>
        </div>
        <div class="body" part="body" style="${t=>t.bodyStyle}">
          <div class="body-grid" aria-hidden="true">
            ${B(t=>t?.renderedDays??[],Sx)}
          </div>
          ${B(t=>t?.renderedRows??[],Cx)}
        </div>
      </div>
      ${v(t=>t.shouldShowStatus,u`
          <div
            class="status"
            part="status"
            data-kind="${t=>t.effectiveStatusKind}"
            role="${t=>t.effectiveStatusKind==="error"?"alert":"status"}"
            aria-live="polite"
          >
            ${t=>t.statusText}
          </div>
        `)}
    </div>
  </section>
`,X=class extends b{#e=++wx;#t=[];#o=[];#i=0;#r=new Map;#n=new Map;#s=new Map;#a=0;#c=null;#l=null;#u=null;#d=null;#h=null;#p=null;#f=null;#m=null;#v=null;#g=null;constructor(){super(),this.rows=[],this.items=[],this.expandedRowIds=[],this.selectedItemId=null,this.viewport={start:"2026-01-01",endExclusive:"2026-02-01",scale:"day"},this.status={kind:"ready"},this.today=null,this.presentedRowCount=0,this.renderedRows=[],this.renderedDays=[],this.axisContextLabel="",this.axisContextStyle="",this.validationMessage="",this.viewportError="",this.activeRowId=null,this.activeItemId=null,this.viewportWidth=0,this.viewportHeight=0,this.scrollTop=0,this.scrollLeft=0,this.hasToolbarContent=!1,this.density="natural",this.locale="",this.ariaLabel="Timeline"}connectedCallback(){super.connectedCallback(),this.handleToolbarSlotChange(),this.#Y();let e=this.#I;e&&(this.#c=new ResizeObserver(i=>{let o=i[0]?.contentRect;o&&(this.viewportWidth=o.width,this.viewportHeight=o.height,this.#v=null,this.#z(),this.#A())}),this.#c.observe(e),this.viewportWidth=e.clientWidth,this.viewportHeight=e.clientHeight,this.#z()),this.#_()}disconnectedCallback(){this.#c?.disconnect(),this.#c=null,this.#l!==null&&cancelAnimationFrame(this.#l),this.#u!==null&&cancelAnimationFrame(this.#u),this.#l=null,this.#u=null,super.disconnectedCallback()}rowsChanged(){this.#Y()}itemsChanged(){this.#Y()}expandedRowIdsChanged(){this.#Y()}selectedItemIdChanged(){this.#A()}viewportChanged(e){this.viewportError=this.#ne().error;let i=this.#m;i&&!this.#b(this.viewport,i.source)&&(this.#m=null),this.#z(),!this.#y(!0)&&(this.#S(e),this.#A())}statusChanged(){this.#A()}localeChanged(){this.#A()}densityChanged(){this.#z(),this.#A()}get instructionsId(){return`violet-gantt-instructions-${this.#e}`}get rowHeight(){return jp[this.density]??jp.natural}get dayWidth(){return Gn[this.viewport?.scale]??Gn.day}get logicalRowCount(){return this.presentedRowCount+1}get chartWidth(){let e=this.#R;return Math.max(0,(e?.count??0)*this.dayWidth)}get gridStyle(){return`--_gantt-chart-width:${this.chartWidth}px;--_gantt-day-width:${this.dayWidth}px;`}get bodyStyle(){return this.renderedRows,`--_gantt-body-height:${this.#i}px;`}get effectiveStatusKind(){return this.viewportError?"error":this.#H}get statusText(){if(this.viewportError)return this.viewportError;let e=this.#H;return e!=="ready"?this.#J?(typeof this.status.message=="string"?this.status.message:"")||{loading:"Loading timeline\u2026",empty:"No timeline items.",error:"Timeline unavailable."}[e]:"Invalid timeline status.":this.validationMessage}get shouldShowStatus(){return!!(this.viewportError||this.#H!=="ready"||this.validationMessage)}handleScroll(){let e=this.#I;e&&(this.scrollTop=e.scrollTop,(this.#p===null||e.scrollLeft!==this.#f)&&(this.#p=null,this.scrollLeft=e.scrollLeft),this.#A())}handleToolbarSlotChange(e){let i=e?.currentTarget instanceof HTMLSlotElement?e.currentTarget:this.shadowRoot?.querySelector('slot[name="toolbar"]');this.hasToolbarContent=(i?.assignedNodes({flatten:!0})??[]).some(o=>o.nodeType===Node.TEXT_NODE?!!o.textContent?.trim():!0)}handleFocusIn(e){let i=Un(e,"data-row-id");i?.dataset.rowId&&(this.activeRowId=i.dataset.rowId,e.composedPath()[0]instanceof HTMLButtonElement||this.#A())}handleClick(e){let i=Un(e,"data-action"),o=i?.dataset.rowId;if(i?.dataset.action==="toggle"&&o){this.#T(o);return}if(i?.dataset.action==="inspect-row"&&o){this.activeRowId=o,this.activeItemId=null,this.$emit("row-inspect",{rowId:o});return}if(i?.dataset.action==="cycle-overflow"&&o){this.activeRowId=o,this.#F(o,i.dataset.direction==="previous"?-1:1),i.classList.contains("single-item-overflow")&&this.#D(o);return}let n=Un(e,"data-item-id")?.dataset.itemId;if(!n)return;let s=this.renderedRows.find(l=>l.items.some(d=>d.item.id===n));this.activeRowId=s?.row.id??this.activeRowId,this.activeItemId=n;let a=s?this.#n.get(s.row.id)?.find(l=>l.id===n):void 0;a&&this.#N(a),this.$emit("item-selection-change",{itemId:n}),this.$emit("item-activate",{itemId:n}),this.#A()}handleKeydown(e){if(e.composedPath().some(d=>d instanceof HTMLButtonElement))return;let o=Un(e,"data-row-id")?.dataset.rowId??this.activeRowId,r=o?this.#t.findIndex(d=>d.row.id===o):-1;if(r<0)return;let n=this.#t[r];if(e.altKey&&(e.key==="ArrowRight"||e.key==="ArrowLeft")){this.#F(n.row.id,e.key==="ArrowRight"?1:-1)&&e.preventDefault();return}let s=Math.max(this.rowHeight,this.viewportHeight-Vr),a=getComputedStyle(this).direction==="rtl";switch(e.key==="ArrowRight"||e.key==="ArrowLeft"?e.key==="ArrowRight"!==a?"Expand":"Collapse":e.key){case"ArrowDown":e.preventDefault(),this.#M(Math.min(this.#t.length-1,r+1));break;case"ArrowUp":e.preventDefault(),this.#M(Math.max(0,r-1));break;case"Home":e.preventDefault(),this.#M(0);break;case"End":e.preventDefault(),this.#M(this.#t.length-1);break;case"PageDown":e.preventDefault(),this.#M(Math.max(r+1,this.#B((this.#o[r]?.top??0)+s)));break;case"PageUp":e.preventDefault(),this.#M(Math.min(r-1,this.#B((this.#o[r]?.top??0)-s)));break;case"Expand":e.preventDefault(),n.hasChildren&&!n.expanded?this.#T(n.row.id):n.hasChildren&&n.expanded&&this.#M(r+1);break;case"Collapse":e.preventDefault(),n.hasChildren&&n.expanded?this.#T(n.row.id):n.parentId&&this.#M(this.#t.findIndex(d=>d.row.id===n.parentId));break;case"Enter":{if(e.preventDefault(),e.shiftKey){this.$emit("row-inspect",{rowId:n.row.id});break}let d=this.#P(n),h=d.find(p=>p.id===this.activeItemId)??d[0];h?(this.activeItemId=h.id,this.$emit("item-selection-change",{itemId:h.id}),this.$emit("item-activate",{itemId:h.id})):this.$emit("row-inspect",{rowId:n.row.id}),this.#A();break}case"Escape":e.preventDefault(),this.activeItemId=null,this.#A(),this.#D(n.row.id);break}}focusItem(e){let i=this.#t.findIndex(s=>this.#n.get(s.row.id)?.some(a=>a.id===e));if(i<0)return!1;let o=this.#t[i];if(!o)return!1;let r=this.#n.get(o.row.id)?.find(s=>s.id===e),n=this.#R;return!r||!n||r.time&&!Lo(r.time,n.start,n.endExclusive)?!1:(this.activeItemId=e,this.#M(i,!0),this.#N(r),!0)}scrollToDate(e){let i=ie(e),o=this.#R;if(i===null||!o||!this.#Q(i))return!1;if(i<o.start||i>=o.endExclusive){let r=this.#$(i,o.count);return r?(this.#h=i,this.#x({...r,scale:this.viewport.scale},"programmatic"),this.#y(),!0):!1}return this.#E((i-o.start)*this.dayWidth-this.#L)&&this.#A(),!0}panBy(e){let i=this.#R;if(!i||!Number.isSafeInteger(e))return!1;let o=ai(i.start+e),r=ai(i.endExclusive+e);return this.#G(o,r)?(this.#x({start:o,endExclusive:r,scale:this.viewport.scale},"pan"),!0):!1}showToday(){if(typeof this.today!="string"||!this.today)return!1;let e=ie(this.today),i=this.#R;if(e===null||!i||!this.#Q(e))return!1;let o=this.#$(e,i.count);return o?(this.#h=e,this.#x({...o,scale:this.viewport.scale},"today"),this.#y(),!0):!1}fitItems(){let e=Number.POSITIVE_INFINITY,i=Number.NEGATIVE_INFINITY;for(let a of this.#n.values())for(let l of a){if(!l.time)continue;let d=Po(l.time);d&&(e=Math.min(e,d.start),i=Math.max(i,d.point?d.start+1:d.endExclusive))}if(!Number.isFinite(e)||!Number.isFinite(i))return!1;let o=Math.max(ie(Re.min)??e,e-1),r=Math.min(ie(Re.endExclusive)??i,i+1),n=ai(o),s=ai(r);return this.#G(n,s)?(this.#x({start:n,endExclusive:s,scale:this.viewport.scale},"fit"),!0):!1}#x(e,i){this.$emit("viewport-change",{viewport:e,reason:i})}#w(e){if(this.#H==="loading"||this.#H==="error")return;let i=this.#I;if(!i)return;let o=i.clientWidth-this.#L;if(o<=0)return;let r=Math.ceil(o/this.dayWidth);if(r<=e.count)return;let n=this.#m;if(n&&this.#b(this.viewport,n.source)&&n.requestedDays>=r)return;let s=ie(Re.endExclusive);if(s===null)return;let a=Math.min(e.start+Re.maxViewportDays,e.start+r,s);if(a<=e.endExclusive)return;let l=ai(a);this.#G(this.viewport.start,l)&&(this.#m={source:{...this.viewport},requestedDays:r},this.#x({...this.viewport,endExclusive:l},"resize"))}#b(e,i){return e?.start===i?.start&&e?.endExclusive===i?.endExclusive&&e?.scale===i?.scale}#y(e=!1){let i=this.#h;if(i===null)return!1;let o=this.#R;if(!o||i<o.start||i>=o.endExclusive)return e&&o&&(this.#h=null),!1;if(!this.#I)return!1;let n=Math.max(this.dayWidth,this.viewportWidth-this.#L),s=(i-o.start)*this.dayWidth;return this.#E(s-n/2+this.dayWidth/2),this.#h=null,this.#_(),!0}#S(e){let i=this.#R,o=e?ie(e.start):null;if(!i||o===null||!this.$fastController.isConnected)return;let r=Gn[e.scale]??Gn.day,n=r===this.dayWidth?this.scrollLeft:(o+this.scrollLeft/r-i.start)*this.dayWidth,s=Math.max(this.dayWidth,this.viewportWidth-this.#L),a=Math.max(0,Math.min(n,this.chartWidth-s));a===this.scrollLeft&&n===this.scrollLeft||(this.scrollLeft=a,this.#p=Math.max(0,n),this.#f=this.#I?.scrollLeft??null)}#k(){this.#p!==null&&V.next().then(()=>{let e=this.#p,i=this.#I;this.#p=null,!(e===null||!i||!this.$fastController.isConnected)&&(i.scrollLeft=e,i.scrollLeft!==this.scrollLeft&&(this.scrollLeft=i.scrollLeft,this.#A()))})}#E(e){let i=this.#I;if(!i)return!1;let o=Math.max(0,e);i.scrollLeft=o;let r=Math.max(this.dayWidth,this.viewportWidth-this.#L),n=Math.max(0,this.chartWidth-r);return Math.abs(i.scrollLeft-o)<1&&o<=n?(this.#p=null,this.scrollLeft=i.scrollLeft,!0):(this.scrollLeft=Math.min(o,n),this.#p=o,this.#f=i.scrollLeft,!0)}#$(e,i){let o=ie(Re.min),r=ie(Re.endExclusive);if(o===null||r===null||i<=0||i>r-o||e<o||e>=r)return null;let n=e-Math.floor(i/2),s=Math.max(o,Math.min(n,r-i));return{start:ai(s),endExclusive:ai(s+i)}}#T(e){let i=new Set(Array.isArray(this.expandedRowIds)?this.expandedRowIds.filter(o=>typeof o=="string"):[]);i.has(e)?i.delete(e):i.add(e),this.$emit("expanded-change",{expandedRowIds:[...i]})}#F(e,i){let o=this.#t.find(l=>l.row.id===e);if(!o)return!1;let r=this.#P(o);if(r.length===0)return!1;let n=r.findIndex(l=>l.id===this.activeItemId),s=n<0?i>0?0:r.length-1:(n+i+r.length)%r.length,a=r[s];return this.activeItemId=a?.id??null,a&&this.#N(a),!0}#z(){let e=this.#R,i=this.rowHeight,o=0;this.#o=this.#t.map(r=>{let n=(this.#n.get(r.row.id)??[]).filter(d=>!d.time||e&&Lo(d.time,e.start,e.endExclusive)),s=Math.min(yx,Math.max(1,n.length)),a=Math.max(i,s*qi+bx),l={top:o,height:a,laneCapacity:s};return o+=a,l}),this.#i=o,this.#j()}#B(e){if(this.#o.length===0)return-1;let i=Math.max(0,Math.min(e,Math.max(0,this.#i-1))),o=0,r=this.#o.length;for(;o<r;){let n=Math.floor((o+r)/2),s=this.#o[n];s&&s.top+s.height<=i?o=n+1:r=n}return Math.min(o,this.#o.length-1)}#j(){let e=this.#I,i=e?.clientHeight??this.viewportHeight;if(!Number.isFinite(i)||i<=0)return;let o=Math.max(0,Vr+this.#i-i),r=Math.max(0,Math.min(e?.scrollTop??this.scrollTop,o));e&&e.scrollTop!==r&&(e.scrollTop=r),this.scrollTop=r}#M(e,i=!1){let o=this.#t[e],r=this.#o[e];if(!o||!r)return;this.activeRowId=o.row.id,this.#d=o.row.id,i||(this.activeItemId=null);let n=this.#I;if(n){let s=n.scrollTop,a=n.scrollTop+Math.max(0,n.clientHeight-Vr);r.top<s?n.scrollTop=r.top:r.top+r.height>a&&(n.scrollTop=r.top+r.height-(n.clientHeight-Vr)),this.scrollTop=n.scrollTop}this.#_(),this.#D(o.row.id)}#D(e){this.#d=e,this.#u!==null&&cancelAnimationFrame(this.#u),this.#u=requestAnimationFrame(()=>{this.#u=null,V.next().then(()=>{if(this.#d!==e||!this.$fastController.isConnected)return;let o=[...this.shadowRoot?.querySelectorAll(".row[data-row-id]")??[]].find(r=>r.dataset.rowId===e);o&&(o.focus(),this.#d=null)})})}#A(){this.#v=null,!(!this.$fastController.isConnected||this.#l!==null)&&(this.#l=requestAnimationFrame(()=>{this.#l=null,this.#_()}))}#_(){this.#v=null;let e=this.#R;if(!e){this.renderedRows=[],this.renderedDays=[],this.axisContextLabel="",this.axisContextStyle="";return}let i=Math.max(this.rowHeight,this.viewportHeight-Vr),o=this.#K,r=this.#d??o,n=this.#B(this.scrollTop),s=this.#B(this.scrollTop+i),a=Math.max(0,n-Hp),l=Math.min(this.#t.length,s+1+Hp),d=new Set(Array.from({length:Math.max(0,l-a)},(M,k)=>a+k)),h=r?this.#t.findIndex(M=>M.row.id===r):-1;h>=0&&d.add(h),this.renderedRows=[...d].sort((M,k)=>M-k).flatMap(M=>{let k=this.#t[M];return k?[this.#q(k)]:[]}),this.#d&&this.#D(this.#d);let p=Math.max(this.dayWidth,this.viewportWidth-this.#L),m=Math.max(0,Math.floor(this.scrollLeft/this.dayWidth)-Kn),_=Math.min(e.count,Math.ceil((this.scrollLeft+p)/this.dayWidth)+Kn),y=Math.min(e.endExclusive-1,e.start+Math.max(0,Math.floor(this.scrollLeft/this.dayWidth))),A=Math.min(e.endExclusive-1,e.start+Math.ceil((this.scrollLeft+p)/this.dayWidth)-1);if(this.axisContextLabel=this.#C(y),this.viewport.scale==="month"){let M=this.#C(A);M!==this.axisContextLabel&&(this.axisContextLabel+=` \u2013 ${M}`)}this.axisContextStyle=`--_axis-context-left:${this.scrollLeft+8}px;`,this.renderedDays=Array.from({length:Math.max(0,_-m)},(M,k)=>{let F=m+k,z=e.start+F,R=ai(z),P=Math.min(this.#W(z),e.endExclusive-z),L=this.#se(z);return{date:R,label:this.#ee(z,y),title:this.#ae(z),style:`--_day-left:${F*this.dayWidth}px;--_day-width:${this.dayWidth}px;--_day-label-width:${P*this.dayWidth}px;`,gridStyle:`--_grid-left:${F*this.dayWidth}px;`,gridBoundary:L}}),this.#w(e),this.#k()}#q(e){let i=this.#o[e.logicalIndex]??{top:e.logicalIndex*this.rowHeight,height:this.rowHeight,laneCapacity:1},o=this.#O(e),r=o.items,n=r.find(s=>s.item.id===this.activeItemId);return{...e,style:`--_row-top:${i.top}px;--_row-height:${i.height}px;`,indentStyle:`--_row-indent:${Math.max(0,e.level-1)*16}px;`,items:r,tabIndex:this.activeRowId===e.row.id||!this.activeRowId&&e.logicalIndex===0?"0":"-1",activeDescendant:n?.elementId??null,overflowCount:o.overflowCount,singleItemOverflow:o.singleItemOverflow}}#O(e){let i=this.#R;if(!i)return{items:[],overflowCount:0,singleItemOverflow:!1};let o=this.#ie(i),n=(this.#n.get(e.row.id)??[]).flatMap(k=>{if(!k.time)return this.scrollLeft<=220?[{item:k,left:8,width:Math.min(180,Math.max(80,k.label.length*7+92)),point:!1,clippedStart:!1,clippedEnd:!1,unscheduled:!0}]:[];if(!o||!Lo(k.time,o.start,o.endExclusive))return[];let F=Np(k.time,i.start,i.endExclusive,this.dayWidth);return F?[{item:k,...F,unscheduled:!1}]:[]}),s=this.#o[e.logicalIndex],a=s?.height??this.rowHeight,l=s?.laneCapacity??1,d=n.slice(0,l),h=n.findIndex(k=>k.item.id===this.activeItemId&&e.row.id===this.activeRowId),p=n[h];h>=l&&l>0&&p&&(d=[...d.slice(0,-1),p]);let m=Math.max(2,(a-d.length*qi)/2),_=d.map((k,F)=>{let z=k.item,R=z.id===this.selectedItemId,P=z.id===this.activeItemId&&e.row.id===this.activeRowId,L=k.point?Math.min(xx,Math.max(120,z.label.length*7+24)):Math.max(qi,k.width),j=this.chartWidth-(k.left-6),W=k.left+6,te=k.point&&L>j&&W>j,re=k.point?Math.max(qi,Math.min(L,te?W:j)):L,he=k.point?te?Math.max(0,W-re):k.left-6:k.left,$e=!k.point&&!k.unscheduled&&k.width<qi,pe=["item",z.presentation==="milestone"?"milestone":"",te?"label-before":"",$e?"narrow-interval":"",k.unscheduled?"unscheduled":"",k.clippedStart?"clipped-start":"",k.clippedEnd?"clipped-end":""].filter(Boolean).join(" "),dt=["item",z.presentation,k.unscheduled?"unscheduled":"",R?"selection":""].filter(Boolean).join(" ");return{item:z,style:`--_item-left:${he}px;--_item-top:${m+F*qi}px;--_item-height:${qi}px;--_item-geometry-width:${Math.max(2,k.width)}px;inline-size:${re}px;`,className:pe,partName:dt,selected:R,active:P,title:this.#ce(z),elementId:this.#le(z.id)}}),y=new Set(_.map(k=>k.item.id)),A=this.#P(e),M=A.reduce((k,F)=>k+(y.has(F.id)?0:1),0);return{items:_,overflowCount:M,singleItemOverflow:M===1&&A.length===1}}#P(e){let i=this.#R;return i?(this.#n.get(e.row.id)??[]).filter(o=>!o.time||Lo(o.time,i.start,i.endExclusive)):[]}#N(e){let i=this.#I,o=this.#R;if(!i||!o)return;let r=!1;if(!e.time)r=this.#E(0);else{let n=Po(e.time);if(n){let s=(n.start-o.start)*this.dayWidth,a=Math.max(this.dayWidth,this.viewportWidth-this.#L);(s<this.scrollLeft||s>this.scrollLeft+a-this.dayWidth)&&(r=this.#E(s-a/2))}}!r&&this.#p===null&&(this.scrollLeft=i.scrollLeft),this.#_()}#le(e){let i=this.#s.get(e);if(i)return i;let o=`violet-gantt-${this.#e}-item-${++this.#a}`;return this.#s.set(e,o),o}#ce(e){let i=this.#U(e.time),o=e.readOnlyReason?`. Read only: ${e.readOnlyReason}`:". Read only.";return`${e.label}. ${e.presentation}. ${i}. ${e.provenance}${o}${e.note?` ${e.note}`:""}`}#U(e){if(!e)return"Unscheduled";let i=Bo(this.resolvedLocale,{dateStyle:"medium",timeZone:"UTC"});if(e.kind==="day-point"){let l=ie(e.at);return l===null?e.at:i.format(new Date(l*li))}let o=ie(e.start),r=ie(e.endExclusive);if(o===null||r===null||r<=o)return`${e.start} to ${e.endExclusive}`;let n=r-o,s=new Date(o*li);return`${n===1?i.format(s):i.formatRange(s,new Date((r-1)*li))} (${n} ${n===1?"day":"days"})`}#ie(e){let i=Math.max(this.dayWidth,this.viewportWidth-this.#L),o=Math.max(0,Math.floor(this.scrollLeft/this.dayWidth)-Kn),r=Math.min(e.count,Math.ceil((this.scrollLeft+i)/this.dayWidth)+Kn);return{start:e.start+o,endExclusive:e.start+Math.max(o+1,r)}}get#K(){return this.shadowRoot?.activeElement?.closest(".row[data-row-id]")?.dataset.rowId??null}get#V(){let e=this.shadowRoot?.activeElement;return e===this.#I||!!e?.closest(".row[data-row-id]")}#Y(){let e=this.#r,i=this.activeRowId,o=this.#V,r=[],n=new Map;for(let k of Array.isArray(this.rows)?this.rows:[]){if(!this.#oe(k)||n.has(k.id)){r.push("duplicate, empty, or non-text row data");continue}n.set(k.id,k)}let s=new Map;for(let k of n.keys()){if(s.has(k))continue;let F=[],z=new Set,R=k,P="valid";for(;R;){let L=s.get(R);if(L){P=L;break}if(z.has(R)){P="invalid";break}let j=n.get(R);if(!j){P="invalid";break}z.add(R),F.push(R),R=j.parentId??null}for(let L of F)s.set(L,P);P==="invalid"&&r.push("orphan or cyclic row identity")}let a=new Map([...n].filter(([k])=>s.get(k)==="valid")),l=new Map;for(let k of a.values()){let F=k.parentId??null,z=l.get(F)??[];z.push(k),l.set(F,z)}let d=new Set(Array.isArray(this.expandedRowIds)?this.expandedRowIds.filter(k=>typeof k=="string"):[]),h=[],p=l.get(null)??[],m=p.map((k,F)=>({row:k,level:1,positionInSet:F+1,setSize:p.length})).reverse();for(;m.length>0;){let k=m.pop();if(!k)break;let{row:F,level:z,positionInSet:R,setSize:P}=k,L=l.get(F.id)??[],j=d.has(F.id);if(h.push({row:F,logicalIndex:h.length,level:z,positionInSet:R,setSize:P,parentId:F.parentId??null,hasChildren:L.length>0,expanded:j}),j)for(let W=L.length-1;W>=0;W-=1){let te=L[W];te&&m.push({row:te,level:z+1,positionInSet:W+1,setSize:L.length})}}let _=new Map;for(let k of Array.isArray(this.items)?this.items:[]){if(!this.#re(k)||_.has(k.id)){r.push("duplicate, empty, or non-text item data");continue}_.set(k.id,k)}let y=new Map,A=new Set;for(let k of a.values()){let F=[],z=new Set;for(let R of k.itemIds??[]){if(z.has(R)){r.push("duplicate row item identity");continue}z.add(R);let P=_.get(R);if(!P||P.rowId!==k.id){r.push("orphan or mismatched item identity");continue}if(!this.#X(P)){r.push("invalid item date or presentation");continue}A.add(P.id),F.push(P)}y.set(k.id,F)}A.size!==_.size&&r.push("unreferenced item identity");for(let k of this.#s.keys())A.has(k)||this.#s.delete(k);if(this.#r=a,this.#n=y,this.#t=h,this.presentedRowCount=h.length,this.#z(),this.validationMessage=r.length?`${r.length} invalid timeline record${r.length===1?" was":"s were"} omitted.`:"",i&&!h.some(k=>k.row.id===i)){let k=e.get(i)?.parentId??null;for(;k&&!h.some(F=>F.row.id===k);)k=e.get(k)?.parentId??null;this.activeRowId=k??h[0]?.row.id??null}else this.activeRowId||(this.activeRowId=h[0]?.row.id??null);h.length||(this.activeRowId=null),(this.activeRowId?y.get(this.activeRowId)??[]:[]).some(k=>k.id===this.activeItemId)||(this.activeItemId=null),this.#d&&!h.some(k=>k.row.id===this.#d)&&(this.#d=null),o&&this.$fastController.isConnected&&this.activeRowId&&this.#D(this.activeRowId),this.$fastController.isConnected?this.#_():this.#A()}#oe(e){return!!(e&&typeof e.id=="string"&&e.id.length>0&&typeof e.label=="string"&&(e.parentId===void 0||typeof e.parentId=="string")&&(e.description===void 0||typeof e.description=="string")&&Array.isArray(e.itemIds)&&e.itemIds.every(i=>typeof i=="string"))}#re(e){return!!(e&&typeof e.id=="string"&&e.id.length>0&&typeof e.rowId=="string"&&e.rowId.length>0&&typeof e.label=="string"&&(e.note===void 0||typeof e.note=="string")&&(e.readOnlyReason===void 0||typeof e.readOnlyReason=="string")&&["work","window","milestone"].includes(e.presentation)&&["planned","derived","actual","advisory"].includes(e.provenance))}#X(e){if(!e.time)return!0;if(typeof e.time!="object"||e.time.kind==="day-point"&&typeof e.time.at!="string"||e.time.kind==="day-range"&&(typeof e.time.start!="string"||typeof e.time.endExclusive!="string")||e.time.kind!=="day-point"&&e.time.kind!=="day-range")return!1;let i=Po(e.time);return!i||!this.#Q(i.start)||!i.point&&!this.#Q(i.endExclusive-1)?!1:e.presentation==="milestone"?i.point:!i.point}get#J(){return!!(this.status&&typeof this.status=="object"&&["ready","loading","empty","error"].includes(this.status.kind)&&(this.status.message===void 0||typeof this.status.message=="string"))}get#H(){return this.#J?this.status.kind:"error"}get#R(){return this.#ne().days}#ne(){let e=this.viewport,i=this.#g;if(i&&i.start===e?.start&&i.endExclusive===e?.endExclusive&&i.scale===e?.scale)return i;let o=ie(e?.start??""),r=ie(e?.endExclusive??""),n=ie(Re.min)??0,s=ie(Re.endExclusive)??0,a=o===null||r===null?0:r-o,l=e&&["day","week","month"].includes(e.scale),d=o===null||r===null||a<=0||a>Re.maxViewportDays||o<n||r>s||!l,h={start:e?.start,endExclusive:e?.endExclusive,scale:e?.scale,days:d?null:{start:o,endExclusive:r,count:a},error:d?`Viewport must be a half-open YYYY-MM-DD range within ${Re.min}\u2013${Re.endExclusive}, spanning at most ${Re.maxViewportDays.toLocaleString()} days.`:""};return this.#g=h,h}#Q(e){let i=ie(Re.min)??0,o=ie(Re.max)??0;return e>=i&&e<=o}#G(e,i){let o=ie(e),r=ie(i);return o!==null&&r!==null&&this.#Q(o)&&r>o&&r<=(ie(Re.endExclusive)??r)&&r-o<=Re.maxViewportDays}#ee(e,i){let o=new Date(e*li);return this.viewport.scale==="month"?e>=i&&(o.getUTCDate()===1||e===i&&this.#W(e)*this.dayWidth>=24)?Bo(this.resolvedLocale,{month:"short",timeZone:"UTC"}).format(o):"":this.viewport.scale==="week"?o.getUTCDay()===1?Bo(this.resolvedLocale,{month:"short",day:"numeric",timeZone:"UTC"}).format(o):"":Bo(this.resolvedLocale,{day:"numeric",timeZone:"UTC"}).format(o)}#W(e){if(this.viewport.scale==="week")return 7;if(this.viewport.scale!=="month")return 1;let i=new Date(e*li),o=new Date(i.getTime());return o.setUTCFullYear(i.getUTCFullYear(),i.getUTCMonth()+1,1),Math.max(1,Math.round((o.getTime()-i.getTime())/li))}#se(e){if(this.viewport.scale==="day")return!0;let i=new Date(e*li);return this.viewport.scale==="week"?i.getUTCDay()===1:i.getUTCDate()===1}#ae(e){return Bo(this.resolvedLocale,{dateStyle:"full",timeZone:"UTC"}).format(new Date(e*li))}#C(e){return Bo(this.resolvedLocale,{...this.viewport.scale==="month"?{}:{month:"long"},year:"numeric",timeZone:"UTC"}).format(new Date(e*li))}get#L(){if(this.#v===null){let i=this.shadowRoot?.querySelector(".name-header")?.getBoundingClientRect().width??0;this.#v=i>0?i:gx}return this.#v}get resolvedLocale(){return this.locale||document.documentElement.lang||navigator.language||"en-US"}get#I(){return this.shadowRoot?.querySelector(".viewport")}};c(X.prototype,"density");c(X.prototype,"locale");c({attribute:"aria-label",mode:"fromView"})(X.prototype,"ariaLabel");f(X.prototype,"rows");f(X.prototype,"items");f(X.prototype,"expandedRowIds");f(X.prototype,"selectedItemId");f(X.prototype,"viewport");f(X.prototype,"status");f(X.prototype,"today");f(X.prototype,"presentedRowCount");f(X.prototype,"renderedRows");f(X.prototype,"renderedDays");f(X.prototype,"axisContextLabel");f(X.prototype,"axisContextStyle");f(X.prototype,"validationMessage");f(X.prototype,"viewportError");f(X.prototype,"activeRowId");f(X.prototype,"activeItemId");f(X.prototype,"viewportWidth");f(X.prototype,"viewportHeight");f(X.prototype,"scrollTop");f(X.prototype,"scrollLeft");f(X.prototype,"hasToolbarContent");var Wp={name:"violet-gantt",template:zx,styles:Bp};var Ex='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><path d="M5 5L19 19"/><path d="M19 5L5 19"/></svg>',Kp=new Map;function Tx(t){let e=Kp.get(t);return e||(e=u`${u.partial(t)}`,Kp.set(t,e)),e}var Ix=g`
:host{
display:inline-flex;
inline-size:var(--violet-icon-size,1em);
block-size:var(--violet-icon-size,1em);
align-items:center;
justify-content:center;
aspect-ratio:1 / 1;
color:inherit;
flex:0 0 auto;
}

.glyph{
display:inline-flex;
inline-size:100%;
block-size:100%;
align-items:center;
justify-content:center;
color:inherit;
}

.glyph svg{
display:block;
inline-size:100%;
block-size:100%;
}
`,$x=u`
    <span
        class="glyph"
        part="glyph"
        role="${t=>t.decorative?"presentation":"img"}"
        aria-label="${t=>t.decorative?null:t.label||t.icon}"
        aria-hidden="${t=>t.decorative?"true":"false"}"
    >
        ${t=>Tx(ac(t.icon)?.svg??Ex)}
    </span>
`,Wi=class extends b{constructor(){super(),this.icon="system/search",this.label="",this.decorative=!1}};c(Wi.prototype,"icon");c(Wi.prototype,"label");c({mode:"boolean"})(Wi.prototype,"decorative");var Gp={name:"violet-icon",template:$x,styles:Ix};var Ax=g`
    ${Ne}

:host{
display:inline-flex;
vertical-align:middle;
--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_icon-size:clamp(16px,calc(var(--_target-size) * 0.5),20px);
}

.control{
box-sizing:border-box;
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_target-size);
block-size:var(--_target-size);
padding:0;
border:thin solid transparent;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
box-shadow:none;
cursor:pointer;
font-family:inherit;
font-size:var(--_control-type-size);
line-height:1;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:calc(var(--_space-inline-sm) / 2);
}


.control[data-appearance="primary"]{
background:var(--_action-primary-background);
color:var(--_action-primary-text);
box-shadow:var(--_shadow-control);
}

.control[data-appearance="primary"]:hover{
background:var(--_action-primary-hover);
}

.control[data-appearance="primary"]:active{
background:var(--_action-primary-pressed);
box-shadow:none;
}

.control[data-appearance="secondary"]{
background:var(--_action-secondary-background);
color:var(--_action-secondary-text);
border-color:var(--_action-secondary-border);
}

.control[data-appearance="secondary"]:hover{
background:var(--_action-secondary-hover);
}

.control[data-appearance="secondary"]:active{
background:var(--_action-secondary-pressed);
}


.control[data-appearance="quiet"]{
color:var(--_text-secondary);
background:transparent;
}

.control[data-appearance="quiet"]:hover{
background:var(--_action-secondary-background);
}

.control[data-appearance="quiet"]:active{
background:var(--_action-secondary-pressed);
}

.control[data-appearance="transparent"]{
color:var(--_text-secondary);
background:transparent;
}

.control[data-appearance="transparent"]:hover{
background:var(--_action-secondary-background);
}

.control[data-appearance="transparent"]:active{
background:var(--_action-secondary-pressed);
}

.control[disabled]{
opacity:0.5;
cursor:not-allowed;
box-shadow:none;
}

.icon{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_icon-size);
block-size:var(--_icon-size);
min-inline-size:var(--_icon-size);
min-block-size:var(--_icon-size);
flex:0 0 auto;
line-height:0;
}

::slotted(*){
max-inline-size:100%;
max-block-size:100%;
}

::slotted(img),
::slotted(svg),
::slotted(violet-icon){
display:block;
inline-size:100%;
block-size:100%;
}

::slotted(violet-icon){
--violet-icon-size:var(--_icon-size);
color:inherit;
}

::slotted(img){
object-fit:cover;
}

@media (forced-colors:active){
.control[data-appearance="quiet"],
.control[data-appearance="transparent"]{
color:ButtonText;
}

.control:focus-visible{
outline-color:Highlight;
}

.control[disabled]{
color:GrayText;
opacity:1;
}
}
`,Rx=u`
    <button
        class="control"
        part="control"
        type="${t=>t.type}"
        data-appearance="${t=>t.appearance}"
        aria-label="${t=>t.label}"
        title="${t=>t.label}"
        ?disabled="${t=>t.disabled}"
    >
        <span class="icon" part="icon"><slot></slot></span>
    </button>
`,Si=class extends b{constructor(){super(),this.appearance="secondary",this.label="",this.type="button",this.disabled=!1}};c(Si.prototype,"appearance");c(Si.prototype,"label");c(Si.prototype,"type");c({mode:"boolean"})(Si.prototype,"disabled");var Up={name:"violet-icon-button",template:Rx,styles:Ax,shadowOptions:{delegatesFocus:!0}};var Dx=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Fx=g`
    ${$}

:host{
display:block;
--_image-background:var(--violet-image-background,var(--_surface-subtle));
--_image-border:var(--violet-image-border,var(--_border-subtle));
--_image-radius:var(--violet-image-radius,var(--_radius-lg));
--_image-fit:var(--violet-image-fit,cover);
--_image-ratio:auto;
}

:host([shape="square"]){
--_image-radius:var(--_radius-sm);
}

:host([shape="rounded"]){
--_image-radius:var(--_radius-lg);
}

:host([shape="circle"]){
--_image-radius:var(--_radius-round);
}

:host([ratio="square"]){
--_image-ratio:1 / 1;
}

:host([ratio="landscape"]){
--_image-ratio:4 / 3;
}

:host([ratio="portrait"]){
--_image-ratio:3 / 4;
}

:host([ratio="video"]){
--_image-ratio:16 / 9;
}

:host([fit="contain"]){
--_image-fit:contain;
}

:host([fit="fill"]){
--_image-fit:fill;
}

.root{
position:relative;
box-sizing:border-box;
display:block;
inline-size:100%;
overflow:hidden;
border:1px solid var(--_image-border);
border-radius:var(--_image-radius);
background:var(--_image-background);
aspect-ratio:var(--_image-ratio);
}

.media,
.fallback{
inline-size:100%;
block-size:100%;
}

.media{
display:block;
object-fit:var(--_image-fit);
background:var(--_image-background);
}

.fallback{
display:grid;
place-items:center;
min-block-size:6rem;
color:var(--_text-muted);
font-size:var(--_caption-size);
line-height:var(--_caption-line);
text-align:center;
}

.fallback slot::slotted(*){
margin:0;
}

@media (forced-colors:active){
.root{
forced-color-adjust:none;
background:Canvas;
border-color:ButtonText;
}

.fallback{
color:CanvasText;
}
}
`,Mx=u`
    <div
        class="root"
        part="root"
        role="${t=>t.accessibleRole}"
        aria-label="${t=>t.accessibleLabel}"
        aria-hidden="${t=>t.decorative?"true":"false"}"
    >
        ${v(t=>!!t.src,u`
                <img
                    class="media"
                    part="image"
                    src="${t=>t.src}"
                    alt="${t=>t.computedAlt}"
                    loading="${t=>t.loading}"
                    decoding="async"
                    ?hidden="${t=>t.imageFailed}"
                    @error="${t=>t.handleImageError()}"
                />
            `)}
        <div class="fallback" part="fallback" ?hidden="${t=>t.showImage}">
            <slot name="fallback">Image unavailable</slot>
        </div>
    </div>
`,st=class extends b{constructor(){super(),this.src="",this.alt="",this.fit="cover",this.ratio="auto",this.shape="rounded",this.loading="lazy",this.decorative=!1,this.imageFailed=!1}connectedCallback(){super.connectedCallback(),this.syncVisualState()}srcChanged(){this.imageFailed=!1,this.syncVisualState()}get showImage(){return T.trackVolatile(),!!this.src&&!this.imageFailed}get computedAlt(){return T.trackVolatile(),this.decorative?"":this.alt}get accessibleRole(){return T.trackVolatile(),this.decorative||this.showImage?null:this.alt.trim()?"img":null}get accessibleLabel(){return T.trackVolatile(),this.decorative||this.showImage?null:this.alt.trim()||null}handleImageError(){this.imageFailed=!0,this.syncVisualState()}syncVisualState(){let e=this.shadowRoot?.querySelector(".media"),i=this.shadowRoot?.querySelector(".fallback");e&&(e.hidden=this.imageFailed),i&&(i.hidden=this.showImage)}};Dx([f],st.prototype,"imageFailed",void 0);c(st.prototype,"src");c(st.prototype,"alt");c(st.prototype,"fit");c(st.prototype,"ratio");c(st.prototype,"shape");c(st.prototype,"loading");c({mode:"boolean"})(st.prototype,"decorative");var Yp={name:"violet-image",template:Mx,styles:Fx};var Qp=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Xp=0,Vx=g`
    ${$}

:host{
display:grid;
--_panel-min-inline:var(--violet-listbox-min-inline-size,14rem);
--_panel-max-block:var(--violet-listbox-max-block-size,18rem);

--_space-inline-sm:var(--violet-space-inline-tight,4px);
--_panel-padding:var(--violet-listbox-padding,var(--_space-inline-sm));
}

.control{
box-sizing:border-box;
display:grid;
gap:2px;
min-inline-size:var(--_panel-min-inline);
max-block-size:min(var(--_panel-max-block),70vh);
overflow:auto;
padding:var(--_panel-padding);

border:1px solid transparent;
border-radius:var(--_radius-lg);
background:var(--_surface-card);
box-shadow:var(--_shadow-card);
outline:none;
}

.control:focus-visible{

--_option-active-ring:var(--_focus-ring);
box-shadow:
var(--_shadow-card),
0 0 0 2px var(--_focus-ring);
}

:host([disabled]) .control{
opacity:0.5;
cursor:not-allowed;
}

@media (forced-colors:active){
.control{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
box-shadow:none;
}

.control:focus-visible{
border-color:Highlight;
box-shadow:0 0 0 2px Highlight;
}
}
`,Ox=u`
    <div
        id="${t=>t.listboxId}"
        class="control"
        part="control"
        role="listbox"
        tabindex="${t=>t.disabled?"-1":"0"}"
        aria-disabled="${t=>String(t.disabled)}"
        aria-multiselectable="${t=>t.multiple?"true":null}"
        aria-label="${t=>t.label||t.getAttribute("aria-label")||"Options"}"
        @pointerdown="${t=>t.handlePointerDown()}"
        @focus="${t=>t.handleFocus()}"
        @keydown="${(t,e)=>t.handleKeydown(e.event)}"
    >
        <slot @slotchange="${t=>t.handleSlotChange()}" @request-select="${(t,e)=>t.handleRequestSelect(e.event)}"></slot>
    </div>
`,Pt=class extends b{#e=!1;#t=null;#o=[];#i=null;#r=!1;#n=!1;#s=!1;#a="";#c=0;constructor(){super(),Xp+=1,this.listboxId=`violet-listbox-${Xp}`,this.label="",this.activeValue="",this.selectedValues=[],this.disabled=!1,this.multiple=!1,this.selectionFollowsFocus=!1}get value(){return T.track(this,"value"),this.#t??""}set value(e){let i=e==null?null:String(e);this.#d(i,!0)}attributeChangedCallback(e,i,o){if(e==="value"){this.#r||this.#d(o,!1);return}super.attributeChangedCallback(e,i,o)}connectedCallback(){super.connectedCallback(),this.#t===null&&this.hasAttribute("value")?this.#t=this.getAttribute("value"):this.#t!==null&&this.#p(this.#t),this.handleSlotChange()}disconnectedCallback(){super.disconnectedCallback()}get options(){return vo(this)}get activeOptionId(){return this.#i?.optionId??""}handleSlotChange(){let e=this.options,i=ve(e),o=null;if(this.multiple){let n=new Set(this.selectedValues),s=this.#o.filter(h=>i.includes(h)&&n.has(h.value)),a=new Set(s.map(h=>h.value)),l=i.filter(h=>n.has(h.value)&&!a.has(h.value)),d=this.selectedValues.length>0?i.filter(h=>s.includes(h)||l.includes(h)):this.#o.length>0?[]:i.filter(h=>h.selected);this.#o=d,o=d[0]??null,this.#s=!0;try{this.selectedValues=d.map(h=>h.value),this.#h(d[0]?.value??null,!0)}finally{this.#s=!1}}else{let n=this.#o[0],s=n&&i.includes(n)&&(n.value===this.#t||!n.hasAttribute("value"))?n:bt(e,this.#t);this.#o=s?[s]:[],o=s,this.#s=!0;try{s&&(this.#t===null||n===s)&&this.#h(s.value,!0),this.selectedValues=s?[s.value]:[]}finally{this.#s=!1}}let r=xo(i,this.#i,this.activeValue,o??i[0]??null);this.#v(r)}handleFocus(){if(this.disabled)return;let e=ve(this.options);if(!this.#i||!e.includes(this.#i)){let o=this.#o.find(r=>e.includes(r))??null;this.#v(o??e[0]??null)}else this.#w();let i=this.#e;this.#e=!1,i||this.#x()}handlePointerDown(){return this.#e=!0,window.setTimeout(()=>{this.#e=!1}),!0}handleKeydown(e){if(this.disabled)return!0;switch(e.key){case"ArrowDown":return e.preventDefault(),this.#f(1),!1;case"ArrowUp":return e.preventDefault(),this.#f(-1),!1;case"Home":return e.preventDefault(),this.#m(ve(this.options)[0]??null),!1;case"End":{e.preventDefault();let i=ve(this.options);return this.#m(i.at(-1)??null),!1}case"Enter":case" ":return e.preventDefault(),this.#i&&!qe(this.#i)&&(this.multiple?this.#u(this.#i):this.#l(this.#i)),!1;case"a":case"A":return this.multiple&&(e.ctrlKey||e.metaKey)?(e.preventDefault(),this.toggleAll(),!1):!0;default:return e.key.length===1&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&this.#g(e.key),!0}}handleRequestSelect(e){e.stopPropagation();let i=wo(e,this.options);if(i)return this.multiple?this.#u(i):this.#l(i),!0;let o=e.detail?.value??"";return this.multiple?this.toggleValue(o):this.selectValue(o),!0}activeValueChanged(){this.#n||!this.$fastController.isConnected||(this.#i=ve(this.options).find(e=>e.value===this.activeValue)??null,this.#w())}selectedValuesChanged(){if(this.#s||!this.$fastController.isConnected||!this.multiple)return;let e=ve(this.options),i=new Set(this.selectedValues);this.#o=e.filter(o=>i.has(o.value)),this.#s=!0;try{this.#h(this.selectedValues.length>0?this.selectedValues[0]??null:null,!0)}finally{this.#s=!1}this.#w()}selectValue(e,i=!0){let o=ve(this.options).find(r=>r.value===e)??null;o&&this.#l(o,i)}toggleValue(e,i=!0){let o=ve(this.options).find(r=>r.value===e)??null;o&&this.#u(o,i)}toggleAll(){let e=ve(this.options),i=e.every(o=>this.#o.includes(o));this.#o=i?[]:[...e],this.#s=!0;try{this.selectedValues=this.#o.map(o=>o.value),this.#h(this.#o[0]?.value??null,!0)}finally{this.#s=!1}this.#v(e[0]??null),this.$emit("input",{value:this.value,selectedValues:[...this.selectedValues]}),this.$emit("change",{value:this.value,selectedValues:[...this.selectedValues]})}#l(e,i=!0){let o=!(this.#o.length===1&&this.#o[0]===e&&this.value===e.value);this.#o=[e],this.#s=!0;try{this.#h(e.value,!0),this.selectedValues=[e.value]}finally{this.#s=!1}this.#v(e),i&&o&&(this.$emit("input",{value:this.value}),this.$emit("change",{value:this.value}))}#u(e,i=!0){let o=new Set(this.#o);o.has(e)?o.delete(e):o.add(e),this.#o=this.options.filter(r=>o.has(r)),this.#s=!0;try{this.selectedValues=this.#o.map(r=>r.value),this.#h(this.#o[0]?.value??null,!0)}finally{this.#s=!1}this.#v(e),i&&(this.$emit("input",{value:this.value,selectedValues:[...this.selectedValues]}),this.$emit("change",{value:this.value,selectedValues:[...this.selectedValues]}))}#d(e,i){if(this.#h(e,i),!!this.$fastController.isConnected){if(!this.multiple){let o=e===null?null:bt(this.options,e);this.#o=o?[o]:[],this.#s=!0;try{this.selectedValues=o?[o.value]:[]}finally{this.#s=!1}}this.#w()}}#h(e,i){let o=this.#t??"";this.#t=e,i&&this.#p(e),o!==(e??"")&&T.notify(this,"value")}#p(e){this.#r=!0;try{yo(this,"value",e)}finally{this.#r=!1}}#f(e){let i=this.options,o=this.#i?i.indexOf(this.#i):-1,r=go(i,o<0?e===1?-1:0:o,e);this.#m(r>=0?i[r]??null:null)}#m(e){this.#v(e),this.#x(),!this.multiple&&this.selectionFollowsFocus&&e&&this.#l(e)}#v(e){this.#i=e,this.#w(),this.#n=!0;try{this.activeValue=e?.value??""}finally{this.#n=!1}}#g(e){window.clearTimeout(this.#c),this.#a=`${this.#a}${e.toLowerCase()}`;let i=yn(this.options,this.#a,this.#i);i&&this.#m(i),this.#c=window.setTimeout(()=>{this.#a=""},500)}#x(){this.#i?.shadowRoot?.querySelector('[part="control"]')?.scrollIntoView({block:"nearest"})}#w(){_o(this.options,this.#o,this.#i);let e=this.shadowRoot?.querySelector('[role="listbox"]');e&&(e.ariaActiveDescendantElement=this.#i)}};Qp([f],Pt.prototype,"activeValue",void 0);Qp([f],Pt.prototype,"selectedValues",void 0);c(Pt.prototype,"label");c({mode:"boolean"})(Pt.prototype,"disabled");c({mode:"boolean"})(Pt.prototype,"multiple");c({mode:"boolean",attribute:"selection-follows-focus"})(Pt.prototype,"selectionFollowsFocus");var Zp={name:"violet-listbox",template:Ox,styles:Vx,shadowOptions:{delegatesFocus:!0}},Jp=[bo("value")];No();var Hx=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},af=0,jx=g`
    ${Ne}

:host{
display:inline-flex;
vertical-align:middle;
--_panel-min-inline:var(--violet-menu-min-inline-size,180px);
--_panel-max-inline:var(--violet-menu-max-inline-size,320px);
--_panel-max-block:var(--violet-menu-max-height,360px);
--_panel-padding:var(--violet-menu-padding,var(--_space-inline-sm));
--_panel-radius:var(--violet-menu-radius,var(--violet-radius-floating,12px));
--_panel-gap:var(--violet-menu-gap,var(--_space-inline-sm));
--_panel-background:var(--violet-menu-background,var(--violet-color-surface-floating,#ffffff));

--_shadow-floating:var(--violet-shadow-floating,0 0 0 1px rgba(24,27,26,0.08),0 4px 12px -2px rgba(24,27,26,0.12),0 18px 40px -8px rgba(24,27,26,0.20));
--_panel-shadow:var(--violet-menu-shadow,var(--_shadow-floating));

--_panel-border-color:var(--violet-menu-border-color,transparent);
}

.anchor{
display:inline-flex;
}

.panel{
box-sizing:border-box;
position:fixed;
min-inline-size:var(--_panel-min-inline);
max-inline-size:var(--_panel-max-inline);
max-block-size:min(var(--_panel-max-block),80vh);
overflow-y:auto;
overscroll-behavior:contain;

inset:unset;
margin:0;
padding:var(--_panel-padding);
border:thin solid var(--_panel-border-color);
border-radius:var(--_panel-radius);
background:var(--_panel-background);
box-shadow:var(--_panel-shadow);
color:inherit;
font-family:inherit;
font-size:var(--_control-type-size);
line-height:var(--_type-body-line);
z-index:var(--_layer-popover);
}

@supports (anchor-name:--violet-anchor) and (position-area:block-end span-inline-end) and (position-try-fallbacks:flip-block){
.panel{
position-area:block-end span-inline-end;
margin-block-start:var(--_panel-gap);
position-try-fallbacks:flip-block,flip-inline,flip-block flip-inline;
}
}

.panel::backdrop{
background:transparent;
}


::slotted(hr){
border:none;
block-size:1px;
margin:var(--_space-inline-sm);
background:var(--_border-subtle);
}

@media (forced-colors:active){
.panel{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
}
}
`,qx=u`
    <span class="anchor" part="anchor">
        <slot
            name="trigger"
            @click="${t=>t.handleTriggerClick()}"
            @keydown="${(t,e)=>t.handleTriggerKeydown(e.event)}"
        ></slot>
    </span>
    <div
        class="panel"
        part="panel"
        id="${t=>t.panelId}"
        popover="auto"
        role="menu"
        aria-label="${t=>t.label||null}"
        @keydown="${(t,e)=>t.handlePanelKeydown(e.event)}"
        @toggle="${(t,e)=>t.handleToggle(e.event)}"
    >
        <slot @slotchange="${t=>t.handleItemsSlotChange()}"></slot>
    </div>
`,Ho=class extends b{#e;#t=-1;#o="";#i=0;#r=new Nt;#n=void 0;constructor(){super(),this.#e=af,af+=1,this.panelId=`violet-menu-panel-${this.#e}`,this.anchorName=Lt("violet-menu",this.#e),this.open=!1,this.label=""}connectedCallback(){super.connectedCallback(),this.#u(),this.#h()}disconnectedCallback(){this.#w(),this.#r.stop(this.#s),this.#n=void 0,super.disconnectedCallback()}toggle(){let e=this.#s;e&&(this.#p(),e.togglePopover())}show(){let e=this.#s;!e||e.matches(":popover-open")||(this.#p(),e.showPopover())}hide(){let e=this.#s;e?.matches(":popover-open")&&(this.#p(),e.hidePopover())}handleTriggerClick(){let e=this.#s;e&&(this.#n="trigger",e.togglePopover())}handleTriggerKeydown(e){switch(e.key){case"ArrowDown":return e.preventDefault(),this.#m("first"),!1;case"ArrowUp":return e.preventDefault(),this.#m("last"),!1}return!0}handlePanelKeydown(e){let i=this.#c;if(i.length===0)return!0;switch(e.key){case"ArrowDown":return e.preventDefault(),this.#v(this.#g(this.#t,1,i)),!1;case"ArrowUp":return e.preventDefault(),this.#v(this.#g(this.#t,-1,i)),!1;case"Home":return e.preventDefault(),this.#v(0),!1;case"End":return e.preventDefault(),this.#v(i.length-1),!1;case"Enter":case" ":{e.preventDefault();let o=i[this.#t];return o&&!o.disabled&&(o.$emit("invoke"),this.#f("invoke")),!1}case"Escape":return e.preventDefault(),this.#f("keyboard"),this.#a?.focus(),!1;case"Tab":return this.#f("keyboard"),!0;default:{if(e.key.length===1&&!e.ctrlKey&&!e.metaKey&&!e.altKey){this.#x(e.key,i);break}return!0}}return!1}handleToggle(e){if(e.oldState===e.newState){this.open=e.newState==="open",this.#n=void 0;return}let i=e.newState==="open";this.#n===void 0&&(this.#n=i?null:"light-dismiss"),this.open=i,i?(this.#u(),this.#d(),requestAnimationFrame(()=>{this.open&&this.#t===-1&&this.#v(0)})):(this.#r.stop(this.#s),this.#t=-1,this.#w()),this.#h();let o=this.#n;this.#n=void 0,this.$emit("open-change",o?{open:i,reason:o}:{open:i})}handleItemsSlotChange(){this.#b()}openChanged(){if(!this.$fastController.isConnected)return;let e=this.#s;if(!e)return;let i=e.matches(":popover-open");this.open&&!i?(this.#p(),e.showPopover()):!this.open&&i&&(this.#p(),e.hidePopover()),this.#h()}get#s(){return this.shadowRoot?.querySelector(".panel")??null}get#a(){return(this.shadowRoot?.querySelector('slot[name="trigger"]')?.assignedElements({flatten:!0})??[])[0]??null}get#c(){return Array.from(this.querySelectorAll("violet-menu-item"))}get#l(){return this.shadowRoot?.querySelector(".anchor")??null}#u(){Bt(this.#l,null,this.#s,this.anchorName)}#d(){this.#r.start(()=>this.#a??this.#l??this,()=>this.#s,()=>["below","below","start",getComputedStyle(this).getPropertyValue("--_panel-gap"),this,4])}#h(){let e=this.#a;if(!e)return;e.setAttribute("aria-haspopup","menu"),e.setAttribute("aria-expanded",String(this.open));let i=this.shadowRoot;i&&"referenceTarget"in ShadowRoot.prototype?(i.referenceTarget=this.panelId,this.id||(this.id=`${this.panelId}-host`),e.setAttribute("aria-controls",this.id)):e.removeAttribute("aria-controls")}#p(){this.#n===void 0&&(this.#n=null)}#f(e){let i=this.#s;i?.matches(":popover-open")&&(this.#n=e,i.hidePopover())}#m(e){let i=this.#s;if(!i)return;let o=this.#c;if(i.matches(":popover-open")){let r=e==="first"?1:-1;this.#v(this.#t===-1?e==="first"?0:o.length-1:this.#g(this.#t,r,o));return}this.#n="trigger",i.showPopover(),this.#v(e==="first"?0:o.length-1)}#v(e){let i=this.#c;e<0||e>=i.length||(this.#t=e,i[e]?.focus())}#g(e,i,o){let r=o.length;if(r===0)return-1;let n=e+i;return n<0?n=r-1:n>=r&&(n=0),n}#x(e,i){this.#i&&clearTimeout(this.#i),this.#o+=e.toLowerCase(),this.#i=window.setTimeout(()=>{this.#w()},500);let o=this.#t+1;for(let r=0;r<i.length;r++){let n=(o+r)%i.length,s=i[n];if(s&&s.labelText.toLowerCase().startsWith(this.#o)){this.#v(n);return}}}#w(){this.#o="",this.#i&&(clearTimeout(this.#i),this.#i=0)}#b(){for(let e of this.#c)e.removeEventListener("invoke",this.#y),e.addEventListener("invoke",this.#y)}#y=()=>{let e=this.getRootNode(),i=this.contains(e.activeElement)||this.matches(":focus-within");this.#f("invoke"),i&&this.#a?.focus()}};Hx([f],Ho.prototype,"open",void 0);c(Ho.prototype,"label");var lf={name:"violet-menu",template:qx,styles:jx};var Wx=g`
    ${Ne}

:host{
display:flex;
--_surface-hover:var(--violet-color-surface-subtle,#e9e5de);
--_surface-pressed:var(--violet-color-surface-pressed,#d8dcd6);
}

.control{
box-sizing:border-box;
display:flex;
align-items:center;
gap:calc(var(--_space-inline-sm) * 2);
inline-size:100%;
min-block-size:var(--_target-size);
padding-inline:var(--_space-inline-md);
padding-block:0;
border:none;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
cursor:pointer;
font-family:inherit;
font-size:var(--_control-type-size);
line-height:var(--_type-body-line);
text-align:start;
white-space:nowrap;
transition:background-color var(--_duration-fast) var(--_easing-standard);
}

.control:hover:not([aria-disabled="true"]){
background:var(--_surface-hover);
}

.control:active:not([aria-disabled="true"]){
background:var(--_surface-pressed);
}

.control:focus-visible{
background:var(--_surface-hover);
outline:2px solid var(--_focus-ring);
outline-offset:-2px;
}

.control[aria-disabled="true"]{
color:var(--_text-secondary);
cursor:not-allowed;
opacity:0.5;
}

.control[aria-disabled="true"]:hover{
background:transparent;
}

slot[name="before"],
slot[name="after"]{
display:inline-flex;
align-items:center;
flex:0 0 auto;
}

.label{
flex:1 1 auto;
min-inline-size:0;
}

@media (forced-colors:active){
.control:hover:not([aria-disabled="true"]){
forced-color-adjust:none;
background:Highlight;
color:HighlightText;
}

.control:focus-visible{
outline-color:Highlight;
}

.control[aria-disabled="true"]{
color:GrayText;
}
}
`,Kx=u`
    <div
        class="control"
        part="control"
        role="menuitem"
        tabindex="-1"
        aria-disabled="${t=>t.disabled?"true":"false"}"
        @click="${(t,e)=>t.handleClick(e.event)}"
    >
        <slot name="before" part="before"></slot>
        <span class="label" part="label"><slot></slot></span>
        <slot name="after" part="after"></slot>
    </div>
`,Or=class extends b{constructor(){super(),this.disabled=!1}handleClick(e){if(this.disabled){e.preventDefault(),e.stopPropagation();return}this.$emit("invoke")}get labelText(){return this.textContent?.trim()??""}};c({mode:"boolean"})(Or.prototype,"disabled");var cf={name:"violet-menu-item",template:Kx,styles:Wx,shadowOptions:{delegatesFocus:!0}};var uf=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},df=0,Gx=g`
    ${Ne}


:host([hidden]){
display:none;
}

:host{
display:block;
--_surface-hover:var(--violet-color-surface-subtle,#e9e5de);
--_surface-active:var(--violet-color-surface-subtle,#e9e5de);
--_surface-selected:var(--violet-color-surface-selected,#dfecf4);
--_option-mark:var(--violet-color-control-selected-foreground,#1b5f80);
--_option-mark-size:0.6875rem;
--_focus-ring-width:var(--violet-size-focus-ring-width,2px);
--_control-caption-size:var(--violet-control-caption-size,var(--violet-type-caption-size,12px));
--_type-caption-line:var(--violet-type-caption-line,16px);
--_option-padding-inline-start:var(--violet-option-padding-inline-start,calc(var(--_space-inline-md) * 1.5));
--_option-padding-inline-end:var(--violet-option-padding-inline-end,calc(var(--_space-inline-md) * 1.5));
}

.control{
box-sizing:border-box;
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_space-inline-sm);
position:relative;
min-block-size:var(--_target-size);
padding-inline-start:var(--_option-padding-inline-start);

padding-inline-end:calc(var(--_option-padding-inline-end) + 1.25rem);
padding-block:var(--_space-inline-sm);
border:1px solid transparent;
border-radius:var(--_radius-md);
background:transparent;
color:inherit;
cursor:pointer;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard);
}






:host([active]) .control{
background:var(--violet-option-active-background,var(--_surface-active));
box-shadow:inset 0 0 0 var(--_focus-ring-width) var(--violet-option-active-ring,var(--_option-active-ring,transparent));
}

:host([selected]) .control{
background:var(--_surface-selected);
}



:host([active][selected]) .control{
background:var(--violet-option-active-background,var(--_surface-selected));
}


:host([selected]) .control::after{
content: "";
position:absolute;
inset-inline-end:calc(var(--_option-padding-inline-end) - 2px);
inset-block-start:calc(var(--_space-inline-sm) + (var(--_type-body-line) - var(--_option-mark-size)) / 2);
inline-size:var(--_option-mark-size);
block-size:var(--_option-mark-size);
background:var(--_option-mark);
clip-path:polygon(14% 44%,0 59%,37% 100%,100% 16%,84% 0,35% 62%);
}

.control:not(.disabled):hover{
background:var(--_surface-hover);
}


:host([active]) .control:not(.disabled):hover{
background:var(--violet-option-active-background,var(--_surface-hover));
}

.control.disabled{
color:var(--_text-secondary);
cursor:not-allowed;
opacity:0.5;
}

.before,
.after{
display:inline-flex;
align-items:center;
justify-content:center;
min-inline-size:0;
}

.content{
display:grid;
min-inline-size:0;
}

.label{
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
}

.description{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}


:host([selected]) .description{
color:var(--_text-secondary);
}

@media (forced-colors:active){
.control{
forced-color-adjust:none;
border-color:transparent;
background:Canvas;
color:ButtonText;
}

:host([active]) .control,
:host([active][selected]) .control,
:host([active]) .control:not(.disabled):hover,
:host([selected]) .control{
border-color:Highlight;
background:Highlight;
box-shadow:none;
color:HighlightText;
}

:host([selected]) .control::after{
background:HighlightText;
}

.control.disabled{
color:GrayText;
}
}
`,Ux=u`
    <div
        class="${t=>`control${t.active?" active":""}${t.selected?" selected":""}${t.isDisabled?" disabled":""}`}"
        part="control"
        @click="${(t,e)=>t.handleClick(e.event)}"
    >
        <span class="before" part="before"><slot name="before"></slot></span>
        <span class="content" part="content">
            <span class="label" part="label"><slot></slot></span>
            <span class="description" part="description" ?hidden="${t=>!t.hasDescription}">
                <slot name="description" @slotchange="${t=>t.handleDescriptionSlotChange()}"></slot>
            </span>
        </span>
        <span class="after" part="after"><slot name="after"></slot></span>
    </div>
`,Ht=class extends b{#e=null;#t=!1;constructor(){super(),df+=1,this.optionId=`violet-option-${df}`,this.label="",this.selected=!1,this.active=!1,this.disabled=!1,this.groupDisabled=!1,this.hasDescription=!1}get value(){return T.track(this,"value"),this.#e??this.labelText}set value(e){let i=e==null?null:String(e),o=this.#e??this.labelText;this.#e=i,this.#o(i),o!==(this.#e??this.labelText)&&T.notify(this,"value")}attributeChangedCallback(e,i,o){if(e==="value"){if(!this.#t){let r=this.#e??this.labelText;this.#e=o,r!==(this.#e??this.labelText)&&T.notify(this,"value")}return}super.attributeChangedCallback(e,i,o)}connectedCallback(){super.connectedCallback(),this.#e===null&&this.hasAttribute("value")?this.#e=this.getAttribute("value"):this.#e!==null&&this.#o(this.#e),this.id||=this.optionId,this.setAttribute("role","option"),this.#i(),this.handleDescriptionSlotChange()}selectedChanged(){this.#i()}disabledChanged(){this.#i()}groupDisabledChanged(){this.#i()}labelChanged(){this.#e===null&&T.notify(this,"value")}handleDescriptionSlotChange(){let i=this.shadowRoot?.querySelector('slot[name="description"]')?.assignedNodes({flatten:!0}).some(o=>o.textContent?.trim());this.hasDescription=!!i}handleClick(e){if(this.isDisabled){e.preventDefault(),e.stopPropagation();return}this.$emit("request-select",{value:this.value})}get labelText(){return this.label?this.label:Array.from(this.childNodes).filter(i=>!(i instanceof HTMLElement&&i.slot)).map(i=>i.textContent??"").join(" ").replace(/\s+/g," ").trim()}get isDisabled(){return this.disabled||this.groupDisabled}#o(e){this.#t=!0;try{yo(this,"value",e)}finally{this.#t=!1}}#i(){this.isConnected&&(this.setAttribute("aria-selected",String(this.selected)),this.isDisabled?this.setAttribute("aria-disabled","true"):this.removeAttribute("aria-disabled"))}};uf([f],Ht.prototype,"hasDescription",void 0);uf([f],Ht.prototype,"groupDisabled",void 0);c(Ht.prototype,"label");c({mode:"boolean"})(Ht.prototype,"selected");c({mode:"boolean"})(Ht.prototype,"active");c({mode:"boolean"})(Ht.prototype,"disabled");var hf={name:"violet-option",template:Ux,styles:Gx},pf=[bo("value")];var Yx=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},ff=0,Xx=g`
    ${$}

:host{
display:grid;
gap:var(--_space-stack-2xs);
}

.label{
padding-inline:calc(var(--_space-sm) * 1.5);
color:var(--_text-secondary);
font-size:var(--_caption-size);
font-weight:500;
line-height:var(--_caption-line);
}

:host([disabled]) .label{
color:var(--_text-muted);
}

.options{
display:grid;
gap:2px;
}

::slotted(violet-option){
--violet-option-padding-inline-start:calc(var(--_space-sm) * 3);
}
`,Qx=u`
    ${v(t=>!!t.label,u`
            <div class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</div>
        `)}
    <div class="options" part="options">
        <slot></slot>
    </div>
`,Ki=class extends b{#e;constructor(){super(),this.#e=this.attachInternals(),this.label="",this.disabled=!1,ff+=1,this.labelId=`violet-option-group-label-${ff}`}connectedCallback(){super.connectedCallback(),this.#t()}labelChanged(){this.#t()}disabledChanged(){for(let e of this.querySelectorAll("violet-option"))e.closest("violet-option-group")===this&&(e.groupDisabled=this.disabled);this.$emit("group-state-change",{disabled:this.disabled})}#t(){this.#e.role="group",this.#e.ariaLabel=this.label||""}};Yx([f],Ki.prototype,"labelId",void 0);c(Ki.prototype,"label");c({mode:"boolean"})(Ki.prototype,"disabled");var mf={name:"violet-option-group",template:Qx,styles:Xx};var Zn={fromView(t){let e=Number.parseInt(t,10);return Number.isFinite(e)?e:0},toView(t){return String(t)}},Zx=g`
    ${Ne}

:host{
display:inline-flex;
max-inline-size:100%;
--_space-xs:var(--violet-space-stack-tight,4px);
--_space-layout-sm:var(--violet-space-layout-panel,12px);
--_text-primary:var(--violet-color-text-primary,#181b1a);
}

.nav{
display:inline-flex;
max-inline-size:100%;
}

.list{
display:inline-flex;
align-items:center;
flex-wrap:wrap;
gap:calc(var(--_space-xs) / 2);
margin:0;
padding:0;
list-style:none;
}

.item{
display:inline-flex;
align-items:center;
}

.button,
.ellipsis{
box-sizing:border-box;
min-inline-size:var(--_target-size);
min-block-size:var(--_target-size);
border-radius:var(--_radius-md);
font-family:inherit;
font-size:var(--_control-body-size);
font-variant-numeric:tabular-nums;
font-weight:var(--violet-type-body-weight,400);
line-height:var(--_type-body-line);
}

.button{
display:inline-flex;
align-items:center;
justify-content:center;
padding:0 var(--_space-inline-md);
border:1px solid transparent;
background:transparent;
color:var(--_text-secondary);
cursor:pointer;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard);
}

.button:hover{
background:var(--_action-secondary-background);
color:var(--_text-primary);
}

.button:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}


.button[aria-current="page"]{
background:var(--_action-secondary-background);
border-color:var(--_action-secondary-border);
color:var(--_text-primary);
font-weight:500;
}

.button[data-kind="nav"]{
padding-inline:var(--_space-layout-sm);
}

.button[disabled]{
opacity:0.5;
cursor:not-allowed;
}

.ellipsis{
display:inline-flex;
align-items:center;
justify-content:center;
padding:0 var(--_space-inline-md);
color:var(--_text-muted);
}

@media (forced-colors:active){
.button,
.ellipsis{
forced-color-adjust:none;
}

.button{
border-color:ButtonText;
color:ButtonText;
background:Canvas;
box-shadow:none;
}

.button[aria-current="page"]{
background:Highlight;
border-color:Highlight;
color:HighlightText;
}

.ellipsis{
color:ButtonText;
}
}
`,Jx=u`
    <nav class="nav" part="nav" aria-label="${t=>t.label}">
        <ol class="list" part="list"></ol>
    </nav>
`,jt=class extends b{#e;constructor(){super(),this.#e=!1,this.label="Pagination",this.disabled=!1,this.page=1,this.pageCount=1,this.siblingCount=1,this.boundaryCount=1}connectedCallback(){super.connectedCallback(),this.#e=!0,this.page=Qn(this,"page",this.page||1),this.pageCount=Qn(this,"page-count",this.pageCount||1),this.siblingCount=Qn(this,"sibling-count",this.siblingCount||0),this.boundaryCount=Qn(this,"boundary-count",this.boundaryCount||0),this.#e=!1,this.#t(),this.#o()}pageChanged(){!this.isConnected||this.#e||(this.#t(),this.#o())}pageCountChanged(){!this.isConnected||this.#e||(this.#t(),this.#o())}siblingCountChanged(){!this.isConnected||this.#e||(this.#t(),this.#o())}boundaryCountChanged(){!this.isConnected||this.#e||(this.#t(),this.#o())}goPrevious(){this.goToPage(this.page-1)}goNext(){this.goToPage(this.page+1)}goToPage(e){if(this.disabled)return;let i=vf(e,1,this.pageCount);i!==this.page&&(this.page=i,this.#o(),this.$emit("change",{page:this.page}))}#t(){this.pageCount=Math.max(1,this.pageCount||1),this.siblingCount=Math.max(0,this.siblingCount||0),this.boundaryCount=Math.max(0,this.boundaryCount||0),this.page=vf(this.page||1,1,this.pageCount)}#o(){let e=this.listElement;if(!e)return;let i=document.createDocumentFragment();i.append(this.#r("Previous","previous-button","Previous page",this.page<=1,()=>{this.goPrevious()}));for(let o of this.#i()){if(o.kind==="ellipsis"){i.append(this.#s());continue}i.append(this.#n(o.page,o.current))}i.append(this.#r("Next","next-button","Next page",this.page>=this.pageCount,()=>{this.goNext()})),e.replaceChildren(i)}#i(){return ew(this.page,this.pageCount,this.siblingCount,this.boundaryCount).map((i,o)=>i==="ellipsis"?{kind:"ellipsis",key:`ellipsis-${o}`}:{kind:"page",key:`page-${i}`,page:i,current:i===this.page})}#r(e,i,o,r,n){let s=document.createElement("li");s.className="item",s.setAttribute("part",i==="previous-button"?"item previous":"item next");let a=document.createElement("button");return a.className="button",a.type="button",a.dataset.kind="nav",a.setAttribute("part",`button ${i}`),a.setAttribute("aria-label",o),a.disabled=this.disabled||r,a.textContent=e,a.addEventListener("click",n),s.append(a),s}#n(e,i){let o=document.createElement("li");o.className="item",o.setAttribute("part","item page-item");let r=document.createElement("button");return r.className="button",r.type="button",r.setAttribute("part",i?"button current-button":"button page-button"),r.setAttribute("aria-label",i?`Page ${e}, current page`:`Go to page ${e}`),r.setAttribute("aria-current",i?"page":"false"),r.disabled=this.disabled||i,r.textContent=String(e),r.addEventListener("click",()=>this.goToPage(e)),o.append(r),o}#s(){let e=document.createElement("li");e.className="item",e.setAttribute("part","item ellipsis-item");let i=document.createElement("span");return i.className="ellipsis",i.setAttribute("part","ellipsis"),i.setAttribute("aria-hidden","true"),i.textContent="...",e.append(i),e}get listElement(){return this.shadowRoot?.querySelector(".list")??null}};c(jt.prototype,"label");c({mode:"boolean"})(jt.prototype,"disabled");c({attribute:"page",converter:Zn})(jt.prototype,"page");c({attribute:"page-count",converter:Zn})(jt.prototype,"pageCount");c({attribute:"sibling-count",converter:Zn})(jt.prototype,"siblingCount");c({attribute:"boundary-count",converter:Zn})(jt.prototype,"boundaryCount");var gf={name:"violet-pagination",template:Jx,styles:Zx};function ew(t,e,i,o){let r=La(1,Math.min(o,e)),n=La(Math.max(e-o+1,o+1),e),s=Math.max(Math.min(t-i,e-o-i*2-1),o+2),a=Math.min(Math.max(t+i,o+i*2+2),n.length>0?n[0]-2:e-1),l=[];return l.push(...r),s>o+2?l.push("ellipsis"):e>o+1&&l.push(o+1),l.push(...La(s,a)),a<e-o-1?l.push("ellipsis"):e-o>o&&l.push(e-o),l.push(...n),Array.from(new Set(l))}function La(t,e){return e<t?[]:Array.from({length:e-t+1},(i,o)=>t+o)}function vf(t,e,i){return Math.min(Math.max(t,e),i)}function Qn(t,e,i){let o=t.getAttribute(e);if(!o)return i;let r=Number.parseInt(o,10);return Number.isFinite(r)?r:i}var yf=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},bf=0,tw=g`
    ${$}

:host{
display:inline-flex;
--_persona-size:var(--violet-persona-size,32px);
--_persona-font-size:var(--violet-persona-font-size,12px);
}

:host([size="xs"]){
--_persona-size:var(--violet-persona-size,24px);
--_persona-font-size:var(--violet-persona-font-size,10px);
}

:host([size="sm"]){
--_persona-size:var(--violet-persona-size,32px);
--_persona-font-size:var(--violet-persona-font-size,12px);
}

:host([size="md"]){
--_persona-size:var(--violet-persona-size,40px);
--_persona-font-size:var(--violet-persona-font-size,14px);
}

:host([size="lg"]){
--_persona-size:var(--violet-persona-size,48px);
--_persona-font-size:var(--violet-persona-font-size,16px);
}

:host([size="xl"]){
--_persona-size:var(--violet-persona-size,64px);
--_persona-font-size:var(--violet-persona-font-size,20px);
}

.root{
box-sizing:border-box;
position:relative;
display:grid;
place-items:center;
inline-size:var(--_persona-size);
block-size:var(--_persona-size);
overflow:hidden;

border:1px solid transparent;
border-radius:var(--_radius-round);
background:var(--_tone-background,var(--_surface-subtle));
color:var(--_tone-foreground,var(--_text-primary));
font-size:var(--_persona-font-size);
font-weight:500;
line-height:1;
letter-spacing:0.02em;
text-transform:uppercase;
user-select:none;
-webkit-user-select:none;
}

.root[data-tone="moss"]{
--_tone-background:color-mix(in srgb,#b9d3b0 48%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.root[data-tone="sky"]{
--_tone-background:color-mix(in srgb,#b8d2eb 50%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.root[data-tone="amber"]{
--_tone-background:color-mix(in srgb,#e8d09c 52%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.root[data-tone="terracotta"]{
--_tone-background:color-mix(in srgb,#e2b29d 54%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.root[data-tone="plum"]{
--_tone-background:color-mix(in srgb,#cfbddb 54%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.root[data-tone="slate"]{
--_tone-background:color-mix(in srgb,#c8cfdb 56%,var(--_surface-card));
--_tone-foreground:var(--_text-primary);
}

.image{
inline-size:100%;
block-size:100%;
object-fit:cover;
display:block;
}

.fallback{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:100%;
block-size:100%;
}






.fallback::before{
content:attr(data-initials);
}

@media (forced-colors:active){
.root{
forced-color-adjust:none;
background:Canvas;
color:CanvasText;
border-color:ButtonText;
box-shadow:none;
}
}
`,iw=u`
    <div
        class="root"
        part="root"
        data-tone="${t=>t.tone}"
        role="${t=>t.decorative?"presentation":"img"}"
        aria-hidden="${t=>t.decorative?"true":"false"}"
        aria-label="${t=>t.decorative?null:t.accessibleLabel}"
    >
        ${v(t=>!!t.src,u`
                <img
                    class="image"
                    part="image"
                    src="${t=>t.src}"
                    alt=""
                    ?hidden="${t=>t.imageFailed}"
                    @error="${t=>t.handleImageError()}"
                />
            `)}
        <span
            class="fallback"
            part="fallback"
            aria-hidden="true"
            data-initials="${t=>t.displayInitials}"
            ?hidden="${t=>!!t.src&&!t.imageFailed}"
        ></span>
    </div>
`,wt=class extends b{constructor(){super(),bf+=1,this.personaId=`violet-persona-${bf}`,this.label="",this.src="",this.initials="",this.decorative=!1,this.size="sm",this.imageFailed=!1,this.tone="moss"}connectedCallback(){super.connectedCallback(),this.syncTone()}labelChanged(){this.syncTone()}initialsChanged(){this.syncTone()}srcChanged(){this.imageFailed=!1}handleImageError(){this.imageFailed=!0}get accessibleLabel(){return T.trackVolatile(),this.label||this.displayInitials||"Persona"}get displayInitials(){return T.trackVolatile(),this.initials.trim()?this.initials.trim().slice(0,this.size==="xs"?1:3).toUpperCase():ow(this.label,this.size==="xs")||"?"}syncTone(){let e=this.label||this.initials||this.personaId||"",i=["moss","sky","amber","terracotta","plum","slate"],o=Array.from(e).reduce((r,n)=>r+n.charCodeAt(0),0);this.tone=i[o%i.length]??"moss"}};yf([f],wt.prototype,"imageFailed",void 0);yf([f],wt.prototype,"tone",void 0);function ow(t,e){let i=t.replace(/\s+/g," ").trim();if(!i)return"";let o=i.split(" ").map(r=>r.replace(/[^A-Za-z0-9]/g,"")).filter(Boolean);return o.length===0?"":e||o.length===1?o[0].charAt(0).toUpperCase():`${o[0].charAt(0)}${o.at(-1)?.charAt(0)??""}`.toUpperCase()}c(wt.prototype,"label");c(wt.prototype,"src");c(wt.prototype,"initials");c({mode:"boolean"})(wt.prototype,"decorative");c(wt.prototype,"size");var xf={name:"violet-persona",template:iw,styles:tw};var wf={pending:"Pending",in_progress:"In progress",complete:"Done",failed:"Failed",skipped:"Skipped"};function Gi(t){return Object.hasOwn(wf,t.status)?t.status:"pending"}var rw=g`
    ${$}

:host{
display:grid;
gap:var(--_space-stack-xs);
min-inline-size:0;
color:var(--_text-primary);
--_plan-marker-size:20px;
--_plan-success:var(--violet-color-state-success-text,#2c5e4b);
--_plan-danger:var(--violet-color-state-danger-text,#c42a1a);
}

:host([hidden]){
display:none;
}

.summary{
margin:0;
font-size:var(--_caption-size);
line-height:var(--_caption-line);
color:var(--_text-secondary);
overflow-wrap:anywhere;
}

.steps{
display:grid;
gap:var(--_space-stack-xs);
margin:0;
padding:0;
list-style:none;
}

.step{
display:grid;
grid-template-columns:var(--_plan-marker-size) minmax(0,1fr);
column-gap:var(--_space-sm);
align-items:start;
}

.marker{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_plan-marker-size);
block-size:var(--_plan-marker-size);
border-radius:50%;
font-size:var(--_caption-size);
line-height:1;
color:var(--_text-secondary);
box-shadow:inset 0 0 0 1px currentColor;
--violet-icon-size:14px;
}

.step[data-status="in_progress"] .marker,
.step[data-status="complete"] .marker,
.step[data-status="failed"] .marker{
box-shadow:none;
}

.step[data-status="complete"] .marker{
color:var(--_plan-success);
}

.step[data-status="failed"] .marker{
color:var(--_plan-danger);
}

.text{
display:grid;
min-inline-size:0;
font-size:var(--_body-size);
line-height:var(--_body-line);
}

.heading{
display:flex;
flex-wrap:wrap;
column-gap:var(--_space-sm);
align-items:baseline;
}

.label{
overflow-wrap:anywhere;
}

.step[data-status="in_progress"] .label{
font-weight:600;
}

.step[data-status="skipped"] .label{
color:var(--_text-secondary);
text-decoration:line-through;
}

.state,
.detail{
font-size:var(--_caption-size);
line-height:var(--_caption-line);
color:var(--_text-secondary);
overflow-wrap:anywhere;
}

.step[data-status="failed"] .state{
color:var(--_plan-danger);
}
`,nw=u`
    <li
        class="step"
        part="step"
        data-status="${t=>Gi(t)}"
        aria-current="${t=>Gi(t)==="in_progress"?"step":null}"
    >
        <span class="marker" part="marker" aria-hidden="true">
            ${(t,e)=>e.parent.markerFor(t,e.index)}
        </span>
        <span class="text">
            <span class="heading">
                <span class="label" part="step-label">${t=>t.label}</span>
                <span class="state" part="step-state">${t=>wf[Gi(t)]}</span>
            </span>
            ${v(t=>!!t.detail,u`<span class="detail" part="step-detail">${t=>t.detail}</span>`)}
        </span>
    </li>
`,sw=u`
    <p class="summary" part="summary" role="status">${t=>t.summary}</p>
    <ol class="steps" part="steps" aria-label="${t=>t.label}">
        ${B(t=>t.steps,nw,{positioning:!0})}
    </ol>
`,aw=u`<violet-spinner size="sm" decorative></violet-spinner>`,lw=u`<violet-icon icon="system/checkmark" decorative></violet-icon>`,cw=u`<violet-icon icon="system/dismiss" decorative></violet-icon>`,jo=class extends b{constructor(){super(),this.label="Plan",this.steps=[]}get summary(){let e=this.steps??[];if(e.length===0)return"";let o=`${e.filter(s=>Gi(s)==="complete").length} of ${e.length} ${e.length===1?"step":"steps"} done`,r=e.find(s=>Gi(s)==="failed");if(r)return`${o}. Failed: ${r.label}`;let n=e.find(s=>Gi(s)==="in_progress");return n?`${o}. Now: ${n.label}`:o}markerFor(e,i){switch(Gi(e)){case"in_progress":return aw;case"complete":return lw;case"failed":return cw;case"skipped":return"\u2013";default:return String(i+1)}}};c(jo.prototype,"label");f(jo.prototype,"steps");var _f={name:"violet-plan-steps",template:sw,styles:rw};No();var Cf=0,dw=g`
    ${$}

:host{
display:inline-block;
position:relative;

--_popover-padding:var(--violet-popover-padding,var(--_space-md));
--_popover-min-inline:var(--violet-popover-min-inline-size,16rem);
--_popover-max-inline:var(--violet-popover-max-inline-size,min(24rem,calc(100vw - 24px)));
--_popover-radius:var(--violet-popover-radius,var(--_radius-lg));
--_popover-background:var(--violet-popover-background,var(--_surface-floating));
--_popover-shadow:var(--violet-popover-shadow,var(--_shadow-floating));

--_popover-border:var(--violet-popover-border,transparent);
--_popover-gap:var(--violet-popover-gap,var(--_space-sm));
}

.anchor{
display:inline-block;
}

.surface{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
min-inline-size:var(--_popover-min-inline);
max-inline-size:var(--_popover-max-inline);
padding:var(--_popover-padding);
border:1px solid var(--_popover-border);
border-radius:var(--_popover-radius);
background:var(--_popover-background);
box-shadow:var(--_popover-shadow);
color:inherit;
font-family:inherit;
z-index:var(--_layer-popover);

opacity:0;
transform:translateY(calc(var(--_space-sm) * -0.5)) scale(0.98);
transition:opacity,transform,display allow-discrete,overlay allow-discrete;
transition-duration:var(--_duration-fast);
transition-timing-function:var(--_easing-standard);
}

.surface:popover-open{
opacity:1;
transform:translateY(0) scale(1);

@starting-style{
opacity:0;
transform:translateY(calc(var(--_space-sm) * -0.5)) scale(0.98);
}
}

@supports (anchor-name:--a) and (position-area:block-end center) and (position-try-fallbacks:flip-block){
.surface{
position-area:block-end center;
margin-block-start:var(--_popover-gap);
position-try-fallbacks:flip-block;
}

:host([positioning="above"]) .surface{
position-area:block-start center;
margin-block:0 var(--_popover-gap);
}

:host([positioning="before"]) .surface{
position-area:center left;
margin-block-start:0;
margin-inline-end:var(--_popover-gap);
position-try-fallbacks:flip-inline;
}

:host([positioning="after"]) .surface{
position-area:center right;
margin-block-start:0;
margin-inline-start:var(--_popover-gap);
position-try-fallbacks:flip-inline;
}
}

.surface::backdrop{
background:transparent;
}

@media (forced-colors:active){
.surface{
forced-color-adjust:none;
background:Canvas;
color:CanvasText;
border-color:ButtonText;
box-shadow:none;
}
}
`,uw=u`<span class="anchor" part="anchor"><slot name="trigger" @click="${t=>t.handleTriggerClick()}"></slot></span><div class="surface" part="surface" id="${t=>t.surfaceId}" popover="auto" @toggle="${(t,e)=>t.handleToggle(e.event)}"><slot></slot></div>`,Ui=class extends b{#e=null;#t=new Nt;#o=void 0;constructor(){super();let e=Cf;Cf+=1,this.surfaceId=`violet-popover-${e}`,this.anchorName=Lt("violet-popover",e),this.open=!1,this.positioning="below",this.anchor=""}connectedCallback(){super.connectedCallback(),this.#c(),this.#a(),this.open&&this.show()}disconnectedCallback(){super.disconnectedCallback(),this.#t.stop(this.#s),this.#l(),this.#o=void 0}openChanged(){this.$fastController.isConnected&&(this.open?this.show():this.hide())}positioningChanged(){this.open&&this.#t.update()}anchorChanged(){this.$fastController.isConnected&&(this.#l(),this.#c(),this.#a(),this.open&&this.#r())}show(){let e=this.#s;!e||e.matches(":popover-open")||(this.#i(),e.showPopover())}hide(){let e=this.#s;e?.matches(":popover-open")&&(this.#i(),e.hidePopover())}toggle(){let e=this.#s;e&&(this.#i(),e.togglePopover())}handleTriggerClick(){this.#d()}handleToggle(e){if(e.oldState===e.newState){this.open=e.newState==="open",this.#o=void 0;return}let i=e.newState==="open";this.#o===void 0&&(this.#o=i?null:"light-dismiss"),this.open=i,i?(this.#a(),this.#r()):this.#t.stop(this.#s);let o=this.#o;this.#o=void 0,this.$emit("open-change",o?{open:i,reason:o}:{open:i})}#i(){this.#o===void 0&&(this.#o=null)}#r(){this.#t.start(()=>this.#e??this.#n(".anchor"),()=>this.#s,()=>[this.positioning,"below","center",getComputedStyle(this).getPropertyValue("--_popover-gap"),this,8],!!this.#e)}#n(e){return this.shadowRoot?.querySelector(e)??null}get#s(){return this.#n(".surface")}#a(){Bt(this.#n(".anchor"),this.#e,this.#s,this.anchorName)}#c(){if(!this.anchor)return;let e=document.getElementById(this.anchor);e instanceof HTMLElement&&(this.#e=e,e.addEventListener("click",this.#u))}#l(){this.#e&&(this.#e.removeEventListener("click",this.#u),this.#e=null)}#u=()=>{this.#d()};#d(){!this.#s||!this.isConnected||(this.#o="trigger",this.toggle())}};c({mode:"boolean"})(Ui.prototype,"open");c(Ui.prototype,"positioning");c(Ui.prototype,"anchor");var kf={name:"violet-popover",template:uw,styles:dw};var Sf=0,hw=g`
    ${O}

:host{
display:grid;
gap:var(--_space-stack-xs);
color:var(--_text-secondary);
--_progress-track-size:6px;
--_progress-radius:var(--violet-radius-round,9999px);
--_progress-fill:var(--violet-color-control-selected-foreground,#1b5f80);

--_progress-track:color-mix(in srgb,var(--violet-color-text-primary,#181b1a) 10%,transparent);
}

.header{
display:flex;
align-items:baseline;
justify-content:space-between;
gap:var(--_space-inline-md);
}

.label,
.value-label{
margin:0;
font-size:var(--_control-label-size);
line-height:var(--_type-label-line);
}

.label{
color:var(--_text-secondary);
font-weight:var(--_type-label-weight);
}

.value-label{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
font-variant-numeric:tabular-nums;
}

.progress{
inline-size:100%;
block-size:var(--_progress-track-size);
overflow:hidden;
border:none;
border-radius:var(--_progress-radius);
background:var(--_progress-track);
appearance:none;
-webkit-appearance:none;
}

.progress::-webkit-progress-bar{
background:var(--_progress-track);
border-radius:var(--_progress-radius);
}

.progress::-webkit-progress-value{
border-radius:var(--_progress-radius);
background:var(--_progress-fill);
}

.progress::-moz-progress-bar{
border-radius:var(--_progress-radius);
background:var(--_progress-fill);
}

:host([value=""]) .progress{
position:relative;
background:var(--_progress-track);
}

:host([value=""]) .progress::before{
content: "";
position:absolute;
inset-block:0;
inline-size:35%;
border-radius:var(--_progress-radius);
background:var(--_progress-fill);
animation:indeterminate-slide 2.4s var(--_easing-standard) infinite;
}

@keyframes indeterminate-slide{
0%{
inset-inline-start:-35%;
}

100%{
inset-inline-start:100%;
}
}

@keyframes indeterminate-pulse{
0%{
opacity:1;
}


100%{
opacity:0.75;
}
}


@media (prefers-reduced-motion:reduce){
:host([value=""]) .progress::before{
inset-inline-start:0;
inline-size:100%;
animation:indeterminate-pulse 1.6s ease-in-out infinite alternate;
}
}

@media (forced-colors:active){
.progress{
forced-color-adjust:none;
background:Canvas;
border:1px solid ButtonText;
}

.progress::-webkit-progress-bar{
background:Canvas;
}

.progress::-webkit-progress-value,
.progress::-moz-progress-bar,
:host([value=""]) .progress::before{
background:Highlight;
}
}
`,pw=u`
    ${v(t=>!!(t.label??"").trim()||t.showValueLabel,u`
            <div class="header" part="header">
                ${v(t=>!!(t.label??"").trim(),u`
                        <p class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</p>
                    `)}
                ${v(t=>t.showValueLabel,u`
                        <p class="value-label" part="value-label">${t=>t.valueLabel}</p>
                    `)}
            </div>
        `)}
    <progress
        class="progress"
        part="progress"
        max="${t=>t.normalizedMax}"
        value="${t=>t.progressValueAttribute}"
        aria-labelledby="${t=>(t.label??"").trim()?t.labelId:null}"
        aria-label="${t=>(t.label??"").trim()?null:"Progress"}"
        aria-valuetext="${t=>t.valueText||null}"
    ></progress>
`,zi=class extends b{constructor(){super();let e=Sf;Sf+=1,this.labelId=`violet-progress-label-${e}`,this.label="",this.value="0",this.max="100",this.valueText=""}get normalizedMax(){T.trackVolatile();let e=Number.parseFloat(this.max);return Number.isFinite(e)&&e>0?String(e):"100"}get progressValueAttribute(){if(T.trackVolatile(),this.value==="")return null;let e=Number.parseFloat(this.value);return Number.isFinite(e)?String(Math.min(Math.max(e,0),Number.parseFloat(this.normalizedMax))):"0"}get accessibleLabel(){return T.trackVolatile(),this.label||"Progress"}get showValueLabel(){return T.trackVolatile(),this.value!==""}get valueLabel(){if(T.trackVolatile(),!this.showValueLabel)return"";let e=Number.parseFloat(this.progressValueAttribute??"0"),i=Number.parseFloat(this.normalizedMax);return`${i>0?Math.round(e/i*100):0}%`}};c(zi.prototype,"label");c(zi.prototype,"value");c(zi.prototype,"max");c({attribute:"value-text"})(zi.prototype,"valueText");var zf={name:"violet-progress",template:pw,styles:hw};var Ba=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},fw=g`
    ${O}

:host{
display:inline-grid;

--_selection-background:var(--violet-color-control-selected-background,#c0daeb);
--_selection-text:var(--violet-color-control-selected-foreground,#1b5f80);
--_selection-border:var(--violet-color-control-selected-border,rgba(27,95,128,0.5));
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_radius-full:999px;
--_size-font-md:var(--violet-type-body-size,14px);
--_control-size:max(var(--_size-font-md),calc(var(--_target-size) * 0.5));
--_dot-size:max(8px,calc(var(--_control-size) * 0.5));
--_type-body-line:var(--violet-type-body-line,20px);
--_type-caption-line:var(--violet-type-caption-line,16px);
}


:host(:focus-visible){
outline:none;
}

:host([inline]){
--_target-size:var(--violet-radio-inline-target-size,var(--_target-size-compact));
--_space-inline-sm:var(--violet-radio-inline-gap,4px);
}

.root{
display:inline-grid;
grid-template-columns:auto 1fr;
gap:var(--_space-inline-md);
align-items:start;
min-block-size:var(--_target-size);
cursor:pointer;
}

:host([inline]) .root{
grid-template-columns:auto;
gap:0;
align-items:center;
min-block-size:auto;
}

.control-shell{
position:relative;
display:inline-grid;
min-block-size:var(--_target-size);
align-items:center;
}

:host([inline]) .control-shell{
min-block-size:auto;
line-height:0;
}

.control{
box-sizing:border-box;
position:relative;
display:inline-grid;
place-items:center;
inline-size:var(--_control-size);
block-size:var(--_control-size);
border:1px solid var(--_border-strong);
border-radius:var(--_radius-full);
background:var(--_surface-card);
transition:
background-color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.dot{
position:absolute;
inset-inline-start:50%;
inset-block-start:50%;
inline-size:var(--_dot-size);
block-size:var(--_dot-size);
border-radius:var(--_radius-full);
background:var(--_selection-text);
opacity:0;
transform:translate(-50%,-50%) scale(0.72);
transform-origin:center;
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

:host([checked]) .control{
background:var(--_selection-background);
border-color:var(--_selection-border);
}

:host([checked]) .dot{
opacity:1;
transform:translate(-50%,-50%) scale(1);
}

:host(:not([checked]):not([disabled]):not([aria-disabled="true"])) .root:hover .control{
border-color:var(--_field-border-hover);
}

:host(:focus-visible) .control{
box-shadow:
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}


:host([invalid]) .control{
border-color:var(--_danger-border);
}

:host([disabled]) .root,
:host([aria-disabled="true"]) .root{
cursor:not-allowed;
}


:host([disabled]) :is(.control-shell,.label),
:host([aria-disabled="true"]) :is(.control-shell, .label){
opacity:0.5;
}





.content{
box-sizing:border-box;
display:grid;
gap:var(--_space-stack-2xs);
min-block-size:var(--_target-size);
padding-block:calc((var(--_target-size) - var(--_type-body-line)) / 2);
align-content:start;
}

.content[hidden]{
display:none;
}

:host([inline]) .content{
min-block-size:auto;
padding-block:0;
align-content:center;
}

.label{
color:var(--violet-color-text-primary,#181b1a);
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
overflow-wrap:break-word;
}

.supporting{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
overflow-wrap:break-word;
}

.supporting[hidden]{
display:none;
}

.error{
color:var(--_danger-text);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
overflow-wrap:break-word;
}

@media (forced-colors:active){
.control,
:host(:not([checked]):not([disabled]):not([aria-disabled="true"])) .root:hover .control{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
box-shadow:none;
}

:host([checked]) .control{
border-color:Highlight;
}

.dot{
forced-color-adjust:none;
background:Highlight;
}

:host(:focus-visible) .control{
outline:2px solid Highlight;
outline-offset:2px;
box-shadow:none;
}

:host([disabled]) .control,
:host([aria-disabled="true"]) .control{
border-color:GrayText;
}

:host([disabled]) .dot,
:host([aria-disabled="true"]) .dot{
background:GrayText;
}
}
`,mw=u`
    <div class="root" part="root" @click="${(t,e)=>t.handleClick(e.event)}">
        <span class="control-shell">
            <span class="control" part="control" aria-hidden="true">
                <span class="dot" part="mark"></span>
            </span>
        </span>
        <span class="content" ?hidden="${t=>t.inline&&!t.hasLabel&&!t.hasSupporting&&!t.displayErrorText}">
            <span class="label" part="label" ?hidden="${t=>t.inline&&!t.hasLabel}">
                <slot @slotchange="${t=>t.handleDefaultSlotChange()}"></slot>
            </span>
            <span
                class="supporting"
                part="supporting-text"
                ?hidden="${t=>!t.hasSupporting||!!t.displayErrorText}"
            >
                <slot name="supporting" @slotchange="${t=>t.handleSupportingSlotChange()}"></slot>
            </span>
            ${v(t=>!!t.displayErrorText,u`
                    <span class="error" part="error-message" role="alert">${t=>t.displayErrorText}</span>
                `)}
        </span>
    </div>
`,We=class extends b{#e;#t;#o;#i;#r;#n;get displayErrorText(){return this._displayErrorText}constructor(){super(),this.#t=new MutationObserver(()=>this.#c()),this.#o=new MutationObserver(()=>this.#f()),this._displayErrorText="",this.handleKeydown=e=>{e.defaultPrevented||e.key!==" "&&e.key!=="Enter"||this.closest("violet-radio-group")||(e.preventDefault(),this.#l())},this.#e=this.attachInternals(),this.#e.role="radio",this.#i=null,this.#r=!1,this.#n=!1,this.hasSupporting=!1,this.hasLabel=!1,this.checked=!1,this.disabled=!1,this.inline=!1,this.invalid=!1,this.errorText="",this.name="",this.value="on"}connectedCallback(){super.connectedCallback(),this.setAttribute("role","radio"),this.addEventListener("keydown",this.handleKeydown),this.#a(),this.#n=mo(this),this.#o.observe(this,{attributes:!0,attributeFilter:["aria-describedby"]}),this.#u(),this.#d(),this.#h(),this.#f(),this.#m()}disconnectedCallback(){this.removeEventListener("keydown",this.handleKeydown),this.#t.disconnect(),this.#o.disconnect(),this.#n=!1,super.disconnectedCallback()}get effectiveDisabled(){return this.disabled||this.#r||this.#n}setCheckedFromGroup(e){this.checked=e}setGroupDisabled(e){this.#r=e,this.#h(),this.#f(),this.#m()}get managedTabIndex(){return this.#i}set managedTabIndex(e){this.setManagedTabIndex(e)}setManagedTabIndex(e){this.#i=e,this.#m()}handleClick(e){e.preventDefault(),this.#l()}handleDefaultSlotChange(){this.#u(),this.#f()}handleSupportingSlotChange(){this.#d(),this.$fastController.isConnected&&V.enqueue(()=>{V.enqueue(()=>{this.#f()})})}checkedChanged(){this.#f(),this.#m()}disabledChanged(){this.#h(),this.#f(),this.#m()}invalidChanged(){this.#h(),this.#f()}errorTextChanged(){this.#h()}#s(e){this._displayErrorText!==e&&(this._displayErrorText=e,this.$fastController.isConnected&&V.enqueue(()=>{V.enqueue(()=>{this.#f()})}))}#a(){this.#t.disconnect();let e=this.parentNode;for(;e;)e instanceof HTMLFieldSetElement&&this.#t.observe(e,{attributes:!0,attributeFilter:["disabled"]}),e=e.parentNode}#c(){let e=mo(this);this.#n!==e&&(this.#n=e,this.#h(),this.#f(),this.#m())}valueChanged(){this.#f()}get controlAriaLabel(){let e=this.getAttribute("aria-label");return e||this.#p()||null}#l(){this.effectiveDisabled||(this.focus(),!this.checked&&(this.checked=!0,this.$emit("change",{checked:!0,value:this.value})))}#u(){this.hasLabel=this.#p().length>0}#d(){let e=this.shadowRoot?.querySelector('slot[name="supporting"]');this.hasSupporting=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}#h(){this.#s(this.invalid&&!this.effectiveDisabled?(this.errorText??"").trim():"")}#p(){return Array.from(this.childNodes).filter(e=>e.nodeType!==Node.ELEMENT_NODE?!0:!e.hasAttribute("slot")).map(e=>e.textContent??"").join(" ").trim()}#f(){this.#e.ariaChecked=this.checked?"true":"false",this.#e.ariaDisabled=this.effectiveDisabled?"true":"false",this.#e.ariaInvalid=this.invalid?"true":"false";let e=this.shadowRoot?.querySelector(".label:not([hidden])"),i=this.shadowRoot?.querySelector(".error"),o=this.shadowRoot?.querySelector(".supporting:not([hidden])");if(e instanceof Element?(this.#e.ariaLabelledByElements=[e],this.#e.ariaLabel=null):(this.#e.ariaLabelledByElements=null,this.#e.ariaLabel=this.controlAriaLabel??null),this.hasAttribute("aria-describedby"))this.#e.ariaDescribedByElements=null,"ariaErrorMessageElements"in this.#e&&(this.#e.ariaErrorMessageElements=i instanceof Element?[i]:null);else{let r=i??o;this.#e.ariaDescribedByElements=r instanceof Element?[r]:null,"ariaErrorMessageElements"in this.#e&&(this.#e.ariaErrorMessageElements=null)}this.$fastController.isConnected&&this.setAttribute("aria-checked",this.checked?"true":"false"),this.effectiveDisabled?this.setAttribute("aria-disabled","true"):this.removeAttribute("aria-disabled")}#m(){if(this.$fastController.isConnected){if(this.effectiveDisabled){this.tabIndex=-1;return}this.tabIndex=this.#i??0}}};Ba([f],We.prototype,"hasSupporting",void 0);Ba([f],We.prototype,"hasLabel",void 0);Ba([f],We.prototype,"_displayErrorText",void 0);c({mode:"boolean"})(We.prototype,"checked");c({mode:"boolean"})(We.prototype,"disabled");c({mode:"boolean"})(We.prototype,"inline");c({mode:"boolean"})(We.prototype,"invalid");c({attribute:"error-text"})(We.prototype,"errorText");c(We.prototype,"name");c(We.prototype,"value");var Ef={name:"violet-radio",template:mw,styles:fw};var Tf=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},vw=g`
    ${O}

:host{
display:grid;
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-stack-2xs);
}

.group{
display:flex;
flex-wrap:wrap;
gap:var(--_space-stack-sm) calc(var(--_space-inline-md) * 2);
align-items:start;
min-inline-size:0;
}

:host([orientation="vertical"]) .group{
flex-direction:column;
align-items:stretch;

gap:0;
}

.supporting{
margin:0;
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
margin-block-start:var(--_space-stack-xs);
}

.error{
margin:0;
color:var(--_danger-text);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
margin-block-start:var(--_space-stack-xs);
}
`,gw=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <div class="label" part="label">${t=>t.label}</div>
            `)}
        <div class="group" part="group">
            <slot
                @slotchange="${t=>t.handleSlotChange()}"
                @change="${(t,e)=>t.handleRadioChange(e.event)}"
            ></slot>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" part="supporting-text">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,De=class extends b{static{this.formAssociated=!0}#e;#t;#o;constructor(){super(),this.handleRadioChange=e=>{e.target?.localName==="violet-radio"&&e.stopPropagation();let i=this.#c(e);return i&&(this.#o||this.#a(i,{emitChange:!0,focus:!1})),!0},this.handleKeydown=e=>{let i=this.#c(e);if(!i||this.effectiveDisabled)return;let o=this.#n();if(!o.length)return;let r=o.indexOf(i);switch(ye(e.key,this)){case"ArrowDown":case"ArrowRight":{e.preventDefault();let n=r>=0?(r+1)%o.length:0;this.#a(o[n],{emitChange:!0,focus:!0});break}case"ArrowUp":case"ArrowLeft":{e.preventDefault();let n=r>=0?(r-1+o.length)%o.length:o.length-1;this.#a(o[n],{emitChange:!0,focus:!0});break}case"Home":{e.preventDefault(),this.#a(o[0],{emitChange:!0,focus:!0});break}case"End":{e.preventDefault(),this.#a(o[o.length-1],{emitChange:!0,focus:!0});break}case" ":case"Enter":{e.preventDefault(),this.#a(i,{emitChange:!0,focus:!0});break}default:break}},this.#e=this.attachInternals(),this.#e.role="radiogroup",this.#t="",this.#o=!1,this.radios=[],this.validationMessageText="",this.label="",this.supportingText="",this.errorText="",this.value="",this.name="",this.disabled=!1,this.invalid=!1,this.required=!1,this.orientation="vertical"}connectedCallback(){super.connectedCallback(),this.addEventListener("keydown",this.handleKeydown),this.handleSlotChange(),this.#t=this.value,this.#l(),this.#d()}disconnectedCallback(){this.removeEventListener("keydown",this.handleKeydown),super.disconnectedCallback()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#t,this.#s()}handleSlotChange(){this.radios=this.#i(),this.#s({adoptChecked:!0})}radiosChanged(){this.#s({adoptChecked:!0})}labelChanged(){this.#u()}supportingTextChanged(){this.#u()}errorTextChanged(){this.#d()}valueChanged(){this.#o||this.#s()}nameChanged(){this.#s()}disabledChanged(){this.#s()}invalidChanged(){this.#l(),this.#d()}requiredChanged(){this.#l(),this.#d()}orientationChanged(){this.#l()}#i(){return Array.from(this.querySelectorAll("violet-radio")).filter(e=>e.closest("violet-radio-group")===this)}#r(e){if(this.value){let i=this.radios.find(o=>o.value===this.value);if(i)return i}return e?this.radios.find(i=>i.checked)??null:null}#n(){return this.radios.filter(e=>!e.effectiveDisabled)}#s(e={}){if(!this.$fastController.isConnected)return;let i=this.#r(e.adoptChecked===!0),o=i?.value??"",r=this.#n(),n=(!e.focusTarget||e.focusTarget.effectiveDisabled?null:e.focusTarget)??(i&&!i.effectiveDisabled?i:null)??r[0]??null;this.#o=!0,this.radios.forEach(s=>{customElements.upgrade(s),typeof s.setGroupDisabled=="function"&&(s.setGroupDisabled(this.effectiveDisabled),this.name&&(s.name=this.name),s.setCheckedFromGroup(!!i&&s===i),s.setManagedTabIndex(n&&s===n?0:-1))}),this.value=o,this.#o=!1,this.#l(),this.#d()}#a(e,i={}){if(!this.radios.includes(e)||e.effectiveDisabled)return;let o=this.value;this.value=e.value,this.#s({focusTarget:e}),i.focus&&e.focus(),i.emitChange&&this.value!==o&&this.$emit("change",{value:this.value})}#c(e){let i=e.composedPath();for(let o of i)if(o instanceof HTMLElement&&o.tagName.toLowerCase()==="violet-radio")return o;return null}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:this.required&&!this.value?"Please select an option.":""})}#l(){this.#e.ariaDisabled=this.effectiveDisabled?"true":"false",this.#e.ariaOrientation=this.orientation,this.#e.ariaRequired=this.required?"true":"false";let e=this.shadowRoot?.querySelector(".label"),i=this.shadowRoot?.querySelector(".supporting"),o=this.shadowRoot?.querySelector(".error");e instanceof Element&&!this.getAttribute("aria-label")?(this.#e.ariaLabelledByElements=[e],this.#e.ariaLabel=null):(this.#e.ariaLabelledByElements=null,this.#e.ariaLabel=this.getAttribute("aria-label")||this.label||null);let r=o instanceof Element?o:i instanceof Element?i:null;this.#e.ariaDescribedByElements=r?[r]:null,this.#e.ariaErrorMessageElements=o instanceof Element?[o]:null}#u(){V.enqueue(()=>V.enqueue(()=>this.#l()))}#d(){if(this.#e.setFormValue(this.effectiveDisabled||!this.value?null:this.value),this.effectiveDisabled){this.validationMessageText="",this.#e.setValidity({}),this.#e.ariaInvalid="false",this.#u();return}if(this.invalid){this.validationMessageText=this.displayErrorText,this.#e.setValidity({customError:!0},this.displayErrorText||"Please select a valid option."),this.#e.ariaInvalid="true",this.#u();return}if(this.validationMessageText="",this.required&&!this.value){this.#e.setValidity({valueMissing:!0},(this.errorText??"").trim()||"Please select an option."),this.#e.ariaInvalid="false",this.#u();return}this.validationMessageText="",this.#e.setValidity({}),this.#e.ariaInvalid="false",this.#u()}};Tf([f],De.prototype,"radios",void 0);Tf([f],De.prototype,"validationMessageText",void 0);c(De.prototype,"label");c({attribute:"supporting-text"})(De.prototype,"supportingText");c({attribute:"error-text"})(De.prototype,"errorText");c(De.prototype,"value");c(De.prototype,"name");c({mode:"boolean"})(De.prototype,"disabled");Y(De.prototype);c({mode:"boolean"})(De.prototype,"invalid");c({mode:"boolean"})(De.prototype,"required");c(De.prototype,"orientation");var If={name:"violet-radio-group",template:gw,styles:vw,shadowOptions:{delegatesFocus:!0}};var bw=g`
    ${Ne}
    ${$}

:host{
display:block;
flex:1 1 0;

--_segment-selected-background:var(
--violet-segment-selected-background,
var(--violet-color-surface-highlight,var(--_surface-card))
);
--_segment-selected-border:var(--violet-segment-selected-border,transparent);
--_segment-selected-shadow:var(--violet-segment-selected-shadow,var(--_shadow-control));
}

.button{
box-sizing:border-box;
display:flex;
align-items:center;
justify-content:center;
inline-size:100%;

min-block-size:calc(var(--_target-size) - 4px);
padding:0 var(--_space-md);
border:1px solid transparent;
border-radius:calc(var(--_radius-md) - 2px);
background:transparent;
color:var(--_text-secondary);
cursor:pointer;
font:inherit;
font-size:var(--_control-body-size);
font-weight:var(--_type-label-weight);

line-height:min(var(--_type-body-line),calc(var(--_target-size) - 6px));
text-align:center;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard);
}

.button:hover{
color:var(--violet-color-text-primary,#181b1a);
}

.button:focus-visible{
outline:none;
box-shadow:0 0 0 2px var(--_focus-ring);
}

:host([checked]) .button{
background:var(--_segment-selected-background);
border-color:var(--_segment-selected-border);
box-shadow:var(--_segment-selected-shadow);
color:var(--violet-color-text-primary,#181b1a);
}

:host([disabled]) .button,
:host([aria-disabled="true"]) .button{
cursor:not-allowed;
opacity:0.5;
}

@media (forced-colors:active){
.button,
.button:hover{
forced-color-adjust:none;
color:ButtonText;
}

:host([checked]) .button{
background:Highlight;
border-color:Highlight;
color:HighlightText;
box-shadow:none;
}
}
`,yw=u`
    <button
        class="button"
        part="button"
        type="button"
        role="radio"
        tabindex="${t=>String(t.buttonTabIndex)}"
        ?disabled="${t=>t.effectiveDisabled}"
        aria-checked="${t=>String(t.checked)}"
        @click="${t=>t.handleClick()}"
    >
        <slot></slot>
    </button>
`,Yi=class extends b{#e;#t;constructor(){super(),this.#e=!1,this.#t=null,this.checked=!1,this.disabled=!1,this.value=""}disabledChanged(){this.$emit("disabled-change")}get effectiveDisabled(){return T.track(this,"effectiveDisabled"),this.disabled||this.#e}get buttonTabIndex(){return T.track(this,"buttonTabIndex"),this.#t??0}setManagedTabIndex(e){this.#t=e,T.notify(this,"buttonTabIndex")}setCheckedFromGroup(e){this.checked=e}setGroupDisabled(e){this.#e=e,T.notify(this,"effectiveDisabled"),this.ariaDisabled=e?"true":null}focusButton(e){this.buttonElement?.focus(e)}handleClick(){this.effectiveDisabled||this.checked||this.$emit("select-request",{value:this.value})}get buttonElement(){return this.shadowRoot?.querySelector(".button")??null}};c({mode:"boolean"})(Yi.prototype,"checked");c({mode:"boolean"})(Yi.prototype,"disabled");c(Yi.prototype,"value");var $f={name:"violet-segment",template:yw,styles:bw,shadowOptions:{delegatesFocus:!0}};var Af=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},xw=g`
    ${O}

:host{
display:grid;

--_well:color-mix(in srgb,var(--violet-color-text-primary,#181b1a) 7%,transparent);
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.group{
display:inline-flex;
align-items:stretch;
gap:2px;
padding:2px;
border-radius:var(--_radius-md);
background:var(--_well);
min-inline-size:0;
}

:host([disabled]) .group,
:host(:disabled) .group{
opacity:0.5;
}

:host([invalid]) .group{
box-shadow:inset 0 0 0 1px var(--_danger-border);
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-stack-2xs);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-stack-2xs);
}

@media (forced-colors:active){
.group{
forced-color-adjust:none;
border:1px solid ButtonText;
background:Canvas;
color:ButtonText;
box-shadow:none;
}
}
`,ww=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <div class="label" part="label">${t=>t.label}</div>
            `)}
        <div class="group" part="group">
            <slot
                @slotchange="${t=>t.handleSlotChange()}"
                @select-request="${(t,e)=>t.handleSelectRequest(e.event)}"
                @disabled-change="${(t,e)=>t.handleSegmentDisabledChange(e.event)}"
            ></slot>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" part="supporting-text">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,Oe=class extends b{static{this.formAssociated=!0}#e;#t;#o;constructor(){super(),this.#e=this.attachInternals(),this.#e.role="radiogroup",this.#t="",this.#o=!1,this.segments=[],this.validationMessageText="",this.label="",this.supportingText="",this.errorText="",this.value="",this.name="",this.disabled=!1,this.invalid=!1,this.required=!1}connectedCallback(){super.connectedCallback(),this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name),this.addEventListener("keydown",this.handleKeydown),this.handleSlotChange(),this.#t=this.value,this.#n(),this.#a(),V.enqueue(()=>this.#a())}disconnectedCallback(){this.removeEventListener("keydown",this.handleKeydown),super.disconnectedCallback()}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#t,this.#r()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}focus(e){this.#i()?.focusButton(e)}#i(){return this.segments.find(e=>this.contains(e)&&e.buttonTabIndex===0&&!e.effectiveDisabled)}handleSlotChange(){this.segments=this.#c(),this.#r()}valueChanged(){this.#o||this.#r()}labelChanged(){this.#s()}supportingTextChanged(){this.#s()}errorTextChanged(){this.#a()}nameChanged(){this.$fastController.isConnected&&this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name),this.#a()}disabledChanged(){this.#r()}invalidChanged(){this.#n(),this.#a()}requiredChanged(){this.#a()}handleSelectRequest(e){let i=e.target;if(i?.localName==="violet-segment"&&e.stopPropagation(),!i||!this.segments.includes(i))return!0;let o=this.value;return this.value=e.detail?.value??i.value,this.#r(),this.value!==o&&this.$emit("change",{value:this.value}),!0}handleSegmentDisabledChange(e){let i=e.target;return i?.localName==="violet-segment"&&e.stopPropagation(),i&&this.segments.includes(i)&&this.#r(),!0}handleKeydown(e){let i=e.composedPath().find(a=>a instanceof HTMLElement&&a.tagName.toLowerCase()==="violet-segment");if(!i)return;let o=this.segments.filter(a=>!a.effectiveDisabled),r=o.indexOf(i);if(r<0)return;let n;switch(ye(e.key,this)){case"ArrowRight":case"ArrowDown":n=o[(r+1)%o.length];break;case"ArrowLeft":case"ArrowUp":n=o[(r-1+o.length)%o.length];break;case"Home":n=o[0];break;case"End":n=o.at(-1);break;default:return}if(e.preventDefault(),!n)return;let s=this.value;this.value=n.value,this.#r(),n.focusButton(),this.value!==s&&this.$emit("change",{value:this.value})}#r(){this.#o=!0;let e=this.#c();this.segments=e;let i=n=>!!this.value&&n.value===this.value,o=this.effectiveDisabled?[]:e.filter(n=>!n.disabled),r=o.find(i)??o[0];for(let n of e)n.toggleAttribute("checked",i(n)),n.setGroupDisabled?.(this.effectiveDisabled),n.setManagedTabIndex?.(n===r?0:-1);this.#o=!1,this.#n(),this.#a()}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:this.required&&!this.value?"Please choose an option.":""})}#n(){let e=this.displayErrorText?"error-message":this.supportingText?"supporting-text":null,i=e?this.shadowRoot?.querySelector(`[part="${e}"]`):null;this.#e.ariaLabel=this.label||null,this.#e.ariaDisabled=this.effectiveDisabled?"true":null,this.#e.ariaRequired=this.required?"true":null,this.#e.ariaInvalid=!this.effectiveDisabled&&this.invalid?"true":null,this.#e.ariaDescribedByElements=i instanceof Element?[i]:null}#s(){V.enqueue(()=>V.enqueue(()=>this.#n()))}#a(){if(this.effectiveDisabled){this.validationMessageText="",this.#e.setValidity({}),this.#e.setFormValue(null),this.#s();return}if(this.validationMessageText=this.displayErrorText,this.invalid||this.required&&!this.value){let i=this.displayErrorText||(this.errorText??"").trim()||"Please choose an option.";this.#e.setValidity({customError:this.invalid,valueMissing:this.required&&!this.value},i,this.#i()?.shadowRoot?.querySelector("button")??void 0)}else this.#e.setValidity({});this.#e.setFormValue(this.value||null,this.value||null),this.#s()}#c(){return Array.from(this.querySelectorAll("violet-segment")).filter(e=>e.closest("violet-segmented-control")===this)}};Af([f],Oe.prototype,"segments",void 0);Af([f],Oe.prototype,"validationMessageText",void 0);c(Oe.prototype,"label");c({attribute:"supporting-text"})(Oe.prototype,"supportingText");c({attribute:"error-text"})(Oe.prototype,"errorText");c(Oe.prototype,"value");c(Oe.prototype,"name");c({mode:"boolean"})(Oe.prototype,"disabled");Y(Oe.prototype);c({mode:"boolean"})(Oe.prototype,"invalid");c({mode:"boolean"})(Oe.prototype,"required");var Rf={name:"violet-segmented-control",template:ww,styles:xw};var Na=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Xi=0;function Df(t){return t.isComposing||t.keyCode===229}var _w=g`
    ${O}

:host{
position:relative;
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
}

.field{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
gap:0;
}

.control-shell{
position:relative;
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
}

.control-shell.open{
z-index:var(--_layer-raised);
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.trigger{
box-sizing:border-box;
display:flex;
align-items:center;
gap:var(--_space-inline-sm);
inline-size:100%;
min-inline-size:0;
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
cursor:pointer;
font-family:inherit;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
text-align:start;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.trigger:hover{
box-shadow:var(--_field-shadow-hover);
}

.trigger:focus-visible,
.control-shell.open .trigger{
outline:none;
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .trigger,
:host(:disabled) .trigger{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .trigger{
border-color:var(--_danger-border);
}

.value{
flex:1 1 auto;
min-inline-size:0;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.value[data-placeholder="true"]{
color:var(--_field-placeholder);
}

.caret{
inline-size:0.4375rem;
block-size:0.4375rem;
flex:0 0 auto;
margin-inline-end:2px;

border-right:1.5px solid currentColor;
border-bottom:1.5px solid currentColor;
color:var(--_text-muted);
transform:translateY(-1px) rotate(45deg);
}






.panel{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
z-index:var(--_layer-popover);
inline-size:var(--_panel-inline-size,auto);
max-inline-size:calc(100vw - 8px);
max-block-size:min(18rem,60vh);
padding:var(--_space-inline-sm);

border:thin solid transparent;
border-radius:var(--_radius-lg);
overflow:hidden;
background:var(--_surface-floating);
box-shadow:var(--_shadow-floating);
color:inherit;
}

.panel[hidden]{
display:none;
}

.listbox{

--_option-active-ring:var(--_focus-ring);
display:grid;
gap:2px;
max-block-size:inherit;
overflow:auto;
outline:none;
}

.listbox:focus-visible{
outline:none;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

.control-shell.open ~ .supporting,
.control-shell.open ~ .error{
visibility:hidden;
}

@media (forced-colors:active){
.trigger,
.trigger:hover,
.panel{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
box-shadow:none;
}

.trigger:focus-visible,
.control-shell.open .trigger{
box-shadow:0 0 0 2px Highlight;
border-color:Highlight;
}
}
`,Cw=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <div class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</div>
            `)}
        <div
            class="control-shell"
            part="control-shell"
            @focusout="${(t,e)=>t.handleControlFocusOut(e.event)}"
        >
            <button
                id="${t=>t.triggerId}"
                class="trigger"
                part="trigger"
                type="button"
                ?disabled="${t=>t.effectiveDisabled}"
                aria-haspopup="listbox"
                aria-expanded="false"
                aria-controls="${t=>t.listboxId}"
                aria-labelledby="${t=>t.label?`${t.labelId} ${t.valueId}`:t.valueId}"
                aria-describedby="${t=>t.describedBy||null}"
                aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                @click="${t=>t.handleTriggerClick()}"
                @keydown="${(t,e)=>t.handleTriggerKeydown(e.event)}"
            >
                <span id="${t=>t.valueId}" class="value" data-placeholder="${t=>String(!t.selectedLabel&&!t.value)}">
                    ${t=>t.selectedLabel||t.value||t.placeholder||"Select an option"}
                </span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </button>

            <div class="panel" part="panel" popover="manual" hidden>
                <div
                    id="${t=>t.listboxId}"
                    class="listbox"
                    part="listbox"
                    role="listbox"
                    tabindex="-1"
                    aria-labelledby="${t=>t.label?`${t.labelId} ${t.valueId}`:t.valueId}"
                    @keydown="${(t,e)=>t.handleListboxKeydown(e.event)}"
                >
                    <slot @slotchange="${t=>t.handleSlotChange()}" @request-select="${(t,e)=>t.handleRequestSelect(e.event)}"></slot>
                </div>
            </div>
        </div>

        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,Ie=class extends b{static{this.formAssociated=!0}#e;#t=null;#o=null;#i=null;#r=null;#n=!1;#s=!1;#a="";#c=0;#l=()=>{this.open&&this.#b()};#u=e=>{this.open&&(e.composedPath().includes(this)||this.hide())};#d=e=>{this.handleControlFocusOut(e)};#h=new MutationObserver(e=>{e.some(i=>i.target!==this)&&this.handleSlotChange()});constructor(){super(),this.#e=this.attachInternals(),this.open=!1,this.validationMessageText="",this.label="",this.placeholder="",this.supportingText="",this.errorText="",this.activeValue="",this.name="",this.required=!1,this.disabled=!1,this.invalid=!1,Xi+=1,this.triggerId=`violet-select-trigger-${Xi}`,this.labelId=`violet-select-label-${Xi}`,this.valueId=`violet-select-value-${Xi}`,this.listboxId=`violet-select-listbox-${Xi}`,this.supportingId=`violet-select-supporting-${Xi}`,this.errorId=`violet-select-error-${Xi}`}get value(){return T.track(this,"value"),this.#t??""}set value(e){let i=e==null?null:String(e);this.#$(i,!0)}attributeChangedCallback(e,i,o){if(e==="value"){this.#n||this.#$(o,!1);return}super.attributeChangedCallback(e,i,o)}connectedCallback(){super.connectedCallback(),this.#t===null&&this.hasAttribute("value")?this.#t=this.getAttribute("value"):this.#t!==null&&this.#T(this.#t),this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name),this.addEventListener("focusout",this.#d),this.ownerDocument.addEventListener("pointerdown",this.#u,!0),window.addEventListener("resize",this.#l),window.addEventListener("scroll",this.#l,!0),this.#h.observe(this,{childList:!0,subtree:!0,characterData:!0,attributes:!0,attributeFilter:["value","label","disabled"]}),this.handleSlotChange(),this.#o=this.#t,this.#z(),this.openChanged()}disconnectedCallback(){this.#h.disconnect(),this.removeEventListener("focusout",this.#d),this.ownerDocument.removeEventListener("pointerdown",this.#u,!0),window.removeEventListener("resize",this.#l),window.removeEventListener("scroll",this.#l,!0),super.disconnectedCallback()}get options(){return vo(this)}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}get selectedLabel(){return T.track(this,"selectedLabel"),this.#i?.labelText??""}get activeOptionId(){return this.#r?.optionId??""}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get displayErrorText(){return T.track(this,"displayErrorText"),Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:this.required&&this.#i===null&&!this.value?"Please select an option.":""})}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.#i=null,this.options.forEach(e=>{e.selected=!1}),this.#$(this.#o,!0),this.handleSlotChange()}handleSlotChange(){let e=this.options,i=ve(e),o=null;this.#i&&i.includes(this.#i)&&(this.#i.value===this.#t||!this.#i.hasAttribute("value"))?(o=this.#i,this.#t!==o.value&&(this.#t=o.value,this.#T(this.#t),T.notify(this,"value"))):(o=bt(e,this.#t),this.#i=o,this.#t===null&&o&&(this.#t=o.value,this.#T(this.#t),T.notify(this,"value")));let r=xo(i,this.#r,this.activeValue,o??i[0]??null);this.#g(r),this.#z(),T.notify(this,"selectedLabel")}handleTriggerClick(){this.effectiveDisabled||(this.open?this.hide():this.show())}handleTriggerKeydown(e){if(Df(e)||this.effectiveDisabled)return!0;switch(e.key){case"ArrowDown":return e.preventDefault(),this.show(),this.#m(1),!1;case"ArrowUp":return e.preventDefault(),this.show(),this.#m(-1),!1;case"Enter":case" ":return e.preventDefault(),this.show(),!1;default:return e.key.length===1&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&this.#x(e.key),!0}}handleListboxKeydown(e){if(Df(e)||!this.open)return!0;switch(e.key){case"ArrowDown":return e.preventDefault(),this.#m(1),!1;case"ArrowUp":return e.preventDefault(),this.#m(-1),!1;case"Home":return e.preventDefault(),this.#v(ve(this.options)[0]??null),!1;case"End":{e.preventDefault();let i=ve(this.options);return this.#v(i.at(-1)??null),!1}case"Enter":case" ":{let i=this.#r&&!qe(this.#r)?this.#r:null;return i?(e.preventDefault(),this.#p(i),!1):!0}case"Escape":return e.preventDefault(),this.hide(),this.#f(),!1;case"Tab":return!0;default:return e.key.length===1&&!e.altKey&&!e.ctrlKey&&!e.metaKey&&this.#x(e.key),!0}}handleControlFocusOut(e){let i=e.relatedTarget;return i&&(i===this||this.shadowRoot?.contains(i)||this.contains(i))||this.hide(),!0}handleRequestSelect(e){e.stopPropagation();let i=wo(e,this.options);if(i)return this.#p(i),!0;let o=e.detail?.value??"";return this.selectValue(o),!0}activeValueChanged(){this.#s||!this.$fastController.isConnected||(this.#r=ve(this.options).find(e=>e.value===this.activeValue)??null,this.#F())}nameChanged(){this.$fastController.isConnected&&this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name)}openChanged(){let e=this.#y,i=this.#S,o=this.#E,r=this.#k;e?.classList.toggle("open",this.open),i?.toggleAttribute("hidden",!this.open),i?.isConnected&&i.matches(":popover-open")!==this.open&&(this.open?i.showPopover():i.hidePopover()),this.open&&this.#b(),o?.setAttribute("aria-expanded",String(this.open)),o&&(o.tabIndex=this.open?-1:0),r&&(r.tabIndex=this.open?0:-1,this.open&&requestAnimationFrame(()=>{this.open&&(this.#b(),this.#k?.focus(),this.#w())}))}requiredChanged(){this.#z()}disabledChanged(){this.#z()}invalidChanged(){this.#z()}errorTextChanged(){this.#z()}show(){if(this.effectiveDisabled||this.open)return;this.open=!0;let e=ve(this.options),i=this.#i&&e.includes(this.#i)?this.#i:null;this.#g(i??e[0]??null)}hide(){this.open=!1}selectValue(e){let i=ve(this.options).find(o=>o.value===e)??null;i&&this.#p(i)}#p(e){let i=this.#i!==e||this.#t!==e.value;this.#i=e,this.#t=e.value,this.#T(this.#t),this.hide(),this.#g(e),this.#z(),T.notify(this,"value"),T.notify(this,"selectedLabel"),i&&(this.$emit("input",{value:this.value}),this.$emit("change",{value:this.value})),this.#f()}#f(){this.#E?.focus()}#m(e){let i=this.options,o=this.#r?i.indexOf(this.#r):-1,r=go(i,o<0?e===1?-1:0:o,e);this.#v(r>=0?i[r]??null:null)}#v(e){this.#g(e),this.#w()}#g(e){this.#r=e,this.#F(),this.#s=!0;try{this.activeValue=e?.value??""}finally{this.#s=!1}}#x(e){window.clearTimeout(this.#c),this.#a=`${this.#a}${e.toLowerCase()}`;let i=yn(this.options,this.#a,this.#r);i&&(this.open?this.#v(i):this.#p(i)),this.#c=window.setTimeout(()=>{this.#a=""},500)}#w(){this.#r?.shadowRoot?.querySelector('[part="control"]')?.scrollIntoView({block:"nearest"})}#b(){let e=this.#S,i=this.#E;if(!e||!i)return;let o=i.getBoundingClientRect(),r=4,n=-1,s=o.left,a=o.bottom+n,l=Math.min(o.width,window.innerWidth-r*2);e.style.width=`${l}px`,e.style.left=`${Math.max(r,s)}px`,e.style.top=`${Math.max(r,a)}px`,requestAnimationFrame(()=>{if(!this.open)return;let d=e.getBoundingClientRect();d.right>window.innerWidth-r&&(s=Math.max(r,window.innerWidth-d.width-r)),d.bottom>window.innerHeight-r&&(a=Math.max(r,o.top-d.height+1)),e.style.left=`${s}px`,e.style.top=`${a}px`})}get#y(){return this.shadowRoot?.querySelector(".control-shell")??null}get#S(){return this.shadowRoot?.querySelector(".panel")??null}get#k(){return this.shadowRoot?.querySelector('[role="listbox"]')??null}get#E(){return this.shadowRoot?.querySelector(".trigger")??null}#$(e,i){let o=this.#t??"";this.#t=e,i&&this.#T(e),this.$fastController.isConnected&&(this.#i=e===null?null:bt(this.options,e),this.#F(),this.#z()),o!==(e??"")&&T.notify(this,"value"),T.notify(this,"selectedLabel")}#T(e){this.#n=!0;try{yo(this,"value",e)}finally{this.#n=!1}}#F(){_o(this.options,this.#i?[this.#i]:[],this.#r);let e=this.#k;e&&(e.ariaActiveDescendantElement=this.#r)}#z(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector(".trigger"),i=this.displayErrorText,o=i||(this.errorText??"").trim()||"Please select an option.",r=!this.effectiveDisabled&&this.invalid,n=this.effectiveDisabled?null:this.#i?this.#i.value:this.value||null;if(this.validationMessageText!==i&&(this.validationMessageText=i,T.notify(this,"displayErrorText")),this.#e.ariaInvalid=r?"true":"false",this.#e.setFormValue(n,n),this.effectiveDisabled){this.#e.setValidity({});return}if(this.invalid){this.#e.setValidity({customError:!0},o,e??void 0);return}if(this.required&&this.#i===null&&!this.value){this.#e.setValidity({valueMissing:!0},o,e??void 0);return}this.#e.setValidity({})}};Na([f],Ie.prototype,"open",void 0);Na([f],Ie.prototype,"validationMessageText",void 0);Na([f],Ie.prototype,"activeValue",void 0);c(Ie.prototype,"label");c(Ie.prototype,"placeholder");c({attribute:"supporting-text"})(Ie.prototype,"supportingText");c({attribute:"error-text"})(Ie.prototype,"errorText");c(Ie.prototype,"name");c({mode:"boolean"})(Ie.prototype,"required");c({mode:"boolean"})(Ie.prototype,"disabled");Y(Ie.prototype);c({mode:"boolean"})(Ie.prototype,"invalid");c({mode:"boolean"})(Ie.prototype,"open");var Ff={name:"violet-select",template:Cw,styles:_w,shadowOptions:{delegatesFocus:!0}},Mf=[bo("value")];var kw=g`
    ${$}

:host{
display:block;
--_skeleton-surface:color-mix(in srgb,var(--_text-primary) 8%,transparent);
--_skeleton-highlight:color-mix(in srgb,var(--violet-color-surface-highlight,#ffffff) 68%,var(--_surface-card));
--_skeleton-radius:var(--_radius-sm);
--_skeleton-block-size:0.875rem;
--_skeleton-circle-size:2rem;
}

:host([size="sm"]){
--_skeleton-block-size:0.75rem;
--_skeleton-circle-size:1.5rem;
}

:host([size="md"]){
--_skeleton-block-size:0.875rem;
--_skeleton-circle-size:2rem;
}

:host([size="lg"]){
--_skeleton-block-size:1rem;
--_skeleton-circle-size:2.75rem;
}

.root{
display:grid;
gap:var(--_space-stack-2xs);
}

.bar{
position:relative;
overflow:hidden;
inline-size:100%;
block-size:var(--_skeleton-block-size);
border-radius:var(--_skeleton-radius);
background:var(--_skeleton-surface);
}

.bar.circle{
inline-size:var(--_skeleton-circle-size);
block-size:var(--_skeleton-circle-size);
border-radius:var(--_radius-round);
}

.bar::after{
content: "";
position:absolute;
inset:0;
transform:translateX(-100%);
background:linear-gradient(
90deg,
transparent 0%,
color-mix(in srgb,var(--_skeleton-highlight) 30%,transparent) 40%,
color-mix(in srgb,var(--_skeleton-highlight) 75%,transparent) 50%,
color-mix(in srgb,var(--_skeleton-highlight) 30%,transparent) 60%,
transparent 100%
);
animation:shimmer 1.6s linear infinite;
}

:host(:not([animated])) .bar::after{
display:none;
}

@keyframes shimmer{
to{
transform:translateX(100%);
}
}


@media (prefers-reduced-motion:reduce){
.bar::after{
display:none;
animation:none;
}
}

@media (forced-colors:active){
.bar{
forced-color-adjust:none;
background:GrayText;
}

.bar::after{
display:none;
}
}
`,Sw=t=>{let e=Math.max(1,Number(t.lines)||1);return Array.from({length:e},(i,o)=>e===1?"100%":o===e-1?"68%":o%3===1?"84%":"100%")},zw=u`
    <div class="root" part="root" aria-hidden="true">
        ${B(t=>Sw(t),u`
                <div
                    class="${(t,e)=>`bar${e.parent.shape==="circle"?" circle":""}`}"
                    part="bar"
                    style="inline-size:${t=>t};"
                ></div>
            `)}
    </div>
`,Ei=class extends b{constructor(){super(),this.shape="rect",this.size="md",this.lines="1",this.animated=!1}connectedCallback(){super.connectedCallback(),this.setAttribute("aria-hidden","true")}};c(Ei.prototype,"shape");c(Ei.prototype,"size");c(Ei.prototype,"lines");c({mode:"boolean"})(Ei.prototype,"animated");var Vf={name:"violet-skeleton",template:zw,styles:kw};var Ti=0,Ew=g`
    ${O}

:host{
display:grid;


--_selection-fill:var(--violet-color-control-selected-foreground,#1b5f80);
--_rail-background:color-mix(in srgb,var(--violet-color-text-primary,#181b1a) 10%,transparent);
--_danger-border:var(--violet-color-state-danger-border,transparent);
--_radius-full:var(--violet-radius-round,9999px);
--_thumb-size:calc(var(--_target-size) * 0.5);
--_track-size:calc(var(--_target-size) * 0.125);
--_control-block-size:var(--_target-size);
--_vertical-track-size:calc(var(--_target-size) * 4);
--_tick-size:6px;
--_tick-color:var(--violet-color-border-strong,#6b7d6e);
--_start-percent:25%;
--_end-percent:75%;
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-shell{
position:relative;
display:grid;
align-items:center;
inline-size:100%;
min-inline-size:0;
block-size:var(--_control-block-size);
border-radius:var(--_radius-md);
}

:host([orientation="vertical"]) .control-shell{
justify-items:center;
inline-size:var(--_target-size);
block-size:var(--_vertical-track-size);
}

.input{
position:absolute;
inset:0;
margin:0;
inline-size:100%;
block-size:100%;
appearance:none;
-webkit-appearance:none;
background:transparent;
border:0;
opacity:0;
cursor:pointer;
touch-action:none;
pointer-events:none;
}

.input-start{
pointer-events:auto;
clip-path:inset(0 calc(100% - var(--_mid-percent)) 0 0);
}

.input-end{
pointer-events:auto;
clip-path:inset(0 0 0 var(--_mid-percent));
}





:host(:dir(rtl):not([orientation="vertical"])) .input-start{
clip-path:inset(0 0 0 calc(100% - var(--_mid-percent)));
}

:host(:dir(rtl):not([orientation="vertical"])) .input-end{
clip-path:inset(0 var(--_mid-percent) 0 0);
}

:host([orientation="vertical"]) .input{
writing-mode:vertical-lr;
direction:rtl;
}

:host([orientation="vertical"]) .input-start{
clip-path:inset(calc(100% - var(--_mid-percent)) 0 0 0);
}

:host([orientation="vertical"]) .input-end{
clip-path:inset(0 0 var(--_mid-percent) 0);
}

.visual{
position:relative;
display:grid;
align-items:center;
inline-size:100%;
block-size:100%;
pointer-events:none;
}

:host([orientation="vertical"]) .visual{
justify-items:center;
}

.rail{
position:relative;
inline-size:100%;
block-size:var(--_track-size);
border-radius:var(--_radius-full);
background:var(--_rail-background);
overflow:hidden;
}

:host([orientation="vertical"]) .rail{
inline-size:var(--_track-size);
block-size:100%;
}

.fill{
position:absolute;
inset-inline-start:var(--_start-percent);
inset-block-start:0;
inline-size:calc(var(--_end-percent) - var(--_start-percent));
block-size:100%;
border-radius:inherit;
background:var(--_selection-fill);
}

:host([orientation="vertical"]) .fill{
inset-inline-start:0;
inset-block-start:auto;
inset-block-end:var(--_start-percent);
inline-size:100%;
block-size:calc(var(--_end-percent) - var(--_start-percent));
}

.ticks{
display:none;
position:absolute;
inset-inline:0;
block-size:var(--_tick-size);
inset-block-start:calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
pointer-events:none;
}

:host([show-ticks]) .ticks{
display:block;
}

:host([orientation="vertical"]) .ticks{
inset-block:0;
inset-inline:auto;
inset-inline-start:calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
inline-size:var(--_tick-size);
block-size:auto;
}

.thumb{
position:absolute;
inset-block-start:50%;
inline-size:var(--_thumb-size);
block-size:var(--_thumb-size);
box-sizing:border-box;

border:1px solid transparent;
border-radius:var(--_radius-full);
background:var(--_selection-fill);
box-shadow:var(--_shadow-control);

margin-inline-start:calc(var(--_thumb-size) / -2);
transform:translateY(-50%);
transition:
transform var(--_duration-base) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.thumb-start{
inset-inline-start:var(--_start-percent);
}

.thumb-end{
inset-inline-start:var(--_end-percent);
}

:host([orientation="vertical"]) .thumb{
inset-inline-start:50%;
inset-block-start:auto;
transform:translateY(50%);
}

:host([orientation="vertical"]) .thumb-start{
inset-block-end:var(--_start-percent);
}

:host([orientation="vertical"]) .thumb-end{
inset-block-end:var(--_end-percent);
}

.control-shell:has(.input-start:focus-visible) .thumb-start{
box-shadow:
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}

.control-shell:has(.input-end:focus-visible) .thumb-end{
box-shadow:
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}

:host([disabled]) .input,
:host(:disabled) .input{
cursor:not-allowed;
}

:host([disabled]) .control-shell,
:host(:disabled) .control-shell{
cursor:not-allowed;
}

:host([disabled]) .visual,
:host(:disabled) .visual{
opacity:0.5;
}

:host([disabled]) .rail,
:host(:disabled) .rail{
background:color-mix(in srgb,var(--_rail-background) 55%,var(--_surface-page));
}

:host([disabled]) .fill,
:host(:disabled) .fill{
background:color-mix(in srgb,var(--_selection-fill) 55%,var(--_surface-page));
}

:host([disabled]) .thumb,
:host(:disabled) .thumb{
box-shadow:none;
}

:host([invalid]) .rail{
outline:1px solid var(--_danger-border);
outline-offset:-1px;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

@media (forced-colors:active){
.rail{
forced-color-adjust:none;
background:ButtonText;
}

.fill{
background:Highlight;
}

.thumb{
background:HighlightText;
border:1px solid Highlight;
box-shadow:none;
}

:host([disabled]) .rail,
:host(:disabled) .rail{
background:GrayText;
}

:host([disabled]) .fill,
:host(:disabled) .fill{
background:GrayText;
}

:host([disabled]) .thumb,
:host(:disabled) .thumb{
border-color:GrayText;
background:Canvas;
}
}
`,Tw=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <label id="${t=>t.labelId}" class="label" part="label" for="${t=>t.inputStartId}">${t=>t.label}</label>
            `)}
        <span id="${t=>t.labelStartId}" hidden>${t=>t.labelStart}</span>
        <span id="${t=>t.labelEndId}" hidden>${t=>t.labelEnd}</span>
        <div class="control-shell" part="control-shell">
            <input
                id="${t=>t.inputStartId}"
                class="input input-start"
                part="input-start"
                type="range"
                min="${t=>t.min}"
                max="${t=>t.max}"
                step="${t=>t.step}"
                name="${t=>t.name}"
                :value="${t=>t.value}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?required="${t=>t.required}"
                aria-labelledby="${t=>t.thumbLabelledBy("start")}"
                aria-valuemin="${t=>t.min}"
                aria-valuemax="${t=>t.valueEnd}"
                aria-valuenow="${t=>t.valueStart}"
                aria-describedby="${t=>t.describedByIds||null}"
                aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                aria-orientation="${t=>t.orientation}"
                @pointerdown="${(t,e)=>t.handlePointerDown(e.event,"start")}"
                @keydown="${(t,e)=>t.handleKeyDown(e.event)}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            />
            <input
                id="${t=>t.inputEndId}"
                class="input input-end"
                part="input-end"
                type="range"
                min="${t=>t.min}"
                max="${t=>t.max}"
                step="${t=>t.step}"
                name="${t=>t.name}"
                :value="${t=>t.valueEnd}"
                ?disabled="${t=>t.effectiveDisabled}"
                aria-labelledby="${t=>t.thumbLabelledBy("end")}"
                aria-valuemin="${t=>t.valueStart}"
                aria-valuemax="${t=>t.max}"
                aria-valuenow="${t=>t.valueEnd}"
                aria-describedby="${t=>t.describedByIds||null}"
                aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                aria-orientation="${t=>t.orientation}"
                @pointerdown="${(t,e)=>t.handlePointerDown(e.event,"end")}"
                @keydown="${(t,e)=>t.handleKeyDown(e.event)}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            />
            <div class="visual" part="visual" aria-hidden="true">
                <div class="ticks" part="ticks"></div>
                <div class="rail" part="rail">
                    <div class="fill" part="fill"></div>
                </div>
                <div class="thumb thumb-start" part="thumb-start"></div>
                <div class="thumb thumb-end" part="thumb-end"></div>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" id="${t=>t.supportingTextId}" part="supporting-text">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" id="${t=>t.errorTextId}" part="error-message" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,de=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;#n=!1;constructor(){super(),this.#e=this.attachInternals(),Ti+=1,this.inputStartId=`violet-range-slider-${Ti}-start`,this.inputEndId=`violet-range-slider-${Ti}-end`,this.supportingTextId=`violet-range-slider-${Ti}-supporting`,this.errorTextId=`violet-range-slider-${Ti}-error`,this.labelId=`violet-range-slider-${Ti}-label`,this.labelStartId=`violet-range-slider-${Ti}-label-start`,this.labelEndId=`violet-range-slider-${Ti}-label-end`,this.#t="",this.#o="",this.#i=null,this.#r=null,this.label="",this.supportingText="",this.errorText="",this.valueStart="25",this.valueEnd="75",this.min="0",this.max="100",this.step="1",this.name="",this.labelStart="Minimum",this.labelEnd="Maximum",this.required=!1,this.disabled=!1,this.invalid=!1,this.showTicks=!1,this.orientation="horizontal"}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}connectedCallback(){super.connectedCallback(),this.#t=this.getAttribute("value-start")??this.valueStart,this.#o=this.getAttribute("value-end")??this.valueEnd,this.#h(),this.#l(),this.#d()}formResetCallback(){this.valueStart=this.#t||this.min||"0",this.valueEnd=this.#o||this.max||"100",this.#l(),this.#d()}valueStartChanged(){this.$fastController.isConnected&&(this.#l(),this.#d())}valueEndChanged(){this.$fastController.isConnected&&(this.#l(),this.#d())}minChanged(){this.$fastController.isConnected&&(this.#l(),this.#d())}maxChanged(){this.$fastController.isConnected&&(this.#l(),this.#d())}stepChanged(){this.$fastController.isConnected&&this.#l()}disabledChanged(){this.$fastController.isConnected&&(this.#h(),this.#d())}errorTextChanged(){this.$fastController.isConnected&&this.#d()}invalidChanged(){this.$fastController.isConnected&&(this.#h(),this.#d())}orientationChanged(){this.$fastController.isConnected&&(this.#h(),this.#u())}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText})}get validationMessageText(){return this.displayErrorText}thumbLabelledBy(e){let i=e==="start"?this.labelStartId:this.labelEndId;return this.label?`${this.labelId} ${i}`:i}get describedByIds(){return this.displayErrorText?this.errorTextId:this.supportingText?this.supportingTextId:""}get value(){return this.valueStart}get controlStyle(){return`--_start-percent: ${this.startPercent}; --_end-percent: ${this.endPercent}; --_mid-percent: ${this.midPercent};`}get tickStyle(){let e=this.tickImage;return e?`background-image: ${e};`:""}get tickImage(){let e=this.minAsNumber,i=this.maxAsNumber,o=this.stepAsNumber,r=i-e;if(r<=0||o<=0)return"";let n=Math.round(r/o);if(n<2||n>50)return"";let s=[];for(let l=0;l<=n;l++){let d=l/n*100;l===0?s.push("var(--_tick-color) 0","var(--_tick-color) 1px","transparent 1px"):l===n?s.push("transparent calc(100% - 1px)","var(--_tick-color) calc(100% - 1px)","var(--_tick-color) 100%"):s.push(`transparent calc(${d}% - 0.5px)`,`var(--_tick-color) calc(${d}% - 0.5px)`,`var(--_tick-color) calc(${d}% + 0.5px)`,`transparent calc(${d}% + 0.5px)`)}return`linear-gradient(${this.orientation==="vertical"?"to top":"to right"}, ${s.join(", ")})`}handleKeyDown(e){let i=e.currentTarget;return!i||this.orientation==="vertical"?!0:!bn(e,i)}handleInput(e){e.stopPropagation(),this.#s(e,"input")}handleCommit(e){this.#s(e,"change")}#s(e,i){let o=e.currentTarget;if(!o)return;let r=o.value,n=Number.parseFloat(r),s=o.classList.contains("input-start"),a=this.#a();if(s){let l=this.valueEndAsNumber;n>l?(this.valueStart=String(l),o.value=String(l)):this.valueStart=r}else{let l=this.valueStartAsNumber;n<l?(this.valueEnd=String(l),o.value=String(l)):this.valueEnd=r}(i==="change"||this.#a()!==a)&&this.#c(i)}#a(){return`${this.valueStart}\0${this.valueEnd}`}#c(e){e==="input"?(this.#n=!0,this.$emit("input",{valueStart:this.valueStart,valueEnd:this.valueEnd})):this.#n&&(this.#n=!1,this.$emit("change",{valueStart:this.valueStart,valueEnd:this.valueEnd}))}handlePointerDown(e,i){if(this.effectiveDisabled||!this.#v(e))return;e.preventDefault(),this.#i=i,this.#r=e.pointerId,(i==="start"?this.#g:this.#x)?.focus({preventScroll:!0}),this.#k(),this.ownerDocument.addEventListener("pointermove",this.#y),this.ownerDocument.addEventListener("pointerup",this.#S),this.ownerDocument.addEventListener("pointercancel",this.#S),this.#w(e)}disconnectedCallback(){this.#k(),this.#n=!1,super.disconnectedCallback()}#l(){this.valueStart=this.#f(this.valueStart),this.valueEnd=this.#f(this.valueEnd);let e=Number.parseFloat(this.valueStart),i=Number.parseFloat(this.valueEnd);Number.isFinite(e)&&Number.isFinite(i)&&e>i&&(this.valueStart=this.valueEnd);let o=this.#g;o&&o.value!==this.valueStart&&(o.value=this.valueStart);let r=this.#x;r&&r.value!==this.valueEnd&&(r.value=this.valueEnd),this.#u()}#u(){let e=this.shadowRoot,i=e?.querySelector(".control-shell");i&&(i.style.setProperty("--_start-percent",this.startPercent),i.style.setProperty("--_end-percent",this.endPercent),i.style.setProperty("--_mid-percent",this.midPercent));let o=e?.querySelector(".ticks");o&&(o.style.backgroundImage=this.tickImage)}#d(){if(this.effectiveDisabled){this.#e.setFormValue(null),this.#e.setValidity({});return}let e=new FormData,i=this.name||"range";if(e.append(`${i}-start`,this.valueStart),e.append(`${i}-end`,this.valueEnd),this.#e.setFormValue(e),this.invalid){this.#e.setValidity({customError:!0},this.displayErrorText||"Please choose a valid range.");return}this.#e.setValidity({})}#h(){this.#p("disabled",this.disabled),this.#p("invalid",this.invalid);let e=this.orientation==="vertical"?"vertical":"horizontal";this.getAttribute("orientation")!==e&&this.setAttribute("orientation",e)}#p(e,i){this.hasAttribute(e)!==i&&this.toggleAttribute(e,i)}#f(e){let i=this.minAsNumber,o=this.maxAsNumber,r=this.stepAsNumber,n=Number.parseFloat(e),s=Number.isFinite(n)?n:i,a=Math.min(o,Math.max(i,s));if(!Number.isFinite(r)||r<=0)return String(a);let l=Math.round((a-i)/r)*r+i,d=this.#m(r);return String(Number(l.toFixed(d)))}#m(e){let[,i=""]=String(e).split(".");return i.length}#v(e){return e.pointerType!=="mouse"||e.button===0}get#g(){return this.shadowRoot?.querySelector(".input-start")??null}get#x(){return this.shadowRoot?.querySelector(".input-end")??null}#w(e){let i=this.#i;if(!i)return;let o=i==="start"?this.#g:this.#x;if(!o)return;let r=this.#b(e,o);if(r===null)return;let n=this.#a();if(i==="start"){let s=this.valueEndAsNumber,l=Number.parseFloat(r)>s?String(s):r;this.valueStart!==l&&(this.valueStart=l),o.value!==this.valueStart&&(o.value=this.valueStart)}else{let s=this.valueStartAsNumber,l=Number.parseFloat(r)<s?String(s):r;this.valueEnd!==l&&(this.valueEnd=l),o.value!==this.valueEnd&&(o.value=this.valueEnd)}this.#a()!==n&&this.#c("input")}#b(e,i){let o=i.getBoundingClientRect(),r=this.minAsNumber,n=this.maxAsNumber;if(o.width<=0||o.height<=0||n<=r)return null;let s=this.orientation==="vertical"?1-(e.clientY-o.top)/o.height:Me(this)?(o.right-e.clientX)/o.width:(e.clientX-o.left)/o.width,a=Math.min(1,Math.max(0,s)),l=r+a*(n-r);return this.#f(String(l))}#y=e=>{e.pointerId===this.#r&&(e.preventDefault(),this.#w(e))};#S=e=>{e.pointerId===this.#r&&(e.preventDefault(),this.#w(e),this.#c("change"),this.#i=null,this.#r=null,this.#k())};#k(){this.ownerDocument.removeEventListener("pointermove",this.#y),this.ownerDocument.removeEventListener("pointerup",this.#S),this.ownerDocument.removeEventListener("pointercancel",this.#S)}get minAsNumber(){let e=Number.parseFloat(this.min);return Number.isFinite(e)?e:0}get maxAsNumber(){let e=Number.parseFloat(this.max);return Number.isFinite(e)?e:100}get stepAsNumber(){let e=Number.parseFloat(this.step);return Number.isFinite(e)?e:1}get valueStartAsNumber(){let e=Number.parseFloat(this.valueStart);return Number.isFinite(e)?e:this.minAsNumber}get valueEndAsNumber(){let e=Number.parseFloat(this.valueEnd);return Number.isFinite(e)?e:this.maxAsNumber}get startPercent(){let e=this.minAsNumber,i=this.maxAsNumber;if(i<=e)return"0%";let o=(this.valueStartAsNumber-e)/(i-e);return`${Math.min(1,Math.max(0,o))*100}%`}get endPercent(){let e=this.minAsNumber,i=this.maxAsNumber;if(i<=e)return"100%";let o=(this.valueEndAsNumber-e)/(i-e);return`${Math.min(1,Math.max(0,o))*100}%`}get midPercent(){let e=this.minAsNumber,i=this.maxAsNumber;if(i<=e)return"50%";let o=(this.valueStartAsNumber-e)/(i-e),r=(this.valueEndAsNumber-e)/(i-e),n=(o+r)/2;return`${Math.min(1,Math.max(0,n))*100}%`}};c(de.prototype,"label");c({attribute:"supporting-text"})(de.prototype,"supportingText");c({attribute:"error-text"})(de.prototype,"errorText");c({attribute:"value-start"})(de.prototype,"valueStart");c({attribute:"value-end"})(de.prototype,"valueEnd");c(de.prototype,"min");c(de.prototype,"max");c(de.prototype,"step");c(de.prototype,"name");c({attribute:"label-start"})(de.prototype,"labelStart");c({attribute:"label-end"})(de.prototype,"labelEnd");c({mode:"boolean"})(de.prototype,"required");c({mode:"boolean"})(de.prototype,"disabled");Y(de.prototype);c({mode:"boolean"})(de.prototype,"invalid");c({attribute:"show-ticks",mode:"boolean"})(de.prototype,"showTicks");c(de.prototype,"orientation");var Of={name:"violet-range-slider",template:Tw,styles:Ew,shadowOptions:{delegatesFocus:!0}};var Pf=0,Iw=g`
    ${O}

:host{
display:grid;


--_selection-fill:var(--violet-color-control-selected-foreground,#1b5f80);
--_rail-background:color-mix(in srgb,var(--violet-color-text-primary,#181b1a) 10%,transparent);
--_danger-border:var(--violet-color-state-danger-border,transparent);
--_radius-full:var(--violet-radius-round,9999px);
--_thumb-size:calc(var(--_target-size) * 0.5);
--_track-size:calc(var(--_target-size) * 0.125);
--_control-block-size:var(--_target-size);
--_vertical-track-size:calc(var(--_target-size) * 4);
--_tick-size:6px;
--_tick-color:var(--violet-color-border-strong,#6b7d6e);
--_slider-percent:50%;
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-shell{
position:relative;
display:grid;
align-items:center;
inline-size:100%;
min-inline-size:0;
block-size:var(--_control-block-size);
border-radius:var(--_radius-md);
}

:host([orientation="vertical"]) .control-shell{
justify-items:center;
inline-size:var(--_target-size);
block-size:var(--_vertical-track-size);
}

.input{
position:absolute;
inset:0;
margin:0;
inline-size:100%;
block-size:100%;
appearance:none;
-webkit-appearance:none;
background:transparent;
border:0;
opacity:0;
cursor:pointer;
touch-action:none;
}

:host([orientation="vertical"]) .input{
writing-mode:vertical-lr;
direction:rtl;
}

.visual{
position:relative;
display:grid;
align-items:center;
inline-size:100%;
block-size:100%;
pointer-events:none;
}

:host([orientation="vertical"]) .visual{
justify-items:center;
}

.rail{
position:relative;
inline-size:100%;
block-size:var(--_track-size);
border-radius:var(--_radius-full);
background:var(--_rail-background);
overflow:hidden;
}

:host([orientation="vertical"]) .rail{
inline-size:var(--_track-size);
block-size:100%;
}

.fill{
position:absolute;
inset-inline-start:0;
inset-block-start:0;
inline-size:var(--_slider-percent);
block-size:100%;
border-radius:inherit;
background:var(--_selection-fill);
}

:host([orientation="vertical"]) .fill{
inset-block-start:auto;
inset-block-end:0;
inline-size:100%;
block-size:var(--_slider-percent);
}

.ticks{
display:none;
position:absolute;
inset-inline:0;
block-size:var(--_tick-size);
inset-block-start:calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
pointer-events:none;
}

:host([show-ticks]) .ticks{
display:block;
}

:host([orientation="vertical"]) .ticks{
inset-block:0;
inset-inline:auto;
inset-inline-start:calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
inline-size:var(--_tick-size);
block-size:auto;
}

.thumb{
position:absolute;
inset-inline-start:var(--_slider-percent);
inset-block-start:50%;
inline-size:var(--_thumb-size);
block-size:var(--_thumb-size);
box-sizing:border-box;

border:1px solid transparent;
border-radius:var(--_radius-full);
background:var(--_selection-fill);
box-shadow:var(--_shadow-control);

margin-inline-start:calc(var(--_thumb-size) / -2);
transform:translateY(-50%);
transition:
transform var(--_duration-base) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

:host([orientation="vertical"]) .thumb{
inset-inline-start:50%;
inset-block-start:auto;
inset-block-end:var(--_slider-percent);
transform:translateY(50%);
}

.control-shell:focus-within .thumb{
box-shadow:
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}

:host([disabled]) .input,
:host(:disabled) .input{
cursor:not-allowed;
}

:host([disabled]) .control-shell,
:host(:disabled) .control-shell{
cursor:not-allowed;
}

:host([disabled]) .visual,
:host(:disabled) .visual{
opacity:0.5;
}

:host([disabled]) .rail,
:host(:disabled) .rail{
background:color-mix(in srgb,var(--_rail-background) 55%,var(--_surface-page));
}

:host([disabled]) .fill,
:host(:disabled) .fill{
background:color-mix(in srgb,var(--_selection-fill) 55%,var(--_surface-page));
}

:host([disabled]) .thumb,
:host(:disabled) .thumb{
box-shadow:none;
}

:host([invalid]) .rail{
outline:1px solid var(--_danger-border);
outline-offset:-1px;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

@media (forced-colors:active){
.rail{
forced-color-adjust:none;
background:ButtonText;
}

.fill{
background:Highlight;
}

.thumb{
background:HighlightText;
border:1px solid Highlight;
box-shadow:none;
}

:host([disabled]) .rail,
:host(:disabled) .rail{
background:GrayText;
}

:host([disabled]) .fill,
:host(:disabled) .fill{
background:GrayText;
}

:host([disabled]) .thumb,
:host(:disabled) .thumb{
border-color:GrayText;
background:Canvas;
}
}
`,$w=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <label class="label" part="label" for="${t=>t.inputId}">${t=>t.label}</label>
            `)}
        <div class="control-shell" part="control-shell">
            <input
                id="${t=>t.inputId}"
                class="input"
                part="input"
                type="range"
                min="${t=>t.min}"
                max="${t=>t.max}"
                step="${t=>t.step}"
                :value="${t=>t.value}"
                name="${t=>t.name}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?required="${t=>t.required}"
                aria-label="${t=>t.label||t.getAttribute("aria-label")||""}"
                aria-describedby="${t=>t.describedByIds||null}"
                aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                aria-orientation="${t=>t.orientation}"
                aria-valuetext="${t=>t.valueText||null}"
                @pointerdown="${(t,e)=>t.handlePointerDown(e.event)}"
                @keydown="${(t,e)=>t.handleKeyDown(e.event)}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            />
            <div class="visual" part="visual" aria-hidden="true">
                <div class="ticks" part="ticks"></div>
                <div class="rail" part="rail">
                    <div class="fill" part="fill"></div>
                </div>
                <div class="thumb" part="thumb"></div>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" id="${t=>t.supportingTextId}" part="supporting-text">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" id="${t=>t.errorTextId}" part="error-message" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,be=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i=!1;constructor(){super(),this.#e=this.attachInternals(),Pf+=1,this.inputId=`violet-slider-${Pf}`,this.supportingTextId=`${this.inputId}-supporting`,this.errorTextId=`${this.inputId}-error`,this.#t="",this.#o=null,this.label="",this.supportingText="",this.errorText="",this.valueText="",this.value="50",this.min="0",this.max="100",this.step="1",this.name="",this.required=!1,this.orientation="horizontal",this.disabled=!1,this.invalid=!1,this.showFill=!1,this.showTicks=!1}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}connectedCallback(){super.connectedCallback(),this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name),this.#t=this.getAttribute("value")??this.value,this.#c(),this.#n(),this.#a()}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#t||this.min||"0",this.#n(),this.#a()}nameChanged(){this.$fastController.isConnected&&this.name&&this.getAttribute("name")!==this.name&&this.setAttribute("name",this.name)}valueChanged(){this.$fastController.isConnected&&(this.#n(),this.#a())}errorTextChanged(){this.$fastController.isConnected&&this.#a()}minChanged(){this.$fastController.isConnected&&(this.#n(),this.#a())}maxChanged(){this.$fastController.isConnected&&(this.#n(),this.#a())}stepChanged(){this.$fastController.isConnected&&this.#n()}disabledChanged(){this.$fastController.isConnected&&(this.#c(),this.#a())}invalidChanged(){this.$fastController.isConnected&&(this.#c(),this.#a())}orientationChanged(){this.$fastController.isConnected&&(this.#c(),this.#s())}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText})}get validationMessageText(){return this.displayErrorText}get describedByIds(){return this.displayErrorText?this.errorTextId:this.supportingText?this.supportingTextId:""}get controlStyle(){return`--_slider-percent: ${this.percent};`}get tickStyle(){let e=this.tickImage;return e?`background-image: ${e};`:""}get tickImage(){let e=this.minAsNumber,i=this.maxAsNumber,o=this.stepAsNumber,r=i-e;if(r<=0||o<=0)return"";let n=Math.round(r/o);if(n<2||n>50)return"";let s=[];for(let l=0;l<=n;l++){let d=l/n*100;l===0?s.push("var(--_tick-color) 0","var(--_tick-color) 1px","transparent 1px"):l===n?s.push("transparent calc(100% - 1px)","var(--_tick-color) calc(100% - 1px)","var(--_tick-color) 100%"):s.push(`transparent calc(${d}% - 0.5px)`,`var(--_tick-color) calc(${d}% - 0.5px)`,`var(--_tick-color) calc(${d}% + 0.5px)`,`transparent calc(${d}% + 0.5px)`)}return`linear-gradient(${this.orientation==="vertical"?"to top":"to right"}, ${s.join(", ")})`}handleKeyDown(e){let i=e.currentTarget;return!i||this.orientation==="vertical"?!0:!bn(e,i)}handleInput(e){e.stopPropagation();let i=e.currentTarget,o=this.value;this.value=i?.value??this.value,this.value!==o&&this.#r("input")}handleCommit(e){let i=e.currentTarget;this.value=i?.value??this.value,this.#r("change")}#r(e){e==="input"?(this.#i=!0,this.$emit("input",{value:this.value})):this.#i&&(this.#i=!1,this.$emit("change",{value:this.value}))}handlePointerDown(e){if(this.effectiveDisabled||!this.#h(e))return;let i=this.#p;i&&(e.preventDefault(),this.#o=e.pointerId,i.focus({preventScroll:!0}),this.#x(),this.ownerDocument.addEventListener("pointermove",this.#v),this.ownerDocument.addEventListener("pointerup",this.#g),this.ownerDocument.addEventListener("pointercancel",this.#g),this.#f(e))}disconnectedCallback(){this.#x(),this.#i=!1,super.disconnectedCallback()}#n(){this.value=this.#u(this.value);let e=this.#p;e&&e.value!==this.value&&(e.value=this.value),this.#s()}#s(){let e=this.shadowRoot;e?.querySelector(".control-shell")?.style.setProperty("--_slider-percent",this.percent);let o=e?.querySelector(".ticks");o&&(o.style.backgroundImage=this.tickImage)}#a(){if(this.effectiveDisabled){this.#e.setFormValue(null),this.#e.setValidity({});return}if(this.#e.setFormValue(this.value),this.invalid){this.#e.setValidity({customError:!0},this.displayErrorText||"Please choose a valid value.");return}this.#e.setValidity({})}#c(){this.#l("disabled",this.disabled),this.#l("invalid",this.invalid);let e=this.orientation==="vertical"?"vertical":"horizontal";this.getAttribute("orientation")!==e&&this.setAttribute("orientation",e)}#l(e,i){this.hasAttribute(e)!==i&&this.toggleAttribute(e,i)}#u(e){let i=this.minAsNumber,o=this.maxAsNumber,r=this.stepAsNumber,n=Number.parseFloat(e),s=Number.isFinite(n)?n:i,a=Math.min(o,Math.max(i,s));if(!Number.isFinite(r)||r<=0)return String(a);let l=Math.round((a-i)/r)*r+i,d=this.#d(r);return String(Number(l.toFixed(d)))}#d(e){let[,i=""]=String(e).split(".");return i.length}#h(e){return e.pointerType!=="mouse"||e.button===0}get#p(){return this.shadowRoot?.querySelector(".input")??null}#f(e){let i=this.#p;if(!i)return;let o=this.#m(e,i);if(o===null)return;let r=this.value!==o;r&&(this.value=o),i.value!==this.value&&(i.value=this.value),r&&this.#r("input")}#m(e,i){let o=i.getBoundingClientRect(),r=this.minAsNumber,n=this.maxAsNumber;if(o.width<=0||o.height<=0||n<=r)return null;let s=this.orientation==="vertical"?1-(e.clientY-o.top)/o.height:Me(this)?(o.right-e.clientX)/o.width:(e.clientX-o.left)/o.width,a=Math.min(1,Math.max(0,s)),l=r+a*(n-r);return this.#u(String(l))}#v=e=>{e.pointerId===this.#o&&(e.preventDefault(),this.#f(e))};#g=e=>{e.pointerId===this.#o&&(e.preventDefault(),this.#f(e),this.#r("change"),this.#o=null,this.#x())};#x(){this.ownerDocument.removeEventListener("pointermove",this.#v),this.ownerDocument.removeEventListener("pointerup",this.#g),this.ownerDocument.removeEventListener("pointercancel",this.#g)}get minAsNumber(){let e=Number.parseFloat(this.min);return Number.isFinite(e)?e:0}get maxAsNumber(){let e=Number.parseFloat(this.max);return Number.isFinite(e)?e:100}get stepAsNumber(){let e=Number.parseFloat(this.step);return Number.isFinite(e)?e:1}get valueAsNumber(){let e=Number.parseFloat(this.value);return Number.isFinite(e)?e:this.minAsNumber}get percent(){let e=this.minAsNumber,i=this.maxAsNumber;if(i<=e)return"0%";let o=(this.valueAsNumber-e)/(i-e);return`${Math.min(1,Math.max(0,o))*100}%`}};c(be.prototype,"label");c({attribute:"supporting-text"})(be.prototype,"supportingText");c({attribute:"error-text"})(be.prototype,"errorText");c({attribute:"value-text"})(be.prototype,"valueText");c(be.prototype,"value");c(be.prototype,"min");c(be.prototype,"max");c(be.prototype,"step");c(be.prototype,"name");c({mode:"boolean"})(be.prototype,"required");c(be.prototype,"orientation");c({mode:"boolean"})(be.prototype,"disabled");Y(be.prototype);c({mode:"boolean"})(be.prototype,"invalid");c({attribute:"show-fill",mode:"boolean"})(be.prototype,"showFill");c({attribute:"show-ticks",mode:"boolean"})(be.prototype,"showTicks");var Lf={name:"violet-slider",template:$w,styles:Iw,shadowOptions:{delegatesFocus:!0}};var Aw=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Rw=g`
    ${$}

:host{
position:fixed;
inset-inline-start:50%;
inset-block-end:var(--violet-snackbar-inset-block-end,var(--_space-lg));
transform:translateX(-50%);
z-index:var(--_layer-toast);
inline-size:min(var(--violet-snackbar-inline-size,32rem),calc(100vw - (var(--_space-lg) * 2)));
max-inline-size:calc(100vw - (var(--_space-lg) * 2));
color:var(--_text-primary);

--_target-size-natural:var(--violet-size-target-natural,32px);
--_snackbar-padding-inline:var(--violet-snackbar-padding-inline,var(--_space-md));
--_snackbar-padding-block:var(--violet-snackbar-padding-block,var(--_space-sm));
--_snackbar-gap:var(--violet-snackbar-gap,var(--_space-sm));
--_snackbar-radius:var(--violet-snackbar-radius,var(--_radius-lg));
--_snackbar-surface:var(--violet-snackbar-surface,var(--_surface-floating));
--_snackbar-border:var(--violet-snackbar-border,transparent);
--_snackbar-shadow:var(--violet-snackbar-shadow,var(--_shadow-floating));
--_snackbar-emphasis:var(--violet-snackbar-emphasis,var(--_text-primary));
--_snackbar-action:var(--violet-snackbar-action,var(--_text-primary));
--_snackbar-body-size:var(--violet-snackbar-body-size,var(--_body-size));
--_snackbar-body-line:var(--violet-snackbar-body-line,var(--_body-line));
}

:host(:not([open])){
display:none;
}

:host([tone="info"]){
--_snackbar-surface:var(--_surface-card);
}

:host([tone="success"]){
--_snackbar-surface:color-mix(in srgb,var(--violet-color-state-success-background,#dfeae3) 78%,var(--_surface-card));
--_snackbar-border:var(--violet-color-state-success-border,transparent);
--_snackbar-emphasis:var(--violet-color-state-success-text,#2c5e4b);
--_snackbar-action:var(--violet-color-state-success-text,#2c5e4b);
}

:host([tone="warning"]){
--_snackbar-surface:color-mix(in srgb,var(--violet-color-state-warning-background,#f3e8d2) 82%,var(--_surface-card));
--_snackbar-border:var(--violet-color-state-warning-border,transparent);
--_snackbar-emphasis:var(--violet-color-state-warning-text,#92400E);
--_snackbar-action:var(--violet-color-state-warning-text,#92400E);
}

:host([tone="danger"]){
--_snackbar-surface:color-mix(in srgb,var(--violet-color-state-danger-background,#f7e4df) 82%,var(--_surface-card));
--_snackbar-border:var(--violet-color-state-danger-border,transparent);
--_snackbar-emphasis:var(--violet-color-state-danger-text,#c42a1a);
--_snackbar-action:var(--violet-color-state-danger-text,#c42a1a);
}

.frame{
--violet-card-radius:var(--_snackbar-radius);
--violet-card-padding:0;
--violet-card-background:var(--_snackbar-surface);
--violet-card-border-color:var(--_snackbar-border);
--violet-card-shadow:var(--_snackbar-shadow);
}

.layout{
display:flex;
align-items:center;
gap:var(--_snackbar-gap);
min-block-size:var(--_target-size-natural);
padding:var(--_snackbar-padding-block) var(--_snackbar-padding-inline);
}

.message{
display:block;
flex:1 1 auto;
min-inline-size:0;
font-size:var(--_snackbar-body-size);
line-height:var(--_snackbar-body-line);
color:var(--_snackbar-emphasis);
}

.message-copy{
display:block;
}

.message slot::slotted(*){
margin:0;
}

.action{
flex:0 0 auto;
display:inline-flex;
align-items:center;
}

.action[hidden]{
display:none;
}

.action ::slotted(violet-button){
color:var(--_snackbar-action);
--violet-button-padding-inline:var(--_space-sm);
}

.dismiss{
flex:0 0 auto;
color:var(--_snackbar-emphasis);
}

.dismiss[hidden]{
display:none;
}

@media (max-width:480px){
:host{
inset-inline-start:var(--_space-md);
inset-inline-end:var(--_space-md);
transform:none;
inline-size:auto;
max-inline-size:none;
}

.layout{
align-items:start;
}
}

@media (forced-colors:active){




.frame > *{
forced-color-adjust:none;
}


slot{
forced-color-adjust:auto;
color:CanvasText;
}

.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:CanvasText;
box-shadow:none;
}
}
`,Dw=u`
    <violet-card class="frame" part="root" appearance="outline" padding="none">
        <div class="layout" part="layout">
            <div class="message" part="message">
                <div
                    class="message-copy"
                    part="message-copy"
                    role="${t=>t.liveRegionRole||null}"
                    aria-live="${t=>t.liveRegionPoliteness||null}"
                >
                    <slot></slot>
                </div>
            </div>
            <div class="action" part="action" ?hidden="${t=>!t.hasAction}">
                <slot name="action" @slotchange="${t=>t.handleActionSlotChange()}"></slot>
            </div>
            <violet-icon-button
                class="dismiss"
                part="dismiss-button"
                appearance="transparent"
                label="Dismiss message"
                ?hidden="${t=>!t.dismissible}"
                @click="${t=>t.dismiss("dismiss-button")}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
    </violet-card>
`,qt=class extends b{#e=null;#t=void 0;constructor(){super(),this.hasAction=!1,this.open=!1,this.tone="default",this.announcement="polite",this.dismissible=!1,this.timeout="6000"}connectedCallback(){super.connectedCallback(),pt(),this.handleActionSlotChange(),this.#o()}disconnectedCallback(){super.disconnectedCallback(),this.#i()}openChanged(e,i){if(!this.$fastController.isConnected||e===i)return;this.#o();let o=this.#t;this.#t=void 0,this.$emit("open-change",o?{open:i,reason:o}:{open:i})}timeoutChanged(){this.$fastController.isConnected&&this.#o()}handleActionSlotChange(){this.hasAction=this.#r('slot[name="action"]');let e=this.shadowRoot?.querySelector(".action");e&&(e.hidden=!this.hasAction),this.$fastController.isConnected&&this.#o()}dismiss(e){this.open&&(this.#i(),this.#t=e,this.open=!1,this.#t=void 0,this.$emit("dismiss",{reason:e}))}get liveRegionRole(){return this.announcement==="assertive"?"alert":this.announcement==="polite"?"status":null}get liveRegionPoliteness(){return this.announcement==="assertive"?"assertive":this.announcement==="polite"?"polite":null}#o(){this.#i();let e=Number.parseInt(this.timeout,10);!this.open||this.hasAction||this.dismissible||!Number.isFinite(e)||e<=0||(this.#e=window.setTimeout(()=>{this.dismiss("timeout")},e))}#i(){this.#e!==null&&(window.clearTimeout(this.#e),this.#e=null)}#r(e){let i=this.shadowRoot?.querySelector(e),o=i?.name;return o&&this.querySelector(`[slot="${o}"]`)?!0:(i?.assignedNodes({flatten:!0})??[]).some(r=>r.nodeType===Node.TEXT_NODE?!!r.textContent?.trim():!0)}};Aw([f],qt.prototype,"hasAction",void 0);c({mode:"boolean"})(qt.prototype,"open");c(qt.prototype,"tone");c(qt.prototype,"announcement");c({mode:"boolean"})(qt.prototype,"dismissible");c(qt.prototype,"timeout");var Bf={name:"violet-snackbar",template:Dw,styles:Rw,shadowOptions:{delegatesFocus:!0}};var Fw=g`
    ${$}


:host{
display:inline-flex;
--_spinner-size:24px;
}

:host([size="sm"]){
--_spinner-size:16px;
}

:host([size="lg"]){
--_spinner-size:32px;
}

.spinner{
display:inline-flex;
inline-size:var(--_spinner-size);
block-size:var(--_spinner-size);
color:var(--_text-secondary);
}


.mark{
display:block;
inline-size:100%;
block-size:100%;
fill:none;
stroke:currentColor;
stroke-width:2.5;
}

.rest{
opacity:0.2;
}

.run{
stroke-dasharray:28 72;
animation:trace 1s linear infinite;
}

@keyframes trace{
from{
stroke-dashoffset:0;
}

to{
stroke-dashoffset:-100;
}
}

@media (prefers-reduced-motion:reduce){
.run{
animation-duration:3s;
}
}

@media (forced-colors:active){
.spinner{
forced-color-adjust:none;
color:Highlight;
}

.rest{
stroke:GrayText;
opacity:1;
}
}
`,Mw=u`
    <span
        class="spinner"
        part="spinner"
        role="${t=>t.decorative?"presentation":"img"}"
        aria-hidden="${t=>t.decorative?"true":"false"}"
        aria-label="${t=>t.decorative?null:t.accessibleLabel}"
    >
        <svg class="mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <rect class="rest" x="3" y="3" width="18" height="18" rx="3"></rect>
            <rect class="run" x="3" y="3" width="18" height="18" rx="3" pathLength="100"></rect>
        </svg>
    </span>
`,Qi=class extends b{constructor(){super(),this.label="",this.decorative=!1,this.size="md"}get accessibleLabel(){return T.trackVolatile(),this.label||"Loading"}};c(Qi.prototype,"label");c({mode:"boolean"})(Qi.prototype,"decorative");c(Qi.prototype,"size");var Nf={name:"violet-spinner",template:Mw,styles:Fw};var Ha=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Hf=0,Vw=g`
    ${O}

:host{
display:inline-grid;

--_selection-background:var(--violet-color-control-selected-background,#c0daeb);
--_selection-text:var(--violet-color-control-selected-foreground,#1b5f80);
--_selection-border:var(--violet-color-control-selected-border,rgba(27,95,128,0.5));
--_surface-card:var(--violet-color-surface-card,#f8f9f3);
--_border-strong:var(--violet-color-border-strong,#6b7d6e);
--_radius-sm:var(--violet-radius-inset,4px);
--_size-font-md:var(--violet-type-body-size,14px);





--_track-block-size:var(--_type-body-line);
--_track-inline-size:calc(var(--_track-block-size) * 1.8);
--_track-border-width:0px;
--_track-padding:2px;
--_track-edge:0 0 0 0 transparent;
--_thumb-size:calc(var(--_track-block-size) - (var(--_track-padding) * 2));
--_thumb-offset:calc(
var(--_track-inline-size) -
var(--_thumb-size) -
(var(--_track-padding) * 2) -
(var(--_track-border-width) * 2)
);
--_type-body-line:var(--violet-type-body-line,20px);
--_type-caption-line:var(--violet-type-caption-line,16px);
}

:host([inline]){
--_target-size:var(--violet-switch-inline-target-size,var(--_target-size-compact));
--_space-inline-sm:var(--violet-switch-inline-gap,4px);
}

.root{
display:inline-grid;
grid-template-columns:auto minmax(0,1fr);
gap:var(--_space-inline-md);
align-items:start;
min-block-size:var(--_target-size);
cursor:pointer;
}

:host([inline]) .root{
grid-template-columns:auto;
gap:0;
align-items:center;
min-block-size:auto;
}

.control-shell{
position:relative;
display:inline-grid;
min-block-size:var(--_target-size);
align-items:center;
}

:host([inline]) .control-shell{
min-block-size:auto;
line-height:0;
}







.input{
position:absolute;
inset:0;
inline-size:100%;
block-size:100%;
margin:0;
padding:0;
appearance:none;
opacity:0;
border:0;
cursor:inherit;
}

.track{
box-sizing:border-box;
position:relative;
display:inline-block;
pointer-events:none;
inline-size:var(--_track-inline-size);
block-size:var(--_track-block-size);
border:var(--_track-border-width) solid var(--_border-strong);
border-radius:calc(var(--_radius-sm) + var(--_track-padding));
background:var(--_border-strong);
box-shadow:var(--_track-edge);
transition:
background-color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.thumb{
position:absolute;
inset-inline-start:var(--_track-padding);
inset-block-start:50%;
inline-size:var(--_thumb-size);
block-size:var(--_thumb-size);
border-radius:var(--_radius-sm);
background:var(--_surface-card);
box-shadow:var(--_shadow-control);
transform:translateY(-50%);
transform-origin:center;
transition:
inset-inline-start var(--_duration-base) var(--_easing-standard),
background-color var(--_duration-fast) var(--_easing-standard);
}


.thumb::after{
content: "";
position:absolute;
inset:0;
margin:auto;
inline-size:62%;
block-size:62%;
background:var(--_selection-background);
clip-path:polygon(14% 44%,0 59%,37% 100%,100% 16%,84% 0,35% 62%);
opacity:0;
transform:scale(0.6);
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

.root:hover .input:not(:checked):not(:disabled) + .track{
background:var(--_field-border-hover);
}

.input:checked + .track{
background:var(--_selection-background);
--_track-edge:inset 0 0 0 1px var(--_selection-border);
}

.input:checked + .track .thumb{

inset-inline-start:calc(var(--_track-padding) + var(--_thumb-offset));
background:var(--_selection-text);
box-shadow:none;
}

.input:checked + .track .thumb::after{
opacity:1;
transform:scale(1);
}


:host([invalid]) .track{
--_track-edge:inset 0 0 0 1px var(--_danger-border);
}

.input:focus-visible + .track{
box-shadow:
var(--_track-edge),
0 0 0 2px var(--_surface-page),
0 0 0 4px var(--_focus-ring);
}

:host([disabled]) .root,
:host(:disabled) .root{
cursor:not-allowed;
}


:host([disabled]) :is(.control-shell,.label),
:host(:disabled) :is(.control-shell,.label){
opacity:0.5;
}





.content{
box-sizing:border-box;
display:grid;
gap:var(--_space-stack-2xs);
min-block-size:var(--_target-size);
padding-block:calc((var(--_target-size) - var(--_type-body-line)) / 2);
align-content:start;
min-inline-size:0;
}

.content[hidden]{
display:none;
}

:host([inline]) .content{
min-block-size:auto;
padding-block:0;
align-content:center;
}

.label{
color:var(--violet-color-text-primary,#181b1a);
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
}

.supporting{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting[hidden]{
display:none;
}

.error{
color:var(--_danger-text);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

@media (forced-colors:active){

:host{
--_track-border-width:1px;
}

.track,
.root:hover .input:not(:checked):not(:disabled) + .track{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
}

.thumb{
background:ButtonText;
box-shadow:none;
}

.thumb::after{
background:Highlight;
}

.input:checked + .track{
border-color:Highlight;
background:Highlight;
}

.input:checked + .track .thumb{
background:HighlightText;
}


.input:focus-visible + .track{
box-shadow:
0 0 0 2px Canvas,
0 0 0 4px Highlight;
}

:host([disabled]) .track,
:host(:disabled) .track{
border-color:GrayText;
background:Canvas;
}

:host([disabled]) .thumb,
:host(:disabled) .thumb{
background:GrayText;
}
}
`,Ow=u`
    <div class="root" part="root">
        <span class="control-shell">
            <input
                class="input"
                part="input"
                id="${t=>t.controlId}"
                type="checkbox"
                role="switch"
                :checked="${t=>t.checked}"
                name="${t=>t.name}"
                value="${t=>t.value}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?required="${t=>t.required}"
                aria-invalid="${t=>t.invalid?"true":"false"}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleChange(e.event)}"
            />
            <span class="track" part="control" aria-hidden="true" @click="${t=>t.handleTrackClick()}">
                <span class="thumb" part="thumb" aria-hidden="true"></span>
            </span>
        </span>
        <span class="content" ?hidden="${t=>t.inline&&!t.hasLabel&&!t.hasSupporting&&!t.displayErrorText}">
            <label class="label" part="label" for="${t=>t.controlId}" ?hidden="${t=>t.inline&&!t.hasLabel}">
                <slot @slotchange="${t=>t.handleDefaultSlotChange()}"></slot>
            </label>
            <span
                class="supporting"
                id="${t=>t.supportingTextId}"
                part="supporting-text"
                ?hidden="${t=>!t.hasSupporting||!!t.displayErrorText}"
            >
                <slot name="supporting" @slotchange="${t=>t.handleSupportingSlotChange()}"></slot>
            </span>
            ${v(t=>!!t.displayErrorText,u`
                    <span
                        class="error"
                        id="${t=>t.errorTextId}"
                        part="error-message"
                        role="alert"
                    >${t=>t.displayErrorText}</span>
                `)}
        </span>
    </div>
`,Fe=class extends b{static{this.formAssociated=!0}#e;#t;get displayErrorText(){return this._displayErrorText}constructor(){super(),this._displayErrorText="",this.#e=this.attachInternals();let e=Hf;Hf+=1,this.controlId=`${this.localName||"violet-switch"}-control-${e}`,this.supportingTextId=`${this.localName||"violet-switch"}-supporting-${e}`,this.errorTextId=`${this.localName||"violet-switch"}-error-${e}`,this.hasSupporting=!1,this.hasLabel=!1,this.checked=!1,this.disabled=!1,this.inline=!1,this.invalid=!1,this.errorText="",this.name="",this.value="on",this.required=!1,this.#t=!1}connectedCallback(){super.connectedCallback(),this.#t=this.hasAttribute("checked")?this.getAttribute("checked")!=="false":this.checked,this.#i(),this.#r(),this.#s(),this.#a()}handleInput(e){e.stopPropagation(),this.checked=e.currentTarget?.checked??!1,this.$emit("input",{checked:this.checked})}handleChange(e){let i=e.currentTarget;this.checked=i?.checked??!1,this.$emit("change",{checked:this.checked})}handleTrackClick(){this.shadowRoot?.querySelector('input[type="checkbox"]')?.click()}handleDefaultSlotChange(){this.#i(),this.#s()}handleSupportingSlotChange(){this.#r(),this.#s()}formStateRestoreCallback(e){(e==="checked"||e==="unchecked")&&(this.checked=e==="checked")}formResetCallback(){this.checked=this.#t}get explicitAriaLabel(){return this.getAttribute("aria-label")?.trim()||null}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}checkedChanged(){this.#s(),this.#a()}disabledChanged(){this.#s(),this.#a()}invalidChanged(){this.#s(),this.#a()}errorTextChanged(){this.#a()}#o(e){this._displayErrorText!==e&&(this._displayErrorText=e,this.$fastController.isConnected&&V.enqueue(()=>{V.enqueue(()=>{this.#s()})}))}requiredChanged(){this.#s(),this.#a()}valueChanged(){this.#s(),this.#a()}nameChanged(){this.#s()}#i(){this.hasLabel=this.#n().length>0}#r(){let e=this.shadowRoot?.querySelector('slot[name="supporting"]');this.hasSupporting=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}#n(){return Array.from(this.childNodes).filter(e=>e.nodeType!==Node.ELEMENT_NODE?!0:!e.hasAttribute("slot")).map(e=>e.textContent??"").join(" ").trim()}#s(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector('input[type="checkbox"]');if(!e)return;e.checked=this.checked,e.disabled=this.effectiveDisabled,e.required=this.required,e.name=this.name,e.value=this.value,e.setAttribute("role","switch"),e.setAttribute("aria-invalid",this.invalid?"true":"false");let i=this.explicitAriaLabel;i?e.setAttribute("aria-label",i):e.removeAttribute("aria-label"),this.displayErrorText?e.setAttribute("aria-describedby",this.errorTextId):this.hasSupporting?e.setAttribute("aria-describedby",this.supportingTextId):e.removeAttribute("aria-describedby")}#a(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector('input[type="checkbox"]');if(this.#e.ariaInvalid=this.invalid?"true":"false",this.#e.setFormValue(!this.effectiveDisabled&&this.checked?this.value:null,this.checked?"checked":"unchecked"),this.effectiveDisabled){this.#o(""),this.#e.setValidity({});return}if(this.invalid){let i=(this.errorText??"").trim();this.#o(i||e?.validationMessage||""),this.#e.setValidity({customError:!0},i||"Please correct this field.",e??void 0);return}if(this.#o(""),this.required&&!this.checked){this.#e.setValidity({valueMissing:!0},"Please turn this setting on.",e??void 0);return}this.#e.setValidity({})}};Ha([f],Fe.prototype,"hasSupporting",void 0);Ha([f],Fe.prototype,"hasLabel",void 0);Ha([f],Fe.prototype,"_displayErrorText",void 0);c({mode:"boolean"})(Fe.prototype,"checked");c({mode:"boolean"})(Fe.prototype,"disabled");Y(Fe.prototype);c({mode:"boolean"})(Fe.prototype,"inline");c({mode:"boolean"})(Fe.prototype,"invalid");c({attribute:"error-text"})(Fe.prototype,"errorText");c(Fe.prototype,"name");c(Fe.prototype,"value");c({mode:"boolean"})(Fe.prototype,"required");var jf={name:"violet-switch",template:Ow,styles:Vw,shadowOptions:{delegatesFocus:!0}};var Pw=g`
    ${O}
    ${$}

:host{
display:inline-flex;
position:relative;
box-sizing:border-box;
align-items:center;
justify-content:center;
min-block-size:var(--_target-size);
min-inline-size:max-content;
max-inline-size:100%;
border:1px solid transparent;
border-radius:0;
background:transparent;
color:var(--_text-secondary);
cursor:pointer;
font-family:inherit;
font-size:var(--_control-body-size);
font-weight:500;
line-height:var(--_type-body-line);
outline:none;
user-select:none;
white-space:nowrap;
transition:
background-color var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard),
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);

--_selection-text:var(--violet-color-control-selected-foreground,#1b5f80);
--_tab-border:color-mix(in srgb,var(--_border-subtle) 88%,transparent);
--_tab-key-background:var(--violet-color-action-secondary-background,var(--_surface-subtle));
--_tab-key-border:var(--violet-color-action-secondary-border,transparent);
--_tab-hover:var(--_tab-key-background);
--_tab-closed-resting:var(--_surface-subtle);
--_tab-indicator-thickness:2px;
--_tab-selected-accent-thickness:var(--_tab-indicator-thickness);
}

:host([hidden]){
display:none;
}

:host([aria-selected="true"]){
color:var(--_text-primary);
}

:host([disabled]),
:host([aria-disabled="true"]){
cursor:not-allowed;
opacity:0.5;
}

:host(:focus-visible){
box-shadow:0 0 0 2px var(--_focus-ring);
z-index:3;
}

.surface{
position:relative;
display:inline-flex;
box-sizing:border-box;
align-items:center;
justify-content:center;
gap:var(--_space-inline-sm);
min-block-size:inherit;
min-inline-size:0;
max-inline-size:100%;
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
padding-block:calc(var(--_space-inline-sm) + 2px) var(--_space-inline-sm);
}

:host([data-appearance="open"]) .surface{
padding-block:var(--_space-inline-sm);
}

.label{
overflow:hidden;
text-overflow:ellipsis;
}

.indicator{
position:absolute;
inset:auto;
inline-size:0;
block-size:0;
border-radius:var(--_radius-round);
background:var(--_selection-text);
opacity:0;
pointer-events:none;
transform:none;
transform-origin:center;
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard);
}

:host([data-appearance="open"]:not([aria-selected="true"]):not([aria-disabled="true"]):hover),
:host([data-appearance="mixed"]:not([aria-selected="true"]):not([aria-disabled="true"]):hover){
background:var(--_tab-hover);
color:var(--_text-primary);
}


:host([data-appearance="open"]){
border-radius:var(--_radius-md);
}

:host([data-appearance="open"][aria-selected="true"]){
background:var(--_tab-key-background);
border-color:var(--_tab-key-border);
}



:host([data-appearance="open"][aria-selected="true"]) .indicator{
inset-inline:var(--_space-inline-md);
inset-block-end:3px;
inline-size:auto;
block-size:var(--_tab-indicator-thickness);
opacity:1;
transform:scaleX(1);
}

:host([data-appearance="open"]:not([aria-selected="true"])) .indicator,
:host([data-appearance="mixed"]:not([aria-selected="true"])) .indicator{
transform:scaleX(0.72);
}

:host([data-appearance="closed"]),
:host([data-appearance="mixed"][aria-selected="true"]){
margin-block-end:-1px;
border-color:var(--_tab-border);
border-radius:calc(var(--_radius-md) + 2px) calc(var(--_radius-md) + 2px) 0 0;
}

:host([data-appearance="closed"]){
background:var(--_tab-closed-resting);
}

:host([data-appearance="closed"]:not([aria-selected="true"]):not([aria-disabled="true"]):hover){
background:color-mix(in srgb,var(--_surface-page) 90%,var(--_tab-closed-resting));
color:var(--_text-primary);
}

:host([data-appearance="closed"][aria-selected="true"]),
:host([data-appearance="mixed"][aria-selected="true"]){
background:var(--_surface-page);
border-block-end-width:0;
border-block-end-color:transparent;
z-index:1;
box-shadow:none;
}

:host([data-appearance="closed"][aria-selected="true"]) .indicator,
:host([data-appearance="mixed"][aria-selected="true"]) .indicator{
inset-inline:0;
inset-block-start:auto;
inset-block-end:0;
inline-size:auto;
block-size:var(--_tab-selected-accent-thickness);
opacity:1;
transform:none;
}

:host([data-orientation="vertical"]){
justify-content:flex-start;
text-align:start;
white-space:normal;
}

:host([data-orientation="vertical"]) .surface{
inline-size:100%;
justify-content:flex-start;
padding-inline-start:var(--_space-inline-md);
padding-inline-end:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
}

:host([data-orientation="vertical"][data-appearance="mixed"]:not([aria-selected="true"])){
border-radius:var(--_radius-md);
}

:host([data-orientation="vertical"][data-appearance="open"][aria-selected="true"]) .indicator{
inset-inline-start:3px;
inset-inline-end:auto;
inset-block:var(--_space-inline-sm);
inline-size:var(--_tab-indicator-thickness);
block-size:auto;
transform:scaleY(1);
}

:host([data-orientation="vertical"][data-appearance="open"]:not([aria-selected="true"])) .indicator,
:host([data-orientation="vertical"][data-appearance="mixed"]:not([aria-selected="true"])) .indicator{
transform:scaleY(0.72);
}

:host([data-orientation="vertical"][data-appearance="closed"]),
:host([data-orientation="vertical"][data-appearance="mixed"][aria-selected="true"]){
margin-block-end:0;
margin-inline-end:-1px;
border-radius:calc(var(--_radius-md) + 2px) 0 0 calc(var(--_radius-md) + 2px);
}

:host([data-orientation="vertical"][data-appearance="closed"][aria-selected="true"]),
:host([data-orientation="vertical"][data-appearance="mixed"][aria-selected="true"]){
border-inline-end-width:0;
border-inline-end-color:transparent;
box-shadow:none;
}

:host([data-orientation="vertical"][data-appearance="closed"][aria-selected="true"]) .indicator,
:host([data-orientation="vertical"][data-appearance="mixed"][aria-selected="true"]) .indicator{
inset-inline-start:0;
inset-inline-end:auto;
inset-block:0;
inline-size:var(--_tab-selected-accent-thickness);
block-size:auto;
opacity:1;
transform:none;
}

@media (forced-colors:active){
:host([data-appearance="open"][aria-selected="true"]) .indicator{
background:Highlight;
}
}
`,Lw=u`
    <div class="surface" part="root">
        <span class="label" part="label"><slot></slot></span>
        <span class="indicator" part="indicator" aria-hidden="true"></span>
    </div>
`,Pr=class extends b{#e=!1;get effectiveDisabled(){return this.disabled||this.#e}setDisabledFromTabs(e){this.#e=e}syncPresentation(e,i){this.setAttribute("data-appearance",e),this.setAttribute("data-orientation",i)}};c({mode:"boolean"})(Pr.prototype,"disabled");var qf={name:"violet-tab",template:Lw,styles:Pw};var Bw=g`
    ${O}
    ${$}

:host{
display:block;
color:var(--_text-primary);
font-family:inherit;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
outline:none;
}


:host(:focus-visible){
outline:var(--violet-size-focus-ring-width,2px) solid var(--_focus-ring);
outline-offset:2px;
}

:host([hidden]){
display:none;
}

@media (forced-colors:active){
:host(:focus-visible){
outline-color:Highlight;
}
}

.content{
display:grid;
gap:var(--_space-md);
}
`,Nw=u`
    <div class="content" part="root">
        <slot></slot>
    </div>
`,Jn=class extends b{},Wf={name:"violet-tab-panel",template:Nw,styles:Bw};var ja=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Kf=0,Hw=g`
    ${O}
    ${$}

:host{
display:grid;
gap:var(--_space-stack-sm);
color:var(--_text-primary);

--_panel-background:var(--_surface-page);
--_panel-border:color-mix(in srgb,var(--_border-subtle) 92%,transparent);
--_panel-shadow:var(--_shadow-control);
--_panel-padding:var(--_space-lg);
}

:host([appearance="closed"]),
:host([appearance="mixed"]){
gap:0;
}

:host([orientation="vertical"]){
grid-template-columns:minmax(max-content,16rem) minmax(0,1fr);
align-items:start;
gap:var(--_space-md);
}





.tablist-shell{
min-inline-size:0;
border-block-end:1px solid transparent;
}

:host([appearance="closed"]) .tablist-shell,
:host([appearance="mixed"]) .tablist-shell{
border-block-end:0;
}

.tablist{
display:flex;
flex-wrap:wrap;
align-items:flex-end;
gap:var(--_space-inline-sm);
min-inline-size:0;
}

:host([appearance="open"]) .tablist{
align-items:center;
}

:host([appearance="closed"]) .tablist{
gap:var(--_space-stack-2xs);
}

:host([orientation="vertical"]) .tablist-shell{
border-block-end:0;
padding-inline-end:var(--_space-inline-sm);
}

:host([orientation="vertical"]) .tablist{
flex-direction:column;
align-items:stretch;
}

.panel-region{
min-inline-size:0;
}

:host([appearance="open"]) .panel-region{
padding-block-start:var(--_space-stack-sm);
}

:host([appearance="closed"]) .panel-region,
:host([appearance="mixed"]) .panel-region{
padding:var(--_panel-padding);
border:1px solid var(--_panel-border);
border-radius:var(--_radius-lg);
background:var(--_panel-background);
box-shadow:var(--_panel-shadow);
}

:host([orientation="horizontal"][appearance="closed"]) .panel-region,
:host([orientation="horizontal"][appearance="mixed"]) .panel-region{
border-start-start-radius:0;
}

:host([orientation="vertical"][appearance="closed"]) .panel-region,
:host([orientation="vertical"][appearance="mixed"]) .panel-region{
border-start-start-radius:0;
}
`,jw=u`
    <div class="tablist-shell" part="tablist-shell">
        <div
            class="tablist"
            part="tablist"
            role="tablist"
            aria-label="${t=>t.label||null}"
            aria-orientation="${t=>t.orientation}"
        >
            <slot name="tab" @slotchange="${t=>t.handleTabSlotChange()}"></slot>
        </div>
    </div>
    <div class="panel-region" part="panel-region" ?hidden="${t=>!t.hasPanels}">
        <slot name="tabpanel" @slotchange="${t=>t.handlePanelSlotChange()}"></slot>
    </div>
`;function qw(t){return t.tagName==="VIOLET-TAB"}function Ww(t){return t.tagName==="VIOLET-TAB-PANEL"}var at=class extends b{#e=e=>{if(this.disabled)return;let i=e.currentTarget;!i||this.#h(i)||(i.focus(),this.#s(i))};#t=e=>{if(this.disabled)return;let i=e,o=i.currentTarget;if(!(!o||this.#h(o)))switch(i.key){case"ArrowLeft":this.orientation==="horizontal"&&(i.preventDefault(),this.#u(this.#p()?1:-1));break;case"ArrowRight":this.orientation==="horizontal"&&(i.preventDefault(),this.#u(this.#p()?-1:1));break;case"ArrowUp":this.orientation==="vertical"&&(i.preventDefault(),this.#u(-1));break;case"ArrowDown":this.orientation==="vertical"&&(i.preventDefault(),this.#u(1));break;case"Home":i.preventDefault(),this.#d("start");break;case"End":i.preventDefault(),this.#d("end");break;case"Enter":case" ":i.preventDefault(),this.#s(o);break}};constructor(){super(),this.tabs=[],this.panels=[],this.hasPanels=!1,this.appearance="open",this.disabled=!1,this.orientation="horizontal",this.activeid="",this.label="",this.activetab=null}connectedCallback(){super.connectedCallback(),customElements.upgrade(this),this.#o(),this.#i(),this.#a()}disconnectedCallback(){this.#n(this.tabs),super.disconnectedCallback()}appearanceChanged(){this.$fastController.isConnected&&this.#a()}disabledChanged(){this.$fastController.isConnected&&this.#a()}orientationChanged(){this.$fastController.isConnected&&this.#a()}activeidChanged(){this.$fastController.isConnected&&this.#a()}handleTabSlotChange(){this.#o(),this.#a()}handlePanelSlotChange(){this.#i(),this.#a()}#o(){let e=Array.from(this.children).filter(qw);e.forEach(i=>{i.slot!=="tab"&&(i.slot="tab")}),this.#n(this.tabs),this.tabs=e,this.#r(this.tabs)}#i(){this.panels=Array.from(this.children).filter(Ww),this.panels.forEach(e=>{e.slot!=="tabpanel"&&(e.slot="tabpanel")}),this.hasPanels=this.panels.length>0}#r(e){e.forEach(i=>{i.addEventListener("click",this.#e),i.addEventListener("keydown",this.#t)})}#n(e){e.forEach(i=>{i.removeEventListener("click",this.#e),i.removeEventListener("keydown",this.#t)})}#s(e){let i=this.activeid;this.activeid=e.id,this.activeid!==i&&this.$emit("change",{activeid:this.activeid})}#a(){if(this.tabs.length===0){this.activetab=null,this.hasPanels=this.panels.length>0;return}let e=this.#c(),i=this.tabs[e]??null;this.activetab=i;let o=Math.min(this.tabs.length,this.panels.length);if(this.tabs.forEach((r,n)=>{r.id||(r.id=`violet-tab-${++Kf}`),r.slot!=="tab"&&(r.slot="tab"),r.setAttribute("role","tab");let s=n<o?this.panels[n]:null;s&&!s.id&&(s.id=`violet-tab-panel-${++Kf}`),s&&s.slot!=="tabpanel"&&(s.slot="tabpanel"),s&&s.setAttribute("role","tabpanel");let a=n===e,l=this.#h(r),d=a&&!l;r.syncPresentation(this.#l(a),this.orientation),r.setDisabledFromTabs(this.disabled),r.setAttribute("aria-disabled",l?"true":"false"),r.setAttribute("aria-selected",a?"true":"false"),r.tabIndex=d?0:-1,s?(r.setAttribute("aria-controls",s.id),s.setAttribute("aria-labelledby",r.id),s.hidden=!a,s.tabIndex=0,s.setAttribute("data-orientation",this.orientation),s.setAttribute("data-appearance",this.appearance)):r.removeAttribute("aria-controls")}),this.panels.forEach((r,n)=>{n>=o&&(r.hidden=!0)}),i&&this.activeid!==i.id){this.activeid=i.id;return}this.hasPanels=this.panels.length>0}#c(){let e=this.tabs.findIndex(r=>r.id===this.activeid&&!this.#h(r));if(e>=0)return e;let i=this.tabs.findIndex(r=>r.getAttribute("aria-selected")==="true"&&!this.#h(r));if(i>=0)return i;let o=this.tabs.findIndex(r=>!this.#h(r));return o>=0?o:0}#l(e){return this.appearance==="mixed"?e?"mixed":"open":this.appearance}#u(e){let i=this.tabs.filter(s=>!this.#h(s));if(i.length===0)return;let r=((this.activetab?i.indexOf(this.activetab):0)+e+i.length)%i.length,n=i[r];n&&(n.focus(),this.#s(n))}#d(e){let i=this.tabs.filter(r=>!this.#h(r));if(i.length===0)return;let o=e==="start"?i[0]:i[i.length-1];o&&(o.focus(),this.#s(o))}#h(e){return this.disabled||e.disabled}#p(){return getComputedStyle(this).direction==="rtl"}};ja([f],at.prototype,"tabs",void 0);ja([f],at.prototype,"panels",void 0);ja([f],at.prototype,"hasPanels",void 0);c(at.prototype,"appearance");c({mode:"boolean"})(at.prototype,"disabled");c(at.prototype,"orientation");c(at.prototype,"activeid");c(at.prototype,"label");var Gf={name:"violet-tabs",template:jw,styles:Hw};var Uf={working:"Working",input_required:"Needs input",completed:"Completed",failed:"Failed",cancelled:"Cancelled"},Kw=g`
    ${$}

:host{
display:block;
min-inline-size:0;
color:var(--_text-primary);
--_task-marker-size:20px;
--_task-success:var(--violet-color-state-success-text,#2c5e4b);
--_task-warning:var(--violet-color-state-warning-text,#92400e);
--_task-danger:var(--violet-color-state-danger-text,#c42a1a);
}

:host([hidden]){
display:none;
}

.frame{
display:flex;
flex-wrap:wrap;
align-items:flex-start;
gap:var(--_space-sm);
}

.marker{
flex:none;
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_task-marker-size);
block-size:var(--_body-line);
color:var(--_text-secondary);
--violet-icon-size:16px;
}

.frame[data-state="completed"] .marker{
color:var(--_task-success);
}

.frame[data-state="input_required"] .marker{
color:var(--_task-warning);
}

.frame[data-state="failed"] .marker{
color:var(--_task-danger);
}

.status{
flex:1 1 12rem;
display:grid;
min-inline-size:0;
font-size:var(--_body-size);
line-height:var(--_body-line);
overflow-wrap:anywhere;
}

.heading{
font-weight:600;
}

.state{
font-weight:500;
}

.message{
font-size:var(--_caption-size);
line-height:var(--_caption-line);
color:var(--_text-secondary);
}

[hidden]{
display:none;
}

.status:focus-visible{
outline:2px solid var(--_focus-ring);
outline-offset:2px;
border-radius:var(--_radius-sm);
}

.actions{
display:flex;
flex-wrap:wrap;
gap:var(--_space-sm);
margin-inline-start:auto;
}
`,Gw=u`
    <div class="frame" part="frame" data-state="${t=>t.current}">
        <span class="marker" part="marker" aria-hidden="true">
            ${t=>t.marker}
        </span>
        <div class="status" part="status" role="status" tabindex="-1">
            ${v(t=>!!t.heading,u`<span class="heading" part="heading">${t=>t.heading}</span>`)}
            <span class="state" part="state">${t=>Uf[t.current]}</span>
            <span class="message" part="message" ?hidden="${t=>!t.message}">${t=>t.message}</span>
        </div>
        ${v(t=>t.current==="input_required"||t.canCancel,u`
            <div class="actions" part="actions">
                ${v(t=>t.current==="input_required",u`<violet-button
                      part="respond-button"
                      appearance="primary"
                      @click="${t=>t.handleRespond()}"
                  >${t=>t.respondLabel}</violet-button>`)}
                ${v(t=>t.canCancel,u`<violet-button
                      part="cancel-button"
                      appearance="secondary"
                      @click="${t=>t.handleCancel()}"
                  >${t=>t.cancelLabel}</violet-button>`)}
            </div>
          `)}
    </div>
`,Uw=u`<violet-spinner size="sm" decorative></violet-spinner>`,Yw={input_required:u`<violet-icon icon="system/warning" decorative></violet-icon>`,completed:u`<violet-icon icon="system/checkmark" decorative></violet-icon>`,failed:u`<violet-icon icon="system/dismiss" decorative></violet-icon>`,cancelled:u`<violet-icon icon="system/stop" decorative></violet-icon>`},Wt=class extends b{constructor(){super(),this.state="working",this.heading="",this.message="",this.cancellable=!1,this.cancelLabel="Cancel",this.respondLabel="Provide input"}get current(){return Object.hasOwn(Uf,this.state)?this.state:"working"}get canCancel(){return this.cancellable&&(this.current==="working"||this.current==="input_required")}get marker(){let e=this.current;return e==="working"?Uw:Yw[e]}handleRespond(){this.current==="input_required"&&this.$emit("respond")}handleCancel(){this.canCancel&&this.$emit("task-cancel")}stateChanged(){this.keepFocus()}cancellableChanged(){this.keepFocus()}keepFocus(){let e=this.shadowRoot,i=e?.activeElement,o=i?.getAttribute("part");!e||!i||o!=="respond-button"&&o!=="cancel-button"||V.enqueue(()=>V.enqueue(()=>{let r=document.activeElement;if(i.isConnected||r&&r!==document.body)return;(e.querySelector('[part="respond-button"], [part="cancel-button"]')??e.querySelector('[part="status"]'))?.focus()}))}};c(Wt.prototype,"state");c(Wt.prototype,"heading");c(Wt.prototype,"message");c({mode:"boolean"})(Wt.prototype,"cancellable");c({attribute:"cancel-label"})(Wt.prototype,"cancelLabel");c({attribute:"respond-label"})(Wt.prototype,"respondLabel");var Yf={name:"violet-task-status",template:Gw,styles:Kw};No();var Qf=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Xf=0,Xw=g`
    ${$}

:host{
display:inline-block;
position:relative;

--_tip-border-width:var(--violet-teaching-tip-border-width,var(--_card-border-width,1px));
--_tip-padding:var(--violet-teaching-tip-padding,var(--_space-md));
--_tip-max-width:var(--violet-teaching-tip-max-width,320px);
--_tip-radius:var(--violet-teaching-tip-radius,var(--_radius-lg));
--_tip-gap:var(--violet-teaching-tip-gap,var(--_space-sm));
--_tip-background:var(--violet-teaching-tip-background,var(--_surface-card));
--_tip-shadow:var(--violet-teaching-tip-shadow,var(--_shadow-floating));
--_tip-border-color:var(--violet-teaching-tip-border-color,var(--_border-subtle));
}

.anchor{
display:inline-block;
}

.tip{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;
padding:0;
border:var(--_tip-border-width) solid var(--_tip-border-color);
border-radius:var(--_tip-radius);
background:var(--_tip-background);
box-shadow:var(--_tip-shadow);
color:inherit;
font-family:inherit;
max-inline-size:var(--_tip-max-width);
inline-size:var(--_tip-max-width);
z-index:var(--_layer-popover);

opacity:0;
transform:scale(0.96);
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard),
display var(--_duration-fast) var(--_easing-standard) allow-discrete,
overlay var(--_duration-fast) var(--_easing-standard) allow-discrete;
}

.tip:popover-open{
opacity:1;
transform:scale(1);

@starting-style{
opacity:0;
transform:scale(0.96);
}
}

@supports (anchor-name:--violet-anchor) and (position-area:block-end center) and (position-try-fallbacks:flip-block){
:host([positioning="above"]) .tip{
position-area:block-start center;
margin-block-end:var(--_tip-gap);
position-try-fallbacks:flip-block;
}

:host([positioning="below"]) .tip,
:host(:not([positioning])) .tip{
position-area:block-end center;
margin-block-start:var(--_tip-gap);
position-try-fallbacks:flip-block;
}

:host([positioning="before"]) .tip{
position-area:center left;
margin-inline-end:var(--_tip-gap);
position-try-fallbacks:flip-inline;
}

:host([positioning="after"]) .tip{
position-area:center right;
margin-inline-start:var(--_tip-gap);
position-try-fallbacks:flip-inline;
}
}

.header{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:var(--_tip-padding);
padding-block-end:0;
}

.header[hidden]{
display:none;
}

.title{
flex:1;
font-weight:600;
font-size:13px;
min-inline-size:0;
}

.close-button{
flex-shrink:0;
margin-inline-start:auto;
}

.body{
padding:var(--_tip-padding);
font-size:12px;
line-height:16px;
}

.footer{
display:flex;
align-items:center;
gap:var(--_space-sm);
padding:var(--_tip-padding);
padding-block-start:0;
}

.footer[hidden]{
display:none;
}

.step-indicator{
font-size:11px;
color:var(--_text-secondary);
margin-inline-end:auto;
}

.step-indicator[hidden]{
display:none;
}

@media (forced-colors:active){
.tip{
forced-color-adjust:none;
border:var(--_tip-border-width) solid ButtonText;
background:Canvas;
box-shadow:none;
}
}
`,Qw=u`
    <span class="anchor" part="anchor">
        <slot @slotchange="${t=>t.handleSlotChange()}"></slot>
    </span>
    <div
        class="tip"
        part="tip"
        id="${t=>t.tipId}"
        role="dialog"
        aria-labelledby="${t=>t.hasTitle?t.titleId:void 0}"
        aria-label="${t=>t.hasTitle?void 0:"Teaching tip"}"
        popover="auto"
    >
        <div class="header" part="header" ?hidden="${t=>!t.hasTitle&&t.noCloseButton}">
            <span class="title" part="title" id="${t=>t.titleId}">
                <slot name="title" @slotchange="${t=>t.handleTitleSlotChange()}"></slot>
            </span>
            <violet-icon-button
                class="close-button"
                part="close-button"
                ?hidden="${t=>t.noCloseButton}"
                appearance="quiet"
                label="Dismiss tip"
                @click="${t=>t.handleCloseClick()}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
        <div class="body" part="body">
            <slot name="body">${t=>t.content}</slot>
        </div>
        <div class="footer" part="footer" ?hidden="${t=>!t.hasFooter&&!t.totalSteps}">
            <span
                class="step-indicator"
                part="step-indicator"
                ?hidden="${t=>!t.totalSteps}"
            >${t=>t.totalSteps?`${t.currentStep} of ${t.totalSteps}`:""}</span>
            <slot name="footer" @slotchange="${t=>t.handleFooterSlotChange()}"></slot>
        </div>
    </div>
`,Ye=class extends b{#e=null;#t=null;#o=!1;#i=new Nt;#r=void 0;constructor(){super(),this.hasTitle=!1,this.hasFooter=!1,this.content="",this.positioning="below",this.open=!1,this.noCloseButton=!1,this.currentStep=0,this.totalSteps=0;let e=Xf;Xf+=1,this.tipId=`violet-teaching-tip-${e}`,this.titleId=`violet-teaching-tip-title-${e}`,this.anchorName=Lt("violet-teaching-tip",e)}get#n(){return this.shadowRoot?.querySelector(".tip")??null}get#s(){return this.shadowRoot?.querySelector(".anchor")??null}get#a(){return this.#t??this.#s}show(){this.open=!0}hide(){this.open=!1}handleCloseClick(){this.open&&this.#n?.matches(":popover-open")&&(this.#r="close-button"),this.hide()}connectedCallback(){super.connectedCallback();let e=this.#n;e&&e.addEventListener("toggle",this.#c),this.#d(),this.#l(),this.#p(),this.open&&(this.#r=null,this.#m())}disconnectedCallback(){super.disconnectedCallback();let e=this.#n;e&&e.removeEventListener("toggle",this.#c),this.#i.stop(e),this.#h(),this.#r=void 0}openChanged(){if(!this.$fastController.isConnected)return;let e=this.#n?.matches(":popover-open")??!1;this.#r===void 0&&e!==this.open&&(this.#r=null),this.open?this.#m():this.#v(),this.#p()}positioningChanged(){this.open&&this.#i.update()}anchorChanged(){this.$fastController.isConnected&&(this.#h(),this.#d(),this.#l(),this.#o?this.#p():this.handleSlotChange(),this.open&&this.#u())}handleSlotChange(){if(this.#o)return;let i=this.shadowRoot?.querySelector("slot:not([name])")?.assignedElements({flatten:!0})??[];this.#e instanceof HTMLElement&&this.#f(this.#e),this.#e=i[0]??null,this.#p()}handleTitleSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="title"]');this.hasTitle=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}handleFooterSlotChange(){let e=this.shadowRoot?.querySelector('slot[name="footer"]');this.hasFooter=(e?.assignedNodes({flatten:!0})??[]).some(i=>i.nodeType===Node.TEXT_NODE?!!i.textContent?.trim():!0)}#c=e=>{let i=e;if(i.oldState===i.newState){this.open=i.newState==="open",this.#r=void 0;return}let o=i.newState==="open";this.#r===void 0&&(this.#r=o?null:"light-dismiss"),this.open=o,o?(this.#l(),this.#u()):this.#i.stop(this.#n),this.#p();let r=this.#r;this.#r=void 0,this.$emit("open-change",r?{open:o,reason:r}:{open:o}),!o&&r&&this.$emit("dismiss")};#l(){Bt(this.#s,this.#t,this.#n,this.anchorName)}#u(){this.#i.start(()=>this.#a,()=>this.#n,()=>[this.positioning,"below","center",getComputedStyle(this).getPropertyValue("--_tip-gap"),this,8],!!this.#t)}#d(){if(!this.anchor)return;let e=document.getElementById(this.anchor);e instanceof HTMLElement&&(this.#e instanceof HTMLElement&&this.#e!==e&&this.#f(this.#e),this.#t=e,this.#e=e,this.#o=!0)}#h(){!this.#o||!this.#t||(this.#f(this.#t),this.#e===this.#t&&(this.#e=null),this.#t=null,this.#o=!1)}#p(){if(!(this.#e instanceof HTMLElement))return;this.#e.setAttribute("aria-haspopup","dialog"),this.#e.setAttribute("aria-expanded",String(this.open));let e=this.shadowRoot;e&&"referenceTarget"in ShadowRoot.prototype?(e.referenceTarget=this.tipId,this.id||(this.id=`${this.tipId}-host`),this.#e.setAttribute("aria-controls",this.id)):this.#e.removeAttribute("aria-controls")}#f(e){e.removeAttribute("aria-haspopup"),e.removeAttribute("aria-expanded"),e.removeAttribute("aria-controls")}#m(){let e=this.#n;if(e){try{e.showPopover()}catch{e.toggleAttribute("popover-open",!0),e.style.display="block"}this.#l(),this.#u()}}#v(){let e=this.#n;if(e){this.#i.stop(e);try{e.hidePopover()}catch{e.removeAttribute("popover-open"),e.style.display=""}}}};Qf([f],Ye.prototype,"hasTitle",void 0);Qf([f],Ye.prototype,"hasFooter",void 0);c(Ye.prototype,"content");c(Ye.prototype,"positioning");c({mode:"boolean"})(Ye.prototype,"open");c(Ye.prototype,"anchor");c({attribute:"no-close-button",mode:"boolean"})(Ye.prototype,"noCloseButton");c({attribute:"current-step",converter:{fromView:t=>Number.parseInt(t,10)||0,toView:t=>String(t)}})(Ye.prototype,"currentStep");c({attribute:"total-steps",converter:{fromView:t=>Number.parseInt(t,10)||0,toView:t=>String(t)}})(Ye.prototype,"totalSteps");var Zf={name:"violet-teaching-tip",template:Qw,styles:Xw};var Zw=g`
    ${$}

:host{
display:inline;
--_text-font-size:var(--_body-size);
--_text-line-height:var(--_body-line);
--_text-font-weight:var(--violet-type-body-weight,400);
--_text-color:var(--_text-primary);
}

:host([variant="label"]){
--_text-font-size:var(--violet-type-label-size,13px);
--_text-line-height:var(--violet-type-label-line,16px);
--_text-font-weight:var(--violet-type-label-weight,500);
}

:host([variant="caption"]){
--_text-font-size:var(--_caption-size);
--_text-line-height:var(--_caption-line);
--_text-font-weight:var(--violet-type-caption-weight,400);
}

:host([variant="title-sm"]){
--_text-font-size:var(--violet-type-heading-section-size,18px);
--_text-line-height:var(--violet-type-heading-section-line,24px);
--_text-font-weight:var(--violet-type-heading-section-weight,600);
}

:host([variant="title-md"]){
--_text-font-size:var(--violet-type-heading-page-size,24px);
--_text-line-height:var(--violet-type-heading-page-line,32px);
--_text-font-weight:var(--violet-type-heading-page-weight,600);
}

:host([tone="secondary"]){
--_text-color:var(--_text-secondary);
}

:host([tone="muted"]){
--_text-color:var(--_text-muted);
}

:host([tone="success"]){
--_text-color:var(--violet-color-state-success-text);
}

:host([tone="warning"]){
--_text-color:var(--violet-color-state-warning-text);
}

:host([tone="danger"]){
--_text-color:var(--violet-color-state-danger-text);
}

.root{
margin:0;
color:var(--_text-color);
font-family:inherit;
font-size:var(--_text-font-size);
font-weight:var(--_text-font-weight);
line-height:var(--_text-line-height);
letter-spacing:normal;
}


:host([variant="title-sm"]) .root,
:host([variant="title-md"]) .root{
font-family:var(--violet-font-family-heading,var(--violet-font-family,var(--violet-font-family-body)));
letter-spacing:-0.01em;
}

.root.truncate{
display:block;
overflow:hidden;
text-overflow:ellipsis;
white-space:nowrap;
}

.inline{
display:inline;
}

.block{
display:block;
}
`,ci=t=>`root ${t.as==="span"||t.as==="small"||t.as==="strong"||t.as==="label"?"inline":"block"}${t.truncate?" truncate":""}`,Jw=u`
    ${v(t=>t.as==="p",u`<p class="${ci}"><slot></slot></p>`)}
    ${v(t=>t.as==="small",u`<small class="${ci}"><slot></slot></small>`)}
    ${v(t=>t.as==="strong",u`<strong class="${ci}"><slot></slot></strong>`)}
    ${v(t=>t.as==="label",u`<label class="${ci}"><slot></slot></label>`)}
    ${v(t=>t.as==="h1",u`<h1 class="${ci}"><slot></slot></h1>`)}
    ${v(t=>t.as==="h2",u`<h2 class="${ci}"><slot></slot></h2>`)}
    ${v(t=>t.as==="h3",u`<h3 class="${ci}"><slot></slot></h3>`)}
    ${v(t=>t.as==="h4",u`<h4 class="${ci}"><slot></slot></h4>`)}
    ${v(t=>t.as==="span",u`<span class="${ci}"><slot></slot></span>`)}
`,Ii=class extends b{constructor(){super(),this.as="span",this.variant="body",this.tone="default",this.truncate=!1}};c(Ii.prototype,"as");c(Ii.prototype,"variant");c(Ii.prototype,"tone");c({mode:"boolean"})(Ii.prototype,"truncate");var Jf={name:"violet-text",template:Jw,styles:Zw,shadowOptions:{delegatesFocus:!0}};var e0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},t0={fromView(t){let e=Number(t);return Number.isFinite(e)&&e>0?e:4},toView(t){return String(t)}},i0={fromView(t){if(t==null||t==="")return null;let e=Number(t);return Number.isInteger(e)&&e>=0?e:null},toView(t){return t==null?null:String(t)}},o0=g`
    ${O}

:host{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
--_space-layout-sm:var(--violet-space-layout-panel,12px);
}

.field{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-frame{
box-sizing:border-box;
display:flex;
align-items:flex-start;
inline-size:100%;
min-inline-size:0;
min-block-size:calc(var(--_target-size) * 2 + var(--_space-layout-sm));
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
padding-block:calc(var(--_target-size) * 0.25);
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
font-family:inherit;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control{
flex:1 1 auto;
min-inline-size:0;
min-block-size:calc(var(--_target-size) * 1.5);
margin:0;
padding:0;
border:0;
background:transparent;
color:var(--_field-text);
box-shadow:none;
font-family:inherit;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
resize:vertical;
}

.control::placeholder{
color:var(--_field-placeholder);
}

.control:focus{
outline:none;
}

.control-frame:hover{
box-shadow:var(--_field-shadow-hover);
}

.control-frame:focus-within{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}






:host([readonly]){
--_field-border:var(--_field-border-readonly);
--_field-placeholder:var(--_text-secondary);
}

:host([readonly]) .control-frame{
background:var(--_field-background-readonly);
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
opacity:0.5;
cursor:not-allowed;
}

:host([disabled]) .control,
:host(:disabled) .control{
cursor:not-allowed;
}

:host([invalid]) .control-frame{
border-color:var(--_danger-border);
}

slot[name="before"]{
display:inline-flex;
align-items:flex-start;
flex:0 0 auto;
color:var(--_text-muted);
padding-block-start:calc((var(--_type-body-line) - 1em) / 2);
}

::slotted([slot="before"]){
margin-inline-end:var(--_space-inline-sm);
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
margin-block-start:var(--_space-field-gap);
}

.supporting{
color:var(--_text-muted);
}

.error{
color:var(--_danger-text);
}

@media (forced-colors:active){
.control-frame{
border-color:ButtonText;
}

.control-frame:focus-within{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
border-color:GrayText;
}
}
`,r0=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <label class="label" part="label" for="${t=>t.inputId}">${t=>t.label}</label>
            `)}
        <div class="control-frame" part="control-frame">
            <slot name="before" part="before"></slot>
            <textarea
                id="${t=>t.inputId}"
                class="control"
                part="control"
                name="${t=>t.name}"
                rows="${t=>t.rows}"
                placeholder="${t=>t.placeholder}"
                maxlength="${t=>t.maxLength??void 0}"
                aria-describedby="${t=>t.displayErrorText?t.errorId:t.supportingText?t.supportingId:void 0}"
                :value="${t=>t.value??""}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?readonly="${t=>t.readonly}"
                ?required="${t=>t.required}"
                aria-invalid="${t=>t.invalid?"true":"false"}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            ></textarea>
        </div>
        ${v(t=>!t.displayErrorText&&!!t.supportingText,u`
                <p id="${t=>t.supportingId}" class="supporting" part="supporting-text">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p id="${t=>t.errorId}" class="error" part="error-message" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,em=0,Ce=class extends b{static{this.formAssociated=!0}#e;#t;#o;get displayErrorText(){return this._displayErrorText}constructor(){super(),this.#t=!1,this._displayErrorText="",this.#e=this.attachInternals(),em+=1,this.inputId=`violet-text-area-${em}`,this.supportingId=`${this.inputId}-supporting`,this.errorId=`${this.inputId}-error`,this.label="",this.placeholder="",this.value="",this.supportingText="",this.errorText="",this.maxLength=null,this.rows=4,this.disabled=!1,this.readonly=!1,this.invalid=!1,this.name="",this.required=!1,this.#o=""}connectedCallback(){super.connectedCallback(),this.#o=this.getAttribute("value")??this.value??"",this.#n(),this.#i()}handleInput(e){e.stopPropagation();let i=e.currentTarget;this.value=i?.value??"",this.$emit("input",{value:this.value})}handleCommit(e){let i=e.currentTarget;this.value=i?.value??"",this.$emit("change",{value:this.value})}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#o,this.#n(),this.#i()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}valueChanged(){this.#n(),this.#i()}disabledChanged(){this.#n(),this.#i()}invalidChanged(){this.#n(),this.#i()}errorTextChanged(){this.#n(),this.#i()}readonlyChanged(){this.#n(),this.#i()}requiredChanged(){this.#n(),this.#i()}#i(){this.#t||!this.$fastController.isConnected||(this.#t=!0,V.enqueue(()=>{V.enqueue(()=>{this.#t=!1,this.#n()})}))}#r(e){this._displayErrorText!==e&&(this._displayErrorText=e)}#n(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector("textarea"),i=this.value??"";if(this.#e.ariaInvalid=this.invalid?"true":"false",this.#e.setFormValue(this.effectiveDisabled?null:i),this.effectiveDisabled||this.readonly){this.#r(""),this.#e.setValidity({});return}if(this.invalid){let o=(this.errorText??"").trim();this.#r(o||e?.validationMessage||""),this.#e.setValidity({customError:!0},o||"Please correct this field.",e??void 0);return}if(this.#r(""),this.required&&!i.trim()){this.#e.setValidity({valueMissing:!0},"Please fill out this field.",e??void 0);return}this.#e.setValidity({})}};e0([f],Ce.prototype,"_displayErrorText",void 0);c(Ce.prototype,"label");c(Ce.prototype,"placeholder");c({mode:"fromView"})(Ce.prototype,"value");c({attribute:"supporting-text"})(Ce.prototype,"supportingText");c({attribute:"error-text"})(Ce.prototype,"errorText");c({attribute:"maxlength",converter:i0})(Ce.prototype,"maxLength");c({converter:t0})(Ce.prototype,"rows");c({mode:"boolean"})(Ce.prototype,"disabled");Y(Ce.prototype);c({mode:"boolean"})(Ce.prototype,"readonly");c({mode:"boolean"})(Ce.prototype,"invalid");c(Ce.prototype,"name");c({mode:"boolean"})(Ce.prototype,"required");var tm={name:"violet-text-area",template:r0,styles:o0,shadowOptions:{delegatesFocus:!0}};var n0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},s0=g`
    ${O}

:host{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
}

.field{
display:grid;
grid-template-columns:minmax(0,1fr);
min-inline-size:0;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-frame{
box-sizing:border-box;
display:flex;
align-items:center;
inline-size:100%;
min-inline-size:0;
block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
padding-block:0;
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
font-family:inherit;
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control{
flex:1 1 auto;
min-inline-size:0;
border:0;
background:transparent;
color:var(--_field-text);
box-shadow:none;
font-family:inherit;
font-size:var(--_control-body-size);
line-height:1;
}

.control::placeholder{
color:var(--_field-placeholder);
}

.control:focus{
outline:none;
}

.control-frame:hover{
box-shadow:var(--_field-shadow-hover);
}

.control-frame:focus-within{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}






:host([readonly]){
--_field-border:var(--_field-border-readonly);
--_field-placeholder:var(--_text-secondary);
}

:host([readonly]) .control-frame{
background:var(--_field-background-readonly);
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
opacity:0.5;
cursor:not-allowed;
}

:host([disabled]) .control,
:host(:disabled) .control{
cursor:not-allowed;
}

:host([invalid]) .control-frame{
border-color:var(--_danger-border);
}

slot[name="before"]{
display:inline-flex;
align-items:center;
flex:0 0 auto;
color:var(--_text-muted);
}

::slotted([slot="before"]){
margin-inline-end:var(--_space-inline-sm);
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
margin-block-start:var(--_space-field-gap);
}

.supporting{
color:var(--_text-muted);
}

.error{
color:var(--_danger-text);
}

@media (forced-colors:active){
.control-frame{
border-color:ButtonText;
}

.control-frame:focus-within{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
border-color:GrayText;
}
}
`,a0=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <label class="label" part="label" for="${t=>t.inputId}">${t=>t.label}</label>
            `)}
        <div class="control-frame" part="control-frame">
            <slot name="before" part="before"></slot>
            <input
                id="${t=>t.inputId}"
                class="control"
                part="control"
                name="${t=>t.name}"
                type="${t=>t.type}"
                min="${t=>t.min}"
                max="${t=>t.max}"
                step="${t=>t.step}"
                minlength="${t=>t.minLength}"
                maxlength="${t=>t.maxLength}"
                pattern="${t=>t.pattern||null}"
                autocomplete="${t=>t.autocomplete}"
                inputmode="${t=>t.inputMode||null}"
                placeholder="${t=>t.placeholder}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?readonly="${t=>t.readonly}"
                ?required="${t=>t.required}"
                aria-label="${t=>t.label||t.getAttribute("aria-label")||""}"
                aria-invalid="${t=>t.invalid?"true":"false"}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            />
        </div>
        ${v(t=>!t.displayErrorText&&!!t.supportingText,u`
                <p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>
            `)}
    </div>
`,im=0,ee=class extends b{static{this.formAssociated=!0}#e;#t;#o;#i;#r;get displayErrorText(){return this._displayErrorText}constructor(){super(),this.#t=new MutationObserver(()=>this.#a()),this.#o=()=>this.#c(),this.#i=!1,this._displayErrorText="",this.#e=this.attachInternals(),im+=1,this.inputId=`violet-text-field-${im}`,this.supportingId=`${this.inputId}-supporting`,this.errorId=`${this.inputId}-error`,this.label="",this.placeholder="",this.value="",this.type="text",this.supportingText="",this.errorText="",this.disabled=!1,this.readonly=!1,this.invalid=!1,this.name="",this.required=!1,this.#r=""}connectedCallback(){super.connectedCallback(),this.#n(),this.#r=this.getAttribute("value")??this.value??"",this.#l(),this.#c(),this.#t.observe(this,{attributes:!0,attributeFilter:["aria-describedby"]}),this.addEventListener("focusin",this.#o),this.#a()}disconnectedCallback(){super.disconnectedCallback(),this.#t.disconnect(),this.removeEventListener("focusin",this.#o)}handleInput(e){e.stopPropagation();let i=e.currentTarget;this.value=i?.value??"",this.#l(),this.$emit("input",{value:this.value})}handleCommit(e){let i=e.currentTarget;this.value=i?.value??"",this.#l(),this.$emit("change",{value:this.value})}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#r,this.#n(!0),this.#l()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}valueChanged(){this.#n(),this.#l(),this.#a()}#n(e=!1){let i=this.shadowRoot?.querySelector("input.control"),o=this.value??"";i&&(e||i.value!==o)&&(i.value=o)}typeChanged(){this.#a()}minChanged(){this.#a()}maxChanged(){this.#a()}stepChanged(){this.#a()}minLengthChanged(){this.#a()}maxLengthChanged(){this.#a()}patternChanged(){this.#a()}supportingTextChanged(){this.#a()}errorTextChanged(){this.#l(),this.#a()}#s(e){this._displayErrorText!==e&&(this._displayErrorText=e,this.$fastController.isConnected&&V.enqueue(()=>{V.enqueue(()=>{this.#c()})}))}disabledChanged(){this.#l(),this.#a()}invalidChanged(){this.#l(),this.#a()}readonlyChanged(){this.#l(),this.#a()}requiredChanged(){this.#l(),this.#a()}#a(){this.#i||!this.$fastController.isConnected||(this.#i=!0,V.enqueue(()=>{V.enqueue(()=>{this.#i=!1,this.#l(),this.#c()})}))}#c(){let e=this.shadowRoot?.querySelector("input");if(!e)return;let i=[],o=this.getRootNode(),r=(this.getAttribute("aria-describedby")??"").split(/\s+/).filter(Boolean);for(let d of r){let h=o.getElementById?.(d)??null;h&&!i.includes(h)&&i.push(h)}let n=this.displayErrorText?this.shadowRoot?.getElementById(this.errorId)??null:null,s=n?null:this.shadowRoot?.getElementById(this.supportingId)??null,a=n??s;if(a&&i.push(a),"ariaDescribedByElements"in e){e.removeAttribute("aria-describedby"),e.ariaDescribedByElements=i.length?i:null;return}a?e.setAttribute("aria-describedby",a.id):e.removeAttribute("aria-describedby")}#l(){if(!this.$fastController.isConnected)return;let e=this.shadowRoot?.querySelector("input"),i=this.value??"";if(this.#e.ariaInvalid=this.invalid?"true":"false",this.#e.setFormValue(this.effectiveDisabled?null:i),this.effectiveDisabled||this.readonly){this.#s(""),this.#e.setValidity({});return}if(this.invalid){let l=(this.errorText??"").trim();this.#s(l||e?.validationMessage||""),this.#e.setValidity({customError:!0},l||"Please correct this field.",e??void 0);return}if(this.#s(""),this.required&&!i.trim()){this.#e.setValidity({valueMissing:!0},"Please fill out this field.",e??void 0);return}if(!e){this.#e.setValidity({});return}let o=e.validity,r=i.length,n=o.tooShort||this.minLength!=null&&r>0&&r<this.minLength,s=o.tooLong||this.maxLength!=null&&r>this.maxLength;if(o.valid&&!n&&!s){this.#e.setValidity({});return}let a=e.validationMessage;!a&&n?a=`Please lengthen this text to ${this.minLength} characters or more.`:!a&&s&&(a=`Please shorten this text to ${this.maxLength} characters or less.`),this.#e.setValidity({valueMissing:o.valueMissing,typeMismatch:o.typeMismatch,patternMismatch:o.patternMismatch,tooLong:s,tooShort:n,rangeUnderflow:o.rangeUnderflow,rangeOverflow:o.rangeOverflow,stepMismatch:o.stepMismatch,badInput:o.badInput,customError:o.customError},a,e)}};n0([f],ee.prototype,"_displayErrorText",void 0);c(ee.prototype,"label");c(ee.prototype,"placeholder");c({mode:"fromView"})(ee.prototype,"value");c(ee.prototype,"type");c(ee.prototype,"min");c(ee.prototype,"max");c(ee.prototype,"step");c({attribute:"minlength",converter:Xr})(ee.prototype,"minLength");c({attribute:"maxlength",converter:Xr})(ee.prototype,"maxLength");c(ee.prototype,"pattern");c(ee.prototype,"autocomplete");c({attribute:"inputmode"})(ee.prototype,"inputMode");c({attribute:"supporting-text"})(ee.prototype,"supportingText");c({attribute:"error-text"})(ee.prototype,"errorText");c({mode:"boolean"})(ee.prototype,"disabled");Y(ee.prototype);c({mode:"boolean"})(ee.prototype,"readonly");c({mode:"boolean"})(ee.prototype,"invalid");c(ee.prototype,"name");c({mode:"boolean"})(ee.prototype,"required");var om={name:"violet-text-field",template:a0,styles:s0,shadowOptions:{delegatesFocus:!0}};is();function os(t){return t?.nodeType===11&&"host"in t}function lm(t){return t?.nodeType===9}Ka();is();var Ko=null,Ua,Ga,ns=new WeakMap,Wo=new Set,mm=new WeakMap,pm=new WeakMap;function Ya(){return Ko?.presets??Wa}function vm(){return Ko?.defaultPreset??Lr}function gm(){return Ko!==null?Ko.cssText:Ua===void 0?(Xa().catch(t=>{console.error("violet-theme: the built-in theme failed to load; the next install retries",t)}),""):Ua}function Xa(){return Ga??=(async()=>{await Promise.resolve();let e;try{e=(await fm())?.violetThemeCssText}catch(i){if(!(i instanceof ReferenceError))throw i}if(e===void 0){await new Promise(o=>setTimeout(o,0));let i=await fm();if(i?.violetThemeCssText===void 0)throw new TypeError("violet-theme: built-in theme module did not export violetThemeCssText");e=i.violetThemeCssText}return Ua=e,Ko===null&&wm(),e})().catch(e=>{throw Ga=void 0,e}),Ga}var fm=()=>Promise.resolve().then(()=>(hm(),um));function bm(t){let e;if(lm(t))e=t;else if(os(t))e=t.ownerDocument;else throw new TypeError("violet-theme: the target must be a Document or a ShadowRoot");if(e.defaultView===null)throw new TypeError("violet-theme: this document has no window; a constructed stylesheet cannot be adopted into it");return e}function ym(t,e){pm.get(t)!==e&&(t.replaceSync(e),pm.set(t,e))}function g0(){for(let t of Wo)t.deref()===void 0&&Wo.delete(t)}function xm(t){let e=bm(t),i=ns.get(e),o=i??new e.defaultView.CSSStyleSheet;return ym(o,gm()),t.adoptedStyleSheets.includes(o)||(t.adoptedStyleSheets=[...t.adoptedStyleSheets,o]),i===void 0&&(ns.set(e,o),mm.set(o,e),g0(),Wo.add(new WeakRef(o))),o}function wm(){let t=gm();for(let e of Wo){let i=e.deref();if(i===void 0){Wo.delete(e);continue}try{ym(i,t)}catch(o){console.error("violet-theme: a runtime sheet could not be rewritten and is no longer updated",o),Wo.delete(e);let r=mm.get(i);r!==void 0&&ns.get(r)===i&&ns.delete(r)}}}function ss(t=document){return xm(t)}function _m(t,e=document){let i=ts(t);return bm(e),Ko={cssText:i,presets:Object.keys(t.presets),defaultPreset:t.defaultPreset},wm(),xm(e)}function as(){return Ya()}function Qa(){return vm()}function ls(t){return typeof t=="string"&&Ya().includes(t)}function Cm(t){if(t==null||t==="")return vm();if(ls(t))return t;throw new RangeError(`Unknown Violet theme preset '${t}'; the installed presets are ${Ya().join(", ")}`)}function km(t,e){let i=Cm(e);return t.setAttribute(Zi,""),t.setAttribute(qo,i),t}var b0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},y0=g`
:host{
display:contents;
}
`,x0=u`
    <slot></slot>
`,Br=class extends b{connectedCallback(){super.connectedCallback();let e=this.getRootNode();ss(os(e)?e:this.ownerDocument),this.setAttribute(Zi,""),this.applyPreset()}presetChanged(){this.$fastController.isConnected&&this.applyPreset()}applyPreset(){let e=this.getAttribute("preset")||this.preset||Qa();ls(e)||console.warn(`violet-theme: the preset '${e}' is not in the installed theme set (${as().join(", ")})`),this.setAttribute(qo,e)}};b0([c],Br.prototype,"preset",void 0);var Sm={name:"violet-theme",template:x0,styles:y0};var zm=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},cs=0,w0=g`
    ${O}

:host{
display:grid;
}

:host([size="compact"]){
--violet-target-size:var(--_target-size-compact);
--violet-control-label-size:var(--_type-label-size-compact);
--violet-control-body-size:var(--_type-body-size-compact);
--violet-control-caption-size:var(--_type-caption-size-compact);
}

:host([size="natural"]){
--violet-target-size:var(--_target-size-natural);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

:host([size="comfortable"]){
--violet-target-size:var(--_target-size-comfortable);
--violet-control-label-size:var(--_type-label-size);
--violet-control-body-size:var(--_type-body-size);
--violet-control-caption-size:var(--_type-caption-size);
}

.field{
display:grid;
gap:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.control-frame{
box-sizing:border-box;
display:flex;
align-items:center;
gap:var(--_space-inline-sm);
inline-size:100%;
block-size:var(--_target-size);
min-block-size:var(--_target-size);
padding-inline:max(var(--_space-inline-md),calc(var(--_target-size) * 0.375));
border:1px solid var(--_border-subtle);
border-radius:var(--_radius-md);
background:var(--_field-background);
color:var(--_field-text);
box-shadow:var(--_field-shadow);
transition:
border-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-base) var(--_easing-standard);
}

.control-frame:hover{
box-shadow:var(--_field-shadow-hover);
}

.control-frame:focus-within{
border-color:var(--_field-border-focus);
box-shadow:var(--_field-shadow-focus);
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
opacity:0.5;
cursor:not-allowed;
}

:host([invalid]) .control-frame{
border-color:var(--_danger-border);
}

.input{
appearance:none;
-webkit-appearance:none;
flex:1 1 auto;
min-inline-size:0;
border:0;
background:transparent;
color:inherit;
font:inherit;
font-size:var(--_control-body-size);
line-height:1;
outline:none;
}

.input::-webkit-calendar-picker-indicator,
.input::-webkit-clear-button,
.input::-webkit-inner-spin-button{
display:none;
opacity:0;
pointer-events:none;
}

.input::-webkit-date-and-time-value{
min-block-size:auto;
padding:0;
text-align:start;
}

.icon{
display:inline-grid;
place-items:center;
color:var(--_text-muted);
pointer-events:none;
}

.icon violet-icon{
--violet-icon-size:max(0.9rem,calc(var(--_target-size) * 0.33));
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-field-gap);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-field-gap);
}

@media (forced-colors:active){
.control-frame{
border-color:ButtonText;
}

.control-frame:focus-within{
outline:2px solid Highlight;
outline-offset:1px;
}

:host([disabled]) .control-frame,
:host(:disabled) .control-frame{
border-color:GrayText;
}
}
`,_0=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`<label class="label" part="label" for="${t=>t.inputId}">${t=>t.label}</label>`)}
        <div class="control-frame" part="control-frame">
            <input
                id="${t=>t.inputId}"
                class="input"
                part="input"
                type="time"
                name="${t=>t.name}"
                min="${t=>t.min}"
                max="${t=>t.max}"
                step="${t=>t.stepValue}"
                ?disabled="${t=>t.effectiveDisabled}"
                ?required="${t=>t.required}"
                aria-describedby="${t=>t.describedBy||null}"
                aria-invalid="${t=>!t.effectiveDisabled&&t.invalid?"true":"false"}"
                @input="${(t,e)=>t.handleInput(e.event)}"
                @change="${(t,e)=>t.handleCommit(e.event)}"
            />
            <span class="icon" aria-hidden="true">
                <violet-icon icon="system/clock" decorative></violet-icon>
            </span>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`<p class="supporting" part="supporting-text" id="${t=>t.supportingId}">${t=>t.supportingText}</p>`)}
        ${v(t=>!!t.displayErrorText,u`<p class="error" part="error-message" id="${t=>t.errorId}" role="alert">${t=>t.displayErrorText}</p>`)}
    </div>
`,xe=class extends b{static{this.formAssociated=!0}#e;#t;constructor(){super(),this.#t="",this.nativeValidationMessage="",this.#e=this.attachInternals(),this.validationMessageText="",this.label="",this.supportingText="",this.errorText="",this.value="",this.name="",this.min="",this.max="",this.step="60",this.required=!1,this.disabled=!1,this.invalid=!1,this.size="natural",cs+=1,this.inputId=`violet-time-picker-input-${cs}`,this.supportingId=`violet-time-picker-supporting-${cs}`,this.errorId=`violet-time-picker-error-${cs}`}connectedCallback(){super.connectedCallback(),this.#o(),this.#t=this.value,this.#i()}get form(){return this.#e.form}get validity(){return this.#e.validity}get validationMessage(){return this.#e.validationMessage}get willValidate(){return this.#e.willValidate}get describedBy(){return this.displayErrorText?this.errorId:this.supportingText?this.supportingId:""}get displayErrorText(){return Z({invalid:this.invalid,disabled:this.effectiveDisabled,errorText:this.errorText,fallbackValidationMessage:this.nativeValidationMessage})}get stepValue(){return this.step||"60"}valueChanged(){this.#o(),this.#i()}disabledChanged(){this.#i()}requiredChanged(){this.#i()}stepChanged(){this.#i()}invalidChanged(){this.#i()}errorTextChanged(){this.#i()}minChanged(){this.#i()}maxChanged(){this.#i()}handleInput(e){e.stopPropagation();let i=e.currentTarget;this.value=i?.value??"",this.#i(),this.$emit("input",{value:this.value})}handleCommit(e){let i=e.currentTarget;this.value=i?.value??"",this.#i(),this.$emit("change",{value:this.value})}formStateRestoreCallback(e){typeof e=="string"&&(this.value=e)}formResetCallback(){this.value=this.#t,this.#o(!0),this.#i()}checkValidity(){return this.#e.checkValidity()}reportValidity(){return this.#e.reportValidity()}get inputElement(){return this.shadowRoot?.querySelector('input[type="time"]')}#o(e=!1){let i=this.inputElement;i&&(e||i.value!==this.value)&&(i.value=this.value)}#i(){if(this.effectiveDisabled){this.nativeValidationMessage="",this.validationMessageText="",this.#e.setFormValue(null),this.#e.setValidity({});return}let e=this.inputElement,i=this.required&&!this.value,o=this.value?!ta(this.value):!1,r=(this.errorText??"").trim(),n=this.invalid?r||"Enter a valid time.":"",s=R=>{let P=ta(R);return P?P.hour*3600+P.minute*60+P.second:null},a=this.value&&!o?s(this.value):null,l=s(this.min),d=s(this.max),h=a!==null&&l!==null&&a<l,p=a!==null&&d!==null&&a>d,m=this.stepValue??"",_=m.toLowerCase()==="any",y=!_&&/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(m)?Number(m):Number.NaN,A=_?Number.NaN:Number.isFinite(y)&&y>0?y:60,k=a!==null?a-(l??0):0,F=a!==null&&Number.isFinite(A)&&A>0&&Math.abs(k-Math.round(k/A)*A)>1e-6,z=i?"Please choose a time.":o?"Enter a valid time.":h?`Choose a time at or after ${this.min}.`:p?`Choose a time at or before ${this.max}.`:F?"Choose a valid time increment.":"";this.nativeValidationMessage=z,this.validationMessageText=n||z,this.#e.setFormValue(this.value||null),this.#e.setValidity({valueMissing:i,badInput:o,rangeUnderflow:h,rangeOverflow:p,stepMismatch:F,customError:!!n},this.validationMessageText,e??void 0)}};zm([f],xe.prototype,"validationMessageText",void 0);zm([f],xe.prototype,"nativeValidationMessage",void 0);c(xe.prototype,"label");c({attribute:"supporting-text"})(xe.prototype,"supportingText");c({attribute:"error-text"})(xe.prototype,"errorText");c(xe.prototype,"value");c(xe.prototype,"name");c(xe.prototype,"min");c(xe.prototype,"max");c(xe.prototype,"step");c({mode:"boolean"})(xe.prototype,"required");c({mode:"boolean"})(xe.prototype,"disabled");Y(xe.prototype);c({mode:"boolean"})(xe.prototype,"invalid");c(xe.prototype,"size");var Em={name:"violet-time-picker",template:_0,styles:w0,shadowOptions:{delegatesFocus:!0}};var Za=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},C0=g`
    ${$}

:host{
position:fixed;
inset-block-end:var(--violet-toast-inset-block-end,var(--_space-lg));
inset-inline-end:var(--violet-toast-inset-inline-end,var(--_space-lg));
z-index:var(--_layer-toast);
inline-size:min(var(--violet-toast-inline-size,24rem),calc(100vw - (var(--_space-lg) * 2)));
max-inline-size:calc(100vw - (var(--_space-lg) * 2));
color:var(--_text-primary);
--_toast-padding:var(--violet-toast-padding,var(--_space-md));
--_toast-gap:var(--violet-toast-gap,var(--_space-md));
--_toast-radius:var(--violet-toast-radius,var(--_radius-lg));
--_toast-surface:var(--violet-toast-surface,var(--_surface-floating));
--_toast-border:var(--violet-toast-border,transparent);
--_toast-shadow:var(--violet-toast-shadow,var(--_shadow-floating));
--_toast-emphasis:var(--violet-toast-emphasis,var(--_text-secondary));
--_toast-icon-size:var(--violet-toast-icon-size,1rem);
--_toast-title-size:var(--violet-toast-title-size,var(--_body-size));
--_toast-title-line:var(--violet-toast-title-line,var(--_body-line));
--_toast-body-size:var(--violet-toast-body-size,var(--_body-size));
--_toast-body-line:var(--violet-toast-body-line,var(--_body-line));
}

:host(:not([open])){
display:none;
}

:host([tone="success"]){
--_toast-surface:color-mix(in srgb,var(--violet-color-state-success-background,#dfeae3) 78%,var(--_surface-card));
--_toast-border:var(--violet-color-state-success-border,transparent);
--_toast-emphasis:var(--violet-color-state-success-text,#2c5e4b);
}

:host([tone="warning"]){
--_toast-surface:color-mix(in srgb,var(--violet-color-state-warning-background,#f3e8d2) 82%,var(--_surface-card));
--_toast-border:var(--violet-color-state-warning-border,transparent);
--_toast-emphasis:var(--violet-color-state-warning-text,#92400E);
}

:host([tone="danger"]){
--_toast-surface:color-mix(in srgb,var(--violet-color-state-danger-background,#f7e4df) 82%,var(--_surface-card));
--_toast-border:var(--violet-color-state-danger-border,transparent);
--_toast-emphasis:var(--violet-color-state-danger-text,#c42a1a);
}

.frame{
--violet-card-radius:var(--_toast-radius);
--violet-card-padding:var(--_toast-padding);
--violet-card-background:var(--_toast-surface);
--violet-card-border-color:var(--_toast-border);
--violet-card-shadow:var(--_toast-shadow);
}

.layout{
display:grid;
grid-template-columns:auto minmax(0,1fr) auto;
gap:var(--_toast-gap);
align-items:start;
}


.leading{
display:inline-flex;
align-items:center;
justify-content:center;
inline-size:var(--_toast-icon-size);
block-size:var(--_toast-title-line);
color:var(--_toast-emphasis);
flex:0 0 auto;
}

.leading[hidden]{
display:none;
}

.icon-slot{
display:contents;
}

.leading ::slotted(violet-icon){
--violet-icon-size:var(--_toast-icon-size);
color:currentColor;
}

.body{
display:grid;
gap:var(--_space-stack-2xs);
min-inline-size:0;
font-size:var(--_toast-body-size);
line-height:var(--_toast-body-line);
}

.copy{
display:grid;
gap:var(--_space-stack-2xs);
min-inline-size:0;
}

.title{
margin:0;
color:var(--_toast-emphasis);
font-size:var(--_toast-title-size);
line-height:var(--_toast-title-line);
font-weight:500;
}

.title[hidden]{
display:none;
}

.content{
display:grid;
gap:var(--_space-stack-2xs);
}

.content slot::slotted(*){
margin:0;
}

.actions{
display:flex;
flex-wrap:wrap;
align-items:center;
gap:var(--_space-sm);
margin-block-start:var(--_space-stack-xs);
}

.actions[hidden]{
display:none;
}

.actions slot::slotted(*){
margin:0;
}

.dismiss{
color:var(--_toast-emphasis);
}

.dismiss[hidden]{
display:none;
}

@media (forced-colors:active){




.frame > *{
forced-color-adjust:none;
}


slot{
forced-color-adjust:auto;
color:CanvasText;
}

.frame::part(root){
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:CanvasText;
box-shadow:none;
}

.leading{
color:ButtonText;
}
}
`,k0=u`
    <violet-card class="frame" part="root" appearance="outline" padding="medium">
        <div class="layout" part="layout">
            <span class="leading" part="icon" ?hidden="${t=>!t.showLeading}">
                <slot class="icon-slot" name="icon" @slotchange="${t=>t.handleIconSlotChange()}"></slot>
                ${t=>t.hasIcon?u``:t.defaultIconTemplate}
            </span>

            <div class="body" part="body">
                <div
                    class="copy"
                    part="copy"
                    role="${t=>t.liveRegionRole||null}"
                    aria-live="${t=>t.liveRegionPoliteness||null}"
                >
                    <p class="title" part="title" ?hidden="${t=>!t.hasTitle}">
                        <slot name="title" @slotchange="${t=>t.handleTitleSlotChange()}"></slot>
                    </p>
                    <div class="content" part="content">
                        <slot></slot>
                    </div>
                </div>
                <div class="actions" part="actions" ?hidden="${t=>!t.hasActions}">
                    <slot name="actions" @slotchange="${t=>t.handleActionsSlotChange()}"></slot>
                </div>
            </div>

            <violet-icon-button
                class="dismiss"
                part="dismiss-button"
                appearance="transparent"
                label="Dismiss notification"
                ?hidden="${t=>!t.dismissible}"
                @click="${t=>t.dismiss("dismiss-button")}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
    </violet-card>
`,lt=class extends b{#e=null;#t=void 0;constructor(){super(),this.hasTitle=!1,this.hasActions=!1,this.hasIcon=!1,this.open=!1,this.tone="default",this.announcement="polite",this.dismissible=!0,this.timeout="5000"}connectedCallback(){super.connectedCallback(),Ke(),pt(),ze(),Zt(),this.handleTitleSlotChange(),this.handleActionsSlotChange(),this.handleIconSlotChange(),this.#o()}disconnectedCallback(){super.disconnectedCallback(),this.#i()}openChanged(e,i){if(!this.$fastController.isConnected||e===i)return;this.#o();let o=this.#t;this.#t=void 0,this.$emit("open-change",o?{open:i,reason:o}:{open:i})}timeoutChanged(){this.$fastController.isConnected&&this.#o()}handleTitleSlotChange(){this.hasTitle=this.#r('slot[name="title"]')}handleActionsSlotChange(){this.hasActions=this.#r('slot[name="actions"]');let e=this.shadowRoot?.querySelector(".actions");e&&(e.hidden=!this.hasActions),this.$fastController.isConnected&&this.#o()}handleIconSlotChange(){this.hasIcon=this.#r('slot[name="icon"]')}dismiss(e){this.open&&(this.#i(),this.#t=e,this.open=!1,this.#t=void 0,this.$emit("dismiss",{reason:e}))}get showLeading(){return this.hasIcon||this.tone==="success"||this.tone==="warning"||this.tone==="danger"}get liveRegionRole(){return this.announcement==="assertive"?"alert":this.announcement==="polite"?"status":null}get liveRegionPoliteness(){return this.announcement==="assertive"?"assertive":this.announcement==="polite"?"polite":null}get defaultIconTemplate(){return this.tone==="success"?u`<violet-icon icon="system/checkmark" decorative></violet-icon>`:this.tone==="danger"?u`<violet-icon icon="system/dismiss" decorative></violet-icon>`:this.tone==="warning"?u`<violet-icon icon="system/warning" decorative></violet-icon>`:u``}#o(){this.#i();let e=Number.parseInt(this.timeout,10);!this.open||this.hasActions||!Number.isFinite(e)||e<=0||(this.#e=window.setTimeout(()=>{this.dismiss("timeout")},e))}#i(){this.#e!==null&&(window.clearTimeout(this.#e),this.#e=null)}#r(e){let i=this.shadowRoot?.querySelector(e),o=i?.name;return o&&this.querySelector(`[slot="${o}"]`)?!0:(i?.assignedNodes({flatten:!0})??[]).some(r=>r.nodeType===Node.TEXT_NODE?!!r.textContent?.trim():!0)}};Za([f],lt.prototype,"hasTitle",void 0);Za([f],lt.prototype,"hasActions",void 0);Za([f],lt.prototype,"hasIcon",void 0);c({mode:"boolean"})(lt.prototype,"open");c(lt.prototype,"tone");c(lt.prototype,"announcement");c({mode:"boolean"})(lt.prototype,"dismissible");c(lt.prototype,"timeout");var Tm={name:"violet-toast",template:k0,styles:C0,shadowOptions:{delegatesFocus:!0}};No();var S0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Im=0;function $m(t){return(t.getAttribute("aria-describedby")??"").split(/\s+/).filter(Boolean)}var z0=g`
    ${$}

:host{
display:inline-block;
position:relative;

--_tooltip-border-width:var(--violet-tooltip-border-width,var(--_card-border-width,1px));
--_tooltip-font-size:var(--violet-tooltip-font-size,12px);
--_tooltip-line-height:var(--violet-tooltip-line-height,16px);
--_tooltip-max-width:var(--violet-tooltip-max-width,240px);
--_tooltip-gap:var(--violet-tooltip-gap,var(--_space-sm));
--_tooltip-radius:var(--violet-tooltip-radius,calc(var(--_radius-md) - 2px));

--_tooltip-background:var(
--violet-tooltip-background,
var(--violet-color-action-primary-background,var(--_surface-card))
);
--_tooltip-shadow:var(--violet-tooltip-shadow,var(--_shadow-card));
--_tooltip-border-color:var(--violet-tooltip-border-color,transparent);
}

.anchor{
display:inline-block;
}

.tooltip{
box-sizing:border-box;
position:fixed;
inset:unset;
margin:0;

inline-size:max-content;
padding:calc(var(--_space-sm) / 2) var(--_space-sm);
border:var(--_tooltip-border-width) solid var(--_tooltip-border-color);
border-radius:var(--_tooltip-radius);
background:var(--_tooltip-background);
box-shadow:var(--_tooltip-shadow);
color:var(--violet-color-action-primary-text,#f4f0ea);
font-family:inherit;
font-size:var(--_tooltip-font-size);
line-height:var(--_tooltip-line-height);
max-inline-size:var(--_tooltip-max-width);
pointer-events:none;
z-index:var(--_layer-popover);
opacity:0;
transform:scale(0.96);
transition:
opacity var(--_duration-fast) var(--_easing-standard),
transform var(--_duration-fast) var(--_easing-standard),
display var(--_duration-fast) var(--_easing-standard) allow-discrete,
overlay var(--_duration-fast) var(--_easing-standard) allow-discrete;
}

.tooltip:popover-open{
opacity:1;
transform:scale(1);
pointer-events:auto;

@starting-style{
opacity:0;
transform:scale(0.96);
}
}

@supports (anchor-name:--violet-anchor) and (position-area:block-end center) and (position-try-fallbacks:flip-block){
:host([positioning="above"]) .tooltip,
:host(:not([positioning])) .tooltip{
position-area:block-start center;
margin-block-end:var(--_tooltip-gap);
position-try-fallbacks:flip-block;
}

:host([positioning="below"]) .tooltip{
position-area:block-end center;
margin-block-start:var(--_tooltip-gap);
position-try-fallbacks:flip-block;
}

:host([positioning="before"]) .tooltip{
position-area:center left;
margin-inline-end:var(--_tooltip-gap);
position-try-fallbacks:flip-inline;
}

:host([positioning="after"]) .tooltip{
position-area:center right;
margin-inline-start:var(--_tooltip-gap);
position-try-fallbacks:flip-inline;
}
}

@media (forced-colors:active){
.tooltip{
forced-color-adjust:none;
border:var(--_tooltip-border-width) solid ButtonText;
background:Canvas;
color:CanvasText;
box-shadow:none;
}
}
`,E0=u`
    <span class="anchor" part="anchor">
        <slot @slotchange="${t=>t.handleSlotChange()}"></slot>
    </span>
    <div
        class="tooltip"
        part="tooltip"
        id="${t=>t.tooltipId}"
        role="tooltip"
        popover="hint"
    >
        <slot name="content" @slotchange="${t=>t.syncDescription()}">${t=>t.content}</slot>
    </div>
`,Kt=class extends b{#e=null;#t=null;#o=null;#i=null;#r=!1;#n=new Nt;#s=[];#a=null;constructor(){super(),this.content="",this.positioning="above",this.delay=250,this.open=!1;let e=Im;Im+=1,this.tooltipId=`violet-tooltip-${e}`,this.anchorName=Lt("violet-tooltip",e)}get#c(){return this.shadowRoot?.querySelector(".tooltip")??null}get#l(){return this.shadowRoot?.querySelector(".anchor")??null}get#u(){return this.#i??this.#l}connectedCallback(){super.connectedCallback();let e=this.#l;e&&(e.addEventListener("mouseenter",this.#m),e.addEventListener("mouseleave",this.#v),e.addEventListener("focusin",this.#b),e.addEventListener("focusout",this.#y));let i=this.#c;i&&(i.addEventListener("mouseenter",this.#g),i.addEventListener("mouseleave",this.#x),i.addEventListener("toggle",this.#w)),this.#p(),this.#h(),this.open&&this.#S()}disconnectedCallback(){super.disconnectedCallback(),this.#$(),this.#n.stop(this.#c),this.#f()}openChanged(){this.$fastController.isConnected&&(this.open?this.#S():this.#E())}positioningChanged(){this.open&&this.#n.update()}anchorChanged(){this.$fastController.isConnected&&(this.#f(),this.#p(),this.#h(),this.#r||this.handleSlotChange(),this.open&&this.#k())}contentChanged(){this.syncDescription()}handleSlotChange(){if(this.#r)return;let i=this.shadowRoot?.querySelector("slot:not([name])")?.assignedElements({flatten:!0})??[];this.#d(),this.#o=i[0]??null,this.syncDescription()}syncDescription(){let e=this.#o;if(this.#d(),!e)return;let o=this.shadowRoot?.querySelector('slot[name="content"]')?.assignedElements({flatten:!0})??[];if(o.length>0){let r=o.map((s,a)=>(s.id||(s.id=`${this.tooltipId}-content-${a}`),s.id)),n=$m(e).filter(s=>!r.includes(s));e.setAttribute("aria-describedby",[...n,...r].join(" ")),this.#s=r}else this.content&&(e.setAttribute("aria-description",this.content),this.#a=this.content)}#d(){let e=this.#o;if(e&&this.#s.length>0){let i=$m(e).filter(o=>!this.#s.includes(o));i.length>0?e.setAttribute("aria-describedby",i.join(" ")):e.removeAttribute("aria-describedby")}e&&this.#a!==null&&e.getAttribute("aria-description")===this.#a&&e.removeAttribute("aria-description"),this.#s=[],this.#a=null}#h(){Bt(this.#l,this.#i,this.#c,this.anchorName)}#p(){if(!this.anchor)return;let e=document.getElementById(this.anchor);e instanceof HTMLElement&&(this.#d(),this.#i=e,this.#o=e,this.syncDescription(),e.addEventListener("mouseenter",this.#m),e.addEventListener("mouseleave",this.#v),e.addEventListener("focusin",this.#b),e.addEventListener("focusout",this.#y),this.#r=!0)}#f(){!this.#r||!this.#o||!this.#i||(this.#o.removeEventListener("mouseenter",this.#m),this.#o.removeEventListener("mouseleave",this.#v),this.#o.removeEventListener("focusin",this.#b),this.#o.removeEventListener("focusout",this.#y),this.#d(),this.#i=null,this.#o=null,this.#r=!1)}#m=()=>{this.#$(),this.#e=setTimeout(()=>{this.open=!0},this.delay)};#v=()=>{this.#$(),this.#t=setTimeout(()=>{this.open=!1},100)};#g=()=>{this.#t&&(clearTimeout(this.#t),this.#t=null)};#x=()=>{this.#t=setTimeout(()=>{this.open=!1},100)};#w=e=>{e.newState==="closed"&&this.open&&(this.#$(),this.open=!1)};#b=()=>{this.#$(),this.open=!0};#y=()=>{this.#$(),this.open=!1};#S(){let e=this.#c;if(e){try{e.showPopover()}catch{e.toggleAttribute("popover-open",!0),e.style.display="block"}this.#h(),this.#k()}}#k(){this.#n.start(()=>this.#u,()=>this.#c,()=>[this.positioning,"above","center",getComputedStyle(this).getPropertyValue("--_tooltip-gap"),this,8],!!this.#i)}#E(){let e=this.#c;if(e){this.#n.stop(e);try{e.hidePopover()}catch{e.removeAttribute("popover-open"),e.style.display=""}}}#$(){this.#e&&(clearTimeout(this.#e),this.#e=null),this.#t&&(clearTimeout(this.#t),this.#t=null)}};S0([f],Kt.prototype,"anchor",void 0);c(Kt.prototype,"content");c(Kt.prototype,"positioning");c({converter:{fromView:t=>Number.parseInt(t,10)||250,toView:t=>String(t)}})(Kt.prototype,"delay");c({mode:"boolean"})(Kt.prototype,"open");c(Kt.prototype,"anchor");var Am={name:"violet-tooltip",template:E0,styles:z0};var T0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Rm=0;function Dm(t){return t instanceof HTMLElement&&t.tagName.toLowerCase()==="violet-tree-item"}function Ja(t){return Array.isArray(t.childItems)?t.childItems:[]}var I0=g`
    ${O}

:host{
display:grid;

--_tree-surface-padding:var(--violet-tree-surface-padding,var(--_space-stack-xs));
--_tree-surface-radius:var(--violet-tree-surface-radius,var(--_radius-lg));
--_tree-surface-background:var(--violet-tree-surface-background,var(--_surface-card));
--_tree-surface-border:var(--violet-tree-surface-border,transparent);
}

.field{
display:grid;
gap:0;
min-inline-size:0;
}

.label{
color:var(--_text-secondary);
font-size:var(--_control-label-size);
font-weight:var(--_type-label-weight);
line-height:var(--_type-label-line);
margin-block-end:var(--_space-field-gap);
}

.surface{
min-inline-size:0;
padding:0;
border:0;
border-radius:0;
background:transparent;
box-shadow:none;
}

:host([appearance="framed"]) .surface{
padding:var(--_tree-surface-padding);
border:1px solid var(--_tree-surface-border);
border-radius:var(--_tree-surface-radius);
background:var(--_tree-surface-background);
box-shadow:var(--_shadow-control);
}

.tree{
display:grid;
gap:0;
outline:none;
}

.supporting,
.error{
margin:0;
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.supporting{
color:var(--_text-muted);
margin-block-start:var(--_space-stack-2xs);
}

.error{
color:var(--_danger-text);
margin-block-start:var(--_space-stack-2xs);
}

@media (forced-colors:active){
.surface{
forced-color-adjust:none;
border-color:ButtonText;
background:Canvas;
color:ButtonText;
box-shadow:none;
}
}
`,$0=u`
    <div class="field" part="field">
        ${v(t=>!!t.label,u`
                <div class="label" part="label" id="${t=>t.labelId}">${t=>t.label}</div>
            `)}
        <div class="surface" part="surface">
            <div
                class="tree"
                part="tree"
                role="tree"
                aria-label="${t=>t.label?null:t.ariaLabel}"
                aria-labelledby="${t=>t.label?t.labelId:null}"
                aria-describedby="${t=>t.describedBy}"
                aria-invalid="${t=>t.invalid?"true":"false"}"
            >
                <slot
                    @slotchange="${t=>t.handleSlotChange()}"
                    @select-request="${(t,e)=>t.handleSelectRequest(e.event)}"
                    @toggle-request="${(t,e)=>t.handleToggleRequest(e.event)}"
                ></slot>
            </div>
        </div>
        ${v(t=>!!t.supportingText&&!t.displayErrorText,u`
                <p class="supporting" part="supporting-text" id="${t=>t.supportingTextId}">
                    ${t=>t.supportingText}
                </p>
            `)}
        ${v(t=>!!t.displayErrorText,u`
                <p class="error" part="error-message" id="${t=>t.errorTextId}" role="alert">
                    ${t=>t.displayErrorText}
                </p>
            `)}
    </div>
`,ct=class extends b{#e;#t=null;#o="";#i=0;#r=!1;constructor(){super(),this.#e=Rm,Rm+=1,this.rootItems=[],this.label="",this.supportingText="",this.errorText="",this.invalid=!1,this.value="",this.ariaLabel="Tree",this.appearance="plain"}get labelId(){return`violet-tree-label-${this.#e}`}get supportingTextId(){return`violet-tree-supporting-${this.#e}`}get errorTextId(){return`violet-tree-error-${this.#e}`}get displayErrorText(){return Z({invalid:this.invalid,errorText:this.errorText})}get describedBy(){return this.displayErrorText?this.errorTextId:this.supportingText?this.supportingTextId:null}connectedCallback(){super.connectedCallback(),this.addEventListener("keydown",this.handleKeydown),this.addEventListener("focusin",this.handleFocusIn),queueMicrotask(()=>{this.handleSlotChange()})}disconnectedCallback(){this.removeEventListener("keydown",this.handleKeydown),this.removeEventListener("focusin",this.handleFocusIn),window.clearTimeout(this.#i),super.disconnectedCallback()}valueChanged(){if(this.#r)return;let e=this.#c().find(i=>i.resolvedValue===this.value)??null;this.#h(e),this.#u()}handleSlotChange(){this.rootItems=this.#a();for(let o of this.rootItems)o.syncStructureFromDom();let e=this.#c(),i=this.value?e.find(o=>o.resolvedValue===this.value)??null:e.find(o=>o.selected)??null;i?this.#h(i):e.length>0&&this.#h(null),this.#u()}handleSelectRequest(e){e.stopPropagation();let i=this.#p(e);return!i||i.disabled||(this.#d(i,!0),this.#n(i)),!0}handleToggleRequest(e){e.stopPropagation();let i=this.#p(e);return!i||i.disabled||!i.hasChildren||(this.#s(i,e.detail?.expanded??!i.expanded),this.#d(i,!0),this.#u()),!0}handleFocusIn(e){let i=this.#p(e);!i||i.disabled||this.#d(i,!1)}handleKeydown(e){let i=this.#p(e)??this.#t??this.#l()[0]??null;if(!i)return;let o=this.#l(),r=o.indexOf(i);switch(ye(e.key,this)){case"ArrowDown":{let n=o[r+1];if(!n)return;e.preventDefault(),this.#d(n,!0);break}case"ArrowUp":{let n=o[r-1];if(!n)return;e.preventDefault(),this.#d(n,!0);break}case"ArrowRight":{if(e.preventDefault(),i.hasChildren&&!i.expanded){this.#s(i,!0),this.#u();return}if(i.hasChildren&&i.expanded){let n=i.childItems[0];n&&this.#d(n,!0)}break}case"ArrowLeft":{if(e.preventDefault(),i.hasChildren&&i.expanded){this.#s(i,!1),this.#u();return}let n=i.parentItem;n&&this.#d(n,!0);break}case"Home":{e.preventDefault();let n=o[0];n&&this.#d(n,!0);break}case"End":{e.preventDefault();let n=o.at(-1);n&&this.#d(n,!0);break}case"Enter":case" ":{e.preventDefault(),this.#n(i);break}default:{if(e.altKey||e.ctrlKey||e.metaKey||e.key.length!==1)return;this.#f(e.key,i);break}}}#n(e){if(e.disabled)return;let i=this.value;this.#h(e),this.#u(),this.value!==i&&this.$emit("change",{value:this.value,itemId:e.id}),this.$emit("activate",{itemValue:e.resolvedValue,itemId:e.id},{composed:!1})}#s(e,i){e.expanded!==i&&(e.expanded=i,this.$emit("expanded-change",{value:e.resolvedValue,itemId:e.id,expanded:i}))}#a(){return(this.shadowRoot?.querySelector("slot")?.assignedElements()??[]).filter(Dm)}#c(){let e=[],i=o=>{for(let r of o){e.push(r);let n=Ja(r);n.length>0&&i(n)}};return i(this.rootItems),e}#l(){let e=[],i=o=>{for(let r of o){e.push(r);let n=Ja(r);r.expanded&&n.length>0&&i(n)}};return i(this.rootItems),e}#u(){let e=(n,s)=>{n.forEach((a,l)=>{a.setTreePosition(s,l+1,n.length);let d=Ja(a);d.length>0&&e(d,s+1)})};e(this.rootItems,1);let i=this.#l(),o=this.#c().find(n=>n.selected)??null;(!this.#t||!i.includes(this.#t))&&(this.#t=o&&i.includes(o)?o:i[0]??null);let r=this.#c();for(let n of r)n.setActiveFromTree(n===this.#t)}#d(e,i){this.#t=e;for(let o of this.#c())o.setActiveFromTree(o===e);i&&e.focusItem()}#h(e){let i=this.#c(),o=e&&!e.disabled?e:null;for(let r of i)r.selected=r===o;this.#r=!0,this.value=o?.resolvedValue??"",this.#r=!1}#p(e){return e.composedPath().find(Dm)??null}#f(e,i){let o=this.#l();if(o.length===0)return;this.#o+=e.toLowerCase(),window.clearTimeout(this.#i),this.#i=window.setTimeout(()=>{this.#o=""},400);let r=Math.max(o.indexOf(i),0);for(let n=1;n<=o.length;n+=1){let s=o[(r+n)%o.length];if(s.textLabel.toLowerCase().startsWith(this.#o)){this.#d(s,!0);return}}}};T0([f],ct.prototype,"rootItems",void 0);c(ct.prototype,"label");c({attribute:"supporting-text"})(ct.prototype,"supportingText");c({attribute:"error-text"})(ct.prototype,"errorText");c({mode:"boolean"})(ct.prototype,"invalid");c(ct.prototype,"value");c({attribute:"aria-label",mode:"fromView"})(ct.prototype,"ariaLabel");c(ct.prototype,"appearance");var Fm={name:"violet-tree",template:$0,styles:I0};var A0=function(t,e,i,o){var r=arguments.length,n=r<3?e:o===null?o=Object.getOwnPropertyDescriptor(e,i):o,s;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")n=Reflect.decorate(t,e,i,o);else for(var a=t.length-1;a>=0;a--)(s=t[a])&&(n=(r<3?s(n):r>3?s(e,i,n):s(e,i))||n);return r>3&&n&&Object.defineProperty(e,i,n),n},Mm=0;function el(t){return t instanceof HTMLElement&&t.tagName.toLowerCase()==="violet-tree-item"}var R0=g`
    ${O}

:host{
display:block;
outline:none;

--_tree-level:1;
--_tree-indent-step:var(--violet-tree-indent-step,1rem);
--_tree-row-radius:var(--violet-tree-row-radius,var(--_radius-md));
--_tree-row-gap:var(--violet-tree-row-gap,var(--_space-inline-md));
--_tree-row-padding-inline:var(--violet-tree-row-padding-inline,var(--_space-inline-md));
--_tree-row-padding-block:var(--violet-tree-row-padding-block,var(--_space-stack-2xs));

--_tree-row-background-selected:var(
--violet-tree-row-background-selected,
var(--violet-color-surface-selected,var(--_surface-subtle))
);
--_tree-row-background-hover:var(--violet-tree-row-background-hover,var(--_surface-subtle));
--_tree-row-border-selected:var(--violet-tree-row-border-selected,transparent);
--_tree-toggle-size:var(--violet-tree-toggle-size,0.875rem);
}

.row{
box-sizing:border-box;
display:grid;
grid-template-columns:auto auto minmax(0,1fr) auto;
align-items:center;
gap:var(--_tree-row-gap);
min-block-size:var(--_target-size);
padding-block:var(--_tree-row-padding-block);
padding-inline-end:var(--_tree-row-padding-inline);
padding-inline-start:calc(
var(--_tree-row-padding-inline) + (var(--_tree-level,1) - 1) * var(--_tree-indent-step)
);
border-radius:var(--_tree-row-radius);
color:var(--violet-color-text-primary,#181b1a);
cursor:pointer;
font-size:var(--_control-body-size);
line-height:var(--_type-body-line);
transition:
background-color var(--_duration-fast) var(--_easing-standard),
box-shadow var(--_duration-fast) var(--_easing-standard),
color var(--_duration-fast) var(--_easing-standard);
}

.row:hover{
background:var(--_tree-row-background-hover);
}

:host([selected]) .row{
background:var(--_tree-row-background-selected);
box-shadow:inset 0 0 0 1px var(--_tree-row-border-selected);
}

:host(:focus-visible) .row{
box-shadow:inset 0 0 0 2px var(--_focus-ring);
}

:host([selected]:focus-visible) .row{
box-shadow:
inset 0 0 0 1px var(--_tree-row-border-selected),
inset 0 0 0 3px var(--_focus-ring);
}

:host([disabled]) .row{
color:var(--_text-muted);
cursor:not-allowed;
opacity:0.5;
}

.toggle{
inline-size:var(--_tree-toggle-size);
block-size:var(--_tree-toggle-size);
display:inline-flex;
align-items:center;
justify-content:center;
border-radius:var(--_radius-md);
color:var(--_text-secondary);
user-select:none;
}

:host(:not([aria-expanded])) .toggle{
opacity:0;
}

.toggle-icon{
--violet-icon-size:0.75rem;
transition:transform var(--_duration-fast) var(--_easing-standard);
}

:host([expanded]) .toggle-icon{
transform:rotate(90deg);
}

.label{
min-inline-size:0;
color:inherit;
}

.meta{
color:var(--_text-muted);
font-size:var(--_control-caption-size);
line-height:var(--_type-caption-line);
}

.group{
display:grid;
gap:0;
}

.group[hidden]{
display:none;
}

::slotted(violet-tree-item){
margin-block-start:0;
}

@media (forced-colors:active){
.row{
forced-color-adjust:none;
color:ButtonText;
}

.row:hover,
:host([selected]) .row{
background:Canvas;
}

:host([selected]) .row{
box-shadow:inset 0 0 0 1px Highlight;
}

:host(:focus-visible) .row{
box-shadow:inset 0 0 0 2px Highlight;
}
}
`,D0=u`
    <div class="row" part="row" @click="${(t,e)=>t.handleRowClick(e.event)}">
        <span
            class="toggle"
            part="toggle"
            aria-hidden="true"
            data-tree-toggle="true"
        >
            <violet-icon
                class="toggle-icon"
                part="toggle-icon"
                icon="system/chevron-right"
                decorative
                data-tree-toggle="true"
            ></violet-icon>
        </span>
        <slot name="start"></slot>
        <span class="label" part="label">
            <slot ${un("labelSlot")}></slot>
        </span>
        <span class="meta" part="meta">
            <slot name="meta"></slot>
        </span>
    </div>
    <div class="group" part="group" role="group" ?hidden="${t=>!t.expanded||t.childItems.length===0}">
        <slot name="item" ${un("itemSlot")} @slotchange="${t=>t.handleItemSlotChange()}"></slot>
    </div>
`,Gt=class extends b{#e;#t;#o=1;#i=1;#r=1;constructor(){super(),this.#e=`violet-tree-item-${Mm}`,Mm+=1,this.childItems=[],this.expanded=!1,this.expandable=!1,this.selected=!1,this.disabled=!1,this.value="",this.#t=new MutationObserver(()=>{this.syncStructureFromDom()})}connectedCallback(){super.connectedCallback(),this.hasAttribute("tabindex")||(this.tabIndex=-1),this.refreshNestingSlot(),this.id||=this.#e,this.#t.observe(this,{childList:!0}),queueMicrotask(()=>{this.syncStructureFromDom()}),this.#n()}disconnectedCallback(){this.#t.disconnect(),super.disconnectedCallback()}expandedChanged(){this.#n()}expandableChanged(){this.#n()}selectedChanged(){this.#n()}disabledChanged(){this.#n()}childItemsChanged(){this.#n()}get hasChildren(){return this.expandable||this.childItems.length>0}get parentItem(){return el(this.parentElement)?this.parentElement:null}get resolvedValue(){return this.value||this.textLabel}get textLabel(){return(this.labelSlot?.assignedNodes({flatten:!0})??[]).map(o=>o.textContent??"").join(" ").replace(/\s+/g," ").trim()||this.getAttribute("aria-label")||""}focusItem(){this.focus()}setActiveFromTree(e){this.tabIndex=e?0:-1}setTreePosition(e,i,o){this.#o=e,this.#i=i,this.#r=o,this.style.setProperty("--_tree-level",String(e)),this.#n()}refreshNestingSlot(){if(el(this.parentElement)){this.setAttribute("slot","item");return}this.getAttribute("slot")==="item"&&this.removeAttribute("slot")}handleItemSlotChange(){this.#s()}syncStructureFromDom(){this.#s();for(let e of this.childItems)e.syncStructureFromDom()}handleRowClick(e){if(this.disabled)return;if(e.composedPath().some(o=>o instanceof HTMLElement&&o.dataset.treeToggle==="true"&&this.hasChildren)){this.$emit("toggle-request",{expanded:!this.expanded});return}this.$emit("select-request",{value:this.resolvedValue})}#n(){this.isConnected&&(this.setAttribute("role","treeitem"),this.setAttribute("aria-level",String(this.#o)),this.setAttribute("aria-posinset",String(this.#i)),this.setAttribute("aria-setsize",String(this.#r)),this.setAttribute("aria-selected",String(this.selected)),this.disabled?this.setAttribute("aria-disabled","true"):this.removeAttribute("aria-disabled"),this.hasChildren?this.setAttribute("aria-expanded",String(this.expanded)):this.removeAttribute("aria-expanded"))}#s(){this.childItems=Array.from(this.children).filter(el);for(let e of this.childItems)e.setAttribute("slot","item")}};A0([f],Gt.prototype,"childItems",void 0);c({mode:"boolean"})(Gt.prototype,"expanded");c({mode:"boolean"})(Gt.prototype,"expandable");c({mode:"boolean"})(Gt.prototype,"selected");c({mode:"boolean"})(Gt.prototype,"disabled");c(Gt.prototype,"value");var Vm={name:"violet-tree-item",template:D0,styles:R0};var F0=g`
    ${$}

:host{
display:block;
min-inline-size:0;
}

:host([hidden]){
display:none;
}

.message{
overflow-wrap:anywhere;
}

.undo violet-spinner{
color:currentColor;
}
`,M0=u`
    <violet-alert
        class="alert"
        part="alert"
        tone="info"
        announcement="polite"
        ?dismissible="${t=>t.dismissible&&!t.busy}"
        @dismiss="${(t,e)=>t.handleDismiss(e.event)}"
    >
        ${v(t=>!!t.heading,u`<span slot="title" part="heading">${t=>t.heading}</span>`)}
        <div class="message" part="message" ?hidden="${t=>!t.message}">${t=>t.message}</div>
        <violet-button
            class="undo"
            part="undo-button"
            slot="actions"
            appearance="secondary"
            aria-description="${t=>t.busy?"Working":null}"
            @click="${t=>t.handleUndo()}"
        >
            ${v(t=>t.busy,u`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
            ${t=>t.undoLabel}
        </violet-button>
    </violet-alert>
`,di=class extends b{constructor(){super(),this.heading="",this.message="",this.undoLabel="Undo",this.busy=!1,this.dismissible=!1}handleUndo(){this.busy||this.$emit("undo")}handleDismiss(e){e.target===this.#e&&(e.stopPropagation(),!(this.busy||!this.dismissible)&&this.$emit("dismiss"))}get#e(){return this.shadowRoot?.querySelector("violet-alert")??null}};c(di.prototype,"heading");c(di.prototype,"message");c({attribute:"undo-label"})(di.prototype,"undoLabel");c({mode:"boolean"})(di.prototype,"busy");c({mode:"boolean"})(di.prototype,"dismissible");var Om={name:"violet-undo-notice",template:M0,styles:F0};var ds=new WeakMap;async function x(t,e,i=customElements,o){let r=ds;if(i!==customElements){if(r=ds.get(i)??new WeakMap,ds.set(i,r),!r.has(t)&&i.get(e.name))return;e={...e,registry:i,shadowOptions:{...e.shadowOptions,registry:i}}}let n=r.get(t);n||(n=Se.compose(r===ds?t:class extends t{},e),r.set(t,n)),(await n).define(i,o)}async function tl(t=customElements){await x(Oi,rd,t)}await tl();async function V0(t=customElements){await tl(t),await x(uo,id,t)}await V0();async function ue(t=customElements){await x(Ee,cd,t)}await ue();async function Xe(t=customElements){await x(Tt,bd,t)}await Xe();async function N(t=customElements){await x(Wi,Gp,t)}await N();async function we(t=customElements){await x(Si,Up,t)}await we();async function Ji(t=customElements){await ue(t),await Xe(t),await N(t),await we(t),await x(gt,nd,t)}await Ji();async function O0(t=customElements){await N(t),await x(zt,sd,t)}await O0();async function Nr(t=customElements){await x(po,ld,t)}await Nr();async function il(t=customElements){await Nr(t),await x(ho,ad,t)}await il();async function Hr(t=customElements){await x(Ve,vd,t)}await Hr();async function P0(t=customElements){await N(t),await we(t),ht(),await x(It,wd,t)}await P0();async function ol(t=customElements){await x(Te,_d,t)}await ol();async function rl(t=customElements){await x(Ii,Jf,t)}await rl();async function jr(t=customElements){await rl(t),await x(Vt,Mp,t)}await jr();async function Qe(t=customElements){await x(Qi,Nf,t)}await Qe();async function nl(t=customElements){await Ji(t),await ue(t),await Qe(t),await x(Ot,Vp,t)}await nl();async function sl(t=customElements){await x(Ei,Vf,t)}await sl();async function L0(t=customElements){await jr(t),await nl(t),await sl(t),await x(je,Cd,t)}await L0();async function al(t=customElements){await x(ti,Id,t)}await al();async function B0(t=customElements){await al(t),await N(t),ht(),await x(me,Td,t)}await B0();async function Ze(t=customElements){await x(Ht,hf,t,pf)}await Ze();async function N0(t=customElements){await Ze(t),await x(ge,$d,t)}await N0();async function ll(t=customElements){await N(t),await we(t),pt(),await x(nt,Rp,t)}await ll();async function H0(t=customElements){await Ji(t),await ue(t),await ll(t),await Qe(t),await x(Ge,Ad,t)}await H0();async function cl(t=customElements){await N(t),await ue(t),await Xe(t),await x(Pi,Dd,t)}await cl();async function dl(t=customElements){await x(Ce,tm,t)}await dl();async function j0(t=customElements){await N(t),await we(t),await dl(t),await x(ot,Fd,t)}await j0();async function q0(t=customElements){await x(fr,Md,t)}await q0();async function W0(t=customElements){await x(xi,Od,t)}await W0();async function K0(t=customElements){await x(ii,Ld,t)}await K0();async function G0(t=customElements){await N(t),await x(Rt,Bd,t)}await G0();async function U0(t=customElements){await x(mr,Nd,t)}await U0();async function Y0(t=customElements){await x(vr,Hd,t)}await Y0();async function X0(t=customElements){await N(t),await x(Li,jd,t)}await X0();async function Q0(t=customElements){await N(t),await x(Dt,qd,t)}await Q0();async function Z0(t=customElements){await N(t),await Xe(t),await cl(t),await x(oi,Kd,t)}await Z0();async function J0(t=customElements){await N(t),await Xe(t),await x(Bi,Gd,t)}await J0();async function qr(t=customElements){await x(We,Ef,t)}await qr();async function ul(t=customElements){await x(ee,om,t)}await ul();async function e_(t=customElements){await ol(t),await N(t),await qr(t),await ul(t),Fs(),Ms(),await x(H,lp,t)}await e_();async function hl(t=customElements){await ue(t),await we(t),await N(t),await x(ce,Lp,t)}await hl();async function pl(t=customElements){await x(st,Yp,t)}await pl();async function t_(t=customElements){await hl(t),await we(t),await N(t),await pl(t),ze(),Qt(),await x(ni,pp,t)}await t_();async function fl(t=customElements){await x(Ki,mf,t)}await fl();async function eo(t=customElements){await fl(t),await Ze(t),await x(Pt,Zp,t,Jp)}await eo();async function i_(t=customElements){await eo(t),await Ze(t),await x(Mt,vp,t)}await i_();async function ml(t=customElements){await x(wt,xf,t)}await ml();async function o_(t=customElements){await eo(t),await Ze(t),await ml(t),await x(yt,yp,t)}await o_();async function r_(t=customElements){await x(Ue,xp,t)}await r_();async function n_(t=customElements){await x(si,Cp,t)}await n_();async function s_(t=customElements){await eo(t),await Ze(t),await x(rt,zp,t)}await s_();async function a_(t=customElements){await Hr(t),await N(t),tr(),await x(ae,Ep,t)}await a_();async function l_(t=customElements){await Hr(t),await N(t),tr(),await x(_e,Tp,t)}await l_();async function c_(t=customElements){await x(ji,Dp,t)}await c_();async function Wr(t=customElements){await N(t),ht(),await x(Gt,Vm,t)}await Wr();async function vl(t=customElements){await Wr(t),await x(ct,Fm,t)}await vl();async function d_(t=customElements){await Nr(t),await il(t),await ue(t),await jr(t),await N(t),await Qe(t),await Wr(t),await vl(t),Qt(),Rs(),await x(le,Pp,t)}await d_();async function u_(t=customElements){await x(X,Wp,t)}await u_();async function h_(t=customElements){await x(Ho,lf,t)}await h_();async function p_(t=customElements){await x(Or,cf,t)}await p_();async function f_(t=customElements){await x(jt,gf,t)}await f_();async function m_(t=customElements){await N(t),await Qe(t),Ke(),ze(),await x(jo,_f,t)}await m_();async function v_(t=customElements){await x(Ui,kf,t)}await v_();async function g_(t=customElements){await x(zi,zf,t)}await g_();async function b_(t=customElements){await qr(t),await x(De,If,t)}await b_();async function gl(t=customElements){await x(Yi,$f,t)}await gl();async function y_(t=customElements){await gl(t),await x(Oe,Rf,t)}await y_();async function x_(t=customElements){await Ze(t),await x(Ie,Ff,t,Mf)}await x_();async function w_(t=customElements){await x(de,Of,t)}await w_();async function __(t=customElements){await x(be,Lf,t)}await __();async function C_(t=customElements){await ue(t),await Xe(t),await N(t),await we(t),await x(qt,Bf,t)}await C_();async function k_(t=customElements){await x(Fe,jf,t)}await k_();async function bl(t=customElements){await x(Pr,qf,t)}await bl();async function yl(t=customElements){await x(Jn,Wf,t)}await yl();async function S_(t=customElements){await bl(t),await yl(t),await x(at,Gf,t)}await S_();async function z_(t=customElements){await ue(t),await N(t),await Qe(t),Ke(),ze(),ir(),Zt(),await x(Wt,Yf,t)}await z_();async function E_(t=customElements){await N(t),await we(t),pt(),await x(Ye,Zf,t)}await E_();async function T_(t=customElements){await x(Br,Sm,t)}await T_();async function I_(t=customElements){await N(t),As(),await x(xe,Em,t)}await I_();async function $_(t=customElements){await ue(t),await Xe(t),await N(t),await we(t),await x(lt,Tm,t)}await $_();async function A_(t=customElements){await x(Kt,Am,t)}await A_();async function R_(t=customElements){await Ji(t),await ue(t),await Qe(t),await x(di,Om,t)}await R_();function Pm(){if(typeof DEV_MODE<"u")return DEV_MODE;for(let t in Ml())return!0;return!1}var M_=function(t,e,i,o){function r(n){return n instanceof i?n:new i(function(s){s(n)})}return new(i||(i=Promise))(function(n,s){function a(h){try{d(o.next(h))}catch(p){s(p)}}function l(h){try{d(o.throw(h))}catch(p){s(p)}}function d(h){h.done?n(h.value):r(h.value).then(a,l)}d((o=o.apply(t,e||[])).next())})};function Hm(){return jm()>0}function jm(){try{let t=new CustomElementRegistry,e=document.createElement("div").attachShadow({mode:"open",customElementRegistry:t,registry:t});return e.customElementRegistry===t?2:e.registry===t?1:0}catch{return 0}}function qm(){return M_(this,void 0,void 0,function*(){let t=globalThis,e=jm();if(e){e<2&&(yield Promise.resolve().then(()=>(xl(),Lm))).default();return}return t.__scopedRegistryPolyfillPromise||(t.__scopedRegistryPolyfillPromise=Promise.resolve().then(()=>(Nm(),F_)).then(()=>{t.__scopedRegistryPolyfillApplied=!0,Pm()&&console.info("[fast-af] Scoped registry polyfill loaded successfully")}).catch(i=>{t.__scopedRegistryPolyfillApplied=!1,t.__scopedRegistryPolyfillPromise=void 0;let o=new Error("[fast-af] Failed to load scoped registry polyfill");throw o.cause=i,o})),t.__scopedRegistryPolyfillPromise})}export{b as FASTElement,Se as FASTElementDefinition,km as applyVioletThemeRoot,qm as ensureScopedRegistrySupport,Rl as getAllSchemas,Al as getSchema,as as getVioletThemePresets,u as html,ss as installVioletTheme,_m as installVioletThemeSet,Xa as loadVioletBuiltInTheme,Hm as supportsScopedRegistries};
