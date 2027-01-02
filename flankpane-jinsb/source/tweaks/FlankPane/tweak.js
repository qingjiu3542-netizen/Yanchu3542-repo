// FlankPane for jinsb (source tweak, v0.4.6) — floating app window on iOS 27, no jailbreak.
// A JavaScript reimplementation of Perez's FlankPane 432 (iOS 16 RootHide), following the
// native behaviour and defaults: right-edge trigger strip (76 x 12) swipes out a sidebar
// (opacity 0.4, up to 8 rows) of pinned/recent/running apps; 9:16 portrait pane; the scene
// frame is resized to the pane ratio so the app relayouts instead of being stretched;
// window geometry remembered per bundle; minimize parks the pane, sidebar restores it.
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
// Not done in JS: notification banner pull-down (banners stay native), camera handoff
// (mediaserverd), Crane containers, true multi-window (single pane + minimize-switch).

const VERSION = "0.4.6";
const TYPE = "com.yanchu.flankpane.openwindow";
const PILL_W = 64, PILL_H = 22, BTN = 34;   // floating pill + its round buttons
const TARGET = "SBCaptureHardwareButton", ACTION = "_captureButtonGestureRecognizerAction:";

let enabled = true;
let ui = null;                        // { window, scene, target, trigger, sidebar, pane, pill, grip }
let sidebarBids = [], sidebarShown = false, sidebarToken = 0;
let hosted = null;                    // { bid, scene, presenter, view, forward, keyboard }
let openBid = null, minimizedBid = null, frontApp = null;
let frame = null;                     // [x, y, w, h] of the pane
let drag = null;                      // { kind, f } while a pan is in flight
let openId = 0, made = 0, keyTop = null;
let keysLayer = null, keysFit = "";    // keyboard window layer + last fit signature
let updatingSettings = false;          // our own updateSettings, not the system's
let reassertToken = 0;                 // debounce for scene-settings reasserts
let pillOpen = false, pillToken = 0;   // pill buttons expanded + auto-collapse token
let sidebarRows = [], sidebarRowFrames = [], triggerDrag = null;  // native rail drag-select
let paneAnimToken = 0;                 // appearance/minimize animation generation
let keyFrameH = 0, keyEstimated = false, lastShift = -1;  // keyboard height (screen pt), 0 = down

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
const iconOf = bid => quiet(() =>
  cls("UIImage").call("_applicationIconImageForBundleIdentifier:format:scale:", bid, 2, device.scale));
function appName(bid) {
  const found = quiet(() => cls("SBApplicationController").sharedInstance()
    .applicationWithBundleIdentifier_(bid));
  return String((found && has(found, "displayName") && quiet(() => found.displayName())) || bid);
}

