import assert from 'node:assert/strict';
import { isSetupResolved, decideRelease } from '../src/services/goldSignalService.js';
import { auditAccountRisk } from '../src/services/riskSentinelService.js';
import { getDefaultMt5Login, isPrimaryAccount } from '../src/config/mt5Account.js';

let passed = 0;
function ok(msg) {
  passed++;
  console.log(`  ✅ ${msg}`);
}

console.log('🧪 Regression Suite: XAUUSD Progressive Setup Resolution & Non-Primary HWM Guard');

const bar = (time, high, low) => ({ timeUtcIso: time, time, high, low });

// ----------------------------------------------------------------------------
// 1. Exact Nov 27 Production XAUUSD BUY Bug: TP1 Hit -> Breakeven Pullback
// ----------------------------------------------------------------------------
{
  const nov27Xau = {
    symbol: 'XAUUSD',
    direction: 'BUY',
    entry: 3621.72,
    stopLoss: 3557.67,
    takeProfits: [
      { level: 'TP1', price: 3672.96, rMultiple: 0.8 },
      { level: 'TP2', price: 3737.01, rMultiple: 1.8 },
      { level: 'TP3', price: 3813.87, rMultiple: 3.0 }
    ],
    releasedAt: '2026-11-27T03:00:08.711Z'
  };

  // Bar 1 hits TP1 (3672.96); Bar 2 stays above entry; Bar 3 retraces to BE (<= 3621.72)
  // without ever touching raw SL (3557.67) or TP3 (3813.87)
  const bars = [
    bar('2026-11-27T04:00:00.000Z', 3678.50, 3630.00), // hits TP1 -> SL moves to BE 3621.72
    bar('2026-11-27T10:00:00.000Z', 3660.00, 3635.00), // still running above BE
    bar('2026-11-27T15:45:00.000Z', 3640.00, 3618.10), // hits BE (3621.72) -> CLOSED!
    bar('2026-12-02T03:15:00.000Z', 3600.00, 3570.65)  // hovers between raw SL and TP3
  ];

  // Before Bar 3, setup is STILL RUNNING
  const mid = isSetupResolved(nov27Xau, bars.slice(0, 2));
  assert.strictEqual(mid.resolved, false, 'setup should still be running after TP1 while price stays above BE');
  assert.strictEqual(mid.reason, 'MASIH_BERJALAN');

  // Including Bar 3, setup MUST resolve as BREAKEVEN_TERSENTUH
  const res = isSetupResolved(nov27Xau, bars);
  assert.strictEqual(res.resolved, true, 'setup must resolve once price returns to entry after TP1');
  assert.strictEqual(res.reason, 'BREAKEVEN_TERSENTUH');
  assert.strictEqual(res.at, '2026-11-27T15:45:00.000Z');

  const dec = decideRelease({ aligned: true, direction: 'BUY', detail: 'M15 +6' }, nov27Xau, bars);
  assert.strictEqual(dec.release, true);
  assert.strictEqual(dec.reason, 'SETUP_SEBELUMNYA_SELESAI');
  assert.ok(dec.detail.includes('BREAKEVEN_TERSENTUH'));
}
ok('XAUUSD BUY hitting TP1 then pulling back to Entry resolves as BREAKEVEN_TERSENTUH');

// ----------------------------------------------------------------------------
// 2. Progressive Ratchet Lock: TP2 Hit -> Pullback to TP1 (BUY & SELL)
// ----------------------------------------------------------------------------
{
  const buySig = {
    symbol: 'XAUUSD',
    direction: 'BUY',
    entry: 3600,
    stopLoss: 3560,
    takeProfits: [{ price: 3632 }, { price: 3672 }, { price: 3720 }],
    releasedAt: '2026-12-01T01:00:00.000Z'
  };
  const buyBars = [
    bar('2026-12-01T02:00:00.000Z', 3675, 3610), // hits TP2 -> SL ratcheted to TP1 (3632)
    bar('2026-12-01T03:00:00.000Z', 3660, 3631)  // pulls back to TP1 (3632) -> TP2_LOCK!
  ];
  const rBuy = isSetupResolved(buySig, buyBars);
  assert.strictEqual(rBuy.resolved, true);
  assert.strictEqual(rBuy.reason, 'TP2_LOCK_TERSENTUH');

  const sellSig = {
    symbol: 'EURJPY',
    direction: 'SELL',
    entry: 175.00,
    stopLoss: 175.50,
    takeProfits: [{ price: 174.55 }, { price: 173.95 }, { price: 173.40 }],
    releasedAt: '2026-12-01T01:00:00.000Z'
  };
  const sellBarsTp1Be = [
    bar('2026-12-01T02:00:00.000Z', 174.95, 174.50), // hits TP1 -> BE at 175.00
    bar('2026-12-01T03:00:00.000Z', 175.02, 174.70)  // bounces to entry 175.00 -> BREAKEVEN
  ];
  const rSellBe = isSetupResolved(sellSig, sellBarsTp1Be);
  assert.strictEqual(rSellBe.resolved, true);
  assert.strictEqual(rSellBe.reason, 'BREAKEVEN_TERSENTUH');

  const sellBarsTp2Lock = [
    bar('2026-12-01T02:00:00.000Z', 174.90, 173.90), // hits TP2 -> SL ratcheted to TP1 (174.55)
    bar('2026-12-01T03:00:00.000Z', 174.60, 174.10)  // bounces to TP1 -> TP2_LOCK
  ];
  const rSellLock = isSetupResolved(sellSig, sellBarsTp2Lock);
  assert.strictEqual(rSellLock.resolved, true);
  assert.strictEqual(rSellLock.reason, 'TP2_LOCK_TERSENTUH');
}
ok('TP2->TP1 ratchet lock & SELL TP1->BE resolutions work accurately');

