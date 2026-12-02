const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const { buildSchema, graphql } = require('graphql');

test('manifest CLI checks older receipts by ID and tests readiness across the account', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sponsor-manifest-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const csv = path.join(directory, 'upload.csv');
  const manifest = path.join(directory, 'manifest.json');
  const report = path.join(directory, 'report.csv');
  const start = '2026-11-15T12:00:00Z';
  const end = '2026-11-15T13:00:00Z';
  const upload = (amount) => fs.writeFile(csv, `Maintainer username,Sponsorship amount in USD\nexample,${amount}\n`);
  await upload('10.00');
  await fs.writeFile(
    manifest,
    JSON.stringify({
      started_at: start,
      published_at: end,
      rows: [
        {
          username: 'example',
          amount_cents: 1000,
          amount_usd: 10,
          expenses: [{ expense_id: 41, amount_cents: 1000, account: 'fund' }],
        },
      ],
    }),
  );

  const schema = buildSchema(await fs.readFile(path.join(__dirname, '../schemaV2.graphql'), 'utf8'));
  const receipt = {
    legacyId: 41,
    status: 'APPROVED',
    tags: [],
    amountV2: { valueInCents: 1000, currency: 'USD' },
    account: { __typename: 'Project', slug: 'fund', parent: { __typename: 'Collective', slug: 'ecosystem-funds' } },
    payee: { __typename: 'Vendor', name: 'Example' },
    payoutMethod: { name: 'GitHub Sponsors', data: { content: 'https://github.com/sponsors/example' } },
  };
  const windowExpenses = [];
  const ready = [receipt];
  const rootValue = {
    expenses(args) {
      assert.equal(args.account.slug, 'ecosystem-funds');
      assert.equal(args.includeChildrenExpenses, true);
      if (args.status) {
        assert.deepEqual(args.status, ['READY_TO_PAY']);
        assert.equal(args.dateFrom, undefined);
        assert.equal(args.dateTo, undefined);
        return { nodes: ready, totalCount: ready.length };
      }
      assert.equal(args.dateFrom, start);
      assert.equal(args.dateTo, end);
      return { nodes: windowExpenses, totalCount: windowExpenses.length };
    },
    expense({ expense }) {
      assert.equal(expense.legacyId, receipt.legacyId);
      return receipt;
    },
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const { query, variables } = JSON.parse(body);
    const result = await graphql({ schema, source: query, variableValues: variables, rootValue });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const run = () =>
    promisify(execFile)(
      process.execPath,
      [path.join(__dirname, 'check-ready-to-pay.js'), csv, '--manifest', manifest, '--output', report],
      {
        env: {
          ...process.env,
          API_URL: `http://127.0.0.1:${server.address().port}`,
          PERSONAL_TOKEN: '',
          API_KEY: 'test',
        },
      },
    );
  await run();
  assert.match(await fs.readFile(report, 'utf8'), /41,10,10,USD,APPROVED,approved\n/);

  ready.pop();
  windowExpenses.push({ ...receipt, legacyId: 42 });
  await assert.rejects(run, { code: 1 });
  const discrepancies = await fs.readFile(report, 'utf8');
  assert.match(discrepancies, /41,10,10,USD,APPROVED,approved_not_ready_to_pay\n/);
  assert.match(discrepancies, /42,,10,USD,APPROVED,missing_from_manifest\n/);

  windowExpenses.pop();
  receipt.status = 'PAID';
  await run();
  assert.match(await fs.readFile(report, 'utf8'), /41,10,10,USD,PAID,already_paid\n/);
  receipt.account.parent.slug = 'another-account';
  await assert.rejects(run, { code: 1 });
  assert.match(await fs.readFile(report, 'utf8'), /41,10,10,USD,PAID,outside_account\n/);

  await upload('10.004');
  await assert.rejects(run, { code: 1, stderr: /CSV line 2.*whole-dollar/ });
});
