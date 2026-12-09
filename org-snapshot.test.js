import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { InvalidJsonError, publish, readJson } from './artifact-files.js';
import { main } from './cli.js';
import { compareSnapshots, renderReport } from './compare.js';
import { normalizeConfig } from './config.js';
import { retryDelay, runGraphQueue } from './graph-batch.js';
import { collectPeople } from './graph.js';
import { validateSnapshot } from './snapshot.js';

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const manualAuth = { mode: 'accessToken' };
const setup = { snapshot: { tenantId: id(99), rootUserId: id(1) }, auth: manualAuth };
const time = (day) => `2026-01-0${day}T00:00:00.000Z`;
const user = (n, patch = {}) => ({
  id: id(n), displayName: String.fromCharCode(64 + n),
  jobTitle: 'Engineer', department: null, ...patch,
});
const person = ([n, manager, patch]) => ({ ...user(n, patch), managerId: manager === null ? null : id(manager) });
const state = (day, entries, patch = {}) => validateSnapshot({
  schemaVersion: 1, toolVersion: '0.1.0', status: 'complete', startedAt: time(day), capturedAt: time(day),
  config: normalizeConfig(setup, tmpdir()), people: [[1, null], ...entries].map(person), ...patch,
}, 'test');
const json = (data, options) => Response.json(data, options);
const fetchDisabled = () => { assert.fail('Unexpected network access'); };
const base = 'https://graph.microsoft.com/v1.0';
const asBatch = (get) => async (url, options) => {
  if (!String(url).endsWith('/$batch')) return get(url, options);
  const { requests } = JSON.parse(options.body);
  const responses = await Promise.all(requests.map(async ({ id, url }) => {
    const response = await get(base + url, options);
    return { id, status: response.status, headers: Object.fromEntries(response.headers), body: await response.json() };
  }));
  return json({ responses: responses.reverse() });
};

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'org-snapshot-test-'));
  t.after(() => rm(dir, { recursive: true }));
  return dir;
}

test('concurrent artifact writers leave one complete file and no scratch files', async (t) => {
  const dir = await workspace(t);
  const name = 'same-timestamp.json';
  const candidates = ['{"capture":"first"}\n', '{"capture":"second"}\n'];
  const results = await Promise.allSettled(candidates.map((data) => publish(dir, name, data)));
  const winner = results.findIndex(({ status }) => status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[winner].value, join(dir, name));
  assert.equal(results[1 - winner].status, 'rejected');
  assert.equal(results[1 - winner].reason.code, 'EEXIST');
  assert.equal(await readFile(join(dir, name), 'utf8'), candidates[winner]);
  assert.deepEqual(await readdir(dir), [name]);
});

test('JSON reads accept a UTF-8 BOM and distinguish parse errors from missing files', async (t) => {
  const dir = await workspace(t);
  const path = join(dir, 'settings.json');
  await assert.rejects(readJson(path), { code: 'ENOENT' });
  await writeFile(path, '\uFEFF{"report":{"format":"json"}}');
  assert.deepEqual(await readJson(path), { report: { format: 'json' } });
  await writeFile(path, '\uFEFF{"report":');
  await assert.rejects(readJson(path), InvalidJsonError);
});

test('global and command help resolve distinct pages with either help flag', async () => {
  for (const [command, syntax] of [[undefined, /org-snapshot collect .*--verbose/], ['collect', /--verbose/],
    ['compare', /BEFORE\.json AFTER\.json.*--atomic/], ['config', /config.*--set path=value/]]) {
    const output = [];
    for (const flag of ['-h', '--help']) {
      await main([...(command ? [command, '--config', 'not-read.json'] : []), flag, '--format', 'json'],
        { print: (text) => output.push(JSON.parse(text)), fetcher: fetchDisabled });
    }
    const [help] = output;
    assert.deepEqual(output[0], output[1]);
    assert.equal(help.command, command);
    assert.match(help.usage[0], syntax);
    if (command === 'config') {
      assert.deepEqual(Object.keys(help.configuration).sort(), [
        'snapshot.tenantId', 'snapshot.rootUserId', 'snapshot.directory', 'snapshot.name',
        'auth.mode', 'auth.tokenEnv', 'auth.clientId', 'auth.clientIdEnv', 'auth.clientSecretEnv',
        'report.directory', 'report.name', 'report.format', 'report.groupChanges',
        'network.concurrency', 'network.batchConcurrency',
      ].sort());
    }
  }
});

