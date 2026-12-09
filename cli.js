#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileStamp, InvalidJsonError, outputDirectory, publish, readJson } from './artifact-files.js';
import { compareSnapshots, renderReport } from './compare.js';
import {
  configLayer, configOverride, defaultOutputDirectory, mergeConfig, normalizeConfig, normalizeFormat, renderName, renderReportName,
} from './config.js';
import { collectPeople } from './graph.js';
import { validateSnapshot } from './snapshot.js';
import { renderAnsiTable } from './terminal-report.js';
import { startCollectProgress } from './terminal-progress.js';

const { version } = await readJson(new URL('./package.json', import.meta.url));
const formatList = 'auto|ansi|ascii|md|json';
const layers = '[--config FILE | --from SNAPSHOT]... [--set path=value]...';
const defaultFile = 'org-snapshot.config.json';
const layerNote = 'Repeat --config and --from in order; later sources win. Repeat --set path=value to override those sources.';
const helpUsage = (command = '') => `org-snapshot${command ? ` ${command}` : ''} [-h | --help] [--format ${formatList}]`;
const compareOptions = `${layers} [--atomic] [--format ${formatList}]`;
const commands = {
  collect: {
    usage: [`org-snapshot collect ${layers} [-v | --verbose]`, helpUsage('collect')],
    notes: [
      'Capture a reporting subtree from Microsoft Graph and print the JSON snapshot path.',
      `Without explicit sources, collect reads ${defaultFile} if present. With auto or azureCli auth, an unset tenant uses the active Azure CLI tenant.`,
      layerNote,
      'Use --verbose to show root selection and Graph request diagnostics.',
      'Interactive collection shows the current phase, queue size, and people found instead of verbose logs.',
      'See org-snapshot config -h for configuration keys and defaults.',
    ],
  },
  compare: {
    usage: [
      `org-snapshot compare BEFORE.json AFTER.json ${compareOptions}`,
      `org-snapshot compare [FOLDER] ${compareOptions}`,
      helpUsage('compare'),
    ],
    notes: [
      "Compare two snapshots offline and print the report path. The newer snapshot's config is the baseline.",
      `With a folder or no paths, compare uses the latest two distinct capture times. With no paths, it uses snapshot.directory from the config or falls back to ${defaultOutputDirectory} in the working directory.`,
      layerNote,
      'Use --atomic to show individual changes without grouping. Use --format to set the report format.',
      'See org-snapshot config -h for configuration keys and defaults.',
    ],
  },
  config: {
    usage: [`org-snapshot config ${layers}`, helpUsage('config')],
    notes: [
      'Print the effective configuration as JSON, including defaults, without authenticating or contacting Graph.',
      `Without explicit sources, config reads ${defaultFile} if present. Tenant discovery happens only during collect.`,
      layerNote,
    ],
    configuration: {
      'snapshot.tenantId': 'Microsoft Entra tenant domain or UUID. Examples: example.com or 11111111-1111-4111-8111-111111111111. Omit or set to null to use the active Azure CLI tenant with auto or azureCli auth; required otherwise.',
      'snapshot.rootUserId': 'User sign-in name (UPN), exact unique display name, or user object UUID. Examples: alex@example.com, "Alex Taylor", or 22222222-2222-4222-8222-222222222222. Omit or set to null for automatic discovery; required with clientCredentials.',
      'snapshot.directory': 'Snapshot directory (default: org-snapshot-output beside the first config file, or in the working directory without one).',
      'snapshot.name': 'JSON filename template (default: org-snapshot-{timestamp}.json).',
      'auth.mode': 'auto (default: try Azure CLI, then an environment token), azureCli, accessToken, or clientCredentials.',
      'auth.tokenEnv': 'Graph token environment variable for auto fallback or accessToken (default: ORG_SNAPSHOT_GRAPH_TOKEN).',
      'auth.clientId': 'Entra application (client) UUID for clientCredentials; overrides auth.clientIdEnv. Example: 33333333-3333-4333-8333-333333333333.',
      'auth.clientIdEnv': 'Name of the environment variable holding the application UUID for clientCredentials (default: ORG_SNAPSHOT_CLIENT_ID). Example: MY_ORG_APP_ID.',
      'auth.clientSecretEnv': 'Secret environment variable for clientCredentials (default: ORG_SNAPSHOT_CLIENT_SECRET).',
      'report.directory': 'Report directory (default: org-snapshot-output beside the first config file, or in the working directory without one).',
      'report.name': 'Filename template (default: org-report-{timestamp}.md). Suffix follows format; {from} and {to} are also supported.',
      'report.format': 'auto (default: Markdown), ansi, ascii, md (alias markdown), or json. See compare --format.',
      'report.groupChanges': 'true (default) or false. See compare --atomic to disable grouping.',
      'network.concurrency': 'Maximum Graph reads in flight across batches (1-40; default: 20).',
      'network.batchConcurrency': 'Maximum Graph batches in flight (1 or 2; default: 1).',
    },
  },
};
const overview = {
  usage: [commands.collect.usage[0], ...commands.compare.usage.slice(0, 2), commands.config.usage[0],
    '', helpUsage(), 'org-snapshot --version'],
  notes: [
    'For command-specific help, run org-snapshot collect -h, org-snapshot compare -h, or org-snapshot config -h.',
    'collect: Capture a reporting subtree as a JSON snapshot.',
    'compare: Compare two snapshots offline and write a change report.',
    'config: Print the effective configuration as JSON, including defaults.',
    'Help format defaults to auto: ANSI in a terminal, plain text when piped or redirected.',
  ],
};

