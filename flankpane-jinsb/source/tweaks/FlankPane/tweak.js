// FlankPane for jinsb (source tweak, v0.9.7) — floating app window on iOS 27, no jailbreak.
// A JavaScript reimplementation of Perez's FlankPane 432 (iOS 16 RootHide), following the
// native behaviour and defaults: right-edge trigger strip (76 x 12) swipes out a sidebar
// (opacity 0.4, up to 8 rows) of pinned/recent/running apps; 9:16 portrait pane on the native fixed canvas
// (short edge preserved, display reference derived, below);
// window geometry remembered per bundle; minimize = close (native .30s shrink/fade
// animation, then unhost), sidebar reopens it. No true-background minimize: writing
// backgrounded/occluded scene state rebooted the phone on device (v0.6.2-v0.6.4).
//
// Works the same in pump mode (old jinsb, script runs in the app) and resident mode,
// using the routes PullOver Pro proved on jinsb 2.1.1:
//   * gestures target an instance of a class SpringBoard already has
//     (SBCaptureHardwareButton), distinguished by recognizer name; unknown names pass
//     through to iOS's own Camera Control handling, errors never reach the original;
//   * hosting via FBScene uiPresentationManager presenter (activate/presentationView,
//     deactivate/invalidate on close), scene found by identifier or external handles;
//   * keyboard via SBKeyboardFocusTarget + keyboardFocusController defer lock,
//     invalidated on close (never lock to a null target — that ends SpringBoard),
//     and the keyboard window's layer is scaled/translated by never-ending
//     CABasicAnimations so the keyboard sits inside the pane, flush with its bottom;
//   * one SBFTouchPassThroughWindow at level 100 (native FlankPane's FPOverlay
//     level) holds trigger, sidebar and pane: above normal apps, below Control
//     Center / Notification Center / CoverSheet, so the pane never covers them.
// No valueForKey: probing, no global touch hooks, no fake handler objects.
//
// Notification banner pull-down (NotificationPullFloat, default on): hook
// SBNotificationBannerDestination appear/disappear, read the bundle id from
// the notification request's sectionIdentifier (native FPNCBundle route),
// put a transparent capture strip over the whole banner in our own
// overlay window (raised above the banner only while it is up; attaching
// pans to the banner view/superviews never received touches on device,
// v0.7.0-v0.7.2 -- the touch layer is another window/system gesture).
// Native hooks BNContentViewController _handlePan: itself, so it never
// blocks taps; our strip does cover the banner, so a tap on it performs
// the native action instead (dismiss + open the app full screen with the
// notification response), while a pull-down floats it. The strip is
// removed on banner disappear (signature match, not object identity --
// pump proxies differ per access), lock/CC/CoverSheet, or an 8s cap so
// a missed disappear can never leave level 2500 blocking top taps. Native
// commit rule -- downward-
// dominant pan released at >= 24pt -- dismisses the banner and opens that
// app in the pane. Anything unrecognised just logs; banners stay native.
// Not done in JS: camera handoff (mediaserverd), Crane containers, true
// multi-window (single pane + minimize-switch).

const VERSION = "1.6.31";
const TYPE = "com.yanchu.flankpane.openwindow";
const TARGET = "SBCaptureHardwareButton", ACTION = "_captureButtonGestureRecognizerAction:";
// Resident-only APIs (jinsb resident.js / ClipLog stay.js): newClass, onPost
// and callback exist only when the script lives in SpringBoard. Require all
// three: a false positive would drop the pump fallback clearance and cover
// the input bar, while a false negative only keeps the proven pump shift.
const RESIDENT = typeof newClass === "function" && typeof onPost === "function" &&
                 typeof callback === "function";
const MODE = RESIDENT ? "resident" : "pump";

// Pref persistence: resident.js functionsFor has NO setPref (only pump
// Script.m does), so every guarded setPref call silently did nothing on
// Perez's resident device -- added apps never saved, gear settings never
// stuck, recents/geometry too. Persist locally in NSUserDefaults
// (SpringBoard domain in resident, survives re-inject / respring) and
// mirror to setPref when the host offers it. readPref() below shadows the
// host one: local value wins, host value is the fallback; a later
// jinsb-UI edit is adopted in onPrefs (adoptHostPrefs).
const hostPref = pref;
const LOCAL_PREFS_KEY = "com.yanchu.flankpane.localPrefs";
let localPrefs = null, lastHostPrefs = {};
function loadLocalPrefs() {
  if (localPrefs) return localPrefs;
  localPrefs = {};
  quiet(() => {
    const raw = cls("NSUserDefaults").standardUserDefaults()
      .objectForKey_(LOCAL_PREFS_KEY);
    const parsed = raw && JSON.parse(String(raw));
    if (parsed && typeof parsed === "object") localPrefs = parsed;
  });
  for (const k of Object.keys(localPrefs)) lastHostPrefs[k] = hostPref(k);
  return localPrefs;
}
function saveLocalPrefs() {
  quiet(() => {
    const d = cls("NSUserDefaults").standardUserDefaults();
    d.setObject_forKey_(JSON.stringify(localPrefs || {}), LOCAL_PREFS_KEY);
    if (has(d, "synchronize")) d.synchronize();
  });
}
function readPref(key) {
  const lp = loadLocalPrefs();
  return key in lp ? lp[key] : hostPref(key);
}
function storePref(key, value) {
  loadLocalPrefs()[key] = value;
  saveLocalPrefs();
  lastHostPrefs[key] = value;
  if (typeof setPref === "function") quiet(() => setPref(key, value));
}
function adoptHostPrefs() {
  const lp = loadLocalPrefs();
  let changed = false;
  for (const k of Object.keys(lp)) {
    const host = hostPref(k);
    if (host !== undefined && host !== null &&
        String(host) !== String(lastHostPrefs[k]) &&
        String(host) !== String(lp[k])) {
      lp[k] = host; changed = true;      // edited in jinsb UI: adopt it
    }
    lastHostPrefs[k] = host;
  }
  if (changed) saveLocalPrefs();
}

let enabled = true;
let ui = null;                        // { window, scene, target, trigger, sidebar, pane, areaTop, areaBottom }
let sidebarBids = [], sidebarShown = false, sidebarToken = 0;
let hosted = null;                    // { bid, scene, presenter, view, forward, keyboard }
let openBid = null, frontApp = null;
let frame = null;                     // [x, y, w, h] of the pane
let drag = null;                      // { kind, f } while a pan is in flight
let openId = 0, made = 0, keyTop = null;
let keysLayer = null, keysFit = "", keysValues = null; // keyboard layer + fit signature/values
let pendingBid = null, unhosting = false; // open/teardown re-entry guards (respring hardening)
let lastKeyTiming = { duration: 0.25, curve: 7 }; // system keyboard timing, native-style
let updatingSettings = false;          // our own updateSettings, not the system's
let reassertToken = 0;                 // debounce for scene-settings reasserts
let sidebarRows = [], sidebarRowFrames = [], sidebarDisabled = [], triggerDrag = null, sidebarScrollY = 0;  // native rail drag-select
let paneAnimToken = 0;                 // appearance/minimize animation generation
let paneClosing = false;               // minimize animation in flight: keep-alive must not re-show
let paneAnimating = false;             // open/close motion in flight: defer non-essential main-thread work
let paneOrigin = null;                 // { bid, rect } icon rect the pane expands from / shrinks to
let keyFrameH = 0, keyEstimated = false, lastAvoid = -1;  // keyboard height (screen pt), 0 = down
let lastKeyUp = null, lastKeyH = 0;   // dedupe: switcher repeats up/down many times
let keyboardVisualGeneration = 0;     // native keyboardVisualGeneration: stale
                                      // settle timers cannot restart/snap a
                                      // newer transition (same-sig guard failed)
let keyboardShowPending = false, keyboardHidePending = false; // native pending flags
let keyDownToken = 0, lastIgnoredKeyH = 0; // layout-switch freeze only (on 0.7.9 baseline)
let keyboardFull = false, frame9 = null, kbShapeToken = 0; // typing: literal full-screen pane; frame9 = saved 9:16 frame
let kbTransitioning = false, kbHandoffFrom = null, keysFitToken = 0; // shape handoff in flight
let exactKeyWin = null, appliedShift = 0, appliedLift = 0;               // didPresent exact independent keyboard window (down check)
let notifBanner = null;               // { bid, destination, presentable, payload } while a banner is up
let pendingNotifResponse = null;      // { bid, context, url } to deliver once hosted
let notifCaptureToken = 0, notifCaptureShown = false, notifCaptureShownAt = 0; // strip generation/state
let lastLayoutSig = "";               // skip no-op layout: identity-reset sequence flashes in pump
let currentOrientation = 1;           // native FPFrontmostOrientation result (1..4)
let orientationNotification = 0;      // last SBMainWorkspace notification direction
let orientationPending = false, lastOrientationSig = "";

function safe(what, fn) { try { return fn(); } catch (e) { log("FlankPane", what + ":", String(e)); return null; } }
function quiet(fn) { try { return fn(); } catch (e) { return null; } }
const app = () => cls("UIApplication").sharedApplication();
const color = name => cls("UIColor")[name]();
function has(obj, sel) { return !!quiet(() => obj && obj.respondsToSelector_(sel)); }
function each(list, fn) {
  if (Array.isArray(list)) list.forEach(fn);
  else if (list) for (let i = 0, n = Number(list.count()); i < n; i++) fn(list.objectAtIndex_(i));
}
function windowScene() {
  const mgr = safe("windowSceneManager", () => app().windowSceneManager());
  return (mgr && quiet(() => mgr.embeddedDisplayWindowScene())) ||
         (mgr && quiet(() => mgr.activeDisplayWindowScene())) || null;
}
function screenSize() {
  const s = ui ? ui.scene : windowScene();
  const b = s ? safe("screen bounds", () => s.screen().bounds()) : null;
  if (b && b[2] > 0) return [Math.min(b[2], b[3]), Math.max(b[2], b[3])];
  return [Number(device.width) || 390, Number(device.height) || 844];
}
// ---- orientation: native FPFrontmostOrientation + FPOrientationResolve ----
// Step 1+2 of the landscape redo (Perez: direction OK, sidebar swipes out,
// desktop taps must pass through): detect direction the native way and
// relocate ONLY the trigger strip to the landscape interface's right
// edge. No root container (v1.6.19-1.6.22 root swallowed desktop touches),
// sidebar/pane geometry untouched this step. Authority order is native:
// foreground app scene settings.interfaceOrientation > windowScene >
// statusBarOrientation; a cached workspace notification never decides
// (desktop after a landscape game must read the live scene).
function validOrientation(v) { v = Number(v); return v >= 1 && v <= 4 ? v : 0; }
function readSceneOrientation(scene) {
  const settings = scene && has(scene, "settings")
    ? quiet(() => scene.settings()) : null;
  return settings && has(settings, "interfaceOrientation")
    ? validOrientation(quiet(() => settings.interfaceOrientation())) : 0;
}
function frontmostOrientation() {
  let foregroundApp = false, foreground = 0, frontBid = "";
  const front = has(app(), "_accessibilityFrontMostApplication")
    ? quiet(() => app()._accessibilityFrontMostApplication()) : null;
  const bid = front && has(front, "bundleIdentifier")
    ? quiet(() => front.bundleIdentifier()) : null;
  // Exclude the hosted lease: only the actual fullscreen app selected by
  // SpringBoard may determine the overlay direction (native comment).
  if (bid && String(bid) !== "com.apple.springboard" &&
      !(hosted && String(bid) === hosted.bid && frontApp !== String(bid))) {
    foregroundApp = true; frontBid = String(bid);
    for (const name of ["mainScene", "_mainScene", "scene"]) {
      if (has(front, name)) {
        foreground = readSceneOrientation(quiet(() => front[name]()));
        if (foreground) return { direction: foreground, reason: "foreground.scene", frontBid };
      }
    }
    // Native enumerates FBSceneManager scenesPassingTest: for a unique
    // match; blocks cannot cross the JS bridge, so use the proven
    // sceneWithIdentifier: route for the same foreground scene.
    const mgr = quiet(() => cls("FBSceneManager").sharedInstance());
    const scene = mgr && quiet(() => mgr.call("sceneWithIdentifier:",
      "sceneID:" + frontBid + "-default"));
    foreground = readSceneOrientation(scene);
    if (foreground) return { direction: foreground, reason: "foreground.uniqueScene", frontBid };
  }
  // v1.6.26: v1.6.19 (direction worked on device) also tried the
  // frontDisplayDidChange app via sceneOf; v1.6.25 dropped that route
  // and the trigger stayed portrait in a landscape game (photo) --
  // _accessibilityFrontMostApplication alone does not always yield the
  // game scene. Restore the frontApp route (sceneOf is hoisted).
  if (frontApp && String(frontApp) !== "com.apple.springboard" &&
      !(hosted && String(frontApp) === hosted.bid)) {
    foregroundApp = true; frontBid = String(frontApp);
    foreground = readSceneOrientation(sceneOf(frontBid));
    if (foreground) return { direction: foreground,
      reason: "foreground.frontApp", frontBid };
    // Scene unreadable but a fullscreen app is front and the workspace
    // just reported landscape: trust the notification only in that
    // case (never on desktop, where the cache can be stale -- native).
    if (orientationNotification >= 3)
      return { direction: orientationNotification,
        reason: "workspace.notification", frontBid };
  }
  // PullOver reference (Perez: look at Pull's landscape): Pull does
  // NOT rotate anything -- its window/slider stay portrait and
  // landscape only optionally hides the handle (hideInLandscape).
  // What is proven there is detection: SBWallpaperController is told
  // about every rotation and UIApplication.activeInterfaceOrientation
  // is read at build. Borrow only that detection (foreground app
  // only; desktop still reads the live scene, native rule), keep our
  // per-view quarter-turn so the rail/pane sit upright on the
  // landscape right edge like Perez's native photo.
  if (foregroundApp) {
    const activeDir = has(app(), "activeInterfaceOrientation")
      ? validOrientation(quiet(() => app().activeInterfaceOrientation())) : 0;
    if (activeDir) return { direction: activeDir,
      reason: "application.active", frontBid };
    if (orientationNotification)
      return { direction: orientationNotification,
        reason: "wallpaper.notification", frontBid };
  }
  const ws = ui ? ui.scene : windowScene();
  const sceneDir = ws && has(ws, "interfaceOrientation")
    ? validOrientation(quiet(() => ws.interfaceOrientation())) : 0;
  const appDir = has(app(), "statusBarOrientation")
    ? validOrientation(quiet(() => app().statusBarOrientation())) : 0;
  // FPOrientationResolve, verbatim order.
  const direction = foregroundApp && foreground ? foreground
    : sceneDir ? sceneDir : appDir;
  const reason = sceneDir
    ? (foregroundApp ? "foregroundUnknown.windowScene" : "desktop.windowScene")
    : appDir ? "application.current" : "unknown.retainViewport";
  return { direction, reason, frontBid };
}
// Landscape geometry (native FPOrientationPolicy): logical interface
// bounds swap (874x402) and each overlay view is quarter-turned on its
// own -- NO root container (v1.6.19-22 root swallowed desktop touches).
// Direction 3 quarterTurns=+1 (clockwise): logical right edge lands on
// the portrait BOTTOM edge, logical top on portrait right. Direction 4
// is the mirror. v1.6.25/26 had 3/4 swapped: Perez photo showed the
// trigger on the landscape LEFT and the rail still portrait-right.
function isLandscape() { return currentOrientation >= 3; }
function logicalSize() {
  const [sw, sh] = screenSize();
  return isLandscape() ? [sh, sw] : [sw, sh];
}
function rotationTransform() {
  return currentOrientation === 3 ? [0, 1, -1, 0, 0, 0]
       : currentOrientation === 4 ? [0, -1, 1, 0, 0, 0]
       : [1, 0, 0, 1, 0, 0];
}
function logicalToPortrait(pt) {
  const [sw, sh] = screenSize();
  if (!isLandscape()) return pt.slice();
  const dx = pt[0] - sh / 2, dy = pt[1] - sw / 2;
  return currentOrientation === 3 ? [sw / 2 - dy, sh / 2 + dx]
                                  : [sw / 2 + dy, sh / 2 - dx];
}
function portraitToLogical(pt) {
  const [sw, sh] = screenSize();
  if (!isLandscape()) return pt.slice();
  const dx = pt[0] - sw / 2, dy = pt[1] - sh / 2;
  return currentOrientation === 3 ? [sh / 2 + dy, sw / 2 - dx]
                                  : [sh / 2 - dy, sw / 2 + dx];
}
function logicalDelta(d) {   // portrait translation -> logical translation
  if (!isLandscape()) return d.slice();
  return currentOrientation === 3 ? [d[1], -d[0]] : [-d[1], d[0]];
}
function logicalRectBBox(f) {  // portrait bbox of a logical rect (rows/origin)
  if (!isLandscape()) return f.slice();
  const a = logicalToPortrait([f[0], f[1]]);
  const b = logicalToPortrait([f[0] + f[2], f[1] + f[3]]);
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]),
          Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
}
// Place a view by its LOGICAL frame: portrait is a plain frame; landscape
// sets bounds+centre+quarter-turn on the view itself (frame is undefined
// under a transform). Sidebar, pane group and panels all go through here.
function placeLogical(view, f) {
  if (!view) return;
  if (!isLandscape()) {
    view.setTransform_([1, 0, 0, 1, 0, 0]);
    view.setFrame_(f);
    return;
  }
  view.setTransform_([1, 0, 0, 1, 0, 0]);
  view.setBounds_([0, 0, f[2], f[3]]);
  view.setCenter_(logicalToPortrait([f[0] + f[2] / 2, f[1] + f[3] / 2]));
  view.setTransform_(rotationTransform());
}
function logOrientation(source) {
  const r = frontmostOrientation();
  const prevOrientation = currentOrientation;
  if (r.direction) currentOrientation = r.direction;
  const sig = currentOrientation + "|" + r.reason + "|" + r.frontBid +
              "|" + orientationNotification;
  if (sig !== lastOrientationSig) {
    lastOrientationSig = sig;
    log("FlankPane: orientation detect direction", currentOrientation,
        "reason", r.reason, "front", r.frontBid || "-",
        "notification", orientationNotification, "source", source,
        "(sidebar+pane rotate per-view, no root container)");
  }
  if (ui && ui.trigger) layoutTrigger();
  if (currentOrientation !== prevOrientation && ui) {
    // Direction flipped under a live pane/rail: re-clamp the logical
    // frame into the new interface bounds and re-place everything
    // rotated (Perez: pane opened portrait in a landscape game).
    if (frame) { frame = frameForWidth(frame[0], frame[1], frame[2]);
                 lastLayoutSig = ""; layout(); }
    if (sidebarShown) showSidebar(true);
    if (appPanelShown) showAppPanel(appSearchText, true);
    if (settingsShown) showSettingsPanel();
  }
}
function scheduleOrientation(source) {
  // Native FPSceneOrientationDidUpdate: pending-debounced, read committed
  // frontmost settings 0.1s after the system transaction.
  if (orientationPending) return;
  orientationPending = true;
  after(0.1, () => { orientationPending = false;
    try { logOrientation(source); }
    catch (e) { log("FlankPane orientation:", String(e)); } });
}
const iconCache = {};
const iconOf = bid => iconCache[bid] || (iconCache[bid] = quiet(() =>
  cls("UIImage").call("_applicationIconImageForBundleIdentifier:format:scale:", bid, 2, device.scale)));
function appName(bid) {
  const found = quiet(() => cls("SBApplicationController").sharedInstance()
    .applicationWithBundleIdentifier_(bid));
  return String((found && has(found, "displayName") && quiet(() => found.displayName())) || bid);
}

// ---- geometry memory (RememberWindowGeometry, per bundle) ----
function aspectRatio() {              // Perez's pane: strict 9:16 viewport.
  return 16 / 9;                      // strict 9:16 pane + native fixed canvas
}
function paneRatio() {                // typing: screen ratio (PullOver takeover)
  const [sw, sh] = screenSize();
  return aspectRatio();
}
function typingFrame(f) {             // Perez: typing = literal full screen
  const [sw, sh] = screenSize();      // v1.3.0 kept pane width (screen ratio
  return [0, 0, sw, sh];              // only) -- "没有变全屏" on device.
}
function frame9FromTyping(f) {        // saved 9:16 frame wins; else derive
  if (frame9) return frame9.slice();
  const [sw, sh] = screenSize();
  const w = Math.min(f[2], sw, Math.round(sh * 0.86 / aspectRatio()));
  return frameForWidth((sw - w) / 2, sh * 0.16, w);
}
// Width is authoritative: height is always w * ratio, never truncated, so the
// canvas keeps the chosen aspect exactly. Oversize shrinks proportionally.
function frameForWidth(x, y, w) {
  const [sw, sh] = logicalSize(), ratio = paneRatio();
  w = Math.min(Math.max(Math.round(w), 160), sw, Math.round(sh / ratio));
  const h = Math.round(w * ratio);
  return [Math.round(Math.min(Math.max(x, 0), sw - w)),
          Math.round(Math.min(Math.max(y, 0), sh - h)), w, h];
}
function storedFrame(bid) {
  if (readPref("remember") === false) return null;
  const all = safe("geometry read", () => JSON.parse(String(readPref("geometry") || "{}")));
  const f = all && all[isLandscape() ? bid + "@L" : bid];
  if (!Array.isArray(f) || f.length !== 4 || f.some(n => !isFinite(n))) return null;
  return frameForWidth(f[0], f[1], f[2]);   // old free-resized frames get re-ratioed
}
function saveFrame() {
  if (!openBid || !frame || readPref("remember") === false) return;
  safe("geometry save", () => {
    const all = JSON.parse(String(readPref("geometry") || "{}")) || {};
    // Geometry memory is the normal 9:16 frame, never the typing shape.
    all[isLandscape() ? openBid + "@L" : openBid] = frame
      .map(n => Math.round(n));
    storePref("geometry", JSON.stringify(all));
  });
}
function defaultFrame() {
  const [sw, sh] = logicalSize(), ratio = aspectRatio();
  const pct = Math.min(98, Math.max(40, Number(readPref("width")) || 92)) / 100;
  // Width setting is a cap: the height budget caps it too, ratio stays exact.
  // Landscape: height is the short side, so the pane nearly fills it and
  // sits at the logical right like Perez's game photo (QQ pane right).
  const w = Math.min(sw * pct, sh * (isLandscape() ? 0.94 : 0.86) / ratio);
  if (isLandscape()) {
    const f = frameForWidth(sw - w - 16, (sh - w * ratio) / 2, w);
    return f;
  }
  const f = frameForWidth((sw - w) / 2, sh * 0.16, w);
  f[1] = Math.round(Math.min(sh * 0.16, sh - f[3]));
  return f;
}