test('overview usage shows all command forms, a blank row, and a command-help hint below the table', async () => {
  let output;
  await main(['-h'], { isTTY: true, print: (text) => { output = text.replace(/\x1b\[[\d;]*m/g, ''); } });
  const rows = output.split('\n').filter((line) => line.startsWith('│') && !/^│ {3}[^\s│]/.test(line))
    .map((line) => line.slice(1, -1).trim());
  assert.deepEqual(rows.map((line) => line.match(/^org-snapshot (\S+)/)?.[1] ?? line),
    ['collect', 'compare', 'compare', 'config', '', '[-h', '--version']);
  assert.match(output, /^╰─+╯\n\nFor command-specific help, run org-snapshot collect -h, org-snapshot compare -h, or org-snapshot config -h\.$/m);
});

test('groups a departure with all reports moved up, while preserving a title change', () => {
  const before = state(1, [[2, 1], [3, 2], [4, 2], [5, 2]]);
  const after = state(2, [[3, 1, { jobTitle: 'Lead' }], [4, 1], [5, 1]]);
  const grouped = compareSnapshots(before, after, true);
  assert.deepEqual(grouped.grouped.map(({ kind, children }) => [kind, children]), [
    ['managerDeparture', [id(3), id(4), id(5)]],
  ]);
  assert.deepEqual(grouped.removed, []);
  assert.deepEqual(grouped.moved, []);
  assert.deepEqual(grouped.updated.map(({ field, from, to }) => [field, from, to]), [
    ['jobTitle', 'Engineer', 'Lead'],
  ]);
  assert.equal(compareSnapshots(before, after, false).moved.length, 3);
});

test('groups an exact replacement, but leaves an ambiguous change atomic', () => {
  const before = state(1, [[24, 1], [2, 24], [3, 2]]);
  const exact = compareSnapshots(before, state(2, [[25, 1], [2, 25], [3, 2]]), true);
  assert.deepEqual(exact.grouped.map(({ kind, old, successor }) => [kind, old.id, successor.id]), [
    ['replacement', id(24), id(25)],
  ]);
  assert.equal(exact.added.length + exact.removed.length + exact.moved.length, 0);
  const unclear = compareSnapshots(before, state(2, [[25, 1], [2, 25], [3, 2], [4, 25]]), true);
  assert.equal(unclear.grouped.length, 0);
  assert.deepEqual(unclear.added.map(({ id }) => id), [id(4), id(25)]);
  assert.deepEqual(unclear.removed.map(({ id }) => id), [id(24)]);
  assert.deepEqual(unclear.moved.map(({ person }) => person.id), [id(2)]);
});

test('reports directory object changes separately and does not infer changes from older snapshots', () => {
  const object = (n, manager, patch = {}) => ({
    id: id(n), managerId: id(manager), type: '#microsoft.graph.agentUser',
    displayName: null, jobTitle: null, department: null, ...patch,
  });
  const before = state(1, [[2, 1]], { directoryObjects: [object(3, 1), object(4, 1)] });
  const after = state(2, [[2, 1]], {
    directoryObjects: [
      object(3, 2, { displayName: 'Fixture Agent' }),
      object(5, 1, { type: '#microsoft.graph.orgContact' }),
    ],
  });
  const changes = compareSnapshots(before, after, true);
  assert.deepEqual(changes.added, []);
  assert.deepEqual(changes.directoryObjects, {
    added: [after.directoryObjects[1]],
    removed: [before.directoryObjects[1]],
    moved: [{ old: before.directoryObjects[0], object: after.directoryObjects[0] }],
    updated: [{ object: after.directoryObjects[0], field: 'displayName', from: null, to: 'Fixture Agent' }],
  });
  const jsonReport = JSON.parse(renderReport(before, after, changes, '0.1.0', true, 'json'));
  assert.equal(jsonReport.changes.directoryObjects.moved[0].object.manager.displayName, 'B');
  assert.equal(jsonReport.changes.directoryObjects.updated[0].to, 'Fixture Agent');
  assert.doesNotMatch(JSON.stringify(jsonReport), new RegExp(id(3)));
  assert.equal(jsonReport.after.directoryObjectCount, 2);
  for (const format of ['md', 'ascii', 'ansi']) {
    const output = renderReport(before, after, changes, '0.1.0', true, format).replace(/\x1b\[[\d;]*m/g, '');
    assert.match(output, /Directory object changes \(4\)/);
    assert.match(output, /Organizational contact/);
    assert.match(output, /Fixture Agent/);
  }
  const legacy = state(1, [[2, 1]]);
  const unavailable = compareSnapshots(legacy, after, true);
  assert.equal(unavailable.directoryObjects, null);
  assert.match(renderReport(legacy, after, unavailable, '0.1.0', true, 'md'), /their changes could not be compared/);
  const empty = state(1, [[2, 1]], { directoryObjects: [] });
  assert.equal(compareSnapshots(empty, after, true).directoryObjects.added.length, 2);
});

test('rejects incomplete snapshots, disconnected cycles, different scopes and reversed times', () => {
  assert.throws(() => state(1, [], { status: 'incomplete' }), /complete/);
  assert.throws(() => state(1, [[2, 3], [3, 2]]), /cycle/);
  const before = state(1, []);
  const after = state(2, [], { config: normalizeConfig({
    snapshot: { ...setup.snapshot, tenantId: id(98) },
  }, tmpdir()) });
  assert.throws(() => compareSnapshots(before, after, true), /same tenant and root/);
  assert.throws(() => compareSnapshots(state(2, []), before, true), /older snapshot first/);
  assert.throws(() => compareSnapshots(before, state(1, [[2, 1]]), true), /same capture time/);
});

test('grouped reports use email identities without inferring email changes from older snapshots', () => {
  const before = state(1, [[2, 1], [3, 2], [4, 2]]);
  const after = state(2, [[3, 1, { email: 'c@example.com' }], [4, 1, { email: null }]]);
  const changes = compareSnapshots(before, after, true);
  assert.equal(changes.grouped.length, 1);
  assert.deepEqual(changes.updated, []);
  const report = JSON.parse(renderReport(before, after, changes, '0.1.0', true, 'json'));
  assert.deepEqual(report.changes.grouped[0].children, [
    { displayName: 'C', email: 'c@example.com' }, { displayName: 'D', email: null },
  ]);
  const markdown = renderReport(before, after, changes, '0.1.0', true, 'md');
  assert.match(markdown, /C \(c@example\.com\), D\./);
  assert.doesNotMatch(markdown, new RegExp(id(4)));
});

test('collect follows pages, replays embedded config, and compare defaults to Markdown offline', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  await writeFile(config, JSON.stringify({
    ...setup,
    snapshot: { ...setup.snapshot, name: 'capture-{timestamp}.json' },
    report: { name: 'diff-{from}-{to}-{timestamp}.ansi' },
  }));
  const out = [];
  function mock(day) {
    const seen = [];
    const fetcher = (input, options) => {
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      const url = new URL(input);
      seen.push(url);
      if (!url.searchParams.has('$skiptoken')) {
        assert.ok(url.searchParams.get('$select').split(',').includes('mail'));
      }
      const path = url.pathname;
      if (path.endsWith(id(1))) return json(user(1));
      if (path.endsWith(id(3))) return json(user(3, { department: 'Design' }));
      if (path.endsWith(`${id(1)}/directReports`)) {
        if (url.searchParams.has('$skiptoken')) return json({ value: [{ id: id(3) }] });
        return json({
          value: [user(2, { jobTitle: day === 1 ? 'Engineer' : 'Lead', mail: day === 1 ? 'before@example.com' : 'after@example.com' })],
          '@odata.nextLink': `${url.origin}${path}?$skiptoken=page2`,
        });
      }
      if (path.endsWith(`${id(2)}/directReports`) || path.endsWith(`${id(3)}/directReports`)) {
        return json({ value: [] });
      }
      assert.fail(`Unexpected request: ${url}`);
    };
    return { fetcher: asBatch(fetcher), seen, now: () => time(day), env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'test-token' },
      print: (path) => out.push(path) };
  }
  const first = mock(1);
  await assert.rejects(main(['collect', '--config', config, '--format', 'auto'],
    { fetcher: fetchDisabled }), /Collection writes JSON snapshots/);
  await main(['collect', '--config', config], first);
  assert.equal(first.seen.length, 6);
  const snapshot = JSON.parse(await readFile(out[0], 'utf8'));
  assert.equal(snapshot.status, 'complete');
  assert.equal(typeof snapshot.toolVersion, 'string');
  assert.equal(snapshot.config.snapshot.directory, join(dir, 'org-snapshot-output'));
  assert.deepEqual(snapshot.people.map(({ managerId }) => managerId), [null, id(1), id(1)]);
  assert.deepEqual(snapshot.people.map(({ type }) => type), Array(3).fill('#microsoft.graph.user'));
  const legacy = { ...snapshot, people: snapshot.people.map(({ type, ...entry }) => entry) };
  assert.equal(validateSnapshot(legacy, 'test').people.get(id(1)).type, '#microsoft.graph.user');
  legacy.people[0].type = '#microsoft.graph.agentUser';
  assert.throws(() => validateSnapshot(legacy, 'test'), /invalid person entry/);
  assert.equal(snapshot.people.find(({ id: userId }) => userId === id(3)).department, 'Design');
  assert.equal(snapshot.people.find(({ id: userId }) => userId === id(2)).email, 'before@example.com');
  assert.equal(JSON.stringify(snapshot).includes('test-token'), false);
  await main(['collect', '--from', out[0]], mock(2));
  const compare = { now: () => time(3), fetcher: fetchDisabled, print: (path) => out.push(path), isTTY: true };
  await main(['compare', out[0], out[1]], compare);
  assert.match(out[2], /diff-2026-01-01T.*-2026-01-02T.*-2026-01-03T.*\.md$/);
  const markdown = await readFile(out[2], 'utf8');
  assert.match(markdown, /^# Org change report/);
  assert.match(markdown, /Job title: Engineer → Lead/);
  assert.match(markdown, /B \(after@example\.com\).*Email: before@example\.com → after@example\.com/);
  assert.doesNotMatch(markdown, new RegExp(id(2)));
  await assert.rejects(main(['compare', out[0], out[1]], compare), /EEXIST/);
  assert.equal((await readdir(snapshot.config.report.directory)).length, 3);

  for (const [format, suffix] of [['ansi', '.ansi'], ['ascii', '.txt']]) {
    await main(['compare', out[0], out[1], '--format', format], compare);
    assert.ok(out.at(-1).endsWith(suffix));
    const rendered = await readFile(out.at(-1), 'utf8');
    assert.match(rendered, /Profile changes \(2\)/);
    assert.match(rendered, /B \(after@example\.com\)/);
    assert.doesNotMatch(rendered, new RegExp(id(2)));
    assert.match(rendered, /Job title: Engineer (?:→|->) Lead/);
    if (format === 'ansi') {
      const plain = rendered.replace(/\x1b\[[\d;]*m/g, '');
      assert.match(plain, /^╭─ Org change report ─+╮$/m);
      assert.match(plain, /^╰─+╯$/m);
    } else {
      assert.doesNotMatch(rendered, /[^\x20-\x7e\n]/);
      assert.match(rendered, /^\+---/);
    }
  }
  await main(['compare', out[0], out[1], '--format', 'json'], compare);
  assert.ok(out.at(-1).endsWith('.json'));
  const report = JSON.parse(await readFile(out.at(-1), 'utf8'));
  assert.deepEqual(report.scope, { tenantId: id(99), rootUser: { displayName: 'A', email: null } });
  assert.equal(report.before.peopleCount, 3);
  assert.deepEqual(report.changes.updated.map(({ field, from, to }) => [field, from, to]),
    [['jobTitle', 'Engineer', 'Lead'], ['email', 'before@example.com', 'after@example.com']]);
  assert.equal(report.changes.updated[0].person.email, 'after@example.com');
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${id(1)}|${id(2)}`));
  await assert.rejects(main(['compare', out[0], out[1], '--format', 'html'], compare), /Output format/);
  await writeFile(config, JSON.stringify({
    ...setup,
    report: { directory: 'alternate', format: 'ascii' },
  }));
  await main(['compare', out[0], out[1], '--config', config], compare);
  assert.equal(out.at(-1), join(dir, 'alternate',
    'diff-2026-01-01T00-00-00-000Z-2026-01-02T00-00-00-000Z-2026-01-03T00-00-00-000Z.txt'));

  const result = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./cli.js', import.meta.url)), 'compare', out[0], out[1], '--atomic',
  ], { cwd: dir });
  assert.match(await readFile(result.stdout.trim(), 'utf8'), /grouping: off/);
});

test('compare selects the two latest complete snapshots by capture time from either folder', async (t) => {
  const dir = await workspace(t);
  const folder = join(dir, 'org-snapshot-output');
  await mkdir(folder);
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, 'compare', ...args], { cwd: dir });
  const save = async (filename, day, patch = {}, target = folder) => {
    const snapshot = state(day, day === 3 ? [[2, 1]] : [], {
      config: normalizeConfig({ ...setup, report: { directory: folder } }, dir),
    });
    await writeFile(join(target, filename), JSON.stringify({
      ...snapshot, people: [...snapshot.people.values()], ...patch,
    }));
  };
  await save('a-newest.json', 3);
  await save('b-same-time.json', 3);
  await assert.rejects(run(), /Need at least two complete snapshots.*found 1 distinct capture time/);
  await save('z-oldest.json', 1);
  await save('m-previous.JSON', 2);
  await save('incomplete.json', 4, { status: 'incomplete' });
  await writeFile(join(folder, 'existing-report.json'), JSON.stringify({ schemaVersion: 1, changes: {} }));
  const malformed = join(folder, 'malformed.json');
  await writeFile(malformed, '{broken JSON');
  const explicit = await run(folder, '--format', 'json');
  assert.match(explicit.stderr, /Skipping malformed JSON file: .*malformed\.json/);
  const report = JSON.parse(await readFile(explicit.stdout.trim(), 'utf8'));
  assert.equal(report.before.capturedAt, time(2));
  assert.equal(report.after.capturedAt, time(3));
  assert.equal(report.changes.added[0].displayName, 'B');
  await assert.rejects(run(malformed, join(folder, 'a-newest.json')), /Invalid JSON in .*malformed\.json/);
  const automatic = await run();
  assert.match(await readFile(automatic.stdout.trim(), 'utf8'), /Before: 2026-01-02.*\n- After: 2026-01-03/);

  const configured = join(dir, 'custom snapshots');
  await mkdir(configured);
  await save('second.json', 5, {}, configured);
  await save('first.json', 4, {}, configured);
  await writeFile(join(dir, 'org-snapshot.config.json'), JSON.stringify({
    snapshot: { directory: 'custom snapshots' },
  }));
  const configuredRun = await run();
  assert.match(await readFile(configuredRun.stdout.trim(), 'utf8'), /Before: 2026-01-04.*\n- After: 2026-01-05/);
  const override = await run('--set', 'snapshot.directory=org-snapshot-output', '--format', 'ascii');
  assert.match(await readFile(override.stdout.trim(), 'utf8'), /Before: 2026-01-02/);
  assert.match(await readFile(override.stdout.trim(), 'utf8'), /After: 2026-01-03/);
  await save('invalid-snapshot.json', 6, { people: [] });
  await assert.rejects(run(folder), /Invalid snapshot .*invalid-snapshot\.json: root missing/);
});

test('help auto-selects ANSI for a terminal and plain text for a pipe, with explicit overrides', async () => {
  const getHelp = async (...args) => {
    const lines = [];
    await main(args, { isTTY: true, print: (line) => lines.push(line), fetcher: fetchDisabled });
    return lines.join('\n');
  };
  const heading = (text) => text.split('\n')[0];
  const overviewTitle = heading(await getHelp('--help')).match(
    /^\x1b\[1m(\x1b\[38;2;[\d;]+m)org-snapshot (\x1b\[38;2;[\d;]+m)\S+\x1b\[0m$/,
  );
  assert.ok(overviewTitle);
  assert.notEqual(overviewTitle[1], overviewTitle[2]);
  const ansi = await getHelp('compare', '--help');
  assert.match(heading(ansi), /^\x1b\[1m.*org-snapshot \x1b\[38;2;[\d;]+mcompare .*\x1b\[0m$/);
  const syntax = ansi.match(/(\x1b\[38;2;[\d;]+m)compare.*?(\x1b\[38;2;[\d;]+m)--config.*?(\x1b\[38;2;[\d;]+m)FILE/);
  assert.ok(syntax);
  assert.equal(new Set(syntax.slice(1)).size, 3);
  const plain = ansi.replace(/\x1b\[[\d;]*m/g, '');
  assert.match(plain, /^org-snapshot compare \S+\n\n╭─ Usage ─+╮\n│ org-snapshot compare /);
  const usageRows = plain.split('╭─ Usage ')[1].split('\n╰')[0].split('\n').slice(1);
  const continuationRows = usageRows.filter((line) => !line.startsWith('│ org-snapshot '));
  assert.ok(continuationRows.length > 0);
  assert.ok(continuationRows.every((line) => /^│ {3}\S/.test(line) && line.length === usageRows[0].length));
  assert.match(plain, /^Compare two snapshots offline and print the report path\./m);
  const configHelp = (await getHelp('config', '-h')).replace(/\x1b\[[\d;]*m/g, '');
  assert.match(configHelp, /^╭─ Configuration ─+╮\n│ snapshot\.tenantId +Microsoft Entra/m);
  const configurationTable = configHelp.split('╭─ Configuration ')[1].split('\n╰')[0].split('\n');
  const [topBorder, ...configurationRows] = configurationTable;
  assert.ok(configurationRows.every((line) => /^│[^│]*│$/.test(line)
    && line.length === topBorder.length + '╭─ Configuration '.length));
  assert.match(configHelp, /^Use dotted paths with --set\.$/m);
  assert.match(await getHelp('collect', '--help', '--format', 'markdown'), /^# org-snapshot/);
  const ascii = await getHelp('config', '--help', '--format', 'ascii');
  assert.match(ascii, /^org-snapshot config \S+\n\nUsage:\n  org-snapshot config /);
  assert.match(ascii, /^Configuration \(use dotted paths with --set\):\n  snapshot\.tenantId\n    Microsoft Entra/m);
  assert.doesNotMatch(ascii, /\x1b|^[+|╭│╰]/m);
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const pipedHelp = async (...args) => (await promisify(execFile)(process.execPath, [cli, 'config', '--help', ...args])).stdout.trimEnd();
  assert.equal(await pipedHelp(), ascii);
  assert.equal(await pipedHelp('--format', 'auto'), ascii);
  assert.match(await pipedHelp('--format', 'ansi'), /\x1b\[/);
  const help = JSON.parse(await getHelp('config', '--format', 'json', '--help'));
  assert.match(help.configuration['snapshot.tenantId'], /example\.com.*11111111-1111-4111-8111-111111111111/);
  assert.match(help.configuration['snapshot.rootUserId'], /alex@example\.com.*"Alex Taylor".*22222222-2222-4222-8222-222222222222/);
  assert.match(help.configuration['auth.clientId'], /33333333-3333-4333-8333-333333333333/);
  assert.match(help.configuration['auth.clientIdEnv'], /ORG_SNAPSHOT_CLIENT_ID/);
  assert.match(help.configuration['auth.mode'], /azureCli/);
  assert.match(help.configuration['report.format'], /auto \(default: Markdown\)/);
});

test('config prints normalized defaults and ordered overrides without Graph or output files', async (t) => {
  const dir = await workspace(t);
  const baseline = join(dir, 'baseline.json');
  const snapshot = join(dir, 'before.json');
  const overlay = join(dir, 'overlay.json');
  await writeFile(baseline, JSON.stringify({ snapshot: { tenantId: 'example.com' } }));
  const captured = state(1, [], {
    config: normalizeConfig({ ...setup, network: { concurrency: 25 } }, dir),
  });
  await writeFile(snapshot, JSON.stringify({ ...captured, people: [...captured.people.values()] }));
  await writeFile(overlay, JSON.stringify({ network: { concurrency: 30 } }));
  const lines = [];
  const run = (args) => main(['config', ...args], { fetcher: fetchDisabled, print: (line) => lines.push(JSON.parse(line)) });
  await run(['--config', baseline]);
  assert.deepEqual(lines[0], {
    auth: { mode: 'auto', tokenEnv: 'ORG_SNAPSHOT_GRAPH_TOKEN' },
    snapshot: { tenantId: 'example.com', rootUserId: null, directory: join(dir, 'org-snapshot-output'), name: 'org-snapshot-{timestamp}.json' },
    report: { directory: join(dir, 'org-snapshot-output'), name: 'org-report-{timestamp}.md', format: 'auto', groupChanges: true },
    network: { concurrency: 20, batchConcurrency: 1 },
  });
  await run(['--set', 'network.batchConcurrency=2', '--config', baseline, '--from', snapshot, '--config', overlay]);
  assert.equal(lines[1].snapshot.tenantId, id(99));
  assert.equal(lines[1].snapshot.rootUserId, id(1));
  assert.deepEqual(lines[1].network, { concurrency: 30, batchConcurrency: 2 });
  assert.deepEqual((await readdir(dir)).sort(), ['baseline.json', 'before.json', 'overlay.json']);

  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const inspect = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, 'config', ...args], { cwd: dir })).stdout);
  assert.equal((await inspect()).snapshot.tenantId, null);
  assert.deepEqual(await inspect('--set', 'snapshot.tenantId=example.com'), lines[0]);
  await writeFile(join(dir, 'org-snapshot.config.json'), JSON.stringify(lines[0]));
  assert.deepEqual(await inspect(), lines[0]);
});

test('Azure CLI auth requests a tenant-scoped Graph token and keeps it out of snapshots and errors', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  await writeFile(config, JSON.stringify({ ...setup, auth: { mode: 'accessToken', tokenEnv: 'TEST_TOKEN' } }));
  const windows = process.platform === 'win32';
  const az = join(dir, windows ? 'az.cmd' : 'az');
  const expected = `account get-access-token --tenant ${id(99)} --resource-type ms-graph --query accessToken --output tsv --only-show-errors`;
  const show = 'account show --query tenantId --output tsv --only-show-errors';
  await writeFile(az, windows
    ? `@echo off\r\nif "%*"=="${show}" (echo %FAKE_AZ_TENANT%& exit /b 0)\r\nif not "%*"=="${expected}" exit /b 1\r\necho fixture.azure.token\r\nexit /b %FAKE_AZ_EXIT%\r\n`
    : `#!/bin/sh\nif [ "$*" = "${show}" ]; then printf '%s\\n' "$FAKE_AZ_TENANT"; exit 0; fi\n[ "$*" = "${expected}" ] || exit 1\nprintf '%s\\n' fixture.azure.token\nexit "$FAKE_AZ_EXIT"\n`);
  if (!windows) await chmod(az, 0o700);
  const env = { ...process.env, FAKE_AZ_EXIT: '0' };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = `${dir}${delimiter}${env[pathKey] ?? ''}`;
  const args = ['collect', '--config', config, '--set', 'auth.mode=azureCli'];
  let output;
  const log = [];
  await main([...args, '--verbose'], {
    env, now: () => time(1), print: (path) => { output = path; }, log: (line) => log.push(line),
    fetcher: asBatch((url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer fixture.azure.token');
      if (new URL(url).pathname === `/v1.0/users/${id(1)}`) return json(user(1));
      assert.equal(new URL(url).pathname, `/v1.0/users/${id(1)}/directReports`);
      return json({ value: [] });
    }),
  });
  const saved = await readFile(output, 'utf8');
  assert.deepEqual(JSON.parse(saved).config.auth, { mode: 'azureCli' });
  assert.doesNotMatch(saved + log.join('\n'), /fixture\.azure\.token/);
  await assert.rejects(main(args, { env: { ...env, FAKE_AZ_EXIT: '1' }, fetcher: fetchDisabled }), (error) => {
    assert.match(error.message, /az login --tenant .* --allow-no-subscriptions/);
    assert.doesNotMatch(error.message, /fixture\.azure\.token/);
    return true;
  });

  const auto = normalizeConfig({ snapshot: setup.snapshot, auth: { tokenEnv: 'FALLBACK_TOKEN' } }, dir);
  const autoEnv = { ...env, FALLBACK_TOKEN: 'fixture.manual.token' };
  const graph = (token, status = 200) => asBatch((url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (status !== 200) return json({}, { status });
    return json(new URL(url).pathname.endsWith('/directReports') ? { value: [] } : user(1));
  });
  await collectPeople(auto, { env: autoEnv, fetcher: graph('fixture.azure.token') });
  await collectPeople(auto, { env: { ...autoEnv, FAKE_AZ_EXIT: '1' }, fetcher: graph('fixture.manual.token') });
  await assert.rejects(collectPeople(auto, { env: { ...env, FAKE_AZ_EXIT: '1', FALLBACK_TOKEN: '' },
    fetcher: fetchDisabled }), /Automatic authentication failed\..*FALLBACK_TOKEN/);
  await assert.rejects(collectPeople(auto, { env: autoEnv, fetcher: graph('fixture.azure.token', 403) }), /HTTP 403/);

  const unpinned = normalizeConfig({ snapshot: { rootUserId: id(1) } }, dir);
  const tenantEnv = { ...autoEnv, FAKE_AZ_TENANT: id(99), ORG_SNAPSHOT_GRAPH_TOKEN: 'fixture.manual.token' };
  const inferred = await collectPeople(unpinned, { env: tenantEnv, fetcher: graph('fixture.azure.token') });
  assert.equal(inferred.tenantId, id(99));
  await assert.rejects(collectPeople(unpinned, { env: { ...tenantEnv, FAKE_AZ_TENANT: 'not-a-uuid' },
    fetcher: fetchDisabled }), /did not return an active tenant UUID/);
  await assert.rejects(collectPeople(unpinned, { env: { ...tenantEnv, FAKE_AZ_EXIT: '1' },
    fetcher: fetchDisabled }), /set snapshot\.tenantId and ORG_SNAPSHOT_GRAPH_TOKEN/);
  assert.throws(() => normalizeConfig({ auth: manualAuth }, dir), /accessToken requires snapshot\.tenantId/);
});

test('resolves tenant domains and named roots, saving canonical UUIDs', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  const tenant = 'example.com';
  await writeFile(config, JSON.stringify({ auth: manualAuth, snapshot: { tenantId: tenant, rootUserId: "Pat O'Neil" } }));
  const names = [];
  let matchCount = 1;
  const opts = {
    now: () => time(2),
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'fixture' },
    print: (path) => names.push(path),
    fetcher: asBatch((url, options) => {
      const request = new URL(url);
      if (request.hostname === 'login.microsoftonline.com') {
        assert.equal(request.pathname, `/${tenant}/v2.0/.well-known/openid-configuration`);
        assert.equal(options.headers?.Authorization, undefined);
        return json({ issuer: `https://login.microsoftonline.com/${id(99)}/v2.0` });
      }
      if (request.pathname === '/v1.0/users') {
        assert.equal(request.searchParams.get('$filter'), "displayName eq 'Pat O''Neil'");
        return json({ value: Array.from({ length: matchCount }, (_, i) => user(i + 1)) });
      }
      if (request.pathname === `/v1.0/users/${encodeURIComponent('pat@example.com')}`) return json(user(1));
      assert.equal(request.pathname, `/v1.0/users/${id(1)}/directReports`);
      return json({ value: [] });
    }),
  };
  await main(['collect', '--config', config], opts);
  const saved = JSON.parse(await readFile(names[0], 'utf8'));
  assert.equal(saved.config.snapshot.tenantId, id(99));
  assert.equal(saved.config.snapshot.rootUserId, id(1));
  assert.equal(saved.config.report.format, 'auto');
  matchCount = 2;
  await assert.rejects(main(['collect', '--config', config], opts), /display name is ambiguous/);
  await main(['collect', '--config', config, '--set', 'snapshot.rootUserId=pat@example.com'],
    { ...opts, now: () => time(3) });
  assert.equal(JSON.parse(await readFile(names[1], 'utf8')).config.snapshot.rootUserId, id(1));
});