const cyan = '\x1b[38;2;100;220;255m';
const gold = '\x1b[38;2;255;202;87m';
const green = '\x1b[38;2;179;243;109m';
const lavender = '\x1b[38;2;223;166;255m';

function paintUsage(line, normal) {
  return line.replace(/--[\w-]+|-\w\b|\b(?:org-snapshot|collect|compare|config)\b|\b(?:FILE|FOLDER|SNAPSHOT|BEFORE\.json|AFTER\.json|path=value|auto\|ansi\|ascii\|md\|json)\b/g,
    (token) => `${token.startsWith('-') ? gold : /^(org-snapshot|collect|compare|config)$/.test(token) ? cyan : green}${token}${normal}`);
}

function renderHelp(command, format = 'auto', isTTY) {
  format = normalizeFormat(format);
  if (format === 'auto') format = isTTY ? 'ansi' : 'ascii';
  const help = { name: 'org-snapshot', version, ...(command ? { command, ...commands[command] } : overview) };
  if (format === 'json') return JSON.stringify(help, null, 2);
  const title = `${help.name}${command ? ` ${command}` : ''} ${version}`;
  const settings = Object.entries(help.configuration ?? {});
  if (format === 'md') {
    return [`# ${title}`, '', '## Usage', ...help.usage.map((line) => line ? `- \`${line}\`` : ''),
      '', ...help.notes,
      ...(settings.length ? ['', '## Configuration (use dotted paths with `--set`)',
        ...settings.map(([key, value]) => `- \`${key}\`: ${value}`)] : [])].join('\n');
  }
  if (format === 'ansi') {
    const columns = process.stdout.columns;
    return [
      `\x1b[1m${cyan}${help.name}${command ? ` ${lavender}${command}` : ''} ${green}${version}\x1b[0m`,
      renderAnsiTable('Usage', help.usage.map((line) => [line]), columns, { paint: [paintUsage], hangingIndent: 2 }),
      help.notes.join('\n'),
      ...(settings.length ? [renderAnsiTable('Configuration', settings, columns, { paint: [(line) => cyan + line] }),
        'Use dotted paths with --set.'] : []),
    ].join('\n\n');
  }
  return [title, '', 'Usage:', ...help.usage.map((line) => line ? `  ${line}` : ''),
    '', ...help.notes,
    ...(settings.length ? ['', 'Configuration (use dotted paths with --set):',
      ...settings.map(([key, value]) => `  ${key}\n    ${value}`)] : [])].join('\n');
}

async function readConfigLayers(tokens, implicitFile) {
  const options = tokens.filter(({ kind }) => kind === 'option');
  const sources = options.filter(({ name }) => name === 'config' || name === 'from');
  if (!sources.length && implicitFile) sources.push({ name: 'config', value: implicitFile, optional: true });
  const layers = [];
  for (const { name, value, optional } of sources) {
    const path = resolve(value);
    const layer = name === 'from' ? (await loadState(path)).config : await readJson(path).then(
      (data) => configLayer(data, dirname(path)),
      (error) => { if (optional && error.code === 'ENOENT') return {}; throw error; },
    );
    layers.push({ layer, implicit: optional === true });
  }
  for (const { name, value } of options) {
    if (name === 'set') layers.push({ layer: configLayer(configOverride(value), process.cwd()) });
    if (name === 'format') layers.push({ layer: { report: { format: value } } });
    if (name === 'atomic') layers.push({ layer: { report: { groupChanges: false } } });
  }
  const first = sources[0];
  const baseDir = first?.name === 'config' ? dirname(resolve(first.value)) : process.cwd();
  return { layers, baseDir };
}

function applyConfigLayers(layers, baseline = {}) {
  return layers.reduce((merged, { layer }) => mergeConfig(merged, layer), baseline);
}

async function resolveConfig(tokens, implicitFile) {
  const { layers, baseDir } = await readConfigLayers(tokens, implicitFile);
  return normalizeConfig(applyConfigLayers(layers), baseDir);
}

async function loadState(path) {
  return validateSnapshot(await readJson(path), path);
}