// ---- scene, hosting, keyboard (PullOver-proved routes) ----
// Hosting steps run one after another: while a script waits for SpringBoard, hooks
// firing meanwhile run inside that wait and could host twice.
const steps = [];
let busy = false;
function inTurn(step) {
  steps.push(step);
  if (busy) return;
  busy = true;
  while (steps.length) { try { steps.shift()(); } catch (e) { log("FlankPane hosting:", String(e)); } }
  busy = false;
}
function sceneOf(bid) {
  const usual = quiet(() => cls("FBSceneManager").sharedInstance()
    .call("sceneWithIdentifier:", "sceneID:" + bid + "-default"));
  if (usual && quiet(() => usual.isValid())) return usual;
  let found = null;
  safe("external handles", () => each(app().sceneManager()
    .call("externalApplicationSceneHandlesForBundleIdentifiers:", [bid]).allObjects(), handle => {
      if (found) return;
      const scene = quiet(() => handle.sceneIfExists());
      if (scene && quiet(() => scene.isValid())) found = scene;
    }));
  return found;
}
// null while the app has no process yet. Locking the keyboard to nothing ends SpringBoard.
const focusTarget = scene => quiet(() => cls("SBKeyboardFocusTarget").call("targetForFBScene:", scene));
// Keyboard, native source (FPHost/FPSceneAdapter/FPPresentation):
// FPFixedCanvas preserves the native short edge, long edge = short*16/9
// floored in system-host mode (device 402x714, never forced 414);
// scene frame = canvas at origin (0,0); displayConfiguration derived
// from UIScreen.mainScreen copyWithOverrideBounds(canvas), original
// restored on handback; presenter prepared before the settings
// transaction, activated after; FPLayoutHost bounds=canvas, centre,
// uniform scale; FPSceneSetKeyboardDock only stores the host
// preference (system owns keyboard geometry); setKeyboardVisible: is
// a bool state machine (same state returns, will picks geometry, did
// only acknowledges, didHide ignored while visible) animating the
// viewport once with the keyboard duration/curve; NO input-avoidance
// shift in native (inputAvoidanceDisabled) -- the system docks the
// keyboard to the derived canvas and the app lifts its own input.
// JS deviation forced by iOS 27 (device logs v0.9.2-v1.2.0): the
// derivation is written (pump and resident) but the keyboard system
// does not dock to it; PullOver's takeover needs a full-screen canvas.
// Perez's solution (v1.3.0): normally the native 9:16 canvas; while
// typing, switch scene/display/canvas to full screen and the pane to
// screen ratio (same width/centre), PullOver same-scale zero shift;
// real keyboard down switches back to 9:16. Layout switches change
// nothing, so the chat box cannot bounce.
function canvasGeometry() {
  const [sw, sh] = screenSize(), ratio = aspectRatio();
  // Perez: typing switches to PullOver's takeover -- full-screen canvas,
  // screen-ratio pane, same app/keyboard scale, zero shift. Keyboard
  // down switches back to the native 9:16 canvas below.
  // Native FPFixedCanvas (FPPresentation.h): preserve the NATIVE short
  // edge, relayout the long edge; FPUnified414Allowed only permits the
  // 414x736 canvas when the display short edge is >=414. JS forced 414
  // on Perez's 402-wide iPhone: canvas/display bounds wider than the
  // physical keyboard (402), so the system never docked the keyboard
  // to the derived reference (v0.9.2-v0.9.9 logs, resident included).
  // Source-faithful on this device: canvas 402x714, bounds = canvas,
  // keyboard width == canvas width. Long edge floored (native system
  // host: target.size.height = floor(height)).
  const shortEdge = Math.min(sw, sh);
  const canvasW = ratio >= 1 ? shortEdge : Math.floor(shortEdge / ratio);
  const canvasH = ratio >= 1 ? Math.floor(shortEdge * ratio) : shortEdge;
  // Native frame origin is (0,0) (FPNativeFrame, FP388FixedTarget x/y==0):
  // the derived display bounds and the scene frame share one coordinate
  // reference, which is what lets the system dock the keyboard to the
  // canvas bottom. Bottom-aligning (sceneY=sh-canvasH, <=v0.9.3) offset
  // that reference and the app never lifted its input (Douyin covered).
  // v0.6.2: scene frame width == canvas width (414), origin x = 0, exactly
  // as before the v0.5.9 width clamp. Clamping frame width to the screen
  // (402) while bounds stayed 414 shifted content left with a black bar on
  // the right (Perez photo). Frame [0,138,414,736] on device was fine.
  const sceneW = canvasW;
  return { sw, sh, canvasW, canvasH, sceneW,
           sceneX: 0,
           sceneY: 0 };
}
function keyboardGeometry() {
  const c = canvasGeometry();
  const k = frame ? frame[2] / c.canvasW : 1;
  const overlap = Math.min(keyFrameH,
    Math.max(0, c.canvasH - ((c.sh - keyFrameH) - c.sceneY)));
  // v1.3.9 (Perez photo): keyboard is the NORMAL system keyboard --
  // full width at the screen bottom, never fit/shrunk, not attached to
  // the pane (kf=1, kbBottom=sh, kbTop=sh-keyH). Pane stays 9:16; hosted content does NOT avoid/move at all (shift=0)
  // (v1.3.8's fitted-below-pane + double-counted shift pushed it off
  // the pane top with a large empty band, Perez photo).
  const paneBottom = frame ? frame[1] + frame[3] : c.sh;
  const kf = 1;
  const kbBottom = c.sh;
  const kbTop = kbBottom - keyFrameH;
  const shift = 0;  // content never moves inside the pane
  // Perez v1.4.3 photo: chat box flush with kbTop, no empty band.
  // App already lifts input inside canvas by overlap (display
  // overlap*k), so subtract it (v1.4.0 double-counted -> gap).
  // lift = (paneBottom - overlap*k) - kbTop; may be negative.
  // After lift: inputBottom - lift == kbTop exactly.
  const appLift = overlap * k;
  const inputBottom = paneBottom - appLift;
  // QQ black bottom (Perez, also native iOS 16): QQ lays its chat
  // out short of the canvas bottom, leaving a black band and its
  // input bar a bar-height above the canvas bottom. No QQ-only
  // clearance (Perez: do not keep it) -- host() forces a scene
  // relayout toggle for QQ so it recomputes against the canvas.
  const lift = keyFrameH ? inputBottom - kbTop : 0;
  return { ...c, keyH: keyFrameH, k, kf, shift, lift, overlap, appLift, inputBottom, kbTop, kbBottom,
           sceneFrame: [c.sceneX, c.sceneY, c.sceneW, c.canvasH] };
}
function sceneTargetFrame() { return keyboardGeometry().sceneFrame; }
// Native referenceOriginal/referenceWritten: save the scene's original
// displayConfiguration, write copyWithOverrideBounds(canvas) while
// hosted, restore the original when handing the scene back.
let origDisplay = null, displayOverrideLogged = false;
function applyDisplayOverride(copy, current) {
  if (!has(copy, "setDisplayConfiguration:") || typeof copy.call !== "function") return;
  // Typing shape is PullOver takeover: scene/display untouched except
  // fg/frame. A derived displayConfiguration (even with full-screen
  // bounds) is not what PullOver writes, and WeChat's input bar did
  // not lift against it -- restore the original while typing, derive
  // again back in 9:16.
  const original = quiet(() => current.displayConfiguration());
  // Native derives from UIScreen.mainScreen (systemHostMode), not from
  // the scene's own (possibly already-derived) configuration.
  const main = quiet(() => cls("UIScreen").mainScreen());
  const source = (main && has(main, "displayConfiguration") &&
                  quiet(() => main.displayConfiguration())) || original;
  if (!source || !has(source, "copyWithOverrideBounds:") || typeof source.call !== "function") return;
  if (!origDisplay) origDisplay = original || source;
  const c = canvasGeometry();
  const repl = quiet(() => source.call("copyWithOverrideBounds:", [0, 0, c.canvasW, c.canvasH]));
  if (!repl) return;
  copy.call("setDisplayConfiguration:", repl);
  if (!displayOverrideLogged) { displayOverrideLogged = true;
    log("FlankPane: display override bounds", c.canvasW + "x" + c.canvasH,
        "(mainScreen-derived, native keyboard reference)"); }
}
function restoreDisplay(copy, final) {
  if (!has(copy, "setDisplayConfiguration:")) return;
  // v1.3.4 root cause of full-screen misalignment: typing restored the
  // original display and then FORGOT it (origDisplay=null). When the
  // system later wrote the derived 9:16 displayConfiguration back
  // (keyboard presentation does), restoreDisplay had nothing to write,
  // so the app kept laying out against 402x714 display bounds inside a
  // 402x874 frame -- Douyin's video crushed, comment sheet misplaced,
  // and forceSceneRelayout re-sent the same derived bounds. Keep the
  // original for the whole host; only handback (final) forgets it.
  // Fallback: mainScreen's own configuration is the full-screen one.
  let original = origDisplay;
  if (!original) {
    const main = quiet(() => cls("UIScreen").mainScreen());
    original = main && has(main, "displayConfiguration")
      ? quiet(() => main.displayConfiguration()) : null;
  }
  if (!original) return;
  copy.call("setDisplayConfiguration:", original);
  if (final) { origDisplay = null; displayOverrideLogged = false; }
  log("FlankPane: display configuration restored");
}
// Native owned-scene check (FPHostBackground/FPDemand399): foreground
// alone is not running -- backgrounded or any deactivationReasons bit
// (switcher/app-switch sets these) pauses the hosted app even with
// fg=true and the right frame. Read all four, guarded.
function displayBoundsOk(settings) {
  // Native FPUnified414Owned: ownership requires the written reference
  // (display bounds == canvas), not just fg/frame. If the system restores
  // the full-screen displayConfiguration, keyboard docking is lost even
  // though fg/frame look ours -- treat as drift and rewrite.
  const dc = has(settings, "displayConfiguration")
    ? quiet(() => settings.displayConfiguration()) : null;
  const b = dc && has(dc, "bounds") ? quiet(() => dc.bounds()) : null;
  if (!Array.isArray(b)) return true; // unreadable: don't fight the system
  const c = canvasGeometry();
  return Math.round(b[2]) === c.canvasW && Math.round(b[3]) === c.canvasH;
}
function settingsState(settings) {
  const reasons = has(settings, "deactivationReasons")
    ? Number(quiet(() => settings.deactivationReasons())) : 0;
  return {
    fg: has(settings, "isForeground") ? !!quiet(() => settings.isForeground()) : null,
    bg: has(settings, "isBackgrounded") ? !!quiet(() => settings.isBackgrounded()) : null,
    occluded: has(settings, "isOccluded") ? !!quiet(() => settings.isOccluded()) : null,
    reasons: isFinite(reasons) ? reasons : 0,
    frame: has(settings, "frame") ? quiet(() => settings.frame()) : null,
  };
}
function setForeground(scene, value, quietLog) {
  safe("setForeground", () => {
    const current = scene.settings();
    const [sw, sh] = screenSize();
    const target = value ? sceneTargetFrame() : [0, 0, sw, sh];
    const st = settingsState(current);
    const curFg = st.fg, curFrame = st.frame, curOccluded = st.occluded;
    const frameOk = !curFrame || target.every((n, i) => Math.round(curFrame[i]) === n);
    // Handback (value=false) only needs fg/frame; hosted needs the full
    // native running state, else switcher-paused scenes look "ours".
    if (frameOk && (value
        ? curFg === true && !st.bg && !curOccluded && !st.reasons &&
          displayBoundsOk(current)
        : curFg === false)) return;
    if (value && hosted && scene === hosted.scene && !quietLog)
      log("FlankPane: scene settings drifted (fg", curFg, "bg", st.bg,
          "reasons", st.reasons, "frame",
          curFrame ? curFrame.map(n => Math.round(n)).join(",") : "?",
          "occluded", curOccluded, ") -> fg true frame " + target.join(","));
    const settings = current.mutableCopy();
    settings.setForeground_(!!value);
    if (value) {
      if (has(settings, "setBackgrounded:")) settings.setBackgrounded_(false);
      if (has(settings, "setOccluded:")) settings.setOccluded_(false);
      if (has(settings, "setDeactivationReasons:")) settings.setDeactivationReasons_(0);
    }
    // Handing back (value=false): only fg=false + full-screen frame.
    // Never write backgrounded/occluded state ourselves -- the v0.6.2
    // true-background minimize did that and the phone rebooted (Perez).
    if (has(settings, "setFrame:")) settings.setFrame_(target);
    if (value) applyDisplayOverride(settings, current); else restoreDisplay(settings, true);
    updatingSettings = true;
    try { scene.call("updateSettings:withTransitionContext:", settings, null); }
    finally { updatingSettings = false; }
  });
}
// Force one scene-settings transaction even when values already match:
// Douyin's comment sheet kept laying out against the 9:16 canvas height
// after the typing switch (video crushed to a thumbnail, comment/input
// full width) because the app never relaid out for the full-screen
// frame. Re-sending the final frame/display at handoff settle makes
// the app recompute against the real canvas height.
function forceSceneRelayout(toggle) {
  if (!hosted) return;
  safe("force scene relayout", () => {
    const current = hosted.scene.settings();
    const settings = current.mutableCopy();
    settings.setForeground_(true);
    if (has(settings, "setBackgrounded:")) settings.setBackgrounded_(false);
    if (has(settings, "setOccluded:")) settings.setOccluded_(false);
    if (has(settings, "setDeactivationReasons:")) settings.setDeactivationReasons_(0);
    const target = sceneTargetFrame();
    if (has(settings, "setFrame:")) settings.setFrame_(target);
    applyDisplayOverride(settings, current);
    updatingSettings = true;
    try {
      // Log evidence (v1.3.3, Douyin/WeChat): every geometry value was
      // already exact (pane/canvas 402x874, scale 1, display restored)
      // yet the page stayed misaligned. Re-sending IDENTICAL settings
      // is diffed away by FBScene -- the app never receives a relayout
      // transaction, so a sheet laid out against the 714 canvas keeps
      // that layout inside the 874 frame. Toggle height by 1pt first,
      // then send the exact final frame: two real transactions, final
      // geometry exact, app recomputes against the real canvas.
      // BUT the toggle must run BEFORE the keyboard presents (callers
      // pre-switch before orig): v1.3.5 toggled at handoff settle,
      // after WeChat had computed its input lift against the full
      // frame, and the 873->874 scene resize made it drop that lift
      // (chat box covered again, no new keyboard frame follows to
      // recompute). Settle therefore re-sends exact settings only --
      // diffed away, disturbing nothing.
      if (toggle) {
        const nudge = target.slice(); nudge[3] = Math.max(1, target[3] - 1);
        const first = settings.mutableCopy();
        if (has(first, "setFrame:")) first.setFrame_(nudge);
        hosted.scene.call("updateSettings:withTransitionContext:", first, null);
        if (has(settings, "setFrame:")) settings.setFrame_(target);
      }
      hosted.scene.call("updateSettings:withTransitionContext:", settings, null);
    } finally { updatingSettings = false; }
    log("FlankPane: scene relayout forced frame", target.join(","),
        toggle ? "(1pt toggle)" : "(exact, settle)");
  });
}
// The system resets the hosted scene's frame/foreground and the presentation
// view's geometry when the background scene changes (another app opened and
// closed, home, switcher) and after resizes. Reassert everything we own:
// scene settings (written only when drifted), view attachment/bounds/transform
// via layout(), keyboard lock + fit. Quiet when nothing drifted.
function reassert(reason, quietLog) {
  if (!hosted || !frame || !ui) return;
  if (paneAnimating && (reason === "keep-alive" || reason === "open")) return; // main-thread scene/view churn mid-motion = stutter
  safe("reassert " + reason, () => {
    setForeground(hosted.scene, true, quietLog);
    if (hosted.view) {
      if (!quiet(() => hosted.view.superview())) {
        log("FlankPane: reassert (" + reason + "): presentation view detached, re-attaching");
        ui.pane.addSubview_(hosted.view);
        lastLayoutSig = "";   // re-attached view needs one real layout
        raiseAreas();
      }
      if (quiet(() => hosted.scene.contentState()) === 2 &&
          Number(quiet(() => hosted.view.alpha())) < 1)
        hosted.view.call("setAlpha:", 1);
    }
    layout();
    if (!hosted.keyboard) lockKeyboard(); else fitKeyboard();
  });
}
function reassertSoon(reason) {
  const token = ++reassertToken;
  after(0.1, () => { if (token === reassertToken) reassert(reason); });
}
function keyboardWindow() {
  const focus = quiet(() => app().keyboardFocusController());
  const input = focus && has(focus, "inputUISceneController") &&
                quiet(() => focus.inputUISceneController());
  return input ? quiet(() => input.hostingWindow()) : null;
}
// The keyboard is an INDEPENDENT scene/window (PullOver: "iOS draws the
// keyboard in a window of its own over the whole screen"), presented by
// SBInputUISceneController -- not part of the hosted app scene. Focus lock
// routes it to the hosted scene; the window itself is left exactly as
// the system presents it (normal full-width bottom keyboard).
const KEY_PATHS = ["transform.scale", "transform.translation.x", "transform.translation.y"];
function fitKeyboard(win, sync, force) {
  // Perez: normal system keyboard, full width at screen bottom. Never
  // scale/translate its layer; only clear any fit animations left by
  // older versions so it renders exactly as the system presents it.
  if (!hosted || !frame) return;
  win = win || keyboardWindow();
  if (!win) return;
  const layer = quiet(() => win.layer());
  if (!layer) return;
  if (!force && keysFit === "normal" && keysLayer === layer) return;
  keysFit = "normal"; keysValues = [1, 0, 0]; keysLayer = layer;
  KEY_PATHS.forEach(path => safe("keyboard normal",
    () => layer.call("removeAnimationForKey:", "flankpane." + path)));
  log("FlankPane: keyboard normal full-width bottom (no fit)");
}
function unfitKeyboard() {
  if (hosted) { fitKeyboard(null, null, true); return; } // PullOver: reopened in meantime
  if (!keysLayer) return;
  const layer = keysLayer; keysLayer = null; keysFit = ""; keysValues = null;
  KEY_PATHS.forEach(path => safe("keyboard unfit",
    () => layer.call("removeAnimationForKey:", "flankpane." + path)));
  log("FlankPane: keyboard unfitted");
}
function exactKeyboardVisible() {
  // Only the EXACT window from didPresent counts. v1.2.1's false restore
  // came from inputUISceneController.hostingWindow() lookup going stale
  // while the keyboard was still on screen; the exact window's own
  // hidden/alpha/frame state is the dismissal signal for present-only
  // apps that never send switcher/arbiter down.
  const win = exactKeyWin;
  if (!win) return null;              // unknown, not "gone"
  const hidden = has(win, "isHidden") ? quiet(() => win.isHidden())
    : has(win, "hidden") ? quiet(() => win.hidden()) : null;
  if (hidden === true) return false;
  const alpha = has(win, "alpha") ? Number(quiet(() => win.alpha())) : NaN;
  if (isFinite(alpha) && alpha <= 0.01) return false;
  const f = parseFrame(quiet(() => win.frame()));
  const [, sh] = screenSize();
  if (f && f[3] > 0 && f[1] >= sh - 1) return false;   // slid off bottom
  return true;
}
function lockKeyboard() {
  if (!hosted || hosted.keyboard) return;
  const target = focusTarget(hosted.scene);
  const focus = quiet(() => app().keyboardFocusController());
  if (!target || !focus || !has(focus, "deferFromSBWindowScene:toTarget:lockReason:")) {
    log("FlankPane: keyboard: no focus target yet for", hosted.bid);
    return;
  }
  const lock = safe("keyboard lock", () => focus.call("deferFromSBWindowScene:toTarget:lockReason:",
    ui.scene, target, cls("SBKeyboardFocusLockReason").transientOverlayOwningKeyboard()));
  if (lock) {
    hosted.keyboard = lock;
    if (typeof whenGone === "function") whenGone(lock, "invalidate", 0);
    log("FlankPane: keyboard locked to", hosted.bid);
    fitKeyboard();
    after(1, () => { if (hosted && hosted.keyboard) fitKeyboard(null, null, true); }); // PullOver: focus moves later
  }
}
function endKeyboard() {
  // PullOver: release the lock only; unhost unfits after 0.4s so the
  // keyboard slides away still scaled instead of snapping full-size.
  if (!hosted || !hosted.keyboard) return;
  const lock = hosted.keyboard; hosted.keyboard = null;   // once only, re-entry safe
  safe("keyboard unlock", () => lock.invalidate());
  log("FlankPane: keyboard lock released");
}
// Keyboard state must not survive minimize(=close)/reopen: a stale lastKeyUp
// (keyboard was up when the pane closed, down event arrived while unhosted)
// deduped the next genuine up, so the second tap showed no keyboard.
function resetKeyboardState() {
  lastKeyUp = null; lastKeyH = 0; lastAvoid = -1;
  keyboardShowPending = false; keyboardHidePending = false;
  keyboardVisualGeneration++;          // invalidate any pending settle timer
  keyDownToken++; lastIgnoredKeyH = 0;
  keyboardFull = false; frame9 = null; kbShapeToken++; kbTransitioning = false; kbHandoffFrom = null; keysFitToken++; appliedShift = 0; appliedLift = 0;
  keyFrameH = 0; keyEstimated = false; keyTop = null; exactKeyWin = null;
}
function host(bid, scene) {
  if (hosted) { log("FlankPane: host skipped, already hosting", hosted.bid); return false; }
  log("FlankPane: host begin", bid);
  const forward = !(has(scene.settings(), "isForeground") && scene.settings().isForeground());
  // Native order (FPSceneAdapter): FPPrepareSystemHost creates the
  // presenter BEFORE the settings transaction, FPActivatePreparedPresenter
  // activates only after initial settings are accepted. JS used to write
  // settings first, then create+activate -- the presenter/keyboard scene
  // association was established against the old display reference.
  const presenter = quiet(() => scene.uiPresentationManager()
    .call("createPresenterWithIdentifier:", "com.yanchu.flankpane." + ++made));
  log("FlankPane: host step presenter", presenter ? "created (prepared)" : "none");
  if (!presenter) return false;
  if (forward) { log("FlankPane: host step setForeground", sceneTargetFrame().join(",")); setForeground(scene, true); log("FlankPane: host step foreground done"); }
  hosted = { bid, scene, presenter, forward, view: null, keyboard: null };
  if (!safe("presenter activate", () => { presenter.activate(); return true; })) {
    unhost(); return false;
  }
  log("FlankPane: host step activated");
  const view = hosted.view = quiet(() => presenter.presentationView());
  log("FlankPane: host step view", view ? "ok" : "none");
  if (!view) { unhost(); return false; }
  if (has(view, "setCurrentPresentationContext:")) safe("presentation context", () => {
    const context = presenter.presentationContext().mutableCopy();
    context.call("setAppearanceStyle:", 2);                  // live content, not a snapshot
    context.call("setBackgroundColorWhileNotHosting:", color("clearColor"));
    context.call("setBackgroundColorWhileHosting:", color("clearColor"));
    view.call("setCurrentPresentationContext:", context);
  });
  // App's own launch image/animation (Perez): hosted view visible
  // from the start so the scene's launch screen shows, no icon cover
  // and no alpha-0 wait for first frame.
  view.call("setAlpha:", 1);
  safe("hosted clip", () => {
    view.setClipsToBounds_(true);
    view.layer().setCornerRadius_(
      Math.min(60, Math.max(0, Number(readPref("cornerRadius")) || 32)));
  });
  ui.pane.addSubview_(view);
  log("FlankPane: host step layout");
  lastLayoutSig = ""; layout(); raiseAreas();
  log("FlankPane: host step layout done");
  const h = hosted;
  after(0.08, () => reveal(h, 0.08));
  // Defer keyboard-focus lock past the opening motion: focus/scene
  // churn on the main thread mid-expand is a visible frame drop, and
  // no input can be tapped usefully in the first .25s anyway.
  const hl = hosted;
  after(0.25, () => { if (hosted === hl) { lockKeyboard(); log("FlankPane: host step lock done (deferred)"); } });
  pendingBid = null;
  log("FlankPane: hosted", bid, "via presenter");
  const hh = hosted;
  after(0.68, () => { if (hosted === hh) reassert("open"); }); // after .58s opening
  if (pendingNotifResponse && pendingNotifResponse.bid === bid)
    after(0.65, () => { try { submitNotifResponse(); }
                        catch (e) { log("FlankPane notif submit:", String(e)); } });
  return true;
}
function reveal(h, waited) {          // black until first frame; contentState 2 = ready
  if (h !== hosted || !h.view) return;
  if (waited < 1.5 && quiet(() => h.scene.contentState()) !== 2) {
    after(0.05, () => reveal(h, waited + 0.05)); return; // 20Hz poll: 33Hz contentState churn competed with opening frames
  }
  h.view.call("setAlpha:", 1);
  log("FlankPane: first frame revealed (app launch image, no icon cover)", h.bid);
}
function unhost() {
  if (unhosting) { log("FlankPane: unhost skipped (already tearing down)"); return; }
  if (!hosted) { unfitKeyboard(); return; }
  unhosting = true;
  try {
    const h = hosted; lastLayoutSig = "";
    log("FlankPane: unhost begin", h.bid);
    endKeyboard();                    // release lock once (PullOver)
    if (enabled) after(0.4, unfitKeyboard); else unfitKeyboard();
    hosted = null;                    // hooks re-entering during teardown see no host
    if (h.view) safe("remove hosted view", () => h.view.removeFromSuperview());
    safe("presenter deactivate", () => h.presenter.deactivate());
    log("FlankPane: presenter deactivated", h.bid);
    safe("presenter invalidate", () => h.presenter.invalidate());
    log("FlankPane: presenter invalidated", h.bid);
    log("FlankPane: unhost step scene settings restore", h.bid);
    if (h.forward && h.bid !== frontApp && quiet(() => h.scene.isValid()))
      setForeground(h.scene, false);
    else if (quiet(() => h.scene.isValid())) {
      const keep = frame; frame = null; setForeground(h.scene, true); frame = keep;
    }
    log("FlankPane: unhosted", h.bid);
  } finally { unhosting = false; }
}
function waitForScene(bid, id, attempt) {
  if (id !== openId || hosted || openBid !== bid) return;
  const scene = sceneOf(bid);
  if (id !== openId) return;
  if (scene && focusTarget(scene)) {
    log("FlankPane: scene found for", bid, "(attempt", attempt + ")");
    if (host(bid, scene)) return;
  }
  if (attempt === 0) safe("launch suspended", () =>
    app().call("launchApplicationWithIdentifier:suspended:", bid, true));
  if (attempt >= 20) {
    pendingBid = null;
    log("FlankPane: gave up waiting for scene of", bid, scene ? "(scene but no process)" : "(no scene)");
    closePane();
    return;
  }
  after(0.3, () => inTurn(() => waitForScene(bid, id, attempt + 1)));
}

