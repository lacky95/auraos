/* The phone menu of the shared status bar (nav.css, sync-nav.mjs). The source
   only: sync-nav.mjs inlines it into every page's <head>. Running there, before
   the bar renders, it marks the page as having JS, so the menu is collapsed
   from the first paint. Without JS the links wrap under the wordmark instead. */
(function () {
  document.documentElement.setAttribute("data-nav-js", "");

  function init() {
    var bar = document.querySelector("[data-nav]");
    if (!bar) return;
    var btn = bar.querySelector("[data-nav-toggle]");
    var list = bar.querySelector("[data-nav-menu]");
    var phone = window.matchMedia("(max-width:720px)");

    function isOpen() { return btn.getAttribute("aria-expanded") === "true"; }
    function set(open) {
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) bar.setAttribute("data-open", ""); else bar.removeAttribute("data-open");
    }

    btn.addEventListener("click", function () { set(!isOpen()); });
    list.addEventListener("click", function (e) { if (e.target.closest("a")) set(false); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && isOpen()) { set(false); btn.focus(); }
    });
    document.addEventListener("click", function (e) { if (isOpen() && !bar.contains(e.target)) set(false); });
    bar.addEventListener("focusout", function (e) {
      if (e.relatedTarget && !bar.contains(e.relatedTarget)) set(false);
    });
    /* a click into a framed site never reaches this document; the window blurs */
    window.addEventListener("blur", function () { set(false); });
    var wide = function (e) { if (!e.matches) set(false); };
    if (phone.addEventListener) phone.addEventListener("change", wide); else phone.addListener(wide);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
