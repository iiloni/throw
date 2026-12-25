---
paths:
  - "apps/web/android/**"
  - "apps/web/capacitor.config.ts"
  - "apps/web/src/lib/backButton.ts"
  - "apps/web/src/lib/keyboard.ts"
  - "apps/web/src/lib/nativeReminders.ts"
  - "apps/web/src/lib/systemBars.ts"
---

# The Android app

- `./scripts/dev.sh android [--static] [--usb] [--target <id>]` installs Throw Dev; use
  `--static` for bundled code and offline testing. Host JDK 21, SDK 36 and adb are required
  (`DEVELOPMENT.md`, "Android").
- `throw` is a Java keyword, so the Android application id cannot be `org.iloni.throw`.
  The permanent application id is `org.iloni.throwtasks`; dev and preview add `.dev` and
  `.preview`, with names Throw Dev and Throw Preview.
- Catch's native KeyboardInsets plugin owns system insets and keyboard animations on Android;
  Capacitor SystemBars inset handling is disabled to avoid competing owners. Android Back
  dismisses open sheets through `lib/backButton.ts` before navigating history.
- Android WebView can drop the page's tiles while the app is in the background and then show
  only its background on return until the first touch. `MainActivity` asks for a fresh frame on
  every warm resume (`ResumeRepaint.java`); keep that in place when changing its lifecycle.
  A background memory trim handled once the window is shown again blanks it the same way, so
  `onTrimMemory` redraws the WebView then.
- Never commit signing keys. Native reminders are mapped in `docs/code/reminders.md`.
