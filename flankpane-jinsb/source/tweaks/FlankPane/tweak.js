// FlankPane for jinsb (source tweak, v0.2.7) — floating app window on iOS 27, no jailbreak.
// A from-scratch JavaScript reimplementation of the core of FlankPane 432 (iOS 16 RootHide):
// one floating window, opened from an icon's long-press menu ("用浮窗打开") or from settings,
// drag by the title bar, resize from the bottom-right corner, close with the ✕ button.
//
// How it works, in jinsb terms: this script runs in SpringBoard. It launches the app suspended,
// finds its FBScene, hosts the scene in a _UISceneLayerHostContainerView (the same core path
// MilkyWay uses on iOS 27), scales it into a small UIWindow of our own, and keeps the scene
// foreground with a timer plus an FBScene settings hook while the window is open.
//
// Not in v0.1 (they need other processes or a later pass): notification pull-down, camera
// handoff (mediaserverd), Crane, keyboard helper in other apps, multi-window, sidebar.

const TYPE = "com.yanchu.flankpane.openwindow";
const BAR = 36;                       // title bar height
let enabled = true;
let win = null, panel = null, bar = null, title = null, content = null, grip = null, closeBtn = null, moveHandler = null, resizeHandler = null, cornerWin = null, cornerHandler = null, trayWin = null, trayHandlers = [], trayBids = [], lastBid = null, kbWin = null, hostedHosts = [];
let openBid = null, openScene = null, keepAlive = null, opening = false;
let frame = null;                     // [x, y, w, h] of the pane, in interface coordinates
let drag = null;                      // {mode: "move"|"resize", sx, sy, f:[...]}

function safe(what, fn) { try { return fn(); } catch (e) { log("FlankPane", what + ":", String(e)); return null; } }
const app = () => cls("UIApplication").sharedApplication();
const color = name => cls("UIColor")[name]();

function toArray(x) {
  if (!x) return [];
  if (Array.isArray(x)) return x.slice();
  return safe("toArray", () => {
    if (x.allObjects) { const a = x.allObjects(); if (Array.isArray(a)) return a.slice(); }
    const n = Number(x.count()), out = [];
    for (let i = 0; i < n; i++) out.push(x.objectAtIndex_(i));
    return out;
  }) || [];
}
function same(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return safe("isEqual", () => !!a.isEqual_(b)) === true || String(a) === String(b);
}

// ---- SpringBoard's window scene on the display in use (pattern from jinsb's own tweaks) ----
function windowScene() {
  const s = safe("windowSceneManager", () => app().windowSceneManager().activeDisplayWindowScene());
  if (s) return s;
  const all = toArray(safe("connectedScenes", () => app().connectedScenes())).filter(x => safe("isWindowScene", () => x.isKindOfClass_(cls("UIWindowScene"))));
  return all.find(x => safe("activationState", () => x.activationState()) === 0) || all[0] || null;
}
function screenSize() {
  const s = windowScene();
  const b = s ? safe("screen bounds", () => s.screen().bounds()) : null;
  if (b && b[2] > 0) return [b[2], b[3]];
  return [Number(device.width) || 390, Number(device.height) || 844];
}