test('snapshots agent users and contacts without traversing them, but refuses unrecognized types', async (t) => {
  const dir = await workspace(t);
  const configFile = join(dir, 'settings.json');
  await writeFile(configFile, JSON.stringify(setup));
  const config = normalizeConfig(setup, dir);
  const env = { ORG_SNAPSHOT_GRAPH_TOKEN: 'fixture' };
  const logs = [];
  function graph(type) {
    return asBatch((url) => {
      const path = new URL(url).pathname;
      if (path === `/v1.0/users/${id(1)}`) return json(user(1));
      if (path === `/v1.0/users/${id(1)}/directReports`) {
        return json({ value: [
          { id: id(2), '@odata.type': type, displayName: 'Example Agent', mail: 'agent@example.com' },
          { id: id(3), '@odata.type': '#microsoft.graph.orgContact' },
          { ...user(4), '@odata.type': '#microsoft.graph.user' },
        ] });
      }
      assert.equal(path, `/v1.0/users/${id(4)}/directReports`);
      return json({ value: [] });
    });
  }
  let output;
  await main(['collect', '--config', configFile, '--verbose'], {
    env, fetcher: graph('#microsoft.graph.agentUser'), log: (line) => logs.push(line),
    print: (path) => { output = path; },
  });
  const snapshot = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(snapshot.people.map(({ id: personId, managerId }) => [personId, managerId]),
    [[id(1), null], [id(4), id(1)]]);
  assert.deepEqual(snapshot.directoryObjects, [
    { id: id(2), managerId: id(1), type: '#microsoft.graph.agentUser', displayName: 'Example Agent', jobTitle: null, department: null, email: 'agent@example.com' },
    { id: id(3), managerId: id(1), type: '#microsoft.graph.orgContact', displayName: null, jobTitle: null, department: null, email: null },
  ]);
  const validated = validateSnapshot(snapshot, 'test');
  assert.deepEqual(validated.directoryObjects, snapshot.directoryObjects);
  assert.deepEqual(validated.children.get(id(1)), [id(4)]);
  snapshot.directoryObjects[0].managerId = id(3);
  assert.throws(() => validateSnapshot(snapshot, 'test'), /manager missing from people array/);
  assert.match(logs.join('\n'), /Recorded non-person direct report \(#microsoft\.graph\.agentUser\)/);
  await assert.rejects(collectPeople(config, { env, fetcher: graph('#microsoft.graph.directoryObject') }),
    /unexpected directory object type: #microsoft\.graph\.directoryObject/);
});

test('collect shows each phase above the queue high-water mark and discovery in a terminal table', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  await writeFile(config, JSON.stringify({ ...setup, network: { concurrency: 2 } }));
  const draws = [];
  const stderr = { isTTY: true, columns: 100, write: (text) => draws.push(text) };
  const args = ['collect', '--config', config];
  const fetcher = asBatch(async (url) => {
    const path = new URL(url).pathname;
    if (path === `/v1.0/users/${id(1)}`) return json(user(1));
    if (path === `/v1.0/users/${id(1)}/directReports`) {
      return json({ value: [{ id: id(2) }, user(3), user(4)] });
    }
    if (path === `/v1.0/users/${id(2)}`) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return json(user(2));
    }
    return json({ value: [] });
  });
  const options = { stderr, env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'fixture' } };
  const clear = '\r\x1b[2K' + '\x1b[1A\r\x1b[2K'.repeat(4);
  let output;
  await main(args, {
    ...options, fetcher, print: (path) => {
      assert.equal(draws.at(-1), clear);
      output = path;
    },
  });
  const frames = draws.join('').replace(/\x1b\[[\d;]*[A-Za-z]/g, '');
  assert.match(frames, /╭─ Collection progress /);
  for (const phase of ['Resolving tenant', 'Authenticating', 'Locating org root', 'Collecting reports', 'Writing snapshot']) {
    assert.match(frames, new RegExp(`╭─ Collection progress [^\\n]+\\n│ Status +${phase} +│\\n│ Queue size`));
  }
  assert.doesNotMatch(frames, /Graph utilization/);
  assert.match(frames, /Queue size +█{10}░{20} 1\/3 \| current \/ peak/);
  assert.match(frames, /Queue size +░{30} 0\/3/);
  const spinnerFrames = Array.from(frames.matchAll(/People found +([\u2800-\u28ff]) 4 +│/g), ([, spinner]) => spinner);
  assert.ok(new Set(spinnerFrames).size > 1);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).people.length, 4);

  const rejected = { ...options, fetcher: () => json({}, { status: 403 }), log: () => {} };
  draws.length = 0;
  await assert.rejects(main(args, rejected), /HTTP 403/);
  assert.equal(draws.at(-1), clear);
  draws.length = 0;
  await assert.rejects(main([...args, '--verbose'], rejected), /HTTP 403/);
  await assert.rejects(main(args, { ...rejected, stderr: { ...stderr, isTTY: false } }), /HTTP 403/);
  assert.deepEqual(draws, []);
});

