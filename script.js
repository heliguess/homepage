const FETCH_TIMEOUT_MS = 8000;

async function fetchJson(url, timeout = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function initTabs() {
  const DEFAULT_TAB = "about";
  const tabs = [...document.querySelectorAll(".tab")];

  function show(id) {
    if (!tabs.some((tab) => tab.getAttribute("aria-controls") === id)) {
      id = DEFAULT_TAB;
    }
    for (const tab of tabs) {
      const panelId = tab.getAttribute("aria-controls");
      const active = panelId === id;
      tab.setAttribute("aria-selected", String(active));
      document.getElementById(panelId).hidden = !active;
    }
    return id;
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const id = show(tab.getAttribute("aria-controls"));
      try {
        history.replaceState(null, "", `#${id}`);
      } catch {}
    });
  }

  const showFromHash = () => show(location.hash.slice(1));
  showFromHash();
  window.addEventListener("hashchange", showFromHash);
}

function initNowPlaying() {
  const USER = "heliguess";
  const API = "https://api.listenbrainz.org/1";
  const REFRESH_MS = 30000;
  const CAA = "https://coverartarchive.org/release";
  const profileUrl = `https://listenbrainz.org/user/${encodeURIComponent(USER)}/`;

  const el = {
    status: document.getElementById("np-status"),
    eq: document.getElementById("np-eq"),
    track: document.getElementById("np-track"),
    artist: document.getElementById("np-artist"),
    img: document.getElementById("np-img"),
  };

  function showMessage(text) {
    el.eq.hidden = true;
    el.status.textContent = "Music";
    el.track.textContent = text;
    el.track.href = profileUrl;
    el.artist.textContent = "";
    el.img.hidden = true;
  }

  function timeAgo(uts) {
    const seconds = Math.max(0, Math.floor(Date.now() / 1000) - Number(uts));
    if (seconds < 60) return "just now";
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  }

  const YOUTUBE_HOSTS = ["music.youtube.com", "youtube.com", "youtu.be"];

  function lastfmSegment(text) {
    return encodeURIComponent(text).replace(/%2F/gi, "%252F");
  }

  function trackUrl(meta) {
    const origin = meta.additional_info?.origin_url;
    if (typeof origin === "string") {
      try {
        const url = new URL(origin);
        const host = url.hostname.replace(/^www\./, "");
        if (url.protocol === "https:" && YOUTUBE_HOSTS.includes(host)) return url.href;
      } catch {}
    }
    if (meta.artist_name && meta.track_name) {
      return `https://www.last.fm/music/${lastfmSegment(meta.artist_name)}/_/${lastfmSegment(meta.track_name)}`;
    }
    return profileUrl;
  }

  function renderListen(listen, playing) {
    const meta = listen.track_metadata ?? {};

    el.eq.hidden = !playing;
    el.status.textContent = playing
      ? "Currently listening"
      : `Last listened${listen.listened_at ? ` · ${timeAgo(listen.listened_at)}` : ""}`;

    el.track.textContent = meta.track_name ?? "Unknown track";
    el.track.href = trackUrl(meta);
    el.artist.textContent = meta.artist_name ?? "";

    showArt(meta);
  }

  const artCache = new Map();
  let artToken = 0;

  function probe(url) {
    return new Promise((resolve) => {
      const test = new Image();
      test.onload = () => resolve(true);
      test.onerror = () => resolve(false);
      test.src = url;
    });
  }

  function luceneEscape(text) {
    return String(text).replace(/(["\\])/g, "\\$1");
  }

  async function firstLoadable(urls) {
    for (const url of urls) {
      if (await probe(url)) return url;
    }
    return null;
  }

  async function findArt(meta) {
    const map = meta.mbid_mapping ?? {};
    const info = meta.additional_info ?? {};

    const direct = [];
    if (map.caa_id && map.caa_release_mbid) direct.push(`${CAA}/${map.caa_release_mbid}/${map.caa_id}-250.jpg`);
    for (const id of [map.release_mbid, info.release_mbid]) {
      if (id) direct.push(`${CAA}/${id}/front-250`);
    }
    const hit = await firstLoadable([...new Set(direct)]);
    if (hit) return hit;

    if (!meta.artist_name) return null;

    const itunes = await findItunesArt(meta);
    if (itunes) return itunes;

    return findMusicBrainzArt(meta);
  }

  async function findItunesArt(meta) {
    const want = meta.artist_name.toLowerCase();
    const attempts = [];
    if (meta.release_name) {
      attempts.push(["album", `${meta.artist_name} ${meta.release_name}`]);
      attempts.push(["album", meta.release_name]);
    }
    if (meta.track_name) {
      attempts.push(["song", `${meta.artist_name} ${meta.track_name}`]);
      attempts.push(["song", meta.track_name]);
    }

    let failed = false;
    for (const [entity, term] of attempts) {
      try {
        const params = new URLSearchParams({ term, media: "music", entity, limit: "15" });
        const data = await fetchJson(`https://itunes.apple.com/search?${params}`);
        const match = (data.results ?? []).find((item) => {
          const artist = String(item.artistName ?? "").toLowerCase();
          return item.artworkUrl100 && artist && (artist.includes(want) || want.includes(artist));
        });
        if (match) return match.artworkUrl100.replace(/\/\d+x\d+bb\./, "/300x300bb.");
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error("iTunes lookup failed");
    return null;
  }

  async function findMusicBrainzArt(meta) {
    const artist = luceneEscape(meta.artist_name);
    const kind = meta.release_name ? "release" : "recording";
    const query = meta.release_name
      ? `release:"${luceneEscape(meta.release_name)}" AND artist:"${artist}"`
      : `recording:"${luceneEscape(meta.track_name ?? "")}" AND artist:"${artist}"`;
    const params = new URLSearchParams({ query, fmt: "json", limit: "5" });
    const data = await fetchJson(`https://musicbrainz.org/ws/2/${kind}?${params}`);
    const releaseIds =
      kind === "release"
        ? (data.releases ?? []).map((release) => release.id)
        : (data.recordings ?? []).flatMap((rec) => (rec.releases ?? []).map((release) => release.id));
    return firstLoadable([...new Set(releaseIds)].slice(0, 6).map((id) => `${CAA}/${id}/front-250`));
  }

  function setArt(url) {
    if (!url) {
      el.img.hidden = true;
      return;
    }
    if (el.img.getAttribute("src") === url) {
      el.img.hidden = false;
      return;
    }
    el.img.hidden = true;
    el.img.src = url;
  }

  async function showArt(meta) {
    const mine = ++artToken;
    const key = `${meta.artist_name}|${meta.release_name ?? ""}|${meta.track_name}`;
    let url = artCache.get(key);
    if (url === undefined) {
      try {
        url = await findArt(meta);
        artCache.set(key, url);
      } catch {
        url = null;
      }
    }
    if (mine === artToken) setArt(url);
  }

  el.img.addEventListener("load", () => {
    el.img.hidden = false;
  });
  el.img.addEventListener("error", () => {
    el.img.hidden = true;
  });

  async function load() {
    const user = encodeURIComponent(USER);
    try {
      const now = await fetchJson(`${API}/user/${user}/playing-now`);
      const playing = now?.payload?.listens?.[0];
      if (playing) {
        renderListen(playing, true);
        return;
      }

      const recent = await fetchJson(`${API}/user/${user}/listens?count=1`);
      const last = recent?.payload?.listens?.[0];
      if (last) renderListen(last, false);
      else showMessage("Nothing played yet");
    } catch {
      showMessage("Can't load music");
    }
  }

  load();
  setInterval(() => {
    if (!document.hidden) load();
  }, REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) load();
  });
}

function initDeadlock() {
  const ACCOUNT_ID = "1135778722";
  const API = "https://api.deadlock-api.com";
  const REFRESH_MS = 60000;
  const MATCH_MODES = ["ranked", "unranked"];
  const TOP_HERO_COUNT = 2;
  const FALLBACK_NAME = "Deadlock player";
  const TIERS = [
    "Unranked", "Initiate", "Seeker", "Acolyte", "Sentinel", "Mystic",
    "Ritualist", "Emissary", "Oracle", "Phantom", "Ascendant", "Eternus",
  ];
  const ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];
  const HERO_ICON_DIR = "assets/";

  const openBtn = document.getElementById("dl-open");
  const panel = document.getElementById("dl-panel");
  const el = {
    name: document.getElementById("dl-name"),
    rank: document.getElementById("dl-rank"),
    status: document.getElementById("dl-status"),
    grid: document.getElementById("dl-grid"),
    matches: document.getElementById("dl-matches"),
    wins: document.getElementById("dl-wins"),
    rate: document.getElementById("dl-rate"),
    title: document.getElementById("dl-heroes-title"),
    heroes: document.getElementById("dl-heroes"),
    updated: document.getElementById("dl-updated"),
  };

  let heroNames = null;
  let nameLoaded = false;
  let refreshTimer = null;

  function toNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function percent(wins, matches) {
    return `${((wins / matches) * 100).toFixed(1)}%`;
  }

  function rows(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
  }

  function rankName(badge) {
    const tier = Math.floor(badge / 10);
    const sub = badge % 10;
    if (!tier || !TIERS[tier]) return "Unranked";
    return ROMAN[sub] ? `${TIERS[tier]} ${ROMAN[sub]}` : TIERS[tier];
  }

  function heroIconSrc(name) {
    const file = name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return `${HERO_ICON_DIR}${file}_Head.png`;
  }

  async function loadHeroNames() {
    if (heroNames) return heroNames;
    try {
      const list = await fetchJson(`${API}/v1/assets/heroes`);
      heroNames = Object.fromEntries(rows(list).map((hero) => [hero.id, hero.name]));
      return heroNames;
    } catch {
      return {};
    }
  }

  async function loadProfile() {
    try {
      const data = await fetchJson(
        `${API}/v1/players/steam?account_ids=${encodeURIComponent(ACCOUNT_ID)}`
      );
      const player = rows(data)[0];
      if (player?.personaname) {
        el.name.textContent = player.personaname;
        nameLoaded = true;
      } else {
        console.warn("Deadlock profile: no Steam name in", data);
        el.name.textContent = FALLBACK_NAME;
      }
    } catch (error) {
      console.warn("Deadlock profile:", error);
      el.name.textContent = FALLBACK_NAME;
    }
  }

  async function loadRank() {
    try {
      const data = await fetchJson(`${API}/v1/players/${encodeURIComponent(ACCOUNT_ID)}/rank`);
      const rank = Array.isArray(data) ? data[0] : data;
      if (rank?.badge == null) {
        console.warn("Deadlock rank: unrecognised response", data);
        return;
      }
      el.rank.textContent = rankName(toNumber(rank.badge));
    } catch (error) {
      console.warn("Deadlock rank:", error);
    }
  }

  async function loadStats() {
    const parts = await Promise.all(
      MATCH_MODES.map((mode) => {
        const params = new URLSearchParams({
          account_ids: ACCOUNT_ID,
          game_mode: "normal",
          match_mode: mode,
        });
        return fetchJson(`${API}/v1/players/hero-stats?${params}`).then(rows);
      })
    );
    return parts.flat();
  }

  function showMessage(text) {
    el.status.textContent = text;
    el.status.hidden = false;
    el.grid.hidden = true;
    el.title.hidden = true;
    el.heroes.textContent = "";
  }

  function aggregateByHero(list) {
    const byHero = {};
    for (const row of list) {
      const hero = (byHero[row.hero_id] ??= { id: row.hero_id, matches: 0, wins: 0 });
      hero.matches += toNumber(row.matches_played ?? row.matches);
      hero.wins += toNumber(row.wins);
    }
    return Object.values(byHero).filter((hero) => hero.matches > 0);
  }

  function createHeroRow(hero, names) {
    const knownName = names[hero.id];
    const name = knownName || `Hero ${hero.id}`;

    const nameCell = document.createElement("span");
    nameCell.className = "dl-hero";
    if (knownName) {
      const icon = document.createElement("img");
      icon.className = "dl-hero-icon";
      icon.alt = "";
      icon.src = heroIconSrc(name);
      icon.addEventListener("error", () => icon.classList.add("is-missing"));
      nameCell.append(icon);
    }
    nameCell.append(name);

    const row = document.createElement("li");
    row.append(nameCell);
    for (const text of [`${hero.matches} matches`, `${percent(hero.wins, hero.matches)} WR`]) {
      const cell = document.createElement("span");
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  }

  function render(list, names) {
    const heroes = aggregateByHero(list);
    if (!heroes.length) {
      if (list.length) console.warn("Deadlock stats: unrecognised row", list[0]);
      showMessage(list.length ? "Unexpected response from the API" : "No match data yet");
      return;
    }

    const matches = heroes.reduce((sum, hero) => sum + hero.matches, 0);
    const wins = heroes.reduce((sum, hero) => sum + hero.wins, 0);

    el.status.hidden = true;
    el.grid.hidden = false;
    el.title.hidden = false;
    el.matches.textContent = matches;
    el.wins.textContent = wins;
    el.rate.textContent = percent(wins, matches);

    const top = heroes.sort((a, b) => b.matches - a.matches).slice(0, TOP_HERO_COUNT);
    el.heroes.replaceChildren(...top.map((hero) => createHeroRow(hero, names)));
    el.updated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }

  async function refresh() {
    if (!nameLoaded) loadProfile();
    loadRank();
    try {
      const [list, names] = await Promise.all([loadStats(), loadHeroNames()]);
      render(list, names);
    } catch (error) {
      console.warn("Deadlock stats:", error);
      showMessage("Can't reach the Deadlock API");
    }
  }

  const isPanelOpen = () => panel.classList.contains("open");

  function setOpen(open, restoreFocus = true) {
    panel.classList.toggle("open", open);
    openBtn.setAttribute("aria-expanded", String(open));
    clearInterval(refreshTimer);
    if (open) {
      refresh();
      refreshTimer = setInterval(() => {
        if (!document.hidden) refresh();
      }, REFRESH_MS);
    } else if (restoreFocus) {
      openBtn.focus();
    }
  }

  const toggle = () => setOpen(!isPanelOpen());

  openBtn.addEventListener("click", toggle);
  openBtn.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isPanelOpen()) setOpen(false);
  });
  document.addEventListener("click", (event) => {
    if (isPanelOpen() && !panel.contains(event.target) && !openBtn.contains(event.target)) {
      setOpen(false, false);
    }
  });
}