// ---- finding the app's FBScene ----
// v0.1.0 assumed allScenes exists (it does not on iOS 27). v0.2.7 probed ivars with
// valueForKey:, which hangs the pump for 30 s when this script runs inside jinsb instead
// of resident in SpringBoard (seen in the device log). So: no KVC, no calling methods
// that may not exist. Instead capture FBScene objects as SpringBoard creates/updates
// them, and fall back to guarded method lookups only.
let diagDone = false;
const captured = [];                          // FBScene objects seen since load
function quiet(fn) { try { return fn(); } catch (e) { return null; } }
function has(obj, sel) { return !!quiet(() => obj && obj.respondsToSelector_(sel)); }
function capture(scene) {
  if (scene && !captured.some(x => String(x) === String(scene))) captured.push(scene);
}
hook("FBScene", "init", (self, orig) => { const r = orig(); capture(r || self); return r; });
hook("FBSceneLayerManager", "_setLayers:", (self, orig, layers) => {
  if (has(self, "scene")) capture(quiet(() => self.scene()));
  if (has(self, "delegate")) capture(quiet(() => self.delegate()));
  return orig(layers);
});
hook("SBSceneHandle", "init", (self, orig) => { const r = orig(); capture(r || self); return r; });
function sceneOf(x) {
  if (!x) return null;
  if (has(x, "layerManager")) return x;
  return has(x, "scene") ? quiet(() => x.scene()) : null;
}
function idOf(x) {
  return (has(x, "identifier") && quiet(() => x.identifier())) ||
         (has(x, "sceneIdentifier") && quiet(() => x.sceneIdentifier())) || null;
}
function searchCollection(coll, bid, diag, label) {
  if (!coll) return null;
  const items = [];
  const keys = has(coll, "allKeys") ? quiet(() => coll.allKeys()) : null;
  if (keys) { for (const k of toArray(keys)) items.push([String(k), quiet(() => coll.objectForKey_(k))]); }
  else for (const v of toArray((has(coll, "allValues") && quiet(() => coll.allValues())) || coll)) items.push([null, v]);
  if (diag) diag.push(label + "=" + items.length);
  for (const [key, value] of items) {
    const scene = sceneOf(value);
    const id = idOf(value) || (scene && idOf(scene)) || key;
    if (id && String(id).indexOf(bid) >= 0 && scene) return scene;
  }
  return null;
}
function managers() {
  const out = [], seen = [];
  const add = m => { if (m && !seen.includes(String(m))) { seen.push(String(m)); out.push(m); } };
  add(quiet(() => cls("SBMainWorkspace").sharedInstance().sceneManager()));
  add(quiet(() => cls("FBSceneManager").sharedInstance()));
  const coord = cls("SBSceneManagerCoordinator");
  if (coord && has(coord, "mainDisplaySceneManager")) add(quiet(() => coord.mainDisplaySceneManager()));
  const ws = windowScene();
  if (ws && has(ws, "sceneManager")) add(quiet(() => ws.sceneManager()));
  return out;
}
function findScene(bid) {
  const diag = diagDone ? null : [];
  for (const item of captured) {
    const scene = sceneOf(item);
    const id = idOf(item) || (scene && idOf(scene));
    if (id && String(id).indexOf(bid) >= 0 && scene) return scene;
  }
  if (diag) diag.push("captured=" + captured.length + "[" +
    captured.map(x => String(idOf(x) || "?")).slice(0, 6).join(",") + "]");
  // The SBApplication may hand us its scene/handle directly.
  const sbApp = quiet(() => cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid));
  if (sbApp) for (const sel of ["mainScene", "scene", "mainSceneHandle", "sceneHandle"]) {
    if (!has(sbApp, sel)) continue;
    const scene = sceneOf(quiet(() => sbApp[sel]()));
    if (diag) diag.push("sbApp." + sel + "=" + (scene ? "scene" : "nil"));
    if (scene) return scene;
  }
  for (const mgr of managers()) {
    if (diag) diag.push("mgr:" + String(quiet(() => mgr.class()) || mgr));
    for (const sel of ["allScenes", "scenes", "allSceneHandles", "sceneHandles",
                       "externalApplicationSceneHandles", "foregroundApplicationSceneHandles"]) {
      if (!has(mgr, sel)) continue;
      const hit = searchCollection(quiet(() => mgr[sel]()), bid, diag, sel);
      if (hit) return hit;
    }
  }
  for (const mgr of managers()) {
    for (const sel of ["sceneWithIdentifier:", "sceneForIdentifier:", "existingSceneWithIdentifier:"]) {
      if (!has(mgr, sel)) continue;
      const scene = sceneOf(quiet(() => mgr[sel.replace(":", "_")](bid)));
      if (diag) diag.push(sel + "=" + (scene ? "scene" : "nil"));
      if (scene) return scene;
    }
  }
  const provider = cls("SBSceneIdentityProvider"), sbMgr = cls("SBSceneManager");
  if (provider && sbMgr) {
    const identity = quiet(() => provider.identityForIdentifier_(bid));
    const handle = identity && quiet(() => sbMgr.existingSceneHandleForSceneIdentity_(identity));
    const scene = sceneOf(handle);
    if (diag) diag.push("identity=" + (identity ? "yes" : "no") +
                        " handle=" + (scene ? "scene" : handle ? "handle-no-scene" : "no"));
    if (scene) return scene;
  }
  if (diag) { diagDone = true; log("FlankPane diag:", diag.join(" ")); }
  return null;
}
function setForeground(scene, fg) {
  if (!scene) return;
  safe("setForeground", () => {
    const current = scene.settings();
    const [sw, sh] = screenSize();
    const sceneH = (fg && frame) ? Math.round(sw * (frame[3] - BAR) / frame[2]) : sh;
    const curFg = has(current, "isForeground") ? !!current.isForeground() : null;
    const curFrame = has(current, "frame") ? quiet(() => current.frame()) : null;
    const frameOk = !curFrame || (Math.round(curFrame[2]) === sw && Math.round(curFrame[3]) === sceneH);
    if (curFg === !!fg && frameOk) return;          // nothing to change: avoid settings churn
    const settings = current.mutableCopy();
    settings.setForeground_(!!fg);
    if (fg && has(settings, "setDeactivationReasons:")) settings.setDeactivationReasons_(0);
    if (has(settings, "setFrame:")) settings.setFrame_([0, 0, sw, sceneH]);
    scene.updateSettings_withTransitionContext_(settings, null);
  });
}