test('a failed branch does not publish a snapshot', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  await writeFile(config, JSON.stringify(setup));
  await assert.rejects(main(['collect', '--config', config], {
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'test-token' },
    fetcher: asBatch((url) => new URL(url).pathname.endsWith(id(1)) ? json(user(1)) : json({}, { status: 403 })),
  }), /HTTP 403/);
  assert.deepEqual(await readdir(dir), ['settings.json']);
});

test('client credentials retries throttling and refuses pagination outside Graph', async () => {
  const config = normalizeConfig({ ...setup, auth: { mode: 'clientCredentials' } }, tmpdir());
  const waits = [];
  let call = 0;
  await assert.rejects(collectPeople(config, {
    env: { ORG_SNAPSHOT_CLIENT_ID: id(98), ORG_SNAPSHOT_CLIENT_SECRET: 'fake' },
    wait: (ms) => waits.push(ms),
    fetcher: asBatch((input, options) => {
      const url = new URL(input);
      call++;
      if (call === 1) {
        assert.equal(url.hostname, 'login.microsoftonline.com');
        assert.equal(options.body.get('client_id'), id(98));
        assert.equal(options.body.get('grant_type'), 'client_credentials');
        return json({ access_token: 'fake-token' });
      }
      assert.equal(url.hostname, 'graph.microsoft.com');
      if (call === 2) return json({}, { status: 429, headers: { 'retry-after': '2' } });
      if (call === 3) return json(user(1));
      return json({ value: [], '@odata.nextLink': 'https://example.test/unexpected' });
    }),
  }), /unexpected or repeated pagination URL/);
  assert.deepEqual(waits, [2000]);
  assert.equal(call, 4);
});