// ---- motion (native visual params, PullOver-safe implementation) ----
// Visuals are Perez's native panel motion: launch/opening corner pop
// .70s from scale .01 at the screen bottom-right (default AnimationStyle
// 1); minimize .38s shrink + fade; sidebar in .42s / out .36s, tucked
// +80; keyboard lift keeps keyboard duration. Whole set unified on the
// iOS 27 spring family (curves 8/9/10 in layerAnim) in v1.4.9. Implementation is layer-only
// CABasicAnimation exactly as v0.7.9 (device-safe): presentation only,
// never layout(), no CASpring/CAKeyframe (v0.8.0 rebooted), and no
// beginAnimations -- that global context captured keyboard geometry
// issued during the sidebar slide and the chat box lagged (v0.8.3-0.8.6).
// Layer animations touch only presentation, never model geometry, so
// keyboard timing is untouched.
const timingFnCache = {};   // one CAMediaTimingFunction per curve, reused
function layerAnim(view, key, path, from, to, dur, curve) {
  safe("layer anim", () => {
    const a = cls("CABasicAnimation").call("animationWithKeyPath:", path);
    a.call("setFromValue:", from); a.call("setToValue:", to);
    a.call("setDuration:", dur); a.call("setRemovedOnCompletion:", false);
    a.call("setFillMode:", "forwards");
    // Native animates the viewport with the keyboard's own duration/curve
    // ((curve&7)<<16); curve 7 is the keyboard curve, approximated by its
    // cubic-bezier control points. Other curves map to the named functions.
    // iOS 27 spring family without CASpringAnimation (rebooted in v0.8.0):
    // cubic-bezier y outside [0,1] gives spring overshoot/anticipation on
    // plain CABasicAnimation, same safe functionWithControlPoints route
    // as the keyboard curve. 8 = strong entrance overshoot easeOutBack
    // (0.34,1.56,0.64,1) ~10% past target = native damping .60; 9 = exit
    // anticipation easeInBack (0.36,0,0.66,-0.56) pulls back slightly
    // before leaving (overshoot on a shrink-to-.01 would flip scale
    // negative); 10 = soft spring (0.34,1.35,0.64,1) ~5% overshoot for
    // sidebar-in and keyboard lift, where strong overshoot would bounce
    // the chat box off the keyboard top.
    const spring = curve === 8 ? [0.34, 1.56, 0.64, 1] :
                   curve === 9 ? [0.36, 0, 0.66, -0.56] :
                   curve === 10 ? [0.34, 1.35, 0.64, 1] : null;
    // Cached: a pane open fires 4 layerAnims sharing curves 8/10, a
    // highlight change 4 sharing curve 10 -- allocating a fresh timing
    // function through the bridge for each one taxed the first frames.
    let tf = timingFnCache[curve];
    if (!tf) {
      tf = spring && quiet(() => cls("CAMediaTimingFunction")
        .call("functionWithControlPoints::::", spring[0], spring[1], spring[2], spring[3]));
      if (!tf && curve === 7) tf = quiet(() => cls("CAMediaTimingFunction")
        .call("functionWithControlPoints::::", 0.38, 0.7, 0.125, 1));
      if (!tf) tf = quiet(() => cls("CAMediaTimingFunction").call("functionWithName:",
        curve === 0 ? "easeInEaseOut" : curve === 1 ? "easeIn" :
        curve === 3 ? "linear" : "easeOut"));
      if (tf) timingFnCache[curve] = tf;
    }
    if (tf) a.call("setTimingFunction:", tf);
    view.layer().call("addAnimation:forKey:", a, key);
  });
}
// Presentation value of an in-flight layer animation, estimated from
// its start time (easeOut approx of curves 9/10). Interrupting a slide
// or a highlight zoom then continues from where it visibly is instead
// of snapping back to the model value -- the main perceived stutter in
// rapid select/slide reversals. No presentationLayer/KVC probing.
function bezierY(curve, p) {
  // Exact y(x) of the layerAnim control points (Newton on x(t)), so an
  // interrupted slide/highlight resumes at its true presentation value
  // including overshoot, instead of an easeOut guess that visibly jumps
  // when reversing near the spring peak.
  const cp = curve === 8 ? [0.34, 1.56, 0.64, 1] :
             curve === 9 ? [0.36, 0, 0.66, -0.56] :
             curve === 10 ? [0.34, 1.35, 0.64, 1] : null;
  if (!cp) return 1 - Math.pow(1 - p, 3);
  let t = p;
  for (let i = 0; i < 5; i++) {
    const u = 1 - t;
    const x = 3 * u * u * t * cp[0] + 3 * u * t * t * cp[2] + t * t * t - p;
    const dx = 3 * u * u * cp[0] + 6 * u * t * (cp[2] - cp[0]) +
               3 * t * t * (1 - cp[2]);
    if (!dx) break;
    t = Math.min(1, Math.max(0, t - x / dx));
  }
  const u = 1 - t;
  return 3 * u * u * t * cp[1] + 3 * u * t * t * cp[3] + t * t * t;
}
function animCurrent(track, fallback) {
  if (!track) return fallback;
  const p = (Date.now() - track.at) / (track.dur * 1000);
  if (p >= 1) return track.to;
  if (p <= 0) return track.from;
  return track.from + (track.to - track.from) * bezierY(track.curve, p);
}
let railTxTrack = null, railOpTrack = null, backdropOpTrack = null;
function clearLayerAnims(view, keys) {
  keys.forEach(k => safe("clear anim", () => view.layer().call("removeAnimationForKey:", k)));
}
function paneOriginGeometry() {
  // Video/iOS launch motion: expand from the tapped icon rect and shrink
  // back to it. Only presentation geometry is derived here; model frame,
  // layout and hosting are untouched. No icon rect (settings/notification
  // open) keeps the proven v1.5.1 bottom-right corner pop exactly.
  // Portrait coords throughout: layer translation is parent-space, and
  // in landscape the logical bottom-right maps through logicalToPortrait.
  const [sw, sh] = screenSize(), [lw, lh] = logicalSize();
  const centre = frame ? logicalToPortrait([frame[0] + frame[2] / 2,
                                            frame[1] + frame[3] / 2])
                       : [sw / 2, sh / 2];
  const cx = centre[0], cy = centre[1];
  const r = paneOrigin && paneOrigin.bid === openBid ? paneOrigin.rect : null;
  if (!r || !frame) { const corner = logicalToPortrait([lw, lh]);
    return { scale: 0.01, tx: corner[0] - cx, ty: corner[1] - cy, icon: false }; }
  const scale = Math.min(0.35, Math.max(0.08, r[2] / frame[2]));
  return { scale, tx: r[0] + r[2] / 2 - cx, ty: r[1] + r[3] / 2 - cy, icon: true };
}
function paneRadius() {
  return Math.min(60, Math.max(0, Number(readPref("cornerRadius")) || 32));
}
function setPaneRasterize(on) {
  // Rasterize the whole pane subtree during open/close motion: one GPU
  // texture scaled/translated per frame instead of re-compositing the
  // hosted remote view + launch cover + three rounded clips (offscreen
  // passes) every frame. Scalars only, safe through the bridge; turned
  // back off on settle so live content is never left on a stale cache.
  if (!ui || !ui.pane) return;
  safe("pane rasterize", () => {
    if (on) ui.pane.layer().setRasterizationScale_(Number(device.scale) || 3);
    ui.pane.layer().setShouldRasterize_(on);
  });
}
function animatePaneIn() {
  // v1.5.1-safe curve retained (curve 8, .70s->.58s in v1.5.4:
  // fewer frames under load reads smoother); only the start
  // rect changes: icon-sized at the icon centre, corner radius morphing
  // from the icon's visual 13pt (13/scale in model units) to pane radius.
  // Layer-only CABasicAnimation; no v1.5.0 curves/settle, no CASpring.
  if (!ui) return;
  paneClosing = false; paneAnimating = true;
  clearLayerAnims(ui.pane, ["fp.min.scale", "fp.min.tx", "fp.min.ty",
                            "fp.min.corner", "fp.min.opacity"]);
  // No shadowPath is settable through the bridge (CGPath is a CF type,
  // same crash family as CGColor), so CoreAnimation recomputes the
  // shadow silhouette from live content every frame while scale +
  // cornerRadius animate -- the intermittent opening stutter (warm
  // opens with nothing else on the main thread stay smooth). Native
  // puts the shadow on a separate silhouette layer; JS equivalent is
  // shadow off during motion, restored when it settles.
  safe("shadow suspend", () => ui.pane.layer().setShadowOpacity_(0));
  setPaneRasterize(true);
  ui.pane.setAlpha_(1);
  const token = ++paneAnimToken;
  const g = paneOriginGeometry(), radius = paneRadius();
  const cornerFrom = g.icon ? Math.round(13 / g.scale * 10) / 10 : radius;
  layerAnim(ui.pane, "fp.appear.scale", "transform.scale", g.scale, 1, 0.58, 8);
  layerAnim(ui.pane, "fp.appear.tx", "transform.translation.x", g.tx, 0, 0.58, 8);
  layerAnim(ui.pane, "fp.appear.ty", "transform.translation.y", g.ty, 0, 0.58, 8);
  // Corner morph on the pane layer only: animating a cover's
  // cornerRadius too doubled the offscreen clip pass per frame; the
  // cover scales with the pane so its corners morph visually anyway.
  // Corner morph finishes ahead of the scale settle on the soft spring
  // (curve 10): the shape reads as the icon's radius early, then the
  // overshoot only carries position/size (v1.6.14 animation polish).
  if (g.icon)
    layerAnim(ui.pane, "fp.appear.corner", "cornerRadius", cornerFrom, radius, 0.50, 10);
  log(g.icon ? "FlankPane: launch opening icon expand .58s scale " + g.scale.toFixed(3) +
        " corner morph " + cornerFrom + "->" + radius + " spring overshoot"
      : "FlankPane: launch opening corner pop .58s scale .01 from bottom-right spring overshoot");
  after(0.63, () => { if (token === paneAnimToken && ui) {
    paneAnimating = false;
    setPaneRasterize(false);
    clearLayerAnims(ui.pane, ["fp.appear.scale", "fp.appear.tx", "fp.appear.ty", "fp.appear.corner"]);
    // Shadow back once motion settles, faded in over .22s instead of
    // popping in one frame (model lands on target, presentation eases).
    const dark = Number(quiet(() => ui.pane.traitCollection().userInterfaceStyle())) === 2;
    applyNativeShadow();
    layerAnim(ui.pane, "fp.shadow.in", "shadowOpacity", 0, dark ? 0.35 : 0.22, 0.22, 10);
    after(0.25, () => { if (token === paneAnimToken && ui)
      clearLayerAnims(ui.pane, ["fp.shadow.in"]); });
  } });
}
function animatePaneOut(done) {          // minimize: shrink back to icon + fade, .32s
  if (!ui) { done(); return; }
  const token = ++paneAnimToken;
  paneClosing = true; paneAnimating = true;
  safe("shadow suspend", () => ui.pane.layer().setShadowOpacity_(0)); // see animatePaneIn
  setPaneRasterize(true);
  const g = paneOriginGeometry(), radius = paneRadius();
  const cornerTo = g.icon ? Math.round(13 / g.scale * 10) / 10 : radius;
  layerAnim(ui.pane, "fp.min.scale", "transform.scale", 1, g.scale, 0.32, 9);
  if (g.icon) {
    layerAnim(ui.pane, "fp.min.tx", "transform.translation.x", 0, g.tx, 0.32, 9);
    layerAnim(ui.pane, "fp.min.ty", "transform.translation.y", 0, g.ty, 0.32, 9);
    layerAnim(ui.pane, "fp.min.corner", "cornerRadius", radius, cornerTo, 0.28, 9);
    log("FlankPane: minimize icon shrink .32s scale " + g.scale.toFixed(3) +
        " corner morph " + radius + "->" + cornerTo);
  }
  // Fade completes before the shrink lands, so the last frames are
  // motion-only instead of a visible ghost snapping into the icon.
  layerAnim(ui.pane, "fp.min.opacity", "opacity", 1, 0, 0.24, 9);
  after(0.35, () => {
    if (token !== paneAnimToken || !ui) return;   // a newer open owns the pane
    // Hide before unhosting so teardown never flashes content; model
    // transform/alpha already sit at the end state, nothing snaps back
    // while visible (native cancelPresentationAnimation order).
    ui.pane.setHidden_(true); setChromeVisible(false);
    ui.pane.setAlpha_(0);
    clearLayerAnims(ui.pane, ["fp.min.scale", "fp.min.tx", "fp.min.ty",
                              "fp.min.corner", "fp.min.opacity"]);
    paneAnimating = false;
    setPaneRasterize(false);
    done();
  });
}

