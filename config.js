import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const defaultAuthMode = 'auto';
export const defaultOutputDirectory = 'org-snapshot-output';

export const isId = (value) => typeof value === 'string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
export const isTime = (value) => typeof value === 'string'
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const isEnvName = (value) => typeof value === 'string' && /^[a-z_][a-z0-9_]*$/i.test(value);
export const isTenantDomain = (value) => typeof value === 'string' && value.length <= 253
  && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value);
const isUserRef = (value) => typeof value === 'string' && !!value.trim() && value.length <= 256
  && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);

function keys(object, allowed, path) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    throw new Error(`${path} must be an object.`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new Error(`Unknown setting in ${path}: ${key}`);
  }
}

export function renderName(template, values, extension) {
  if (typeof template !== 'string' || !template.includes('{timestamp}')) {
    throw new Error(`The ${extension} filename template must include {timestamp}.`);
  }
  const name = template.replace(/\{([a-z]+)\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Unknown filename placeholder: {${key}}`);
    return values[key];
  });
  if (!/^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(name) || !name.endsWith(extension)
      || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(name)) {
    throw new Error(`Expected a portable ${extension} filename, not a path.`);
  }
  return name;
}

const groupKeys = {
  auth: ['mode', 'tokenEnv', 'clientId', 'clientIdEnv', 'clientSecretEnv'],
  snapshot: ['tenantId', 'rootUserId', 'directory', 'name'],
  report: ['directory', 'name', 'format', 'groupChanges'],
  network: ['concurrency', 'batchConcurrency'],
};

export function configLayer(input, baseDir) {
  keys(input, Object.keys(groupKeys), 'config');
  const layer = { ...input };
  for (const [name, allowed] of Object.entries(groupKeys)) {
    if (Object.hasOwn(layer, name)) keys(layer[name], allowed, name);
  }
  for (const name of ['snapshot', 'report']) {
    const directory = layer[name]?.directory;
    if (baseDir && typeof directory === 'string' && directory.trim() && !directory.includes('\0')) {
      layer[name] = { ...layer[name], directory: resolve(baseDir, directory) };
    }
  }
  return layer;
}

export function mergeConfig(base, layer) {
  const result = { ...base, ...layer };
  for (const name of Object.keys(groupKeys)) {
    if (Object.hasOwn(layer, name)) {
      const resetAuth = name === 'auth' && layer.auth.mode !== undefined
        && layer.auth.mode !== (base.auth?.mode ?? defaultAuthMode);
      result[name] = { ...(resetAuth ? {} : base[name]), ...layer[name] };
    }
  }
  return result;
}

export function configOverride(setting) {
  const match = /^([a-zA-Z]+)\.([a-zA-Z]+)=([\s\S]*)$/.exec(setting);
  if (!match) throw new Error('Use --set path=value.');
  const [, group, field, raw] = match;
  const path = `${group}.${field}`;
  if (!Object.hasOwn(groupKeys, group) || !groupKeys[group].includes(field)) {
    throw new Error(`Unknown configuration setting: ${path}`);
  }
  let value = raw;
  if (group === 'network') {
    if (!/^\d+$/.test(raw)) throw new Error(`${path} must be an integer.`);
    value = Number(raw);
  } else if (path === 'report.groupChanges') {
    if (raw !== 'true' && raw !== 'false') throw new Error(`${path} must be true or false.`);
    value = raw === 'true';
  } else if ((path === 'snapshot.rootUserId' || path === 'snapshot.tenantId') && raw === 'null') {
    value = null;
  }
  return { [group]: { [field]: value } };
}

export function outputDirectory(directory, group, baseDir) {
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error(`${group}.directory must be a nonempty path.`);
  }
  if (!baseDir && !isAbsolute(directory)) throw new Error(`${group}.directory must be absolute in a snapshot.`);
  return resolve(baseDir ?? directory, directory);
}

export function normalizeConfig(input, baseDir) {
  input = configLayer(input, baseDir);
  const { tenantId = null, rootUserId, name: snapshotName = 'org-snapshot-{timestamp}.json',
    directory: snapshotDirectory = defaultOutputDirectory } = input.snapshot ?? {};
  const { groupChanges = true, name: reportName = 'org-report-{timestamp}.md', format = 'auto',
    directory: reportDirectory = defaultOutputDirectory } = input.report ?? {};
  const { concurrency = 20, batchConcurrency = 1 } = input.network ?? {};
  if (tenantId !== null && !isId(tenantId) && !isTenantDomain(tenantId)) throw new Error('snapshot.tenantId must be a UUID, tenant domain, or null.');
  if (rootUserId != null && !isUserRef(rootUserId)) throw new Error('snapshot.rootUserId must be a UUID, sign-in name, display name, or null.');
  if (typeof groupChanges !== 'boolean') throw new Error('report.groupChanges must be boolean.');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 40) {
    throw new Error('network.concurrency must be an integer from 1 to 40.');
  }
  if (![1, 2].includes(batchConcurrency)) throw new Error('network.batchConcurrency must be 1 or 2.');
  const auth = input.auth ?? {};
  const mode = auth.mode === undefined ? defaultAuthMode : auth.mode;
  let normalizedAuth;
  if (mode === 'auto' || mode === 'accessToken') {
    keys(auth, ['mode', 'tokenEnv'], `${mode} auth`);
    const { tokenEnv = 'ORG_SNAPSHOT_GRAPH_TOKEN' } = auth;
    if (!isEnvName(tokenEnv)) throw new Error('auth.tokenEnv must be an environment variable name.');
    normalizedAuth = { mode, tokenEnv };
  } else if (auth.mode === 'azureCli') {
    keys(auth, ['mode'], 'azureCli auth');
    normalizedAuth = { mode: auth.mode };
  } else if (auth.mode === 'clientCredentials') {
    keys(auth, ['mode', 'clientId', 'clientIdEnv', 'clientSecretEnv'], 'clientCredentials auth');
    if (!rootUserId) throw new Error('clientCredentials requires snapshot.rootUserId; automatic discovery needs a delegated work token.');
    const { clientId, clientIdEnv, clientSecretEnv = 'ORG_SNAPSHOT_CLIENT_SECRET' } = auth;
    if ((clientId !== undefined && !isId(clientId)) || (clientIdEnv !== undefined && !isEnvName(clientIdEnv))
      || !isEnvName(clientSecretEnv)) {
      throw new Error('Use a UUID for auth.clientId and environment variable names for auth.clientIdEnv and auth.clientSecretEnv.');
    }
    normalizedAuth = { mode: auth.mode, ...(clientId ? { clientId: clientId.toLowerCase() }
      : { clientIdEnv: clientIdEnv ?? 'ORG_SNAPSHOT_CLIENT_ID' }), clientSecretEnv };
  } else {
    throw new Error('auth.mode must be auto, accessToken, azureCli, or clientCredentials.');
  }
  if (tenantId === null && (mode === 'accessToken' || mode === 'clientCredentials')) {
    throw new Error(`${mode} requires snapshot.tenantId.`);
  }
  const stamp = '2000-01-01T00-00-00-000Z';
  const reportFormat = normalizeFormat(format);
  renderName(snapshotName, { timestamp: stamp }, '.json');
  renderReportName(reportName, { timestamp: stamp, from: stamp, to: stamp }, reportFormat);
  return {
    auth: normalizedAuth,
    snapshot: { tenantId: tenantId?.toLowerCase() ?? null,
      ...(rootUserId ? { rootUserId: isId(rootUserId) ? rootUserId.toLowerCase() : rootUserId.trim() } : {}),
      directory: outputDirectory(snapshotDirectory, 'snapshot', baseDir), name: snapshotName },
    report: { directory: outputDirectory(reportDirectory, 'report', baseDir), name: reportName,
      format: reportFormat, groupChanges },
    network: { concurrency, batchConcurrency },
  };
}

export function normalizeFormat(value) {
  if (value === 'markdown') return 'md';
  if (['auto', 'md', 'ansi', 'ascii', 'json'].includes(value)) return value;
  throw new Error('Output format must be auto, ansi, ascii, md (markdown), or json.');
}

export function resolveReportFormat(format = 'auto') {
  const normalized = normalizeFormat(format);
  return normalized === 'auto' ? 'md' : normalized;
}

export function renderReportName(template, values, format) {
  if (typeof template !== 'string' || !/\.(md|ansi|txt|json)$/.test(template)) {
    throw new Error('The report filename template must end in .md, .ansi, .txt, or .json.');
  }
  const extension = { md: '.md', ansi: '.ansi', ascii: '.txt', json: '.json' }[resolveReportFormat(format)];
  return renderName(template.replace(/\.(md|ansi|txt|json)$/, extension), values, extension);
}

export async function readJson(path) {
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`Invalid JSON in ${path}.`);
  }
}

export const fileStamp = (time) => time.replace(/[:.]/g, '-');

export async function publish(directory, name, data) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const temp = join(directory, `.org-snapshot-${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
    // Link a completed file into place atomically without replacing an existing artifact.
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
  return path;
}