// ---- geometry memory (RememberWindowGeometry, per bundle) ----
function aspectRatio() {              // content height / width for the chosen aspect
  const ratios = { "16:9": 9 / 16, "9:16": 16 / 9, "4:3": 3 / 4, "3:4": 4 / 3, "1:1": 1 };
  const [sw, sh] = screenSize();
  return ratios[String(pref("aspect") || "9:16")] || sh / sw;
}
// Width is authoritative: height is always w * ratio, never truncated, so the
// canvas keeps the chosen aspect exactly. Oversize shrinks proportionally.
function frameForWidth(x, y, w) {
  const [sw, sh] = screenSize(), ratio = aspectRatio();
  w = Math.min(Math.max(Math.round(w), 160), sw, Math.round(sh / ratio));
  const h = Math.round(w * ratio);
  return [Math.round(Math.min(Math.max(x, 0), sw - w)),
          Math.round(Math.min(Math.max(y, 0), sh - h)), w, h];
}
function storedFrame(bid) {
  if (pref("remember") === false) return null;
  const all = safe("geometry read", () => JSON.parse(String(pref("geometry") || "{}")));
  const f = all && all[bid];
  if (!Array.isArray(f) || f.length !== 4 || f.some(n => !isFinite(n))) return null;
  return frameForWidth(f[0], f[1], f[2]);   // old free-resized frames get re-ratioed
}
function saveFrame() {
  if (!openBid || !frame || pref("remember") === false) return;
  safe("geometry save", () => {
    const all = JSON.parse(String(pref("geometry") || "{}")) || {};
    all[openBid] = frame.map(n => Math.round(n));
    if (typeof setPref === "function") setPref("geometry", JSON.stringify(all));
  });
}
function defaultFrame() {
  const [sw, sh] = screenSize(), ratio = aspectRatio();
  const pct = Math.min(98, Math.max(40, Number(pref("width")) || 92)) / 100;
  // Width setting is a cap: the height budget caps it too, ratio stays exact.
  const w = Math.min(sw * pct, sh * 0.86 / ratio);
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
// Keyboard avoidance, native FlankPane principle: in the native tweak the
// app lives on a fixed logical canvas (414x736) and the system owns keyboard
// geometry inside that canvas, so the app's own avoidance is exact; the host
// only relayouts the viewport (FP385 extends the drawing area vertically,
// bottom-aligned, in landscape). Here the scene is sw wide but only
// sceneH = sw*paneH/paneW tall (715 on a 402x874 phone with a 281x500 pane),
// while the keyboard frame is full-screen (keyH ~336 at y 538..874). The app
// therefore only sees overlap = sceneH - (sh - keyH) = 177 of the 336 and
// lifts its input by just that much in scene points -- avoidance, but not
// enough. Fix like FP385: extend the scene height by the full keyboard
// height in scene points (extra = keyH, since scene width = screen width),
// so the app's overlap becomes the whole keyboard and its own lift is exact.
// The fitted keyboard is keyH*k tall on screen (k = paneW/sw); the extended
// view is paneH + keyH*k tall displayed, so shifting it up by keyH*k puts
// the app's lifted input bottom exactly on the fitted keyboard's top edge.
// shift is capped at 75% of pane height; extra follows the capped shift so
// the arithmetic stays exact.
function keyboardGeometry() {
  const [sw, sh] = screenSize();
  if (!frame) return { keyH: 0, k: 1, shift: 0, extra: 0, base: sh, sceneH: sh };
  const base = Math.round(sw * frame[3] / frame[2]);
  const k = frame[2] / sw;
  const shift = Math.min(keyFrameH * k, frame[3] * 0.75);
  const extra = k > 0 ? Math.round(shift / k) : 0;
  return { keyH: keyFrameH, k, shift, extra, base, sceneH: base + extra };
}
function sceneTargetH() { return keyboardGeometry().sceneH; }
function setForeground(scene, value, quietLog) {
  safe("setForeground", () => {
    const current = scene.settings();
    const [sw, sh] = screenSize();
    const sceneH = value ? sceneTargetH() : sh;
    const curFg = has(current, "isForeground") ? !!current.isForeground() : null;
    const curFrame = has(current, "frame") ? quiet(() => current.frame()) : null;
    const curOccluded = has(current, "isOccluded") ? !!quiet(() => current.isOccluded()) : null;
    const frameOk = !curFrame || (Math.round(curFrame[0]) === 0 && Math.round(curFrame[1]) === 0 &&
                    Math.round(curFrame[2]) === sw && Math.round(curFrame[3]) === sceneH);
    if (curFg === !!value && frameOk && (!value || !curOccluded)) return;
    if (value && hosted && scene === hosted.scene && !quietLog)
      log("FlankPane: scene settings drifted (fg", curFg, "frame",
          curFrame ? curFrame.map(n => Math.round(n)).join(",") : "?",
          "occluded", curOccluded, ") -> fg true frame 0,0," + sw + "," + sceneH);
    const settings = current.mutableCopy();
    settings.setForeground_(!!value);
    if (value) {
      if (has(settings, "setOccluded:")) settings.setOccluded_(false);
      if (has(settings, "setDeactivationReasons:")) settings.setDeactivationReasons_(0);
    }
    if (has(settings, "setFrame:")) settings.setFrame_([0, 0, sw, sceneH]);
    updatingSettings = true;
    try { scene.call("updateSettings:withTransitionContext:", settings, null); }
    finally { updatingSettings = false; }
  });
}
// The system resets the hosted scene's frame/foreground and the presentation
// view's geometry when the background scene changes (another app opened and
// closed, home, switcher) and after resizes. Reassert everything we own:
// scene settings (written only when drifted), view attachment/bounds/transform
// via layout(), keyboard lock + fit. Quiet when nothing drifted.
function reassert(reason, quietLog) {
  if (!hosted || minimizedBid || !frame || !ui) return;
  safe("reassert " + reason, () => {
    setForeground(hosted.scene, true, quietLog);
    if (hosted.view) {
      if (!quiet(() => hosted.view.superview())) {
        log("FlankPane: reassert (" + reason + "): presentation view detached, re-attaching");
        ui.pane.insertSubview_belowSubview_(hosted.view, ui.pill);
        raiseChrome();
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
// Scale the keyboard window's layer into the pane: same width as the pane, centred
// on it, bottom flush with the pane bottom. Never-ending animations, so the window
// itself is untouched and the fit can simply be removed again.
const KEY_PATHS = ["transform.scale", "transform.translation.x", "transform.translation.y"];
function fitKeyboard(win) {
  if (!hosted || minimizedBid || !frame) return;
  win = win || keyboardWindow();
  if (!win) return;                   // created on first use; didPresentScene refits
  const [sw, sh] = screenSize();
  let wf = quiet(() => win.frame());
  if (!Array.isArray(wf) || !(wf[2] > 0) || !(wf[3] > 0)) wf = [0, 0, sw, sh];
  const k = frame[2] / wf[2];
  const tx = (frame[0] + frame[2] / 2) - (wf[0] + wf[2] / 2);
  const ty = (frame[1] + frame[3]) - (wf[1] + wf[3] / 2) - wf[3] * k / 2;
  const layer = quiet(() => win.layer());
  if (!layer) return;
  const sig = [k, tx, ty].map(n => n.toFixed(2)).join("/");
  if (layer === keysLayer && sig === keysFit) return;   // keep-alive reasserts quietly
  keysFit = sig;
  const values = [k, tx, ty];
  KEY_PATHS.forEach((path, i) => {
    const a = cls("CABasicAnimation").call("animationWithKeyPath:", path);
    a.call("setFromValue:", values[i]);
    a.call("setToValue:", values[i]);
    a.call("setDuration:", 1e9);
    a.call("setRemovedOnCompletion:", false);
    layer.call("addAnimation:forKey:", a, "flankpane." + path);
  });
  if (keysLayer !== layer && typeof whenGone === "function")
    whenGone(layer, "removeAllAnimations", 0);
  keysLayer = layer;
  log("FlankPane: keyboard fitted scale", k.toFixed(3),
      "tx", Math.round(tx), "ty", Math.round(ty),
      "pane", frame.map(n => Math.round(n)).join(","));
}
function unfitKeyboard() {
  if (!keysLayer) return;
  const layer = keysLayer; keysLayer = null; keysFit = "";
  KEY_PATHS.forEach(path => safe("keyboard unfit",
    () => layer.call("removeAnimationForKey:", "flankpane." + path)));
  log("FlankPane: keyboard unfitted");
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
    after(1, () => { if (hosted && hosted.keyboard && !minimizedBid) fitKeyboard(); });
  }
}
function endKeyboard() {
  unfitKeyboard();                    // full size again before the lock goes away
  if (!hosted || !hosted.keyboard) return;
  safe("keyboard unlock", () => hosted.keyboard.invalidate());
  hosted.keyboard = null;
  log("FlankPane: keyboard lock released");
}
function host(bid, scene) {
  const forward = !(has(scene.settings(), "isForeground") && scene.settings().isForeground());
  if (forward) setForeground(scene, true);
  const presenter = quiet(() => scene.uiPresentationManager()
    .call("createPresenterWithIdentifier:", "com.yanchu.flankpane." + ++made));
  if (!presenter) { if (forward) setForeground(scene, false); return false; }
  hosted = { bid, scene, presenter, forward, view: null, keyboard: null };
  presenter.activate();
  const view = hosted.view = quiet(() => presenter.presentationView());
  if (!view) { unhost(); return false; }
  if (has(view, "setCurrentPresentationContext:")) {
    const context = presenter.presentationContext().mutableCopy();
    context.call("setAppearanceStyle:", 2);                  // live content, not a snapshot
    context.call("setBackgroundColorWhileNotHosting:", color("clearColor"));
    context.call("setBackgroundColorWhileHosting:", color("clearColor"));
    view.call("setCurrentPresentationContext:", context);
  }
  view.call("setAlpha:", 0);
  ui.pane.insertSubview_belowSubview_(view, ui.pill);
  raiseChrome();
  layout();
  const h = hosted;
  after(0.08, () => reveal(h, 0.08));
  lockKeyboard();
  log("FlankPane: hosted", bid, "via presenter");
  const hh = hosted;
  after(0.3, () => { if (hosted === hh) reassert("open"); });
  return true;
}
function reveal(h, waited) {          // black until first frame; contentState 2 = ready
  if (h !== hosted || !h.view) return;
  if (waited < 1.5 && quiet(() => h.scene.contentState()) !== 2) {
    after(0.03, () => reveal(h, waited + 0.03)); return;
  }
  h.view.call("setAlpha:", 1);
}
function unhost() {
  endKeyboard();
  const h = hosted; hosted = null;
  if (!h) return;
  if (h.view) safe("remove hosted view", () => h.view.removeFromSuperview());
  safe("presenter deactivate", () => h.presenter.deactivate());
  safe("presenter invalidate", () => h.presenter.invalidate());
  // Restore full-screen frame/foreground only if we brought it forward and it is
  // not the app now on screen for real.
  if (h.forward && h.bid !== frontApp && quiet(() => h.scene.isValid()))
    setForeground(h.scene, false);
  else if (quiet(() => h.scene.isValid())) {
    const keep = frame; frame = null; setForeground(h.scene, true); frame = keep;
  }
  log("FlankPane: unhosted", h.bid);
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
    log("FlankPane: gave up waiting for scene of", bid, scene ? "(scene but no process)" : "(no scene)");
    closePane();
    return;
  }
  after(0.3, () => inTurn(() => waitForScene(bid, id, attempt + 1)));
}

// ---- motion (native FPAnimationPolicy / sidebar animator, layer-only) ----
// Native: appearance .50s from scale .85 / alpha .84 / offset -34, damping .86;
// minimize .30s; sidebar spring in .42s / out .32s, damping .78, tucked +80.
// JS: CABasicAnimation on the pane/sidebar layer only -- never wrap layout()
// in an animation (v0.4.0 did that and was worse on device).
function layerAnim(view, key, path, from, to, dur) {
  safe("layer anim", () => {
    const a = cls("CABasicAnimation").call("animationWithKeyPath:", path);
    a.call("setFromValue:", from); a.call("setToValue:", to);
    a.call("setDuration:", dur); a.call("setRemovedOnCompletion:", false);
    a.call("setFillMode:", "forwards");
    const tf = quiet(() => cls("CAMediaTimingFunction").call("functionWithName:", "easeOut"));
    if (tf) a.call("setTimingFunction:", tf);
    view.layer().call("addAnimation:forKey:", a, key);
  });
}
function clearLayerAnims(view, keys) {
  keys.forEach(k => safe("clear anim", () => view.layer().call("removeAnimationForKey:", k)));
}
function animatePaneIn() {
  if (!ui) return;
  const token = ++paneAnimToken;
  layerAnim(ui.pane, "fp.appear.scale", "transform.scale", 0.85, 1, 0.5);
  layerAnim(ui.pane, "fp.appear.opacity", "opacity", 0.84, 1, 0.5);
  layerAnim(ui.pane, "fp.appear.ty", "transform.translation.y", -34, 0, 0.5);
  after(0.55, () => { if (token === paneAnimToken && ui)
    clearLayerAnims(ui.pane, ["fp.appear.scale", "fp.appear.opacity", "fp.appear.ty"]); });
}
function animatePaneOut(done) {          // native minimize: shrink + fade, .30s
  if (!ui) { done(); return; }
  const token = ++paneAnimToken;
  layerAnim(ui.pane, "fp.min.scale", "transform.scale", 1, 0.01, 0.3);
  layerAnim(ui.pane, "fp.min.opacity", "opacity", 1, 0, 0.3);
  after(0.32, () => { if (ui) clearLayerAnims(ui.pane, ["fp.min.scale", "fp.min.opacity"]);
                      if (token === paneAnimToken) done(); });
}

// ---- window, trigger, sidebar, pane ----
function gesture(kind, name, view) {
  const g = cls(kind).alloc().call("initWithTarget:action:", ui.target, ACTION);
  g.setName_(name);
  view.addGestureRecognizer_(g);
  return g;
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

  // Pane: content fills the whole ratio; floating pill on top, resize grip.
  const radius = Math.min(60, Math.max(0, Number(pref("cornerRadius")) || 32));
  ui.pane = cls("UIView").alloc().initWithFrame_([0, 0, 300, 400]);
  ui.pane.setBackgroundColor_(color("systemBackgroundColor"));
  ui.pane.setClipsToBounds_(true);
  ui.pane.layer().setCornerRadius_(radius);
  ui.pane.layer().setShadowRadius_(14.2);          // ShadowRadius native default
  ui.pane.layer().setShadowOpacity_(0.35);
  ui.pane.layer().setShadowOffset_([0, 6]);
  ui.pane.setHidden_(true);
  win.addSubview_(ui.pane);

  // Floating pill: drag to move, tap to expand minimize/close buttons.
  ui.pill = cls("UIView").alloc().initWithFrame_([118, 8, PILL_W, PILL_H]);
  ui.pill.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(0.35));
  ui.pill.layer().setCornerRadius_(PILL_H / 2);
  ui.pill.setClipsToBounds_(true);
  const pillLine = cls("UIView").alloc().initWithFrame_([(PILL_W - 28) / 2, (PILL_H - 4) / 2, 28, 4]);
  pillLine.setBackgroundColor_(color("whiteColor").colorWithAlphaComponent_(0.85));
  pillLine.layer().setCornerRadius_(2);
  pillLine.setUserInteractionEnabled_(false);
  ui.pill.addSubview_(pillLine);
  ui.pane.addSubview_(ui.pill);
  gesture("UITapGestureRecognizer", "fp-pill", ui.pill);
  gesture("UIPanGestureRecognizer", "fp-move", ui.pill);
  ui.minBtn = pillButton("—", "fp-min");
  ui.closeBtn = pillButton("✕", "fp-close");

  // Native four-edge areas (FPHost viewDidLoad + FPHostGestureAreas359):
  // invisible 16pt bands centred on each border -- tap top/left = return to
  // fullscreen, tap bottom/right = minimize; long-press (.35s) any edge drags
  // the window; 36pt corner arcs long-press to resize (centre-anchored, like
  // native windowScale), tap a bottom corner = side-hang (JS: minimize);
  // 80x18 bottom-centre area pans to drag, tap minimizes (style-1 default).
  // They live on the window (pane clips its bounds), laid out in layout().
  ui.edges = {}; ui.corners = [];
  ["top", "left", "bottom", "right"].forEach(side => {
    const e = cls("UIView").alloc().initWithFrame_([0, 0, 10, 10]);
    e.setBackgroundColor_(color("clearColor")); e.setHidden_(true);
    win.addSubview_(e); ui.edges[side] = e;
    gesture("UITapGestureRecognizer", "fp-edge-" + side, e);
    const hold = gesture("UILongPressGestureRecognizer", "fp-edge-" + side + "-hold", e);
    quiet(() => hold.call("setMinimumPressDuration:", 0.35));
  });
  for (let i = 0; i < 4; i++) {
    const c = cls("UIView").alloc().initWithFrame_([0, 0, 36, 36]);
    c.setBackgroundColor_(color("clearColor")); c.setHidden_(true);
    win.addSubview_(c); ui.corners.push(c);
    const hold = gesture("UILongPressGestureRecognizer", "fp-corner-" + i + "-hold", c);
    quiet(() => hold.call("setMinimumPressDuration:", 0.35));
    if (i >= 2) gesture("UITapGestureRecognizer", "fp-corner-" + i, c);
  }
  ui.areaBottom = cls("UIView").alloc().initWithFrame_([0, 0, 80, 18]);
  ui.areaBottom.setBackgroundColor_(color("clearColor")); ui.areaBottom.setHidden_(true);
  win.addSubview_(ui.areaBottom);
  gesture("UITapGestureRecognizer", "fp-area-bottom", ui.areaBottom);
  gesture("UIPanGestureRecognizer", "fp-area-move", ui.areaBottom);

  ui.backdrop = cls("UIView").alloc().initWithFrame_([0, 0, sw, sh]);
  ui.backdrop.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(0.10));
  ui.backdrop.setHidden_(true);
  win.addSubview_(ui.backdrop);
  gesture("UITapGestureRecognizer", "fp-backdrop", ui.backdrop);
  ui.sidebar = cls("UIView").alloc().initWithFrame_([0, 0, 64, 100]);
  ui.sidebar.setClipsToBounds_(true);
  ui.sidebar.layer().setCornerRadius_(22);
  ui.sidebar.setHidden_(true);
  win.addSubview_(ui.sidebar);

  ui.trigger = cls("UIView").alloc().initWithFrame_([0, 0, 26, 76]);
  ui.trigger.setBackgroundColor_(color("secondaryLabelColor").colorWithAlphaComponent_(0.35));
  ui.trigger.layer().setCornerRadius_(6);
  ui.trigger.setClipsToBounds_(true);
  win.addSubview_(ui.trigger);
  gesture("UITapGestureRecognizer", "fp-trigger", ui.trigger);
  gesture("UIPanGestureRecognizer", "fp-trigger-pan", ui.trigger);

  layoutTrigger();
  win.setHidden_(!enabled || pref("trigger") === false && !openBid);
  log("FlankPane: window built", sw + "x" + sh);
  return true;
}
function pillButton(text, name) {
  const b = cls("UIView").alloc().initWithFrame_([0, 2, BTN, BTN]);
  b.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(0.45));
  b.layer().setCornerRadius_(BTN / 2);
  b.setClipsToBounds_(true);
  const label = cls("UILabel").alloc().initWithFrame_([0, 0, BTN, BTN]);
  label.setText_(text);
  label.setTextAlignment_(1);
  label.setTextColor_(color("whiteColor"));
  label.setUserInteractionEnabled_(false);
  b.addSubview_(label);
  b.setHidden_(true);
  ui.pane.addSubview_(b);
  gesture("UITapGestureRecognizer", name, b);
  return b;
}
function setChromeVisible(v) {
  if (!ui || !ui.edges) return;
  Object.keys(ui.edges).forEach(k => ui.edges[k].setHidden_(!v));
  ui.corners.forEach(c => c.setHidden_(!v));
  ui.areaBottom.setHidden_(!v);
}
function raiseChrome() {
  if (!ui) return;
  ui.pane.bringSubviewToFront_(ui.minBtn);
  ui.pane.bringSubviewToFront_(ui.closeBtn);
  ui.pane.bringSubviewToFront_(ui.pill);
}
function setPillButtons(open) {
  pillOpen = !!open;
  const token = ++pillToken;
  if (ui) { ui.minBtn.setHidden_(!pillOpen); ui.closeBtn.setHidden_(!pillOpen); }
  if (pillOpen) {
    log("FlankPane: pill buttons shown");
    after(3, () => { if (token === pillToken && pillOpen) setPillButtons(false); });
  }
}
function layoutTrigger() {
  if (!ui) return;
  const [sw, sh] = screenSize();
  const thick = Math.min(24, Math.max(6, Number(pref("triggerThickness")) || 12));
  const len = Math.min(160, Math.max(40, Number(pref("triggerLength")) || 76));
  const y = String(pref("triggerPosition") || "右下角") === "右侧中部"
    ? Math.round(sh * 0.5 - len / 2) : sh - len - 110;
  ui.trigger.setFrame_([sw - thick - 14, y, thick + 14, len]);
  ui.trigger.setHidden_(pref("trigger") === false);
}
function layout() {
  if (!ui || !frame) return;
  const [x, y, w, h] = frame, [sw] = screenSize();
  ui.pane.setFrame_([x, y, w, h]);   // keyboard is fitted into the pane, no lift
  ui.pill.setFrame_([(w - PILL_W) / 2, 8, PILL_W, PILL_H]);
  ui.minBtn.setFrame_([w / 2 - PILL_W / 2 - 6 - BTN, 2, BTN, BTN]);
  ui.closeBtn.setFrame_([w / 2 + PILL_W / 2 + 6, 2, BTN, BTN]);
  if (ui.edges) {                     // 16pt bands centred on each border
    const t = 16;
    ui.edges.top.setFrame_([x, y - t / 2, w, t]);
    ui.edges.bottom.setFrame_([x, y + h - t / 2, w, t]);
    ui.edges.left.setFrame_([x - t / 2, y, t, h]);
    ui.edges.right.setFrame_([x + w - t / 2, y, t, h]);
    const cs = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];
    ui.corners.forEach((c, i) => c.setFrame_([cs[i][0] - 18, cs[i][1] - 18, 36, 36]));
    ui.areaBottom.setFrame_([x + (w - 80) / 2, y + h - 18, 80, 18]);
  }
  if (hosted && hosted.view) {
    const cw = w, ch = h, k = cw / sw, geo = keyboardGeometry();
    hosted.view.setTransform_([1, 0, 0, 1, 0, 0]);
    hosted.view.setBounds_([0, 0, sw, geo.sceneH]);
    // Extended scene (see keyboardGeometry): displayed view height is
    // ch + shift; top-align then lift by shift => centre ch/2 - shift/2.
    // layout() owns this, so reassert/resize/drag never fight it.
    if (Math.round(geo.shift) !== lastShift) { lastShift = Math.round(geo.shift);
      log("FlankPane: keyboard shift", lastShift, "keyH", Math.round(geo.keyH),
          "scale", geo.k.toFixed(3), "sceneH", geo.base, "->", geo.sceneH,
          keyEstimated ? "(estimated height)" : ""); }
    hosted.view.setCenter_([cw / 2, ch / 2 - geo.shift / 2]);
    hosted.view.setTransform_([k, 0, 0, k, 0, 0]);   // uniform: scene frame matches ratio
  }
}
function sidebarApps() {
  const count = Math.min(8, Math.max(1, Number(pref("sidebarCount")) || 8));
  const pinned = String(pref("apps") || "").split(",").map(s => s.trim()).filter(Boolean);
  const recents = String(pref("recents") || "").split(",").map(s => s.trim()).filter(Boolean);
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
  const list = [...new Set([...pinned, ...recents, ...extra])]
    .filter(bid => bid && bid !== frontApp).slice(0, count);
  if (minimizedBid && !list.includes(minimizedBid)) list.unshift(minimizedBid);
  return list.slice(0, 8);
}
function hideSidebar() {
  sidebarToken++; sidebarShown = false;
  if (!ui) return;
  ui.backdrop.setHidden_(true);
  if (!quiet(() => ui.sidebar.isHidden())) {
    // native: spring out .32s to tucked (+80), then hide
    layerAnim(ui.sidebar, "fp.rail.tx", "transform.translation.x", 0, 80, 0.32);
    layerAnim(ui.sidebar, "fp.rail.opacity", "opacity", 1, 0, 0.32);
    const token = sidebarToken;
    after(0.34, () => { if (token === sidebarToken && ui && !sidebarShown) {
      ui.sidebar.setHidden_(true);
      clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]); } });
  }
}
function toggleSidebar() { if (sidebarShown) hideSidebar(); else showSidebar(); }
// Native rail (FPHost layoutRadialIconsInBounds + rebuildMenu): 64 wide,
// vertically centred, 8pt from the right edge, corner 22, system-material
// blur at SidebarOpacity (0.4), 44pt icons at x=10 on 60pt rows, icon corner
// 13 with a white .38 border, dim backdrop (0.10) tap-outside closes, no
// auto-hide. Springs in from tucked +80 over .42s.
function showSidebar() {
  if (!build()) return;
  const bids = sidebarApps();
  if (!bids.length) { log("FlankPane: sidebar empty; open an app by long-press first"); return; }
  const [sw, sh] = screenSize(), w = 64, h = bids.length * 60 + 4;
  const opacity = Math.min(1, Math.max(0.2, Number(pref("sidebarOpacity")) || 0.4));
  each(ui.sidebar.subviews(), sub => sub.removeFromSuperview());
  sidebarBids = bids; sidebarRows = []; sidebarRowFrames = [];
  const railX = sw - w - 8, railY = Math.round((sh - h) / 2);
  const blur = quiet(() => cls("UIVisualEffectView").alloc().call("initWithEffect:",
    cls("UIBlurEffect").call("effectWithStyle:", 8)));   // systemMaterial-ish
  if (blur) {
    blur.setFrame_([0, 0, w, h]); blur.setAlpha_(opacity);
    blur.setUserInteractionEnabled_(false);
    ui.sidebar.addSubview_(blur);
    ui.sidebar.setBackgroundColor_(color("clearColor"));
  } else {
    ui.sidebar.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(opacity + 0.35));
  }
  bids.forEach((bid, i) => {
    const row = cls("UIView").alloc().initWithFrame_([10, 10 + i * 60, 44, 44]);
    row.setBackgroundColor_(color("systemGrayColor").colorWithAlphaComponent_(0.60));
    row.layer().setCornerRadius_(13);
    row.layer().setBorderWidth_(1);
    quiet(() => row.layer().call("setBorderColor:",
      color("whiteColor").colorWithAlphaComponent_(0.38).CGColor()));
    row.setClipsToBounds_(true);
    const icon = cls("UIImageView").alloc().initWithFrame_([0, 0, 44, 44]);
    const img = iconOf(bid);
    if (img) icon.setImage_(img);
    icon.setContentMode_(2);           // aspect fill, like native
    icon.setUserInteractionEnabled_(false);
    row.addSubview_(icon);
    if (bid === minimizedBid) {
      const dot = cls("UIView").alloc().initWithFrame_([34, 2, 8, 8]);
      dot.setBackgroundColor_(color("systemBlueColor"));
      dot.layer().setCornerRadius_(4); dot.setUserInteractionEnabled_(false);
      row.addSubview_(dot);
    }
    ui.sidebar.addSubview_(row);
    sidebarRows.push(row);
    sidebarRowFrames.push([railX + 10, railY + 10 + i * 60, 44, 44]);
    gesture("UITapGestureRecognizer", "fp-pick-" + i, row);
  });
  ui.sidebar.setFrame_([railX, railY, w, h]);
  ui.window.bringSubviewToFront_(ui.backdrop);
  ui.window.bringSubviewToFront_(ui.sidebar);
  ui.window.bringSubviewToFront_(ui.trigger);
  ui.backdrop.setHidden_(false);
  ui.sidebar.setHidden_(false);
  ui.window.setHidden_(false);
  clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]);
  layerAnim(ui.sidebar, "fp.rail.tx", "transform.translation.x", 80, 0, 0.42);
  layerAnim(ui.sidebar, "fp.rail.opacity", "opacity", 0, 1, 0.42);
  const token = ++sidebarToken;
  after(0.45, () => { if (token === sidebarToken && ui && sidebarShown)
    clearLayerAnims(ui.sidebar, ["fp.rail.tx", "fp.rail.opacity"]); });
  sidebarShown = true;
  log("FlankPane: sidebar shown", bids.join(","));
}
function highlightSidebarAt(point) {
  let hit = -1;
  if (point) sidebarRowFrames.forEach((f, i) => {
    if (point[0] >= f[0] && point[0] < f[0] + f[2] &&
        point[1] >= f[1] && point[1] < f[1] + f[3]) hit = i;
  });
  sidebarRows.forEach((row, i) => safe("rail highlight", () => {
    row.layer().setBorderWidth_(i === hit ? 4 : 1);
    quiet(() => row.layer().call("setBorderColor:", (i === hit
      ? color("systemBlueColor")
      : color("whiteColor").colorWithAlphaComponent_(0.38)).CGColor()));
  }));
  return hit;
}