test('collection cancels an unread error response before reporting the HTTP failure', async () => {
  const config = normalizeConfig(setup, tmpdir());
  let cancelled = false;
  await assert.rejects(collectPeople(config, {
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'fake-token' },
    fetcher: () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 403 }),
  }), /Graph root user lookup: HTTP 403/);
  assert.equal(cancelled, true);
});

test('root lookup backs off on malformed Retry-After and cancels the final failed response', async () => {
  const config = normalizeConfig(setup, tmpdir());
  const waits = [];
  let requests = 0;
  let cancelled = 0;
  await assert.rejects(collectPeople(config, {
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'fake-token' },
    wait: (ms) => waits.push(ms),
    fetcher: (url) => {
      assert.match(url, /\/users\/[^/]+\?\$select=/);
      requests++;
      return new Response(new ReadableStream({ cancel() { cancelled++; } }), {
        status: 503, headers: { 'Retry-After': '1.5' },
      });
    },
  }), /Graph root user lookup: HTTP 503/);
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.equal(requests, 4);
  assert.equal(cancelled, requests);
});

test('auto-discovery selects the last matching manager and snapshots the pinned root', async (t) => {
  const dir = await workspace(t);
  const config = join(dir, 'settings.json');
  await writeFile(config, JSON.stringify({ auth: manualAuth, snapshot: { tenantId: setup.snapshot.tenantId } }));
  const logs = [];
  const output = [];
  const requests = [];
  const narrow = 'Atlas Devices Engineering';
  const broad = 'Atlas Devices North';
  const labels = [narrow, narrow, narrow, broad, '  atlas  Devices North ', 'Corporate Operations'];
  const pathToPerson = (n) => user(n, { department: labels[n - 1] });
  const options = {
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'test-token' },
    now: () => time(1),
    print: (path) => output.push(path),
    log: (line) => logs.push(line),
    fetcher: asBatch((url) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === '/v1.0/me') return json(pathToPerson(1));
      const n = labels.findIndex((_, i) => path.includes(id(i + 1))) + 1;
      if (n >= 1 && n <= 5 && path.endsWith('/manager')) return json(pathToPerson(n + 1));
      if (n === 5 && path.endsWith('/directReports')) return json({ value: [pathToPerson(4)] });
      if (n === 4 && path.endsWith('/directReports')) return json({ value: [] });
      assert.fail(`Unexpected request: ${path}`);
    }),
  };
  await main(['collect', '--config', config, '--verbose'], options);
  const snapshot = JSON.parse(await readFile(output[0], 'utf8'));
  assert.equal(snapshot.config.snapshot.rootUserId, id(5));
  assert.equal(snapshot.rootSelection, 'departmentPrefix');
  assert.deepEqual(snapshot.people.map(({ id: userId }) => userId), [id(4), id(5)]);
  assert.equal(requests.filter((path) => path.endsWith('/directReports')).length, 2);
  assert.match(logs.join('\n'), /accept:.*Atlas Devices North.*shared prefix "atlas devices" \(13 characters\)/);
  assert.match(logs.join('\n'), /stop at:.*Corporate Operations/);
  assert.ok(logs.some((line) => /selected: "E"/.test(line)));
  assert.match(logs.at(-1), /"event":"complete"/);
});