function initCopyButtons() {
  const FEEDBACK_MS = 1500;

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      const buffer = document.createElement("textarea");
      buffer.className = "clipboard-buffer";
      buffer.value = text;
      buffer.readOnly = true;
      document.body.append(buffer);
      buffer.select();
      try {
        if (document.execCommand("copy")) resolve();
        else reject(new Error("execCommand copy failed"));
      } catch (error) {
        reject(error);
      } finally {
        buffer.remove();
      }
    });
  }

  for (const button of document.querySelectorAll("button.link[data-copy]")) {
    const label = button.querySelector("small");
    let resetTimer = null;

    button.addEventListener("click", async () => {
      let message;
      try {
        await copyText(button.dataset.copy);
        message = "Copied!";
      } catch {
        message = "Copy failed";
      }
      label.dataset.message = message;
      button.classList.add("show-msg");
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        button.classList.remove("show-msg");
      }, FEEDBACK_MS);
    });
  }
}

function initTimezone() {
  const TICK_MS = 1000;
  const zone = document.querySelector("[data-timezone]");
  if (!zone) return;

  const label = zone.querySelector(".grey");
  const timeZone = zone.dataset.timezone;

  let clock;
  try {
    clock = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return;
  }

  let offset = null;
  try {
    offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" });
  } catch {}

  function renderOffset(date) {
    if (!offset || !label) return;
    const part = offset.formatToParts(date).find((p) => p.type === "timeZoneName");
    if (part) label.textContent = `(${part.value.replace("GMT", "UTC")})`;
  }

  function update() {
    const now = new Date();
    zone.dataset.tip = clock.format(now);
    renderOffset(now);
  }

  let ticker = null;

  function start() {
    update();
    clearInterval(ticker);
    ticker = setInterval(update, TICK_MS);
  }

  const stop = () => clearInterval(ticker);

  zone.addEventListener("mouseenter", start);
  zone.addEventListener("mouseleave", stop);
  zone.addEventListener("focus", start);
  zone.addEventListener("blur", stop);

  renderOffset(new Date());
}

