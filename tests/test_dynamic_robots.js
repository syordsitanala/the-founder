/**
 * Automated test script for Dynamic Firestore Robots & CRUD Operations
 */
const BASE_URL = 'http://localhost:8080';

async function runTest() {
  console.log('🧪 Starting Dynamic Firestore Robots Verification...\n');
  let failures = 0;

  // 1. GET /api/tenants/founder/robots - verify all seeded core robots exist
  let coreRobotsFound = 0;
  try {
    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots`);
    const json = await res.json();
    if (!json.success || !Array.isArray(json.data)) throw new Error('Invalid robots response');
    
    console.log(`📊 Total robots in Firestore/Local: ${json.data.length}`);
    const slugs = json.data.map(r => r.slug);
    console.log('   Registered slugs:', slugs.join(', '));

    const expectedCore = ['gold-momentum', 'trend-matrix', 'breakout-engine', 'martingale-trailing'];
    for (const slug of expectedCore) {
      if (slugs.includes(slug)) {
        coreRobotsFound++;
      } else {
        throw new Error(`Missing expected core robot: ${slug}`);
      }
    }
    console.log(`✅ PASS: All 4 default core robots seeded and loaded from Firestore (${coreRobotsFound}/4)`);
  } catch (err) {
    console.error(`❌ FAIL Core Robots Check: ${err.message}`);
    failures++;
  }

  // 2. POST /api/tenants/founder/robots/upload - Add manual robot
  const testSlug = 'test-quant-scalper-pro';
  try {
    const newRobot = {
      title: 'Test Quant Scalper Pro',
      slug: testSlug,
      author: 'The Founder Test',
      symbol: 'XAUUSD',
      timeframe: 'M5',
      strategyType: 'HIGH-FREQUENCY MOMENTUM SCALP',
      category: 'CUSTOM / EA',
      description: 'Automated test quantitative scalper model with bar-open trailing stop.',
      metrics: {
        winRate: 77.4,
        profitFactor: 2.45,
        maxDrawdown: 4.8,
        totalTrades: 350,
        recoveryFactor: 4.1
      }
    };

    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newRobot)
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to create robot');
    if (json.data.slug !== testSlug) throw new Error(`Unexpected slug: ${json.data.slug}`);
    console.log(`✅ PASS: Successfully added new robot "${json.data.title}" (slug: ${testSlug})`);
  } catch (err) {
    console.error(`❌ FAIL Add Robot: ${err.message}`);
    failures++;
  }

  // 3. GET /api/tenants/founder/robots/:slug - Verify detail endpoint
  try {
    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots/${testSlug}`);
    const json = await res.json();
    if (!json.success || !json.data) throw new Error('Robot not found via GET');
    if (json.data.title !== 'Test Quant Scalper Pro') throw new Error('Title mismatch');
    if (parseFloat(json.data.metrics?.winRate) !== 77.4) throw new Error('WinRate mismatch');
    console.log(`✅ PASS: Verified robot detail for "${testSlug}" with correct metrics`);
  } catch (err) {
    console.error(`❌ FAIL Verify Detail: ${err.message}`);
    failures++;
  }

  // 4. DELETE /api/tenants/founder/robots/:slug - Delete the test robot
  try {
    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots/${testSlug}`, {
      method: 'DELETE'
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Delete failed');
    console.log(`✅ PASS: DELETE /robots/${testSlug} returned success`);
  } catch (err) {
    console.error(`❌ FAIL Delete Robot: ${err.message}`);
    failures++;
  }

  // 5. Verify it is no longer in the list
  try {
    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots`);
    const json = await res.json();
    const slugs = json.data.map(r => r.slug);
    if (slugs.includes(testSlug)) throw new Error(`Robot ${testSlug} still present after deletion`);
    console.log(`✅ PASS: Confirmed "${testSlug}" successfully removed from Firestore & catalog`);
  } catch (err) {
    console.error(`❌ FAIL Deletion Verification: ${err.message}`);
    failures++;
  }

  // 6. Verify HTML pages contain required DOM elements
  try {
    const resHome = await fetch(`${BASE_URL}/founder`);
    const htmlHome = await resHome.text();
    if (!htmlHome.includes('id="arsenal-cards-grid"')) throw new Error('Missing #arsenal-cards-grid on /founder');

    const resRobots = await fetch(`${BASE_URL}/founder/robots`);
    const htmlRobots = await resRobots.text();
    if (!htmlRobots.includes('id="arsenal-cards-grid"')) throw new Error('Missing #arsenal-cards-grid on /founder/robots');
    if (!htmlRobots.includes('data-action="open-add-robot"')) throw new Error('Missing open-add-robot button on /founder/robots');
    if (!htmlRobots.includes('id="delete-confirm-modal"')) throw new Error('Missing #delete-confirm-modal on /founder/robots');
    console.log('✅ PASS: HTML pages include dynamic grid containers and CRUD controls');
  } catch (err) {
    console.error(`❌ FAIL HTML Verification: ${err.message}`);
    failures++;
  }

  console.log(`\n🏁 Tests finished with ${failures} failure(s).`);
  process.exit(failures > 0 ? 1 : 0);
}

runTest();
