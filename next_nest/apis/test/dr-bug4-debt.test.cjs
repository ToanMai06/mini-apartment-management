// Node 24, from apis: node -r ts-node/register/transpile-only -r tsconfig-paths/register test/dr-bug4-debt.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { ReportsService } = require('src/reports/reports.service');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('translate', (text, from, to) => Array.from(text, c => to[from.indexOf(c)] ?? c).join(''));
  db.exec(`
    create table invoices(contract_id, balance, due_date);
    create table contracts(id primary key, room_id, primary_occupant_id, start_date, ended_on);
    create table rooms(id, code);
    create table occupants(id, full_name);
    insert into occupants values (1,'Hà');
  `);
  for (let i = 1; i <= 11; i++) {
    db.prepare("insert into invoices values (?, ?, '2000-01-01')").run(i, i * 20000);
    db.prepare("insert into contracts values (?, ?, 1, '1999-01-01', null)").run(i, i);
    db.prepare('insert into rooms values (?, ?)').run(i, 'P' + (100 + i));
  }
  const service = new ReportsService({ manager: { async query(sql, params) {
    // Preserve the service query (including filters, aggregation, ordering and pagination).
    const statement = sql.replaceAll('public.', '').replaceAll('::date', '');
    return db.prepare(statement).all(Object.fromEntries(params.map((v, i) => ['$' + (i + 1), v])));
  }}});
  const report = (page, filters = {}, paginate = true) => service.debts({ page, pageSize: 10, ...filters }, paginate);
  return { report, db };
}

test('PG-5: settle last debt on page 2, refresh, then read page 1', async t => {
  const { report, db } = fixture(t);
  const before = await report(2);
  assert.deepEqual(before.data.map(r => r.totalBalance), [20000]);
  assert.equal(before.meta.totals.totalBalance, 1320000);
  db.exec('update invoices set balance=0 where contract_id=1');
  const { data, meta } = await report(2);
  t.diagnostic(JSON.stringify(meta));
  assert.deepEqual(data, []);
  assert.deepEqual(meta.totals, { rowCount: 10, totalBalance: 1300000, overdueBalance: 1300000 });
  assert.equal(meta.totalItems, 10);
  assert.equal(meta.totalPages, 1);
  const valid = await report(meta.totalPages);
  assert.equal(valid.data.length, 10);
  assert.deepEqual(valid.meta.totals, meta.totals);
});

test('filter by room and overdue, out of range, compare export input', async t => {
  const { report, db } = fixture(t);
  db.exec("update invoices set due_date='2999-01-01' where contract_id=10");
  const filters = { q: 'P11', overdueOnly: true };
  const page = await report(4, filters);
  assert.deepEqual(page.data, []);
  assert.deepEqual(page.meta.totals, { rowCount: 1, totalBalance: 220000, overdueBalance: 220000 });
  const full = await report(1, filters, false);
  assert.deepEqual(full.meta.totals, page.meta.totals);
  assert.deepEqual(full.data.map(r => r.roomCode), ['P111']);
});

test('no matching debt: no synthetic row, all zeros', async t => {
  const { report } = fixture(t);
  const page = await report(1, { q: 'unknown' });
  assert.deepEqual(page.data, []);
  assert.equal(page.meta.totalPages, 0);
  assert.deepEqual(page.meta.totals, { rowCount: 0, totalBalance: 0, overdueBalance: 0 });
});

test('partial payment keeps second page, full export preserves sort and totals', async t => {
  const { report, db } = fixture(t);
  db.exec('update invoices set balance=5000 where contract_id=1');
  const page = await report(2);
  assert.equal(page.meta.totalPages, 2);
  assert.equal(page.data[0].totalBalance, 5000);
  const full = await report(1, { q: 'ha', sort: 'totalBalance' }, false);
  assert.equal(full.data.length, 11);
  assert.equal(full.data[0].totalBalance, 5000);
  assert.equal(full.meta.totals.totalBalance, 1305000);
});