// ---- window, trigger, sidebar, pane ----
function gesture(kind, name, view) {
  const g = cls(kind).alloc().call("initWithTarget:action:", ui.target, ACTION);
  g.setName_(name);
  view.addGestureRecognizer_(g);
  return g;
}
// Native shadow (FPShadow417.h + FPPreferencesDefaults.h): ShowShadow on,
// ShadowRadius 14.2, offset zero, opacity .22 light / .35 dark, on a
// separate silhouette layer. JS equivalent: pane layer scalars only --
// never shadowColor/CGColor/borderColor (bridge crash, v1.1.0). The native
// hairline edge (edgeAlpha .06/.25) needs borderColor, so it is omitted.
function applyNativeShadow() {
  if (!ui || !ui.pane) return;
  const dark = Number(quiet(() => ui.pane.traitCollection().userInterfaceStyle())) === 2;
  safe("native shadow", () => {
    ui.pane.layer().setShadowRadius_(14.2);
    ui.pane.layer().setShadowOpacity_(dark ? 0.35 : 0.22);
    ui.pane.layer().setShadowOffset_([0, 0]);
  });
}
function build() {
  if (ui) return true;
  const scene = windowScene();
  if (!scene) { log("FlankPane: no window scene yet"); return false; }
  const [sw, sh] = screenSize();
  const win = cls("SBFTouchPassThroughWindow").alloc()
    .call("initWithWindowScene:role:debugName:", scene, null, "FlankPane");
  ui = { window: win, scene, target: cls(TARGET).alloc() };
  win.setHidden_(true);
  win.setFrame_([0, 0, sw, sh]);
  win.setWindowLevel_(100);                        // native FPOverlay level: above apps,
                                                   // below CC/NC/CoverSheet (keyboard is its
                                                   // own window, fitted by layer scale)
  win.setBackgroundColor_(color("clearColor"));
  if (typeof whenGone === "function") whenGone(win, "setHidden:", 1);

  // Pane: content fills the whole ratio; no title bar (native).
  const radius = Math.min(60, Math.max(0, Number(readPref("cornerRadius")) || 32));
  ui.pane = cls("UIView").alloc().initWithFrame_([0, 0, 300, 400]);
  ui.pane.setBackgroundColor_(color("systemBackgroundColor"));
  // Border shadow: pane must NOT clip (clipsToBounds clips its own
  // shadow); hosted content view clips to the corner radius instead.
  // Safe layer scalars only -- never shadowColor/CGColor (bridge crash).
  ui.pane.setClipsToBounds_(false);
  ui.pane.layer().setCornerRadius_(radius);
  applyNativeShadow();
  ui.pane.setHidden_(true);
  win.addSubview_(ui.pane);
  // Native up/down areas (WindowGestureStyle 1, FPHostGestureAreas359
  // layoutWindowAreas): two 80x18 areas centred at the pane top/bottom.
  // Tap top or bottom = minimize (Perez: minimize is closing the pane;
  // the sidebar reopens it); pan on either drags the window.
  // DebugWindowGestureAreas paints top purple / bottom orange 0.32;
  // normally truly clear (near-clear black read as a grey patch on light
  // content, Perez). Touch is preserved the native way:
  // FPEnableTransparentLayerHitTesting sets layer hitTestsAsOpaque, so
  // the compositor hit-tests the clear layer as opaque. Debug only
  // changes paint.
  ui.areaTop = cls("UIView").alloc().initWithFrame_([0, 0, 80, 18]);
  ui.areaBottom = cls("UIView").alloc().initWithFrame_([0, 0, 80, 18]);
  [ui.areaTop, ui.areaBottom].forEach(a => { a.setHidden_(true); win.addSubview_(a); });
  gesture("UITapGestureRecognizer", "fp-area-top", ui.areaTop);
  gesture("UITapGestureRecognizer", "fp-area-bottom", ui.areaBottom);
  gesture("UIPanGestureRecognizer", "fp-area-move", ui.areaTop);
  gesture("UIPanGestureRecognizer", "fp-area-move", ui.areaBottom);
  gesture("UIPinchGestureRecognizer", "fp-area-pinch", ui.areaTop);
  gesture("UIPinchGestureRecognizer", "fp-area-pinch", ui.areaBottom);
  // Native corner resize (FPHost cornerButtons + moveWindow:): four 36x36
  // handles centred on the rounded-corner arc points, long-press .35s
  // (allowableMovement 18), then drag = centre-anchored proportional
  // resize (distance from pane centre / start distance). Bottom-corner
  // tap side-hang is native too but not part of this gesture set.
  ui.corners = [];
  for (let i = 0; i < 4; i++) {
    const c = cls("UIView").alloc().initWithFrame_([0, 0, 36, 36]);
    c.setHidden_(true); win.addSubview_(c); ui.corners.push(c);
    const hold = gesture("UILongPressGestureRecognizer", "fp-corner-" + i, c);
    quiet(() => hold.setMinimumPressDuration_(0.35));
    quiet(() => hold.setAllowableMovement_(18));
  }
  paintAreas();

  ui.backdrop = cls("UIView").alloc().initWithFrame_([0, 0, sw, sh]);
  ui.backdrop.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(0.10));
  ui.backdrop.setHidden_(true);
  win.addSubview_(ui.backdrop);
  ui.backdrop.setUserInteractionEnabled_(true);
  const backdropTap = gesture("UITapGestureRecognizer", "fp-backdrop", ui.backdrop);
  quiet(() => backdropTap.setCancelsTouchesInView_(false));
  quiet(() => backdropTap.setDelaysTouchesBegan_(false));
  quiet(() => backdropTap.setDelaysTouchesEnded_(false));
  ui.sidebar = cls("UIView").alloc().initWithFrame_([0, 0, 64, 100]);
  ui.sidebar.setClipsToBounds_(true);
  ui.sidebar.layer().setCornerRadius_(32);   // capsule, system liquid glass rail
  ui.sidebar.setHidden_(true);
  win.addSubview_(ui.sidebar);
  // Settings panel (gear inside the four-grid app panel): same prefs
  // the jinsb settings page edits. No separate gear row on the rail.
  ui.settingsPanel = cls("UIView").alloc().initWithFrame_([0, 0, 280, 520]);
  ui.settingsPanel.setBackgroundColor_(color("systemBackgroundColor").colorWithAlphaComponent_(0.96));
  ui.settingsPanel.setClipsToBounds_(true);
  ui.settingsPanel.layer().setCornerRadius_(24);
  ui.settingsPanel.setHidden_(true);
  win.addSubview_(ui.settingsPanel);
  // App panel (four-grid at rail bottom): search / recent / all apps grid.
  ui.appPanel = cls("UIView").alloc().initWithFrame_([0, 0, 320, 600]);
  ui.appPanel.setBackgroundColor_(color("systemBackgroundColor").colorWithAlphaComponent_(0.97));
  ui.appPanel.setClipsToBounds_(true);
  ui.appPanel.layer().setCornerRadius_(24);
  ui.appPanel.setHidden_(true);
  win.addSubview_(ui.appPanel);

  ui.trigger = cls("UIView").alloc().initWithFrame_([0, 0, 26, 76]);
  // Native FPEdgeHandle: DebugTriggerArea pref paints it systemBlue 0.42;
  // normally truly clear + hitTestsAsOpaque (see paintAreas), so no grey
  // patch at the bottom-right and the swipe still lands.
  paintTrigger();
  ui.trigger.setClipsToBounds_(true);
  win.addSubview_(ui.trigger);
  // Trigger is swipe-in only (Perez): no tap and no long-press
  // hold-select on the strip. PullOver was only the smoothness
  // reference for the rail/highlight animation, not a new gesture.
  gesture("UIPanGestureRecognizer", "fp-trigger-pan", ui.trigger);

  // Notification pull capture strip: whole banner, in our own
  // window. Truly clear + hitTestsAsOpaque, same as the gesture areas.
  ui.notifCapture = cls("UIView").alloc().initWithFrame_([0, 0, sw, 44]);
  ui.notifCapture.setBackgroundColor_(color("clearColor"));
  enableTransparentHit(ui.notifCapture);
  ui.notifCapture.setHidden_(true);
  win.addSubview_(ui.notifCapture);
  gesture("UIPanGestureRecognizer", "fp-notif-pull", ui.notifCapture);
  gesture("UITapGestureRecognizer", "fp-notif-tap", ui.notifCapture);

  layoutTrigger();
  win.setHidden_(!enabled || readPref("trigger") === false && !openBid);
  log("FlankPane: window built", sw + "x" + sh);
  return true;
}
function setChromeVisible(v) {
  if (!ui || !ui.areaTop) return;
  ui.areaTop.setHidden_(!v); ui.areaBottom.setHidden_(!v);
  (ui.corners || []).forEach(c => c.setHidden_(!v));
}
// Up/down areas are window siblings of the pane; the pane (and its hosted
// presentation view) must never bury them. Re-raise after host/layout/
// reassert/open -- anywhere z-order can change.
function raiseAreas() {
  if (!ui || !ui.areaTop) return;
  ui.window.bringSubviewToFront_(ui.areaTop);
  ui.window.bringSubviewToFront_(ui.areaBottom);
  (ui.corners || []).forEach(c => ui.window.bringSubviewToFront_(c));
  if (ui.trigger) ui.window.bringSubviewToFront_(ui.trigger);
  if (ui.notifCapture) ui.window.bringSubviewToFront_(ui.notifCapture);
}
// Native FPEnableTransparentLayerHitTesting: a fully clear layer still
// participates in compositor hit testing when hitTestsAsOpaque is set --
// no visible tint needed. Guarded by the real selector (bridge name
// would always read false); alpha/interaction stay on.
function enableTransparentHit(view) {
  if (!view) return;
  quiet(() => view.setAlpha_(1));
  quiet(() => view.setUserInteractionEnabled_(true));
  const layer = quiet(() => view.layer());
  if (layer && has(layer, "setHitTestsAsOpaque:"))
    quiet(() => layer.setHitTestsAsOpaque_(true));
}
function paintTrigger() {
  if (!ui || !ui.trigger) return;
  const debug = readPref("debugTriggerArea") === true;
  enableTransparentHit(ui.trigger);
  ui.trigger.setBackgroundColor_(debug
    ? color("systemBlueColor").colorWithAlphaComponent_(0.42)
    : color("clearColor"));
  // No layer border color: that CF type cannot cross the JS bridge safely;
  // resident mode crashed SpringBoard there (v1.1.0 photo). Background only.
}
// Native DebugWindowGestureAreas: top systemPurple / bottom systemOrange
// 0.32; off = truly clear + hitTestsAsOpaque. The switch only changes
// paint, never hidden/interaction.
function paintAreas() {
  if (!ui || !ui.areaTop) return;
  const debug = readPref("debugWindowGestureAreas") === true;
  const paint = (view, name) => {
    enableTransparentHit(view);
    view.setBackgroundColor_(debug
      ? color(name).colorWithAlphaComponent_(0.32)
      : color("clearColor"));
    // background-only debug paint; no layer border color (crash above)
  };
  paint(ui.areaTop, "systemPurpleColor");
  paint(ui.areaBottom, "systemOrangeColor");
  // Native corner debug paint: systemOrange .20; off = truly clear.
  (ui.corners || []).forEach(c => {
    enableTransparentHit(c);
    c.setBackgroundColor_(debug
      ? color("systemOrangeColor").colorWithAlphaComponent_(0.20)
      : color("clearColor"));
  });
}
function layoutTrigger() {
  if (!ui) return;
  const [sw, sh] = screenSize();
  const thick = Math.min(24, Math.max(6, Number(readPref("triggerThickness")) || 12));
  const len = Math.min(160, Math.max(40, Number(readPref("triggerLength")) || 76));
  const middle = String(readPref("triggerPosition") || "右下角") === "右侧中部";
  // Landscape: strip on the logical right edge, straight on the
  // pass-through window (no root container). Native quarter-turns:
  // direction 3 (+1) logical right = portrait BOTTOM edge; direction 4
  // (-1) logical right = portrait TOP edge. v1.6.25/26 had this swapped
  // (Perez: trigger went to the landscape left). Along-edge offset uses
  // the interface height = portrait short side.
  if (isLandscape()) {
    const along = middle ? Math.round(sw * 0.5 - len / 2) : sw - len - 110;
    const x = currentOrientation === 3 ? sw - along - len : along;
    const y = currentOrientation === 3 ? sh - thick - 14 : 0;
    ui.trigger.setTransform_([1, 0, 0, 1, 0, 0]);
    ui.trigger.setFrame_([x, y, len, thick + 14]);
  } else {
    const y = middle ? Math.round(sh * 0.5 - len / 2) : sh - len - 110;
    ui.trigger.setFrame_([sw - thick - 14, y, thick + 14, len]);
  }
  ui.trigger.setHidden_(readPref("trigger") === false);
  paintTrigger(); paintAreas();
}
// Inward swipe in interface coordinates, from portrait translation:
// portrait right edge inward is -x; direction 3 (strip on portrait
// bottom edge) inward is -y; direction 4 (top edge) inward is +y.
function triggerInward(t) {
  return currentOrientation === 3 ? -t[1]
    : currentOrientation === 4 ? t[1] : -t[0];
}
function layout() {
  if (!ui || !frame) return;
  // No-op layout must be a true no-op. Reassert/keep-alive/front-change
  // call layout() on every app switch and switcher visit; re-running the
  // hosted-view identity->bounds->center->scale sequence through the pump
  // renders an unscaled intermediate frame -- the pane flash Perez sees.
  // Native never relayouts an unchanged viewport. Geometry, canvas,
  // applied keyboard shift or hosted app changing still lays out.
  const geo0 = keyboardGeometry();
  const sig = currentOrientation + "|" + frame.join(",") + "|" + geo0.canvasW + "x" + geo0.canvasH +
              "|shift" + Math.round(geo0.shift) + "|lift" + Math.round(geo0.lift) + "|" +
              (hosted ? hosted.bid : "");
  if (sig === lastLayoutSig) {
    // The system can reset the presentation view's bounds/centre after
    // a scene-shape change (typing full screen) without any of our
    // inputs changing; the signature alone then blocks the correction
    // forever and the page stays misaligned. Verify actual geometry
    // when readable and fall through only on real drift.
    if (!hosted || !hosted.view || paneAnimating) return; // drift reads mid-motion cost frames; next layout corrects
    const b = has(hosted.view, "bounds") ? quiet(() => hosted.view.bounds()) : null;
    const c = has(hosted.view, "center") ? quiet(() => hosted.view.center()) : null;
    const bOk = !Array.isArray(b) ||
      (Math.round(b[2]) === geo0.canvasW && Math.round(b[3]) === geo0.canvasH);
    const cOk = !Array.isArray(c) ||
      (Math.abs(c[0] - frame[2] / 2) < 1 &&
       Math.abs(c[1] - (frame[3] / 2 - geo0.shift)) < 1);
    if (bOk && cOk) return;
    log("FlankPane: hosted geometry drifted bounds",
        Array.isArray(b) ? b.map(n => Math.round(n)).join(",") : "?",
        "centre", Array.isArray(c) ? c.map(n => Math.round(n)).join(",") : "?",
        "-> relayout canvas", geo0.canvasW + "x" + geo0.canvasH);
  }
  lastLayoutSig = sig;
  const [x, frameY, w, h] = frame, [sw] = screenSize();
  const y = frameY - geo0.lift;  // pane lifts so chat box flush kbTop; frame stays saved
  placeLogical(ui.pane, [x, y, w, h]);   // pane group quarter-turns in landscape
  if (ui.areaTop) {                    // native 80x18, centred top/bottom
    const aw = Math.min(80, w), ah = Math.min(18, h / 2);
    placeLogical(ui.areaTop, [x + (w - aw) / 2, y, aw, ah]);
    placeLogical(ui.areaBottom, [x + (w - aw) / 2, y + h - ah, aw, ah]);
  }
  if (ui.corners) {                    // native 36pt arc handles
    const radius = Math.min(60, Math.max(0, Number(readPref("cornerRadius")) || 32));
    const inset = radius * (1 - Math.SQRT1_2);
    ui.corners.forEach((c, i) => {
      const cx = (i % 2) ? x + w - inset : x + inset;
      const cy = i >= 2 ? y + h - inset : y + inset;
      placeLogical(c, [cx - 18, cy - 18, 36, 36]);
    });
  }
  if (hosted && hosted.view) {
    const cw = w, ch = h, geo = keyboardGeometry(), k = geo.k;
    hosted.view.setTransform_([1, 0, 0, 1, 0, 0]);
    hosted.view.setBounds_([0, 0, geo.canvasW, geo.canvasH]);
    // Canvas matches pane ratio exactly; app lifts its own input.
    if (geo.keyH !== lastAvoid) { lastAvoid = geo.keyH;
      if (geo.keyH) log("FlankPane: keyboard avoid", MODE, hosted ? hosted.bid : "?", "shift", Math.round(geo.shift),
          "keyH", Math.round(geo.keyH), "overlap", Math.round(geo.overlap),
          "scale", geo.k.toFixed(3), "kf", geo.kf.toFixed(3),
          "kbW", Math.round(geo.sw * geo.kf),
          "canvas", geo.canvasW + "x" + geo.canvasH,
          "scene frame", geo.sceneFrame.join(","),
          keyEstimated ? "(estimated height)" : ""); }
    hosted.view.setCenter_([cw / 2, ch / 2 - geo.shift]); // content fixed inside pane
    hosted.view.setTransform_([k, 0, 0, k, 0, 0]);   // uniform: scene frame matches ratio
  }
  // Movable pane: keyboard left/bottom must follow
  // the pane while it is up. Constant fit, sig-guarded, no animation.
  if (hosted && lastKeyUp === true && !kbTransitioning) fitKeyboard();
  raiseAreas();
}
function pinnedApps() {
  return String(readPref("apps") || "").split(",").map(x => x.trim()).filter(Boolean);
}
// No bundle-ID typing needed: long-press a sidebar icon pins/unpins it
// (stored in the same optional "apps" pref the settings text field edits).
function togglePin(bid) {
  if (!bid) return;
  let pinned = pinnedApps();
  const was = pinned.includes(bid);
  pinned = was ? pinned.filter(x => x !== bid) : [bid, ...pinned].slice(0, 12);
  storePref("apps", pinned.join(","));
  log("FlankPane: sidebar", was ? "unpinned" : "pinned", bid, "saved apps=" + pinned.join(","));
  // Refresh in place (Perez): adding from the four-grid panel must not
  // replay the rail slide-in or rebuild/reset the panel (scroll/search
  // kept, panel stays on top) -- it felt like reopening every time.
  if (sidebarShown) showSidebar(true);
  if (appPanelShown) showAppPanel(appSearchText, true);
}
// Sidebar layout (Perez photo): recent apps on top (2 when pinned apps
// exist), a separator line, then pinned apps below. The app currently
// open full screen stays visible but greyed and unpickable until the
// user leaves it -- it is no longer filtered out of the rail.
function sidebarSections() {
  const count = Math.min(8, Math.max(1, Number(readPref("sidebarCount")) || 8));
  const pinned = [...new Set(pinnedApps())];
  const recents = String(readPref("recents") || "").split(",").map(s => s.trim()).filter(Boolean);
  const extra = [];
  safe("switcher recents", () => each(
    cls("SBMainSwitcherControllerCoordinator").sharedInstance().recentAppLayouts(), layout => {
      let first = true;
      each(layout.allItems(), item => {
        if (first && has(item, "bundleIdentifier")) extra.push(String(item.bundleIdentifier()));
        first = false;
      });
    }));
  safe("running apps", () => {
    const ctrl = cls("SBApplicationController").sharedInstance();
    for (const sel of ["allRunningApplications", "runningApplications"]) {
      if (!has(ctrl, sel)) continue;
      each(ctrl[sel](), a => {
        const bid = has(a, "bundleIdentifier") && quiet(() => a.bundleIdentifier());
        if (bid && String(bid).indexOf("com.apple.springboard") < 0) extra.push(String(bid));
      });
      if (extra.length) break;
    }
  });
  const recentAll = [...new Set([...recents, ...extra])]
    .filter(bid => bid && !pinned.includes(bid));
  const recent = recentAll.slice(0, pinned.length ? 2 : 8);
  const fixed = pinned.slice(0, 12);
  return { recent, fixed, bids: [...recent, ...fixed], visible: count };
}
function sidebarApps() { return sidebarSections().bids; }

// ---- panel motion (four-grid / settings) ----
// Panels used to pop in/out instantly while everything around them
// springs. Same safe family as the rail: layer-only CABasicAnimation,
// soft-spring curve 10 in / anticipation curve 9 out, presentation
// only. Only real hidden->shown / shown->hidden transitions animate:
// in-place refresh, search re-render and settings +/- re-render must
// never replay (Perez: adding an app must not reopen the panel).
let appPanelAnimToken = 0, settingsAnimToken = 0;
function animatePanelIn(view, key, dur) {
  if (!view) return;
  clearLayerAnims(view, [key + ".scale", key + ".ty", key + ".opacity"]);
  view.setAlpha_(1);
  layerAnim(view, key + ".scale", "transform.scale", 0.97, 1, dur, 10);
  layerAnim(view, key + ".ty", "transform.translation.y", 14, 0, dur, 10);
  layerAnim(view, key + ".opacity", "opacity", 0, 1, dur, 10);
}
function animatePanelOut(view, key, dur, tokenOk, done) {
  if (!view) { done(); return; }
  layerAnim(view, key + ".scale", "transform.scale", 1, 0.98, dur, 9);
  layerAnim(view, key + ".ty", "transform.translation.y", 0, 8, dur, 9);
  layerAnim(view, key + ".opacity", "opacity", 1, 0, dur, 9);
  after(dur + 0.02, () => { if (tokenOk()) {
    view.setHidden_(true);
    clearLayerAnims(view, [key + ".scale", key + ".ty", key + ".opacity"]);
    view.setAlpha_(1);                 // next show starts clean
    done();
  } });
}

// ---- settings (gear inside four-grid app panel) ----
const SETTING_ROWS = [
  { key: "width", title: "浮窗宽度", kind: "num", min: 40, max: 98, step: 2, def: 92, unit: "%" },
  { key: "cornerRadius", title: "浮窗圆角", kind: "num", min: 0, max: 60, step: 2, def: 32, unit: "" },
  { key: "triggerLength", title: "触发条长度", kind: "num", min: 40, max: 160, step: 4, def: 76, unit: "" },
  { key: "triggerThickness", title: "触发条厚度", kind: "num", min: 6, max: 24, step: 1, def: 12, unit: "" },
  { key: "sidebarCount", title: "侧栏应用数", kind: "num", min: 1, max: 8, step: 1, def: 8, unit: "" },
  { key: "sidebarOpacity", title: "侧栏透明度", kind: "num", min: 0.1, max: 1, step: 0.05, def: 0.4, unit: "", pct: true },
  { key: "remember", title: "记住窗口位置", kind: "toggle", def: true },
  { key: "notificationPull", title: "通知下拉浮窗", kind: "toggle", def: true },
  { key: "debugTriggerArea", title: "调试触发区", kind: "toggle", def: false },
  { key: "debugWindowGestureAreas", title: "调试上下区域", kind: "toggle", def: false },
  { key: "apps", title: "固定应用", kind: "clear" },
];
let settingsShown = false;
function settingLabel(text, frame, size, align) {
  const l = cls("UILabel").alloc().initWithFrame_(frame);
  l.setText_(text);
  quiet(() => l.setFont_(cls("UIFont").call("systemFontOfSize:", size || 15)));
  quiet(() => l.setTextColor_(color("labelColor")));
  if (align !== undefined) quiet(() => l.setTextAlignment_(align));
  l.setUserInteractionEnabled_(false);
  return l;
}
function settingButton(text, frame, name) {
  const b = cls("UIView").alloc().initWithFrame_(frame);
  b.setBackgroundColor_(color("systemGrayColor").colorWithAlphaComponent_(0.22));
  b.layer().setCornerRadius_(10);
  b.setClipsToBounds_(true);
  b.addSubview_(settingLabel(text, [0, 2, frame[2], frame[3] - 4], 16, 1));
  gesture("UITapGestureRecognizer", name, b);
  return b;
}
function settingValue(row) {
  const v = readPref(row.key);
  if (row.kind === "toggle") return (v === undefined ? row.def : !!v) ? "开" : "关";
  if (row.kind === "clear") return pinnedApps().length + " 个";
  const n = Number(v) || row.def;
  return (row.pct ? Math.round(n * 100) + "%" : Math.round(n) + row.unit);
}
function applySettingSideEffects(key) {
  if (key === "triggerLength" || key === "triggerThickness") layoutTrigger();
  if (key === "debugTriggerArea") paintTrigger();
  if (key === "debugWindowGestureAreas") paintAreas();
  if (key === "cornerRadius" && ui.pane) {
    const r = Math.min(60, Math.max(0, Number(readPref("cornerRadius")) || 32));
    ui.pane.layer().setCornerRadius_(r);
  }
  if ((key === "sidebarCount" || key === "sidebarOpacity" || key === "apps") && sidebarShown) {
    showSidebar();                       // refresh rail, then panel back on top
    ui.window.bringSubviewToFront_(ui.settingsPanel);
  }
}
function adjustSetting(i, action) {
  const row = SETTING_ROWS[i];
  if (!row) return;
  if (row.kind === "toggle") {
    const cur = readPref(row.key) === undefined ? row.def : !!readPref(row.key);
    storePref(row.key, !cur);
  } else if (row.kind === "clear") storePref("apps", "");
  else {
    const cur = Number(readPref(row.key)) || row.def;
    const next = Math.min(row.max, Math.max(row.min,
      Math.round((cur + (action === "plus" ? row.step : -row.step)) * 100) / 100));
    storePref(row.key, next);
  }
  log("FlankPane: settings", row.key, settingValue(row), "(app panel gear)");
  applySettingSideEffects(row.key);
  if (settingsShown) showSettingsPanel();
}
function showSettingsPanel() {
  if (!build()) return;
  const wasShown = settingsShown;
  const [sw, sh] = logicalSize(), w = 280, rowH = isLandscape() ? 36 : 44;
  const h = 52 + SETTING_ROWS.length * rowH + 12;
  each(ui.settingsPanel.subviews(), sub => sub.removeFromSuperview());
  ui.settingsPanel.addSubview_(settingLabel("FlankPane 设置", [16, 12, 180, 28], 18, 0));
  ui.settingsPanel.addSubview_(settingButton("关闭", [w - 68, 10, 52, 32], "fp-set-close"));
  SETTING_ROWS.forEach((row, i) => {
    const y = 52 + i * rowH;
    ui.settingsPanel.addSubview_(settingLabel(row.title, [16, y + 8, 118, 28], 15, 0));
    ui.settingsPanel.addSubview_(settingLabel(settingValue(row), [134, y + 8, 54, 28], 15, 1));
    if (row.kind === "num") {
      ui.settingsPanel.addSubview_(settingButton("-", [192, y + 6, 36, 32], "fp-set-" + i + "-minus"));
      ui.settingsPanel.addSubview_(settingButton("+", [234, y + 6, 36, 32], "fp-set-" + i + "-plus"));
    } else if (row.kind === "toggle") {
      ui.settingsPanel.addSubview_(settingButton("切换", [192, y + 6, 78, 32], "fp-set-" + i + "-toggle"));
    } else {
      ui.settingsPanel.addSubview_(settingButton("清空", [192, y + 6, 78, 32], "fp-set-" + i + "-clear"));
    }
  });
  placeLogical(ui.settingsPanel,
    [Math.max(8, sw - 64 - 8 - w - 12), Math.round((sh - h) / 2), w, h]);
  ui.window.bringSubviewToFront_(ui.settingsPanel);
  ui.settingsPanel.setHidden_(false);
  ui.window.setHidden_(false);
  settingsShown = true;
  if (!wasShown) { settingsAnimToken++;
    animatePanelIn(ui.settingsPanel, "fp.setpanel", 0.32); }
  log("FlankPane: settings panel shown (app panel gear)");
}
function hideSettingsPanel() {
  const wasShown = settingsShown;
  settingsShown = false;
  if (!ui || !ui.settingsPanel) return;
  if (!wasShown || quiet(() => ui.settingsPanel.isHidden())) {
    ui.settingsPanel.setHidden_(true); return;
  }
  const token = ++settingsAnimToken;
  animatePanelOut(ui.settingsPanel, "fp.setpanel", 0.24,
                  () => token === settingsAnimToken && !settingsShown, () => {});
}

