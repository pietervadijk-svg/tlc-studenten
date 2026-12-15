/* ============================================================
   sync.js — koppelt rekenenmetBDONK aan de database
   - laadt bij het openen de voortgang van de server
   - slaat elke wijziging automatisch op (na 2 seconden)
   - voegt een knop "Ranglijst" toe (met titel uit de Mysterybox, als de server die meestuurt)
   Laden in <head> van rekenen/index.html:  <script src="sync.js"></script>
   Alles wat het spel bewaart met de prefix "rekenen:" gaat mee.
   ============================================================ */
(function () {
  "use strict";
  var SP = "rekenen:";
  var API = "/rekenen/api";
  var K_SYNC = SP + "_sync";     // tijdstip laatste synchronisatie met server
  var K_DIRTY = SP + "_dirty";   // er zijn lokale wijzigingen die nog niet op de server staan
  var GUARD = "rekenen-sync-herladen";
  var ls = window.localStorage;
  var proto = Storage.prototype;
  var origSet = proto.setItem, origRemove = proto.removeItem, origClear = proto.clear;

  var actief = false;      // pas na het laden van de server opslaan
  var bezig = false, nogmaals = false, timer = null, versie = 0;

  // ---------- helpers ----------
  function isSpel(k) { return typeof k === "string" && k.indexOf(SP) === 0 && k.charAt(SP.length) !== "_"; }
  function lsGet(k) { try { return ls.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { origSet.call(ls, k, v); } catch (e) {} }
  function lsDel(k) { try { origRemove.call(ls, k); } catch (e) {} }
  function stamp() { return +lsGet(K_SYNC) || 0; }
  function dirty() { return lsGet(K_DIRTY) === "1"; }

  function lokaleData() {
    var o = {};
    try {
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i);
        if (isSpel(k)) o[k.slice(SP.length)] = ls.getItem(k);
      }
    } catch (e) {}
    return o;
  }
  function aantal(o) { return Object.keys(o || {}).length; }

  // zelfde berekening als de server: verdiend = saldo + uitgegeven
  function score(d) {
    function lees(k, def) { try { return d[k] === undefined ? def : JSON.parse(d[k]); } catch (e) { return def; } }
    var s = Number(lees("munten", 0)) || 0;
    var b = lees("betaald", {}); if (b && typeof b === "object") for (var x in b) s += Number(b[x]) || 0;
    var bo = lees("bonnen", []); if (Array.isArray(bo)) bo.forEach(function (v) { s += Number(v && v.kosten) || 0; });
    return Math.round(s);
  }

  function zetServerData(data) {
    // eigen spelsleutels weghalen en servergegevens terugzetten
    var weg = [];
    for (var i = 0; i < ls.length; i++) { var k = ls.key(i); if (isSpel(k)) weg.push(k); }
    weg.forEach(lsDel);
    for (var key in data) lsSet(SP + key, data[key]);
  }

  function herlaad() {
    try { if (sessionStorage.getItem(GUARD)) return false; sessionStorage.setItem(GUARD, "1"); } catch (e) {}
    location.reload();
    return true;
  }

  // ---------- opslag van het spel volgen ----------
  proto.setItem = function (k, v) {
    origSet.call(this, k, v);
    if (this === ls && isSpel(k)) gewijzigd();
  };
  proto.removeItem = function (k) {
    origRemove.call(this, k);
    if (this === ls && isSpel(k)) gewijzigd();
  };
  proto.clear = function () {
    origClear.call(this);
    if (this === ls) gewijzigd();
  };

  function gewijzigd() {
    versie++;
    lsSet(K_DIRTY, "1");
    if (!actief) return;
    clearTimeout(timer);
    timer = setTimeout(opslaan, 2000);
  }

  // ---------- naar de server ----------
  function opslaan(force) {
    if (!actief) return;
    if (bezig) { nogmaals = true; return; }
    bezig = true;
    var mijnVersie = versie;
    var body = JSON.stringify({ data: lokaleData(), basis: stamp(), force: force === true });
    fetch(API + "/voortgang", {
      method: "PUT", credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: body
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, j: j }; });
    }).then(function (res) {
      bezig = false;
      if (res.status === 200) {
        lsSet(K_SYNC, String(res.j.updated_at));
        if (versie === mijnVersie) lsSet(K_DIRTY, "0");
        status("opgeslagen");
      } else if (res.status === 409) {
        // ander apparaat heeft nieuwere gegevens
        return conflict(res.j.server_score);
      } else if (res.status === 401) {
        actief = false; status("niet ingelogd");
      } else {
        status("fout");
      }
      if (nogmaals) { nogmaals = false; opslaan(); }
    }).catch(function () { bezig = false; status("offline"); });
  }

  function conflict(serverScore) {
    var lokaal = score(lokaleData());
    if (lokaal >= (serverScore || 0)) return opslaan(true);
    return laadVanServer(true);
  }

  // bij weggaan nog snel opslaan
  function snelOpslaan() {
    if (!actief || !dirty()) return;
    var body = JSON.stringify({ data: lokaleData(), basis: stamp() });
    if (body.length > 60000) return; // te groot voor keepalive; wordt bij volgende keer opgeslagen
    try {
      fetch(API + "/voortgang", {
        method: "PUT", credentials: "same-origin", keepalive: true,
        headers: { "Content-Type": "application/json" }, body: body
      });
    } catch (e) {}
  }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") snelOpslaan(); });
  window.addEventListener("pagehide", snelOpslaan);

  // ---------- bij openen: server laden ----------
  function laadVanServer(naConflict) {
    return fetch(API + "/voortgang", { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
      .then(function (s) {
        meldIngelogd(s && s.spelnaam);
        var lokaal = lokaleData();
        var serverHeeft = s.data && aantal(s.data) > 0;

        if (!serverHeeft) {
          // eerste keer: bestaande voortgang uit deze browser meenemen
          actief = true;
          if (aantal(lokaal) > 0) opslaan(true);
          return klaar();
        }
        if (naConflict || s.updated_at > stamp()) {
          if (!naConflict && dirty() && score(lokaal) > (s.score || 0)) {
            // in deze browser verder gekomen dan op de server
            actief = true; opslaan(true); return klaar();
          }
          zetServerData(s.data);
          lsSet(K_SYNC, String(s.updated_at));
          lsSet(K_DIRTY, "0");
          if (herlaad()) return;
        }
        actief = true;
        if (dirty()) opslaan();
        klaar();
      })
      .catch(function () { actief = false; status("offline"); klaar(); });
  }

  function meldIngelogd(spelnaam) {
    window.rsyncInfo = { ingelogd: true, spelnaam: spelnaam || null };
    setTimeout(function () {
      try { window.dispatchEvent(new CustomEvent("rsync:ingelogd", { detail: window.rsyncInfo })); } catch (e) {}
    }, 0);
  }

  // ---------- laadscherm ----------
  var sluier;
  function toonSluier() {
    sluier = document.createElement("div");
    sluier.id = "rsync-sluier";
    sluier.innerHTML = '<div>Voortgang laden…</div>';
    document.documentElement.appendChild(sluier);
    setTimeout(klaar, 5000); // nooit langer dan 5 seconden blokkeren
  }
  function klaar() {
    try { sessionStorage.removeItem(GUARD); } catch (e) {}
    if (sluier && sluier.parentNode) sluier.parentNode.removeChild(sluier);
    sluier = null;
  }

  // ---------- ranglijst ----------
  var knop, paneel, statusTekst = "";
  var pagina = 0;            // 0 = plek 1-20, 1 = plek 21-40, enz.
  var laatsteMijnScore = 0;  // verdiende munten volgens de server
  function status(t) { statusTekst = t; if (knop) knop.title = "Voortgang: " + t; var tk = document.getElementById("tK"); if (tk) tk.title = "Ranglijst · voortgang: " + t; }

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  function maakKnop() {
    knop = document.createElement("button");
    knop.id = "rsync-knop";
    knop.type = "button";
    knop.innerHTML = '<span aria-hidden="true">🏆</span> Ranglijst';
    knop.addEventListener("click", openRanglijst);
    document.body.appendChild(knop);
    status(statusTekst || "laden");
  }

  function openRanglijst() {
    if (actief && dirty()) opslaan();
    sluitRanglijst();
    pagina = 0;
    paneel = document.createElement("div");
    paneel.id = "rsync-paneel";
    paneel.innerHTML = '<div class="rs-kaart" role="dialog" aria-label="Ranglijst">' +
      '<button class="rs-x" type="button" aria-label="Sluiten">×</button>' +
      '<p class="rs-eye">rekenenmetBDONK</p><h2>Ranglijst</h2>' +
      '<div class="rs-inhoud">Laden…</div></div>';
    paneel.addEventListener("click", function (e) { if (e.target === paneel || e.target.classList.contains("rs-x")) sluitRanglijst(); });
    document.body.appendChild(paneel);
    // even wachten zodat de laatste munten zijn opgeslagen
    setTimeout(vulRanglijst, actief && dirty() ? 1200 : 0);
  }
  function sluitRanglijst() { if (paneel && paneel.parentNode) paneel.parentNode.removeChild(paneel); paneel = null; }

  // ranglijstkaart: alleen bekende opmaak (r1-r5 rand, a1-a30 achtergrond)
  function kaartKlas(k) {
    if (typeof k !== "string") return "";
    var uit = "";
    k.split("-").forEach(function (id) { if (/^(r[1-5]|a([1-9]|[12][0-9]|30))$/.test(id)) uit += " rk-" + id; });
    return uit ? " rk" + uit : "";
  }

  function avaHtml(a) {
    var svg = "";
    try { if (typeof window.rekenAvatarKop === "function") svg = window.rekenAvatarKop(a || {}) || ""; } catch (e) { svg = ""; }
    return '<span class="rs-ava" aria-hidden="true">' + svg + '</span>';
  }
  window.rsyncOpenRanglijst = function () { openRanglijst(); };
  function vulRanglijst() {
    if (!paneel) return;
    var vak = paneel.querySelector(".rs-inhoud");
    fetch(API + "/ranglijst?pagina=" + pagina, { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
      .then(function (d) {
        var m = d.mijn || {};
        var adm = !!d.admin;
        laatsteMijnScore = Number(m.score) || 0;
        function rijHtml(r) {
          var ik = m.spelnaam && r.naam === m.spelnaam;
          var beheer = adm && r.id ? '<span class="rs-beheer"><button type="button" data-id="' + r.id + '" data-actie="verberg" data-naam="' + esc(r.naam) + '">Verbergen</button><button type="button" data-id="' + r.id + '" data-actie="naamwissen" data-naam="' + esc(r.naam) + '">Naam wissen</button></span>' : '';
          return '<li class="' + (ik ? "rs-ik" : "") + kaartKlas(r.kaart) + '"><span class="rs-plek">' + r.plek + '</span>' + avaHtml(r.avatar) + '<span class="rs-naam">' + esc(r.naam) + (r.titel ? '<span class="rs-titel">' + esc(r.titel) + '</span>' : '') + beheer + '</span><span class="rs-score">' + r.score + '</span></li>';
        }
        var top = d.top || [];
        if (pagina > 0 && !top.length) { pagina = 0; vulRanglijst(); return; }
        var rijen = top.map(rijHtml).join("");
        var top3 = pagina > 0 ? (d.top3 || []).map(rijHtml).join("") : "";
        var eerste = top.length ? top[0].plek : 1, laatste = top.length ? top[top.length - 1].plek : 0;
        var lijstHtml = rijen
          ? (top3 ? '<p class="rs-kopje">Top 3</p><ol class="rs-lijst rs-top3">' + top3 + '</ol><p class="rs-kopje">Plek ' + eerste + ' tot en met ' + laatste + '</p>' : '') +
            '<ol class="rs-lijst">' + rijen + '</ol>'
          : '<p class="rs-leeg">Nog niemand in de ranglijst. Wees de eerste!</p>';
        var nav = (pagina > 0 || d.meer)
          ? '<div class="rs-nav">' +
            (pagina > 0 ? '<button type="button" class="rs-vorige">&larr; Vorige 20</button>' : '<span></span>') +
            (d.meer ? '<button type="button" class="rs-volgende">Volgende 20 &rarr;</button>' : '<span></span>') + '</div>'
          : '';
        var beheerVak = adm
          ? '<div class="rs-admin"><p class="rs-admin-kop">Beheer (alleen zichtbaar voor jou)</p>' +
            ((d.verborgen || []).length
              ? '<p>Verborgen spelers:</p><ul>' + d.verborgen.map(function (v) { return '<li><span>' + esc(v.naam) + ' · ' + v.score + '</span><button type="button" data-id="' + v.id + '" data-actie="terug" data-naam="' + esc(v.naam) + '">Terugzetten</button></li>'; }).join("") + '</ul>'
              : '<p>Er zijn geen verborgen spelers.</p>') +
            '<p class="rs-admin-melding" aria-live="polite"></p></div>'
          : '';
        var mijnRegel = m.verborgen ? 'Je staat op dit moment niet in de ranglijst. Vraag je docent waarom.' : m.spelnaam
          ? (m.plek ? 'Jij staat op plek <b>' + m.plek + '</b> van ' + d.spelers + ' met <b>' + m.score + '</b> munten verdiend.' + (m.titel ? '<br>Jouw titel: <span class="rs-titel">' + esc(m.titel) + '</span>' : '')
                    : 'Verdien munten om in de ranglijst te komen.')
          : 'Je staat nog niet in de ranglijst. Kies een spelnaam om mee te doen.';
        vak.innerHTML =
          '<p class="rs-mijn">' + mijnRegel + '</p>' +
          lijstHtml + nav +
          '<form class="rs-form"><label for="rs-naam">Jouw spelnaam <small>(andere studenten zien deze naam, gebruik dus geen achternaam)</small></label>' +
          '<div class="rs-rij"><input id="rs-naam" maxlength="20" placeholder="bijv. Rekenkoning" value="' + esc(m.spelnaam || "") + '">' +
          '<button type="submit">Opslaan</button></div>' +
          (m.spelnaam ? '<button type="button" class="rs-uit">Niet meer in de ranglijst</button>' : '') +
          '<p class="rs-melding" aria-live="polite"></p></form>' +
          '<p class="rs-uitleg">De ranglijst telt alle munten die je hebt verdiend, ook als je ze in de webshop hebt uitgegeven.</p>' + beheerVak;
        if (adm) vak.querySelectorAll("[data-actie]").forEach(function (b) { b.addEventListener("click", function () { beheerActie(b); }); });
        if (paneel && paneel.getAttribute("data-focus") === "naam") { paneel.removeAttribute("data-focus"); var inv = vak.querySelector("#rs-naam"); if (inv) inv.focus(); }
        var form = vak.querySelector(".rs-form");
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          var naam = vak.querySelector("#rs-naam").value;
          if (naam.trim() !== "" && geenMunten()) { toonGeenMunten(); return; }
          zetNaam(naam);
        });
        var vorige = vak.querySelector(".rs-vorige"), volgende = vak.querySelector(".rs-volgende");
        if (vorige) vorige.addEventListener("click", function () { naarPagina(pagina - 1); });
        if (volgende) volgende.addEventListener("click", function () { naarPagina(pagina + 1); });
        var uit = vak.querySelector(".rs-uit");
        if (uit) uit.addEventListener("click", function () { zetNaam(""); });
      })
      .catch(function () { vak.innerHTML = '<p class="rs-leeg">De ranglijst kon niet worden geladen. Probeer het later opnieuw.</p>'; });
  }

  function naarPagina(p) {
    pagina = Math.max(0, p);
    if (!paneel) return;
    var kaart = paneel.querySelector(".rs-kaart");
    var lijst = paneel.querySelector(".rs-lijst");
    if (lijst) lijst.style.opacity = ".5";
    vulRanglijst();
    if (kaart) kaart.scrollTop = 0;
  }

  // 0 munten verdiend? (lokaal en op de server)
  function geenMunten() {
    var lokaal = 0;
    try { lokaal = score(lokaleData()); } catch (e) { lokaal = 0; }
    return Math.max(lokaal, laatsteMijnScore) <= 0;
  }
  function toonGeenMunten() {
    if (!paneel) return;
    var oud = paneel.querySelector(".rs-pop"); if (oud) oud.parentNode.removeChild(oud);
    var pop = document.createElement("div");
    pop.className = "rs-pop";
    pop.innerHTML = '<div class="rs-pop-kaart" role="alertdialog" aria-modal="true" aria-labelledby="rs-pop-kop" aria-describedby="rs-pop-tekst">' +
      '<p class="rs-pop-ico" aria-hidden="true">🪙</p>' +
      '<h3 id="rs-pop-kop">Verdien eerst munten</h3>' +
      '<p id="rs-pop-tekst">Je hebt nog geen munten verdiend. Maak eerst een paar opgaven. Daarna kun je in de ranglijst verschijnen.</p>' +
      '<button type="button" class="rs-pop-ok">Oké</button></div>';
    function dicht() { if (pop.parentNode) pop.parentNode.removeChild(pop); var inv = paneel && paneel.querySelector("#rs-naam"); if (inv) inv.focus(); }
    pop.addEventListener("click", function (e) { e.stopPropagation(); if (e.target === pop || e.target.classList.contains("rs-pop-ok")) dicht(); });
    pop.addEventListener("keydown", function (e) { if (e.key === "Escape") { e.stopPropagation(); dicht(); } });
    paneel.appendChild(pop);
    var ok = pop.querySelector(".rs-pop-ok"); if (ok) ok.focus();
  }

  var ACTIE_TEKST = { verberg: "verbergen", naamwissen: "naam wissen", terug: "terugzetten" };
  function beheerActie(b) {
    if (b.getAttribute("data-zeker") !== "1") {
      b.setAttribute("data-zeker", "1");
      b.textContent = "Zeker? Klik nog een keer";
      b.classList.add("rs-zeker");
      return;
    }
    var melding = paneel && paneel.querySelector(".rs-admin-melding");
    b.disabled = true;
    fetch(API + "/admin/speler", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: Number(b.getAttribute("data-id")), actie: b.getAttribute("data-actie") })
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) { b.disabled = false; if (melding) melding.textContent = res.j.fout || "Dat lukte niet."; return; }
        vulRanglijst();
      })
      .catch(function () { b.disabled = false; if (melding) melding.textContent = "Dat lukte niet. Probeer het opnieuw."; });
  }
  window.rsyncOpenRanglijstNaam = function () { openRanglijst(); if (paneel) paneel.setAttribute("data-focus", "naam"); };

  function zetNaam(naam) {
    var melding = paneel && paneel.querySelector(".rs-melding");
    fetch(API + "/spelnaam", {
      method: "PUT", credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ spelnaam: naam })
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) { if (melding) melding.textContent = res.j.fout || "Dat lukte niet."; return; }
        if (window.rsyncInfo) window.rsyncInfo.spelnaam = res.j.spelnaam || null;
        vulRanglijst();
      })
      .catch(function () { if (melding) melding.textContent = "Dat lukte niet. Probeer het opnieuw."; });
  }

  // ---------- stijl ----------
  function stijl() {
    var css = document.createElement("style");
    css.textContent =
      '#rsync-sluier{position:fixed;inset:0;z-index:99999;background:rgba(255,255,255,.92);display:flex;align-items:center;justify-content:center;font:600 16px Montserrat,system-ui,sans-serif;color:#1d1d1b}' +
      '#rsync-knop{position:fixed;left:16px;bottom:16px;z-index:9000;border:0;border-radius:999px;padding:11px 18px;background:#F39200;color:#fff;font:700 15px Montserrat,system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.18);cursor:pointer}' +
      '#rsync-knop:hover{filter:brightness(.95)}' +
      '#rsync-paneel .rs-beheer{display:flex;gap:6px;margin-top:4px;flex-wrap:wrap}' +
      '#rsync-paneel .rs-beheer button,#rsync-paneel .rs-admin button{border:1px solid #c8423b;background:#fff;color:#a8342e;border-radius:999px;padding:3px 10px;font:700 12px Montserrat,system-ui,sans-serif;cursor:pointer}' +
      '#rsync-paneel .rs-admin button{border-color:#2f8f5b;color:#257349}' +
      '#rsync-paneel button.rs-zeker{background:#c8423b;color:#fff}' +
      '#rsync-paneel .rs-admin{margin-top:16px;padding:12px 14px;border-radius:10px;background:#fff4e5;border-left:5px solid #F39200}' +
      '#rsync-paneel .rs-admin-kop{margin:0 0 6px;font-weight:800}' +
      '#rsync-paneel .rs-admin ul{list-style:none;margin:0;padding:0;display:grid;gap:6px}' +
      '#rsync-paneel .rs-admin li{display:flex;justify-content:space-between;align-items:center;gap:8px}' +
      '#rsync-paneel .rs-admin p{margin:4px 0}' +
      '#rsync-paneel{position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px}' +
      '#rsync-paneel .rs-kaart{position:relative;background:#fff;border-radius:16px;max-width:440px;width:100%;max-height:90vh;overflow:auto;padding:24px 22px;font:15px/1.45 Montserrat,system-ui,sans-serif;color:#1d1d1b}' +
      '#rsync-paneel h2{margin:0 0 10px;font-size:24px}' +
      '#rsync-paneel .rs-eye{margin:0;color:#F39200;font-weight:700;font-size:12px;letter-spacing:.08em;text-transform:uppercase}' +
      '#rsync-paneel .rs-x{position:absolute;right:12px;top:8px;border:0;background:none;font-size:28px;cursor:pointer;color:#666}' +
      '#rsync-paneel .rs-mijn{background:#fff4e5;border-radius:10px;padding:10px 12px}' +
      '#rsync-paneel .rs-lijst{list-style:none;margin:12px 0;padding:0}' +
      '#rsync-paneel .rs-lijst li{display:flex;gap:10px;align-items:center;padding:8px 10px;border-radius:8px}' +
      '#rsync-paneel .rs-lijst li:nth-child(odd){background:#f6f6f4}' +
      '#rsync-paneel .rs-lijst li.rs-ik{background:#ffe2b8;font-weight:700}' +
      '#rsync-paneel .rs-plek{width:26px;font-weight:800;color:#F39200}' +
      '#rsync-paneel .rs-naam{flex:1;min-width:0}' +
      '#rsync-paneel .rs-ava{width:36px;height:36px;flex:0 0 36px;border-radius:50%;background:#e6f0f8;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;margin-right:8px}' +
      '#rsync-paneel .rs-ava svg{width:100%;height:100%;display:block}' +
      '#rsync-paneel .rs-titel{display:inline-block;margin-left:6px;font-size:11px;font-weight:700;color:#fff;background:#005AA7;border-radius:999px;padding:2px 8px;vertical-align:middle}' +
      '#rsync-paneel .rs-score{font-weight:700}' +
      '#rsync-paneel .rs-form{margin-top:14px;border-top:1px solid #eee;padding-top:12px}' +
      '#rsync-paneel label{font-weight:700;display:block;margin-bottom:6px}' +
      '#rsync-paneel label small{font-weight:400;color:#666}' +
      '#rsync-paneel .rs-rij{display:flex;gap:8px}' +
      '#rsync-paneel input{flex:1;font:inherit;padding:10px 12px;border:2px solid #ddd;border-radius:10px}' +
      '#rsync-paneel .rs-rij button{border:0;border-radius:10px;padding:0 16px;background:#1d1d1b;color:#fff;font:700 14px Montserrat,system-ui,sans-serif;cursor:pointer}' +
      '#rsync-paneel .rs-uit{margin-top:8px;border:0;background:none;color:#666;text-decoration:underline;cursor:pointer;font:inherit;font-size:13px;padding:0}' +
      '#rsync-paneel .rs-melding{color:#b00020;min-height:1em;margin:6px 0 0}' +
      '#rsync-paneel .rs-uitleg,#rsync-paneel .rs-leeg{color:#666;font-size:13px}' +
      '#rsync-paneel .rs-kopje{margin:12px 0 -6px;font-weight:700;font-size:13px;color:#005AA7}' +
      '#rsync-paneel .rs-top3{margin-bottom:4px}' +
      '#rsync-paneel .rs-top3 li{background:#e6f0f8!important}' +
      '#rsync-paneel .rs-nav{display:flex;justify-content:space-between;gap:8px;margin:4px 0 8px}' +
      '#rsync-paneel .rs-nav button{border:2px solid #005AA7;background:#fff;color:#005AA7;border-radius:10px;padding:10px 14px;min-height:44px;font:700 14px Montserrat,system-ui,sans-serif;cursor:pointer}' +
      '#rsync-paneel .rs-volgende{background:#005AA7!important;color:#fff!important}' +
      '#rsync-paneel .rs-pop{position:absolute;inset:0;z-index:2;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px}' +
      '#rsync-paneel .rs-pop-kaart{background:#fff;border-radius:16px;max-width:340px;width:100%;padding:22px 20px;text-align:center;font:15px/1.45 Montserrat,system-ui,sans-serif;color:#1d1d1b;border-top:6px solid #005AA7;box-shadow:0 12px 30px rgba(0,0,0,.25)}' +
      '#rsync-paneel .rs-pop-ico{font-size:34px;margin:0}' +
      '#rsync-paneel .rs-pop h3{margin:6px 0 8px;font-size:20px;color:#005AA7}' +
      '#rsync-paneel .rs-pop-ok{margin-top:10px;border:0;border-radius:10px;padding:0 28px;min-height:44px;background:#005AA7;color:#fff;font:700 15px Montserrat,system-ui,sans-serif;cursor:pointer}' +
      '@media print{#rsync-knop{display:none}}';
    document.head.appendChild(css);
  }

  // ---------- start ----------
  stijl();
  try { if (sessionStorage.getItem(GUARD)) { /* net herladen na laden van server */ } } catch (e) {}
  toonSluier();
  laadVanServer(false);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", maakKnop);
  else maakKnop();
})();
