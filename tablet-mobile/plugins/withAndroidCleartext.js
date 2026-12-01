/**
 * withAndroidCleartext
 * ---------------------------------------------------------------------------
 * Adds `android:usesCleartextTraffic="true"` to the <application> element so
 * tablets on a local LAN bridge (http://192.168.x.x:3000) work in release APK.
 */
const { withAndroidManifest } = require("expo/config-plugins");

module.exports = function withAndroidCleartext(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults?.manifest;
    const application = manifest?.application?.[0];
    if (!application) {
      throw new Error(
        "withAndroidCleartext: no <application> element found in the Android manifest."
      );
    }
    application.$ = application.$ || {};
    application.$["android:usesCleartextTraffic"] = "true";
    return cfg;
  });
};