// ---- the pane ----
const Panel = (typeof newClass === "function") ? safe("newClass", () => newClass("FlankPanePanel", "UIView", {
  "fp_pan:": ["v24@0:8@16", (self, orig, g) => safe("pan", () => onPan(g, "move"))],
  "fp_resize:": ["v24@0:8@16", (self, orig, g) => safe("resize", () => onPan(g, "resize"))],
  "fp_close:": ["v24@0:8@16", () => closePane()],
})) : null;
if (!Panel) log("FlankPane: newClass unavailable (script is running inside jinsb, not resident); drag/resize/close button disabled, use settings to close");

function defaultFrame() {
  const [sw, sh] = screenSize();
  const pct = Math.min(98, Math.max(40, Number(pref("width")) || 92)) / 100;
  const w = Math.round(sw * pct);
  const ratios = { "16:9": 9 / 16, "9:16": 16 / 9, "4:3": 3 / 4, "3:4": 4 / 3, "1:1": 1 };
  const ratio = ratios[String(pref("aspect") || "9:16")];
  const h = Math.round(w * (ratio || sh / sw)) + BAR;
  return [Math.round((sw - w) / 2), Math.round(sh * 0.16), w, Math.min(h, Math.round(sh * 0.86))];
}
function layout() {
  if (!win || !frame) return;
  const [x, y, w, h] = frame, [sw, sh] = screenSize();
  win.setFrame_([x, y, w, h]);
  panel.setFrame_([0, 0, w, h]);
  bar.setFrame_([0, 0, w, BAR]);
  title.setFrame_([12, 0, Math.max(40, w - 60), BAR]);
  grip.setFrame_([w - 34, h - 34, 34, 34]);
  if (content) {
    // The scene renders at full-screen size; scale it down into the pane (MilkyWay's approach).
    const cw = w, ch = h - BAR, sceneH = Math.round(sw * ch / cw), k = cw / sw;
    content.setTransform_([1, 0, 0, 1, 0, 0]);
    content.setBounds_([0, 0, sw, sceneH]);
    content.setCenter_([cw / 2, BAR + ch / 2]);
    content.setTransform_([k, 0, 0, k, 0, 0]);   // uniform scale, scene frame matches pane ratio
  }
}
function buildPane() {
  const scene = windowScene();
  if (!scene) { log("FlankPane: no window scene"); return false; }
  win = cls("UIWindow").alloc().initWithWindowScene_(scene);
  win.setWindowLevel_(950);                       // above Home Screen, below keyboard/status bar alerts
  win.setBackgroundColor_(color("clearColor"));
  win.setClipsToBounds_(true);
  win.layer().setCornerRadius_(18);
  panel = Panel ? Panel.alloc().initWithFrame_([0, 0, 300, 400])
                : cls("UIView").alloc().initWithFrame_([0, 0, 300, 400]);
  panel.setBackgroundColor_(color("systemBackgroundColor"));
  panel.setClipsToBounds_(true);
  panel.layer().setCornerRadius_(18);
  win.addSubview_(panel);
  moveHandler = cls("UIActivityIndicatorView").alloc().init();
  resizeHandler = cls("UIActivityIndicatorView").alloc().init();
  moveHandler.setHidden_(true); resizeHandler.setHidden_(true);
  panel.addSubview_(moveHandler); panel.addSubview_(resizeHandler);

  bar = cls("UIView").alloc().initWithFrame_([0, 0, 300, BAR]);
  bar.setBackgroundColor_(color("secondarySystemBackgroundColor"));
  panel.addSubview_(bar);
  title = cls("UILabel").alloc().initWithFrame_([12, 0, 200, BAR]);
  title.setFont_(cls("UIFont").boldSystemFontOfSize_(14));
  title.setTextColor_(color("labelColor"));
  bar.addSubview_(title);
  const x = cls("UIButton").buttonWithType_(7);   // close button
  closeBtn = x;
  x.setFrame_([300 - 42, 3, 30, 30]);
  x.setAutoresizingMask_(1);                      // flexible left margin: stays at the right edge
  if (Panel) x.addTarget_action_forControlEvents_(panel, "fp_close:", 64);
  else x.addTarget_action_forControlEvents_(moveHandler, "startAnimating", 64);
  bar.addSubview_(x);

  grip = cls("UIView").alloc().initWithFrame_([266, 366, 34, 34]);
  grip.setBackgroundColor_(color("tertiarySystemFillColor"));
  grip.layer().setCornerRadius_(10);
  panel.addSubview_(grip);

  if (Panel) {
    const pan = cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(panel, "fp_pan:");
    bar.addGestureRecognizer_(pan);
    const rz = cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(panel, "fp_resize:");
    grip.addGestureRecognizer_(rz);
  } else {
    const pan = cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(moveHandler, "setColor:");
    bar.addGestureRecognizer_(pan);
    const rz = cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(resizeHandler, "setColor:");
    grip.addGestureRecognizer_(rz);
  }
  return true;
}
function onPan(g, mode) {
  if (!frame) return;
  const state = Number(g.state());                // 1 began, 2 changed, 3 ended, 4 cancelled
  const t = g.translationInView_(win);
  if (state === 1) { drag = { mode, f: frame.slice() }; return; }
  if (!drag || drag.mode !== mode) return;
  const [sw, sh] = screenSize(), f = drag.f;
  if (mode === "move") {
    frame = [Math.min(Math.max(f[0] + t[0], -f[2] + 60), sw - 60),
             Math.min(Math.max(f[1] + t[1], 0), sh - BAR), f[2], f[3]];
  } else {
    const w = Math.min(Math.max(f[2] + t[0], 200), sw);
    const h = Math.min(Math.max(f[3] + t[1], 240), sh);
    frame = [f[0], f[1], Math.round(w), Math.round(h)];
  }
  layout();
  if (state === 3 || state === 4) drag = null;
}

