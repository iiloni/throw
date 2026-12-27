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

- `./scripts/dev.sh android [--static] [--usb] --target <device>` installs Throw Dev; use
  `--static` for bundled code and offline testing. Host JDK 21, SDK 36 and adb are required
  (`DEVELOPMENT.md`, "Android").
- Agents name a device every time, with `--target` or `ANDROID_SERIAL`: the serial that
  `./scripts/android-device.sh start` prints. Never start an emulator in another way. Run `start`
  again for more time, and `./scripts/android-device.sh stop` when done. The owner's phone is often
  connected, so never install on it, or run `adb` against it, unless the owner asks.
- Live reload goes through `cap run`, which restarts the host's `adb` server when a query takes more
  than 5 seconds, and that disconnects wireless phones. Agents run it against an `adb` server of
  their own. A second server takes USB and paired wireless phones too, so export
  `ANDROID_ADB_SERVER_PORT=<port>`, `ADB_MDNS=0` and `ADB_MDNS_AUTO_CONNECT=0`, start it with
  `adb --one-device none start-server`, and check that `adb devices` lists only the emulator.
- `--static` doesn't use `cap run`, and doesn't wait for a device that is still starting. `start`
  returns once Android runs.
- `scripts/android-device.sh`, which picks the device and installs, is a shared file
  (`shared-files.md` here). It also starts and stops the checkout's emulator, with the rules in
  foundation's `docs/turn-queue.md`. `scripts/dev.sh` is this app's own and calls it.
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