// ---- open / minimize / close ----
function openPane(bid) {
  if (!enabled || !bid) return;
  bid = String(bid);
  if (bid === minimizedBid && hosted) { restorePane(); return; }
  if (openBid === bid && hosted && !minimizedBid) { closePane(); return; }
  if (bid === frontApp) { log("FlankPane:", bid, "is already open full screen, not hosting it"); return; }
  if (!build()) return;
  closePane();                                   // one pane at a time
  openBid = bid;
  frame = storedFrame(bid) || defaultFrame();
  safe("save recent", () => {
    const recents = String(pref("recents") || "").split(",").map(s => s.trim()).filter(s => s && s !== bid);
    recents.unshift(bid);
    if (typeof setPref === "function") setPref("recents", recents.slice(0, 8).join(","));
  });
  setPillButtons(false);
  layout();
  ui.pane.setHidden_(false);
  setChromeVisible(true);
  animatePaneIn();
  ui.window.setHidden_(false);
  ui.window.bringSubviewToFront_(ui.pane);
  ui.window.bringSubviewToFront_(ui.trigger);
  log("FlankPane: opening", bid);
  const id = ++openId;
  inTurn(() => waitForScene(bid, id, 0));
}
function minimizePane() {
  if (!openBid || minimizedBid || !ui) return;
  setPillButtons(false);
  keyFrameH = 0;
  if (hosted) setForeground(hosted.scene, true, true);
  saveFrame();
  minimizedBid = openBid;
  endKeyboard();
  setChromeVisible(false);
  animatePaneOut(() => { if (ui && minimizedBid) ui.pane.setHidden_(true); });
  hideSidebar();
  log("FlankPane: minimized", minimizedBid, "(restore from the sidebar)");
}
function restorePane() {
  if (!minimizedBid || !hosted) return;
  minimizedBid = null;
  ui.pane.setHidden_(false);
  setChromeVisible(true);
  animatePaneIn();
  ui.window.setHidden_(false);
  setForeground(hosted.scene, true);
  layout();
  lockKeyboard();
  reassert("restore");
  log("FlankPane: restored", openBid);
}
function closePane() {
  setPillButtons(false);
  openId++;
  saveFrame();
  inTurn(unhost);
  openBid = null; minimizedBid = null; keyTop = null; keyFrameH = 0;
  if (ui) { ui.pane.setHidden_(true); setChromeVisible(false); }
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
    if (state >= 4) {
      if (triggerDrag.opened && !triggerDrag.wasShown) hideSidebar();
      triggerDrag = null; highlightSidebarAt(null); return;
    }
    if (!triggerDrag.opened && t[0] <= -12 && state !== 3) {
      triggerDrag.opened = true; showSidebar();
    }
    if (sidebarShown) {
      const point = quiet(() => g.locationInView_(ui.window));
      triggerDrag.hit = highlightSidebarAt(point);
    }
    if (state === 3) {
      const hit = triggerDrag.hit, opened = triggerDrag.opened;
      triggerDrag = null; highlightSidebarAt(null);
      if (hit >= 0 && sidebarBids[hit]) { hideSidebar(); openPane(sidebarBids[hit]); }
      else if (!opened && t[0] < -20) showSidebar();
    }
    return;
  }
  if (!frame) return;
  const isHold = kind.indexOf("-hold") > 0;
  if (state === 1) {
    drag = { kind, f: frame.slice(),
             start: quiet(() => g.locationInView_(ui.window)) || null };
    if (pillOpen) setPillButtons(false);
    return;
  }
  if (!drag || drag.kind !== kind) return;
  const [sw, sh] = screenSize(), f = drag.f;
  let t = quiet(() => g.translationInView_(ui.window));
  if (isHold) {                        // long-press: derive delta from location
    const loc = quiet(() => g.locationInView_(ui.window));
    t = (loc && drag.start) ? [loc[0] - drag.start[0], loc[1] - drag.start[1]] : [0, 0];
  }
  if (!t) t = [0, 0];
  if (kind === "fp-move" || kind === "fp-area-move" ||
      (isHold && kind.indexOf("fp-edge-") === 0)) {
    frame = [Math.min(Math.max(f[0] + t[0], -f[2] + 60), sw - 60),
             Math.min(Math.max(f[1] + t[1], 0), sh - 40), f[2], f[3]];
  } else if (isHold && kind.indexOf("fp-corner-") === 0) {
    // Native corner resize scales about the window centre (windowScale).
    const ratio = aspectRatio(), cx = f[0] + f[2] / 2, cy = f[1] + f[3] / 2;
    const loc = quiet(() => g.locationInView_(ui.window));
    let w = f[2];
    if (loc && drag.start) {
      const d0 = Math.max(1, Math.hypot(drag.start[0] - cx, drag.start[1] - cy));
      const d1 = Math.hypot(loc[0] - cx, loc[1] - cy);
      w = f[2] * d1 / d0;
    }
    w = Math.round(Math.min(Math.max(w, 160), sw, sh / ratio));
    frame = frameForWidth(cx - w / 2, cy - w * ratio / 2, w);
  } else {                            // fp-resize (kept): aspect, dominant axis
    const ratio = aspectRatio();
    const dw = Math.abs(t[0]) >= Math.abs(t[1]) / ratio ? t[0] : t[1] / ratio;
    const maxW = Math.min(sw - f[0], (sh - f[1]) / ratio);
    const w = Math.round(Math.min(Math.max(f[2] + dw, Math.min(160, maxW)), maxW));
    frame = [f[0], f[1], w, Math.round(w * ratio)];
  }
  layout();
  if (state >= 3) {
    drag = null;
    saveFrame();
    reassert(kind.indexOf("corner") > 0 || kind === "fp-resize" ? "resize-end" : "drag-end");
  }
}
function gestured(name, g) {
  if (name === "fp-pill") setPillButtons(!pillOpen);
  else if (name === "fp-trigger") toggleSidebar();
  else if (name === "fp-backdrop") hideSidebar();
  else if (name === "fp-close") closePane();
  else if (name === "fp-min") minimizePane();
  else if (name === "fp-edge-top" || name === "fp-edge-left") closePane();  // fullscreen
  else if (name === "fp-edge-bottom" || name === "fp-edge-right" ||
           name === "fp-area-bottom" || name === "fp-corner-2" ||
           name === "fp-corner-3") minimizePane();                        // side-hang/min
  else if (name.indexOf("fp-pick-") === 0) {
    const bid = sidebarBids[Number(name.slice(8))];
    hideSidebar();
    if (bid) openPane(bid);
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
  if (ui && enabled && openBid && !minimizedBid) {
    ui.window.setHidden_(false); ui.pane.setHidden_(false); setChromeVisible(true);
  }
  reassert("keep-alive");
});
hook("SBLockStateAggregator", "_updateLockState", (self, orig) => {
  orig();
  try {
    const locked = has(self, "lockState") && Number(quiet(() => self.lockState())) !== 0;
    if (locked) { if (sidebarShown) hideSidebar(); }
    else if (hosted && !minimizedBid) reassertSoon("unlock");
  } catch (e) { log("FlankPane lockstate:", String(e)); }
});
// Going home backgrounds every app, the hosted one too: re-foreground after.
hook("SpringBoard", "frontDisplayDidChange:", (self, orig, display) => {
  orig();
  frontApp = (display && has(display, "bundleIdentifier"))
    ? quiet(() => display.bundleIdentifier()) : null;
  if (hosted && !minimizedBid && frontApp !== hosted.bid) {
    after(0.4, () => reassert("front-change"));
    after(1.2, () => reassert("front-change-settled"));
  }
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
  if (!hosted || minimizedBid || !frame || updatingSettings || !settings) return null;
  if (!isHostedScene(self)) return null;
  const [sw] = screenSize(), sceneH = sceneTargetH();
  const curFg = has(settings, "isForeground") ? !!quiet(() => settings.isForeground()) : null;
  const curFrame = has(settings, "frame") ? quiet(() => settings.frame()) : null;
  const curOccluded = has(settings, "isOccluded") ? !!quiet(() => settings.isOccluded()) : null;
  const frameOk = curFrame && Math.round(curFrame[0]) === 0 && Math.round(curFrame[1]) === 0 &&
                  Math.round(curFrame[2]) === sw && Math.round(curFrame[3]) === sceneH;
  if (curFg === true && frameOk && !curOccluded) return null;   // already ours
  const copy = quiet(() => settings.mutableCopy());
  if (!copy) return null;
  safe("intercept settings", () => {
    if (has(copy, "setForeground:")) copy.setForeground_(true);
    if (has(copy, "setOccluded:")) copy.setOccluded_(false);
    if (has(copy, "setDeactivationReasons:")) copy.setDeactivationReasons_(0);
    if (has(copy, "setFrame:")) copy.setFrame_([0, 0, sw, sceneH]);
  });
  interceptCount++;
  if (interceptCount <= 5 || interceptCount % 50 === 0)
    log("FlankPane: scene settings intercepted (#" + interceptCount + ") fg", curFg,
        "frame", curFrame ? curFrame.map(n => Math.round(n)).join(",") : "?",
        "-> fg true frame 0,0," + sw + "," + sceneH);
  return copy;
}
hook("FBScene", "updateSettings:withTransitionContext:completion:",
     (self, orig, settings, context, completion) => {
       let intercepted = null;
       try { intercepted = interceptSettings(self, settings); }
       catch (e) { log("FlankPane intercept:", String(e)); }
       const r = orig(intercepted || settings, context, completion);
       // Fallback only: view attachment/alpha and any scene we could not
       // identify. Settings already intercepted need no repair (no drift).
       if (hosted && !minimizedBid && !updatingSettings) reassertSoon("scene-settings");
       return r;
     });
// Control Center / Notification Center coming up: the pane window (level 100)
// is already below them, so it stays open underneath and is still there when
// they dismiss -- unlike PullOver, which closes. Just park the sidebar so it
// is not left hanging open behind them (hooks PullOver proved on 2.1.1).
function systemOverlayWillPresent(what) {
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
  if (hosted && quiet(() => self.bundleIdentifier()) === hosted.bid) closePane();
});
// Keyboard up/down from two sources (PullOver-proved): the arbiter is told about
// every app's keyboard, the switcher gets a frame for some. v0.3.8 heard neither
// on device (no log at all), so every event logs and frame parsing accepts the
// shapes the pump may hand back (array, {x,y,width,height}, NSValue, origin/size).
function parseFrame(v) {
  if (!v) return null;
  if (Array.isArray(v) && v.length >= 4) return v.map(Number);
  if (typeof v.CGRectValue === "function" || has(v, "CGRectValue")) { const f = quiet(() => v.CGRectValue()); if (f) return parseFrame(f); }
  if (typeof v === "object") {
    if (v.width !== undefined) return [Number(v.x) || 0, Number(v.y) || 0, Number(v.width), Number(v.height)];
    if (v.size) return [Number(v.origin && v.origin.x) || 0, Number(v.origin && v.origin.y) || 0,
                        Number(v.size.width), Number(v.size.height)];
  }
  return null;
}
let lastKeyUp = null, lastKeyH = 0;   // dedupe: switcher repeats up/down many times
function keyboardAt(source, up, rawFrame) {
  const f = parseFrame(rawFrame);
  const [, sh] = screenSize();
  const real = up && f && f[3] > 100 && f[3] < sh - 100 ? f[3] : 0;
  const keyH = up ? (real || Math.round(sh * 0.38)) : 0;
  if (hosted && !minimizedBid && lastKeyUp === !!up &&
      (!up || Math.abs(keyH - lastKeyH) < 20)) return;
  log("FlankPane: keyboard", up ? "up" : "down", "from", source,
      "frame", f ? f.map(n => Math.round(n)).join(",") : String(rawFrame));
  if (!hosted || minimizedBid) return;
  lastKeyUp = !!up; lastKeyH = keyH;
  if (up) {
    keyFrameH = keyH;   // estimate until a real frame lands
    keyEstimated = !real;
    keyTop = f ? f[1] : sh - keyFrameH;
    reassert("keyboard-up", true);   // writes extended sceneH + layout + fit
  } else {
    keyFrameH = 0; keyEstimated = false; keyTop = null;
    reassert("keyboard-down", true); // restores base sceneH + layout
    after(0.4, () => { if (keyTop === null && !hosted) unfitKeyboard(); });
  }
}
hook("_UIKeyboardArbiterClientInputDestination",
     "_didHandleKeyboardClientChange:shouldConsiderSnapshottingKeyboard:isLocalEvent:",
     (self, orig, info) => {
       const handled = orig();
       try {
         if (!info) log("FlankPane: keyboard arbiter event with no info");
         else keyboardAt("arbiter",
           !!quiet(() => info.keyboardOnScreen()) && !quiet(() => info.isFloating()),
           quiet(() => info.keyboardPosition()));
       } catch (e) { log("FlankPane keyboard arbiter:", String(e)); }
       return handled;
     });