// ---- app panel (four-grid) ----
let appPanelShown = false, appPanelBids = [], appSearchText = "", appSearchField = null, appSearchToken = 0, appPanelScroll = null, appPanelScrollY = 0;
function isRealAppId(bid) {
  // Only real launchable apps in the four-grid picker: reject extension /
  // widget / service bundle ids that allApplications also enumerates.
  // Device photo v1.6.2: duplicate 家庭/钱包 plus placeholder-icon services
  // (截屏/旁白/近距离读卡器...) leaked through the old segment list.
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bid)) return false;
  const low = bid.toLowerCase(), segs = low.split(".");
  const bad = ["appex","widget","widgets","extension","extensions","intents","intent",
    "share","notification","notifications","watch","clip","sticker","stickers",
    "keyboard","fileprovider","spotlight","siri","springboard","backboardd",
    "service","services","daemon","agent","helper","plugin","xpc","uiservice",
    "screenshot","voiceover","accessibility","continuity","proximity"];
  if (segs.some(seg => bad.includes(seg))) return false;
  // Compound service ids hide the marker inside a segment
  // (HomeUIService, PassbookUIService, ScreenshotServicesService...).
  if (/(uiservice|serviceservice|serviceui|daemon|helperapp)$/.test(segs[segs.length - 1])) return false;
  return true;
}
function isRealAppPath(path) {
  // Real installed apps live in /Applications (system) or the app container
  // (user/sideloaded). System services live under /System/Library,
  // /usr/libexec etc. and carry placeholder wireframe icons.
  if (!path) return true;               // unknown: other checks decide
  const p = String(path);
  if (!p.includes(".app")) return false;
  return p.includes("/Applications/") || p.includes("/System/Applications/") ||
    p.includes("/containers/Bundle/Application/") ||
    p.includes("/private/var/containers/");
}
// Desktop-visible whitelist (Perez photo v1.6.3: system 184 with
// placeholder wireframe icons -- ScreenCon/ServicesPa/SESUI/SpringBoard
// etc. are internal system apps allApplications enumerates; they have
// no home-screen icon). Only bundle ids that actually have a home
// screen / App Library icon may enter the picker. Guarded probes of
// every icon-model route; empty result = probe failed, caller falls
// back to the strict filters in add().
function visibleAppIds() {
  const ids = new Set();
  const bidOf = o => {
    if (!o) return null;
    for (const sel of ["bundleIdentifier", "applicationBundleID",
                       "bundleID", "applicationIdentifier"]) {
      const v = has(o, sel) && quiet(() => o[sel]());
      if (v && String(v).includes(".")) return String(v);
    }
    const appObj = has(o, "application") && quiet(() => o.application());
    return appObj ? bidOf(appObj) : null;
  };
  const addIcon = icon => { const b = bidOf(icon); if (b) ids.add(b); };
  const addIcons = list => each(list, addIcon);
  safe("visible icons views", () => each(views("SBIconView"), v =>
    addIcon(has(v, "icon") && quiet(() => v.icon()))));
  safe("visible icons model", () => {
    const ctrl = cls("SBIconController").sharedInstance();
    const mgr = has(ctrl, "iconManager") && quiet(() => ctrl.iconManager());
    const model = mgr && ((has(mgr, "iconModel") && quiet(() => mgr.iconModel())) ||
                          (has(mgr, "model") && quiet(() => mgr.model())));
    if (!model) return;
    // Merge EVERY icon-model route (v1.6.8): the first non-empty
    // selector can be a partial page; leafIcons + folders + root/dock
    // together cover home screen and App Library.
    for (const sel of ["leafIcons", "allLeafIcons", "visibleLeafIcons",
                       "_leafIcons", "icons", "allIcons"])
      if (has(model, sel)) addIcons(quiet(() => model[sel]()));
    const walkFolder = (folder, depth) => {
      if (!folder || depth > 4) return;
      addIcon(folder);
      const lists = has(folder, "lists") && quiet(() => folder.lists());
      each(lists, list => {
        addIcons(has(list, "icons") && quiet(() => list.icons()));
        each(has(list, "icons") && quiet(() => list.icons()),
             icon => walkFolder(icon, depth + 1));
      });
      addIcons(has(folder, "icons") && quiet(() => folder.icons()));
      each(has(folder, "icons") && quiet(() => folder.icons()),
           icon => walkFolder(icon, depth + 1));
    };
    for (const sel of ["folderIcons", "allFolderIcons", "folders",
                       "rootFolder", "dock", "dockFolder"])
      if (has(model, sel)) each(quiet(() => model[sel]()),
                                f => walkFolder(f, 0));
    for (const sel of ["rootFolder", "dock"])
      if (has(mgr, sel)) walkFolder(quiet(() => mgr[sel]()), 0);
  });
  return ids;
}
let allAppsCache = null;   // {at, list}: enumeration is hundreds of bridge probes
function allApps() {
  // Search typing re-renders the panel per keystroke; re-enumerating
  // every installed app + icon model each time hitched typing and the
  // panel entrance. Installed set changes rarely: 60s cache.
  if (allAppsCache && Date.now() - allAppsCache.at < 60000)
    return allAppsCache.list;
  // Native enumeration, copied from Perez's source (Prefs/FPPrefs.m
  // FPInstalledApps + FPApplicationEligibility.h + groupApplications):
  // LSApplicationWorkspace allInstalledApplications (fallback
  // allApplications), eligibility ONLY isLaunchProhibited /
  // isPlaceholder / isRemovedSystemApp / appTags contains "hidden",
  // classify exclusively by applicationType System/User/Other (other
  // is shown, never bundle-prefix), name localizedName/
  // localizedShortName, identifier bundleIdentifier/
  // applicationIdentifier with the FP419Plain check. The JS-only
  // whitelist/type/path/icon/segment filters (v1.6.2-1.6.6) were
  // dropping real apps -- "还有很多应用没有". allInstalledApplications
  // already excludes the internal services allApplications leaks
  // (system 184 placeholder icons), so no extra filtering is needed.
  const found = new Map();
  const probe = (o, sel) => (o && has(o, sel)) ? quiet(() => o[sel]()) : null;
  const plainId = bid => typeof bid === "string" && bid.length <= 255 &&
    bid !== "com.apple.springboard" && bid[0] !== "." &&
    bid[bid.length - 1] !== "." && !bid.includes("..") &&
    /^[A-Za-z0-9.-]+$/.test(bid);
  const eligible = obj => {
    if (!obj) return true;
    for (const flag of ["isLaunchProhibited", "isPlaceholder",
                        "isRemovedSystemApp"])
      if (probe(obj, flag)) return false;
    let hidden = false;
    each(probe(obj, "appTags"), t => { if (String(t) === "hidden") hidden = true; });
    return !hidden;
  };
  const add = (bid, name, obj, strict) => {
    bid = String(bid || "");
    if (!plainId(bid) || found.has(bid)) return;
    if (obj && !eligible(obj)) return;
    // Strict filters only for the allApplications fallback source,
    // which enumerates internal services; never for installed/icon ids.
    if (strict && !isRealAppId(bid)) return;
    const type = obj ? String(probe(obj, "applicationType") || "") : "";
    const group = type === "System" ? "system" : type === "User" ? "user" : "other";
    if (strict && group === "system") {
      const path = probe(obj, "bundlePath") ||
        (probe(obj, "bundleURL") && String(probe(obj, "bundleURL")));
      if (path && !isRealAppPath(path)) return;
      if (!iconOf(bid)) return;
    }
    name = String(name || "").trim() ||
      String(probe(obj, "localizedName") || "").trim() ||
      String(probe(obj, "localizedShortName") || "").trim() ||
      String(probe(obj, "displayName") || "").trim() || bid;
    const score = bid.split(".").length * 100 + bid.length;
    found.set(bid, { bid, name, system: group === "system", group, score });
  };
  const addProxy = (a, strict) => add(
    probe(a, "bundleIdentifier") || probe(a, "applicationIdentifier"),
    null, a, strict);
  let installed = 0;
  safe("all apps LS installed", () => {
    const ws = cls("LSApplicationWorkspace").call("defaultWorkspace");
    each(has(ws, "allInstalledApplications") &&
         quiet(() => ws.allInstalledApplications()),
         a => { addProxy(a, false); });
    installed = found.size;
  });
  // Merge home-screen / App Library icon ids the installed list may
  // miss (sideloaded etc.), resolving each to its LS/SB object.
  const iconIds = visibleAppIds();
  if (iconIds.size) log("FlankPane: app panel icon-model ids", iconIds.size,
                        "installed", installed);
  iconIds.forEach(bid => {
    if (found.has(bid)) return;
    const obj = quiet(() => cls("LSApplicationProxy")
                  .call("applicationProxyForIdentifier:", bid)) ||
      quiet(() => cls("SBApplicationController").sharedInstance()
                  .applicationWithBundleIdentifier_(bid));
    add(bid, null, obj, false);
  });
  if (!installed) {
    // Native fallback, plus SB routes, all strict-filtered.
    safe("all apps LS fallback", () => {
      const ws = cls("LSApplicationWorkspace").call("defaultWorkspace");
      each(has(ws, "allApplications") && quiet(() => ws.allApplications()),
           a => addProxy(a, true));
    });
    safe("all apps SB fallback", () => {
      const ctrl = cls("SBApplicationController").sharedInstance();
      for (const sel of ["allApplications", "_allApplications",
                         "allInstalledApplications", "allVisibleApplications"])
        if (has(ctrl, sel)) each(quiet(() => ctrl[sel]()),
                                 a => addProxy(a, true));
    });
  }
  // Pinned/recents always listable (native preserves manual selections).
  [...pinnedApps(), ...String(readPref("recents") || "").split(",")]
    .forEach(b => add(b && b.trim(), null, null, false));
  // Dedupe system apps by display name (家庭 x3, 钱包 x4 photo):
  // keep the most canonical bundle id for each name.
  const byName = new Map();
  for (const a of found.values()) {
    const key = a.system ? "sys:" + a.name.toLowerCase().replace(/\s+/g, "")
                         : a.group + ":" + a.bid;
    const prev = byName.get(key);
    if (!prev || a.score < prev.score) byName.set(key, a);
  }
  const list = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  allAppsCache = { at: Date.now(), list };
  return list;
}
function appCell(parent, app, x, y, idx) {
  const bid = app.bid;
  const cell = cls("UIView").alloc().initWithFrame_([x, y, 68, 84]);
  const icon = cls("UIImageView").alloc().initWithFrame_([8, 2, 52, 52]);
  const img = iconOf(bid);
  if (img) icon.setImage_(img);
  icon.setContentMode_(2);
  icon.setClipsToBounds_(true);
  icon.layer().setCornerRadius_(12);
  icon.setUserInteractionEnabled_(false);
  cell.addSubview_(icon);
  if (pinnedApps().includes(bid)) {
    const dot = cls("UIView").alloc().initWithFrame_([50, 44, 10, 10]);
    dot.setBackgroundColor_(color("systemBlueColor"));
    dot.layer().setCornerRadius_(5);
    dot.setUserInteractionEnabled_(false);
    cell.addSubview_(dot);
    cell.addSubview_(settingLabel("已添加", [34, 40, 34, 16], 9, 1));
  }
  const name = settingLabel(app.name, [0, 56, 68, 26], 11, 1);
  quiet(() => name.setNumberOfLines_(2));
  cell.addSubview_(name);
  parent.addSubview_(cell);
  gesture("UITapGestureRecognizer", "fp-app-" + idx, cell);
  const hold = gesture("UILongPressGestureRecognizer", "fp-apppin-" + idx, cell);
  quiet(() => hold.setMinimumPressDuration_(0.45));
}
// Liquid glass background (Perez: four-grid page must be liquid too,
// like the sidebar rail): UIGlassEffect clear + interactive, blur
// fallback, plain system background last resort. Returns true if liquid.
function addGlassBackground(view, w, h, radius) {
  let blur = quiet(() => {
    const ge = cls("UIGlassEffect");
    if (!ge || !has(ge, "effectWithStyle:")) return null;
    const effect = ge.call("effectWithStyle:", 1);
    if (!effect) return null;
    quiet(() => effect.setInteractive_(true));
    return cls("UIVisualEffectView").alloc().call("initWithEffect:", effect);
  });
  const liquid = !!blur;
  if (!blur) blur = quiet(() => cls("UIVisualEffectView").alloc().call("initWithEffect:",
    cls("UIBlurEffect").call("effectWithStyle:", 8)));
  if (!blur) return false;
  blur.setFrame_([0, 0, w, h]); blur.setAlpha_(1);
  blur.setClipsToBounds_(true); blur.layer().setCornerRadius_(radius);
  blur.setUserInteractionEnabled_(false);
  view.addSubview_(blur);
  view.setBackgroundColor_(color("clearColor"));
  return liquid;
}
function showAppPanel(query, inPlace) {
  if (!build()) return;
  const wasShown = appPanelShown;
  appSearchText = String(query || "");
  const [sw, sh] = logicalSize();
  const w = Math.min(320, sw - 96), h = Math.min(Math.round(sh * 0.74), sh - 16);
  const px = Math.max(8, sw - 64 - 8 - w - 12), py = Math.round((sh - h) / 2);
  if (inPlace && appPanelScroll)
    appPanelScrollY = Number((quiet(() => appPanelScroll.contentOffset()) || [0,0])[1]) || 0;
  each(ui.appPanel.subviews(), sub => sub.removeFromSuperview());
  const panelLiquid = addGlassBackground(ui.appPanel, w, h, 28);
  if (!panelLiquid) ui.appPanel.setBackgroundColor_(color("systemBackgroundColor").colorWithAlphaComponent_(0.97));
  ui.appPanel.layer().setCornerRadius_(28);
  ui.appPanel.addSubview_(settingLabel("添加应用", [16, 12, 120, 28], 18, 0));
  // Settings gear lives inside the four-grid panel (Perez), not on rail.
  // Gear + label side by side (v1.6.2 gear overlapped the centred text):
  // empty button, icon left, label in its own frame right of the icon.
  const gearBtn = settingButton("", [w - 148, 10, 72, 32], "fp-settings");
  const gearImg = quiet(() => cls("UIImage").call("systemImageNamed:", "gearshape.fill"));
  if (gearImg) {
    const gi = cls("UIImageView").alloc().initWithFrame_([8, 7, 18, 18]);
    gi.setImage_(gearImg);
    quiet(() => gi.setTintColor_(color("labelColor")));
    gi.setContentMode_(1);
    gi.setUserInteractionEnabled_(false);
    gearBtn.addSubview_(gi);
  }
  gearBtn.addSubview_(settingLabel("设置", [30, 2, 38, 28], 16, 1));
  ui.appPanel.addSubview_(gearBtn);
  ui.appPanel.addSubview_(settingButton("关闭", [w - 68, 10, 52, 32], "fp-apps-close"));
  appSearchField = cls("UITextField").alloc().initWithFrame_([16, 48, w - 32, 36]);
  quiet(() => appSearchField.setPlaceholder_("搜索应用"));
  quiet(() => appSearchField.setText_(appSearchText));
  quiet(() => appSearchField.setBorderStyle_(3));   // rounded rect
  quiet(() => appSearchField.setAutocorrectionType_(1));
  ui.appPanel.addSubview_(appSearchField);
  const scroll = cls("UIScrollView").alloc().initWithFrame_([0, 92, w, h - 92]);
  ui.appPanel.addSubview_(scroll);
  appPanelScroll = scroll;
  const q = appSearchText.trim().toLowerCase();
  const all = allApps().filter(a => !q || a.name.toLowerCase().includes(q) ||
    a.bid.toLowerCase().includes(q));
  appPanelBids = [];
  let y = 8;
  const section = (title, list) => {
    if (!list.length) return;
    scroll.addSubview_(settingLabel(title, [16, y, 160, 24], 14, 0));
    y += 28;
    list.forEach((a, i) => {
      const idx = appPanelBids.length;
      appPanelBids.push(a.bid);
      appCell(scroll, a, 12 + (i % 4) * 72, y + Math.floor(i / 4) * 88, idx);
    });
    y += Math.ceil(list.length / 4) * 88 + 10;
  };
  // Four-grid is for ADDING apps to the sidebar (tap = add/remove),
  // split system / user apps; it never opens a pane.
  const sysApps = all.filter(a => a.group === "system"),
        userApps = all.filter(a => a.group === "user"),
        otherApps = all.filter(a => a.group === "other");
  section("系统应用", sysApps);
  section("用户应用", userApps);
  section("其他应用", otherApps);   // native FPOtherSection, shown not dropped
  if (!all.length) scroll.addSubview_(settingLabel("没有找到应用", [16, y + 8, 160, 24], 14, 0));
  quiet(() => scroll.setContentSize_([w, y + 16]));
  if (inPlace) quiet(() => scroll.setContentOffset_([0, Math.max(0,
    Math.min(appPanelScrollY, Math.max(0, y + 16 - (h - 92))))]));
  placeLogical(ui.appPanel, [px, py, w, h]);
  ui.window.bringSubviewToFront_(ui.appPanel);
  ui.appPanel.setHidden_(false);
  ui.window.setHidden_(false);
  appPanelShown = true;
  if (!wasShown && !inPlace) { appPanelAnimToken++;
    animatePanelIn(ui.appPanel, "fp.apppanel", 0.36); }
  log("FlankPane: app panel", inPlace ? "refreshed in place" : "shown",
      "(four-grid add apps) system", sysApps.length,
      "user", userApps.length, "other", otherApps.length,
      panelLiquid ? "liquid glass (UIGlassEffect style 1)" : "blur fallback",
      q ? "search " + q : "tap adds to sidebar");
  // Search without a delegate (pump-safe): poll the field while shown.
  const token = ++appSearchToken;
  const poll = () => {
    if (token !== appSearchToken || !appPanelShown) return;
    const text = String(quiet(() => appSearchField.text()) || "");
    if (text !== appSearchText) { showAppPanel(text); return; }
    after(0.35, poll);
  };
  after(0.35, poll);
}
function hideAppPanel() {
  const wasShown = appPanelShown;
  appPanelShown = false;
  appSearchToken++;
  quiet(() => appSearchField && appSearchField.resignFirstResponder());
  if (!ui || !ui.appPanel) return;
  if (!wasShown || quiet(() => ui.appPanel.isHidden())) {
    ui.appPanel.setHidden_(true); return;
  }
  const token = ++appPanelAnimToken;
  animatePanelOut(ui.appPanel, "fp.apppanel", 0.26,
                  () => token === appPanelAnimToken && !appPanelShown, () => {});
}
// Rail slide: tucked is logical +80 x (off the right edge). Layer
// translation is parent-space, so landscape slides along portrait y:
// direction 3 tucked = +80y (toward portrait bottom), 4 = -80y.
function railSlide() {
  return currentOrientation === 3 ? { path: "transform.translation.y", tucked: 80 }
       : currentOrientation === 4 ? { path: "transform.translation.y", tucked: -80 }
       : { path: "transform.translation.x", tucked: 80 };
}
function hideSidebar() {
  hideSettingsPanel();
  hideAppPanel();
  if (sidebarShown) log("FlankPane: sidebar hidden (tap outside / parked)");
  sidebarToken++; sidebarShown = false;
  if (!ui) return;
  if (!quiet(() => ui.sidebar.isHidden())) {
    // .36s spring-anticipation out to tucked (+80), backdrop fades, then hide;
    // layer-only like v0.7.9, model geometry stays at the final frame
    const slide = railSlide();
    const txFrom = animCurrent(railTxTrack, 0);
    const opFrom = animCurrent(railOpTrack, 1);
    const bdFrom = animCurrent(backdropOpTrack, 1);
    layerAnim(ui.sidebar, "fp.rail.tx", slide.path, txFrom, slide.tucked, 0.36, 9);
    // Dim and rail fade finish ahead of the slide: depth first, then
    // the capsule leaves (v1.6.14; same curves, split durations only).
    layerAnim(ui.sidebar, "fp.rail.opacity", "opacity", opFrom, 0, 0.28, 9);
    layerAnim(ui.backdrop, "fp.backdrop.opacity", "opacity", bdFrom, 0, 0.28, 9);
    railTxTrack = { from: txFrom, to: slide.tucked, at: Date.now(), dur: 0.36, curve: 9 };
    railOpTrack = { from: opFrom, to: 0, at: Date.now(), dur: 0.28, curve: 9 };
    backdropOpTrack = { from: bdFrom, to: 0, at: Date.now(), dur: 0.28, curve: 9 };
    const token = sidebarToken;
    after(0.38, () => { if (token === sidebarToken && ui && !sidebarShown) {
      ui.sidebar.setHidden_(true); ui.backdrop.setHidden_(true);
      ui.sidebar.setAlpha_(0); ui.backdrop.setAlpha_(0);
      clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]);
      clearLayerAnims(ui.backdrop, ["fp.backdrop.opacity"]); } });
  } else ui.backdrop.setHidden_(true);
}
function toggleSidebar() { if (sidebarShown) hideSidebar(); else showSidebar(); }
// Native rail (FPHost layoutRadialIconsInBounds + rebuildMenu): 64 wide,
// vertically centred, 8pt from the right edge, corner 22, system-material
// blur at SidebarOpacity (0.4), 44pt icons at x=10 on 60pt rows, icon corner
// 13 with a white .38 border, dim backdrop (0.10) tap-outside closes, no
// auto-hide. Springs in from tucked +80 over .42s.
function showSidebar(inPlace) {
  if (!build()) return;
  const sections = sidebarSections(), bids = sections.bids;
  if (!bids.length) { log("FlankPane: sidebar empty; open an app by long-press first"); return; }
  const sepExtra = (sections.recent.length && sections.fixed.length) ? 17 : 0;
  const [sw, sh] = logicalSize(), w = 64;
  const visible = Math.min(bids.length, sections.visible || 8);
  // Landscape interface height is the short side: cap the rail, the
  // icon area scrolls (Perez: sidebar must come out on the right).
  const h = Math.min(visible * 60 + 64 + sepExtra, sh - 16);
  const contentH = bids.length * 60 + 10 + sepExtra;
  if (ui.sidebarScroll) sidebarScrollY = Number((quiet(() => ui.sidebarScroll.contentOffset()) || [0,0])[1]) || 0;
  const opacity = Math.min(1, Math.max(0.2, Number(readPref("sidebarOpacity")) || 0.4));
  sidebarDisabled = bids.map(bid => !!frontApp && bid === frontApp);
  const railX = sw - w - 8, railY = Math.round((sh - h) / 2);
  // Rebuilding the whole rail (glass, scroll, every row/icon/gesture
  // through the bridge) on every show hitched the first slide frames.
  // Content unchanged -> reuse the built rail and only animate.
  const railSig = [bids.join(","), sidebarDisabled.join(""), visible,
                   opacity, sw, sh, sepExtra, currentOrientation, h].join("|");
  const reuseRail = ui.sidebarSig === railSig && sidebarRows.length === bids.length &&
                    !!ui.sidebarScroll;
  if (reuseRail) {
    sidebarBids = bids; lastRailHighlight = -2;
    sidebarRows.forEach((row, i) => safe("rail reset", () => {
      row.setTransform_([1, 0, 0, 1, 0, 0]);
      row.setAlpha_(sidebarDisabled[i] ? 0.45 : 1);
      clearLayerAnims(row, ["fp.rail.highlight.scale", "fp.rail.highlight.opacity"]);
    }));
    railHighlightTracks = [];
  } else {
  ui.sidebarSig = railSig;
  each(ui.sidebar.subviews(), sub => sub.removeFromSuperview());
  sidebarBids = bids; sidebarRows = []; sidebarRowFrames = [];
  lastRailHighlight = -2; railHighlightTracks = [];
  // System Liquid Glass like App Library (UIGlassEffect clear style 1,
  // interactive, capsule radius 32 = rail width/2): guarded probe, any
  // failure falls back to systemMaterial blur. Alpha stays 1 (alpha < 1
  // on an effect view forces an offscreen pass and dulls the material).
  let blur = quiet(() => {
    const ge = cls("UIGlassEffect");
    if (!ge || !has(ge, "effectWithStyle:")) return null;
    const effect = ge.call("effectWithStyle:", 1);   // clear, system App Library look
    if (!effect) return null;
    quiet(() => effect.setInteractive_(true));
    return cls("UIVisualEffectView").alloc().call("initWithEffect:", effect);
  });
  const liquid = !!blur;
  if (!blur) blur = quiet(() => cls("UIVisualEffectView").alloc().call("initWithEffect:",
    cls("UIBlurEffect").call("effectWithStyle:", 8)));   // systemMaterial-ish fallback
  if (blur) {
    blur.setFrame_([0, 0, w, h]); blur.setAlpha_(liquid ? 1 : opacity);
    blur.setClipsToBounds_(true); blur.layer().setCornerRadius_(liquid ? 32 : 22);
    blur.setUserInteractionEnabled_(false);
    ui.sidebar.addSubview_(blur);
    ui.sidebar.setBackgroundColor_(color("clearColor"));
    log("FlankPane: sidebar material", liquid ? "liquid glass clear capsule (UIGlassEffect style 1)" : "blur fallback");
  } else {
    ui.sidebar.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(opacity + 0.35));
  }
  const railScroll = cls("UIScrollView").alloc().initWithFrame_([0, 0, w, h - 60]);
  quiet(() => railScroll.setShowsVerticalScrollIndicator_(false));
  quiet(() => railScroll.setAlwaysBounceVertical_(true));
  quiet(() => railScroll.setDelaysContentTouches_(false));
  quiet(() => railScroll.setCanCancelContentTouches_(true));
  quiet(() => railScroll.setContentSize_([w, contentH]));
  ui.sidebar.addSubview_(railScroll);
  ui.sidebarScroll = railScroll;
  quiet(() => railScroll.setContentOffset_([0, Math.max(0, Math.min(sidebarScrollY, Math.max(0, contentH - (h - 60))))]));
  if (sepExtra) {   // separator between recent (top) and pinned (below)
    const sep = cls("UIView").alloc().initWithFrame_(
      [14, 10 + sections.recent.length * 60 - 5, 36, 1]);
    sep.setBackgroundColor_(color("labelColor").colorWithAlphaComponent_(0.28));
    sep.setUserInteractionEnabled_(false);
    railScroll.addSubview_(sep);
  }
  bids.forEach((bid, i) => {
    const rowY = 10 + i * 60 + (sepExtra && i >= sections.recent.length ? sepExtra : 0);
    const row = cls("UIView").alloc().initWithFrame_([10, rowY, 44, 44]);
    row.setBackgroundColor_(color("systemGrayColor").colorWithAlphaComponent_(0.60));
    row.layer().setCornerRadius_(13);
    // no layer border color (resident crash); plain rounded icon row
    row.setClipsToBounds_(true);
    const icon = cls("UIImageView").alloc().initWithFrame_([0, 0, 44, 44]);
    const img = iconOf(bid);
    if (img) icon.setImage_(img);
    icon.setContentMode_(2);           // aspect fill, like native
    icon.setUserInteractionEnabled_(false);
    row.addSubview_(icon);
    if (sidebarDisabled[i]) {   // current full-screen app: grey, unpickable
      const grey = cls("UIView").alloc().initWithFrame_([0, 0, 44, 44]);
      grey.setBackgroundColor_(color("systemGrayColor").colorWithAlphaComponent_(0.55));
      grey.setUserInteractionEnabled_(false);
      row.addSubview_(grey);
      row.setAlpha_(0.45);
    }
    // no blue pin dot on sidebar rows (Perez); panel keeps 已添加 mark
    railScroll.addSubview_(row);
    sidebarRows.push(row);
    sidebarRowFrames.push([railX + 10, railY + rowY, 44, 44]);
    gesture("UITapGestureRecognizer", "fp-pick-" + i, row);
    const hold = gesture("UILongPressGestureRecognizer", "fp-pin-" + i, row);
    quiet(() => hold.setMinimumPressDuration_(0.45));
  });
  // Four-grid row fixed at the very bottom (photo): opens the add-apps
  // panel (system/user apps + settings gear inside); tap adds to sidebar.
  const grid = cls("UIView").alloc().initWithFrame_([10, h - 54, 44, 44]);
  grid.setBackgroundColor_(color("systemGrayColor").colorWithAlphaComponent_(0.35));
  grid.layer().setCornerRadius_(22);
  grid.setClipsToBounds_(true);
  const gridImg = quiet(() => cls("UIImage").call("systemImageNamed:", "square.grid.2x2.fill"));
  if (gridImg) {
    const gi2 = cls("UIImageView").alloc().initWithFrame_([10, 10, 24, 24]);
    gi2.setImage_(gridImg);
    quiet(() => gi2.setTintColor_(color("labelColor")));
    gi2.setContentMode_(1);
    gi2.setUserInteractionEnabled_(false);
    grid.addSubview_(gi2);
  } else {
    [[9,9],[24,9],[9,24],[24,24]].forEach(pt => {
      const sq = cls("UIView").alloc().initWithFrame_([pt[0], pt[1], 11, 11]);
      sq.setBackgroundColor_(color("labelColor"));
      sq.layer().setCornerRadius_(3);
      sq.setUserInteractionEnabled_(false);
      grid.addSubview_(sq);
    });
  }
  ui.sidebar.addSubview_(grid);
  gesture("UITapGestureRecognizer", "fp-apps", grid);
  }   // end rail rebuild (skipped when reusing)
  // Logical frame: rail x is exactly logicalW - 64 - 8 (native 8pt from
  // the right edge); landscape quarter-turns the rail view itself onto
  // that edge (bounds+centre+rotation, no root container).
  placeLogical(ui.sidebar, [railX, railY, w, h]);
  ui.sidebar.setUserInteractionEnabled_(true);
  // Backdrop must cover the whole screen and sit above pane/areas/trigger
  // (only the rail above it), or tap-outside falls through to the pane /
  // trigger strip and the rail never auto-collapses. Reset its frame and
  // transform every show -- it was built once at the first screen size.
  const [pw, ph] = screenSize();   // backdrop: portrait full screen always
  ui.backdrop.setTransform_([1, 0, 0, 1, 0, 0]);
  ui.backdrop.setFrame_([0, 0, pw, ph]);
  ui.backdrop.setUserInteractionEnabled_(true);
  ui.window.bringSubviewToFront_(ui.backdrop);
  ui.window.bringSubviewToFront_(ui.sidebar);
  if (appPanelShown) ui.window.bringSubviewToFront_(ui.appPanel);
  ui.backdrop.setHidden_(false);
  ui.sidebar.setHidden_(false);
  ui.window.setHidden_(false);
  ++sidebarToken;
  ui.sidebar.setAlpha_(1);
  ui.backdrop.setAlpha_(1);
  clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]);
  clearLayerAnims(ui.backdrop, ["fp.backdrop.opacity"]);
  if (!inPlace) {   // in-place refresh: no slide-in replay (Perez)
    const slide = railSlide();
    const txFrom = animCurrent(railTxTrack, slide.tucked);
    const opFrom = animCurrent(railOpTrack, 0);
    const bdFrom = animCurrent(backdropOpTrack, 0);
    layerAnim(ui.sidebar, "fp.rail.tx", slide.path, txFrom, 0, 0.42, 10);
    layerAnim(ui.sidebar, "fp.rail.opacity", "opacity", opFrom, 1, 0.30, 10);
    layerAnim(ui.backdrop, "fp.backdrop.opacity", "opacity", bdFrom, 1, 0.32, 10);
    railTxTrack = { from: txFrom, to: 0, at: Date.now(), dur: 0.42, curve: 10 };
    railOpTrack = { from: opFrom, to: 1, at: Date.now(), dur: 0.30, curve: 10 };
    backdropOpTrack = { from: bdFrom, to: 1, at: Date.now(), dur: 0.32, curve: 10 };
  }
  sidebarShown = true;
  const token = sidebarToken;
  // Settle reassert: if the slide-in animation's model/presentation state
  // drifted (beginsFromCurrentState + a previous hide in flight), the rail
  // could rest a few pt off the edge / partly off-screen. Pin the final
  // geometry once the .42s animation is done, token-guarded.
  after(0.44, () => { if (token === sidebarToken && ui && sidebarShown) {
    clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]);
    clearLayerAnims(ui.backdrop, ["fp.backdrop.opacity"]);
    placeLogical(ui.sidebar, [railX, railY, w, h]);
    ui.sidebar.setAlpha_(1);
    ui.backdrop.setFrame_([0, 0, pw, ph]);
    ui.backdrop.setAlpha_(1);
    ui.window.bringSubviewToFront_(ui.backdrop);
    ui.window.bringSubviewToFront_(ui.sidebar);
    if (appPanelShown) ui.window.bringSubviewToFront_(ui.appPanel);
    log("FlankPane: sidebar settled x", railX, "right margin 8",
        "direction", currentOrientation);
  } });
  log("FlankPane: sidebar shown recent", sections.recent.join(",") || "-",
      "fixed", sections.fixed.join(",") || "-",
      sepExtra ? "separator" : "no-separator",
      frontApp && bids.includes(frontApp) ? "current-fullscreen-disabled " + frontApp : "",
      "scrollable contentH", contentH, "visible", visible);
}
function sidebarRowFrame(i) {
  const f = sidebarRowFrames[i]; if (!f) return null;
  const off = ui && ui.sidebarScroll ? Number((quiet(() => ui.sidebarScroll.contentOffset()) || [0,0])[1]) || 0 : 0;
  // Stored logical; highlight/origin work in portrait window coords.
  return logicalRectBBox([f[0], f[1] - off, f[2], f[3]]);
}
let lastRailHighlight = -2, railHighlightTracks = []; // no haptic (Perez)
function highlightSidebarAt(point) {
  let hit = -1;
  if (point) sidebarRowFrames.forEach((base, i) => { const f = sidebarRowFrame(i);
    // Drag-select needs the finger on the row itself.
    if (point[0] >= f[0] && point[0] < f[0] + f[2] &&
        point[1] >= f[1] && point[1] < f[1] + f[3]) hit = i;
  });
  if (hit >= 0 && sidebarDisabled[hit]) hit = -1;   // grey current app: no drag-select
  // Same row as last event: no bridge calls at all. Pan changed
  // events fire per frame; re-setting every row's transform/alpha each
  // time was the drag-select stutter.
  if (hit === lastRailHighlight) return hit;
  const changed = true;
  // Only rows whose scale/alpha actually change get bridge calls:
  // hit->hit touches 2 rows, entering/leaving the dimmed state all.
  const prevHit = lastRailHighlight;
  sidebarRows.forEach((row, i) => {
    if (prevHit >= 0 && hit >= 0 && i !== prevHit && i !== hit) return;
    safe("rail highlight", () => {
    // Highlight without layer border color: scale + alpha only. Model
    // values land instantly (hit-testing/selection unchanged); on a
    // hit change the presentation eases between them on the soft
    // spring instead of snapping icon to icon during a drag-select.
    const sc = i === hit ? 1.28 : 1;
    const prevSc = i === lastRailHighlight ? 1.28 : 1;
    const alpha = sidebarDisabled[i] ? 0.45 : (hit < 0 || i === hit ? 1 : 0.55);
    const prevAlpha = sidebarDisabled[i] ? 0.45 :
      (lastRailHighlight < 0 || i === lastRailHighlight ? 1 : 0.55);
    row.setTransform_([sc, 0, 0, sc, 0, 0]);
    row.setAlpha_(alpha);
    if (changed && (sc !== prevSc || alpha !== prevAlpha)) {
      // Continue from the visible mid-zoom value, not the model value:
      // sliding quickly across rows otherwise snaps each icon back
      // before zooming again (PullOver beginsFromCurrentState).
      const tr = railHighlightTracks[i] || {};
      const scFrom = animCurrent(tr.scale, prevSc);
      const opFrom = animCurrent(tr.opacity, prevAlpha);
      if (sc !== prevSc) {
        layerAnim(row, "fp.rail.highlight.scale", "transform.scale", scFrom, sc, 0.20, 10);
        tr.scale = { from: scFrom, to: sc, at: Date.now(), dur: 0.20, curve: 10 };
      }
      if (alpha !== prevAlpha) {
        layerAnim(row, "fp.rail.highlight.opacity", "opacity", opFrom, alpha, 0.20, 10);
        tr.opacity = { from: opFrom, to: alpha, at: Date.now(), dur: 0.20, curve: 10 };
      }
      railHighlightTracks[i] = tr;
    }
    });
  });
  lastRailHighlight = hit;
  return hit;
}