test('three shared characters stop discovery, and no boundary never triggers a subtree crawl', async () => {
  const config = normalizeConfig({ auth: manualAuth, snapshot: { tenantId: setup.snapshot.tenantId } }, tmpdir());
  const env = { ORG_SNAPSHOT_GRAPH_TOKEN: 'test-token' };
  for (const [managerDepartment, expectRoot] of [['ABC Finance', true], ['ABC Design', false]]) {
    const collect = collectPeople(config, { env, fetcher: asBatch((url) => {
      const path = new URL(url).pathname;
      if (path === '/v1.0/me') return json(user(1, { department: 'ABC Design' }));
      if (path.endsWith(`${id(1)}/manager`)) return json(user(2, { department: managerDepartment }));
      if (!expectRoot && path.endsWith(`${id(2)}/manager`)) return json({}, { status: 404 });
      if (expectRoot && path.endsWith(`${id(1)}/directReports`)) return json({ value: [] });
      assert.fail(`Unexpected request: ${path}`);
    }) });
    if (expectRoot) assert.equal((await collect).rootUserId, id(1));
    else await assert.rejects(collect, /No department boundary/);
  }
});

test('collects 750 synthetic reports with bounded parallel batches and no redundant profile lookups', async () => {
  const config = normalizeConfig({ ...setup, network: { concurrency: 27, batchConcurrency: 2 } }, tmpdir());
  const totalPeople = 751;
  let active = 0;
  let peak = 0;
  let calls = 0;
  let reads = 0;
  let largest = 0;
  const { people } = await collectPeople(config, {
    env: { ORG_SNAPSHOT_GRAPH_TOKEN: 'test-token' },
    fetcher: async (url, options) => {
      calls++;
      const path = new URL(url).pathname;
      if (path === `/v1.0/users/${id(1)}`) return json(user(1));
      assert.equal(path, '/v1.0/$batch');
      const { requests } = JSON.parse(options.body);
      largest = Math.max(largest, requests.length);
      reads += requests.length;
      active += requests.length;
      peak = Math.max(active, peak);
      await new Promise((done) => setImmediate(done));
      active -= requests.length;
      return json({ responses: requests.map(({ id, url }) => {
        const manager = Number(new URL(base + url).pathname.match(/(\d{12})\/directReports$/)?.[1]);
        assert.ok(manager >= 1 && manager <= totalPeople);
        const firstReport = 6 * (manager - 1) + 2;
        const value = Array.from({ length: Math.max(0, Math.min(6, totalPeople + 1 - firstReport)) },
          (_, index) => user(firstReport + index, { displayName: `Person ${firstReport + index}` }));
        return { id, status: 200, body: { value } };
      }).reverse() });
    },
  });
  assert.equal(people.length, totalPeople);
  assert.equal(reads, totalPeople);
  assert.ok(calls < 100);
  assert.equal(largest, 20);
  assert.equal(peak, 27);
});