hook("SBFluidSwitcherViewController", "_handleKeyboardFrameWillChange:", (self, orig, note) => {
  orig();
  try {
    const value = note && note.call("valueForKeyPath:", "userInfo.UIKeyboardFrameEndUserInfoKey");
    const f = parseFrame(value);
    if (f) { const [, sh] = screenSize();
      keyboardAt("switcher", f[1] < sh - 100 && f[1] + f[3] >= sh - 1, f); }
    else log("FlankPane: keyboard switcher event, unparsed frame", String(value));
  } catch (e) { log("FlankPane keyboard switcher:", String(e)); }
});
// The keyboard window may not exist when the lock is taken; fit it as it presents.
hook("SBInputUISceneController", "scenePresenter:didPresentScene:",
     (self, orig, presenter, scene) => {
       orig();
       if (!hosted || minimizedBid) return;
       fitKeyboard(presenter && has(presenter, "hostingWindowForScene:")
         ? quiet(() => presenter.call("hostingWindowForScene:", scene)) : null);
     });

// ---- long-press an icon -> 用浮窗打开 ----
hook("SBIconView", "applicationShortcutItems", (self, orig) => {
  const items = [];
  each(orig(), item => items.push(item));
  if (!enabled) return items;
  const bid = (has(self, "applicationBundleIdentifierForShortcuts") &&
               quiet(() => self.applicationBundleIdentifierForShortcuts())) ||
              (has(self, "applicationBundleIdentifier") &&
               quiet(() => self.applicationBundleIdentifier()));
  const Item = cls("SBSApplicationShortcutItem");
  if (!bid || !Item) return items;
  const item = Item.alloc().init();
  item.setLocalizedTitle_("用浮窗打开");
  item.setBundleIdentifierToLaunch_(String(bid));
  item.setType_(TYPE);
  items.push(item);
  return items;
});
function handleShortcut(item, bid) {
  if (!item || safe("shortcut type", () => item.type()) !== TYPE) return false;
  const targetBid = bid || safe("shortcut bundle", () => item.bundleIdentifierToLaunch());
  if (targetBid) after(0.35, () => openPane(String(targetBid)));
  return true;
}
hook("SBHIconViewApplicationShortcutsContextMenuProvider",
     "shouldActivateApplicationShortcutItem:atIndex:forIconView:",
     (self, orig, item, index, iconView) =>
       handleShortcut(item, null) ? false : orig(item, index, iconView));
hook("+SBHIconViewApplicationShortcutsContextMenuProvider",
     "activateShortcut:withBundleIdentifier:forIconView:",
     (self, orig, item, bid, iconView) => { if (!handleShortcut(item, bid)) orig(item, bid, iconView); });

// ---- settings ----
let lastOpenPref = !!pref("open");
let lastShape = String(pref("aspect")) + "/" + String(pref("width"));
onPrefs(() => {
  const want = !!pref("open");
  if (want !== lastOpenPref) {
    lastOpenPref = want;
    if (want) openPane(String(pref("bundleId") || "").trim());
    else closePane();
    return;
  }
  const shape = String(pref("aspect")) + "/" + String(pref("width"));
  if (shape !== lastShape) {
    lastShape = shape;
    if (openBid && !minimizedBid) { frame = defaultFrame(); layout(); saveFrame(); }
  }
  safe("trigger pref", () => {
    if (!build()) return;
    layoutTrigger();
    if (pref("trigger") === false) hideSidebar();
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

log("FlankPane", VERSION, "loaded on", device.model, "iOS", device.system,
    "(" + (typeof newClass === "function" ? "resident" : "pump") +
    " mode: trigger, sidebar, drag/resize/minimize, presenter hosting, keyboard lock — full function either way)");