// ----------------------------------------------------------------------------
// 3. Stale-Window Reconciliation Guard (500-bar scroll-out + closed journal)
// ----------------------------------------------------------------------------
{
  const ancientSig = {
    symbol: 'XAUUSD',
    direction: 'BUY',
    entry: 3600,
    stopLoss: 3500,
    takeProfits: [{ price: 3680 }, { price: 3780 }, { price: 3900 }],
    releasedAt: '2026-11-10T01:00:00.000Z'
  };
  // 120 bars starting 5 days AFTER releasedAt, hovering quietly between SL and TP1
  const startMs = Date.parse('2026-11-15T00:00:00.000Z');
  const rolledBars = Array.from({ length: 120 }, (_, i) => {
    const ts = new Date(startMs + i * 15 * 60 * 1000).toISOString();
    return bar(ts, 3620, 3580);
  });

  // If journal says NO open signal -> resolves as SETUP_KADALUARSA_WINDOW
  const staleClosed = isSetupResolved(ancientSig, rolledBars, { hasOpenJournalSignal: false });
  assert.strictEqual(staleClosed.resolved, true);
  assert.strictEqual(staleClosed.reason, 'SETUP_KADALUARSA_WINDOW');

  // If journal STILL says signal is OPEN -> MUST stay unresolved
  const staleOpen = isSetupResolved(ancientSig, rolledBars, { hasOpenJournalSignal: true });
  assert.strictEqual(staleOpen.resolved, false);
  assert.strictEqual(staleOpen.reason, 'MASIH_BERJALAN');

  // If short synthetic test (<100 bars) -> MUST NOT trigger stale-window guard
  const shortBars = rolledBars.slice(0, 5);
  const shortCheck = isSetupResolved(ancientSig, shortBars, { hasOpenJournalSignal: false });
  assert.strictEqual(shortCheck.resolved, false);
}
ok('Stale-window scroll-out reconciliation frees stuck symbols safely without breaking short fixtures');

// ----------------------------------------------------------------------------
// 4. RiskSentinel Non-Primary Account Isolation (prevents $57,298 HWM poisoning)
// ----------------------------------------------------------------------------
{
  const prevLogin = process.env.MT5_LOGIN;
  const prevRobo = process.env.IS_ROBOFOREX;
  process.env.IS_ROBOFOREX = 'false';
  process.env.MT5_LOGIN = '39353843';

  // In-memory mock Firestore to prove master kill-switch HWM is NEVER poisoned by #37371127
  const store = new Map();
  const mockDb = {
    collection: (col) => ({
      doc: (id) => ({
        get: async () => {
          const key = `${col}/${id}`;
          return { exists: store.has(key), data: () => store.get(key) };
        },
        set: async (val, opts = {}) => {
          const key = `${col}/${id}`;
          const prev = opts.merge && store.has(key) ? store.get(key) : {};
          store.set(key, { ...prev, ...val });
        }
      })
    })
  };

  try {
    assert.strictEqual(getDefaultMt5Login(), '39353843');
    assert.strictEqual(isPrimaryAccount('39353843'), true);
    assert.strictEqual(isPrimaryAccount('37371127'), false);

    // 4a. Non-primary legacy viewer account #37371127 ($57,298.03) MUST NOT touch master HWM!
    await auditAccountRisk({
      login: '37371127',
      status: 'CONNECTED',
      balance: 57287.93,
      equity: 57298.03,
      marginLevelPercent: 657841.91
    }, { dbOverride: mockDb });
    assert.strictEqual(store.has('founder_risk_killswitch/master'), false, 'Non-primary #37371127 MUST NOT write to founder_risk_killswitch/master');

    // 4b. Primary live account #39353843 reaching new peak $10,250 DOES update master HWM
    await auditAccountRisk({
      login: '39353843',
      status: 'CONNECTED',
      balance: 10250.00,
      equity: 10250.00,
      marginLevelPercent: 0
    }, { dbOverride: mockDb });
    const afterPeak = store.get('founder_risk_killswitch/master');
    assert.ok(afterPeak, 'Primary #39353843 MUST sync master HWM on new equity peak');
    assert.strictEqual(afterPeak.highWaterMarkUsd, 10250, 'Master HWM must track primary #39353843 ($10,250), NEVER $57,298.03');

    // 4c. Primary live account #39353843 at $9,938.93 (-3.03% from $10,250) MUST NOT trip kill-switch
    await auditAccountRisk({
      login: '39353843',
      status: 'CONNECTED',
      balance: 9938.93,
      equity: 9938.93,
      marginLevelPercent: 0
    }, { dbOverride: mockDb });
    const afterNormal = store.get('founder_risk_killswitch/master');
    assert.notStrictEqual(afterNormal.locked, true, 'Primary #39353843 at $9,938.93 must NOT trip kill-switch');
  } finally {
    if (prevLogin === undefined) delete process.env.MT5_LOGIN; else process.env.MT5_LOGIN = prevLogin;
    if (prevRobo === undefined) delete process.env.IS_ROBOFOREX; else process.env.IS_ROBOFOREX = prevRobo;
  }
}
ok('RiskSentinel isolates non-primary viewer #37371127 ($57,298) from primary #39353843 ($9,939) Master Kill-Switch');

console.log(`\n🎉 ALL ${passed} REGRESSION CHECKS PASSED!\n`);
