import {
  deleteProviderProfile,
  deleteProviderSecret,
  saveProviderProfile,
  saveProviderSecret,
} from "../api";
import type { ProviderProfileRecord } from "../types";

export async function saveProviderProfileAndSecret(params: {
  profileId: string;
  provider: string;
  baseUrl: string | null;
  secretRef: string | null;
  isLocal: boolean;
  newApiKey: string;
  previousProfile: ProviderProfileRecord | null;
}): Promise<{ savedNewKey: boolean }> {
  const {
    profileId,
    provider,
    baseUrl,
    secretRef,
    isLocal,
    newApiKey,
    previousProfile,
  } = params;
  const trimmedKey = newApiKey.trim();
  const hasNewKey = Boolean(!isLocal && trimmedKey && secretRef);

  await saveProviderProfile(profileId, {
    provider,
    base_url: baseUrl,
    secret_ref: secretRef,
  });

  if (hasNewKey && secretRef) {
    try {
      await saveProviderSecret(secretRef, trimmedKey);
    } catch (err) {
      // Roll back profile change so a saved base_url is never paired with a stale/failed key save.
      try {
        if (previousProfile) {
          await saveProviderProfile(profileId, {
            provider: previousProfile.provider,
            base_url: previousProfile.base_url || null,
            secret_ref: previousProfile.secret_ref ?? null,
          });
        } else {
          await deleteProviderProfile(profileId);
        }
      } catch {
        // best-effort rollback; surface original secret save error
      }
      throw err;
    }
  }

  return { savedNewKey: hasNewKey };
}

export async function deleteProviderProfileAndSecret(
  profile: ProviderProfileRecord
): Promise<void> {
  const errors: string[] = [];
  if (profile.secret_ref) {
    try {
      await deleteProviderSecret(profile.secret_ref);
    } catch (err) {
      errors.push(
        `Failed to remove stored secret (${profile.secret_ref}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
  await deleteProviderProfile(profile.id);
  if (errors.length > 0) {
    throw new Error(errors.join(" "));
  }
}