test('layers config files and snapshots in order, then applies CLI overrides', async (t) => {
  const dir = await workspace(t);
  const baseConfig = join(dir, 'base.json');
  const overlay = join(dir, 'overlay.json');
  const previous = join(dir, 'previous.json');
  await writeFile(baseConfig, JSON.stringify({
    snapshot: { ...setup.snapshot, directory: 'base-output' }, network: { concurrency: 4 },
  }));
  const old = state(1, []);
  const { config } = old;
  config.network.concurrency = 6;
  config.snapshot.directory = join(dir, 'snapshot-output');
  config.report.directory = join(dir, 'report-output');
  await writeFile(previous, JSON.stringify({ ...old, people: [...old.people.values()], config }));
  await writeFile(overlay, JSON.stringify({
    network: { batchConcurrency: 2 }, snapshot: { name: 'layered-{timestamp}.json' },
    auth: { tokenEnv: 'LAYER_TOKEN' },
  }));
  const paths = [];
  const options = {
    now: () => time(2),
    env: { LAYER_TOKEN: 'fixture' },
    print: (path) => paths.push(path),
    fetcher: asBatch((_url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      return json(_url.endsWith('/directReports?$select=id,displayName,jobTitle,department,mail') ? { value: [] } : user(1));
    }),
  };
  await main([
    'collect', '--set=network.concurrency=25', '--config', baseConfig,
    '--from', previous, `--config=${overlay}`, '--set', 'report.groupChanges=false',
    '--set', 'network.concurrency=27',
  ], options);
  const snapshot = JSON.parse(await readFile(paths[0], 'utf8'));
  assert.equal(paths[0], join(dir, 'snapshot-output', 'layered-2026-01-02T00-00-00-000Z.json'));
  assert.deepEqual(snapshot.config.network, { concurrency: 27, batchConcurrency: 2 });
  assert.equal(snapshot.config.report.groupChanges, false);
  assert.equal(snapshot.config.auth.tokenEnv, 'LAYER_TOKEN');

  await main(['compare', previous, paths[0], '--from', previous, '--config', overlay,
    '--set', 'report.format=ascii'], { ...options, fetcher: fetchDisabled });
  assert.match(paths[1], /report-output[\\/]org-report-.*\.txt$/);
  await assert.rejects(main(['collect', '--config', baseConfig, '--set', 'network.concurrency=41'], {
    fetcher: fetchDisabled,
  }), /network.concurrency must be an integer from 1 to 40/);
});