// ---- open / minimize / close ----
function openPane(bid, originRect) {
  if (!enabled || !bid) return;
  bid = String(bid);
  if (pendingBid) {                    // an open is already in flight: no double host
    log("FlankPane: open ignored for", bid, "(already opening", pendingBid + ")");
    return;
  }
  if (openBid === bid && hosted) { closePane(); return; }
  if (bid === frontApp) { log("FlankPane:", bid, "is already open full screen, not hosting it"); return; }
  if (!build()) return;
  const originIdx = sidebarBids.indexOf(bid);
  const rect = originRect || (originIdx >= 0 ? sidebarRowFrame(originIdx) : null);
  paneOrigin = rect ? { bid, rect: rect.slice() } : null;
  const switching = !!hosted;
  if (switching) log("FlankPane: switching from", openBid, "to", bid, "-- tearing down first");
  closePane();                                   // one pane at a time
  openBid = bid;
  frame = storedFrame(bid) || defaultFrame();
  safe("save recent", () => {
    const recents = String(readPref("recents") || "").split(",").map(s => s.trim()).filter(s => s && s !== bid);
    recents.unshift(bid);
    storePref("recents", recents.slice(0, 8).join(","));
  });
  layout();
  applyNativeShadow();
  // No launch icon cover (Perez): open straight to content.
  ui.pane.setHidden_(false);
  setChromeVisible(true);
  animatePaneIn();
  ui.window.setHidden_(false);
  ui.window.bringSubviewToFront_(ui.pane);
  raiseAreas();
  pendingBid = bid;
  log("FlankPane: opening", bid);
  const id = ++openId;
  // After tearing down a presenter, give SpringBoard a tick to
  // settle before creating the next presenter in the same turn -- same-turn
  // deactivate/invalidate + create/activate resprang on device (v0.6.4).
  if (switching) after(0.08, () => { log("FlankPane: switch settle done, hosting", bid);
                                     inTurn(() => waitForScene(bid, id, 0)); });
  else inTurn(() => waitForScene(bid, id, 0));
}
function minimizePane() {
  // Minimize = close (Perez), but with the native close animation:
  // .30s shrink + fade first, unhost only when the animation finishes.
  // No backgrounded/occluded scene writes -- true-background minimize
  // rebooted the phone. Sidebar tap reopens the app from scratch.
  if (!openBid || !ui) return;
  // v0.7.9 double insurance: no minimize path (area tap is the only
  // caller today) may close the pane right after a notification pull.
  if (Date.now() < notifSuppressAreaUntil) {
    log("FlankPane: minimize suppressed after notification pull"); return;
  }
  const bid = openBid;
  resetKeyboardState();
  saveFrame();
  hideSidebar();
  log("FlankPane: minimized", bid, "(closing after animation; reopen from the sidebar)");
  animatePaneOut(() => { if (openBid === bid) closePane(); });
}
function closePane() {
  openId++; pendingBid = null;
  saveFrame();
  // Clear openBid BEFORE teardown: hooks firing during unhost must not
  // see stale state fighting the next hosted app.
  openBid = null; resetKeyboardState();
  if (ui) { ui.pane.setHidden_(true); setChromeVisible(false); }  // hide BEFORE unhost: presenter teardown must not flash content
  inTurn(unhost);
  log("FlankPane: closed");
}

// ---- gestures: recognizer name says which one; anything else is iOS's own ----
function onPan(g, kind) {
  const state = Number(g.state());               // 1 began, 2 changed, 3 ended, 4 cancelled
  if (kind === "fp-trigger-pan") {
    // Native handlePan: inward >= 12 opens the rail mid-drag, dragging over
    // an icon highlights it (blue 4pt border), releasing on it selects it;
    // cancelling a drag that opened the rail dismisses it again.
    if (state === 1) { triggerDrag = { opened: false, wasShown: sidebarShown, hit: -1 }; return; }
    if (!triggerDrag) triggerDrag = { opened: false, wasShown: sidebarShown, hit: -1 };
    const t = quiet(() => g.translationInView_(ui.window)) || [0, 0];
    if (Math.abs(t[0]) > 12 || Math.abs(t[1]) > 12) triggerDrag.moved = true;
    if (state >= 4) {
      if (triggerDrag.opened && !triggerDrag.wasShown) hideSidebar();
      triggerDrag = null; highlightSidebarAt(null); return;
    }
    if (!triggerDrag.opened && triggerInward(t) >= 12 && state !== 3) {
      triggerDrag.opened = true; showSidebar();
    }
    if (sidebarShown) {
      const point = quiet(() => g.locationInView_(ui.window));
      triggerDrag.hit = highlightSidebarAt(point);
    }
    if (state === 3) {
      const hit = triggerDrag.hit, opened = triggerDrag.opened;
      triggerDrag = null; highlightSidebarAt(null);
      if (hit >= 0 && sidebarBids[hit]) { const r = sidebarRowFrame(hit); hideSidebar(); openPane(sidebarBids[hit], r); }
      else if (!opened && triggerInward(t) > 20) showSidebar();
    }
    return;
  }
  if (!frame) return;
  const isCorner = kind.indexOf("fp-corner-") === 0;
  const isHold = kind.indexOf("-hold") > 0 || isCorner;
  if (state === 1) {
    const startRaw = quiet(() => g.locationInView_(ui.window)) || null;
    const start = startRaw ? portraitToLogical(startRaw) : null;
    drag = { kind, f: frame.slice(), start };
    if (isCorner) {                    // native resizeCenter/startDistance
      const lift = keyboardGeometry().lift;
      drag.center = [frame[0] + frame[2] / 2, frame[1] - lift + frame[3] / 2];
      drag.lift = lift;
      drag.startDistance = Math.max(1, start
        ? Math.hypot(start[0] - drag.center[0], start[1] - drag.center[1]) : 1);
      log("FlankPane: corner long-press resize", kind,
          "36pt handle .35s centre-anchored startDistance",
          Math.round(drag.startDistance));
    }
    return;
  }
  if (!drag || drag.kind !== kind) return;
  const [sw, sh] = logicalSize(), f = drag.f;
  let tRaw = quiet(() => g.translationInView_(ui.window));
  let t = tRaw ? logicalDelta(tRaw) : null;
  if (isHold) {                        // long-press: derive delta from location
    const locRaw = quiet(() => g.locationInView_(ui.window));
    const loc = locRaw ? portraitToLogical(locRaw) : null;
    t = (loc && drag.start) ? [loc[0] - drag.start[0], loc[1] - drag.start[1]] : [0, 0];
  }
  if (!t) t = [0, 0];
  if (kind === "fp-area-move") {
    frame = [Math.min(Math.max(f[0] + t[0], -f[2] + 60), sw - 60),
             Math.min(Math.max(f[1] + t[1], 0), sh - 40), f[2], f[3]];
  } else if (kind === "fp-area-pinch") {
    // Pinch an up/down area: centre-anchored resize, aspect locked.
    const ratio = paneRatio(), cx = f[0] + f[2] / 2, cy = f[1] + f[3] / 2;
    const scale = Number(quiet(() => g.scale())) || 1;
    const w = Math.round(Math.min(Math.max(f[2] * scale, 160), sw, sh / ratio));
    frame = frameForWidth(cx - w / 2, cy - w * ratio / 2, w);
  } else if (isCorner) {
    // Native moveWindow: resizing: factor = distance/startDistance,
    // scale clamped .35..viewport limit, centre anchored, 9:16 kept.
    const ratio = paneRatio(), locRaw = quiet(() => g.locationInView_(ui.window));
    const loc = locRaw ? portraitToLogical(locRaw) : null;
    const distance = loc ? Math.hypot(loc[0] - drag.center[0], loc[1] - drag.center[1]) : drag.startDistance;
    const maxW = Math.min(sw, Math.round(sh / ratio));
    const w = Math.round(Math.min(Math.max(f[2] * distance / drag.startDistance, 160), maxW));
    const h = Math.round(w * ratio);
    frame = [Math.round(Math.min(Math.max(drag.center[0] - w / 2, 0), sw - w)),
             Math.round(Math.min(Math.max(drag.center[1] - h / 2 + drag.lift, 0), sh - h)), w, h];
  } else {                            // fp-resize (kept): aspect, dominant axis
    const ratio = paneRatio();
    const dw = Math.abs(t[0]) >= Math.abs(t[1]) / ratio ? t[0] : t[1] / ratio;
    const maxW = Math.min(sw - f[0], (sh - f[1]) / ratio);
    const w = Math.round(Math.min(Math.max(f[2] + dw, Math.min(160, maxW)), maxW));
    frame = [f[0], f[1], w, Math.round(w * ratio)];
  }
  layout();
  if (state >= 3) {
    drag = null;
    // typing frame is full screen: drag/resize must not overwrite frame9
    saveFrame();
    reassert(kind === "fp-area-pinch" || kind === "fp-resize" || isCorner ? "resize-end" : "drag-end");
  }
}
function gestured(name, g) {
  if (name === "fp-notif-pull") onNotifPull(g);
  else if (name === "fp-notif-tap") onNotifTap();
  else if (name === "fp-backdrop") hideSidebar();
  else if (name === "fp-apps") { if (appPanelShown) hideAppPanel(); else { hideSettingsPanel(); showAppPanel(""); } }
  else if (name === "fp-apps-close") hideAppPanel();
  else if (name.indexOf("fp-apppin-") === 0) {
    if (Number(quiet(() => g.state())) === 1)
      togglePin(appPanelBids[Number(name.slice(10))]);
  }
  else if (name.indexOf("fp-app-") === 0) {
    // Four-grid adds apps to the sidebar; tapping never opens a pane.
    const bid = appPanelBids[Number(name.slice(7))];
    if (bid) { log("FlankPane: app panel", pinnedApps().includes(bid) ? "remove" : "add", bid); togglePin(bid); }
  }
  else if (name === "fp-settings") { if (settingsShown) hideSettingsPanel(); else { hideAppPanel(); showSettingsPanel(); } }
  else if (name === "fp-set-close") hideSettingsPanel();
  else if (name.indexOf("fp-set-") === 0) {
    const parts = name.slice(7).split("-");
    adjustSetting(Number(parts[0]), parts[1]);
  }
  else if (name === "fp-area-top" || name === "fp-area-bottom") {
    if (Date.now() < notifSuppressAreaUntil)
      log("FlankPane: area tap suppressed after notification pull");
    else minimizePane();
  }
  else if (name.indexOf("fp-pin-") === 0) {
    if (Number(quiet(() => g.state())) === 1)   // began only, once per hold
      togglePin(sidebarBids[Number(name.slice(7))]);
  }
  else if (name.indexOf("fp-pick-") === 0) {
    const idx = Number(name.slice(8)), bid = sidebarBids[idx], r = sidebarRowFrame(idx);
    if (bid && bid === frontApp) {
      log("FlankPane: sidebar pick ignored,", bid, "is current full-screen app (grey, disabled)");
      return;
    }
    hideSidebar();
    if (bid) openPane(bid, r);
  } else onPan(g, name);
}
hook(TARGET, ACTION, (self, orig, recognizer) => {
  const name = drag ? drag.kind : quiet(() => recognizer.name());
  if (!name || String(name).indexOf("fp-") !== 0) return orig();
  try { gestured(String(name), recognizer); } catch (e) { log("FlankPane gesture", String(name), String(e)); }
});

// Keep the pane foreground and the keyboard locked while it is up. Native
// policy (FPHost FPRefresh/FPRecoverSidebarInput): the overlay window stays
// alive across system surfaces at level 100 -- NC/CC/CoverSheet cover it
// naturally, lockstate pulses never hide/minimize the host, and the hosted
// page is never torn down by an interruption. Mirror that: reassert also
// re-shows our window/pane if anything hid them while a pane is open.
if (typeof every === "function") every(3, () => {
  try {
    if (ui && enabled && openBid && !paneClosing) {
      ui.window.setHidden_(false); ui.pane.setHidden_(false); setChromeVisible(true);
    }
    // Capture-strip leak belt: the 8s timer is primary; if it was lost,
    // keep-alive still clears a strip older than 9s (level 2500 top taps).
    if (notifCaptureShown && notifCaptureShownAt &&
        Date.now() - notifCaptureShownAt > 9000)
      clearNotifCapture("capture stale keep-alive");
    reassert("keep-alive");
    scheduleOrientation("keep-alive"); // v1.6.19 periodic recheck
    // Present-only apps may never send a down event: if the EXACT
    // keyboard window (didPresent) is hidden/off-screen at a keep-alive
    // tick while we are in typing shape, that is a dismissal -- restore
    // 9:16. Lookup-stale inference stays banned (v1.2.1).
    if (hosted && lastKeyUp === true &&
        exactKeyboardVisible() === false) {
      log("FlankPane: keyboard exact window hidden -> down (restore 9:16)");
      const [, sh2] = screenSize();
      keyboardAt("exact-window", false, [0, sh2, screenSize()[0], 0]);
    }
    // Deliberately NO keyboard down inference from window LOOKUP here. Device v1.2.1: the
    // keyboard first came up correctly (input bar exposed), then a few
    // seconds later keep-alive saw the keyboard window reference gone /
    // hidden / off-frame and restored shift 127->0 while the keyboard
    // was still on screen, covering the input bar again. A stale or
    // recreated keyboard window is not a dismissal. Only a real down
    // event from switcher/arbiter may restore the 9:16 shape.
  } catch (e) { log("FlankPane keep-alive:", String(e)); }
});
hook("SBLockStateAggregator", "_updateLockState", (self, orig) => {
  orig();
  try {
    const locked = has(self, "lockState") && Number(quiet(() => self.lockState())) !== 0;
    if (locked) { if (sidebarShown) hideSidebar(); clearNotifCapture("lock"); }
    else if (hosted) reassertSoon("unlock");
  } catch (e) { log("FlankPane lockstate:", String(e)); }
});
// Going home backgrounds every app, the hosted one too: re-foreground after.
hook("SpringBoard", "frontDisplayDidChange:", (self, orig, display) => {
  orig();
  try {
    frontApp = (display && has(display, "bundleIdentifier"))
      ? quiet(() => display.bundleIdentifier()) : null;
    scheduleOrientation("front-change");
    after(0.6, () => scheduleOrientation("front-change-settled"));
    if (hosted && frontApp !== hosted.bid) {
      after(0.4, () => reassert("front-change"));
      after(1.2, () => reassert("front-change-settled"));
    }
  } catch (e) { log("FlankPane front-change:", String(e)); }
});
// Intercept, don't repair: while the pane is up, the system periodically
// tries to reset the hosted scene to full screen (background app opened and
// closed, home, switcher). Like native FlankPane (and MilkyWay's native
// hook), rewrite the incoming settings to the pane's target BEFORE orig
// runs, so the canvas never goes wrong and there is no flash of repair.
// The hosted scene is recognised by its identifier (object identity is not
// trusted through pump proxies); if that fails, the debounced reassert
// below still fixes it after the fact as a fallback.
let interceptCount = 0;
function isHostedScene(self) {
  if (!hosted || !self) return false;
  const id = (has(self, "identifier") && quiet(() => self.identifier())) ||
             (has(self, "sceneIdentifier") && quiet(() => self.sceneIdentifier()));
  return !!id && String(id).indexOf(hosted.bid) >= 0;
}
function interceptSettings(self, settings) {
  if (!hosted || !frame || updatingSettings || !settings) return null;
  if (!isHostedScene(self)) return null;
  const target = sceneTargetFrame();
  const st = settingsState(settings);
  const curFg = st.fg, curFrame = st.frame, curOccluded = st.occluded;
  const frameOk = curFrame && target.every((n, i) => Math.round(curFrame[i]) === n);
  // fg+frame alone is not ours: switcher/app-switch pauses via
  // backgrounded/deactivationReasons while keeping fg and frame.
  if (curFg === true && frameOk && !curOccluded && !st.bg && !st.reasons &&
      displayBoundsOk(settings))
    return null; // ours, native running state + written reference
  const copy = quiet(() => settings.mutableCopy());
  if (!copy) return null;
  // Any failure while mutating the copy: drop it, orig runs with the
  // system's original settings untouched (pump-mode ObjC exceptions and
  // half-mutated settings both end SpringBoard).
  try {
    if (has(copy, "setForeground:")) copy.setForeground_(true);
    if (has(copy, "setBackgrounded:")) copy.setBackgrounded_(false);
    if (has(copy, "setOccluded:")) copy.setOccluded_(false);
    if (has(copy, "setDeactivationReasons:")) copy.setDeactivationReasons_(0);
    if (has(copy, "setFrame:")) copy.setFrame_(target);
    applyDisplayOverride(copy, settings);
  } catch (e) { log("FlankPane intercept settings failed, passing original:", String(e)); return null; }
  interceptCount++;
  if (interceptCount <= 5 || interceptCount % 50 === 0)
    log("FlankPane: scene settings intercepted (#" + interceptCount + ") fg", curFg,
        "bg", st.bg, "reasons", st.reasons,
        "frame", curFrame ? curFrame.map(n => Math.round(n)).join(",") : "?",
        "-> fg true frame " + target.join(","));
  return copy;
}
// Both updateSettings variants: app-switch/switcher transitions use the
// no-completion form too, and intercepting only the completion form let
// those pause the hosted scene (fg kept, backgrounded/reasons set),
// then the debounced reassert repaired it -- pause + flash. Intercept
// before orig either way. The debounced reassert still runs as the
// detached-view/alpha fallback, but layout() is signature-guarded, so
// with nothing drifted it is a true no-op and never flashes.
function onSceneSettings(self, orig, settings, context, completion) {
  let intercepted = null;
  try { intercepted = interceptSettings(self, settings); }
  catch (e) { log("FlankPane intercept:", String(e)); }
  const r = completion === undefined
    ? orig(intercepted || settings, context)
    : orig(intercepted || settings, context, completion);
  try {
    scheduleOrientation("scene-settings");
    if (hosted && !updatingSettings && isHostedScene(self))
      reassertSoon("scene-settings");
  } catch (e) { log("FlankPane scene-settings:", String(e)); }
  return r;
}
hook("FBScene", "updateSettings:withTransitionContext:completion:",
     (self, orig, settings, context, completion) =>
       onSceneSettings(self, orig, settings, context, completion));
