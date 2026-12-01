/**
 * withTabletKiosk
 * ---------------------------------------------------------------------------
 * Keeps the tablet display awake (FLAG_KEEP_SCREEN_ON) in MainActivity.kt
 * and preserves the dark #0a0a0a native splash background across prebuilds.
 */
const { AndroidConfig, withAndroidColors, withMainActivity } = require("expo/config-plugins");

module.exports = function withTabletKiosk(config) {
  config = withMainActivity(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes("import android.view.WindowManager")) {
      contents = contents.replace(
        "import android.os.Bundle",
        "import android.os.Bundle\nimport android.view.WindowManager"
      );
    }
    if (!contents.includes("FLAG_KEEP_SCREEN_ON")) {
      contents = contents.replace(
        "super.onCreate(null)",
        "super.onCreate(null)\n    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)"
      );
    }
    cfg.modResults.contents = contents;
    return cfg;
  });

  config = withAndroidColors(config, (cfg) => {
    cfg.modResults = AndroidConfig.Colors.assignColorValue(cfg.modResults, {
      name: "splashscreen_background",
      value: "#0a0a0a",
    });
    return cfg;
  });

  return config;
};
