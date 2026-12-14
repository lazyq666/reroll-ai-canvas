// Values are Ed25519 SPKI public keys in PEM format. Keep old keys during a rotation.
// A reserved slot cannot verify a release until its public key ships in the app.
export const TRUSTED_UPDATE_PUBLIC_KEYS = Object.freeze({
  'prod-2026-12': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEA1Mdr+BpCDpbhTVUQheYGxwRxhSlSmroVG3d7j3XAJSo=',
    '-----END PUBLIC KEY-----',
    '',
  ].join('\n'),
});

export function trustedUpdateKeys(isPackaged, env = process.env) {
  if (isPackaged !== false || (env.NODE_ENV !== 'test' && !env.NODE_TEST_CONTEXT)
      || !env.REROLL_DESKTOP_UPDATE_PUBLIC_KEY_JSON) return TRUSTED_UPDATE_PUBLIC_KEYS;
  try {
    const keys = JSON.parse(env.REROLL_DESKTOP_UPDATE_PUBLIC_KEY_JSON);
    if (keys && typeof keys === 'object' && !Array.isArray(keys)) return Object.freeze(keys);
  } catch {}
  return TRUSTED_UPDATE_PUBLIC_KEYS;
}