async function latestSnapshots(folder, log) {
  const entries = (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const latest = [];
  for (const entry of entries) {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.json') continue;
    const path = join(folder, entry.name);
    let raw;
    try {
      raw = await readJson(path);
    } catch (error) {
      if (!(error instanceof InvalidJsonError)) throw error;
      log(`org-snapshot: Skipping malformed JSON file: ${path}`);
      continue;
    }
    if (raw?.status !== 'complete' || (!Object.hasOwn(raw, 'config') && !Object.hasOwn(raw, 'people'))) continue;
    const snapshot = validateSnapshot(raw, path);
    if (latest.some(({ capturedAt }) => capturedAt === snapshot.capturedAt)) continue;
    latest.push(snapshot);
    latest.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    if (latest.length > 2) latest.shift();
  }
  if (latest.length < 2) {
    throw new Error(`Need at least two complete snapshots with different capture times in ${folder}; found ${latest.length} distinct capture ${latest.length === 1 ? 'time' : 'times'}. Run collect again to create a new snapshot.`);
  }
  return latest;
}

export async function main(args, {
  now = () => new Date().toISOString(), fetcher, env, wait, print = console.log, log = console.error,
  isTTY = process.stdout.isTTY, stderr = process.stderr,
} = {}) {
  const [command, ...tail] = args;
  if (!command) return print(renderHelp(undefined, undefined, isTTY));
  if (command === '--version' && !tail.length) return print(version);
  const commandMode = Object.hasOwn(commands, command);
  if (!commandMode && !command.startsWith('-')) throw new Error('Expected collect, compare, or config. See --help.');
  const { values, positionals, tokens } = parseArgs({
    args: commandMode ? tail : args,
    allowPositionals: commandMode,
    tokens: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      format: { type: 'string' },
      ...(commandMode ? {
        config: { type: 'string', multiple: true },
        from: { type: 'string', multiple: true },
        set: { type: 'string', multiple: true },
        ...(command === 'collect'
          ? { verbose: { type: 'boolean', short: 'v' } }
          : command === 'compare' ? { atomic: { type: 'boolean' } } : {}),
      } : {}),
    },
  });
  if (values.help) return print(renderHelp(commandMode ? command : undefined, values.format, isTTY));
  if (!commandMode) throw new Error('Expected collect, compare, or config. See --help.');
  if (command === 'config') {
    if (values.format !== undefined) throw new Error('Config prints JSON; use --format with config --help only.');
    if (positionals.length) throw new Error('Use config with --config FILE, --from SNAPSHOT, or --set path=value.');
    const settings = await resolveConfig(tokens, defaultFile);
    return print(JSON.stringify({
      ...settings, snapshot: { rootUserId: null, ...settings.snapshot },
    }, null, 2));
  }
  if (command === 'collect') {
    if (values.format !== undefined) throw new Error('Collection writes JSON snapshots; use --format with compare or --help.');
    if (positionals.length) throw new Error('Use collect with --config FILE, --from SNAPSHOT, or --set path=value.');
    const settings = await resolveConfig(tokens, defaultFile);
    const startedAt = now();
    const progress = stderr.isTTY && !values.verbose ? startCollectProgress(stderr) : undefined;
    let path;
    try {
      const { people, directoryObjects, rootUserId, tenantId } = await collectPeople(settings, {
        fetcher, env, wait, log: values.verbose ? log : undefined,
        onProgress: progress?.update, onStatus: progress?.setStatus,
      });
      const config = { ...settings, snapshot: { ...settings.snapshot, rootUserId, tenantId } };
      const capturedAt = now();
      const state = {
        schemaVersion: 1, toolVersion: version, status: 'complete', startedAt, capturedAt, config,
        rootSelection: settings.snapshot.rootUserId ? 'pinned' : 'departmentPrefix', people, directoryObjects,
      };
      validateSnapshot(state, 'being collected');
      const name = renderName(config.snapshot.name, { timestamp: fileStamp(capturedAt) }, '.json');
      progress?.setStatus('Writing snapshot');
      path = await publish(config.snapshot.directory, name, `${JSON.stringify(state, null, 2)}\n`);
    } finally {
      progress?.close();
    }
    return print(path);
  }

  if (positionals.length > 2) throw new Error('Use compare [FOLDER] or compare BEFORE.json AFTER.json.');
  const { layers, baseDir } = await readConfigLayers(tokens, positionals.length === 0 ? defaultFile : undefined);
  const findFolder = () => {
    const { directory = defaultOutputDirectory } = applyConfigLayers(layers).snapshot ?? {};
    return outputDirectory(directory, 'snapshot', baseDir);
  };
  const [before, after] = positionals.length === 2 ? await Promise.all(positionals.map(loadState))
    : await latestSnapshots(positionals.length ? resolve(positionals[0]) : findFolder(), log);
  const config = normalizeConfig(applyConfigLayers(layers.filter(({ implicit }) => !implicit), after.config), baseDir);
  const { format, groupChanges: grouping } = config.report;
  const changes = compareSnapshots(before, after, grouping);
  const name = renderReportName(config.report.name, {
    timestamp: fileStamp(now()), from: fileStamp(before.capturedAt), to: fileStamp(after.capturedAt),
  }, format);
  return print(await publish(config.report.directory, name, renderReport(before, after, changes, version, grouping, format)));
}

function isEntryPoint(path) {
  if (!path) return false;
  if (pathToFileURL(resolve(path)).href === import.meta.url) return true;
  try {
    return pathToFileURL(realpathSync.native(path)).href === import.meta.url;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
}

if (isEntryPoint(process.argv[1])) await run();

async function run() {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`org-snapshot: ${error.message}`);
    process.exitCode = 1;
  }
}