function hostLayers() {
  if (!content || !openScene) return;
  safe("host layers", () => {
    const layers = toArray(openScene.layerManager().layers());
    if (layers.length && layers.length === hostedHosts.length) return;
    log("FlankPane: scene layers:", layers.length, "hosted:", hostedHosts.length);
    for (const sub of hostedHosts) safe("remove host", () => sub.removeFromSuperview());
    hostedHosts = [];
    const [sw, sh] = screenSize();
    const sceneH = frame ? Math.round(sw * (frame[3] - BAR) / frame[2]) : sh;
    for (const layer of layers) {
      const host = content._createHostViewForLayer_(layer);
      if (!host) continue;
      const clsName = String(quiet(() => host.class()) || "");
      log("FlankPane: layer host", clsName);
      if (clsName.indexOf("Keyboard") >= 0 || clsName === "_UIExternalSceneLayerHostView") {
        if (!kbWin) {
          kbWin = cls("UIWindow").alloc().initWithWindowScene_(windowScene());
          kbWin.setFrame_([0, 0, sw, sh]);
          kbWin.setWindowLevel_(2000);
          kbWin.setBackgroundColor_(color("clearColor"));
        }
        host.setFrame_([0, 0, sw, sh]);
        kbWin.addSubview_(host);
        hostedHosts.push(host);
        kbWin.setHidden_(false);
      } else {
        host.setFrame_([0, 0, sw, sceneH]);
        content.addSubview_(host);
        hostedHosts.push(host);
      }
    }
    if (kbWin && !hostedHosts.some(h => same(quiet(() => h.window()), kbWin))) kbWin.setHidden_(true);
  });
}
function trayApps() {
  const configured = String(pref("apps") || "").split(",").map(x => x.trim()).filter(Boolean);
  if (configured.length) return configured.slice(0, 6);
  return String(pref("recents") || "").split(",").map(x => x.trim()).filter(Boolean).slice(0, 6);
}
function hideTray() { if (trayWin) trayWin.setHidden_(true); }
function toggleTray() { if (trayWin && !trayWin.isHidden()) hideTray(); else showTray(); }
function showTray() {
  if (trayWin && !trayWin.isHidden()) return;
  const bids = trayApps();
  if (!bids.length) { log("FlankPane: no recent apps yet; open one by long-press first"); return; }
  const scene = windowScene(); if (!scene) return;
  const [sw, sh] = screenSize(), rowH = 48, w = 230, h = bids.length * rowH + 12;
  if (!trayWin) {
    trayWin = cls("UIWindow").alloc().initWithWindowScene_(scene);
    trayWin.setWindowLevel_(952);
    trayWin.setBackgroundColor_(color("clearColor"));
  }
  for (const sub of toArray(trayWin.subviews())) sub.removeFromSuperview();
  trayHandlers = []; trayBids = bids;
  const panel = cls("UIView").alloc().initWithFrame_([0, 0, w, h]);
  panel.setBackgroundColor_(color("secondarySystemBackgroundColor"));
  panel.layer().setCornerRadius_(16);
  panel.setClipsToBounds_(true);
  trayWin.addSubview_(panel);
  bids.forEach((bid, i) => {
    const handler = cls("UIActivityIndicatorView").alloc().init();
    handler.setHidden_(true);
    trayHandlers.push(handler);
    panel.addSubview_(handler);
    const btn = cls("UIButton").buttonWithType_(1);
    btn.setFrame_([6, 6 + i * rowH, w - 12, rowH - 4]);
    const name = safe("tray name", () =>
      cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid).displayName());
    btn.setTitle_forState_(String(name || bid), 0);
    btn.setTitleColor_forState_(color("labelColor"), 0);
    btn.setBackgroundColor_(color("tertiarySystemFillColor"));
    btn.layer().setCornerRadius_(10);
    btn.addTarget_action_forControlEvents_(handler, "startAnimating", 64);
    panel.addSubview_(btn);
  });
  trayWin.setFrame_([sw - w - 10, sh - h - 70, w, h]);
  trayWin.setHidden_(false);
}
function showCorner() {
  if (cornerWin) { cornerWin.setHidden_(false); return; }
  const scene = windowScene(); if (!scene) return;
  const [sw, sh] = screenSize();
  cornerWin = cls("UIWindow").alloc().initWithWindowScene_(scene);
  cornerWin.setFrame_([sw - 48, sh - 110, 48, 64]);
  cornerWin.setWindowLevel_(951);
  cornerWin.setBackgroundColor_(color("clearColor"));
  cornerHandler = cls("UIActivityIndicatorView").alloc().init();
  cornerHandler.setHidden_(true);
  const btn = cls("UIButton").buttonWithType_(1);
  btn.setFrame_([0, 0, 48, 64]);
  btn.setTitle_forState_("‹", 0);
  btn.setTitleColor_forState_(color("secondaryLabelColor"), 0);
  btn.setAlpha_(0.6);
  btn.addTarget_action_forControlEvents_(cornerHandler, "startAnimating", 64);
  for (const dir of [4, 2]) {          // swipe up / swipe left, one call per swipe
    const swipe = cls("UISwipeGestureRecognizer").alloc().initWithTarget_action_(cornerHandler, "startAnimating");
    swipe.setDirection_(dir);
    btn.addGestureRecognizer_(swipe);
  }
  cornerWin.addSubview_(cornerHandler);
  cornerWin.addSubview_(btn);
  cornerWin.setHidden_(false);
  log("FlankPane: corner trigger shown");
}

