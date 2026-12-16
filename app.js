(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const escape = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const STORE = "the-kitchen-inventory-v1";
  const DISMISSED = "the-kitchen-migration-dismissed";
  const UPLOAD_ID = /^upload-[a-f0-9-]{36}$/;
  const SCAN_ID = /^[a-f0-9-]{36}$/;
  const CONFLICT =
    "Inventory changed elsewhere — refreshed. Please re-apply your edit.";
  const overHttp = /^https?:$/.test(window.location.protocol);
  let photos = window.KITCHEN_PHOTOS;
  const { categoryFor, productFor, photoUrlFor } = window.KITCHEN_DISPLAY;
  const categories = [...new Set(window.KITCHEN_SEED.map(categoryFor))].sort();
  const locations = ["Pantry", "Fridge", "Cupboards", "Freezer", "Other"];
  const withCategory = (item) => ({ ...item, category: categoryFor(item) });
  let items = structuredClone(window.KITCHEN_SEED);
  let storageWarning = "";
  let serverMode = false,
    loadFailed = false,
    revision = 0,
    queue = Promise.resolve(),
    browserEdits = null,
    scan = null;
  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(value);
  }
  const clearBadDates = (list) =>
    Array.isArray(list)
      ? list.map((i) =>
          typeof i?.expiry === "string" && i.expiry && !validDate(i.expiry)
            ? { ...i, expiry: "" }
            : i,
        )
      : list;
  function validItems(data) {
    return (
      Array.isArray(data) &&
      data.length <= 10000 &&
      new Set(data.map((i) => i?.id)).size === data.length &&
      data.every(
        (i) =>
          i &&
          typeof i.id === "string" &&
          i.id.length < 150 &&
          typeof i.name === "string" &&
          i.name.trim() &&
          i.name.length <= 150 &&
          ["brand", "category", "shelf", "unit", "notes", "expiry"].every(
            (k) => typeof i[k] === "string" && i[k].length <= 2000,
          ) &&
          Number.isInteger(i.quantity) &&
          i.quantity >= 0 &&
          i.quantity <= 9999 &&
          locations.includes(i.location) &&
          ["clear", "likely", "unknown", "confirmed"].includes(i.confidence) &&
          ["in", "out"].includes(i.status) &&
          typeof i.shopping === "boolean" &&
          (i.photo === null ||
            UPLOAD_ID.test(i.photo) ||
            photos.some((p) => p.id === i.photo)) &&
          (i.lowStock === undefined || typeof i.lowStock === "boolean") &&
          (i.updatedAt === undefined || typeof i.updatedAt === "string") &&
          (i.itemRevision === undefined ||
            (Number.isInteger(i.itemRevision) && i.itemRevision > 0)) &&
          Array.isArray(i.position) &&
          i.position.length === 2 &&
          i.position.every((n) => Number.isFinite(n) && n >= 0 && n <= 100) &&
          (!i.expiry || validDate(i.expiry)),
      )
    );
  }
  try {
    const saved = localStorage.getItem(STORE);
    if (saved) {
      const data = JSON.parse(saved);
      data.items = clearBadDates(data.items);
      if (!validItems(data.items)) throw Error();
      items = data.items;
    }
  } catch {
    storageWarning =
      "Saved inventory could not be read. Showing the original photo inventory; export any changes to keep them.";
  }
  items = items.map(withCategory);
  let state = {
    page: "inventory",
    location: "",
    query: "",
    category: "",
    sort: "category",
    showUsed: false,
    view: "list",
    photo: null,
  };
  let editing = null,
    currentPhoto = null,
    toastTimer;
  const icons = {
    inventory:
      '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    pantry: '<path d="M4 4h16v17H4zM4 12h16M8 1v3M16 1v3M8 8h1M15 16h1"/>',
    fridge:
      '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M5 9h14M8 5v2M8 12v4"/>',
    cupboards:
      '<rect x="3" y="3" width="18" height="18" rx="1"/><path d="M12 3v18M9 10v3M15 10v3"/>',
    review: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16v1"/>',
    photos:
      '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1"/><path d="m3 17 6-5 4 3 4-5 4 5"/>',
    shopping:
      '<path d="M3 3h2l3 12h11l3-9H6M9 20h.01M18 20h.01"/><circle cx="9" cy="20" r="1"/><circle cx="18" cy="20" r="1"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    undo: '<path d="M4 10a8 8 0 1 1 0 7M4 4v6h6"/>',
  };
  const icon = (name) =>
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.inventory}</svg>`;
  const needsReview = (i) => ["likely", "unknown"].includes(i.confidence);
  const inStock = () => items.filter((i) => i.status === "in");
  const confidence = (i) =>
    ({
      clear: "Clear label",
      likely: "Likely · review",
      unknown: "Needs a look",
      confirmed: "Confirmed",
    })[i.confidence];
  function toast(message, undo) {
    clearTimeout(toastTimer);
    $("#toast").textContent = message;
    $("#toast").hidden = false;
    if (undo) {
      const b = document.createElement("button");
      b.textContent = "Undo";
      b.onclick = () => {
        undo();
        $("#toast").hidden = true;
      };
      $("#toast").append(b);
    }
    toastTimer = setTimeout(
      () => ($("#toast").hidden = true),
      undo ? 10000 : 6500,
    );
  }
  function persist(message, undo) {
    try {
      localStorage.setItem(STORE, JSON.stringify({ version: 1, items }));
      toast(message, undo);
    } catch {
      toast(
        "Browser storage is unavailable or full. Export your inventory to keep these changes.",
      );
    }
    render();
  }
  function renderStorage() {
    $("#storage-status").textContent = loadFailed
      ? "Disk inventory unavailable"
      : serverMode
        ? `Saved to disk · rev ${revision}`
        : "Browser-only fallback";
    $("#storage-note").textContent = loadFailed
      ? "Changes are paused. Reload once the server is working."
      : serverMode
        ? "Your edits are saved on this computer. Export a backup to keep a copy."
        : "Your edits are saved in this browser. Export a backup to keep a copy.";
  }
  function adopt(data) {
    revision = data.revision;
    photos = data.photos;
    items = data.items.map(withCategory);
    renderStorage();
  }
  async function api(url, method = "GET", body, headers = {}) {
    const response = await fetch(url, {
      method,
      headers: body
        ? { "Content-Type": "application/json", ...headers }
        : headers,
      body: body && JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(
        Error(data.message || `Request failed (${response.status})`),
        { status: response.status, code: data.error, data },
      );
    }
    return data;
  }
  // Mutations run one at a time so each sends the revision the last one produced.
  function send(request, message, undo, report = toast) {
    const task = queue.then(async () => {
      try {
        if (loadFailed)
          throw Error("Disk inventory is unavailable. Reload to try again.");
        const data = await request();
        adopt(data);
        render();
        if (message) toast(message, undo);
        return data;
      } catch (error) {
        if (error.status === 409 && error.data.inventory) {
          adopt(error.data.inventory);
          render();
        }
        report(
          error.code === "revision_conflict" ? CONFLICT : error.message,
        );
        return null;
      }
    });
    queue = task;
    return task;
  }
  const itemUrl = (id) => `/api/items/${encodeURIComponent(id)}`;
  const createRemote = (item, message, undo) =>
    send(
      () => api("/api/items", "POST", { baseRevision: revision, item }),
      message,
      undo,
    );
  const patchRemote = (id, patch, message, undo) =>
    send(
      () => api(itemUrl(id), "PATCH", { baseRevision: revision, patch }),
      message,
      undo,
    );
  const deleteRemote = (id, message, undo) =>
    send(
      () =>
        api(itemUrl(id), "DELETE", undefined, {
          "If-Match": String(revision),
        }),
      message,
      undo,
    );
  const replaceRemote = (backup, message, undo) =>
    send(
      () =>
        api("/api/inventory", "PUT", { baseRevision: revision, ...backup }),
      message,
      undo,
    );
  function change(item, patch, message, undo) {
    if (serverMode || loadFailed) {
      patchRemote(item.id, patch, message, undo);
    } else {
      Object.assign(item, patch);
      persist(message, undo);
    }
  }
  function navigate(page, location = "") {
    state.page = page;
    state.location = location;
    state.photo = null;
    state.query = "";
    state.category = "";
    $("#search").value = "";
    $("#category").value = "";
    render();
  }
  function navButton(page, label, ico, count, location = "") {
    const active =
      state.page === page &&
      (page !== "inventory" || state.location === location);
    return `<button class="nav-item ${active ? "active" : ""}" data-page="${page}" data-location="${location}" ${active ? 'aria-current="page"' : ""}><span class="nav-icon">${icon(ico)}</span>${label}<span class="count">${count}</span></button>`;
  }
  function renderNav() {
    const stock = inStock();
    $("#navigation").innerHTML =
      navButton("inventory", "All food", "inventory", stock.length) +
      ["Pantry", "Fridge", "Cupboards"]
        .map((l) =>
          navButton(
            "inventory",
            l,
            l.toLowerCase(),
            stock.filter((i) => i.location === l).length,
            l,
          ),
        )
        .join("") +
      '<div class="nav-divider"></div>' +
      navButton(
        "review",
        "To review",
        "review",
        stock.filter(needsReview).length,
      ) +
      navButton(
        "shopping",
        "Shopping list",
        "shopping",
        items.filter((i) => i.shopping).length,
      ) +
      navButton("photos", "Source photos", "photos", photos.length);
  }
  function filtered() {
    const q = state.query.trim().toLocaleLowerCase();
    return items
      .filter(
        (i) =>
          (state.page === "shopping"
            ? i.shopping
            : state.showUsed || i.status === "in") &&
          (state.page !== "review" || needsReview(i)) &&
          (!state.location || i.location === state.location) &&
          (!state.photo || i.photo === state.photo) &&
          (!state.category || i.category === state.category) &&
          (!q ||
            [i.name, i.brand, i.category, i.shelf, i.notes, i.location]
              .join(" ")
              .toLocaleLowerCase()
              .includes(q)),
      )
      .sort(
        (a, b) =>
          (state.sort === "category"
            ? a.category.localeCompare(b.category)
            : state.sort === "location"
              ? a.location.localeCompare(b.location)
              : state.sort === "review"
                ? Number(needsReview(b)) - Number(needsReview(a))
                : 0) || a.name.localeCompare(b.name),
      );
  }
  function thumb(i) {
    const fallback = i.photo
      ? `<span class="photo-crop" style="background-image:url('${escape(photoUrlFor(i.photo))}');background-position:${i.position[0]}% ${i.position[1]}%" role="img" aria-label="Detail from source photo"></span>`
      : '<span class="food-symbol" aria-hidden="true">◒</span>';
    const product = productFor(i);
    return (
      fallback +
      (product
        ? `<img class="product-photo" style="--product-scale:${product.scale || 1}" src="${escape(product.asset)}" alt="${escape(product.brand)} ${escape(product.name)} — ${product.kind === "ingredient" ? "ingredient" : "product"} reference photo" loading="lazy">`
        : "")
    );
  }
  function renderRows(result) {
    if (state.sort !== "category") return result.map(row).join("");
    const groups = new Map();
    for (const item of result) {
      if (!groups.has(item.category)) groups.set(item.category, []);
      groups.get(item.category).push(item);
    }
    return [...groups]
      .map(
        ([category, entries]) =>
          `<section class="food-group" aria-label="${escape(category)}"><h3 class="category-heading">${escape(category)} <span>${entries.length}</span></h3><div class="group-items">${entries.map(row).join("")}</div></section>`,
      )
      .join("");
  }
  function row(i) {
    return `<article class="item-row ${i.status === "out" ? "is-used" : ""}" data-id="${escape(i.id)}">
      <button class="food-main" data-action="edit" aria-label="Edit ${escape(i.name)}"><span class="food-thumbnail">${thumb(i)}</span><span><span class="food-name">${escape(i.name)}</span><span class="food-brand">${escape(i.brand || i.category)}</span></span></button>
      <div class="item-location">${escape(i.location)}<small>${escape(i.shelf)}</small></div>
      <div class="quantity">${i.quantity} ${escape(i.unit)}<small>${i.unit === "group" ? "count uncertain" : "recorded count"}${i.expiry ? ` · Date: ${escape(i.expiry)}` : ""}</small></div>
      <div class="item-confidence"><span class="badge ${i.status === "out" ? "used" : needsReview(i) ? "review" : ""}">${i.status === "out" ? "Used up" : confidence(i)}</span>${i.lowStock && i.status === "in" ? ' <span class="badge low">Running low</span>' : ""}</div>
      <div class="row-actions"><button class="icon-button ${i.shopping ? "selected" : ""}" data-action="shopping" aria-pressed="${i.shopping}" aria-label="${i.shopping ? "Remove" : "Add"} ${escape(i.name)} ${i.shopping ? "from" : "to"} shopping list" title="${i.shopping ? "Remove from" : "Add to"} shopping list">${icon("shopping")}</button><button class="icon-button" data-action="stock" aria-label="Mark ${escape(i.name)} ${i.status === "in" ? "used up" : "in stock"}" title="${i.status === "in" ? "Mark used up" : "Restore to inventory"}">${icon(i.status === "in" ? "check" : "undo")}</button></div></article>`;
  }
  function renderCategories() {
    $("#category").innerHTML =
      '<option value="">All categories</option>' +
      [...new Set([...categories, ...items.map((i) => i.category)])]
        .sort()
        .map((c) => `<option>${escape(c)}</option>`)
        .join("");
    $("#category").value = state.category;
  }
  function render() {
    renderCategories();
    renderNav();
    const stock = inStock(),
      review = stock.filter(needsReview).length;
    $("#stats").innerHTML = [
      [
        "Foods on hand",
        stock.length,
        "distinct inventory entries",
        "inventory",
      ],
      [
        "Storage spaces",
        new Set(stock.map((i) => i.location)).size,
        "pantry, fridge & beyond",
        "cupboards",
      ],
      ["Source photos", photos.length, "your kitchen, documented", "photos"],
      ["To take a closer look", review, "identifications to confirm", "review"],
    ]
      .map(
        ([t, n, s, ic]) =>
          `<div class="stat"><div class="stat-title">${t}<span class="stat-icon">${icon(ic)}</span></div><div class="stat-number">${n}</div><small>${s}</small></div>`,
      )
      .join("");
    const copy =
      state.page === "review"
        ? [
            "Let’s take a closer look.",
            "A few labels are hidden. Your eyes can fill in the gaps.",
            "To review",
            "Open an entry to compare the photo and confirm what you have.",
          ]
        : state.page === "shopping"
          ? [
              "Room for a few more things.",
              "Your next shop starts with what’s missing.",
              "Shopping list",
              "Use the cart button to add or remove food from this list.",
            ]
          : state.page === "photos"
            ? [
                "A peek behind the doors.",
                "The original photos behind your kitchen inventory.",
                "Source photos",
                "",
              ]
            : state.location
              ? [
                  `Inside your ${state.location.toLowerCase()}.`,
                  "Everything spotted here, with a place to find it.",
                  state.location,
                  `Food photographed in your ${state.location.toLowerCase()}.`,
                ]
              : [
                  "A well-stocked little world.",
                  "Your shelves, brought together. Less searching, more cooking.",
                  "All food",
                  "A little of everything, all in one place.",
                ];
    $("#page-title").textContent = copy[0];
    $("#page-subtitle").textContent = copy[1];
    $("#list-title").innerHTML =
      `${escape(copy[2])} <span id="result-count"></span>`;
    $("#list-description").textContent = copy[3];
    $("#breadcrumb").innerHTML = `My kitchen <span>/</span> ${escape(copy[2])}`;
    $("#inventory-section").hidden = state.page === "photos";
    $("#photos-section").hidden = state.page !== "photos";
    $("#photo-banner").hidden =
      photos.length === 0 ||
      state.page === "photos" ||
      state.page === "shopping";
    $("#photo-stack").innerHTML = photos
      .slice(0, 2)
      .map(
        (p) =>
          `<img src="${escape(photoUrlFor(p.id))}" alt="${escape(p.title)}" />`,
      )
      .join("");
    $("#photo-banner-copy").textContent =
      `Built from your ${photos.length} ${photos.length === 1 ? "photo" : "photos"}. Visible packages counted; amounts and dates need a closer look.`;
    $("#location-filters").innerHTML = [
      "",
      ...locations.filter(
        (l) =>
          ["Pantry", "Fridge", "Cupboards"].includes(l) ||
          items.some((i) => i.location === l),
      ),
    ]
      .map(
        (l) =>
          `<button class="chip ${state.location === l ? "active" : ""}" data-filter="${l}" aria-pressed="${state.location === l}">${l || "Everywhere"} <span>${stock.filter((i) => !l || i.location === l).length}</span></button>`,
      )
      .join("");
    if (state.photo) {
      const p = photos.find((p) => p.id === state.photo);
      $("#list-description").innerHTML =
        `From ${escape(p.title)}. <button class="text-button" id="clear-photo">Clear photo filter ×</button>`;
    }
    const result = filtered();
    $("#result-count").textContent = result.length;
    $("#items").className = `items ${state.view === "grid" ? "grid" : ""}`;
    $("#items").innerHTML = result.length
      ? '<div class="table-heading" aria-hidden="true"><span>FOOD & BRAND</span><span>LOCATION</span><span>QUANTITY</span><span>IDENTIFICATION</span><span></span></div>' +
        renderRows(result)
      : `<div class="empty"><h3>${state.page === "shopping" ? "Nothing on your list yet." : state.page === "review" && !state.query && !state.location && !state.category ? "All caught up." : "No food found here."}</h3><p>${state.page === "shopping" ? "Tap a cart beside any food to add it to your next shop." : "Try another search or location, or add a food yourself."}</p><button class="button" id="clear-filters">${state.page === "shopping" ? "Browse your food" : "Clear filters"}</button></div>`;
    $("#list-view").setAttribute("aria-pressed", String(state.view === "list"));
    $("#grid-view").setAttribute("aria-pressed", String(state.view === "grid"));
    $("#photo-grid").innerHTML = photos.length
      ? photos
          .map(
            (p) =>
              `<button class="photo-card" data-photo="${escape(p.id)}"><img src="${escape(photoUrlFor(p.id))}" alt="${escape(p.title)}" loading="lazy"><div class="photo-card-text"><h3>${escape(p.title)}</h3><p>${escape(p.description)}</p><small>${items.filter((i) => i.photo === p.id).length} entries identified <span aria-hidden="true">↗</span></small></div></button>`,
          )
          .join("")
      : '<div class="empty"><h3>No shelf photos yet.</h3><p>Use Scan photos to upload a pantry, fridge, or cupboard photo and review the proposed inventory updates.</p></div>';
  }
  function editItem(id) {
    editing = id || null;
    const i = items.find((i) => i.id === id) || {
      name: "",
      brand: "",
      category: "Produce",
      location: state.location || "Pantry",
      shelf: "",
      quantity: 1,
      unit: "package",
      confidence: "confirmed",
      expiry: "",
      notes: "",
      status: "in",
      shopping: state.page === "shopping",
    };
    $("#dialog-title").textContent = id
      ? "Food details"
      : "Add something to your kitchen";
    $("#dialog-eyebrow").textContent = id
      ? "A CLOSER LOOK"
      : "MAKE YOURSELF AT HOME";
    const form = $("#item-form");
    form.elements.category.innerHTML = [...new Set([...categories, i.category])]
      .sort()
      .map((c) => `<option>${escape(c)}</option>`)
      .join("");
    [
      "name",
      "brand",
      "category",
      "location",
      "shelf",
      "quantity",
      "unit",
      "confidence",
      "expiry",
      "notes",
    ].forEach((k) => (form.elements[k].value = i[k]));
    form.elements.lowStock.checked = Boolean(i.lowStock);
    form.elements.used.checked = i.status === "out";
    form.elements.shopping.checked = i.shopping;
    $("#delete-item").hidden = !id;
    $("#item-evidence").innerHTML = i.photo
      ? `<div class="evidence"><img src="${escape(photoUrlFor(i.photo))}" alt="Source shelf photo"><div><p>${escape(photos.find((p) => p.id === i.photo)?.title ?? "Source photo")} · ${confidence(i)}</p><button type="button" id="inspect-source">View original photo & item location ↗</button></div></div>`
      : "";
    const product = productFor(i);
    if (product) {
      const host = new URL(product.source).hostname.replace(/^www\./, "");
      $("#item-evidence").insertAdjacentHTML(
        "afterbegin",
        `<div class="product-reference"><img src="${escape(product.asset)}" alt="${escape(i.name)}"><div><h3>${escape(i.name)}</h3><p>${product.kind === "ingredient" ? "Ingredient reference photo" : "Product reference photo · packaging may vary"}</p><a href="${escape(product.source)}" target="_blank" rel="noopener noreferrer">Photo: ${escape(host)} ↗</a><small>Your shelf photo below records what you actually have.</small></div></div>`,
      );
    }
    if (i.photo) $("#inspect-source").onclick = () => openPhoto(i.photo, i);
    $("#item-dialog").showModal();
  }
  function openPhoto(id, item = null) {
    const p = photos.find((p) => p.id === id);
    if (!p) return;
    currentPhoto = id;
    $("#photo-title").textContent = p.title;
    $("#source-photo").src = photoUrlFor(id);
    $("#source-photo").alt = p.title;
    $("#original-photo").href = photoUrlFor(id);
    $("#photo-note").textContent = item
      ? `${item.name}: ${item.notes} The ring marks the approximate location in the photo.`
      : `${p.description}. ${items.filter((i) => i.photo === id).length} inventory entries are linked to this photo. Some hidden items could not be identified.`;
    $("#photo-marker").hidden = !item;
    if (item) {
      $("#photo-marker").style.left = `${item.position[0]}%`;
      $("#photo-marker").style.top = `${item.position[1]}%`;
    }
    $("#photo-dialog").showModal();
  }
  $("#navigation").onclick = (e) => {
    const b = e.target.closest("[data-page]");
    if (b) navigate(b.dataset.page, b.dataset.location);
  };
  $(".brand").onclick = (e) => {
    e.preventDefault();
    navigate("inventory");
  };
  $("#location-filters").onclick = (e) => {
    const b = e.target.closest("[data-filter]");
    if (b) {
      state.location = b.dataset.filter;
      render();
    }
  };
  $("#items").onclick = (e) => {
    if (e.target.closest("#clear-filters")) {
      state.showUsed = false;
      $("#show-used").checked = false;
      navigate("inventory");
      return;
    }
    const b = e.target.closest("[data-action]"),
      r = e.target.closest("[data-id]");
    if (!b || !r) return;
    const i = items.find((i) => i.id === r.dataset.id);
    if (b.dataset.action === "edit") editItem(i.id);
    if (b.dataset.action === "shopping") {
      const shopping = !i.shopping;
      change(
        i,
        { shopping },
        shopping
          ? "Added to your shopping list."
          : "Removed from your shopping list.",
      );
    }
    if (b.dataset.action === "stock") {
      const before = i.status;
      const status = before === "in" ? "out" : "in";
      change(
        i,
        { status },
        status === "out" ? "Marked as used up." : "Restored to your inventory.",
        () =>
          change(
            items.find((item) => item.id === i.id) ?? i,
            { status: before },
            "Change undone.",
          ),
      );
    }
  };
  $("#list-description").onclick = (e) => {
    if (e.target.id === "clear-photo") {
      state.photo = null;
      render();
    }
  };
  $("#search").oninput = (e) => {
    state.query = e.target.value;
    render();
  };
  $("#category").onchange = (e) => {
    state.category = e.target.value;
    render();
  };
  $("#sort").onchange = (e) => {
    state.sort = e.target.value;
    render();
  };
  $("#show-used").onchange = (e) => {
    state.showUsed = e.target.checked;
    render();
  };
  $("#list-view").onclick = () => {
    state.view = "list";
    render();
  };
  $("#grid-view").onclick = () => {
    state.view = "grid";
    render();
  };
  $("#view-photos").onclick = () => navigate("photos");
  $("#add-item").onclick = () => editItem();
  $("#photo-grid").onclick = (e) => {
    const b = e.target.closest("[data-photo]");
    if (b)
      openPhoto(photos.find((p) => String(p.id) === b.dataset.photo)?.id);
  };
  $("#close-photo").onclick = () => $("#photo-dialog").close();
  $("#show-photo-items").onclick = () => {
    $("#photo-dialog").close();
    $("#item-dialog").close();
    navigate("inventory");
    state.photo = currentPhoto;
    render();
    $("#inventory-section").scrollIntoView({ behavior: "smooth" });
  };
  document
    .querySelectorAll(".close-dialog")
    .forEach((b) => (b.onclick = () => $("#item-dialog").close()));
  $("#item-form").onsubmit = (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.elements.name.value.trim() || !form.elements.unit.value.trim()) {
      toast("Enter a food name and a unit.");
      return;
    }
    const values = {};
    [
      "name",
      "brand",
      "category",
      "location",
      "shelf",
      "unit",
      "confidence",
      "expiry",
      "notes",
    ].forEach((k) => (values[k] = form.elements[k].value.trim()));
    values.quantity = Number(form.elements.quantity.value);
    values.status = form.elements.used.checked ? "out" : "in";
    values.shopping = form.elements.shopping.checked;
    values.lowStock = form.elements.lowStock.checked;
    $("#item-dialog").close();
    const saved = "Saved to your kitchen.";
    let i = items.find((i) => i.id === editing);
    if (i) {
      const patch = Object.fromEntries(
        Object.entries(values).filter(
          ([k, value]) => value !== (k === "lowStock" ? Boolean(i[k]) : i[k]),
        ),
      );
      if (Object.keys(patch).length) change(i, patch, saved);
      else toast(saved);
      return;
    }
    i = {
      id: crypto.randomUUID ? crypto.randomUUID() : `manual-${Date.now()}`,
      photo: null,
      position: [50, 50],
      ...values,
    };
    if (serverMode || loadFailed) createRemote(i, saved);
    else {
      items.push(i);
      persist(saved);
    }
  };
  $("#delete-item").onclick = () => {
    const index = items.findIndex((i) => i.id === editing);
    if (index < 0) return;
    const removed = items[index];
    const message = "Food removed from your inventory.";
    $("#item-dialog").close();
    if (serverMode || loadFailed) {
      deleteRemote(removed.id, message, () =>
        createRemote(removed, "Food restored."),
      );
      return;
    }
    items.splice(index, 1);
    persist(message, () => {
      items.splice(index, 0, removed);
      persist("Food restored.");
    });
  };
  function exportInventory() {
    const blob = new Blob(
      [
        JSON.stringify(
          { version: 2, exportedAt: new Date().toISOString(), photos, items },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob),
      a = document.createElement("a");
    a.href = url;
    a.download = `kitchen-inventory-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("Inventory backup downloaded.");
  }
  $("#export").onclick = exportInventory;
  $("#import").onclick = () => $("#import-file").click();
  $("#import-file").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 10000000) throw Error();
      const data = JSON.parse(await file.text());
      if (data.version === 1) data.items = clearBadDates(data.items);
      if (![1, 2].includes(data.version) || !validItems(data.items))
        throw Error();
      if (
        !confirm(
          `Replace your current inventory with the ${data.items.length} entries in this backup?`,
        )
      )
        return;
      const imported = data.items.map(withCategory);
      if (serverMode || loadFailed) {
        const previous = { version: 2, items, photos };
        replaceRemote(
          {
            version: data.version,
            items: imported,
            photos: data.version === 2 ? data.photos : undefined,
          },
          "Inventory imported.",
          () => replaceRemote(previous, "Previous inventory restored."),
        );
        return;
      }
      const previous = items;
      items = imported;
      persist("Inventory imported.", () => {
        items = previous;
        persist("Previous inventory restored.");
      });
    } catch {
      toast(
        "This file is not a valid Kitchen inventory backup. Your inventory is unchanged.",
      );
    } finally {
      e.target.value = "";
    }
  };
  const comparedFields = [
    "id",
    "name",
    "brand",
    "category",
    "shelf",
    "quantity",
    "unit",
    "confidence",
    "notes",
    "photo",
    "location",
    "status",
    "shopping",
    "expiry",
  ];
  const fingerprint = (list) =>
    JSON.stringify(
      list
        .map(withCategory)
        .map((item) => comparedFields.map((key) => item[key])),
    );
  function offerMigration() {
    try {
      if (revision !== 1 || localStorage.getItem(DISMISSED) === "1") return;
      const saved = JSON.parse(localStorage.getItem(STORE));
      const edits = clearBadDates(saved?.items);
      if (
        !validItems(edits) ||
        fingerprint(edits) === fingerprint(window.KITCHEN_SEED)
      )
        return;
      browserEdits = edits;
      $("#migration-banner").hidden = false;
    } catch {
      toast("Earlier browser edits could not be read.");
    }
  }
  $("#import-browser").onclick = async () => {
    $("#migration-banner").hidden = true;
    const imported = await send(
      () =>
        api("/api/inventory", "PUT", {
          baseRevision: 1,
          version: 1,
          items: browserEdits,
        }),
      "Browser edits saved to disk.",
    );
    if (imported) localStorage.removeItem(STORE);
  };
  $("#keep-disk").onclick = () => {
    localStorage.setItem(DISMISSED, "1");
    $("#migration-banner").hidden = true;
  };

  const scanMessage = (message) => ($("#scan-status").textContent = message);
  function showScanStep(review) {
    $("#scan-title").textContent = review ? "Review scan" : "Scan photos";
    $("#scan-form").hidden = review;
    $("#scan-review").hidden = !review;
    $("#scan-actions").hidden = !review;
    scanMessage("");
  }
  function openScanDialog() {
    if (!$("#scan-dialog").open) $("#scan-dialog").showModal();
  }
  function setScanUrl(id) {
    window.history.replaceState(
      null,
      "",
      id ? `?scan=${id}` : window.location.pathname,
    );
  }
  async function downscale(file) {
    const bitmap = await createImageBitmap(file, {
      imageOrientation: "from-image",
    });
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
  }
  const scanRows = () =>
    ["added", "updated", "missing_candidates"].flatMap((kind) =>
      scan[kind].map((proposal) => ({ kind, proposal })),
    );
  function reviewRow({ kind, proposal }, index) {
    const missing = kind === "missing_candidates";
    const item = missing ? proposal.before : proposal.item;
    const current = items.find((i) => i.id === (proposal.itemId ?? item.id));
    const gone = kind !== "added" && !current;
    const stale =
      kind !== "added" &&
      current &&
      (current.itemRevision ?? 1) !== (proposal.before.itemRevision ?? 1);
    const checked = proposal.selected && !gone && !stale && !scan.applied;
    const chosen = item.confidence === "clear" ? "confirmed" : item.confidence;
    const changes =
      kind === "updated"
        ? ["quantity", "unit", "shelf", "expiry", "lowStock", "status", "notes"]
            .filter(
              (key) =>
                String(item[key] ?? "") !== String(proposal.before[key] ?? ""),
            )
            .map(
              (key) =>
                `${key}: ${proposal.before[key] ?? ""} → ${item[key] ?? ""}`,
            )
        : [];
    if (gone) changes.push("No longer in your inventory.");
    else if (stale && !scan.applied)
      changes.push("Edited since this scan. Applying replaces newer details.");
    return `<div class="scan-row" id="scan-row-${index}" data-row="${index}" tabindex="-1">
      <input type="checkbox" name="selected" aria-label="Apply ${escape(item.name)}" ${checked ? "checked" : ""} ${gone ? "disabled" : ""}>
      <strong>${index + 1}</strong>
      ${
        missing
          ? `<span>${escape(item.name)}${item.brand ? ` · ${escape(item.brand)}` : ""} — mark used up</span>`
          : `<input name="name" aria-label="Food name" maxlength="150" value="${escape(item.name)}">
      <input name="quantity" type="number" min="1" max="9999" aria-label="Count" value="${escape(item.quantity)}">
      <input name="unit" aria-label="Unit" maxlength="40" value="${escape(item.unit)}">
      <select name="confidence" aria-label="Identification">${[
        "clear",
        "likely",
        "unknown",
        "confirmed",
      ]
        .map(
          (value) =>
            `<option value="${value}" ${value === chosen ? "selected" : ""}>${confidence({ confidence: value })}</option>`,
        )
        .join("")}</select>`
      }
      ${changes.length ? `<small>${escape(changes.join(" · "))}</small>` : ""}
    </div>`;
  }
  function renderReview() {
    const rows = scanRows();
    const pictures = scan.photos.map((photo) => {
      const pins = rows.map(({ kind, proposal }, index) => {
        const item = kind === "missing_candidates" ? null : proposal.item;
        return item?.photo === photo.id
          ? `<button type="button" class="scan-pin" data-pin="${index}" style="left:${Number(item.position[0])}%;top:${Number(item.position[1])}%" aria-label="${escape(item.name)}">${index + 1}</button>`
          : "";
      });
      return `<div class="scan-photo"><img src="${escape(photoUrlFor(photo.id, scan.scanId))}" alt="${escape(photo.title)}">${pins.join("")}</div>`;
    });
    const groups = [
      ["added", "Added"],
      ["updated", "Updated"],
      ["missing_candidates", "Possibly used up"],
    ].map(([kind, title]) => {
      const content = rows
        .map((row, index) => (row.kind === kind ? reviewRow(row, index) : ""))
        .join("");
      return content
        ? `<section class="scan-group"><h3>${title}</h3>${content}</section>`
        : "";
    });
    $("#scan-review").innerHTML =
      pictures.join("") +
      (groups.join("") || "<p>No changes found in these photos.</p>");
    $("#scan-apply").disabled = scan.applied || !rows.length;
    $("#scan-undo").hidden = !scan.applied;
    showScanStep(true);
    if (scan.applied) scanMessage("This scan has already been applied.");
  }
  async function openScan(id) {
    if (!SCAN_ID.test(id)) return;
    try {
      scan = await api(`/api/scans/${id}`);
    } catch (error) {
      showScanStep(false);
      scanMessage(error.message);
      openScanDialog();
      return;
    }
    renderReview();
    openScanDialog();
  }
  function startScan() {
    setScanUrl(null);
    $("#scan-form").reset();
    showScanStep(false);
    openScanDialog();
  }
  document
    .querySelectorAll(".scan-trigger")
    .forEach((b) => (b.onclick = startScan));
  $("#scan-again").onclick = startScan;
  $("#close-scan").onclick = () => $("#scan-dialog").close();
  $("#scan-form").onsubmit = async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const files = [...form.elements.files.files];
    if (files.length < 1 || files.length > 4) {
      scanMessage("Choose between one and four photos.");
      return;
    }
    $("#scan-submit").disabled = true;
    scanMessage("Scanning… this can take up to a minute.");
    try {
      const images = await Promise.all(files.map(downscale));
      const result = await api("/api/photos/scan", "POST", {
        location: form.elements.location.value,
        shelf: form.elements.shelf.value.trim(),
        provider: form.elements.provider.value,
        fullCoverage: form.elements.fullCoverage.checked,
        images,
      });
      setScanUrl(result.scanId);
      await openScan(result.scanId);
    } catch (error) {
      scanMessage(error.message);
    } finally {
      $("#scan-submit").disabled = false;
    }
  };
  $("#scan-review").onclick = (e) => {
    const pin = e.target.closest("[data-pin]");
    if (!pin) return;
    const row = $(`#scan-row-${Number(pin.dataset.pin)}`);
    row.scrollIntoView({ block: "nearest" });
    row.focus();
  };
  const undoScan = (undoId) =>
    send(
      () => api("/api/sync/undo", "POST", { undoId }),
      "Scan changes undone.",
    );
  $("#scan-apply").onclick = async () => {
    const rows = scanRows();
    const changes = { added: [], updated: [], missing: [] };
    document.querySelectorAll("#scan-review .scan-row").forEach((element) => {
      const field = (name) => element.querySelector(`[name="${name}"]`);
      if (!field("selected").checked) return;
      const { kind, proposal } = rows[Number(element.dataset.row)];
      const id = proposal.itemId ?? proposal.item.id;
      if (kind === "missing_candidates") {
        changes.missing.push(id);
        return;
      }
      changes[kind].push({
        itemId: id,
        item: {
          id,
          name: field("name").value.trim(),
          quantity: Number(field("quantity").value),
          unit: field("unit").value.trim(),
          confidence: field("confidence").value,
        },
      });
    });
    if (!Object.values(changes).some((list) => list.length)) {
      scanMessage("Select at least one change to apply.");
      return;
    }
    $("#scan-apply").disabled = true;
    const result = await send(
      () =>
        api(`/api/scans/${scan.scanId}/apply`, "POST", {
          syncId: crypto.randomUUID(),
          baseRevision: revision,
          ...changes,
        }),
      null,
      undefined,
      (message) => {
        renderReview();
        scanMessage(message);
      },
    );
    if (!result) return;
    $("#scan-dialog").close();
    setScanUrl(null);
    toast(result.summary, () => undoScan(result.undoId));
  };
  $("#scan-undo").onclick = async () => {
    $("#scan-dialog").close();
    setScanUrl(null);
    await undoScan(scan.undoId);
  };

  document.addEventListener(
    "error",
    (event) => {
      if (
        event.target instanceof HTMLImageElement &&
        event.target.classList.contains("product-photo")
      )
        event.target.remove();
    },
    true,
  );
  document.addEventListener("keydown", (e) => {
    if (
      e.key === "/" &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(
        document.activeElement.tagName,
      ) &&
      !$("dialog[open]")
    ) {
      e.preventDefault();
      if (state.page === "photos") navigate("inventory");
      $("#search").focus();
    }
  });
  // Keep backup controls accessible on small screens without taking up navigation space.
  const backup = document.createElement("div");
  backup.className = "mobile-backup";
  backup.innerHTML =
    '<button class="text-button" id="mobile-export">Export backup ↗</button><button class="text-button" id="mobile-import">Import backup ↙</button><p>Export a backup to keep a copy.</p>';
  $("footer").before(backup);
  $("#mobile-export").onclick = exportInventory;
  $("#mobile-import").onclick = () => $("#import-file").click();
  async function boot() {
    if (!overHttp) {
      renderStorage();
      render();
      if (storageWarning) toast(storageWarning);
      return;
    }
    document.body.inert = true;
    try {
      adopt(await api("/api/inventory"));
      serverMode = true;
      renderStorage();
    } catch (error) {
      // A plain static host has no API; any other failure must not fork the data.
      loadFailed = error.status !== 404;
      renderStorage();
    }
    document.body.inert = false;
    render();
    if (loadFailed)
      toast("Couldn't load the inventory saved on disk. Changes are paused.");
    else if (!serverMode && storageWarning) toast(storageWarning);
    if (!serverMode) return;
    document
      .querySelectorAll(".scan-trigger")
      .forEach((b) => (b.hidden = false));
    offerMigration();
    const scanId = new URLSearchParams(window.location.search).get("scan");
    if (scanId) await openScan(scanId);
  }
  boot();
})();