test('rejects the old flat and output config keys', () => {
  for (const key of ['tenantId', 'rootUserId', 'output', 'groupChanges', 'graphConcurrency', 'graphBatchConcurrency']) {
    assert.throws(() => normalizeConfig({ ...setup, [key]: {} }, tmpdir()),
      { message: `Unknown setting in config: ${key}` });
  }
});

test('a free worker keeps consuming children while a sibling batch or retry waits', { timeout: 2000 }, async () => {
  const makeJob = (url) => ({ url: `/${url}`, kind: 'test' });
  const logs = [];
  const sends = [];
  let releaseSlow;
  let releaseRetry;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  const retry = new Promise((resolve) => { releaseRetry = resolve; });
  const consumed = [];
  await runGraphQueue(makeJob('root'), (job, body, enqueue) => {
    consumed.push(job.url);
    if (job.url === '/root') {
      for (let i = 0; i < 20; i++) enqueue(makeJob(i === 0 ? 'slow' : `filler-${i}`));
      enqueue(makeJob('fast'));
      enqueue(makeJob('throttled'));
    }
    if (job.url === '/fast') enqueue(makeJob('child'));
    if (job.url === '/child') {
      releaseSlow();
      releaseRetry();
    }
  }, {
    workers: 2, logicalLimit: 40, headers: { Authorization: 'Bearer fake-token' },
    log: (line) => logs.push(JSON.parse(line.slice('Graph queue '.length))),
    wait: (ms) => { assert.equal(ms, 3000); return retry; },
    fetcher: async (_url, options) => {
      const { requests } = JSON.parse(options.body);
      sends.push(requests.map(({ url }) => url));
      const attempt = sends.length;
      if (requests[0].url === '/slow') await slow;
      return json({ responses: requests.map(({ id, url }) => url === '/throttled' && attempt === 3
        ? { id, status: 429, headers: { 'Retry-After': '3' } }
        : { id, status: 200, body: {} }).reverse() });
    },
  });
  assert.deepEqual(sends.slice(2), [['/fast', '/throttled'], ['/child'], ['/throttled']]);
  assert.ok(consumed.indexOf('/child') < consumed.indexOf('/slow'));
  assert.equal(consumed.filter((url) => url === '/throttled').length, 1);
  assert.equal(logs.find(({ event }) => event === 'retry-scheduled').delayMs, 3000);
  assert.equal(logs.at(-1).retries, 1);
  assert.equal(logs.at(-1).completed, 24);
  assert.doesNotMatch(JSON.stringify(logs), /fake-token|\/throttled/);
});

test('retries an outer throttle but rejects an incomplete batch response', async () => {
  const waits = [];
  const sent = [];
  const consumed = [];
  const trace = [];
  await assert.rejects(runGraphQueue({ url: '/root', kind: 'test' }, (job, _body, enqueue) => {
    consumed.push(job.url);
    enqueue({ url: '/child', kind: 'test' });
  }, {
    workers: 1, logicalLimit: 20, headers: {},
    log: (line) => trace.push(JSON.parse(line.slice('Graph queue '.length))),
    wait: (ms) => waits.push(ms),
    fetcher: (_url, options) => {
      const { requests } = JSON.parse(options.body);
      sent.push(requests);
      if (sent.length === 1) return json({}, { status: 429, headers: { 'Retry-After': '2' } });
      if (sent.length === 2) return json({ responses: [{ id: requests[0].id, status: 200, body: {} }] });
      return json({ responses: [] });
    },
  }), /invalid, missing, or duplicate subresponses/);
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(consumed, ['/root']);
  assert.equal(trace.at(-1).event, 'abort');
  assert.equal(trace.at(-1).batch, 3);
});

test('Retry-After distinguishes HTTP dates and seconds from malformed numeric values', () => {
  assert.equal(retryDelay('1.5', 2), 2000);
  assert.equal(retryDelay('1, 2', 3), 4000);
  assert.equal(retryDelay('1', 2), 1000);
  assert.equal(retryDelay('Wed, 01 Jan 2003 00:00:00 GMT', 2), 0);
  assert.throws(() => retryDelay('121', 1), /more than two minutes/);
});