function closePane() {
  if (keepAlive) { keepAlive(); keepAlive = null; }
  if (openScene) setForeground(openScene, false);
  openBid = null; openScene = null; opening = false;
  if (content) { safe("remove content", () => content.removeFromSuperview()); content = null; }
  if (kbWin) kbWin.setHidden_(true);
  if (win) win.setHidden_(true);
  log("FlankPane: closed");
}

function openPane(bid) {
  if (!enabled || !bid || opening) return;
  if (openBid === bid && win && !win.isHidden()) { closePane(); return; }
  closePane();
  opening = true; diagDone = false;
  lastBid = bid;
  safe("save recent", () => {
    const recents = String(pref("recents") || "").split(",").map(x => x.trim()).filter(x => x && x !== bid);
    recents.unshift(bid);
    if (typeof setPref === "function") setPref("recents", recents.slice(0, 6).join(","));
  });
  log("FlankPane: opening", bid);
  safe("launch suspended", () => app().launchApplicationWithIdentifier_suspended_(bid, true));
  let tries = 0;
  const poll = () => {
    if (!opening) return;
    const scene = findScene(bid);
    if (!scene) {
      if (++tries > 24) { opening = false; log("FlankPane: gave up waiting for scene of", bid); return; }
      after(0.3, poll); return;
    }
    opening = false;
    safe("show pane", () => showPane(bid, scene));
  };
  after(0.25, poll);
}

