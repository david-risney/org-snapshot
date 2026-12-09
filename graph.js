import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isId } from './config.js';
import { graphOrigin as origin, retryable, retryDelay, runGraphQueue } from './graph-batch.js';

const properties = ['displayName', 'jobTitle', 'department'];
export const userObjectType = '#microsoft.graph.user';
export const isNonPersonReportType = (type) =>
  type === '#microsoft.graph.orgContact' || type === '#microsoft.graph.agentUser';
export const personFields = Object.freeze(properties);
const select = ['id', ...properties, 'mail'].join(',');
const email = (entry) => typeof entry.mail === 'string' && entry.mail.trim() ? entry.mail.trim() : null;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const automaticPersonLimit = 2000;
const loginOrigin = 'https://login.microsoftonline.com';
const exec = promisify(execFile);

async function request(url, options, fetcher, label, wait) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new Error(`${label}: request failed or timed out.`);
    }
    if (response.ok) {
      try {
        return await response.json();
      } catch {
        throw new Error(`${label}: invalid JSON response.`);
      }
    }
    if (attempt >= 3 || !retryable(response.status)) {
      const error = new Error(`${label}: HTTP ${response.status}. Check authorization and directory access.`);
      error.status = response.status;
      throw error;
    }
    const ms = retryDelay(response.headers.get('retry-after'), attempt + 1);
    await response.body?.cancel();
    await wait(ms);
  }
}

function requiredEnv(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set the ${name} environment variable before collecting.`);
  return value;
}

async function resolveTenant(ref, fetcher, wait) {
  if (isId(ref)) return ref.toLowerCase();
  const metadata = await request(`${loginOrigin}/${ref}/v2.0/.well-known/openid-configuration`,
    {}, fetcher, 'Entra tenant-domain lookup', wait);
  const id = typeof metadata?.issuer === 'string' && metadata.issuer.startsWith(`${loginOrigin}/`)
    && metadata.issuer.endsWith('/v2.0') && metadata.issuer.slice(loginOrigin.length + 1, -5);
  if (!isId(id)) throw new Error('Entra tenant-domain lookup did not return a tenant UUID.');
  return id.toLowerCase();
}

class AzureCliAuthError extends Error {}

async function authorize(auth, tenantId, env, fetcher, wait, log, inferredTenant) {
  if (auth.mode === 'auto') {
    let token;
    try {
      token = await azureCliToken(tenantId, env);
    } catch (error) {
      if (!(error instanceof AzureCliAuthError)) throw error;
      if (inferredTenant) {
        throw new Error(`${error.message} To use an environment token instead, set snapshot.tenantId and ${auth.tokenEnv}.`);
      }
      log?.(`Auth auto: ${error.message}`);
      token = env[auth.tokenEnv]?.trim();
      if (!token) throw new Error(`Automatic authentication failed. ${error.message} Alternatively, set ${auth.tokenEnv} to a Microsoft Graph token.`);
      log?.(`Auth auto: using accessToken from ${auth.tokenEnv}.`);
      return token;
    }
    log?.('Auth auto: using azureCli.');
    return token;
  }
  if (auth.mode === 'accessToken') return requiredEnv(env, auth.tokenEnv);
  if (auth.mode === 'azureCli') return azureCliToken(tenantId, env);
  const clientId = auth.clientId ?? requiredEnv(env, auth.clientIdEnv);
  if (!isId(clientId)) throw new Error(`Set ${auth.clientIdEnv} to the Entra application (client) UUID.`);
  const token = await request(`${loginOrigin}/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: requiredEnv(env, auth.clientSecretEnv),
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  }, fetcher, 'Graph token acquisition', wait);
  if (typeof token?.access_token !== 'string' || !token.access_token) {
    throw new Error('Token response is missing an access token.');
  }
  return token.access_token;
}

async function runAzureCli(args, env, operation, failure) {
  // Windows Azure CLI ships as az.cmd. The only variable argument is the resolved tenant UUID.
  const windows = process.platform === 'win32';
  const program = windows ? 'cmd.exe' : 'az';
  try {
    const { stdout } = await exec(program, windows ? ['/d', '/c', 'az', ...args] : args, {
      env: windows ? { ...env, NoDefaultCurrentDirectoryInExePath: '1' } : env,
      timeout: 60_000, maxBuffer: 256 * 1024, windowsHide: true,
    });
    return stdout.trim();
  } catch (error) {
    // Do not surface CLI output or the exception: either can include token material.
    throw new AzureCliAuthError(`${error.killed ? `Azure CLI timed out trying to ${operation}.` : `Azure CLI could not ${operation}.`} ${failure}`);
  }
}

async function azureCliTenant(env) {
  const guidance = 'Ensure az is installed and signed in (az login --allow-no-subscriptions), or set snapshot.tenantId explicitly.';
  const tenant = await runAzureCli(['account', 'show', '--query', 'tenantId', '--output', 'tsv', '--only-show-errors'],
    env, 'read the active tenant', guidance);
  if (!isId(tenant)) throw new AzureCliAuthError(`Azure CLI did not return an active tenant UUID. ${guidance}`);
  return tenant.toLowerCase();
}

