// EVAL emulations for the memory KV fake, keyed by the sha256 of the exact
// script text the module sends. Each is a line-by-line port of the Lua it
// names; a changed script no longer matches its hash and the fake refuses it
// (`kv-unknown-script`), so an emulation can never drift silently.
//
// Seam gap (input for Phase 8 wave 1/B, the `KvPort`): `approvals` and
// `identity` keep their atomicity in Lua sent through `Redis.eval`. A store
// that runs on any `KvPort` needs the port to offer the primitives these
// scripts implement (a compare-and-set of one key with side writes, a
// multi-key conditional create), or the modules keep a Valkey-only adapter.

const KEY = (n) => String(n);

/** ValkeyApprovalStore.ts `CREATE`: take the requester's slot and write the record, unless another id holds the slot. */
function approvalCreate(s, [record, slot, pending], [json, recordTtl, id, slotTtl, score, seen]) {
  const cur = s.get(slot);
  if (cur !== null && cur !== seen) return 0;
  s.set(record, json, 'PX', recordTtl);
  s.set(slot, id, 'PX', slotTtl);
  s.zadd(pending, score, id);
  return 1;
}

/** ValkeyApprovalStore.ts `SWAP`: compare-and-set of the raw record; queue and slot follow. */
function approvalSwap(s, [record, slot, pending, expired], [raw, next, ttl, id, leavesQueue, final, slotTtl, expiredUndecided]) {
  if (s.get(record) !== raw) return 0;
  s.set(record, next, 'PX', ttl);
  if (leavesQueue === '1') s.zrem(pending, id);
  if (expiredUndecided === '1') s.hset(expired, id, next);
  if (s.get(slot) === id) {
    if (final === '1') s.del(slot);
    else if (slotTtl !== '') s.pexpire(slot, slotTtl);
  }
  return 1;
}

/** LinuxIdentityStore.ts `ALLOCATE`: record, tombstone and counter together or not at all. */
function identityAllocate(s, [record, nextKey], [tombstone, uidPrefix, floor, ceiling, last, json, fixedFlag]) {
  const cur = s.get(record);
  if (cur !== null) return ['existing', cur];
  const fixed = fixedFlag === '1';
  let n = Number(floor);
  if (!fixed) {
    const raw = s.get(nextKey);
    const nx = raw === null || raw === '' ? NaN : Number(raw);
    if (!Number.isNaN(nx) && nx > n) n = nx;
    while (s.exists(uidPrefix + KEY(n)) === 1) n++;
  } else {
    const holder = s.get(uidPrefix + KEY(n));
    if (holder !== null && holder !== tombstone) return ['taken', holder];
  }
  if (n > Number(last)) return ['exhausted', KEY(n)];
  if (n > Number(ceiling)) return ['retry', KEY(n)];
  const id = KEY(n);
  const rec = json.replaceAll('"__UID__"', id);
  s.set(uidPrefix + id, tombstone);
  s.set(record, rec);
  if (!fixed) s.set(nextKey, KEY(n + 1));
  return ['ok', rec];
}

/** LinuxIdentityStore.ts `SET_IF_UNCHANGED`: compare-and-set of one key. */
function setIfUnchanged(s, [key], [expected, next]) {
  if (s.get(key) === expected) { s.set(key, next); return 1; }
  return 0;
}

export const APPROVAL_SCRIPTS = {
  '18216f04b64e432c1e75989cf861322559d944c6473c28b23b08d7cdda734d85': approvalCreate,
  ef644df3593321ececd9f4d6db3ef9f250f047311303617b1e36f981ef636fc5: approvalSwap,
};

export const IDENTITY_SCRIPTS = {
  d5a2eafbd3d9a12f1730e25462caf92bdab215e685d0022b9b271070a86b2fc3: identityAllocate,
  fa6a35137913c46d7b695017e36b22a9ad5aee42dce41ec5f185aa5e4280fe37: setIfUnchanged,
};
