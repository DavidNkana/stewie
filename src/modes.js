const TEAM = 'TEAM';
const CLIENT = 'CLIENT';
const SOCIAL = 'SOCIAL';
const ADMIN = 'ADMIN';
const { isAdminNumber } = require('../personality/cast');

/**
 * Mode routing.
 *
 * Mode is decided only from trusted provider metadata. SOCIAL group routing
 * takes precedence (including the `*` all-groups setting); a private message
 * is always CLIENT or ADMIN mode based on verified sender identity.
 */
function parseInternalGroupIds(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  return String(value)
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function resolveMode({
  isGroup = false,
  chatId = '',
  senderIds = [],
  internalGroupIds = [],
  socialGroupIds = [],
  identityNumbers = {}
} = {}) {
  const ids = parseInternalGroupIds(internalGroupIds);
  const socialIds = parseInternalGroupIds(socialGroupIds);
  const adminAuthorized = isAdminNumber(senderIds, identityNumbers);

  if (!isGroup) {
    return {
      mode: adminAuthorized ? ADMIN : CLIENT,
      reason: adminAuthorized ? 'verified_admin_number' : 'private_message',
      internalGroupIds: ids,
      socialGroupIds: socialIds,
      adminAuthorized
    };
  }
  if (socialIds.includes('*') || socialIds.includes(String(chatId))) {
    return { mode: SOCIAL, reason: 'configured_social_group', internalGroupIds: ids, socialGroupIds: socialIds, adminAuthorized };
  }
  if (ids.includes(String(chatId))) {
    return { mode: TEAM, reason: 'configured_internal_group', internalGroupIds: ids, socialGroupIds: socialIds, adminAuthorized };
  }
  if (!ids.length) {
    return {
      mode: CLIENT,
      reason: 'no_internal_group_configured',
      warning: 'No internal team group id is configured; unclassified groups remain in CLIENT mode.',
      internalGroupIds: ids,
      socialGroupIds: socialIds,
      adminAuthorized
    };
  }
  return {
    mode: CLIENT,
    reason: ids.length ? 'not_internal_group' : 'no_internal_group_configured',
    warning: ids.length ? undefined : 'No internal team group id is configured; unclassified groups remain in CLIENT mode.',
    internalGroupIds: ids,
    socialGroupIds: socialIds,
    adminAuthorized
  };
}

module.exports = { TEAM, CLIENT, SOCIAL, ADMIN, resolveMode, parseInternalGroupIds };
