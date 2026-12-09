/**
 * Plan entitlement checks so Free vs Pro feature gating is centralized and easy to adjust.
 */

export function isLocalBridgeUrl(url = '') {
  try {
    const parsed = new URL(url);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

export function getEntitlements(authState, { localDev = false } = {}) {
  const user = authState?.user || null;
  const signedIn = Boolean(authState?.token && user);
  const plan = signedIn && user.plan === 'pro' ? 'pro' : 'free';
  const unlocked = plan === 'pro' || localDev;

  return {
    signedIn,
    plan,
    maxSteps: unlocked ? 40 : 10,
    canUseAutonomousMode: unlocked,
    canUseCliTunnel: unlocked,
    canUseAllProviders: true, // BYOK supports all providers; gate advanced automation/tunnel on Pro
  };
}