function showPane(bid, scene) {
  if (!win && !buildPane()) return;
  const ws = windowScene();
  if (ws && !same(ws, safe("win scene", () => win.windowScene()))) win.setWindowScene_(ws);
  setForeground(scene, true);

  const native = safe("native scene view", () => {
    let handle = captured.find(x => { const sc = sceneOf(x); return sc && same(sc, scene) && has(x, "newSceneViewController"); });
    if (!handle) for (const mgr of managers()) {
      if (has(mgr, "existingSceneHandleForScene:"))
        handle = quiet(() => mgr.existingSceneHandleForScene_(scene));
      if (handle) break;
    }
    if (!handle) {
      const provider = cls("SBSceneIdentityProvider"), sbMgr = cls("SBSceneManager");
      const identity = provider && quiet(() => provider.identityForIdentifier_(bid));
      if (identity && sbMgr) handle = quiet(() => sbMgr.existingSceneHandleForSceneIdentity_(identity));
    }
    log("FlankPane: scene handle", handle ? String(quiet(() => handle.class()) || "yes") : "none");
    if (!handle || !has(handle, "newSceneViewController")) return null;
    const vc = handle.newSceneViewController();
    if (!vc) return null;
    const [sw, sh] = screenSize();
    const sceneH = frame ? Math.round(sw * (frame[3] - BAR) / frame[2]) : sh;
    if (has(vc, "setContentReferenceSize:withContentOrientation:withContainerOrientation:"))
      vc.setContentReferenceSize_withContentOrientation_withContainerOrientation_([sw, sceneH], 1, 1);
    if (has(vc, "setSceneResizesHostedContext:")) vc.setSceneResizesHostedContext_(true);
    const view = vc.view();
    const inner = has(vc, "_sceneView") ? quiet(() => vc._sceneView()) : null;
    for (const v of [view, inner]) {
      if (!v) continue;
      v.setFrame_([0, 0, sw, sceneH]);
      if (has(v, "setActive:")) v.setActive_(true);
      if (has(v, "setVisible:")) v.setVisible_(true);
      if (has(v, "setDisplayMode:animationFactory:completion:"))
        v.setDisplayMode_animationFactory_completion_(4, null, null);
    }
    if (has(vc, "setDisplayMode:animationFactory:completion:"))
      vc.setDisplayMode_animationFactory_completion_(4, null, null);
    return view;
  });
  if (native) {
    content = native;
    openBid = bid; openScene = scene;
    panel.insertSubview_belowSubview_(content, bar);
    panel.bringSubviewToFront_(grip);
    const name = safe("display name", () =>
      cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid).displayName());
    title.setText_(String(name || bid));
    if (!frame) frame = defaultFrame();
    layout();
    win.setHidden_(false);
    if (keepAlive) keepAlive();
    keepAlive = every(3, () => { if (openScene) setForeground(openScene, true); });
    log("FlankPane: window open (native view) for", bid);
    return;
  }
  const Container = cls("_UISceneLayerHostContainerView");
  if (!Container) { log("FlankPane: _UISceneLayerHostContainerView missing on this iOS"); return; }
  let container = null;
  // iOS 26/27 initializer first, older one as fallback (checking first avoids a raised exception,
  // which would end SpringBoard when this script is not resident).
  if (safe("responds initWithScene:debugDescription:", () => Container.instancesRespondToSelector_("initWithScene:debugDescription:")))
    container = Container.alloc().initWithScene_debugDescription_(scene, "FlankPane");
  else if (safe("responds initWithScene:", () => Container.instancesRespondToSelector_("initWithScene:")))
    container = Container.alloc().initWithScene_(scene);
  if (!container) { log("FlankPane: could not create scene container"); return; }

  content = container;
  openBid = bid; openScene = scene;
  hostLayers();
  panel.insertSubview_belowSubview_(content, bar);
  panel.bringSubviewToFront_(grip);

  const name = safe("display name", () =>
    cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid).displayName());
  title.setText_(String(name || bid));
  if (!frame) frame = defaultFrame();
  layout();
  win.setHidden_(false);
  if (keepAlive) keepAlive();
  keepAlive = every(3, () => { if (openScene) { setForeground(openScene, true); hostLayers(); } });
  after(1.5, () => { if (openScene) safe("relaunch", () =>
    app().launchApplicationWithIdentifier_suspended_(bid, true)); });
  log("FlankPane: window open for", bid);
}

