(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const store = {
    get(key) {
      try { return localStorage.getItem(key) || ''; } catch { return ''; }
    },
    set(key, value) {
      try { localStorage.setItem(key, value); } catch { /* storage non disponibile */ }
    },
  };

  // Prefisso proprio: altre app sullo stesso dominio condividono il localStorage
  let token = store.get('spesa_token');
  let device = store.get('spesa_device');
  let items = [];
  let filter = 'all';
  let query = '';
  let sort = 'recent';
  let editingId = null;
  let lastSnapshot = '';
  const drafts = new Map(); // recensioni scritte e non ancora salvate

  const euro = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' });

  // "1.299,90 €" o "1299.9" -> numero; vuoto -> 0; testo non valido -> NaN
  function parsePrice(text) {
    let value = text.replace(/[€\s]/g, '');
    if (value.includes(',')) value = value.replace(/\./g, '').replace(',', '.');
    return /^\d*(\.\d{1,2})?$/.test(value) ? Number(value) : NaN;
  }

  // ---------- Utilità ----------

  function setStatus(message, isError = false) {
    const el = $('status');
    el.textContent = message;
    el.classList.toggle('error', isError);
  }

  function hueFor(name) {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return h;
  }

  function formatWhen(iso) {
    const d = new Date(iso);
    if (d.toDateString() === new Date().toDateString()) return 'oggi';
    return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(iconClass) {
    const i = el('i', iconClass);
    i.setAttribute('aria-hidden', 'true');
    return i;
  }

  function iconButton(iconClass, label) {
    const btn = el('button', 'icon');
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.append(icon(iconClass));
    return btn;
  }

  function externalLink(url, ...content) {
    const a = el('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.append(...content);
    return a;
  }

  // 5 stelle. Senza onChange sono di sola lettura; ritoccare il voto attuale lo azzera
  function stars(value, onChange, label) {
    const box = el('div', 'stars');
    if (!onChange) {
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', `${label}: ${value} su 5`);
      for (let n = 1; n <= 5; n += 1) box.append(icon(`${n <= value ? 'fa-solid' : 'fa-regular'} fa-star`));
      return box;
    }
    let current = value;
    const buttons = [1, 2, 3, 4, 5].map((n) => {
      const btn = iconButton('fa-regular fa-star', `${label}: ${n} su 5`);
      btn.addEventListener('click', () => {
        current = current === n ? 0 : n;
        paint();
        onChange(current);
      });
      return btn;
    });
    function paint() {
      buttons.forEach((btn, i) => {
        btn.firstChild.className = `${i < current ? 'fa-solid' : 'fa-regular'} fa-star`;
        btn.setAttribute('aria-pressed', String(i < current));
      });
    }
    paint();
    box.append(...buttons);
    return box;
  }

  // ---------- API ----------

  async function api(path, options = {}) {
    // Aperta come file locale: non c'è nessun server a cui parlare
    if (location.protocol === 'file:') {
      throw new Error('apri la pagina dall\'indirizzo del server, non come file');
    }
    let res;
    try {
      res = await fetch('api' + path, { // relativo: funziona anche sotto /nomeprogetto/
        ...options,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
        },
      });
    } catch {
      throw new Error('server non raggiungibile. Controlla la connessione (e Tailscale)');
    }

    if (res.status === 401) {
      showSetup('Token non valido. Controllalo e riprova.');
      throw new Error('unauthorized');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || 'Errore del server');
    }
    return res.status === 204 ? null : res.json();
  }

  // Esegue una modifica, ricarica la lista e mostra l'eventuale errore
  async function change(path, method, body) {
    try {
      await api(path, { method, body: body && JSON.stringify(body) });
      setStatus('');
      await refresh();
      return true;
    } catch (err) {
      if (err.message !== 'unauthorized') {
        setStatus('Operazione non riuscita: ' + err.message, true);
        $('status').scrollIntoView({ block: 'nearest' });
      }
      return false;
    }
  }

  const itemPath = (item) => '/items/' + encodeURIComponent(item.id);

  // ---------- Modulo ----------

  let formRating = 0;

  function setFormRating(value) {
    formRating = value;
    $('rating').replaceChildren(stars(value, (v) => { formRating = v; }, 'Voto'));
  }

  function syncPerson() {
    $('person').hidden = $('itemForm').elements.forWho.value !== 'other';
  }

  // Riempie il modulo con una voce da modificare, o lo svuota
  function fillForm(item) {
    editingId = item ? item.id : null;
    $('itemForm').reset();
    for (const key of ['name', 'link', 'note', 'image', 'person']) $(key).value = item ? item[key] : '';
    $('price').value = item?.price ? String(item.price).replace('.', ',') : '';
    if (item?.forOther) $('itemForm').elements.forWho.value = 'other';
    setFormRating(item ? item.rating : 0);
    syncPerson();
    $('more').open = Boolean(item && (item.note || item.image));
    $('formTitle').hidden = !item;
    $('cancelBtn').hidden = !item;
    $('saveBtn').textContent = item ? 'Salva modifiche' : 'Aggiungi';
  }

  async function submitForm(event) {
    event.preventDefault();
    const forOther = $('itemForm').elements.forWho.value === 'other';
    const body = {
      name: $('name').value.trim(),
      link: $('link').value.trim(),
      note: $('note').value.trim(),
      image: $('image').value.trim(),
      person: forOther ? $('person').value.trim() : '',
      forOther,
      rating: formRating,
      price: parsePrice($('price').value),
    };
    if (Number.isNaN(body.price)) {
      setStatus('Prezzo non valido: scrivi ad esempio 19,90.', true);
      return;
    }
    if (!body.name) {
      setStatus('Scrivi cosa vuoi comprare.', true);
      return;
    }
    const btn = $('saveBtn');
    btn.disabled = true;
    setStatus(body.link ? 'Salvo e cerco l\'anteprima…' : 'Salvo…');
    const ok = editingId
      ? await change('/items/' + encodeURIComponent(editingId), 'PATCH', body)
      : await change('/items', 'POST', { ...body, device });
    if (ok) {
      fillForm(null);
      setStatus('Salvato.');
    }
    btn.disabled = false;
  }

  // ---------- Lista ----------

  function thumbnail(item) {
    const box = el('div', 'thumb');
    const src = item.image || item.preview;
    const placeholder = () => box.replaceChildren(icon('fa-solid fa-bag-shopping'));
    if (!src) {
      placeholder();
    } else {
      const img = el('img');
      img.src = src;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', placeholder);
      box.append(img);
    }
    if (!item.link) return box;
    const a = externalLink(item.link, box);
    a.setAttribute('aria-label', 'Apri il link di ' + item.name);
    return a;
  }

  function reviewBlock(item) {
    const draft = drafts.get(item.id) || { review: item.review, reviewRating: item.reviewRating };
    const box = el('div', 'review');
    const save = el('button', 'primary small', 'Salva recensione');
    save.type = 'button';
    save.hidden = !drafts.has(item.id);
    const touch = () => {
      drafts.set(item.id, draft);
      save.hidden = false;
    };

    const row = el('div', 'rating-row');
    row.append(el('span', '', 'Recensione'), stars(draft.reviewRating, (v) => {
      draft.reviewRating = v;
      touch();
    }, 'Voto della recensione'));

    const text = el('textarea');
    text.rows = 2;
    text.maxLength = 4000;
    text.placeholder = 'Com\'è andata?';
    text.setAttribute('aria-label', 'Recensione di ' + item.name);
    text.value = draft.review;
    text.addEventListener('input', () => {
      draft.review = text.value;
      touch();
    });

    save.addEventListener('click', async () => {
      save.disabled = true;
      // La bozza si toglie prima, così la lista ricaricata mostra il testo salvato
      drafts.delete(item.id);
      document.activeElement?.blur();
      if (!await change(itemPath(item), 'PATCH', draft)) drafts.set(item.id, draft);
      save.disabled = false;
    });

    box.append(row, text, save);
    return box;
  }

  function cartButton(item) {
    const btn = el('button', item.inCart ? 'small in-cart' : 'small');
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(Boolean(item.inCart)));
    btn.append(icon(`fa-solid ${item.inCart ? 'fa-check' : 'fa-cart-plus'}`), item.inCart ? ' Nel carrello' : ' Al carrello');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      if (!await change(itemPath(item), 'PATCH', { inCart: !item.inCart })) btn.disabled = false;
    });
    return btn;
  }

  // Totale del carrello, limitato alle voci del filtro scelto
  function renderCart(shown) {
    const cart = shown.filter((i) => i.inCart && !i.bought);
    // Somma in centesimi, per non accumulare errori di arrotondamento
    const total = cart.reduce((sum, i) => sum + Math.round((i.price || 0) * 100), 0) / 100;
    const missing = cart.filter((i) => !i.price).length;
    let label = `Carrello (${cart.length})`;
    if (missing) label += `, ${missing} senza prezzo`;
    $('cartLabel').textContent = label;
    $('cartTotal').textContent = euro.format(total);
    $('cart').hidden = cart.length === 0;
  }

  function entry(item) {
    const li = el('li', 'entry');
    li.style.setProperty('--h', hueFor(item.device));

    const body = el('div', 'entry-body');
    const title = el('h3', 'entry-title');
    title.append(item.link ? externalLink(item.link, item.name) : item.name);
    const who = item.forOther ? `Per ${item.person || 'altri'}` : 'Per me';
    body.append(title, el('span', 'badge', who));
    if (item.price) body.append(el('strong', 'price', euro.format(item.price)));
    if (item.rating) body.append(stars(item.rating, null, 'Voto'));
    if (item.note) body.append(el('p', 'entry-note', item.note));

    const top = el('div', 'entry-top');
    top.append(thumbnail(item), body);

    const bought = el('label', 'check');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = item.bought;
    box.addEventListener('change', async () => {
      box.disabled = true;
      box.blur();
      if (!await change(itemPath(item), 'PATCH', { bought: box.checked })) {
        box.checked = item.bought;
        box.disabled = false;
      }
    });
    bought.append(box, el('span', '', 'Comprato'));

    const meta = el('div', 'meta');
    const when = el('time', '', formatWhen(item.bought_at || item.created_at));
    when.dateTime = item.bought_at || item.created_at;
    meta.append(el('span', 'tag', item.device), when);

    const actions = el('div', 'entry-actions');
    const editBtn = iconButton('fa-solid fa-pen', 'Modifica');
    editBtn.addEventListener('click', () => {
      fillForm(item);
      $('composer').scrollIntoView({ block: 'start' });
      $('name').focus({ preventScroll: true });
    });
    const delBtn = iconButton('fa-regular fa-trash-can', 'Elimina');
    delBtn.classList.add('delete');
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`Eliminare "${item.name}"?`)) return;
      delBtn.disabled = true;
      if (await change(itemPath(item), 'DELETE')) {
        drafts.delete(item.id);
        if (editingId === item.id) fillForm(null);
      } else {
        delBtn.disabled = false;
      }
    });
    actions.append(editBtn, delBtn);

    const foot = el('div', 'entry-foot');
    foot.append(meta, actions);
    li.append(top);
    const actionsRow = el('div', 'entry-buy');
    actionsRow.append(bought);
    if (!item.bought) actionsRow.append(cartButton(item));
    li.append(actionsRow);
    if (item.bought) li.append(reviewBlock(item));
    li.append(foot);
    return li;
  }

  // Ordina per prezzo mantenendo in fondo le voci senza prezzo
  function byPrice(a, b) {
    if (!a.price || !b.price) return Number(!a.price) - Number(!b.price);
    return sort === 'price-asc' ? a.price - b.price : b.price - a.price;
  }

  function render() {
    const snapshot = JSON.stringify([items, filter, query, sort]);
    if (snapshot === lastSnapshot) return;
    // Non ridisegnare mentre si scrive una recensione: si perderebbe il cursore
    if (document.activeElement?.closest('.review textarea')) return;
    lastSnapshot = snapshot;

    const inFilter = items.filter((i) => filter === 'all' || i.forOther === (filter === 'other'));
    const shown = inFilter.filter((i) => [i.name, i.link].some((v) => (v || '').toLowerCase().includes(query)));
    const toBuy = shown.filter((i) => !i.bought);
    const bought = shown.filter((i) => i.bought)
      .sort((a, b) => String(b.bought_at).localeCompare(String(a.bought_at)));
    if (sort !== 'recent') {
      toBuy.sort(byPrice);
      bought.sort(byPrice);
    }

    $('list').replaceChildren(...toBuy.map(entry));
    $('boughtList').replaceChildren(...bought.map(entry));
    $('boughtTitle').hidden = bought.length === 0;
    $('empty').hidden = shown.length > 0;
    $('empty').textContent = query ? 'Nessun risultato.' : 'Niente in lista.';
    renderCart(inFilter); // la ricerca non cambia il totale della spesa
  }

  async function refresh() {
    if (!token || !device) return;
    try {
      items = (await api('/items')).items;
      render();
    } catch (err) {
      if (err.message !== 'unauthorized') {
        setStatus('Impossibile caricare la lista: ' + err.message, true);
      }
    }
  }

  // ---------- Schermate ----------

  function showSetup(errorMessage = '') {
    $('deviceInput').value = device;
    $('tokenInput').value = token;
    const err = $('setupError');
    err.textContent = errorMessage;
    err.hidden = !errorMessage;
    $('setup').hidden = false;
    $('composer').hidden = true;
    $('listSection').hidden = true;
    $('deviceInput').focus();
  }

  function showApp() {
    $('setup').hidden = true;
    $('composer').hidden = false;
    $('listSection').hidden = false;
    $('deviceNote').textContent = `Salvi come: ${device}`;
  }

  // ---------- Eventi ----------

  $('setupForm').addEventListener('submit', (event) => {
    event.preventDefault();
    device = $('deviceInput').value.trim();
    token = $('tokenInput').value.trim();
    if (!device || !token) return;
    store.set('spesa_device', device);
    store.set('spesa_token', token);
    lastSnapshot = '';
    setStatus('');
    showApp();
    refresh();
  });

  $('settingsBtn').addEventListener('click', () => showSetup());
  $('itemForm').addEventListener('submit', submitForm);
  $('itemForm').addEventListener('change', syncPerson);
  $('cancelBtn').addEventListener('click', () => fillForm(null));

  $('filters').addEventListener('click', (event) => {
    const chosen = event.target.closest('button');
    if (!chosen) return;
    filter = chosen.dataset.filter;
    for (const btn of $('filters').children) btn.setAttribute('aria-pressed', String(btn === chosen));
    render();
  });

  $('search').addEventListener('input', () => {
    query = $('search').value.trim().toLowerCase();
    render();
  });
  $('sort').addEventListener('change', () => {
    sort = $('sort').value;
    render();
  });
  // Il browser può ripristinare la scelta precedente dopo un ricaricamento
  sort = $('sort').value;
  query = $('search').value.trim().toLowerCase();

  // Aggiornamento quando si torna sulla pagina e a intervalli
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 15000);

  // ---------- Avvio ----------

  fillForm(null);
  if (token && device) {
    showApp();
    refresh();
  } else {
    showSetup();
  }
})();
