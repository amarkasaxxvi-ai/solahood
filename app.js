'use strict';
/* ============================================================================
   SOLAHOOD — Dual-Chain Meme Coin Alpha, Security & Momentum Screener Terminal
   ----------------------------------------------------------------------------
   Arsitektur: satu file, banyak modul (IIFE namespace) — dipilih SENGAJA agar
   deliverable ini tidak rapuh terhadap cara file di-download (tidak ada
   relative import antar-file yang bisa putus). Pemisahan tanggung jawab tetap
   dijaga lewat namespace yang jelas di bawah ini:

     CONFIG/CHAINS      -> konstanta & endpoint
     Store              -> state management + persistensi (localStorage)
     DexScreenerAdapter -> data adapter pasar (harga/volume/likuiditas) — kedua chain
     SolanaSecurity     -> security scanner Solana (RugCheck)
     EvmSecurity        -> security scanner EVM/Robinhood Chain (GoPlus + Blockscout + RPC)
     ExecutionSimulator -> simulator jual/beli & price impact (Jupiter + AMM math)
     ScoringEngine      -> "Jackpot Conviction Score" (deterministik, transparan)
     RiskCalculator     -> position sizing & TP/SL planner (matematika murni)
     PresetFilters      -> filter 1-klik (Jackpot Confluence, Fresh Launch, dst.)
     NetworkStatus      -> latency/health check RPC
     UI                 -> semua render DOM
     App                -> orkestrasi: init, polling loop, event wiring

   Setiap fungsi FETCH (I/O, butuh network) dipisah dari fungsi NORMALIZE/COMPUTE
   (murni, tanpa I/O) secara sengaja — supaya logika inti bisa diuji dengan data
   tiruan yang bentuknya identik dengan respons API asli, tanpa butuh koneksi
   jaringan. Lihat app.test.js untuk unit test modul-modul murni ini.
============================================================================ */

// ============================================================================
// KONSTANTA & ENDPOINT (semua API publik nyata — lihat README.md untuk sumber)
// ============================================================================
const DEXSCREENER_BASE = 'https://api.dexscreener.com';
const RUGCHECK_BASE = 'https://api.rugcheck.xyz';
const JUPITER_QUOTE_BASE = 'https://lite-api.jup.ag/swap/v1/quote';
const GOPLUS_BASE = 'https://api.gopluslabs.io/api/v1';
const SOLANA_RPC_DEFAULT = 'https://api.mainnet-beta.solana.com';
const ROBINHOOD_RPC_DEFAULT = 'https://rpc.mainnet.chain.robinhood.com';
const ROBINHOOD_EXPLORER_API_DEFAULT = 'https://robinhoodchain.blockscout.com/api/v2';
const ROBINHOOD_CHAIN_ID = 4663;
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const LAMPORTS_PER_SOL = 1_000_000_000;

const CHAINS = {
  solana: {
    key: 'solana',
    label: 'SOLANA ENGINE',
    dexscreenerId: 'solana',
    nativeSymbol: 'SOL',
    explorerTokenUrl: (addr) => `https://solscan.io/token/${addr}`,
    graduationDexIds: ['raydium', 'meteora'],
    preGraduationDexIds: ['pumpfun', 'pumpswap'],
  },
  robinhood: {
    key: 'robinhood',
    label: 'ROBINHOOD CHAIN ENGINE',
    dexscreenerId: 'robinhood',
    nativeSymbol: 'ETH',
    explorerTokenUrl: (addr) => `https://robinhoodchain.blockscout.com/token/${addr}`,
    graduationDexIds: ['uniswap'],
    preGraduationDexIds: [],
  },
};

const PUMPPORTAL_WS_URL = 'wss://pumpportal.fun/api/data';
const BITQUERY_WS_URL = 'wss://streaming.bitquery.io/graphql';
// Query default — DIPERBARUI dari dokumentasi Bitquery KHUSUS Robinhood Chain
// (docs.bitquery.io/docs/blockchain/robinhood/robinhood-new-pools-trending/),
// bukan lagi tebakan generik. Mem-filter event "Initialize" dari alamat
// Uniswap v4 PoolManager Robinhood Chain yang terkonfirmasi
// (0x8366a39cc670b4001a1121b8f6a443a643e40951) — ini "jalur tersibuk di chain
// ini karena semua launchpad bermuara ke sana" per dokumentasi tsb. Tetap bisa
// kamu timpa di Settings tanpa edit kode kalau mau query lain (mis. PoolCreated
// dari factory v2/v3 yang berbeda-beda, atau menyaring launchpad tertentu).
const BITQUERY_DEFAULT_QUERY = `subscription {
  EVM(network: robinhood) {
    Events(
      where: {
        LogHeader: { Address: { is: "0x8366a39cc670b4001a1121b8f6a443a643e40951" } }
        Log: { Signature: { Name: { is: "Initialize" } } }
      }
    ) {
      Block { Time }
      Transaction { Hash }
      Log { SmartContract Signature { Name } }
    }
  }
}`;

const DEFAULT_SETTINGS = {
  solanaRpc: SOLANA_RPC_DEFAULT,
  robinhoodRpc: ROBINHOOD_RPC_DEFAULT,
  robinhoodExplorerApi: ROBINHOOD_EXPLORER_API_DEFAULT,
  rugcheckApiKey: '',
  jupiterApiKey: '',
  goplusApiKey: '',
  heliusApiKey: '',
  birdeyeApiKey: '',
  bitqueryApiKey: '',
  bitqueryQuery: BITQUERY_DEFAULT_QUERY,
  alertScoreThreshold: 75,
  alertVolumeSurgeMultiplier: 3,
  refreshIntervalSec: 25,
  desktopNotifications: false,
};

