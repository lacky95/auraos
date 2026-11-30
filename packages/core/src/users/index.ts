/**
 * The users module contract for other kernel modules (D97 A1, Phase 8 8.B). Named re-exports only.
 */
export { PROFILE_FIELDS, PROFILE_FIELD_NAMES, type ProfileFieldName, type UserProfile } from './profileRegistry.js';
export { readUserPref, type UserDataKv, userPrefsNamespace } from './userData.js';
