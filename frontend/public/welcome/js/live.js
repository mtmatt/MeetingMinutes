/* Minutes · 會議紀錄, the public page: fills the live facts from the site's own API.
   - GET /api/auth/state   { registration: boolean }  -> shows 建立帳號 and points buy links at /register
   - GET /api/auth/pricing { onSale, packages[{ id, points, price, validDays, name }], rates, methods[], termsUrl, contact, seller }
   What is sold is a plan: a period of the service with an allowance to use in it. The page never names that
   allowance: it shows what it buys, hours of meetings with a summary each, and what an hour costs.
   The markup already holds sample plans and rates, so the page reads finished without the API;
   this only replaces them with the live values. In-page #links are pointed at the current address, so they
   stay on this page whether it is served at "/" or at "/welcome/" (the <base> would send them to /welcome/). */
(function () {
  'use strict';
  var doc = document;
  var $all = function (sel, root) { return Array.prototype.slice.call((root || doc).querySelectorAll(sel)); };

  // in-page links: "#features" resolves against <base href="/welcome/">; keep them on this document
  var here = location.pathname + location.search;
  $all('a[href^="#"]').forEach(function (a) { a.setAttribute('href', here + a.getAttribute('href')); });

  var nf = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
  var ntd = function (n) { return 'NT$' + new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 0 }).format(Math.round(n)); };
  var METHOD = { Credit: '信用卡', ATM: 'ATM 轉帳', CVS: '超商代碼' };
  var getJSON = function (url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });
  };
  var setText = function (sel, text) { $all(sel).forEach(function (el) { el.textContent = text; }); };
  var show = function (sel, on) { $all(sel).forEach(function (el) { el.hidden = !on; }); };

  var buyHref = '/login';
  var hours = function (n) { return new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 1 }).format(Math.floor(n * 10) / 10); };
  /** "標準方案" or "30 天方案" */
  var planName = function (p) { return (typeof p.name === 'string' && p.name.trim()) || (days(p) + ' 天方案'); };
  var days = function (p) { return p.validDays > 0 ? p.validDays : 30; };
  /** A summary of an hour's meeting: 30,000 tokens read, 8,000 written (said in tokens: a Chinese character is often several). */
  var summaryCost = function (r) { return 30 * (r.perKInput || 0) + 8 * (r.perKOutput || 0); };
  /** An hour of recording, transcribed. */
  var asrCost = function (r) { return (r.perMinute || 0) * 60; };
  /** An hour's meeting: an hour of recording and one summary. */
  var hourCost = function (r) { return asrCost(r) + summaryCost(r); };

  function packageRow(p, onSale, r) {
    var li = doc.createElement('li');
    li.setAttribute('data-pkg', String(p.id || ''));
    var name = doc.createElement('span');
    name.className = 'rows__name';
    name.textContent = planName(p);
    var value = doc.createElement('span');
    value.className = 'rows__value';
    value.textContent = ntd(p.price);
    var line = doc.createElement('p');
    var hour = hourCost(r);
    var asr = asrCost(r);
    line.textContent = hour > 0
      ? days(p) + ' 天內約 ' + hours(p.points / hour) + ' 小時的會議：轉錄，並每小時寫一份約 8,000 tokens 的摘要。' + (asr > 0 ? '只轉錄約 ' + hours(p.points / asr) + ' 小時。' : '')
      : days(p) + ' 天內使用會議轉錄與摘要。';
    li.append(name, value, line);
    if (onSale) {
      var a = doc.createElement('a');
      a.className = 'btn btn--secondary';
      a.href = buyHref;
      a.setAttribute('data-buy', '');
      a.textContent = '選擇此方案';
      li.append(a);
    }
    return li;
  }

  function applyPricing(b) {
    if (!b || typeof b !== 'object') return;
    var pkgs = Array.isArray(b.packages) ? b.packages.filter(function (p) { return p && p.points > 0 && p.price >= 0; }) : [];
    var onSale = b.onSale !== false;
    var full = b.paidUsersFull === true;
    var r = b.rates || {};

    // the plans
    $all('[data-prices]').forEach(function (list) {
      list.textContent = '';
      pkgs.forEach(function (p) { list.append(packageRow(p, onSale && !full, r)); });
      list.hidden = pkgs.length === 0;
    });
    show('[data-prices-none]', pkgs.length === 0);
    show('[data-sale-soon]', pkgs.length > 0 && !onSale);
    show('[data-sale-full]', pkgs.length > 0 && onSale && full);

    // "服務方案 NT$100 起": the cheapest plan
    if (pkgs.length) {
      var low = Math.min.apply(null, pkgs.map(function (p) { return p.price; }));
      setText('[data-price-from]', ntd(low));
    }
    show('[data-price-from-wrap]', pkgs.length > 0);

    // a summary, in minutes of transcription it uses as much as
    if (r.perMinute > 0) setText('[data-sum-minutes]', nf.format(Math.round(summaryCost(r) / r.perMinute)));
    // what an hour's meeting costs on the plan that makes it cheapest
    if (typeof r.perMinute === 'number') {
      var fullHour = hourCost(r);
      var best = pkgs.slice().sort(function (x, y) { return x.price / x.points - y.price / y.points; })[0];
      if (best && fullHour > 0) {
        setText('[data-hour-pack]', planName(best));
        setText('[data-hour-asr-price]', ntd(asrCost(r) * best.price / best.points));
        setText('[data-hour-price]', ntd(fullHour * best.price / best.points));
      }
      show('[data-hour-wrap]', !!best && fullHour > 0);
    }

    // the one-hour example beside the plans: the real rates, and the smallest plan that covers the hour
    if (typeof r.perMinute === 'number' && pkgs.length) {
      var asr = asrCost(r);
      var sum = summaryCost(r);
      var total = asr + sum;
      var bySize = pkgs.slice().sort(function (x, y) { return x.points - y.points; });
      var pack = bySize.filter(function (p) { return p.points >= total; })[0] || bySize[bySize.length - 1];
      var unit = pack.price / pack.points;
      setText('[data-ex-pack-name]', planName(pack));
      setText('[data-ex-pack-price]', ntd(pack.price));
      setText('[data-ex-pack-hours]', total > 0 ? hours(pack.points / total) : '–');
      setText('[data-ex-asr-ntd]', ntd(asr * unit));
      setText('[data-ex-sum-ntd]', ntd(sum * unit));
      setText('[data-ex-ntd]', ntd(total * unit));
    }
    show('[data-example]', pkgs.length > 0);

    // payment methods: 信用卡、ATM 轉帳或超商代碼
    if (Array.isArray(b.methods) && b.methods.length) {
      var names = b.methods.map(function (m) { return METHOD[m] || String(m); });
      var text = names.length > 1 ? names.slice(0, -1).join('、') + '或' + names[names.length - 1] : names[0];
      setText('[data-methods]', text);
    }

    // terms and contact
    if (typeof b.termsUrl === 'string' && b.termsUrl) $all('a[data-terms]').forEach(function (a) { a.href = b.termsUrl; });
    var c = typeof b.contact === 'string' ? b.contact.trim() : '';
    if (c) {
      var href = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c) ? 'mailto:' + c : (/^https?:\/\//i.test(c) ? c : '');
      if (href) $all('a[data-contact]').forEach(function (a) { a.href = href; });
    }

    // who sells the plans: name, email and phone (payment services ask for them on the sales page)
    var s = b.seller && typeof b.seller === 'object' ? b.seller : null;
    $all('[data-seller]').forEach(function (el) {
      el.textContent = '';
      if (!s) { el.hidden = true; return; }
      var parts = [];
      if (s.name) parts.push(doc.createTextNode('賣家：' + s.name));
      if (s.email) { var m = doc.createElement('a'); m.href = 'mailto:' + s.email; m.textContent = s.email; parts.push(m); }
      if (s.phone) { var t = doc.createElement('a'); t.href = 'tel:' + String(s.phone).replace(/[^0-9+]/g, ''); t.textContent = s.phone; parts.push(t); }
      parts.forEach(function (node, i) { if (i) el.append(doc.createTextNode('・')); el.append(node); });
      el.hidden = parts.length === 0;
    });
  }

  function applyState(s) {
    var open = !!(s && s.registration === true);
    show('[data-register]', open);
    buyHref = open ? '/register' : '/login';
    $all('a[data-buy]').forEach(function (a) { a.href = buyHref; });
  }

  var state = getJSON('/api/auth/state').then(applyState, function () {});
  var pricing = getJSON('/api/auth/pricing');
  Promise.all([state, pricing.catch(function () { return null; })]).then(function (res) { if (res[1]) applyPricing(res[1]); });
})();