// ============================================================================
// UTIL MURNI (dipakai lintas modul — tidak ada I/O)
// ============================================================================
const Util = (() => {
  function fmtUsd(n, opts = {}) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (abs >= 1e3) return (n / 1e3).toFixed(2) + 'K';
    const decimals = opts.decimals ?? (abs < 1 ? 6 : 2);
    return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }
  function fmtPct(n, decimals = 1) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const rounded = Number(n.toFixed(decimals));
    // Hindari artefak "-0.0%" dari pembulatan angka negatif sangat kecil
    // (mis. -0.03 dibulatkan jadi "-0.0") — nol ditampilkan netral tanpa tanda.
    if (rounded === 0) return `${(0).toFixed(decimals)}%`;
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${rounded.toFixed(decimals)}%`;
  }
  function ageLabel(createdAtMs) {
    if (!createdAtMs) return '—';
    const diffMs = Date.now() - createdAtMs;
    const mins = diffMs / 60000;
    if (mins < 60) return `${Math.max(0, Math.round(mins))}m`;
    const hours = mins / 60;
    if (hours < 24) return `${hours.toFixed(1)}h`;
    return `${(hours / 24).toFixed(1)}d`;
  }
  function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
  // Kelas warna (pos/neg/netral) HARUS konsisten dengan apa yang ditampilkan
  // fmtPct (yang membulatkan "-0.0%" jadi netral) — kalau tidak, teks bisa
  // bilang "0.0%" tapi warnanya tetap merah/hijau, yang bikin bingung.
  function pctToneClass(n, decimals = 1) {
    if (n === null || n === undefined || Number.isNaN(n)) return '';
    const rounded = Number(n.toFixed(decimals));
    if (rounded === 0) return '';
    return rounded > 0 ? 'pos' : 'neg';
  }
  function debounce(fn, waitMs) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), waitMs);
    };
  }
  function pick(obj, paths, fallback = undefined) {
    for (const p of paths) {
      const val = p.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
      if (val !== undefined) return val;
    }
    return fallback;
  }
  function isZeroAddress(addr) {
    return !addr || /^0x0{40}$/i.test(addr) || addr === '11111111111111111111111111111111';
  }
  // Pembungkus fetch dengan batas waktu nyata (AbortController), supaya koneksi
  // yang menggantung (bukan error, cuma diam) tidak membuat UI "Menghubungkan…"
  // selamanya tanpa kejelasan — ini bug yang pernah terjadi sebelum fungsi ini ada.
  async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`Timeout setelah ${(timeoutMs / 1000).toFixed(0)} detik — ${url}`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  return { fmtUsd, fmtPct, pctToneClass, ageLabel, clamp, debounce, pick, isZeroAddress, fetchWithTimeout };
})();

// ============================================================================
// STORE — state terpusat + persistensi localStorage (watchlist, settings)
// ============================================================================
const Store = (() => {
  const LS_KEY = 'solahood:v1';
  let state = {
    activeChain: 'solana',
    activePreset: 'jackpot_confluence',
    viewMode: 'live', // 'live' (firehose) | 'grid' (tabel preset-filtered)
    searchQuery: '',
    watchlistOnly: false,
    capital: 1000,
    riskPct: 2,
    stopLossPct: 20,
    settings: { ...DEFAULT_SETTINGS },
    watchlist: [], // [{chain, pairAddress, tokenAddress, symbol, addedAt}]
    alertLog: [],  // [{chain, pairAddress, symbol, reason, triggeredAt}]
  };
  let listeners = [];

  function load() {
    try {
      if (typeof localStorage === 'undefined') return state;
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state = {
          ...state,
          ...parsed,
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          watchlist: Array.isArray(parsed.watchlist) ? parsed.watchlist : [],
          alertLog: Array.isArray(parsed.alertLog) ? parsed.alertLog : [],
        };
      }
    } catch (e) {
      console.warn('[Store] Gagal memuat state dari localStorage, pakai default.', e);
    }
    return state;
  }

  function persist() {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(LS_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn('[Store] Gagal menyimpan state (localStorage penuh atau diblokir browser).', e);
    }
  }

  function notify() { listeners.forEach((fn) => { try { fn(state); } catch (e) { console.error(e); } }); }
  function subscribe(fn) { listeners.push(fn); return () => { listeners = listeners.filter((f) => f !== fn); }; }

  function get() { return state; }
  function set(patch) { state = { ...state, ...patch }; persist(); notify(); return state; }
  function setSetting(key, value) {
    state = { ...state, settings: { ...state.settings, [key]: value } };
    persist(); notify();
    return state.settings;
  }
  function addToWatchlist(entry) {
    const exists = state.watchlist.some((w) => w.chain === entry.chain && w.pairAddress === entry.pairAddress);
    if (exists) return state.watchlist;
    state = { ...state, watchlist: [...state.watchlist, { ...entry, addedAt: Date.now() }] };
    persist(); notify();
    return state.watchlist;
  }
  function removeFromWatchlist(chain, pairAddress) {
    state = { ...state, watchlist: state.watchlist.filter((w) => !(w.chain === chain && w.pairAddress === pairAddress)) };
    persist(); notify();
    return state.watchlist;
  }
  function pushAlert(entry) {
    state = { ...state, alertLog: [{ ...entry, triggeredAt: Date.now() }, ...state.alertLog].slice(0, 200) };
    persist(); notify();
    return state.alertLog;
  }

  return { load, get, set, setSetting, addToWatchlist, removeFromWatchlist, pushAlert, subscribe };
})();

// ============================================================================
// DATA ADAPTER — DexScreener (dipakai kedua chain: chainId "solana" / "robinhood")
// ============================================================================
const DexScreenerAdapter = (() => {
  async function fetchJson(url) {
    const res = await Util.fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 12000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`DexScreener ${res.status} ${res.statusText} @ ${url} :: ${body.slice(0, 180)}`);
    }
    return res.json();
  }

  // --- FUNGSI MURNI: normalisasi satu objek "pair" mentah dari DexScreener ---
  function normalizePair(raw) {
    if (!raw) return null;
    const safeTf = (obj, tf) => Number(Util.pick(obj, [tf], 0) ?? 0);
    return {
      chainId: raw.chainId ?? null,
      dexId: raw.dexId ?? null,
      pairAddress: raw.pairAddress ?? null,
      url: raw.url ?? null,
      labels: Array.isArray(raw.labels) ? raw.labels : [],
      baseToken: {
        address: raw.baseToken?.address ?? null,
        name: raw.baseToken?.name ?? '?',
        symbol: raw.baseToken?.symbol ?? '?',
      },
      quoteToken: {
        address: raw.quoteToken?.address ?? null,
        name: raw.quoteToken?.name ?? '?',
        symbol: raw.quoteToken?.symbol ?? '?',
      },
      priceNative: Number(raw.priceNative ?? 0),
      priceUsd: raw.priceUsd !== undefined && raw.priceUsd !== null ? Number(raw.priceUsd) : null,
      txns: {
        m5: { buys: Number(raw.txns?.m5?.buys ?? 0), sells: Number(raw.txns?.m5?.sells ?? 0) },
        h1: { buys: Number(raw.txns?.h1?.buys ?? 0), sells: Number(raw.txns?.h1?.sells ?? 0) },
        h6: { buys: Number(raw.txns?.h6?.buys ?? 0), sells: Number(raw.txns?.h6?.sells ?? 0) },
        h24: { buys: Number(raw.txns?.h24?.buys ?? 0), sells: Number(raw.txns?.h24?.sells ?? 0) },
      },
      volume: {
        m5: safeTf(raw.volume, 'm5'), h1: safeTf(raw.volume, 'h1'),
        h6: safeTf(raw.volume, 'h6'), h24: safeTf(raw.volume, 'h24'),
      },
      priceChange: {
        m5: safeTf(raw.priceChange, 'm5'), h1: safeTf(raw.priceChange, 'h1'),
        h6: safeTf(raw.priceChange, 'h6'), h24: safeTf(raw.priceChange, 'h24'),
      },
      liquidity: {
        usd: Number(raw.liquidity?.usd ?? 0),
        base: Number(raw.liquidity?.base ?? 0),
        quote: Number(raw.liquidity?.quote ?? 0),
      },
      fdv: raw.fdv !== undefined && raw.fdv !== null ? Number(raw.fdv) : null,
      marketCap: raw.marketCap !== undefined && raw.marketCap !== null ? Number(raw.marketCap) : null,
      pairCreatedAt: raw.pairCreatedAt ?? null,
      info: {
        imageUrl: raw.info?.imageUrl ?? null,
        websites: raw.info?.websites ?? [],
        socials: raw.info?.socials ?? [],
      },
      boostsActive: Number(raw.boosts?.active ?? 0),
    };
  }

  async function search(query, chainFilter) {
    const data = await fetchJson(`${DEXSCREENER_BASE}/latest/dex/search?q=${encodeURIComponent(query)}`);
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    return pairs.filter((p) => !chainFilter || p.chainId === chainFilter).map(normalizePair);
  }

  async function tokenPairs(chainId, tokenAddress) {
    const data = await fetchJson(`${DEXSCREENER_BASE}/token-pairs/v1/${chainId}/${tokenAddress}`);
    const arr = Array.isArray(data) ? data : [];
    return arr.map(normalizePair);
  }

  async function pairsByIds(chainId, pairIdsCsv) {
    const data = await fetchJson(`${DEXSCREENER_BASE}/latest/dex/pairs/${chainId}/${pairIdsCsv}`);
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    return pairs.map(normalizePair).filter(Boolean);
  }

  async function tokensByAddresses(chainId, addressesCsv) {
    const data = await fetchJson(`${DEXSCREENER_BASE}/tokens/v1/${chainId}/${addressesCsv}`);
    const arr = Array.isArray(data) ? data : [];
    return arr.map(normalizePair);
  }

  // Discovery "fresh launch": profil token terbaru (lintas-chain), difilter per chain.
  // CATATAN JUJUR: DexScreener versi gratis TIDAK punya endpoint resmi "top pairs
  // per chain saat ini" (bukan hasil scraping, bukan dugaan — lihat README.md).
  // Jadi daftar awal grid dibangun dari profil token TERBARU, lalu diperkaya data
  // pasarnya lewat tokenPairs(). Untuk feed "trending" yang lebih kaya, isi Birdeye
  // API key di Settings (lihat BirdeyeAdapter).
  async function latestTokenProfiles(chainFilter) {
    const data = await fetchJson(`${DEXSCREENER_BASE}/token-profiles/latest/v1`);
    const arr = Array.isArray(data) ? data : [];
    return arr.filter((p) => !chainFilter || p.chainId === chainFilter);
  }

  return { normalizePair, search, tokenPairs, pairsByIds, tokensByAddresses, latestTokenProfiles, fetchJson };
})();

// ============================================================================
// OPSIONAL: BIRDEYE ADAPTER — hanya aktif jika user mengisi API key di Settings.
// Endpoint & skema Birdeye TIDAK diverifikasi langsung oleh sandbox pengembangan
// ini (tidak ada akses jaringan saat development — lihat README.md bagian Audit).
// Fungsi ini sengaja melempar error yang jelas, BUKAN data palsu, sampai
// endpoint-nya dikonfirmasi oleh pengguna terhadap dokumentasi resmi Birdeye
// (https://docs.birdeye.so) saat pertama kali dijalankan dengan API key asli.
// ============================================================================
const BirdeyeAdapter = (() => {
  const BASE = 'https://public-api.birdeye.so';
  async function trending(apiKey, chain = 'solana') {
    if (!apiKey) throw new Error('Birdeye API key belum diisi di Settings — fitur trending-feed diperkaya dilewati.');
    const res = await Util.fetchWithTimeout(`${BASE}/defi/token_trending?sort_by=rank&sort_type=asc&offset=0&limit=20`, {
      headers: { 'X-API-KEY': apiKey, 'x-chain': chain, Accept: 'application/json' },
    }, 10000);
    if (!res.ok) {
      throw new Error(
        `Birdeye ${res.status}. Endpoint ini belum diverifikasi live oleh Claude (tidak ada akses jaringan ` +
        `saat kode ditulis) — cek ulang path & parameter terhadap docs.birdeye.so sebelum dipakai produksi.`
      );
    }
    return res.json();
  }
  return { trending };
})();

// ============================================================================
// CONTENT MODERATION — filter dasar untuk nama/simbol token yang jelas ofensif
// (referensi kekerasan seksual, ujaran kebencian). Pump.fun mengizinkan siapa
// saja menamai token apa pun, jadi firehose ini BISA memuat nama yang sangat
// tidak pantas — ditemukan langsung di audit (nama ofensif muncul berulang di
// live feed dengan badge "BARU" yang terkesan merayakannya). Filter ini TIDAK
// mengubah data on-chain, hanya menyembunyikan dari tampilan feed; token yang
// tersaring tetap bisa ditemukan manual lewat pencarian alamat kontrak kalau
// memang dibutuhkan untuk audit keamanan.
// ============================================================================
const ContentModeration = (() => {
  // (?<![a-z]) di depan setiap pola: cegah positif-palsu pada kata wajar yang
  // KEBETULAN mengandung pola ini sebagai akhiran substring (mis. "grape",
  // "drape" tidak boleh ikut tersaring hanya karena mengandung "rape" di
  // dalamnya) — tetap menangkap di awal string/setelah spasi/angka/simbol,
  // termasuk variasi dengan spasi/simbol disisipkan di antara hurufnya.
  const SEVERE_PATTERNS = [
    /(?<![a-z])r[\W_]*a[\W_]*p[\W_]*e/i, // referensi kekerasan seksual
    /(?<![a-z])n[\W_]*i[\W_]*g[\W_]*g/i, // ujaran kebencian rasial
    /(?<![a-z])f[\W_]*a[\W_]*g[\W_]*g/i, // ujaran kebencian homofobik
  ];
  function isSevere(text) {
    if (!text) return false;
    return SEVERE_PATTERNS.some((re) => re.test(text));
  }
  function isTokenEventSafe(evt) {
    if (!evt) return true;
    return !isSevere(evt.name) && !isSevere(evt.symbol);
  }
  return { isSevere, isTokenEventSafe };
})();

// ============================================================================
// PUMPPORTAL FEED — firehose real-time "token baru dibuat" di pump.fun (Solana)
// Ini sumber dari permintaan "realtime meme yang muncul banyak kayak di pump.fun":
// wss://pumpportal.fun/api/data adalah WebSocket publik, GRATIS, TANPA API KEY,
// dikonfirmasi lewat beberapa sumber independen (lihat README.md). Method yang
// dipakai di sini (`subscribeNewToken`) terkonfirmasi; field detail tiap event
// (mint/name/symbol/creator/initial buy/market cap) diambil defensif karena
// belum diuji lewat koneksi live di sandbox ini (tidak ada akses jaringan saat
// development) — field yang hilang di-fallback aman, TIDAK membuat UI crash.
// ============================================================================
const LIVE_CONNECT_TIMEOUT_MS = 12000;

const PumpPortalFeed = (() => {
  let socket = null;
  let status = 'idle'; // idle | connecting | open | closed | error | unsupported | timeout
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let connectTimeoutTimer = null;

  // --- FUNGSI MURNI: normalisasi satu event mentah PumpPortal ---
  // Skema di bawah ini DIKONFIRMASI identik lewat 3 sumber independen (client Go,
  // Apify actor dengan contoh tangkapan live, dan panduan MoonPay) — lihat
  // README.md. PERBAIKAN (audit sebelumnya salah): `initialBuy` itu JUMLAH TOKEN
  // (bisa puluhan juta), BUKAN SOL — dulu dipakai sebagai fallback untuk
  // `initialBuySol` yang akan menghasilkan angka SOL yang salah total kalau
  // `solAmount` kosong. Sekarang hanya `solAmount` yang dipakai untuk itu.
  function normalizeNewTokenEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.txType !== undefined && raw.txType !== 'create') return null;
    const mint = raw.mint || raw.mintAddress || null;
    if (!mint) return null;
    const vSol = raw.vSolInBondingCurve !== undefined ? Number(raw.vSolInBondingCurve) : null;
    const vTok = raw.vTokensInBondingCurve !== undefined ? Number(raw.vTokensInBondingCurve) : null;
    return {
      mint,
      name: raw.name || '?',
      symbol: raw.symbol || '?',
      creator: raw.traderPublicKey || raw.creator || null,
      initialBuySol: raw.solAmount !== undefined && raw.solAmount !== null ? Number(raw.solAmount) : null,
      marketCapSol: raw.marketCapSol !== undefined && raw.marketCapSol !== null ? Number(raw.marketCapSol) : null,
      // Harga langsung dari reserve bonding curve (deterministik, bukan tebakan):
      // price (SOL per token) = reserve SOL / reserve token di kurva saat ini.
      bondingCurvePriceSol: vSol !== null && vTok !== null && vTok > 0 ? vSol / vTok : null,
      bondingCurveKey: raw.bondingCurveKey || null,
      uri: raw.uri || raw.metadataUri || null,
      receivedAt: Date.now(),
    };
  }

  function connect(onEvent, onStatusChange) {
    if (typeof WebSocket === 'undefined') { status = 'unsupported'; onStatusChange?.(status); return; }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    status = 'connecting'; onStatusChange?.(status);
    try { socket = new WebSocket(PUMPPORTAL_WS_URL); }
    catch (e) { status = 'error'; onStatusChange?.(status, e.message); return; }

    // Batas waktu: kalau 'open' tidak terjadi dalam LIVE_CONNECT_TIMEOUT_MS, jangan
    // biarkan UI "Menghubungkan…" selamanya — laporkan timeout secara eksplisit.
    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = setTimeout(() => {
      if (status === 'connecting') {
        status = 'timeout'; onStatusChange?.(status);
        try { socket?.close(); } catch {}
        scheduleReconnect(onEvent, onStatusChange);
      }
    }, LIVE_CONNECT_TIMEOUT_MS);

    socket.addEventListener('open', () => {
      clearTimeout(connectTimeoutTimer);
      status = 'open'; reconnectAttempts = 0; onStatusChange?.(status);
      try { socket.send(JSON.stringify({ method: 'subscribeNewToken' })); }
      catch (e) { console.warn('[PumpPortal] gagal mengirim subscribeNewToken', e); }
    });
    socket.addEventListener('message', (ev) => {
      let data; try { data = JSON.parse(ev.data); } catch { return; }
      const normalized = normalizeNewTokenEvent(data);
      if (normalized) onEvent(normalized);
    });
    socket.addEventListener('close', () => {
      clearTimeout(connectTimeoutTimer);
      if (status !== 'timeout') { status = 'closed'; onStatusChange?.(status); scheduleReconnect(onEvent, onStatusChange); }
    });
    socket.addEventListener('error', () => { clearTimeout(connectTimeoutTimer); status = 'error'; onStatusChange?.(status); });
  }

  function scheduleReconnect(onEvent, onStatusChange) {
    clearTimeout(reconnectTimer);
    reconnectAttempts += 1;
    const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(reconnectAttempts, 5)));
    reconnectTimer = setTimeout(() => connect(onEvent, onStatusChange), delay);
  }

  function reconnectNow(onEvent, onStatusChange) {
    reconnectAttempts = 0; clearTimeout(reconnectTimer); clearTimeout(connectTimeoutTimer);
    if (socket) { try { socket.close(); } catch {} socket = null; }
    connect(onEvent, onStatusChange);
  }

  function disconnect() {
    clearTimeout(reconnectTimer); clearTimeout(connectTimeoutTimer);
    if (socket) { try { socket.close(); } catch {} socket = null; }
    status = 'idle';
  }
  function getStatus() { return status; }

  return { connect, disconnect, reconnectNow, getStatus, normalizeNewTokenEvent };
})();

// ============================================================================
// BITQUERY FEED — OPSIONAL, real-time multi-launchpad untuk Robinhood Chain
// (Pons, pools.trade, hood.fun, dll via cube Events/Transfers Bitquery).
// BERBEDA dari PumpPortal: Bitquery BUTUH API token berbayar/akun (bukan gratis
// tanpa batas). Mekanisme koneksinya SUDAH dikonfirmasi dari dokumentasi resmi
// (endpoint, subprotocol graphql-ws, handshake connection_init, token lewat URL
// query param karena WebSocket browser tidak bisa kirim header custom) — tapi
// ISI query GraphQL default di bawah BELUM diverifikasi lewat panggilan live.
// Bitquery sendiri menyarankan uji query sebagai `query` biasa di IDE mereka
// dulu sebelum dipakai sebagai `subscription`. Makanya query ini dibuat BISA
// DIGANTI user di Settings tanpa perlu edit kode.
// ============================================================================
const BitqueryFeed = (() => {
  let socket = null;
  let status = 'idle'; // idle | connecting | open | closed | error | unsupported | no_key | timeout
  let connectTimeoutTimer = null;
  let lastArgs = null;

  // --- FUNGSI MURNI: ekstraksi array event dari payload GraphQL (bentuk fleksibel) ---
  function normalizePayload(payload) {
    const events = Util.pick(payload, ['data.EVM.Events', 'data.EVM.Transfers'], null);
    if (!Array.isArray(events) || !events.length) return [];
    return events.map((e) => ({
      txHash: Util.pick(e, ['Transaction.Hash'], null),
      time: Util.pick(e, ['Block.Time'], null),
      contract: Util.pick(e, ['Log.SmartContract', 'Log.SignatureHash'], null),
      raw: e,
    })).filter((e) => e.txHash || e.contract);
  }

  function connect(apiKey, query, onEvents, onStatusChange) {
    lastArgs = [apiKey, query, onEvents, onStatusChange];
    if (typeof WebSocket === 'undefined') { status = 'unsupported'; onStatusChange?.(status); return; }
    if (!apiKey) { status = 'no_key'; onStatusChange?.(status); return; }
    status = 'connecting'; onStatusChange?.(status);
    // Dokumentasi Bitquery KHUSUS Robinhood Chain menyebut subprotocol
    // "graphql-transport-ws" (protokol graphql-ws versi baru: connection_init ->
    // connection_ack -> subscribe -> next), BEDA dari dokumentasi umum Bitquery
    // yang pernah saya temukan menyebut "graphql-ws" (protokol lama: start ->
    // data). Supaya tidak salah tebak yang mana yang benar-benar dipakai server,
    // KEDUA subprotocol ditawarkan sekaligus (browser akan memakai yang disetujui
    // server), dan KEDUA konvensi pesan (subscribe/start, next/data) didukung.
    try { socket = new WebSocket(`${BITQUERY_WS_URL}?token=${encodeURIComponent(apiKey)}`, ['graphql-transport-ws', 'graphql-ws']); }
    catch (e) { status = 'error'; onStatusChange?.(status, e.message); return; }

    clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = setTimeout(() => {
      if (status === 'connecting') { status = 'timeout'; onStatusChange?.(status); try { socket?.close(); } catch {} }
    }, LIVE_CONNECT_TIMEOUT_MS);

    socket.addEventListener('open', () => {
      try { socket.send(JSON.stringify({ type: 'connection_init' })); }
      catch (e) { console.warn('[Bitquery] gagal connection_init', e); }
    });
    socket.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'connection_ack') {
        clearTimeout(connectTimeoutTimer);
        status = 'open'; onStatusChange?.(status);
        const subMsg = { id: '1', type: 'subscribe', payload: { query: query || BITQUERY_DEFAULT_QUERY } };
        try { socket.send(JSON.stringify(subMsg)); }
        catch (e) { console.warn('[Bitquery] gagal mengirim subscription', e); }
      } else if (msg.type === 'data' || msg.type === 'next') {
        const events = normalizePayload(msg.payload);
        if (events.length) onEvents(events);
      } else if (msg.type === 'error' || msg.type === 'connection_error') {
        status = 'error'; onStatusChange?.(status, JSON.stringify(msg.payload || msg));
      }
    });
    socket.addEventListener('close', () => { clearTimeout(connectTimeoutTimer); if (status !== 'timeout') { status = 'closed'; onStatusChange?.(status); } });
    socket.addEventListener('error', () => { clearTimeout(connectTimeoutTimer); status = 'error'; onStatusChange?.(status); });
  }

  function reconnectNow() {
    clearTimeout(connectTimeoutTimer);
    if (socket) { try { socket.close(); } catch {} socket = null; }
    if (lastArgs) connect(...lastArgs);
  }

  function disconnect() { clearTimeout(connectTimeoutTimer); if (socket) { try { socket.close(); } catch {} socket = null; } status = 'idle'; }
  function getStatus() { return status; }

  return { connect, disconnect, reconnectNow, getStatus, normalizePayload };
})();

// ============================================================================
// SECURITY SCANNER — SOLANA (RugCheck)
// ============================================================================
const SolanaSecurity = (() => {
  async function fetchReport(mint, apiKey) {
    const res = await Util.fetchWithTimeout(`${RUGCHECK_BASE}/v1/tokens/${mint}/report`, {
      headers: { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    }, 12000);
    if (!res.ok) throw new Error(`RugCheck ${res.status} untuk mint ${mint}`);
    return res.json();
  }

  // --- FUNGSI MURNI: normalisasi laporan RugCheck ---
  // Beberapa path field dicoba berurutan karena skema publik RugCheck pernah
  // berubah antar versi; field yang tidak ditemukan ditandai `null` (UNKNOWN),
  // TIDAK pernah diasumsikan aman/tidak aman secara diam-diam.
  function normalize(report) {
    if (!report) return null;
    const mintAuthority = Util.pick(report, ['token.mintAuthority', 'mintAuthority'], undefined);
    const freezeAuthority = Util.pick(report, ['token.freezeAuthority', 'freezeAuthority'], undefined);
    const mutableMeta = Util.pick(report, ['tokenMeta.mutable', 'tokenMeta.isMutable'], null);
    const topHoldersRaw = Util.pick(report, ['topHolders', 'top_holders'], []) || [];
    const top10Pct = Array.isArray(topHoldersRaw) && topHoldersRaw.length
      ? topHoldersRaw.slice(0, 10).reduce((sum, h) => sum + Number(Util.pick(h, ['pct', 'percentage'], 0) || 0), 0)
      : null;
    // lpLockedPct ditemukan di DUA kemungkinan lokasi tergantung endpoint
    // (/report vs /report/summary, dan versi API yang pernah berubah) — dicoba
    // top-level dulu (lebih umum di endpoint summary per dokumentasi komunitas
    // yang ditemukan di audit lanjutan), baru fallback ke rata-rata per-market.
    let lpLockedPct = null;
    const topLevelLp = Util.pick(report, ['lpLockedPct'], undefined);
    if (topLevelLp !== undefined) {
      lpLockedPct = Number(topLevelLp);
    } else {
      const markets = Util.pick(report, ['markets'], []) || [];
      if (Array.isArray(markets) && markets.length) {
        const vals = markets
          .map((m) => Number(Util.pick(m, ['lp.lpLockedPct', 'lp.lpLocked', 'lpLockedPct'], NaN)))
          .filter((v) => !Number.isNaN(v));
        if (vals.length) lpLockedPct = vals.reduce((a, b) => a + b, 0) / vals.length;
      }
    }
    const scoreNormalised = Util.pick(report, ['score_normalised', 'scoreNormalised', 'normalised_score'], null);
    const risksRaw = Util.pick(report, ['risks'], []) || [];

    return {
      source: 'rugcheck',
      mintAuthorityActive: mintAuthority !== undefined && !Util.isZeroAddress(mintAuthority),
      freezeAuthorityActive: freezeAuthority !== undefined && !Util.isZeroAddress(freezeAuthority),
      mintAuthorityUnknown: mintAuthority === undefined,
      freezeAuthorityUnknown: freezeAuthority === undefined,
      metadataMutable: mutableMeta === true,
      top10HolderPct: top10Pct,
      lpLockedPct,
      riskScoreNormalised: scoreNormalised !== null ? Number(scoreNormalised) : null,
      risks: Array.isArray(risksRaw)
        ? risksRaw.map((r) => ({ name: Util.pick(r, ['name'], '?'), level: Util.pick(r, ['level', 'severity'], 'info') }))
        : [],
      fetchedAt: Date.now(),
    };
  }

  async function fetchAndNormalize(mint, apiKey) {
    const report = await fetchReport(mint, apiKey);
    return normalize(report);
  }

  return { fetchReport, normalize, fetchAndNormalize };
})();

// ============================================================================
// SECURITY SCANNER — EVM / ROBINHOOD CHAIN (GoPlus + Blockscout + RPC mentah)
// ============================================================================
const EvmSecurity = (() => {
  async function fetchGoPlusRaw(chainId, address, apiKey) {
    const url = `${GOPLUS_BASE}/token_security/${chainId}?contract_addresses=${address}`;
    const res = await Util.fetchWithTimeout(url, { headers: { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) } }, 10000);
    if (!res.ok) throw new Error(`GoPlus HTTP ${res.status}`);
    const json = await res.json();
    if (json && typeof json.code === 'number' && json.code !== 1) {
      throw new Error(`GoPlus code=${json.code} msg=${json.message || 'tidak diketahui'}`);
    }
    const entry = json?.result?.[address.toLowerCase()];
    return entry || null; // null = chain/alamat ini belum/tidak dikenal GoPlus
  }

  // --- FUNGSI MURNI: normalisasi entry GoPlus ---
  function normalizeGoPlus(entry) {
    if (!entry) return null;
    const ownerAddress = entry.owner_address || null;
    return {
      source: 'goplus',
      isHoneypot: entry.is_honeypot === '1',
      isOpenSource: entry.is_open_source === '1',
      ownerAddress,
      ownerRenounced: Util.isZeroAddress(ownerAddress),
      canTakeBackOwnership: entry.can_take_back_ownership === '1',
      isMintable: entry.is_mintable === '1',
      isProxy: entry.is_proxy === '1',
      buyTaxPct: entry.buy_tax !== undefined && entry.buy_tax !== null ? Number(entry.buy_tax) * 100 : null,
      sellTaxPct: entry.sell_tax !== undefined && entry.sell_tax !== null ? Number(entry.sell_tax) * 100 : null,
      holderCount: entry.holder_count !== undefined ? Number(entry.holder_count) : null,
      lpHolderCount: Array.isArray(entry.lp_holders) ? entry.lp_holders.length : null,
    };
  }

  async function fetchBlockscoutVerified(explorerApiBase, address) {
    const res = await Util.fetchWithTimeout(`${explorerApiBase}/smart-contracts/${address}`, { headers: { Accept: 'application/json' } }, 10000);
    if (res.status === 404) return { isVerified: false, found: false };
    if (!res.ok) throw new Error(`Blockscout HTTP ${res.status}`);
    const json = await res.json();
    return {
      found: true,
      isVerified: json.is_verified === true,
      name: json.name ?? null,
      compilerVersion: json.compiler_version ?? null,
      optimizationEnabled: json.optimization_enabled ?? null,
    };
  }

  async function rpcCall(rpcUrl, method, params = []) {
    const res = await Util.fetchWithTimeout(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    }, 10000);
    if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(`RPC ${method} gagal: ${json.error.message || JSON.stringify(json.error)}`);
    return json.result;
  }

  // Orkestrasi lengkap: GoPlus dulu (paling kaya informasi), lalu Blockscout untuk
  // verifikasi source sebagai pelengkap. Gagal-lembut (graceful): jika GoPlus belum
  // mendukung chain Robinhood Chain yang masih baru, itu DILAPORKAN secara eksplisit
  // (goplusAvailable:false) — bukan dianggap "aman" secara diam-diam.
  async function fetchFullSecurity({ chainId, address, explorerApiBase, settings }) {
    const result = { goplus: null, goplusAvailable: true, goplusError: null, blockscout: null, blockscoutError: null };
    try {
      const entry = await fetchGoPlusRaw(chainId, address, settings?.goplusApiKey);
      result.goplus = normalizeGoPlus(entry);
      if (!entry) result.goplusAvailable = false;
    } catch (e) {
      result.goplusAvailable = false;
      result.goplusError = e.message;
    }
    try {
      result.blockscout = await fetchBlockscoutVerified(explorerApiBase, address);
    } catch (e) {
      result.blockscoutError = e.message;
    }
    return result;
  }

  return { fetchGoPlusRaw, normalizeGoPlus, fetchBlockscoutVerified, rpcCall, fetchFullSecurity };
})();

// ============================================================================
// EXECUTION SIMULATOR — Jupiter (Solana, nyata) + constant-product AMM math (EVM)
// ============================================================================
const ExecutionSimulator = (() => {
  async function jupiterQuote(inputMint, outputMint, amountRaw, slippageBps, apiKey) {
    const url = `${JUPITER_QUOTE_BASE}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${Math.floor(amountRaw)}&slippageBps=${slippageBps}`;
    const res = await Util.fetchWithTimeout(url, { headers: { Accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) } }, 10000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Jupiter quote HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    return res.json();
  }

  async function simulateSolanaRoundTrip(tokenMint, solAmount, settings) {
    const lamports = Math.floor(solAmount * LAMPORTS_PER_SOL);
    let buyQuote = null, buyError = null;
    try { buyQuote = await jupiterQuote(SOL_MINT, tokenMint, lamports, 100, settings?.jupiterApiKey); }
    catch (e) { buyError = e.message; }

    if (buyError || !buyQuote) {
      return { honeypotSuspect: true, estimable: false, reason: 'Tidak ada rute BELI dari Jupiter — token mungkin tidak likuid atau mint salah.', buyError };
    }

    const tokenOutRaw = Number(buyQuote.outAmount);
    let sellQuote = null, sellError = null;
    try { sellQuote = await jupiterQuote(tokenMint, SOL_MINT, tokenOutRaw, 100, settings?.jupiterApiKey); }
    catch (e) { sellError = e.message; }

    if (sellError || !sellQuote) {
      return {
        honeypotSuspect: true,
        estimable: true,
        reason: 'Beli berhasil disimulasikan, TAPI tidak ada rute JUAL — indikasi kuat HONEYPOT.',
        buyPriceImpactPct: Number(buyQuote.priceImpactPct ?? 0),
        sellError,
      };
    }

    const buyImpact = Number(buyQuote.priceImpactPct ?? 0);
    const sellImpact = Number(sellQuote.priceImpactPct ?? 0);
    const roundTripLossPct = Util.clamp((1 - Number(sellQuote.outAmount) / lamports) * 100, -100, 100);

    return {
      honeypotSuspect: roundTripLossPct > 50,
      estimable: true,
      buyPriceImpactPct: buyImpact,
      sellPriceImpactPct: sellImpact,
      roundTripLossPct,
      tokenOutRaw,
    };
  }

  // --- FUNGSI MURNI: estimasi price impact EVM dari reserve pool (x*y=k) ---
  // AKURAT untuk pool gaya Uniswap v2. Untuk v3/v4 (concentrated liquidity) ini
  // HANYA estimasi kasar karena reserve efektif di sekitar harga pasar bisa
  // berbeda dari total TVL yang dilaporkan DexScreener — ditandai lewat
  // `concentratedLiquidityWarning`.
  function simulateEvmAmmImpact(pair, amountUsd) {
    const liqUsd = pair?.liquidity?.usd ?? 0;
    if (!liqUsd || liqUsd <= 0) return { estimable: false, reason: 'Data likuiditas tidak tersedia dari DexScreener untuk pair ini.' };
    if (!(amountUsd > 0)) return { estimable: false, reason: 'Nominal simulasi harus lebih dari 0.' };
    const reservePerSideUsd = liqUsd / 2;
    const priceImpactPct = (amountUsd / (reservePerSideUsd + amountUsd)) * 100;
    const dexLower = (pair.dexId || '').toLowerCase();
    const concentratedLiquidityWarning = dexLower.includes('uniswap') &&
      (pair.labels || []).some((l) => /v3|v4/i.test(String(l)));
    return { estimable: true, priceImpactPct, method: 'constant-product-approx', concentratedLiquidityWarning };
  }

  return { jupiterQuote, simulateSolanaRoundTrip, simulateEvmAmmImpact };
})();

// ============================================================================
// SCORING ENGINE — "Jackpot Conviction Score" (0-100, deterministik & transparan)
// Bukan nasihat finansial. Setiap komponen di `breakdown` bisa ditampilkan ke
// user secara rinci (sesuai permintaan: skor bisa diklik untuk lihat rinciannya).
// ============================================================================
const ScoringEngine = (() => {
  function computeScore(pair, security) {
    const breakdown = [];

    // --- 1. HARD AUTO-REJECT FLAGS ---
    const hardRejectReasons = [];
    if (security?.source === 'rugcheck') {
      if (security.mintAuthorityActive) hardRejectReasons.push('Mint authority masih aktif (supply bisa dicetak ulang).');
      if (security.freezeAuthorityActive) hardRejectReasons.push('Freeze authority masih aktif (holder bisa dibekukan).');
    }
    if (security?.goplus) {
      if (security.goplus.isHoneypot) hardRejectReasons.push('GoPlus mendeteksi kontrak sebagai HONEYPOT.');
      if (!security.goplus.ownerRenounced && security.goplus.canTakeBackOwnership) {
        hardRejectReasons.push('Ownership belum di-renounce dan bisa diambil alih kembali.');
      }
    }
    if (hardRejectReasons.length) {
      return {
        score: 3, band: 'DANGER', hardReject: true, hardRejectReasons,
        breakdown: [{ label: 'Hard Auto-Reject', detail: hardRejectReasons.join(' '), points: -97 }],
      };
    }

    let score = 50; // baseline netral

    // --- 2. LIQUIDITY-TO-MARKETCAP HEALTH ---
    const mcap = pair.marketCap || pair.fdv || 0;
    const liq = pair.liquidity?.usd || 0;
    const liqRatio = mcap > 0 ? liq / mcap : 0;
    let liqPoints;
    if (liq < 1000) liqPoints = -30;
    else if (liqRatio >= 0.15) liqPoints = 20;
    else if (liqRatio >= 0.08) liqPoints = 12;
    else if (liqRatio >= 0.03) liqPoints = 4;
    else liqPoints = -15;
    score += liqPoints;
    breakdown.push({
      label: 'Liquidity / MCap',
      detail: `Liq $${Util.fmtUsd(liq)} vs MCap $${Util.fmtUsd(mcap)} (rasio ${(liqRatio * 100).toFixed(1)}%)`,
      points: liqPoints,
    });

    // --- 3. BUY/SELL PRESSURE & VELOCITY ---
    const m5 = pair.txns?.m5 || { buys: 0, sells: 0 };
    const h1 = pair.txns?.h1 || { buys: 0, sells: 0 };
    const totalM5 = m5.buys + m5.sells;
    const netBuyRatioM5 = totalM5 > 0 ? (m5.buys - m5.sells) / totalM5 : 0;
    const totalH1 = h1.buys + h1.sells;
    const accelFactor = totalH1 > 0 ? (totalM5 * 12) / (totalH1 + 1) : 0;
    let pressurePoints = Math.round(netBuyRatioM5 * 15);
    if (accelFactor > 2) pressurePoints += 8;
    score += pressurePoints;
    breakdown.push({
      label: 'Buy/Sell Pressure & Velocity',
      detail: `Net-buy 5m ${(netBuyRatioM5 * 100).toFixed(0)}%, akselerasi ${accelFactor.toFixed(1)}x vs rata-rata 1h`,
      points: pressurePoints,
    });

    // --- 4. TOP HOLDER CONCENTRATION (Solana) ---
    if (security?.top10HolderPct !== null && security?.top10HolderPct !== undefined) {
      let holderPoints;
      if (security.top10HolderPct > 60) holderPoints = -20;
      else if (security.top10HolderPct > 40) holderPoints = -10;
      else if (security.top10HolderPct < 20) holderPoints = 8;
      else holderPoints = 0;
      score += holderPoints;
      breakdown.push({
        label: 'Top 10 Holder Concentration',
        detail: `${security.top10HolderPct.toFixed(1)}% supply ada di 10 wallet teratas`,
        points: holderPoints,
      });
    }

    // --- 5. LP LOCK/BURN (Solana) ---
    if (security?.lpLockedPct !== null && security?.lpLockedPct !== undefined) {
      const lpPoints = security.lpLockedPct >= 90 ? 12 : security.lpLockedPct >= 50 ? 4 : -15;
      score += lpPoints;
      breakdown.push({ label: 'LP Locked/Burned', detail: `${security.lpLockedPct.toFixed(0)}% LP terkunci/di-burn`, points: lpPoints });
    }

    // --- 5b. SKOR RISIKO AGREGAT RugCheck (Solana) ---
    // RugCheck sudah menghitung banyak faktor risiko sekaligus (termasuk yang
    // TIDAK dimodelkan terpisah di atas, mis. metadata mutable, jaringan
    // insider) jadi skornya ditambahkan sebagai komponen sendiri, bukan diambil
    // mentah-mentah — supaya tetap transparan lewat breakdown. Konvensi
    // RugCheck: score_normalised 0-100, MAKIN TINGGI MAKIN BERISIKO (dikonfirmasi
    // dari 2 sumber independen, lihat README), jadi poinnya dibalik dari itu.
    if (security?.riskScoreNormalised !== null && security?.riskScoreNormalised !== undefined) {
      const rn = security.riskScoreNormalised;
      const rugcheckPoints = rn <= 20 ? 10 : rn <= 40 ? 3 : rn <= 60 ? -8 : -18;
      score += rugcheckPoints;
      breakdown.push({ label: 'Skor Risiko RugCheck', detail: `${rn.toFixed(0)}/100 (makin rendah makin aman)`, points: rugcheckPoints });
    }

    // --- 6. TAX & TRANSPARANSI KONTRAK (EVM / Robinhood Chain) ---
    if (security?.goplus) {
      const g = security.goplus;
      const totalTax = (g.buyTaxPct || 0) + (g.sellTaxPct || 0);
      let taxPoints = totalTax > 20 ? -20 : totalTax > 10 ? -8 : 4;
      if (g.isOpenSource) taxPoints += 6;
      if (g.isMintable) taxPoints -= 10;
      score += taxPoints;
      breakdown.push({
        label: 'EVM Tax & Transparansi Kontrak',
        detail: `Buy+Sell tax ${totalTax.toFixed(1)}% • open-source: ${g.isOpenSource ? 'ya' : 'tidak'} • mintable: ${g.isMintable ? 'ya' : 'tidak'}`,
        points: taxPoints,
      });
    } else if (security?.goplusAvailable === false) {
      breakdown.push({ label: 'EVM Security', detail: 'GoPlus belum mengenali chain/token ini — skor TIDAK memakai data keamanan EVM.', points: 0 });
    }

    // --- 7. UMUR PAIR (fresh-launch bonus kecil, sangat-baru = belum teruji) ---
    if (pair.pairCreatedAt) {
      const ageHours = (Date.now() - pair.pairCreatedAt) / 3_600_000;
      const agePoints = ageHours < 1 ? -6 : ageHours < 24 ? 2 : 0;
      score += agePoints;
      breakdown.push({ label: 'Umur Pair', detail: `${Util.ageLabel(pair.pairCreatedAt)} sejak pair dibuat`, points: agePoints });
    }

    score = Util.clamp(Math.round(score), 0, 100);
    const band = score >= 75 ? 'JACKPOT' : score >= 55 ? 'SOLID' : score >= 35 ? 'SPECULATIVE' : 'DANGER';
    return { score, band, hardReject: false, hardRejectReasons: [], breakdown };
  }

  return { computeScore };
})();

// ============================================================================
// RISK CALCULATOR — Position Sizing & TP/SL Execution Planner (matematika murni)
// ============================================================================
const RiskCalculator = (() => {
  function computePlan({ capital, riskPct, entryPrice, stopLossPct = 20 }) {
    if (!(capital > 0) || !(riskPct > 0) || !(entryPrice > 0) || !(stopLossPct > 0)) {
      return { valid: false, reason: 'Modal, risiko (%), harga entry, dan stop-loss (%) harus berupa angka positif.' };
    }
    const riskAmountUsd = capital * (riskPct / 100);
    const stopLossPrice = entryPrice * (1 - stopLossPct / 100);
    const rawPositionSizeUsd = riskAmountUsd / (stopLossPct / 100);
    const positionCappedByCapital = rawPositionSizeUsd > capital;
    const positionSizeUsd = Math.min(rawPositionSizeUsd, capital);
    const tokenQty = positionSizeUsd / entryPrice;

    const tpTiers = [
      { multiple: 2, sellPct: 100, label: 'Tarik 100% modal awal (full exit modal, sisa untung berjalan)' },
      { multiple: 5, sellPct: 50, label: 'Amankan profit — jual 50% dari sisa posisi' },
      { multiple: 10, sellPct: 100, label: 'Target akhir — tutup moonbag (atau sisakan sebagian secara sadar)' },
    ].map((t) => ({ ...t, priceTarget: entryPrice * t.multiple }));

    return { valid: true, riskAmountUsd, stopLossPrice, positionSizeUsd, positionCappedByCapital, tokenQty, tpTiers };
  }
  return { computePlan };
})();

// ============================================================================
// PRESET FILTERS — 1-klik (beroperasi pada array {pair, security, score})
// ============================================================================
const PresetFilters = (() => {
  const PRESETS = {
    jackpot_confluence: {
      label: 'JACKPOT CONFLUENCE',
      description: 'Skor konfluensi tertinggi + lolos audit keamanan dasar.',
      test: (row) => !row.score?.hardReject && (row.score?.score || 0) >= 70,
      sort: (a, b) => (b.score?.score || 0) - (a.score?.score || 0),
    },
    fresh_launch: {
      label: 'FRESH LAUNCH / GRADUATION',
      description: 'Pair berumur ≤ 6 jam dengan likuiditas awal yang sehat (> $1.000).',
      test: (row) => {
        const ageH = row.pair.pairCreatedAt ? (Date.now() - row.pair.pairCreatedAt) / 3_600_000 : Infinity;
        return ageH <= 6 && (row.pair.liquidity?.usd || 0) > 1000;
      },
      sort: (a, b) => (b.pair.pairCreatedAt || 0) - (a.pair.pairCreatedAt || 0),
    },
    volume_surge: {
      label: 'VOLUME & BUY SURGE',
      description: 'Lonjakan transaksi 5 menit dengan tekanan beli bersih dominan (>20%).',
      test: (row) => {
        const m5 = row.pair.txns?.m5 || { buys: 0, sells: 0 };
        const total = m5.buys + m5.sells;
        const netBuy = total > 0 ? (m5.buys - m5.sells) / total : 0;
        return total >= 10 && netBuy > 0.2;
      },
      sort: (a, b) => (b.pair.volume?.m5 || 0) - (a.pair.volume?.m5 || 0),
    },
    safe_contract_only: {
      label: 'SAFE CONTRACT ONLY',
      description: 'Lolos seluruh pemeriksaan anti-rug & distribusi holder sehat (skor ≥ 55).',
      test: (row) => !!row.security && !row.score?.hardReject && (row.score?.score || 0) >= 55,
      sort: (a, b) => (b.score?.score || 0) - (a.score?.score || 0),
    },
  };
  function apply(presetKey, rows) {
    const preset = PRESETS[presetKey];
    if (!preset) return rows;
    return rows.filter(preset.test).sort(preset.sort);
  }
  return { PRESETS, apply };
})();

// ============================================================================
// PRICE HISTORY — buffer rolling in-memory per pair, dipakai untuk sparkline.
// JUJUR: DexScreener versi gratis TIDAK punya endpoint candle/OHLC/historical
// (dikonfirmasi lewat dokumentasi pihak ketiga, lihat README). Jadi histori di
// sini dibangun live selama sesi berjalan (setiap refresh/polling menambah satu
// titik), BUKAN histori sejak token dibuat. Chart akan "kosong di awal, terisi
// seiring waktu" — ini dikomunikasikan di UI, bukan diam-diam dianggap lengkap.
// ============================================================================
const PriceHistory = (() => {
  const MAX_POINTS = 60;
  const store = new Map(); // key: `${chain}:${pairAddress}` -> [{t, price, score}]

  function push(chain, pairAddress, price, score) {
    const key = `${chain}:${pairAddress}`;
    const arr = store.get(key) || [];
    const last = arr[arr.length - 1];
    if (last && Date.now() - last.t < 4000) return arr; // throttle: jangan tambah titik < 4 detik
    const next = [...arr, { t: Date.now(), price, score }].slice(-MAX_POINTS);
    store.set(key, next);
    return next;
  }
  function get(chain, pairAddress) { return store.get(`${chain}:${pairAddress}`) || []; }
  function clear() { store.clear(); }

  // --- FUNGSI MURNI: ubah array titik jadi path SVG polyline yang di-normalisasi ---
  function toSparklinePoints(points, width = 100, height = 28) {
    if (!points || points.length < 2) return null;
    const prices = points.map((p) => p.price).filter((p) => typeof p === 'number' && !Number.isNaN(p));
    if (prices.length < 2) return null;
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const range = max - min || 1;
    const stepX = width / (points.length - 1);
    return points.map((p, i) => {
      const x = (i * stepX).toFixed(2);
      const y = (height - ((p.price - min) / range) * height).toFixed(2);
      return `${x},${y}`;
    }).join(' ');
  }

  return { push, get, clear, toSparklinePoints, MAX_POINTS };
})();

// ============================================================================
// NOTIFICATIONS — desktop notification nyata (Notification API) untuk alert
// watchlist, sebagai pelengkap toast in-app. JUJUR: ini TETAP butuh tab/browser
// dalam keadaan terbuka (boleh di tab lain/minimized) — bukan push lewat server
// saat browser benar-benar ditutup, karena itu butuh infrastruktur backend/
// service-worker-push yang di luar lingkup satu file HTML statis tanpa server.
// ============================================================================
const DesktopNotify = (() => {
  function isSupported() { return typeof Notification !== 'undefined'; }
  function permission() { return isSupported() ? Notification.permission : 'unsupported'; }
  async function requestPermission() {
    if (!isSupported()) return 'unsupported';
    try { return await Notification.requestPermission(); }
    catch (e) { return 'denied'; }
  }
  function fire(title, body) {
    if (!isSupported() || Notification.permission !== 'granted') return false;
    try { new Notification(title, { body, icon: undefined }); return true; }
    catch (e) { console.warn('[DesktopNotify] gagal menampilkan notifikasi', e); return false; }
  }
  return { isSupported, permission, requestPermission, fire };
})();

// ============================================================================
// NETWORK STATUS — latency/health check RPC (dipakai untuk indikator di header)
// ============================================================================
const NetworkStatus = (() => {
  async function pingJsonRpc(rpcUrl, method) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    try {
      const res = await Util.fetchWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
      }, 8000);
      const json = await res.json();
      const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      return { ok: res.ok && !json.error, latencyMs: Math.round(t1 - t0), result: json.result ?? null };
    } catch (e) {
      return { ok: false, latencyMs: null, error: e.message };
    }
  }
  const pingSolana = (rpcUrl) => pingJsonRpc(rpcUrl, 'getHealth');
  const pingRobinhood = (rpcUrl) => pingJsonRpc(rpcUrl, 'eth_blockNumber');
  return { pingSolana, pingRobinhood };
})();

// ============================================================================
// UI — semua render DOM. Hanya dipanggil di browser (App.init menjaga ini).
// ============================================================================
const UI = (() => {
  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) node.setAttribute(k, v);
    }
    (Array.isArray(children) ? children : [children]).forEach((c) => {
      if (c === null || c === undefined) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function scoreBadgeClass(band) {
    return { JACKPOT: 'badge-jackpot', SOLID: 'badge-solid', SPECULATIVE: 'badge-speculative', DANGER: 'badge-danger' }[band] || 'badge-speculative';
  }

  function toast(message, type = 'info') {
    const host = document.getElementById('toast-host');
    if (!host) return;
    const node = el('div', { class: `toast toast-${type}` }, message);
    host.appendChild(node);
    requestAnimationFrame(() => node.classList.add('toast-show'));
    setTimeout(() => { node.classList.remove('toast-show'); setTimeout(() => node.remove(), 250); }, 4200);
  }

  function renderNetworkStatus(container, chainKey, status, usingCustomRpc) {
    container.innerHTML = '';
    const label = chainKey === 'solana' ? 'Solana RPC' : 'Robinhood RPC';
    // RPC publik Solana (api.mainnet-beta.solana.com) DIKONFIRMASI sering
    // menolak request browser langsung (403/CORS) karena rate-limit bersama —
    // ini bukan kegagalan fitur SOLAHOOD (market data & live feed tidak
    // bergantung pada ping ini sama sekali), jadi ditampilkan netral/abu-abu,
    // bukan merah alarm, supaya tidak terlihat seperti aplikasi rusak padahal
    // tidak. Kalau kamu isi Helius API key di Settings, ping ini otomatis
    // memakai RPC Helius yang jauh lebih andal untuk dipanggil dari browser.
    const isKnownFlakyPublicSolana = chainKey === 'solana' && !usingCustomRpc && !status.ok;
    let dotClass, text;
    if (status.ok) { dotClass = 'dot-ok'; text = `${label} · ${status.latencyMs}ms`; }
    else if (status.latencyMs === undefined && !status.error) { dotClass = 'dot-pending'; text = 'Menghubungkan…'; }
    else if (isKnownFlakyPublicSolana) { dotClass = 'dot-muted'; text = 'RPC publik dibatasi (data tetap jalan)'; }
    else { dotClass = 'dot-error'; text = `${label} tidak merespons`; }
    container.appendChild(el('span', { class: `status-dot ${dotClass}` }));
    container.appendChild(el('span', { class: 'status-label' }, text));
    if (isKnownFlakyPublicSolana) container.appendChild(el('span', { class: 'retry-hint' }, ' · isi Helius key di Settings untuk hasil stabil'));
  }

  function renderEmpty(container, message) {
    container.innerHTML = '';
    container.appendChild(el('div', { class: 'empty-state' }, [
      el('div', { class: 'empty-icon' }, '◇'),
      el('div', {}, message),
    ]));
  }

  function renderLoading(container, message = 'Memuat data on-chain…') {
    container.innerHTML = '';
    container.appendChild(el('div', { class: 'loading-state' }, [el('div', { class: 'spinner' }), el('div', {}, message)]));
  }

  function sparklineSvg(points, posColor) {
    const svgPoints = PriceHistory.toSparklinePoints(points, 64, 22);
    if (!svgPoints) {
      const span = el('span', { class: 'spark-empty' }, '···');
      return span;
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 64 22');
    svg.setAttribute('class', 'sparkline');
    const poly = document.createElementNS(ns, 'polyline');
    poly.setAttribute('points', svgPoints);
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', posColor ? 'var(--pos)' : 'var(--neg)');
    poly.setAttribute('stroke-width', '1.5');
    poly.setAttribute('stroke-linejoin', 'round');
    poly.setAttribute('stroke-linecap', 'round');
    svg.appendChild(poly);
    return svg;
  }

  function renderGrid(container, rows, chain, handlers) {
    container.innerHTML = '';
    if (!rows.length) return renderEmpty(container, 'Tidak ada token yang cocok dengan filter saat ini.');

    const table = el('table', { class: 'data-grid' });
    const thead = el('thead', {}, el('tr', {}, [
      'TOKEN', 'HARGA', 'TREN SESI', '5M', '1H', '6H', '24H', 'VOL 5M', 'LIKUIDITAS', 'BUY/SELL 5M', 'SKOR', '',
    ].map((h) => el('th', {}, h))));
    table.appendChild(thead);

    const tbody = el('tbody');
    rows.forEach(({ pair, score, security }) => {
      const m5 = pair.txns.m5;
      const history = PriceHistory.get(chain, pair.pairAddress);
      const trendUp = history.length >= 2 ? history[history.length - 1].price >= history[0].price : (pair.priceChange.h1 >= 0);
      const tr = el('tr', { class: 'grid-row', tabindex: '0' }, [
        el('td', { class: 'cell-token' }, [
          el('div', { class: 'token-symbol' }, pair.baseToken.symbol),
          el('div', { class: 'token-sub' }, `${Util.ageLabel(pair.pairCreatedAt)} · ${pair.dexId || '?'}`),
        ]),
        el('td', { class: 'cell-num' }, pair.priceUsd !== null ? `$${Util.fmtUsd(pair.priceUsd, { decimals: 6 })}` : '—'),
        el('td', { class: 'cell-spark' }, sparklineSvg(history, trendUp)),
        el('td', { class: `cell-num ${Util.pctToneClass(pair.priceChange.m5)}` }, Util.fmtPct(pair.priceChange.m5)),
        el('td', { class: `cell-num ${Util.pctToneClass(pair.priceChange.h1)}` }, Util.fmtPct(pair.priceChange.h1)),
        el('td', { class: `cell-num ${Util.pctToneClass(pair.priceChange.h6)}` }, Util.fmtPct(pair.priceChange.h6)),
        el('td', { class: `cell-num ${Util.pctToneClass(pair.priceChange.h24)}` }, Util.fmtPct(pair.priceChange.h24)),
        el('td', { class: 'cell-num' }, `$${Util.fmtUsd(pair.volume.m5)}`),
        el('td', { class: 'cell-num' }, `$${Util.fmtUsd(pair.liquidity.usd)}`),
        el('td', { class: 'cell-num' }, [el('span', { class: 'buy-count' }, String(m5.buys)), ' / ', el('span', { class: 'sell-count' }, String(m5.sells))]),
        el('td', {}, score ? el('span', { class: `score-badge ${scoreBadgeClass(score.band)}` }, `${score.score}`) : el('span', { class: 'score-badge badge-pending' }, '…')),
        el('td', {}, el('button', { class: 'btn-icon', onclick: () => handlers.onOpenDetail(pair) }, '→')),
      ]);
      tr.addEventListener('click', () => handlers.onOpenDetail(pair));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.appendChild(table);
  }

  function liveStatusLabel(status) {
    return {
      idle: 'Tidak aktif', connecting: 'Menghubungkan…', open: 'LIVE', closed: 'Terputus — mencoba lagi…',
      error: 'Error koneksi', unsupported: 'Browser tidak mendukung WebSocket', no_key: 'Butuh API key (Settings)',
    }[status] || status;
  }

  function renderLiveStatus(container, status) {
    container.innerHTML = '';
    const dotClass = status === 'open' ? 'dot-ok' : (status === 'connecting' ? 'dot-pending' : 'dot-error');
    container.appendChild(el('span', { class: `status-dot ${dotClass} ${status === 'open' ? 'dot-live' : ''}` }));
    container.appendChild(el('span', {}, liveStatusLabel(status)));
    if (status !== 'open' && status !== 'connecting') container.appendChild(el('span', { class: 'retry-hint' }, ' · klik untuk coba lagi'));
  }

  function liveEmptyMessage(chain, status) {
    if (status === 'connecting') return chain === 'solana' ? 'Menghubungkan ke firehose pump.fun…' : 'Menghubungkan ke Bitquery…';
    if (status === 'timeout') return 'Koneksi tidak merespons lebih dari 12 detik (kemungkinan jaringan/firewall memblokir WebSocket di sini). Tekan "Coba Lagi" di bawah, atau buka file ini langsung di browser (Safari/Chrome) kalau sedang dibuka lewat preview dalam-aplikasi.';
    if (status === 'error') return 'Koneksi live feed error. Tekan "Coba Lagi", atau cek console browser (F12 / inspect) untuk detail errornya.';
    if (status === 'closed') return 'Koneksi terputus — mencoba menyambung ulang otomatis… kalau tidak kunjung tersambung, tekan "Coba Lagi".';
    if (status === 'unsupported') return 'Browser ini tidak mendukung WebSocket.';
    if (status === 'no_key') return 'Live feed Robinhood Chain butuh Bitquery API key di Settings — atau pindah ke tab GRID untuk data via polling DexScreener (tetap data nyata, bukan realtime).';
    return chain === 'solana' ? 'Terhubung — menunggu token baru dari pump.fun…' : 'Terhubung — menunggu event baru dari Bitquery…';
  }

  // Palet gradien avatar deterministik dari simbol token (bukan acak — simbol yang
  // sama selalu dapat warna yang sama, dan tanpa perlu fetch gambar/metadata yang bisa
  // memperlambat/gagal untuk firehose berkecepatan tinggi seperti ini).
  const AVATAR_GRADIENTS = [
    ['#8b5cf6', '#ec4899'], ['#06b6d4', '#3b82f6'], ['#f59e0b', '#ef4444'],
    ['#10b981', '#06b6d4'], ['#ec4899', '#f59e0b'], ['#6366f1', '#8b5cf6'],
  ];
  function avatarGradientFor(seed) {
    // PENTING: seed HARUS id unik (mint address), bukan symbol/name — banyak
    // token pump.fun berbagi nama yang sama persis (copycat/name-squatting;
    // ditemukan di audit: 3 token berbeda semua bernama identik) dan symbol
    // yang sama dengan casing beda ("koin" vs "KOIN") dulu sempat menghasilkan
    // warna avatar BERBEDA padahal huruf yang tampil ("KO") terlihat sama persis
    // — sekarang konsisten karena kuncinya selalu alamat mint yang unik.
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    return AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length];
  }

  function renderLiveFeed(container, events, chain, status, handlers) {
    container.innerHTML = '';
    if (!events.length) {
      renderEmpty(container, liveEmptyMessage(chain, status));
      if (status !== 'connecting' && status !== 'no_key' && status !== 'unsupported') {
        container.appendChild(el('button', { class: 'btn-outline retry-btn', onclick: handlers.onRetry }, '↻ Coba Lagi'));
      }
      return;
    }
    const grid = el('div', { class: 'live-feed-grid' });
    events.forEach((e) => {
      const [c1, c2] = avatarGradientFor(e.mint || e.symbol || '?');
      const isBrandNew = Date.now() - e.receivedAt < 60000;
      const tile = el('div', { class: 'live-tile', onclick: () => handlers.onAnalyze(e) }, [
        isBrandNew ? el('span', { class: 'live-tile-new-badge' }, 'BARU') : null,
        el('div', { class: 'live-tile-avatar', style: `background:linear-gradient(135deg,${c1},${c2})` },
          (e.symbol || '?').slice(0, 2).toUpperCase()),
        el('div', { class: 'live-tile-symbol' }, e.symbol),
        el('div', { class: 'live-tile-name' }, e.name),
        el('div', { class: 'live-tile-meta' }, [
          e.marketCapSol !== null ? el('span', {}, `${e.marketCapSol.toFixed(1)} SOL MC`) : (e.initialBuySol ? el('span', {}, `${e.initialBuySol.toFixed(2)} SOL buy`) : null),
          el('span', { class: 'live-tile-age' }, Util.ageLabel(e.receivedAt)),
        ].filter(Boolean)),
      ].filter(Boolean));
      grid.appendChild(tile);
    });
    container.appendChild(grid);
  }

  function renderSecurityChecklist(container, security, chainKey) {
    container.innerHTML = '';
    if (!security || (chainKey === 'solana' && !security.source) || (chainKey === 'robinhood' && security.goplusAvailable === false && !security.blockscout)) {
      container.appendChild(el('div', { class: 'security-unavailable' },
        'Data keamanan belum tersedia untuk token ini dari penyedia yang dikonfigurasi. Jangan anggap ini "aman" — coba lagi atau verifikasi manual.'));
      return;
    }
    const rows = [];
    if (chainKey === 'solana') {
      rows.push(['Mint Authority', security.mintAuthorityUnknown ? 'TIDAK DIKETAHUI' : security.mintAuthorityActive ? 'AKTIF (risiko)' : 'Sudah di-revoke', security.mintAuthorityActive ? 'bad' : security.mintAuthorityUnknown ? 'warn' : 'good']);
      rows.push(['Freeze Authority', security.freezeAuthorityUnknown ? 'TIDAK DIKETAHUI' : security.freezeAuthorityActive ? 'AKTIF (risiko)' : 'Sudah di-revoke', security.freezeAuthorityActive ? 'bad' : security.freezeAuthorityUnknown ? 'warn' : 'good']);
      rows.push(['LP Locked/Burned', security.lpLockedPct !== null ? `${security.lpLockedPct.toFixed(0)}%` : 'Tidak diketahui', security.lpLockedPct >= 80 ? 'good' : security.lpLockedPct >= 40 ? 'warn' : 'bad']);
      rows.push(['Top 10 Holder', security.top10HolderPct !== null ? `${security.top10HolderPct.toFixed(1)}%` : 'Tidak diketahui', security.top10HolderPct < 30 ? 'good' : security.top10HolderPct < 50 ? 'warn' : 'bad']);
    } else {
      const g = security.goplus;
      if (g) {
        rows.push(['Honeypot (GoPlus)', g.isHoneypot ? 'TERDETEKSI' : 'Tidak terdeteksi', g.isHoneypot ? 'bad' : 'good']);
        rows.push(['Ownership', g.ownerRenounced ? 'Sudah renounced' : 'Belum renounced', g.ownerRenounced ? 'good' : 'warn']);
        rows.push(['Mintable', g.isMintable ? 'Ya (risiko)' : 'Tidak', g.isMintable ? 'bad' : 'good']);
        rows.push(['Buy/Sell Tax', `${(g.buyTaxPct ?? 0).toFixed(1)}% / ${(g.sellTaxPct ?? 0).toFixed(1)}%`, (g.buyTaxPct + g.sellTaxPct) > 15 ? 'warn' : 'good']);
      } else {
        rows.push(['GoPlus Security', 'Chain/token ini belum dikenali GoPlus', 'warn']);
      }
      if (security.blockscout) {
        rows.push(['Verified Source (Blockscout)', security.blockscout.isVerified ? 'Terverifikasi' : 'Belum terverifikasi', security.blockscout.isVerified ? 'good' : 'warn']);
      }
    }
    rows.forEach(([label, value, tone]) => {
      container.appendChild(el('div', { class: `security-row tone-${tone}` }, [
        el('span', { class: 'security-dot' }), el('span', { class: 'security-label' }, label), el('span', { class: 'security-value' }, value),
      ]));
    });
  }

  function renderScoreBreakdown(container, score) {
    container.innerHTML = '';
    if (!score) return;
    container.appendChild(el('div', { class: `score-hero ${scoreBadgeClass(score.band)}` }, [
      el('div', { class: 'score-hero-number' }, String(score.score)),
      el('div', { class: 'score-hero-band' }, score.band),
    ]));
    score.breakdown.forEach((b) => {
      container.appendChild(el('div', { class: 'breakdown-row' }, [
        el('span', { class: 'breakdown-label' }, b.label),
        el('span', { class: 'breakdown-detail' }, b.detail),
        el('span', { class: `breakdown-points ${b.points >= 0 ? 'pos' : 'neg'}` }, (b.points >= 0 ? '+' : '') + b.points),
      ]));
    });
  }

  return { el, toast, renderNetworkStatus, renderEmpty, renderLoading, renderGrid, renderSecurityChecklist, renderScoreBreakdown, scoreBadgeClass, renderLiveStatus, renderLiveFeed, avatarGradientFor };
})();

// ============================================================================
// APP — orkestrasi: init, polling loop, event wiring (hanya berjalan di browser)
// ============================================================================
const App = (() => {
  let rowsCache = { solana: [], robinhood: [] };
  let liveFeedEvents = { solana: [], robinhood: [] };
  const MAX_LIVE_EVENTS = 150;
  let refreshTimer = null;

  // ---- LIVE FEED (realtime firehose) ----
  let liveStatusByChain = { solana: 'idle', robinhood: 'idle' };

  function onLiveStatusChange(chainKey, status, detail) {
    liveStatusByChain[chainKey] = status;
    if (detail) console.warn(`[LiveFeed:${chainKey}]`, status, detail);
    if (Store.get().activeChain !== chainKey) return;
    const el = document.getElementById('live-status');
    if (el) UI.renderLiveStatus(el, status);
    // Status berubah (apalagi ke error/timeout/closed) wajib ikut mengubah apa yang
    // tampil di badan live feed kalau belum ada satu pun event — supaya area itu
    // TIDAK PERNAH diam kosong tanpa penjelasan + jalan keluar (retry).
    if (!liveFeedEvents[chainKey].length && Store.get().viewMode === 'live') renderActiveLiveFeed();
  }

  function reconnectLiveFeed(chainKey) {
    if (chainKey === 'solana') PumpPortalFeed.reconnectNow(
      (evt) => onLiveTokenEvent('solana', evt), (s, d) => onLiveStatusChange('solana', s, d)
    );
    else BitqueryFeed.reconnectNow();
  }

  function onLiveTokenEvent(chainKey, normalizedEvent) {
    if (!ContentModeration.isTokenEventSafe(normalizedEvent)) return; // disaring, tidak masuk feed sama sekali
    liveFeedEvents[chainKey] = [normalizedEvent, ...liveFeedEvents[chainKey]].slice(0, MAX_LIVE_EVENTS);
    if (Store.get().activeChain === chainKey && Store.get().viewMode === 'live') renderActiveLiveFeed();
  }

  function connectLiveFeedForChain(chainKey) {
    const state = Store.get();
    if (chainKey === 'solana') {
      PumpPortalFeed.connect(
        (evt) => onLiveTokenEvent('solana', evt),
        (status, detail) => onLiveStatusChange('solana', status, detail)
      );
    } else {
      BitqueryFeed.connect(
        state.settings.bitqueryApiKey,
        state.settings.bitqueryQuery,
        (events) => onLiveTokenEvent('robinhood', events.map((e) => ({
          mint: e.contract, name: e.contract ? `Kontrak ${e.contract.slice(0, 8)}…` : '?', symbol: '?',
          creator: null, initialBuySol: 0, marketCapSol: null, receivedAt: Date.now(), txHash: e.txHash,
        }))),
        (status, detail) => onLiveStatusChange('robinhood', status, detail)
      );
    }
  }

  function disconnectAllLiveFeeds() { PumpPortalFeed.disconnect(); BitqueryFeed.disconnect(); }

  async function onAnalyzeLiveEvent(liveEvent, chainKey, attempt = 0) {
    UI.toast(`Mencari data pasar untuk ${liveEvent.symbol}…`, 'info');
    try {
      const pairs = await DexScreenerAdapter.tokenPairs(CHAINS[chainKey].dexscreenerId, liveEvent.mint);
      if (!pairs.length) {
        if (attempt < 3) { setTimeout(() => onAnalyzeLiveEvent(liveEvent, chainKey, attempt + 1), 3000); return; }
        UI.toast(`${liveEvent.symbol} belum terindeks DexScreener (token sangat baru) — coba lagi sesaat lagi.`, 'alert');
        return;
      }
      const pair = pairs.reduce((best, p) => (p.liquidity.usd > (best?.liquidity.usd || 0) ? p : best), null);
      const row = { pair, security: null, score: ScoringEngine.computeScore(pair, null) };
      const idx = rowsCache[chainKey].findIndex((r) => r.pair.pairAddress === pair.pairAddress);
      if (idx >= 0) rowsCache[chainKey][idx] = row; else rowsCache[chainKey] = [row, ...rowsCache[chainKey]];
      await enrichSecurityForVisible([row], chainKey);
      openDetailDrawer(pair);
    } catch (e) {
      UI.toast(`Gagal mengambil data ${liveEvent.symbol}: ${e.message}`, 'alert');
    }
  }

  function renderActiveLiveFeed() {
    const state = Store.get();
    const chainKey = state.activeChain;
    const container = document.getElementById('live-feed');
    if (!container) return;
    UI.renderLiveFeed(container, liveFeedEvents[chainKey], chainKey, liveStatusByChain[chainKey], {
      onAnalyze: (evt) => onAnalyzeLiveEvent(evt, chainKey),
      onRetry: () => reconnectLiveFeed(chainKey),
    });
  }

  async function buildRowsForChain(chainKey) {
    const chain = CHAINS[chainKey];
    const state = Store.get();
    const watch = state.watchlist.filter((w) => w.chain === chainKey);

    // Sumber token: (a) watchlist pengguna, (b) profil token terbaru dari DexScreener.
    const profileAddrs = (await DexScreenerAdapter.latestTokenProfiles(chain.dexscreenerId).catch(() => []))
      .map((p) => p.tokenAddress)
      .filter(Boolean)
      .slice(0, 24);
    const watchAddrs = watch.map((w) => w.tokenAddress).filter(Boolean);
    const addrs = Array.from(new Set([...watchAddrs, ...profileAddrs]));
    if (!addrs.length) return [];

    const batches = [];
    for (let i = 0; i < addrs.length; i += 30) batches.push(addrs.slice(i, i + 30).join(','));
    const pairArrays = await Promise.all(
      batches.map((csv) => DexScreenerAdapter.tokensByAddresses(chain.dexscreenerId, csv).catch(() => []))
    );
    const pairs = pairArrays.flat().filter(Boolean);

    // Satu pair per token (yang likuiditasnya terbesar) supaya grid tidak duplikat.
    const byToken = new Map();
    for (const p of pairs) {
      const key = p.baseToken.address;
      if (!byToken.has(key) || (p.liquidity.usd > byToken.get(key).liquidity.usd)) byToken.set(key, p);
    }
    return Array.from(byToken.values()).map((pair) => ({ pair, security: null, score: ScoringEngine.computeScore(pair, null) }));
  }

  async function enrichSecurityForVisible(rows, chainKey) {
    const state = Store.get();
    const top = rows.slice(0, 12); // batasi call security supaya tidak melanggar rate-limit gratis
    await Promise.all(top.map(async (row) => {
      try {
        if (chainKey === 'solana') {
          row.security = await SolanaSecurity.fetchAndNormalize(row.pair.baseToken.address, state.settings.rugcheckApiKey);
        } else {
          row.security = await EvmSecurity.fetchFullSecurity({
            chainId: ROBINHOOD_CHAIN_ID,
            address: row.pair.baseToken.address,
            explorerApiBase: state.settings.robinhoodExplorerApi,
            settings: state.settings,
          });
        }
      } catch (e) {
        row.security = null;
        console.warn('[App] security fetch gagal untuk', row.pair.baseToken.symbol, e.message);
      }
      row.score = ScoringEngine.computeScore(row.pair, row.security);
    }));
    return rows;
  }

  function checkAlerts(rows, chainKey) {
    const state = Store.get();
    const watchPairAddrs = new Set(state.watchlist.filter((w) => w.chain === chainKey).map((w) => w.pairAddress));
    rows.forEach(({ pair, score }) => {
      if (!watchPairAddrs.has(pair.pairAddress)) return;
      if (score && score.score >= state.settings.alertScoreThreshold) {
        const msg = `${pair.baseToken.symbol} skor ${score.score} melewati ambang alert (${state.settings.alertScoreThreshold})`;
        UI.toast(`⚡ ${msg}`, 'alert');
        if (state.settings.desktopNotifications) DesktopNotify.fire('SOLAHOOD — Alert Watchlist', msg);
        Store.pushAlert({ chain: chainKey, pairAddress: pair.pairAddress, symbol: pair.baseToken.symbol, reason: `Skor ${score.score} >= ${state.settings.alertScoreThreshold}` });
      }
    });
  }

  async function refreshActiveChain() {
    const state = Store.get();
    const chainKey = state.activeChain;
    const gridEl = document.getElementById('token-grid');
    const liveEl = document.getElementById('live-feed');
    if (!rowsCache[chainKey].length && state.viewMode === 'grid') UI.renderLoading(gridEl, 'Memuat data grid…');
    try {
      let rows = await buildRowsForChain(chainKey);
      rows = await enrichSecurityForVisible(rows, chainKey);
      rowsCache[chainKey] = rows;
      rows.forEach((r) => { if (r.pair.priceUsd !== null) PriceHistory.push(chainKey, r.pair.pairAddress, r.pair.priceUsd, r.score?.score); });
      checkAlerts(rows, chainKey);
      renderActiveGrid();
      updateNetworkStatus(chainKey);
    } catch (e) {
      console.error('[App] refresh gagal:', e);
      updateNetworkStatus(chainKey);
      // PENTING (bugfix): error di sini DULU hanya ditulis ke #token-grid, yang
      // hidden kalau viewMode = 'live' (default) — akibatnya tab LIVE FEED diam
      // kosong tanpa pesan apa pun saat DexScreener gagal dimuat. Sekarang kedua
      // kemungkinan tampilan ditangani secara eksplisit.
      if (gridEl) {
        gridEl.innerHTML = '';
        gridEl.appendChild(UI.el('div', { class: 'empty-state' }, [UI.el('div', { class: 'empty-icon' }, '◇'), UI.el('div', {}, `Gagal memuat data grid: ${e.message}`)]));
        gridEl.appendChild(UI.el('button', { class: 'btn-outline retry-btn', onclick: () => refreshActiveChain() }, '↻ Coba Lagi'));
      }
      if (state.viewMode === 'live' && liveEl && !liveFeedEvents[chainKey].length) {
        liveEl.innerHTML = '';
        liveEl.appendChild(UI.el('div', { class: 'empty-state' }, [
          UI.el('div', { class: 'empty-icon' }, '◇'),
          UI.el('div', {}, `Data pasar (DexScreener) gagal dimuat: ${e.message}`),
          UI.el('div', { class: 'empty-sub' }, 'Firehose token baru berjalan terpisah lewat WebSocket — lihat status LIVE di atas; kartu akan tetap muncul begitu WebSocket-nya tersambung meski ini gagal.'),
        ]));
        liveEl.appendChild(UI.el('button', { class: 'btn-outline retry-btn', onclick: () => refreshActiveChain() }, '↻ Coba Lagi'));
      }
    }
  }

  function renderActiveGrid() {
    const state = Store.get();
    const chainKey = state.activeChain;
    const gridEl = document.getElementById('token-grid');
    const liveEl = document.getElementById('live-feed');
    const isLive = state.viewMode === 'live';
    if (gridEl) gridEl.hidden = isLive;
    if (liveEl) liveEl.hidden = !isLive;
    if (isLive) { renderActiveLiveFeed(); return; }
    if (!gridEl) return;
    let filtered = PresetFilters.apply(state.activePreset, rowsCache[chainKey]);
    if (state.watchlistOnly) {
      const watchedAddrs = new Set(state.watchlist.filter((w) => w.chain === chainKey).map((w) => w.pairAddress));
      filtered = filtered.filter((row) => watchedAddrs.has(row.pair.pairAddress));
    }
    if (state.watchlistOnly && !filtered.length) {
      UI.renderEmpty(gridEl, 'Watchlist kosong untuk chain ini (atau tidak ada yang lolos filter aktif). Buka detail token lalu tekan "Tambah ke Watchlist".');
      return;
    }
    UI.renderGrid(gridEl, filtered, chainKey, { onOpenDetail: openDetailDrawer });
  }

  async function updateNetworkStatus(chainKey) {
    const state = Store.get();
    const statusEl = document.getElementById('network-status');
    if (!statusEl) return;
    let status, usingCustomRpc;
    if (chainKey === 'solana') {
      const customRpcConfigured = state.settings.solanaRpc !== SOLANA_RPC_DEFAULT;
      const heliusRpc = state.settings.heliusApiKey ? `https://mainnet.helius-rpc.com/?api-key=${state.settings.heliusApiKey}` : null;
      usingCustomRpc = customRpcConfigured || !!heliusRpc;
      status = await NetworkStatus.pingSolana(heliusRpc || state.settings.solanaRpc);
    } else {
      usingCustomRpc = state.settings.robinhoodRpc !== ROBINHOOD_RPC_DEFAULT;
      status = await NetworkStatus.pingRobinhood(state.settings.robinhoodRpc);
    }
    UI.renderNetworkStatus(statusEl, chainKey, status, usingCustomRpc);
  }

  function openDetailDrawer(pair) {
    const drawer = document.getElementById('detail-drawer');
    if (!drawer) return;
    const state = Store.get();
    const chainKey = state.activeChain;
    const row = rowsCache[chainKey].find((r) => r.pair.pairAddress === pair.pairAddress);
    drawer.hidden = false;
    document.getElementById('drawer-title').textContent = `${pair.baseToken.symbol} / ${pair.quoteToken.symbol}`;
    UI.renderScoreBreakdown(document.getElementById('drawer-score'), row?.score);
    UI.renderSecurityChecklist(document.getElementById('drawer-security'), row?.security, chainKey);

    const watchBtn = document.getElementById('drawer-watch-btn');
    const isWatched = state.watchlist.some((w) => w.chain === chainKey && w.pairAddress === pair.pairAddress);
    watchBtn.textContent = isWatched ? '★ Di Watchlist' : '☆ Tambah ke Watchlist';
    watchBtn.onclick = () => {
      if (isWatched) Store.removeFromWatchlist(chainKey, pair.pairAddress);
      else Store.addToWatchlist({ chain: chainKey, pairAddress: pair.pairAddress, tokenAddress: pair.baseToken.address, symbol: pair.baseToken.symbol });
      openDetailDrawer(pair);
      renderActiveGrid();
    };

    document.getElementById('drawer-entry-price').value = pair.priceUsd ?? '';
    wireSimulator(pair, chainKey);
    wireRiskCalculator(pair);
  }

  function wireSimulator(pair, chainKey) {
    const btn = document.getElementById('simulate-btn');
    const out = document.getElementById('simulate-output');
    btn.onclick = async () => {
      const amount = Number(document.getElementById('simulate-amount').value);
      if (!(amount > 0)) { out.textContent = 'Masukkan nominal simulasi yang valid.'; return; }
      out.textContent = 'Menyimulasikan…';
      try {
        if (chainKey === 'solana') {
          const result = await ExecutionSimulator.simulateSolanaRoundTrip(pair.baseToken.address, amount, Store.get().settings);
          out.innerHTML = '';
          out.appendChild(UI.el('div', { class: result.honeypotSuspect ? 'sim-danger' : 'sim-ok' },
            result.reason || `Price impact beli ${result.buyPriceImpactPct?.toFixed(2)}% • jual ${result.sellPriceImpactPct?.toFixed(2)}% • round-trip loss ${result.roundTripLossPct?.toFixed(2)}%`));
        } else {
          const result = ExecutionSimulator.simulateEvmAmmImpact(pair, amount);
          out.innerHTML = '';
          if (!result.estimable) out.appendChild(UI.el('div', { class: 'sim-danger' }, result.reason));
          else out.appendChild(UI.el('div', { class: 'sim-ok' },
            `Estimasi price impact: ${result.priceImpactPct.toFixed(2)}% (constant-product approx)` +
            (result.concentratedLiquidityWarning ? ' — pool v3/v4 terdeteksi, ini estimasi KASAR.' : '')));
        }
      } catch (e) {
        out.textContent = `Simulasi gagal: ${e.message}`;
      }
    };
  }

  function wireRiskCalculator(pair) {
    const btn = document.getElementById('calc-btn');
    const out = document.getElementById('calc-output');
    btn.onclick = () => {
      const capital = Number(document.getElementById('calc-capital').value);
      const riskPct = Number(document.getElementById('calc-risk').value);
      const stopLossPct = Number(document.getElementById('calc-sl').value);
      const entryPrice = Number(document.getElementById('drawer-entry-price').value) || pair.priceUsd;
      const plan = RiskCalculator.computePlan({ capital, riskPct, entryPrice, stopLossPct });
      out.innerHTML = '';
      if (!plan.valid) { out.appendChild(UI.el('div', { class: 'sim-danger' }, plan.reason)); return; }
      out.appendChild(UI.el('div', { class: 'calc-summary' }, [
        UI.el('div', {}, `Ukuran posisi: $${Util.fmtUsd(plan.positionSizeUsd)} (${plan.tokenQty.toFixed(4)} token)${plan.positionCappedByCapital ? ' — dibatasi oleh modal' : ''}`),
        UI.el('div', {}, `Stop-Loss @ $${Util.fmtUsd(plan.stopLossPrice, { decimals: 6 })} (rugi maksimum $${Util.fmtUsd(plan.riskAmountUsd)})`),
      ]));
      plan.tpTiers.forEach((t) => out.appendChild(UI.el('div', { class: 'tp-tier' }, `${t.multiple}x ($${Util.fmtUsd(t.priceTarget, { decimals: 6 })}) — ${t.label}`)));
    };
  }

  function wireChainSwitcher() {
    document.querySelectorAll('[data-chain-switch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chainKey = btn.getAttribute('data-chain-switch');
        if (Store.get().activeChain === chainKey) return;
        Store.set({ activeChain: chainKey });
        document.querySelectorAll('[data-chain-switch]').forEach((b) => b.classList.toggle('active', b === btn));
        document.body.setAttribute('data-active-chain', chainKey);
        disconnectAllLiveFeeds();
        connectLiveFeedForChain(chainKey);
        renderActiveGrid();
        if (!rowsCache[chainKey].length) refreshActiveChain(); else updateNetworkStatus(chainKey);
      });
    });
  }

  function wireViewToggle() {
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        Store.set({ viewMode: btn.getAttribute('data-view') });
        document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b === btn));
        renderActiveGrid();
      });
    });
  }

  function wirePresetBar() {
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        Store.set({ activePreset: btn.getAttribute('data-preset') });
        document.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('active', b === btn));
        renderActiveGrid();
      });
    });
  }

  function wireSearch() {
    const input = document.getElementById('search-input');
    const run = Util.debounce(async () => {
      const q = input.value.trim();
      const chainKey = Store.get().activeChain;
      if (!q) { renderActiveGrid(); return; }
      const gridEl = document.getElementById('token-grid');
      UI.renderLoading(gridEl, `Mencari "${q}"…`);
      try {
        const pairs = await DexScreenerAdapter.search(q, CHAINS[chainKey].dexscreenerId);
        const rows = pairs.slice(0, 20).map((pair) => ({ pair, security: null, score: ScoringEngine.computeScore(pair, null) }));
        const enriched = await enrichSecurityForVisible(rows, chainKey);
        UI.renderGrid(gridEl, enriched, chainKey, { onOpenDetail: openDetailDrawer });
      } catch (e) {
        UI.renderEmpty(gridEl, `Pencarian gagal: ${e.message}`);
      }
    }, 450);
    input.addEventListener('input', run);
  }

  function readSettingField(field) {
    if (field.type === 'checkbox') return field.checked;
    if (field.type === 'number') return Number(field.value);
    return field.value;
  }
  function writeSettingField(field, value) {
    if (field.type === 'checkbox') field.checked = !!value;
    else field.value = value;
  }

  function wireSettingsModal() {
    const openBtn = document.getElementById('open-settings-btn');
    const modal = document.getElementById('settings-modal');
    const closeBtn = document.getElementById('settings-close-btn');
    const saveBtn = document.getElementById('settings-save-btn');
    const notifyPermBtn = document.getElementById('request-notify-permission-btn');
    openBtn.addEventListener('click', () => {
      const s = Store.get().settings;
      Object.keys(DEFAULT_SETTINGS).forEach((key) => {
        const field = document.getElementById(`setting-${key}`);
        if (field) writeSettingField(field, s[key]);
      });
      if (notifyPermBtn) {
        const perm = DesktopNotify.permission();
        notifyPermBtn.textContent = perm === 'granted' ? '✓ Izin notifikasi aktif' : 'Minta Izin Notifikasi Desktop';
        notifyPermBtn.disabled = perm === 'granted' || !DesktopNotify.isSupported();
      }
      modal.hidden = false;
    });
    closeBtn.addEventListener('click', () => { modal.hidden = true; });
    if (notifyPermBtn) {
      notifyPermBtn.addEventListener('click', async () => {
        const result = await DesktopNotify.requestPermission();
        UI.toast(result === 'granted' ? 'Izin notifikasi diberikan.' : 'Izin notifikasi ditolak/tidak didukung browser ini.', result === 'granted' ? 'info' : 'alert');
        notifyPermBtn.textContent = result === 'granted' ? '✓ Izin notifikasi aktif' : 'Minta Izin Notifikasi Desktop';
        notifyPermBtn.disabled = result === 'granted';
      });
    }
    saveBtn.addEventListener('click', () => {
      Object.keys(DEFAULT_SETTINGS).forEach((key) => {
        const field = document.getElementById(`setting-${key}`);
        if (field) Store.setSetting(key, readSettingField(field));
      });
      modal.hidden = true;
      UI.toast('Pengaturan tersimpan.', 'info');
      rowsCache = { solana: [], robinhood: [] };
      disconnectAllLiveFeeds();
      connectLiveFeedForChain(Store.get().activeChain);
      refreshActiveChain();
    });
  }

  function wireDrawerClose() {
    document.getElementById('drawer-close-btn').addEventListener('click', () => { document.getElementById('detail-drawer').hidden = true; });
  }

  function wireLiveStatusRetry() {
    const el = document.getElementById('live-status');
    if (el) el.addEventListener('click', () => reconnectLiveFeed(Store.get().activeChain));
    const netEl = document.getElementById('network-status');
    if (netEl) netEl.addEventListener('click', () => refreshActiveChain());
  }

  function wireWatchlistToggle() {
    const btn = document.getElementById('watchlist-toggle-btn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const next = !Store.get().watchlistOnly;
      Store.set({ watchlistOnly: next });
      btn.classList.toggle('active', next);
      btn.textContent = next ? '★ Watchlist Saja' : '☆ Semua Token';
      renderActiveGrid();
    });
  }

  function init() {
    Store.load();
    const initialChain = Store.get().activeChain;
    document.body.setAttribute('data-active-chain', initialChain);
    wireChainSwitcher();
    wireViewToggle();
    wirePresetBar();
    wireSearch();
    wireSettingsModal();
    wireDrawerClose();
    wireWatchlistToggle();
    wireLiveStatusRetry();
    connectLiveFeedForChain(initialChain);
    refreshActiveChain();
    refreshTimer = setInterval(refreshActiveChain, (Store.get().settings.refreshIntervalSec || 25) * 1000);
  }

  function stop() { if (refreshTimer) clearInterval(refreshTimer); disconnectAllLiveFeeds(); }

  return { init, stop, refreshActiveChain, buildRowsForChain, enrichSecurityForVisible, checkAlerts };
})();

// ============================================================================
// BOOTSTRAP — hanya jalan di browser (DOM tersedia). Aman di-require di Node:
// `document` tidak ada di Node sehingga blok ini otomatis dilewati.
// ============================================================================
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', App.init);
}

// ============================================================================
// EXPORT GUARD — HANYA aktif di Node (CommonJS). Di browser, `module` tidak ada
// sebagai global sehingga blok ini tidak pernah dieksekusi — nol dampak ke
// aplikasi yang dikirim ke user. Tujuannya semata agar app.test.js bisa menguji
// PERSIS kode yang sama dengan yang di-ship, bukan salinan terpisah.
// ============================================================================
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    Util, Store, DexScreenerAdapter, BirdeyeAdapter, SolanaSecurity, EvmSecurity,
    ExecutionSimulator, ScoringEngine, RiskCalculator, PresetFilters, NetworkStatus,
    PumpPortalFeed, BitqueryFeed, PriceHistory, DesktopNotify, ContentModeration, UI,
    CHAINS, DEFAULT_SETTINGS, ROBINHOOD_CHAIN_ID, SOL_MINT, BITQUERY_DEFAULT_QUERY,
  };
}