async function azureCliToken(tenantId, env) {
  const guidance = `Ensure az is installed, then run az login --tenant ${tenantId} --allow-no-subscriptions. Check that your tenant permits Graph access from Azure CLI.`;
  const token = await runAzureCli(['account', 'get-access-token', '--tenant', tenantId, '--resource-type', 'ms-graph',
    '--query', 'accessToken', '--output', 'tsv', '--only-show-errors'], env, 'get a Microsoft Graph token', guidance);
  if (!/^[a-z0-9._~+/-]+=*$/i.test(token)) {
    throw new AzureCliAuthError('Azure CLI did not return a usable Microsoft Graph token.');
  }
  return token;
}

function normalizePerson(raw, managerId) {
  if (raw?.['@odata.type'] !== undefined && raw['@odata.type'] !== userObjectType) {
    throw new Error('Graph returned a non-user object for a user profile.');
  }
  if (!isId(raw?.id) || typeof raw.displayName !== 'string' || !raw.displayName.trim()
      || !properties.every((field) => Object.hasOwn(raw, field)
        && (raw[field] === null || typeof raw[field] === 'string'))) {
    throw new Error('Graph user is missing readable profile fields. Check Graph user-read permissions.');
  }
  return {
    id: raw.id.toLowerCase(), managerId, type: userObjectType,
    ...Object.fromEntries(properties.map((field) => [field, raw[field]])),
    email: email(raw),
  };
}

const teamLabel = (person) => person.department?.trim().replace(/\s+/g, ' ').toLowerCase() ?? '';
const describe = (person) => `${JSON.stringify(person.displayName)} (${person.id}), department=${JSON.stringify(person.department)}`;

function sharedPrefix(a, b) {
  const right = [...b];
  const prefix = [];
  for (const ch of a) {
    if (ch !== right[prefix.length]) break;
    prefix.push(ch);
  }
  return prefix.join('').trimEnd();
}

async function discoverRoot(get, log) {
  let root = normalizePerson(await get(
    `${origin}/v1.0/me?$select=${select}`, 'Graph signed-in user lookup',
  ), null);
  let prefix = teamLabel(root);
  log(`Org discovery start: ${describe(root)}`);
  if ([...prefix].length <= 3) throw new Error('Starting department must be longer than 3 characters. Set snapshot.rootUserId to choose the scope explicitly.');
  const seen = new Set([root.id]);
  for (;;) {
    let raw;
    try {
      raw = await get(`${origin}/v1.0/users/${root.id}/manager?$select=${select}`, 'Graph manager lookup');
    } catch (error) {
      if (error.status !== 404) throw error;
      log(`Org discovery stopped: no manager found above ${describe(root)}.`);
      throw new Error('No department boundary was found before the top of the manager chain. Set snapshot.rootUserId to choose the scope explicitly.');
    }
    if (raw?.['@odata.type'] === '#microsoft.graph.orgContact') {
      throw new Error('Cannot infer a root through an organizational contact. Set snapshot.rootUserId explicitly.');
    }
    const candidate = normalizePerson(raw, null);
    if (seen.has(candidate.id)) throw new Error('Graph returned a cycle in the manager chain.');
    const label = teamLabel(candidate);
    if (!label) {
      log(`Org discovery stopped: ${describe(candidate)} has no department label.`);
      throw new Error('A manager is missing a department label. Set snapshot.rootUserId explicitly.');
    }
    const common = sharedPrefix(prefix, label);
    const length = [...common].length;
    log(`Org discovery ${length > 3 ? 'accept' : 'stop at'}: ${describe(candidate)}; shared prefix ${JSON.stringify(common)} (${length} characters).`);
    if (length <= 3) {
      log(`Org discovery selected: ${describe(root)}`);
      return root;
    }
    prefix = common;
    seen.add(candidate.id);
    root = candidate;
  }
}

