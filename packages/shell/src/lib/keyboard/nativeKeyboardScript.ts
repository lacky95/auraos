/**
 * Device-keyboard policy (`aura.keyboard.policy`): keep the device's own
 * on-screen keyboard (iPad, iPhone, Android) away from text fields, so the
 * shell's virtual keyboard is the only one that comes up.
 *
 * Installed next to the synthetic-key receiver, in the same two places: every
 * proxied app document and the shell page itself. The shell owns the setting
 * (`kbState.$suppressNative`, OS KV `os/virtual-keyboard/suppressNative`) and
 * tells each document about it:
 *
 *   document → shell  { type: 'aura.keyboard.hello' }            on load
 *   shell → document  { type: 'aura.keyboard.policy', suppressNative }  reply + on change
 *   document → shell  { type: 'aura.keyboard.field', focused }   a text field got /
 *                                                                 lost focus (touch screens)
 *
 * The only web-side switch Safari honours is `inputmode="none"`: focus and
 * the caret stay, no on-screen keyboard appears, hardware keyboards still
 * type. Chromium honours it too. The attribute is set *before* focus lands
 * (pointerdown, capture) because iOS picks the keyboard when the element is
 * focused; `focusin` covers fields an app focuses itself, which iOS 13+
 * re-evaluates live. The original value is kept in `data-aura-inputmode` and
 * put back when the policy is turned off, so apps keep their own hints.
 * In a rich-text editor (contenteditable) the tap lands on a paragraph or a
 * span inside it; iOS reads `inputmode` from the editing host only, and
 * editors such as ProseMirror re-render a child whose attributes change, so
 * the attribute goes on the host.
 *
 * The `field` messages let the shell open its keyboard when a field gets
 * focus and close it again when focus leaves — the device keyboard's own
 * behaviour. They are only sent on coarse-pointer (touch) screens.
 * In an app document, focus that moves into a child iframe is not reported
 * as leaving: a frame that relays these messages (the Browser app's engine)
 * reports its own field, and a "left" from here would race it and close the
 * keyboard.
 * A tap that ends with a text field focused reports it again, even when
 * focus never moved: a terminal (xterm) keeps its input focused, so tapping
 * it after the keyboard was closed, or coming back from another window, fires
 * no focusin. Taps on buttons, links and other controls don't count.
 *
 * Kept as ES5-style source in a string because it is injected verbatim as a
 * <script>; do not reference anything outside the IIFE.
 */
/** `parent` is the JS expression for the shell window, `target` for its postMessage origin. */
export const nativeKeyboardJs = (parent: string, target: string, guard: string): string => String.raw`(function(){try{
if(window.__auraNativeKb)return;window.__auraNativeKb=true;
var P=${parent}||window,on=false,muted=[],ATTR='data-aura-inputmode',blurTimer=null;
function coarse(){try{return matchMedia('(pointer: coarse)').matches;}catch(_){return false;}}
function editable(el){if(!el||el.nodeType!==1||el.disabled||el.readOnly)return false;if(el.isContentEditable)return true;var t=el.tagName;if(t==='TEXTAREA')return true;if(t!=='INPUT')return false;return /^(text|search|email|url|tel|password|number|)$/i.test(el.type||'');}
function deepTarget(e){var p=e.composedPath?e.composedPath():null;var t=p&&p[0];return t&&t.nodeType===1?t:e.target;}
function focused(){var a=document.activeElement;while(a&&a.shadowRoot&&a.shadowRoot.activeElement)a=a.shadowRoot.activeElement;return a;}
function host(el){if(el&&el.isContentEditable)while(el.parentElement&&el.parentElement.isContentEditable)el=el.parentElement;return el;}
function mute(el){el=host(el);if(!editable(el))return;if(!el.hasAttribute(ATTR)){el.setAttribute(ATTR,el.getAttribute('inputmode')||'');muted.push(el);}if(el.getAttribute('inputmode')!=='none')el.setAttribute('inputmode','none');}
function unmuteAll(){for(var i=0;i<muted.length;i++){var el=muted[i],o=el.getAttribute(ATTR);if(o)el.setAttribute('inputmode',o);else el.removeAttribute('inputmode');el.removeAttribute(ATTR);}muted=[];}
function post(m){try{P.postMessage(m,P===window?location.origin:${target});}catch(_){}}
function setOn(v){v=!!v;if(v===on)return;on=v;if(on)mute(focused());else unmuteAll();}
addEventListener('pointerdown',function(e){if(on)mute(deepTarget(e));},true);
addEventListener('focusin',function(e){var t=deepTarget(e);if(on)mute(t);if(editable(t)&&coarse()){clearTimeout(blurTimer);post({type:'aura.keyboard.field',focused:true});}},true);
addEventListener('pointerup',function(e){var t=deepTarget(e);if(t&&t.closest&&t.closest('button,a[href],select,label,summary,[role=button],[role=menuitem],[role=tab],[role=checkbox],[role=switch]'))return;setTimeout(function(){if(coarse()&&document.hasFocus()&&editable(focused())){clearTimeout(blurTimer);post({type:'aura.keyboard.field',focused:true});}},0);},true);
addEventListener('focusout',function(e){if(!editable(deepTarget(e))||!coarse())return;clearTimeout(blurTimer);blurTimer=setTimeout(function(){var f=focused();if(!editable(f)&&!(P!==window&&f&&f.tagName==='IFRAME'))post({type:'aura.keyboard.field',focused:false});},200);},true);
addEventListener('message',function(ev){${guard}var d=ev.data;if(!d||d.type!=='aura.keyboard.policy'||ev.source!==P)return;setOn(d.suppressNative);});
post({type:'aura.keyboard.hello'});
}catch(_){}})();`;

// The shell's own document (KeyboardOverlay): the top window reports to itself at its own origin.
export const NATIVE_KEYBOARD_JS = nativeKeyboardJs('window.parent', "'*'", '');

/**
 * Whether a text field of this document has the focus NOW: the script's own
 * `editable(focused())`, for the shell's document. A `field` message is a
 * report of a moment that has passed by the time it is dispatched; the shell
 * checks its own document's reports against the present before Auto opens the
 * keyboard. An owner dialog's showModal() focuses its first text field for an
 * instant before ownerDialog.ts gives the focus to the dialog itself; the
 * stale "focused" of that instant opened the keyboard, and the "left" after
 * it closed it again 0.3-0.9 s later (WebKit's timers), inside the dialog's
 * 1 s pointer guard and after an early tap there (C15, packet B).
 */
export function shellFieldFocused(doc: Document): boolean {
  let a: Element | null = doc.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  if (!a || (a as HTMLInputElement).disabled || (a as HTMLInputElement).readOnly) return false;
  if ((a as HTMLElement).isContentEditable) return true;
  if (a.tagName === 'TEXTAREA') return true;
  return a.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number|)$/i.test((a as HTMLInputElement).type || '');
}
