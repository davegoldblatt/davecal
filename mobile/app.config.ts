import type { ConfigContext, ExpoConfig } from "expo/config";

const nodeEnv = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env;

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: "davecal",
  slug: "davecal",
  scheme: "davecal",
  version: nodeEnv?.DAVECAL_RELEASE_VERSION?.trim() || "0.5.0",
  orientation: "default",
  userInterfaceStyle: "automatic",
  extra: {
    ...config.extra,
    iosSimulatorBootProbe: nodeEnv?.DAVECAL_IOS_BOOT_PROBE === "1",
  },
  ios: {
    bundleIdentifier: "com.davegoldblatt.davecal.ios",
    supportsTablet: true,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  plugins: [
    [
      "expo-notifications",
      {
        enableRemoteNotifications: false,
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    "expo-web-browser",
  ],
});
