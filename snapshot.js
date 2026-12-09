import { isId, isTime, normalizeConfig } from './config.js';
import { isNonPersonReportType, personFields, userObjectType } from './graph.js';

function profileFields(raw) {
  return {
    ...Object.fromEntries(personFields.map((field) => [field, raw[field]])),
    ...(raw.email !== undefined ? { email: raw.email } : {}),
  };
}

const validEmail = (value) => value === undefined || value === null || typeof value === 'string';

export function validateSnapshot(state, source) {
  const fail = (reason) => { throw new Error(`Invalid snapshot ${source}: ${reason}.`); };
  if (state?.schemaVersion !== 1 || state.status !== 'complete'
      || typeof state.toolVersion !== 'string' || !state.toolVersion.trim()
      || !isTime(state.startedAt) || !isTime(state.capturedAt) || state.startedAt > state.capturedAt) {
    fail('expected a complete version 1 snapshot with valid capture timestamps and tool version');
  }
  let config;
  try {
    config = normalizeConfig(state.config);
  } catch (error) {
    fail(error.message);
  }
  const { tenantId, rootUserId } = config.snapshot;
  if (!isId(tenantId) || !isId(rootUserId)) fail('snapshot.tenantId and snapshot.rootUserId must contain resolved UUIDs');
  if (!Array.isArray(state.people)) fail('missing people array');
  const people = new Map();
  const children = new Map();
  for (const raw of state.people) {
    if (!isId(raw?.id) || !(raw.managerId === null || isId(raw.managerId))
        || (raw.type !== undefined && raw.type !== userObjectType)
        || typeof raw.displayName !== 'string' || !raw.displayName.trim()
        || !validEmail(raw.email)
        || !personFields.every((field) => raw[field] === null || typeof raw[field] === 'string')) {
      fail('invalid person entry');
    }
    const id = raw.id.toLowerCase();
    const managerId = raw.managerId?.toLowerCase() ?? null;
    if (people.has(id) || (managerId === null) !== (id === rootUserId)) {
      fail('duplicate person or invalid root');
    }
    people.set(id, { id, managerId, type: userObjectType, ...profileFields(raw) });
    if (managerId !== null) {
      if (!children.has(managerId)) children.set(managerId, []);
      children.get(managerId).push(id);
    }
  }
  if (!people.has(rootUserId)) fail('root missing from people array');
  const tree = [rootUserId];
  for (const person of tree) {
    for (const child of children.get(person) ?? []) tree.push(child);
  }
  if (tree.length !== people.size) fail('disconnected reporting relationships or cycle');
  const rawObjects = state.directoryObjects === undefined ? [] : state.directoryObjects;
  if (!Array.isArray(rawObjects)) fail('invalid directoryObjects array');
  const objectIds = new Set();
  const directoryObjects = rawObjects.map((raw) => {
    if (!isId(raw?.id) || !isId(raw.managerId) || !isNonPersonReportType(raw.type)
        || !validEmail(raw.email)
        || !personFields.every((field) => raw[field] === null || typeof raw[field] === 'string')) {
      fail('invalid directory object entry');
    }
    const id = raw.id.toLowerCase();
    const managerId = raw.managerId.toLowerCase();
    if (people.has(id) || objectIds.has(id) || !people.has(managerId)) {
      fail('duplicate directory object or manager missing from people array');
    }
    objectIds.add(id);
    return { id, managerId, type: raw.type, ...profileFields(raw) };
  });
  return { ...state, config, people, children,
    ...(state.directoryObjects !== undefined ? { directoryObjects } : {}) };
}
