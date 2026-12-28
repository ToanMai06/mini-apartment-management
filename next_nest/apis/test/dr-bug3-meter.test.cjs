// Node 24, from apis: node -r ts-node/register/transpile-only -r tsconfig-paths/register test/dr-bug3-meter.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { MeterReadingsService } = require('src/meter-readings/meter-readings.service');
const { BillingCalculatorService } = require('src/billing/billing-calculator.service');

const nov = '2026-11', dec = '2026-12';
async function fixture(t, newTenant = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('now', () => '2026-12-27');
  db.exec(`
    create table meter_readings(room_id, meter_type, period, previous_reading, current_reading,
      recorded_by, replacement_id, replaced_old_final, replaced_new_start, recorded_at,
      is_locked default 0, primary key(room_id, meter_type, period));
    create table users(id, full_name);
    insert into users values ('manager','Manager');
    create table meter_replacements(id, replaced_on);
  `);
  const contract = { id: 'A', room_id: '110', room_code: 'P110', start_date: '2026-11-01',
    initial_electricity_reading: 0, initial_water_reading: 0 };
  const calculator = new BillingCalculatorService({ segments: async () => [] });
  calculator.billableContracts = async (_, period) => [newTenant && period === dec
    ? { ...contract, id: 'B', start_date: '2026-12-01', initial_electricity_reading: 80 } : contract];
  calculator.fixedLines = async () => [];
  calculator.applicableCharges = async () => [{ id: 'e', name: 'Điện', unit: 'kWh',
    calculation_method: 'METER', meter_type: 'ELECTRICITY', unit_price: 3456, price_id: 'price' }];
  // Only meter storage is exercised. Simulate unrelated catalogue and period queries.
  const manager = { async query(sql, params = []) {
    if (sql.includes('from public.billing_periods')) return [{ id: 'period' }];
    if (sql.includes('from public.charge_types')) return [{ meter_type: 'ELECTRICITY' }, { meter_type: 'WATER' }];
    if (/from public\.(rooms|invoices|meter_replacements|extra_charges)\b/.test(sql)) return [];
    const statement = sql.replaceAll('public.', '').replace(/ for update/gi, '')
      .replace(/= any\(\$(\d+)::uuid\[\]\)/gi, '= $$$1');
    const args = Object.fromEntries(params.map((v, i) => ['$' + (i + 1), Array.isArray(v) ? v[0] : v]));
    return db.prepare(statement).all(args);
  }};
  const service = new MeterReadingsService({ manager, async transaction(fn) {
    db.exec('begin');
    try { const result = await fn(manager); db.exec('commit'); return result; }
    catch (e) { db.exec('rollback'); throw e; }
  }}, calculator);
  const save = (period, currentReading, meterType = 'ELECTRICITY') =>
    service.save({ period, items: [{ roomId: '110', meterType, currentReading }] }, 'manager');
  const bill = async period => (await calculator.monthlyLines(manager, contract, period)).lines;
  await save(nov, 100);
  await save(nov, 2, 'WATER');
  await save(dec, 200);
  await save(dec, 4, 'WATER');
  return { db, save, bill, service };
}

test('15-M: correct November without re-saving December', async t => {
  const { save, bill, service, db } = await fixture(t);
  await save(nov, 150);
  const [meter] = await service.findAll({ period: dec, meterType: 'ELECTRICITY' });
  const [first] = await bill(nov), [second] = await bill(dec);
  const actual = [meter.consumption, second.quantity, second.amount, first.amount + second.amount];
  t.diagnostic('meter kWh / billed kWh / Dec VND / both VND = ' + actual.join(' / '));
  assert.deepEqual(actual, [50, 50, 172800, 691200]);
  assert.equal(db.prepare("select previous_reading from meter_readings where period=? and meter_type='WATER'").get(dec).previous_reading, 2);
});

test('reject negative consumption and roll back November', async t => {
  const { save, bill } = await fixture(t);
  await assert.rejects(save(nov, 201), { code: 'VALIDATION_ERROR' });
  assert.equal((await bill(nov))[0].quantity, 100);
});
test('protect an issued December', async t => {
  const { save, db } = await fixture(t);
  db.exec("update meter_readings set is_locked=1 where period='2026-12'");
  await assert.rejects(save(nov, 150), { code: 'METER_READING_LOCKED' });
});
test('new tenant keeps handover reading', async t => {
  const { save, bill } = await fixture(t, true);
  await save(nov, 150);
  assert.equal((await bill(dec))[0].quantity, 120);
});
test('replacement uses final reading on old meter, not current on new one', async t => {
  const { save, db, bill } = await fixture(t);
  db.exec(`insert into meter_replacements values ('x','2026-12-10');
    update meter_readings set replacement_id='x', replaced_old_final=170, replaced_new_start=0,
      current_reading=10 where period='2026-12' and meter_type='ELECTRICITY'`);
  await save(nov, 150);
  assert.deepEqual((await bill(dec)).map(line => line.quantity), [20, 10]);
  await assert.rejects(save(nov, 171), { code: 'VALIDATION_ERROR' });
});
test('equal readings omit zero charge', async t => {
  const { save, bill } = await fixture(t);
  await save(nov, 200);
  assert.deepEqual(await bill(dec), []);
});
