// ==UserScript==
// @name         Joseph report filler
// @description  Fills the savings calculator with the details Joseph collected. Open it from the Fill link in Joseph's text.
// @version      1.1
// @match        https://energyaffordabilityservices.com/calculators/savings-report/*
// @run-at       document-idle
// @grant        none
// @inject-into  page
// @noframes
// @downloadURL  https://donna-hq-production.up.railway.app/joseph-filler.user.js
// @updateURL    https://donna-hq-production.up.railway.app/joseph-filler.user.js
// ==/UserScript==
(function () {
  const SERVER = "https://joseph-tools-production.up.railway.app";
  const m = location.hash.match(/joseph=(\d{4})\.([a-f0-9]{24})/);
  if (!m) return;
  const code = m[1], token = m[2];
  history.replaceState(null, "", location.pathname); // keep the token out of the address bar

  const bar = document.createElement("div");
  bar.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#1a7f37;color:#fff;font:600 15px/1.35 -apple-system,system-ui,sans-serif;padding:12px 14px;box-shadow:0 2px 8px rgba(0,0,0,.25)";
  const msg = document.createElement("div"); bar.appendChild(msg);
  const btn = document.createElement("button");
  btn.style.cssText = "display:none;margin-top:8px;padding:9px 14px;border:0;border-radius:8px;background:#fff;color:#1a7f37;font:700 15px system-ui";
  bar.appendChild(btn);
  document.body.appendChild(bar);
  const say = (t, bad) => { msg.textContent = t; bar.style.background = bad ? "#b42318" : "#1a7f37"; };
  say("Joseph report " + code + ": loading details…");

  const inSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const selSet = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
  const missed = new Set(); const touched = new WeakSet();
  // Anything you type yourself is left alone.
  document.addEventListener("input", e => { if (e.isTrusted) touched.add(e.target); }, true);
  document.addEventListener("change", e => { if (e.isTrusted) touched.add(e.target); }, true);
  let data = null;

  function put(el, v) {
    if (el.tagName === "SELECT") {
      const want = String(v).toLowerCase();
      const opt = [...el.options].find(o => o.value.toLowerCase() === want) || [...el.options].find(o => o.text.trim().toLowerCase() === want);
      if (!opt) return false;
      selSet.call(el, opt.value);
    } else {
      inSet.call(el, String(v));
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function fillStep() {
    if (!data) return;
    const form = document.querySelector("form"); if (!form) return;
    form.querySelectorAll("details").forEach(d => { d.open = true; });
    for (const [k, v] of Object.entries(data)) {
      if (v === null || v === undefined || v === "" || typeof v === "object") continue;
      const el = document.getElementById("s-" + k);
      if (!el || touched.has(el)) continue;
      // Re-check every pass: the page can reset fields while it finishes loading.
      if (el.tagName === "SELECT") { const w = String(v).toLowerCase(); const cur = el.options[el.selectedIndex]; if (cur && (cur.value.toLowerCase() === w || cur.text.trim().toLowerCase() === w)) { missed.delete(k); continue; } }
      else if (el.value === String(v)) { missed.delete(k); continue; }
      if (put(el, v)) missed.delete(k); else missed.add(k);
    }
    const a = document.getElementById("s-address"); if (a && document.activeElement === a) a.blur();
    say(missed.size
      ? "Joseph report " + code + ": filled, but check these by hand: " + [...missed].join(", ")
      : "Joseph report " + code + ": filled. Check each step, tap Continue, then Create my savings report.", missed.size > 0);
  }

  // The calculator makes its own share link after "Create my savings report". Catch it as it arrives.
  let shareLink = null;
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    const p = realFetch.apply(this, arguments);
    const url = String(input && input.url || input);
    if (/\/api\/savings-report\/share/.test(url)) p.then(r => r.clone().json()).then(j => {
      if (j && (j.redirectUrl || j.path)) { shareLink = j.redirectUrl || new URL(j.path, location.origin).href; watchForLink(); }
    }).catch(() => {});
    return p;
  };
  function watchForLink() {
    const box = document.querySelector(".report-share a[href]");
    const a = shareLink || (box && box.href);
    if (!a) return;
    const reply = "REPORT " + code + " " + a;
    btn.style.display = "block"; btn.textContent = "Copy reply for Joseph";
    say("Report ready. Tap the button, then paste it as your reply to Joseph's text.");
    btn.onclick = async () => {
      try { await navigator.clipboard.writeText(reply); btn.textContent = "Copied ✓ Paste it in Messages"; }
      catch (e) { prompt("Copy this and reply to Joseph:", reply); }
    };
  }

  fetch(SERVER + "/fill/" + code + "?t=" + token)
    .then(r => r.json().then(j => ({ ok: r.ok, j })))
    .then(({ ok, j }) => {
      if (!ok) { say(j.error || "Could not load Joseph's details.", true); return; }
      data = j.fill;
      const form = document.querySelector("form"); if (form) form.scrollIntoView({ block: "start" });
      fillStep();
      let n = 0; const iv = setInterval(() => { fillStep(); if (++n > 60) clearInterval(iv); }, 500);
      let t; new MutationObserver(() => { clearTimeout(t); t = setTimeout(fillStep, 250); }).observe(document.body, { childList: true, subtree: true });
    })
    .catch(() => say("Could not reach Joseph's server. Fill this one by hand.", true));
})();
