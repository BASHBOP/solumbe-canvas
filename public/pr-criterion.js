// Only a standalone publishing instruction authorizes an automatic GitHub handoff.
/** @param {string} criterion */
export function requestsDraftPr(criterion) {
  return /^(?:please\s+)?(?:open|create)\s+(?:(?:a|the)\s+)?(?:draft\s+)?(?:pr|pull request)[.!]?$/i.test(criterion.trim());
}
