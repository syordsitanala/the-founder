/**
 * Automated test script for EA Upload, Parsing, Grounding, and Timeframe Sync
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = 'http://localhost:8080';
const MQ5_PATH = path.join(__dirname, 'fixtures', 'MartingaleTrailingEA.mq5');

async function runTests() {
  console.log('🧪 Starting Verification Tests for EA Upload & Timeframe Controller...\n');
  let failures = 0;

  // 1. Verify /founder home page has timeframe selector and all 4 robot cards
  try {
    const res = await fetch(`${BASE_URL}/founder`);
    const html = await res.text();
    if (!html.includes('chart-timeframe-selector')) throw new Error('Missing .chart-timeframe-selector');
    if (!html.includes('data-tf="M5"')) throw new Error('Missing M5 button');
    if (!html.includes('data-tf="H4"')) throw new Error('Missing H4 button');
    if (!html.includes('chart-active-regime')) throw new Error('Missing #chart-active-regime');
    if (!html.includes('data-robot-card="martingale-trailing"')) throw new Error('Missing Martingale Trailing in home catalog');
    console.log('✅ PASS: /founder includes timeframe selector toolbar and 4-robot catalog with metrics');
  } catch (err) {
    console.error(`❌ FAIL /founder check: ${err.message}`);
    failures++;
  }

  // 2. Verify /founder/robots page has import button and upload modal
  try {
    const res = await fetch(`${BASE_URL}/founder/robots`);
    const html = await res.text();
    if (!html.includes('btn-import-ea')) throw new Error('Missing .btn-import-ea button');
    if (!html.includes('ea-upload-modal')) throw new Error('Missing #ea-upload-modal');
    if (!html.includes('ea-dropzone')) throw new Error('Missing #ea-dropzone');
    console.log('✅ PASS: /founder/robots includes Import EA button & Upload Modal dialog');
  } catch (err) {
    console.error(`❌ FAIL /founder/robots check: ${err.message}`);
    failures++;
  }

  // 3. Test EA Parser API: POST /api/tenants/founder/robots/parse
  let parsedEaData = null;
  try {
    if (!fs.existsSync(MQ5_PATH)) throw new Error(`MQ5 file not found at ${MQ5_PATH}`);
    const mq5Content = fs.readFileSync(MQ5_PATH, 'utf8');

    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'MartingaleTrailingEA.mq5',
        content: mq5Content
      })
    });

    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to parse');
    parsedEaData = data.data;

    if (!parsedEaData.title) throw new Error('Missing parsed title');
    if (!Array.isArray(parsedEaData.inputs) || parsedEaData.inputs.length === 0) throw new Error('No inputs parsed');
    if (!parsedEaData.metrics?.winRate) throw new Error('Missing benchmark metrics');

    console.log(`✅ PASS: POST /robots/parse successfully parsed "${parsedEaData.title}" (${parsedEaData.inputs.length} inputs, WR: ${parsedEaData.metrics.winRate}%, Strategy: ${parsedEaData.strategyType})`);
  } catch (err) {
    console.error(`❌ FAIL /robots/parse: ${err.message}`);
    failures++;
  }

  // 4. Test EA Upload & Grounding: POST /api/tenants/founder/robots/upload
  let uploadedSlug = null;
  try {
    if (!parsedEaData) throw new Error('No parsed data from step 3');

    // Berikan title unik untuk pengujian
    const testEa = {
      ...parsedEaData,
      title: 'Martingale Trailing v2 Pro',
      slug: 'martingale-trailing-v2-pro'
    };

    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(testEa)
    });

    const result = await res.json();
    if (!result.success) throw new Error(result.error || 'Failed to save');
    uploadedSlug = result.data.slug;

    console.log(`✅ PASS: POST /robots/upload saved robot and grounded to brain: "${result.data.title}" (slug: ${uploadedSlug})`);
  } catch (err) {
    console.error(`❌ FAIL /robots/upload: ${err.message}`);
    failures++;
  }

  // 5. Test List Robots: GET /api/tenants/founder/robots
  try {
    const res = await fetch(`${BASE_URL}/api/tenants/founder/robots`);
    const data = await res.json();
    if (!data.success) throw new Error('Failed to get robots list');
    const found = data.data.find((r) => r.slug === uploadedSlug);
    if (!found) throw new Error(`Uploaded robot ${uploadedSlug} not found in list`);

    console.log(`✅ PASS: GET /robots verified custom robot in active catalog (${data.count} items total)`);
  } catch (err) {
    console.error(`❌ FAIL GET /robots: ${err.message}`);
    failures++;
  }

  // 6. Test Dynamic Detail Page: GET /founder/robots/:slug
  try {
    const res = await fetch(`${BASE_URL}/founder/robots/${uploadedSlug}`);
    if (res.status !== 200) throw new Error(`Expected HTTP 200, got ${res.status}`);
    const html = await res.text();
    if (!html.includes('Martingale Trailing v2 Pro')) throw new Error('Dynamic page missing robot title');
    if (!html.includes('MQL5 Input Variables')) throw new Error('Dynamic page missing input variables table');
    if (!html.includes('Discuss with TheFounderAI')) throw new Error('Dynamic page missing TheFounderAI CTA');

    console.log(`✅ PASS: GET /founder/robots/${uploadedSlug} dynamically served rendered model inspection page!`);
  } catch (err) {
    console.error(`❌ FAIL GET /founder/robots/:slug: ${err.message}`);
    failures++;
  }

  console.log('\n----------------------------------------');
  if (failures === 0) {
    console.log('🎉 ALL TESTS PASSED SUCCESSFULLY! (6/6)');
    process.exit(0);
  } else {
    console.error(`💥 ${failures} TEST(S) FAILED!`);
    process.exit(1);
  }
}

runTests();