hook("FBScene", "updateSettings:withTransitionContext:",
     (self, orig, settings, context) =>
       onSceneSettings(self, orig, settings, context));
// Native FPInstallOrientationHook: SBMainWorkspace orientation note,
// original first, then record + debounced readback of committed settings.
hook("SBMainWorkspace",
     "noteInterfaceOrientationChanged:duration:updateMirroredDisplays:force:logMessage:",
     (self, orig, direction, duration, mirrored, force, message) => {
       orig(direction, duration, mirrored, force, message);
       try {
         const d = validOrientation(direction);
         if (d) orientationNotification = d;
         scheduleOrientation("workspace");
       } catch (e) { log("FlankPane orientation note:", String(e)); }
     });

// PullOver-proved rotation notice: SBWallpaperController is told about
// every rotation. Original first, record + debounced readback like the
// workspace note above; detection only, no geometry in the hook.
hook("SBWallpaperController",
     "activeInterfaceOrientationDidChangeToOrientation:willAnimateWithDuration:fromOrientation:",
     (self, orig, to, duration, from) => {
       orig(to, duration, from);
       try {
         const d = validOrientation(to);
         if (d) orientationNotification = d;
         scheduleOrientation("wallpaper");
       } catch (e) { log("FlankPane wallpaper orientation:", String(e)); }
     });

// ---- notification banner pull-down (native NotificationPullFloat) ----
// Native FPNotificationFloat: the system owns the banner and its gestures;
// a downward-dominant pan (y > |x|) released at >= 24pt commits the pull
// (FPNCActionScope / FPNCPanRelease), opening the notification's app in the
// pane. Bundle id comes from the request's sectionIdentifier (FPNCBundle).
// JS version: hook the banner destination's appear/disappear (class seen in
// Notisland's log on this device, iOS 27), attach our own down-pan to the
// banner view targeting the same SBCaptureHardwareButton instance, and on
// commit dismiss the banner and openPane(bid). Every step is guarded: if
// the bundle id or view cannot be read, we only log and the banner behaves
// natively. Never valueForKey:, never lock anything to null.
function notifRequestOf(presentable) {
  const vc = has(presentable, "notificationViewController")
    ? quiet(() => presentable.notificationViewController()) : null;
  return (vc && has(vc, "notificationRequest")
    ? quiet(() => vc.notificationRequest()) : null) ||
    (has(presentable, "notificationRequest")
    ? quiet(() => presentable.notificationRequest()) : null);
}
function notifBundleId(presentable) {
  const req = notifRequestOf(presentable);
  const section = req && has(req, "sectionIdentifier")
    ? quiet(() => req.sectionIdentifier()) : null;
  const bid = section ? String(section) : "";
  if (!bid || bid.length > 255 || bid.indexOf(".") < 0 ||
      bid === "com.apple.springboard") return null;
  return bid;
}
function classNameOf(obj) {
  if (!obj) return "?";
  const n = (has(obj, "className") && quiet(() => obj.className())) ||
            quiet(() => obj.call("className")) || null;
  return n ? String(n) : "?";
}
function usableView(view) {
  // respondsToSelector_ takes the real selector, not the bridge name:
  // has(view, "addGestureRecognizer_") was always false on device (v0.7.0
  // "no banner view" even though the bundle id read fine via the same vc).
  return view && has(view, "addGestureRecognizer:") ? view : null;
}
function viewOfVC(vc) {
  if (!vc) return null;
  return usableView(has(vc, "viewIfLoaded") ? quiet(() => vc.viewIfLoaded()) : null) ||
         usableView(has(vc, "view") ? quiet(() => vc.view()) : null);
}
function findBannerViewInWindows() {
  // Last resort: walk the app windows' subviews (bounded) for a view whose
  // class name says notification/banner, near the top of the screen.
  const wins = has(app(), "windows") ? quiet(() => app().windows()) : null;
  let found = null, seen = 0;
  const walk = (view, depth) => {
    if (found || !view || depth > 6 || seen++ > 400) return;
    const name = classNameOf(view);
    if (/Notification|Banner/.test(name) && !/Window/.test(name)) {
      const f = has(view, "frame") ? parseFrame(quiet(() => view.frame())) : null;
      if (!f || f[1] < 200) { found = view; return; }
    }
    const subs = has(view, "subviews") ? quiet(() => view.subviews()) : null;
    each(subs, sub => walk(sub, depth + 1));
  };
  each(wins, w => walk(w, 0));
  return usableView(found);
}
function bannerViewOf(destination, presentable) {
  const vc = has(presentable, "notificationViewController")
    ? quiet(() => presentable.notificationViewController()) : null;
  let view = viewOfVC(vc);
  if (view) return { view, via: "notificationVC.view" };
  view = viewOfVC(presentable);
  if (view) return { view, via: "presentable.view" };
  const presented = destination && has(destination, "presentedPresentable")
    ? quiet(() => destination.presentedPresentable()) : null;
  view = viewOfVC(presented) ||
    viewOfVC(presented && has(presented, "notificationViewController")
      ? quiet(() => presented.notificationViewController()) : null);
  if (view) return { view, via: "destination.presentedPresentable" };
  const kids = vc && has(vc, "childViewControllers")
    ? quiet(() => vc.childViewControllers()) : null;
  each(kids, kid => { if (!view) view = viewOfVC(kid); });
  if (view) return { view, via: "childViewController.view" };
  view = findBannerViewInWindows();
  if (view) return { view, via: "window subview search" };
  return { view: null, via: "none (presentable " + classNameOf(presentable) +
           ", vc " + classNameOf(vc) + ")" };
}
function bannerFrameInWindow(view) {
  // Accumulate frame origins up the superview chain (each frame is in its
  // parent's coordinates). Only trust a plausible banner rect.
  let f = view && has(view, "frame") ? parseFrame(quiet(() => view.frame())) : null;
  if (!f) return null;
  let cur = has(view, "superview") ? quiet(() => view.superview()) : null;
  for (let depth = 0; cur && depth < 8 && !/Window/.test(classNameOf(cur)); depth++) {
    const pf = has(cur, "frame") ? parseFrame(quiet(() => cur.frame())) : null;
    if (pf) { f = [f[0] + pf[0], f[1] + pf[1], f[2], f[3]]; }
    cur = has(cur, "superview") ? quiet(() => cur.superview()) : null;
  }
  const [sw] = screenSize();
  if (!(f[2] > sw * 0.5 && f[3] >= 40 && f[3] <= 180 && f[1] >= 0 && f[1] < 240))
    return null;
  return f.map(n => Math.round(n));
}
function notifSignature(presentable, bid) {
  // Pump proxy identity differs per access, so disappear/retry matching
  // must not rely on === presentable. Signature = bid + request id +
  // thread, whichever the request exposes (guarded reads only).
  const req = notifRequestOf(presentable);
  const id = req && has(req, "identifier") ? quiet(() => req.identifier()) : null;
  const original = req && has(req, "userNotification")
    ? quiet(() => req.userNotification()) : null;
  const content = original && has(original, "request")
    ? quiet(() => { const r = original.request();
                    return r && has(r, "content") ? r.content() : null; }) : null;
  const thread = content && has(content, "threadIdentifier")
    ? quiet(() => content.threadIdentifier()) : null;
  return { bid: bid || notifBundleId(presentable) || "",
           id: id ? String(id) : "", thread: thread ? String(thread) : "" };
}
function notifSignatureMatches(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id && (!a.bid || !b.bid || a.bid === b.bid);
  if (a.thread && b.thread) return a.thread === b.thread && a.bid === b.bid;
  // No distinguishing detail on one side: same app (or unreadable) counts
  // as the same banner -- clearing is the safe failure mode for the strip.
  return !a.bid || !b.bid || a.bid === b.bid;
}
function clearNotifCapture(reason) {
  notifBanner = null;
  hideNotifCapture(reason);
}
function hideNotifCapture(reason) {
  notifCaptureToken++;
  if (!ui || !ui.notifCapture) return;
  const was = notifCaptureShown; notifCaptureShown = false;
  ui.notifCapture.setHidden_(true);
  ui.window.setWindowLevel_(100);       // back below CC/NC/CoverSheet
  if (!enabled || (readPref("trigger") === false && !openBid)) ui.window.setHidden_(true);
  if (was) log("FlankPane: notification capture strip removed (" + reason + "), level 100");
}
function showNotifCapture(view, reassert) {
  if (!ui || !ui.notifCapture) return false;
  const [sw] = screenSize();
  const bf = bannerFrameInWindow(view);
  // Whole banner enlarged (v0.7.8): first pull missed -- at appear the
  // banner is still animating in, so geometry/level may not be settled
  // when the finger lands. Pad the strip vertically and re-assert it
  // shortly after appear. Fallback rect if geometry unreadable.
  const base = bf ? bf : [12, 54, sw - 24, 84];
  const strip = [base[0], Math.max(0, base[1] - 12), base[2], base[3] + 36];
  ui.notifCapture.setFrame_(strip);
  ui.notifCapture.setHidden_(false); notifCaptureShown = true;
  ui.window.setHidden_(false);
  ui.window.setWindowLevel_(2500);      // above the banner window, only while up
  ui.window.bringSubviewToFront_(ui.notifCapture);
  const token = ++notifCaptureToken;
  notifCaptureShownAt = Date.now();
  // Hard cap (v1.6.31): v0.7.5 removed the timeout and relied solely on
  // the disappear hook matching presentable identity; a missed/mismatched
  // disappear left the strip at level 2500 blocking top taps forever.
  // Banners auto-dismiss well before 8s, so the cap only fires on a leak.
  after(8, () => { try {
    if (token === notifCaptureToken && notifCaptureShown)
      clearNotifCapture("capture timeout 8s");
  } catch (e) { log("FlankPane banner timeout:", String(e)); } });
  log("FlankPane: notification capture strip", strip.join(","),
      bf ? "(banner " + bf.join(",") + ")" : "(fallback rect)", "level 2500",
      reassert ? "(reassert)" : "");
  return true;
}
function onNotifTap() {
  // Perez: banner tap must stay native. The strip covers the whole
  // banner, so ignoring taps (v0.7.5) killed the native banner tap.
  // A tap now does what native does: dismiss the banner and open the
  // app full screen carrying the notification response; only a
  // pull-down floats it in the pane.
  if (!notifBanner) { hideNotifCapture("stale tap"); return; }
  const bid = notifBanner.bid, destination = notifBanner.destination,
        presentable = notifBanner.presentable, payload = notifBanner.payload;
  clearNotifCapture("native tap");
  log("FlankPane: notification native tap", bid, "-- opening full screen");
  pendingNotifResponse = { bid, context: buildNotifContext(payload),
                           url: payload ? payload.url : null, fullscreen: true };
  dismissBanner(destination, presentable);
  hideSidebar();
  if (hosted && hosted.bid === bid) { submitNotifResponse(); return; }
  if (hosted) closePane();
  safe("notification native launch", () =>
    app().call("launchApplicationWithIdentifier:suspended:", bid, false));
  // Deliver the response once the full-screen scene exists (cold launch
  // may need the second attempt); submit clears pending on success.
  [0.65, 1.4].forEach(delay => after(delay, () => {
    try { if (pendingNotifResponse && pendingNotifResponse.bid === bid)
            submitNotifResponse(); }
    catch (e) { log("FlankPane notif tap submit:", String(e)); } }));
}
function onBannerAppear(destination, presentable) {
  if (readPref("notificationPull") === false) return;
  const bid = notifBundleId(presentable);
  if (!bid) { log("FlankPane: notification banner, no bundle id read; leaving native"); return; }
  if (!build()) return;
  const signature = notifSignature(presentable, bid);
  notifBanner = { bid, destination, presentable, signature,
                  payload: captureNotifPayload(presentable, bid) };
  const found = bannerViewOf(destination, presentable);
  log("FlankPane: notification banner", bid,
      found.view ? "(pull down to float; view " + classNameOf(found.view) +
                   " via " + found.via + ")"
                 : "(no banner view; " + found.via + "; capture fallback)");
  showNotifCapture(found.view);
  // v0.7.8: first pull missed on device -- re-assert strip geometry and
  // window level at 0.1s/0.3s once the banner-in animation settles,
  // whether or not the view was found at appear.
  [0.1, 0.3].forEach(delay => after(delay, () => {
    try {
      if (!notifBanner || !notifSignatureMatches(notifBanner.signature, signature)) return;
      const retry = bannerViewOf(destination, presentable);
      showNotifCapture(retry.view || found.view, true);
    } catch (e) { log("FlankPane banner retry:", String(e)); }
  }));
}

// Native carries the message itself, not just the app: it builds a
// UNNotificationResponse (default action) from the request's original
// UNNotification (request.userNotification), wraps it in a
// UISNotificationResponseAction, puts that in a
// UIApplicationSceneTransitionContext's actions, and force-sends it via
// scene updateSettings:withTransitionContext: after the pane mounts
// (FPNotificationResponseConstruction.h + FPSceneSettingsQueue.inc), so
// the app routes to the exact chat/content like a banner tap. JS mirrors
// that, guarded at every step; the native handler block is a no-op, so
// null is passed (script blocks cannot cross into SpringBoard). If the
// original notification is missing, fall back to a URL found in userInfo.
function captureNotifPayload(presentable, bid) {
  const request = notifRequestOf(presentable);
  const original = request && has(request, "userNotification")
    ? quiet(() => request.userNotification()) : null;
  const content = original && has(original, "request")
    ? quiet(() => { const r = original.request();
                    return r && has(r, "content") ? r.content() : null; }) : null;
  const info = (content && has(content, "userInfo")
    ? quiet(() => content.userInfo()) : null) ||
    (request && has(request, "userInfo") ? quiet(() => request.userInfo()) : null);
  let keys = [], url = null;
  const allKeys = info && has(info, "allKeys") ? quiet(() => info.allKeys()) : null;
  each(allKeys, k => {
    keys.push(String(k));
    if (!url && has(info, "objectForKey:")) {
      const v = quiet(() => info.objectForKey_(k));
      const str = v ? String(v) : "";
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(str) && str.length < 2048) url = str;
    }
  });
  const thread = content && has(content, "threadIdentifier")
    ? quiet(() => content.threadIdentifier()) : null;
  const payload = { bid, request, original, url };
  log("FlankPane: notification payload", bid,
      "original", original ? "yes" : "no",
      "userInfo keys", keys.length ? keys.slice(0, 8).join(",") : "none",
      "thread", thread ? String(thread) : "none",
      "url", url ? "yes" : "no");
  return payload;
}
function buildNotifContext(payload) {
  if (!payload || !payload.original) {
    log("FlankPane: notification response not built (no original UNNotification)");
    return null;
  }
  const response = quiet(() => cls("UNNotificationResponse").call(
    "responseWithNotification:actionIdentifier:", payload.original,
    "com.apple.UNNotificationDefaultActionIdentifier"));
  if (!response) { log("FlankPane: notification response not built (response factory failed)"); return null; }
  const action = quiet(() => cls("UISNotificationResponseAction").alloc()
    .call("initWithResponse:withHandler:", response, null));
  if (!action) { log("FlankPane: notification response not built (action init failed)"); return null; }
  const context = quiet(() => cls("UIApplicationSceneTransitionContext").transitionContext());
  if (!context || !has(context, "setActions:")) {
    log("FlankPane: notification response not built (no transition context)"); return null;
  }
  const set = quiet(() => cls("NSSet").setWithObject_(action));
  if (!set || !quiet(() => { context.setActions_(set); return true; })) {
    log("FlankPane: notification response not built (setActions failed)"); return null;
  }
  log("FlankPane: notification response context built for", payload.bid,
      "(default action, carries original notification)");
  return context;
}
function submitNotifResponse() {
  const pending = pendingNotifResponse;
  if (!pending) return;
  // Pane pull delivers to the hosted scene; native tap delivers to the
  // full-screen scene once it exists (same unchanged-settings transaction).
  const scene = (hosted && hosted.bid === pending.bid) ? hosted.scene
    : (pending.fullscreen ? sceneOf(pending.bid) : null);
  if (!scene) {
    log("FlankPane: notification response not submitted (no scene for",
        pending.bid + ")"); return;
  }
  pendingNotifResponse = null;
  if (pending.context) {
    const ok = quiet(() => {
      const settings = scene.settings().mutableCopy();
      updatingSettings = true;
      try { scene.call("updateSettings:withTransitionContext:", settings, pending.context); }
      finally { updatingSettings = false; }
      return true;
    });
    log("FlankPane: notification response", ok ? "submitted to" : "submit failed for",
        pending.bid, "(app should route to the notified chat/content)");
    if (ok) return;
  }
  if (pending.url) {
    const ok = quiet(() => {
      const u = cls("NSURL").URLWithString_(pending.url);
      if (!u) return false;
      app().call("openURL:options:completionHandler:", u, null, null);
      return true;
    });
    log("FlankPane: notification url fallback", ok ? "opened for" : "failed for", pending.bid);
  } else {
    log("FlankPane: notification message not carried for", pending.bid,
        "(no response context, no url; app only)");
  }
}
// Native FPNotificationFloat dismiss: receiver is the banner's parent
// controller (owner of topPresentables, FPNCTop), NOT necessarily the
// SBNotificationBannerDestination from the appear hook, and animated is
// false with reason/userInfo nil (FPNCRetireBanner). v0.7.3 called it on
// the destination with animated=1: pane opened, banner stayed. Walk the
// parentViewController chains, prefer the topPresentables owner, resolve
// the presentable argument from its topPresentables, animated=0, then
// fall back through guarded alternative selectors. Log every attempt.
function dismissBanner(destination, presentable) {
  const vc = has(presentable, "notificationViewController")
    ? quiet(() => presentable.notificationViewController()) : null;
  const candidates = [];
  const addChain = start => {
    let cur = start;
    for (let i = 0; cur && i < 8; i++) {
      if (!candidates.includes(cur)) candidates.push(cur);
      cur = has(cur, "parentViewController")
        ? quiet(() => cur.parentViewController()) : null;
    }
  };
  addChain(presentable); addChain(vc);
  if (destination && !candidates.includes(destination)) candidates.push(destination);
  const topOf = recv => {
    const tops = has(recv, "topPresentables")
      ? quiet(() => recv.topPresentables()) : null;
    let last = null;
    each(tops, item => { last = item; });
    return last;
  };
  // Owner of topPresentables first (native receiver), destination last.
  candidates.sort((a, b) =>
    (has(b, "topPresentables") ? 1 : 0) - (has(a, "topPresentables") ? 1 : 0));
  const attempts = [
    ["_dismissPresentable:withReason:animated:userInfo:",
     p => [p, null, 0, null]],
    ["dismissPresentable:withReason:animated:userInfo:",
     p => [p, null, 0, null]],
    ["_dismissPresentable:withReason:animated:",
     p => [p, null, 0]],
    ["_removePresentable:withReason:animated:",
     p => [p, null, 0]],
    ["removePresentable:withReason:animated:",
     p => [p, null, 0]],
  ];
  let done = false;
  for (const recv of candidates) {
    if (done) break;
    const arg = topOf(recv) || presentable;
    for (const [sel, args] of attempts) {
      if (!has(recv, sel)) continue;
      const ok = quiet(() => { recv.call(sel, ...args(arg)); return true; });
      log("FlankPane: notification dismiss", sel, "on", classNameOf(recv),
          ok ? "called" : "threw");
      if (ok) { done = true; break; }
    }
  }
  if (!done) log("FlankPane: notification dismiss no receiver/selector found",
                 "(candidates", candidates.length + ")");
  return done;
}
let notifPullLoggedDy = -999;
let notifPullArmed = false;
let notifSuppressAreaUntil = 0; // v0.7.8: finger still down at commit
function onNotifPull(g) {
  const state = Number(quiet(() => g.state()));   // 1 began 2 changed 3 ended 4 cancelled 5 failed
  if (readPref("notificationPull") === false || !notifBanner) return;
  const view = has(g, "view") ? quiet(() => g.view()) : null;
  const t = quiet(() => g.translationInView_(view)) || [0, 0];
  const x = Number(t[0]) || 0, y = Number(t[1]) || 0;
  // Diagnostics (v0.7.4): v0.7.1's pull never fired on device with no log
  // at all, so every phase logs -- began/ended/cancelled always, changed
  // only when dy moves >= 12pt since the last log (no log spam).
  if (state === 1) { notifPullLoggedDy = y; notifPullArmed = false;
    log("FlankPane: notification pull began dy", Math.round(y)); return; }
  if (state === 2) {
    if (Math.abs(y - notifPullLoggedDy) >= 12) { notifPullLoggedDy = y;
      log("FlankPane: notification pull changed dy", Math.round(y)); }
    // v0.7.9 root fix: do NOT commit during changed. v0.7.5 committed
    // mid-pull and v0.7.8's suppression window still failed on device --
    // the pane opened under the finger and the release/minimize race
    // closed it again. Native commits on release (FPNCPanRelease); the
    // finger is gone before the pane appears, so nothing can land on it.
    if (y > 0 && y > Math.abs(x) && y >= 24 && !notifPullArmed) {
      notifPullArmed = true;
      log("FlankPane: notification pull armed dy", Math.round(y), "(release to open)");
    }
    return;
  }
  if (state !== 3 && state !== 4) {
    log("FlankPane: notification pull state", state, "dy", Math.round(y)); return;
  }
  log("FlankPane: notification pull", state === 3 ? "ended" : "cancelled",
      "dy", Math.round(y), "dx", Math.round(x));
  // Native FPNCActionScope + FPNCPanRelease: downward-dominant, >= 24pt.
  // Cancelled counts too: if the system banner pan steals the gesture
  // mid-pull ours is cancelled, but a >= 24pt downward pull already happened
  // (upward dismissal has dy < 0 and never commits).
  if (!(y > 0 && y > Math.abs(x) && y >= 24)) return;
  commitNotifPull(x, y);
}
function commitNotifPull(x, y) {
  if (!notifBanner) return;
  const bid = notifBanner.bid, destination = notifBanner.destination,
        presentable = notifBanner.presentable, payload = notifBanner.payload;
  notifBanner = null;
  // Commit now fires on release (v0.7.9); suppression stays as double
  // insurance, extended to 2.5s to cover the open animation + hosting.
  notifSuppressAreaUntil = Date.now() + 2500;
  hideNotifCapture("pull-down commit");
  log("FlankPane: notification pull-down", bid, "dy", Math.round(y), "-- opening pane");
  // Build the response context BEFORE dismissing (native order), deliver
  // it once the pane hosts the app (host() schedules submitNotifResponse).
  pendingNotifResponse = { bid, context: buildNotifContext(payload),
                           url: payload ? payload.url : null };
  dismissBanner(destination, presentable);
  hideSidebar();
  after(0.15, () => { try {
                        if (hosted && hosted.bid === bid) submitNotifResponse();
                        else openPane(bid);
                      } catch (e) { log("FlankPane notif open:", String(e)); } });
}
hook("SBNotificationBannerDestination", "presentableDidAppearAsBanner:",
     (self, orig, presentable) => {
       orig(presentable);
       try { onBannerAppear(self, presentable); }
       catch (e) { log("FlankPane banner appear:", String(e)); }
     });