// ---- keep our scene foreground while the pane is open ----
hook("FBScene", "updateSettings:withTransitionContext:completion:", (self, orig, settings, ctx, completion) => {
  capture(self);
  if (openScene && same(self, openScene) && settings) {
    const m = safe("force foreground", () => { const c = settings.mutableCopy(); c.setForeground_(true); return c; });
    if (m) { orig(m, ctx, completion); return; }
  }
  orig(settings, ctx, completion);
});

// ---- long-press an icon -> 用浮窗打开 ----
hook("SBIconView", "applicationShortcutItems", (self, orig) => {
  const items = toArray(orig());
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
  const target = bid || safe("shortcut bundle", () => item.bundleIdentifierToLaunch());
  if (target) after(0.35, () => openPane(String(target)));   // let the menu close first
  return true;
}
// iOS 17+ (seen on 27): the menu is dispatched by this provider class.
hook("SBHIconViewApplicationShortcutsContextMenuProvider",
     "shouldActivateApplicationShortcutItem:atIndex:forIconView:",
     (self, orig, item, index, iconView) => handleShortcut(item, null) ? false : orig(item, index, iconView));
hook("+SBHIconViewApplicationShortcutsContextMenuProvider",
     "activateShortcut:withBundleIdentifier:forIconView:",
     (self, orig, item, bid, iconView) => { if (!handleShortcut(item, bid)) orig(item, bid, iconView); });

// ---- settings: open/close from the tweak's own page ----
let lastOpenPref = !!pref("open");
onPrefs(() => {
  const want = !!pref("open");
  if (want === lastOpenPref) { if (win && !win.isHidden()) { frame = defaultFrame(); layout(); } return; }
  lastOpenPref = want;
  if (want) openPane(String(pref("bundleId") || "").trim());
  else closePane();
});
onSwitch(on => { enabled = !!on;
  if (!enabled) { closePane(); hideTray(); if (cornerWin) cornerWin.setHidden_(true); }
  else if (pref("ball") !== false) safe("show corner", showCorner);
  log("FlankPane:", enabled ? "on" : "off"); });
after(1, () => { if (enabled && pref("ball") !== false) safe("show corner", showCorner); });

log("FlankPane 0.2.7 loaded on", device.model, "iOS", device.system,
    Panel ? "(resident: drag/resize on)" : "(not resident: drag/resize off)");
