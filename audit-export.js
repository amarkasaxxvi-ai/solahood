'use strict';
// Audit statis: setiap "NamaModul.fungsi(" yang dipanggil di app.js harus benar-benar
// ada di objek yang di-return modul itu. Ini menangkap kelas bug "fungsi didefinisikan
// tapi lupa di-export dari IIFE" — persis bug UI.renderLiveStatus/UI.renderLiveFeed
// yang sempat lolos ke build sebelumnya dan menyebabkan live feed diam kosong.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const MODULE_NAMES = [
  'Util', 'Store', 'DexScreenerAdapter', 'BirdeyeAdapter', 'PumpPortalFeed', 'BitqueryFeed',
  'SolanaSecurity', 'EvmSecurity', 'ExecutionSimulator', 'ScoringEngine', 'RiskCalculator',
  'PresetFilters', 'PriceHistory', 'DesktopNotify', 'NetworkStatus', 'UI',
];

let anyMissing = false;
for (const name of MODULE_NAMES) {
  const blockRe = new RegExp(`const ${name} = \\(\\(\\) => \\{([\\s\\S]*?)\\n\\}\\)\\(\\);`);
  const blockMatch = src.match(blockRe);
  if (!blockMatch) { console.log(`${name}: BLOK MODUL TIDAK DITEMUKAN (cek manual)`); anyMissing = true; continue; }
  const block = blockMatch[1];
  const returnMatch = block.match(/return \{([^}]*)\};\s*$/);
  if (!returnMatch) { console.log(`${name}: tidak ada "return { ... }" di akhir blok`); anyMissing = true; continue; }
  const exported = returnMatch[1].split(',').map((s) => s.trim().split(':')[0].trim()).filter(Boolean);

  const callRe = new RegExp(`\\b${name}\\.([a-zA-Z_][a-zA-Z0-9_]*)\\s*\\(`, 'g');
  const calls = new Set();
  let m;
  while ((m = callRe.exec(src))) calls.add(m[1]);

  const missing = [...calls].filter((c) => !exported.includes(c));
  if (missing.length) { console.log(`${name}: HILANG DARI EXPORT -> ${missing.join(', ')}`); anyMissing = true; }
  else console.log(`${name}: OK (${exported.length} diekspor, ${calls.size} dipanggil)`);
}

if (anyMissing) { console.log('\nAUDIT GAGAL — ada fungsi dipanggil tapi tidak diekspor modulnya.'); process.exit(1); }
console.log('\nAUDIT LULUS — semua pemanggilan Module.method() punya export yang cocok.');
