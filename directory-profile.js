export const userObjectType = '#microsoft.graph.user';
export const agentUserType = '#microsoft.graph.agentUser';
export const orgContactType = '#microsoft.graph.orgContact';
export const isNonPersonReportType = (type) => type === orgContactType || type === agentUserType;
export const personFields = Object.freeze(['displayName', 'jobTitle', 'department']);

export function hasProfileFields(entry) {
  return personFields.every((field) => Object.hasOwn(entry, field)
    && (entry[field] === null || typeof entry[field] === 'string'));
}

export function pickProfileFields(entry) {
  return Object.fromEntries(personFields.map((field) => [field, typeof entry[field] === 'string' ? entry[field] : null]));
}