function initTheme() {
  const THEMES = ["green", "blue", "grey", "purple"];
  const ICONS = {
    green: "assets/avatar.png",
    blue: "assets/ryo.jpg",
    grey: "assets/izutsumi.png",
    purple: "assets/muffet.png",
  };
  const root = document.documentElement;
  const button = document.getElementById("avatar");
  const favicon = document.getElementById("favicon");
  if (!button) return;

  let index = Math.max(0, THEMES.indexOf(root.dataset.theme));

  function apply() {
    const theme = THEMES[index];
    root.dataset.theme = theme;
    button.setAttribute("aria-label", `Change color scheme (current: ${theme})`);
    if (favicon) favicon.href = ICONS[theme];
  }

  button.addEventListener("click", () => {
    index = (index + 1) % THEMES.length;
    apply();
  });

  apply();
}

function initBirthday() {
  const el = document.querySelector("[data-birthday]");
  if (!el) return;

  const [month, day] = el.dataset.birthday.split("-").map(Number);
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const dayNumber = (date) =>
    Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);

  function countdown() {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    let target = new Date(today.getFullYear(), month - 1, day);
    if (target < today) target = new Date(today.getFullYear() + 1, month - 1, day);

    const days = dayNumber(target) - dayNumber(today);
    if (days === 0) return "Today! 🎂";

    let months =
      (target.getFullYear() - today.getFullYear()) * 12 +
      (target.getMonth() - today.getMonth());
    if (target.getDate() < today.getDate()) months--;
    if (months >= 1) return `In ${plural(months, "month")}`;

    const weeks = Math.floor(days / 7);
    const rest = days % 7;
    if (days >= 21) return `In ${plural(weeks, "week")}`;
    if (weeks === 0) return `In ${plural(days, "day")}`;
    if (rest === 0) return `In ${plural(weeks, "week")}`;
    return `In ${plural(weeks, "week")} and ${plural(rest, "day")}`;
  }

  const update = () => {
    el.dataset.tip = countdown();
  };
  el.addEventListener("mouseenter", update);
  el.addEventListener("focus", update);
  update();
}

initTabs();
initTheme();
initNowPlaying();
initDeadlock();
initCopyButtons();
initTimezone();
initBirthday();