export async function collectPeople(config, {
  fetcher = fetch, env = process.env, wait, log, onProgress, onStatus,
} = {}) {
  const tenantRef = config.snapshot.tenantId;
  const tenantId = tenantRef ? await resolveTenant(tenantRef, fetcher, wait ?? sleep) : await azureCliTenant(env);
  if (!tenantRef) log?.('Using the active Azure CLI tenant; set snapshot.tenantId to pin it.');
  onStatus?.('Authenticating');
  const token = await authorize(config.auth, tenantId, env, fetcher, wait ?? sleep, log, !tenantRef);
  const options = { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } };
  const get = (url, label) => request(url, options, fetcher, label, wait ?? sleep);
  const lookup = async (ref) => {
    let raw;
    if (isId(ref) || /^[^\s@]+@[^\s@]+$/u.test(ref)) {
      raw = await get(`${origin}/v1.0/users/${encodeURIComponent(ref)}?$select=${select}`, 'Graph root user lookup');
    } else {
      const query = new URLSearchParams({
        $select: select, $top: '2', $filter: `displayName eq '${ref.replaceAll("'", "''")}'`,
      });
      const result = await get(`${origin}/v1.0/users?${query}`, 'Graph root display-name lookup');
      if (!Array.isArray(result?.value)) throw new Error('Graph root display-name lookup returned an invalid response.');
      if (result.value.length > 1 || result['@odata.nextLink']) {
        throw new Error('Root display name is ambiguous. Use the exact sign-in name (UPN) or UUID.');
      }
      if (!result.value.length) throw new Error('Root display name was not found. Use the exact sign-in name (UPN) or UUID.');
      [raw] = result.value;
    }
    const person = normalizePerson(raw, null);
    if (isId(ref) && person.id !== ref.toLowerCase()) throw new Error('Graph returned a different user than requested.');
    return person;
  };
  const { rootUserId } = config.snapshot;
  onStatus?.('Locating org root');
  const root = rootUserId ? await lookup(rootUserId) : await discoverRoot(get, log ?? (() => {}));
  if (rootUserId) log?.(`Org root pinned by configuration: ${describe(root)}`);
  const people = [root];
  const directoryObjects = [];
  const known = new Set([root.id]);
  let discoveredUsers = 1;
  function reports(id) {
    const path = `/v1.0/users/${id}/directReports`;
    const url = `${origin}${path}?$select=${select}`;
    return reportPage(id, 1, url, new Set());
  }
  function reportPage(managerId, page, next, pages) {
    const path = `/v1.0/users/${managerId}/directReports`;
    let url;
    try {
      url = new URL(next);
    } catch {
      throw new Error('Graph returned an invalid pagination URL.');
    }
    if (url.origin !== origin || url.username || url.password || url.hash
        || url.pathname.toLowerCase() !== path.toLowerCase() || pages.has(url.href)) {
      throw new Error('Graph returned an unexpected or repeated pagination URL.');
    }
    pages.add(url.href);
    return { kind: 'direct-reports', url: url.pathname.slice('/v1.0'.length) + url.search,
      managerId, page, pages };
  }
  function consume(job, body, enqueue) {
    const save = (person) => {
      people.push(person);
      enqueue(reports(person.id));
    };
    if (job.kind === 'user-profile') {
      const person = normalizePerson(body, job.managerId);
      if (person.id !== job.id) throw new Error('Graph returned a different user than requested.');
      save(person);
      return;
    }
    if (!Array.isArray(body?.value)) throw new Error('Graph direct-reports page is missing its value array.');
    for (const entry of body.value) {
      const type = entry?.['@odata.type'];
      const nonPerson = isNonPersonReportType(type);
      if (!nonPerson && type !== undefined && type !== userObjectType) {
        const label = typeof type === 'string' && /^#microsoft\.graph\.[a-zA-Z][a-zA-Z0-9.]{0,63}$/.test(type)
          ? `: ${type}` : '';
        throw new Error(`Graph reported an unexpected directory object type${label}.`);
      }
      if (!isId(entry?.id)) throw new Error('Graph returned a direct report without a valid ID.');
      const id = entry.id.toLowerCase();
      if (known.has(id)) throw new Error('A directory object appeared twice during collection; retry after directory changes settle.');
      if (!rootUserId && known.size >= automaticPersonLimit) {
        throw new Error(`Inferred subtree exceeds ${automaticPersonLimit} directory objects. Set snapshot.rootUserId explicitly after checking the intended scope.`);
      }
      known.add(id);
      if (nonPerson) {
        directoryObjects.push({
          id, managerId: job.managerId, type,
          ...Object.fromEntries(properties.map((field) => [field, typeof entry[field] === 'string' ? entry[field] : null])),
          email: email(entry),
        });
        log?.(`Recorded non-person direct report (${type}) without traversing its reports.`);
        continue;
      }
      discoveredUsers++;
      if (properties.every((field) => Object.hasOwn(entry, field)) && entry.displayName !== null) {
        save(normalizePerson(entry, job.managerId));
      } else {
        enqueue({ kind: 'user-profile', url: `/users/${id}?$select=${select}`, id, managerId: job.managerId });
      }
    }
    const next = body['@odata.nextLink'];
    if (next !== undefined) {
      if (typeof next !== 'string' || !next) throw new Error('Graph returned an invalid pagination link.');
      enqueue(reportPage(job.managerId, job.page + 1, next, job.pages));
    }
  }
  onStatus?.('Collecting reports');
  await runGraphQueue(reports(root.id), consume, {
    fetcher, headers: options.headers, logicalLimit: config.network.concurrency,
    workers: config.network.batchConcurrency, wait, log,
    onProgress: onProgress && ((queue) => onProgress({
      ...queue, discoveredUsers,
    })),
  });
  const byId = (a, b) => a.id.localeCompare(b.id);
  return { tenantId, rootUserId: root.id, people: people.sort(byId), directoryObjects: directoryObjects.sort(byId) };
}