hook("SBNotificationBannerDestination", "presentableDidDisappearAsBanner:withReason:",
     (self, orig, presentable, reason) => {
       orig(presentable, reason);
       try {
         if (!notifBanner) hideNotifCapture("banner disappeared (stale strip)");
         else if (notifBanner.presentable === presentable ||
                  notifSignatureMatches(notifBanner.signature,
                                        notifSignature(presentable)))
           clearNotifCapture("banner disappeared");
         else log("FlankPane: banner disappeared for another notification; strip kept");
       }
       catch (e) { log("FlankPane banner disappear:", String(e)); }
     });
// Control Center / Notification Center coming up: the pane window (level 100)
// is already below them, so it stays open underneath and is still there when
// they dismiss -- unlike PullOver, which closes. Just park the sidebar so it
// is not left hanging open behind them (hooks PullOver proved on 2.1.1).
function systemOverlayWillPresent(what) {
  clearNotifCapture(what + " presenting");
  if (sidebarShown) { hideSidebar(); log("FlankPane:", what, "presenting; sidebar parked, pane stays underneath"); }
}
hook("SBControlCenterController", "_willPresent", (self, orig) => {
  try { systemOverlayWillPresent("control center"); } catch (e) { log("FlankPane cc:", String(e)); }
  orig();
});
hook("SBCoverSheetPresentationManager", "_prepareForPresentationTransitionForUserGesture:",
     (self, orig, gesture) => {
       try { systemOverlayWillPresent("cover sheet"); } catch (e) { log("FlankPane coversheet:", String(e)); }
       orig(gesture);
     });
hook("SBApplication", "_didExitWithContext:", (self, orig) => {
  orig();
  try {
    if (hosted && quiet(() => self.bundleIdentifier()) === hosted.bid) closePane();
  } catch (e) { log("FlankPane app-exit:", String(e)); }
});
// Keyboard up/down from two sources (PullOver-proved): the arbiter is told about
// every app's keyboard, the switcher gets a frame for some. v0.3.8 heard neither
// on device (no log at all), so every event logs and frame parsing accepts the
// shapes the pump may hand back (array, {x,y,width,height}, NSValue, origin/size).
function parseFrame(v) {
  if (!v) return null;
  if (typeof v === "string") { const n = v.match(/-?\d+(\.\d+)?/g);
    return n && n.length >= 4 ? n.slice(0, 4).map(Number) : null; }
  if (Array.isArray(v) && v.length >= 4) return v.map(Number);
  if (typeof v.CGRectValue === "function" || has(v, "CGRectValue")) { const f = quiet(() => v.CGRectValue()); if (f) return parseFrame(f); }
  if (typeof v === "object") {
    if (v.width !== undefined) return [Number(v.x) || 0, Number(v.y) || 0, Number(v.width), Number(v.height)];
    if (v.size) return [Number(v.origin && v.origin.x) || 0, Number(v.origin && v.origin.y) || 0,
                        Number(v.size.width), Number(v.size.height)];
  }
  return null;
}
function applyKeyboardOutside(on, sync, keyWin, fitOnly) {
  // v1.3.9: no shape handoff at all. Pane/canvas stay 9:16; only the
  // hosted content never shifts and the independent keyboard
  // window stays normal full-width at screen bottom. Layout switches freeze keyFrameH, so
  // shift/fit are unchanged and nothing bounces.
  if (!hosted || !frame) return false;
  const oldShift = appliedShift, oldLift = appliedLift;
  const oldKeys = keysValues ? keysValues.slice() : null;
  const geo = keyboardGeometry();
  if (fitOnly) { fitKeyboard(keyWin, { up: !!on, keyH: (sync && sync.keyH) || keyFrameH }, !!keyWin); return true; }
  lastLayoutSig = "";
  layout();
  appliedShift = geo.shift; appliedLift = geo.lift;
  const dur = sync && sync.duration > 0.05 && sync.duration <= 1
    ? sync.duration : (lastKeyTiming.duration > 0.05 &&
      lastKeyTiming.duration <= 1 ? lastKeyTiming.duration : 0.25);
  const curve = sync && sync.curve ? sync.curve : lastKeyTiming.curve;
  fitKeyboard(keyWin, { duration: dur, curve, transition: true,
    from: oldKeys, keyH: (sync && sync.keyH) || keyFrameH }, true);
  const delta = geo.lift - oldLift;
  if (ui && Math.abs(delta) > 0.5) {
    [ui.pane, ui.areaTop, ui.areaBottom, ...(ui.corners || [])].filter(Boolean).forEach(v =>
      layerAnim(v, "fp.kblift", "transform.translation.y", delta, 0, dur, 10));  // soft spring, keyboard duration kept
    const gen = keyboardVisualGeneration;
    after(dur + 0.05, () => { if (gen === keyboardVisualGeneration && ui)
      [ui.pane, ui.areaTop, ui.areaBottom, ...(ui.corners || [])].filter(Boolean)
        .forEach(v => clearLayerAnims(v, ["fp.kblift"])); });
  }
  log("FlankPane: keyboard", on ? "normal bottom, chat flush kbTop" : "hidden, pane back to saved position",
      "canvas", geo.canvasW + "x" + geo.canvasH,
      "pane", frame.map(n => Math.round(n)).join(","),
      "shift", Math.round(geo.shift), "lift", Math.round(geo.lift),
      "appLift", Math.round(geo.appLift || 0),
      "inputBottom", Math.round(geo.inputBottom || 0),
      "kbTop", Math.round(geo.kbTop),
      "sync", dur.toFixed(2) + "s curve", curve);
  return true;
}
function logAvoid() {
  const geo = keyboardGeometry();
  if (geo.keyH === lastAvoid) return;
  lastAvoid = geo.keyH;
  if (geo.keyH) log("FlankPane: keyboard avoid", MODE, hosted ? hosted.bid : "?", "shift", Math.round(geo.shift),
      "keyH", Math.round(geo.keyH), "overlap", Math.round(geo.overlap),
      "scale", geo.k.toFixed(3), "kf", geo.kf.toFixed(3),
      "kbW", Math.round(geo.sw * geo.kf),
      "canvas", geo.canvasW + "x" + geo.canvasH,
      "scene frame", geo.sceneFrame.join(","),
      keyEstimated ? "(estimated height)" : "");
}
function keyboardAt(source, up, rawFrame, timing, keyWin) {
  const f = parseFrame(rawFrame);
  const [, sh] = screenSize();
  const real = up && f && f[3] > 100 && f[3] < sh - 100 ? f[3] : 0;
  const keyH = up ? (real || Math.round(sh * 0.38)) : 0;
  // Native: duration/curve come from the will notification's userInfo.
  // Record timing BEFORE dedupe -- arbiter (did-like, no timing) arriving
  // first used to swallow the switcher will-change carrying the real
  // 0.38s/curve, so the second up ran on stale timing.
  if (timing && isFinite(Number(timing.duration)) && Number(timing.duration) > 0)
    lastKeyTiming = { duration: Number(timing.duration), curve: Number(timing.curve) || 7 };
  // Native pending flags: will selects geometry, did only acknowledges;
  // duplicate will/did for the same visible state cannot restart it.
  if (source === "switcher") {
    if (up) { keyboardHidePending = false; keyboardShowPending = true; }
    else { keyboardHidePending = true; keyboardShowPending = false; }
  }
  // Keyboard baseline is v0.7.9 (Perez); the ONLY change on top is the
  // layout-switch freeze. While already up, an up with a different keyH
  // is a layout switch (device keyH 308<->374<->329): 0.7.9 treated it
  // as a fresh transition, recomputed shift and the chat box bounced.
  // Freeze keyFrameH/shift, only re-fit the layer. Same-height repeats
  // keep exact 0.7.9 behaviour (re-apply fit+shift) below.
  if (up) keyDownToken++; // any up cancels a pending zero-frame down
  if (hosted && up && lastKeyUp === true && keyH !== keyFrameH && !(keyEstimated && real)) {
    keyDownToken++;
    if (keyH !== lastIgnoredKeyH) {
      lastIgnoredKeyH = keyH;
      log("FlankPane: keyboard layout switch keyH", Math.round(keyH),
          "ignored (keeping", Math.round(keyFrameH) + ", full-screen shape frozen)");
    }
    if (!hosted.keyboard) lockKeyboard();
    applyKeyboardOutside(true, null, keyWin, true);
    fitKeyboard(keyWin, { up: true, keyH: keyFrameH }, !!keyWin);
    return;
  }
  // Layout switch also emits a spurious zero-frame down (0,0,0,0; a real
  // hide is 0,874,402,0). Ignore it outright: neither a zero frame nor a
  // missing keyboard-window reference proves dismissal. Only a real down
  // event below may restore the 9:16 shape.
  if (hosted && !up && lastKeyUp === true && (!f || (f[2] <= 0 && f[3] <= 0)) &&
      source !== "arbiter") {
    // Layout-switch artefact (switcher) vs real dismissal with a zero
    // frame (present-only apps / arbiter-less downs): v1.3.0 ignored it
    // forever, so 收起不变回来. Wait out the switch, then check the
    // EXACT keyboard window; any up in between cancels (keyDownToken).
    const token = ++keyDownToken;
    log("FlankPane: keyboard zero-frame down from", source,
        "pending exact-window check");
    after(0.7, () => {
      if (token !== keyDownToken || !hosted || lastKeyUp !== true) return;
      if (exactKeyboardVisible() === true) {
        log("FlankPane: keyboard zero-frame down but exact window visible, keeping typing shape");
        return;
      }
      log("FlankPane: keyboard zero-frame down confirmed -> restore 9:16");
      const [sw2, sh2] = screenSize();
      keyboardAt("zero-down-check", false, [0, sh2, sw2, 0]);
    });
    return;
  }
  if (hosted && lastKeyUp === !!up &&
      (!up || Math.abs(keyH - lastKeyH) < 20)) {
    // Duplicate event: don't log/restart, but still ensure the typing
    // shape + re-fit -- some apps only avoid once their input is up.
    if (up) { keyFrameH = keyH; if (real) keyEstimated = false;
              if (!hosted.keyboard) lockKeyboard();
              applyKeyboardOutside(true, null, keyWin, true);
              fitKeyboard(keyWin, { up: true, keyH }, !!keyWin); }
    return;
  }
  log("FlankPane: keyboard", up ? "up" : "down", "from", source,
      "frame", f ? f.map(n => Math.round(n)).join(",") : String(rawFrame),
      "sync", lastKeyTiming.duration.toFixed(2) + "s");
  if (!hosted) { lastKeyUp = null; lastKeyH = 0; return; }
  const prevKeyH = lastKeyH;
  lastKeyUp = !!up; lastKeyH = keyH;
  keyboardVisualGeneration++;          // native: ++visual per real transition
  const sync = { duration: lastKeyTiming.duration, curve: lastKeyTiming.curve,
                 up: !!up, keyH: up ? keyH : (prevKeyH || keyFrameH) };
  if (up) {
    keyFrameH = keyH;
    keyEstimated = !real;
    keyTop = f ? f[1] : sh - keyFrameH;
    // Switch BEFORE orig (callers invoke us first): full-screen scene +
    // screen-ratio pane + same-scale keyboard fit are in place when the
    // system presents the keyboard, so the app lifts its input itself.
    if (!hosted.keyboard) lockKeyboard();
    applyKeyboardOutside(true, sync, keyWin);
    fitKeyboard(keyWin, sync, !!keyWin);
    logAvoid();
  } else {
    keyFrameH = 0; keyEstimated = false; keyTop = null;
    applyKeyboardOutside(false, sync); // content back, pane never moved
    fitKeyboard(null, sync);   // stay fitted while it slides away
    logAvoid();
    after(0.4, () => { if (keyTop === null && !hosted) unfitKeyboard(); });
  }
}
hook("_UIKeyboardArbiterClientInputDestination",
     "_didHandleKeyboardClientChange:shouldConsiderSnapshottingKeyboard:isLocalEvent:",
     (self, orig, info) => {
       try {                            // will phase: fit before the system moves
         if (!info) log("FlankPane: keyboard arbiter event with no info");
         else keyboardAt("arbiter",
           !!quiet(() => info.keyboardOnScreen()) && !quiet(() => info.isFloating()),
           quiet(() => info.keyboardPosition()));
       } catch (e) { log("FlankPane keyboard arbiter:", String(e)); }
       return orig();
     });
hook("SBFluidSwitcherViewController", "_handleKeyboardFrameWillChange:", (self, orig, note) => {
  try {                                 // will-change: pre-fit, then let orig run
    const value = note && note.call("valueForKeyPath:", "userInfo.UIKeyboardFrameEndUserInfoKey");
    const f = parseFrame(value);
    const timing = {
      duration: Number(quiet(() => note.call("valueForKeyPath:",
        "userInfo.UIKeyboardAnimationDurationUserInfoKey"))) || 0,
      curve: Number(quiet(() => note.call("valueForKeyPath:",
        "userInfo.UIKeyboardAnimationCurveUserInfoKey"))) || 7 };
    if (f) { const [, sh] = screenSize();
      keyboardAt("switcher", f[3] > 100 && f[1] < sh - 20, f, timing); }
    else log("FlankPane: keyboard switcher event, unparsed frame", String(value));
  } catch (e) { log("FlankPane keyboard switcher:", String(e)); }
  orig();
});
// The keyboard window may not exist when the lock is taken; fit it as it presents.
hook("SBInputUISceneController", "scenePresenter:didPresentScene:",
     (self, orig, presenter, scene) => {
       // Shape BEFORE orig when this is the first up signal: WeChat
       // computed its input lift against the 9:16 canvas when the
       // keyboard scene presented first, then never recomputed -- the
       // chat box stayed covered in full screen. Full-screen scene is
       // in place before the keyboard presents; exact-window fit below
       // still follows PullOver's present-first order.
       let preSwitched = false;
       try {
         if (hosted) keyDownToken++; // a (re)presented keyboard scene cancels any pending down
         if (hosted && lastKeyUp !== true) {
           log("FlankPane: keyboard present without switcher up -> avoid (estimated)");
           keyboardAt("present", true, null);
           preSwitched = true;
         }
       } catch (e) { log("FlankPane keyboard present pre-switch:", String(e)); }
       orig(); // PullOver: independent keyboard scene presents, exact window next
       try {
         // Only this presenter knows the new keyboard window yet;
         // inputUISceneController.hostingWindow() may still be stale/null.
         const keyWin = presenter && has(presenter, "hostingWindowForScene:")
           ? quiet(() => presenter.call("hostingWindowForScene:", scene)) : null;
         if (keyWin) exactKeyWin = keyWin;
         if (hosted) log("FlankPane: independent keyboard scene presented, window",
                         keyWin ? "exact" : "unknown (fallback lookup)");
         if (preSwitched) {
           // Exact window now known: fit it (handoff guard keeps the
           // in-flight morph fit on the same layer; a new exact layer
           // transitions from the pre-shape values).
           fitKeyboard(keyWin, { duration: lastKeyTiming.duration,
             curve: lastKeyTiming.curve, transition: true,
             from: keysValues, keyH: keyFrameH }, true);
         } else if (hosted)
           fitKeyboard(keyWin,
             { duration: lastKeyTiming.duration, curve: lastKeyTiming.curve,
               up: keyTop !== null, keyH: keyFrameH }, true);
       } catch (e) { log("FlankPane keyboard present:", String(e)); }
     });

// Independent keyboard scene dismissal: the down signal present-only
// apps actually produce. Hook variants guarded -- missing ones are
// skipped by jinsb. NOT immediate (v1.3.7, device log 768BC9D1): every
// typing cycle ran up -> four zero-frame downs -> willDismiss -> back
// to 9:16 -> up again. The keyboard scene is torn down and recreated
// (layout switch / re-present), so willDismiss alone is not a real
// dismissal. Pend the restore 0.9s; any up or didPresent in between
// cancels it (keyDownToken) and the full-screen shape never leaves.
// A real dismissal has no re-present, the exact window is gone, and
// the delayed confirm restores 9:16. Real switcher/arbiter downs
// (non-zero frame) still restore immediately in keyboardAt.
for (const sel of ["scenePresenter:didDismissScene:",
                   "scenePresenter:willDismissScene:",
                   "scenePresenter:didDismissSceneWithTransitionContext:"]) {
  hook("SBInputUISceneController", sel, (self, orig, presenter, scene) => {
    try {
      if (hosted && lastKeyUp === true) {
        const token = ++keyDownToken;
        log("FlankPane: keyboard scene dismissed (" + sel +
            ") pending re-present check");
        after(0.9, () => {
          if (token !== keyDownToken || !hosted || lastKeyUp !== true) return;
          if (exactKeyboardVisible() === true) {
            log("FlankPane: keyboard dismiss but exact window visible, keeping typing shape");
            return;
          }
          log("FlankPane: keyboard dismiss confirmed -> restore 9:16");
          const [sw2, sh2] = screenSize();
          keyboardAt("dismiss", false, [0, sh2, sw2, 0]);
        });
      }
    } catch (e) { log("FlankPane keyboard dismiss:", String(e)); }
    orig(presenter, scene);
  });
}

// ---- long-press an icon -> 用浮窗打开 ----
hook("SBIconView", "applicationShortcutItems", (self, orig) => {
  const items = [];
  try { each(orig(), item => items.push(item)); }
  catch (e) { log("FlankPane shortcut items:", String(e)); return items; }
  if (!enabled) return items;
  const bid = (has(self, "applicationBundleIdentifierForShortcuts") &&
               quiet(() => self.applicationBundleIdentifierForShortcuts())) ||
              (has(self, "applicationBundleIdentifier") &&
               quiet(() => self.applicationBundleIdentifier()));
  const Item = cls("SBSApplicationShortcutItem");
  if (!bid || !Item) return items;
  safe("shortcut item", () => {
    const item = Item.alloc().init();
    item.setLocalizedTitle_("用浮窗打开");
    item.setBundleIdentifierToLaunch_(String(bid));
    item.setType_(TYPE);
    items.push(item);
  });
  return items;
});
function iconRectOf(iconView) {
  // Standard UIView geometry only, fully guarded; implausible rects fall
  // back to the v1.5.1 corner pop rather than animating from a wrong spot.
  const bounds = iconView && has(iconView, "bounds") ? parseFrame(quiet(() => iconView.bounds())) : null;
  const rect = bounds && has(iconView, "convertRect:toView:")
    ? parseFrame(quiet(() => iconView.convertRect_toView_(bounds, null))) : null;
  if (!rect) return null;
  const [sw, sh] = screenSize();
  const cx = rect[0] + rect[2] / 2, cy = rect[1] + rect[3] / 2;
  return rect[2] >= 24 && rect[2] <= 120 && rect[3] >= 24 && rect[3] <= 120 &&
         cx >= 0 && cx <= sw && cy >= 0 && cy <= sh ? rect : null;
}
function handleShortcut(item, bid, iconView) {
  if (!item || safe("shortcut type", () => item.type()) !== TYPE) return false;
  const targetBid = bid || safe("shortcut bundle", () => item.bundleIdentifierToLaunch());
  const rect = iconRectOf(iconView);
  if (targetBid) after(0.35, () => openPane(String(targetBid), rect));
  return true;
}
hook("SBHIconViewApplicationShortcutsContextMenuProvider",
     "shouldActivateApplicationShortcutItem:atIndex:forIconView:",
     (self, orig, item, index, iconView) => {
       try { if (handleShortcut(item, null, iconView)) return false; }
       catch (e) { log("FlankPane shortcut:", String(e)); }
       return orig(item, index, iconView);
     });
hook("+SBHIconViewApplicationShortcutsContextMenuProvider",
     "activateShortcut:withBundleIdentifier:forIconView:",
     (self, orig, item, bid, iconView) => {
       let handled = false;
       try { handled = handleShortcut(item, bid, iconView); }
       catch (e) { log("FlankPane shortcut:", String(e)); }
       if (!handled) orig(item, bid, iconView);
     });

// ---- settings ----
let lastOpenPref = !!readPref("open");
let lastShape = String(readPref("width"));
onPrefs(() => {
  adoptHostPrefs();
  const want = !!readPref("open");
  if (want !== lastOpenPref) {
    lastOpenPref = want;
    if (want) openPane(String(readPref("bundleId") || "").trim());
    else closePane();
    return;
  }
  const shape = String(readPref("width"));
  if (shape !== lastShape) {
    lastShape = shape;
    if (openBid) { const f = defaultFrame();
      frame = f; layout(); saveFrame(); }
  }
  safe("trigger pref", () => {
    if (!build()) return;
    layoutTrigger();
    if (openBid) layout();
    if (readPref("trigger") === false) hideSidebar();
  });
});
onSwitch(on => {
  enabled = !!on;
  if (!enabled) {
    closePane(); hideSidebar();
    if (ui) ui.window.setHidden_(true);
  } else if (build()) {
    layoutTrigger();
    ui.window.setHidden_(false);
  }
  log("FlankPane:", enabled ? "on" : "off");
});
after(1, () => { if (enabled) safe("build", build); });

scheduleOrientation("load");
log("FlankPane", VERSION, "loaded on", device.model, "iOS", device.system,
    "(" + MODE + " mode: trigger, sidebar, drag/resize/minimize, presenter hosting, " +
    "keyboard independent scene (PullOver present-first exact window), 9:16 always, keyboard normal full-width bottom, chat flush kbTop, layout-switch frozen" + ")");
