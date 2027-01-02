// FlankPane for jinsb (source tweak, v0.3.1) — floating app window on iOS 27, no jailbreak.
// A JavaScript reimplementation of Perez's FlankPane 432 (iOS 16 RootHide), following the
// native behaviour and defaults in FPPreferencesDefaults.h / FPSidebarPolicy.h:
//   * right-edge trigger strip (TriggerLength 76 x TriggerThickness 12) swipes out a sidebar
//     (SidebarOpacity 0.4, up to SidebarVisibleCount 8 rows) of pinned or recent apps;
//   * 9:16 portrait pane; the scene frame is resized to the pane ratio so the app relayouts
//     instead of being stretched; window geometry is remembered per bundle
//     (RememberWindowGeometry); minimize parks the pane and the sidebar restores it;
//   * corner radius / shadow from the native defaults (CornerRadius, ShadowRadius 14.2).
//
// Resident first (the official ClipLog stay.js pattern): when this script lives in
// SpringBoard ("Stay without jinsb" on), newClass builds our own panel class and every
// button/gesture targets its methods; the keyboard follows MilkyWay's MWKeyboard.m
// (native scene view controller + external/foreground handle lists + event deferring).
// When it is NOT resident (jinsb runs it and pumps every call), exceptions cannot be
// caught and gesture callbacks crash SpringBoard, so it degrades to a safe subset:
// long-press icon / settings to open and close, no trigger strip, no drag/resize.
// No fake handler objects, no global touch hooks, no valueForKey: probing while pumping.
//
// Not done in JS (see delivery notes): notification banner pull-down (FPNotificationFloat
// is 1600 lines of banner-response surgery; a wrong guess on iOS 27 breaks notifications,
// so banners stay native), camera handoff (mediaserverd), Crane containers, true
// multi-window (single pane + minimize-switch instead), keyboard helper in other apps.

const TYPE = "com.yanchu.flankpane.openwindow";
const BAR = 36;                       // title bar height
let enabled = true;
let win = null, panel = null, bar = null, title = null, content = null, grip = null;
let triggerWin = null, sidebarWin = null, sidebarBids = [], sidebarToken = 0;
let openBid = null, openScene = null, sceneVC = null, keepAlive = null, opening = false;
let minimizedBid = null;
let frame = null;                     // [x, y, w, h] of the pane, interface coordinates
let drag = null;
let kbHandle = null, kbManager = null, kbPath = null, hostedHosts = [];

function safe(what, fn) { try { return fn(); } catch (e) { log("FlankPane", what + ":", String(e)); return null; } }
function quiet(fn) { try { return fn(); } catch (e) { return null; } }
const app = () => cls("UIApplication").sharedApplication();
const color = name => cls("UIColor")[name]();
function has(obj, sel) { return !!quiet(() => obj && obj.respondsToSelector_(sel)); }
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
function windowScene() {
  const s = safe("windowSceneManager", () => app().windowSceneManager().activeDisplayWindowScene());
  if (s) return s;
  const all = toArray(safe("connectedScenes", () => app().connectedScenes()))
    .filter(x => safe("isWindowScene", () => x.isKindOfClass_(cls("UIWindowScene"))));
  return all.find(x => safe("activationState", () => x.activationState()) === 0) || all[0] || null;
}
function screenSize() {
  const s = windowScene();
  const b = s ? safe("screen bounds", () => s.screen().bounds()) : null;
  if (b && b[2] > 0) return [b[2], b[3]];
  return [Number(device.width) || 390, Number(device.height) || 844];
}

// ---- resident panel class: every control targets these methods (ClipLog pattern) ----
const Panel = (typeof newClass === "function") ? safe("newClass", () => newClass("FlankPanePanel", "UIView", {
  "fp_close:": ["v24@0:8@16", () => safe("close", closePane)],
  "fp_minimize:": ["v24@0:8@16", () => safe("minimize", minimizePane)],
  "fp_pan:": ["v24@0:8@16", (self, orig, g) => safe("pan", () => onPan(g, "move"))],
  "fp_resize:": ["v24@0:8@16", (self, orig, g) => safe("resize", () => onPan(g, "resize"))],
  "fp_trigger:": ["v24@0:8@16", () => safe("trigger", toggleSidebar)],
  "fp_sidebarPick:": ["v24@0:8@16", (self, orig, sender) => safe("sidebar pick", () => {
    const bid = sidebarBids[Number(sender.tag())];
    hideSidebar();
    if (bid) openPane(bid);
  })],
})) : null;
const RESIDENT = !!Panel;
let handler = null;                   // one Panel instance owns all targets, pane or not
function target() {
  if (!RESIDENT) return null;
  if (!handler) handler = Panel.alloc().initWithFrame_([0, 0, 1, 1]);
  return handler;
}

// ---- finding the app's FBScene ----
// Capture scenes as SpringBoard creates/updates them; guarded method lookups next;
// ivar dictionaries (MWSceneHelper strategies 1-3) only while resident, where a KVC
// exception is catchable instead of ending SpringBoard / hanging the pump.
const captured = [];
let diagDone = false;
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
    if (RESIDENT) for (const key of ["_scenesByID", "_scenes",
        "_persistentMapSceneIdentityToSceneHandle", "_transientMapSceneIdentityToSceneHandle"]) {
      const hit = searchCollection(quiet(() => mgr.valueForKey_(key)), bid, diag, key);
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
function findHandle(scene, bid) {
  let handle = captured.find(x => {
    const sc = sceneOf(x);
    return sc && same(sc, scene) && has(x, "newSceneViewController");
  }) || null;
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
  return handle;
}

// Scene settings: foreground + frame resized to the pane ratio (app relayouts, no
// stretch). Only write when something differs — rewriting every second churned
// SpringBoard into a respring in earlier versions.
function setForeground(scene, fg) {
  if (!scene) return;
  safe("setForeground", () => {
    const current = scene.settings();
    const [sw, sh] = screenSize();
    const sceneH = (fg && frame) ? Math.round(sw * (frame[3] - BAR) / frame[2]) : sh;
    const curFg = has(current, "isForeground") ? !!current.isForeground() : null;
    const curFrame = has(current, "frame") ? quiet(() => current.frame()) : null;
    const frameOk = !curFrame || (Math.round(curFrame[2]) === sw && Math.round(curFrame[3]) === sceneH);
    if (curFg === !!fg && frameOk) return;
    const settings = current.mutableCopy();
    settings.setForeground_(!!fg);
    if (fg && has(settings, "setDeactivationReasons:")) settings.setDeactivationReasons_(0);
    if (has(settings, "setFrame:")) settings.setFrame_([0, 0, sw, sceneH]);
    scene.updateSettings_withTransitionContext_(settings, null);
  });
}

// ---- keyboard (MWKeyboard.m): native scene view + foreground handle lists ----
// Resident only: it reads/writes SBSceneManager ivars, which is exactly what hung
// the pump for 30 s in v0.1.1.
function keyboardManager(scene) {
  const places = [];
  const ws = windowScene();
  if (ws && has(ws, "sceneManager")) places.push(quiet(() => ws.sceneManager()));
  if (has(scene, "delegate")) places.push(quiet(() => scene.delegate()));
  const coord = cls("SBSceneManagerCoordinator");
  if (coord && has(coord, "mainDisplaySceneManager")) places.push(quiet(() => coord.mainDisplaySceneManager()));
  for (const mgr of managers()) places.push(mgr);
  return places.find(m => m && has(m, "existingSceneHandleForScene:")) || null;
}
function keyboardAttach(scene, bid) {
  if (!RESIDENT) { log("FlankPane: keyboard attach skipped (not resident)"); return; }
  safe("keyboard attach", () => {
    keyboardDetach();
    const mgr = keyboardManager(scene);
    const handle = mgr && quiet(() => mgr.existingSceneHandleForScene_(scene));
    if (!handle) { log("FlankPane: keyboard: no scene handle for", bid); return; }
    for (const name of ["_externalApplicationSceneHandles", "_externalForegroundApplicationSceneHandles"]) {
      const set = quiet(() => mgr.valueForKey_(name));
      if (set && has(set, "addObject:")) set.addObject_(handle);
      else log("FlankPane: keyboard: no", name);
    }
    if (has(mgr, "_addReportedForegroundExternalApplicationSceneHandle:"))
      mgr._addReportedForegroundExternalApplicationSceneHandle_(handle);
    kbHandle = handle; kbManager = mgr;
    // Event deferring: key events go to the app, not SpringBoard's window.
    const ext = cls("_UISceneEventDeferringExtension"), host = cls("_UISceneEventDeferringHostComponent");
    if (ext && host && has(scene, "conformsToExtension:") && has(scene, "componentForExtension:ofClass:")) {
      if (!scene.conformsToExtension_(ext) && has(scene, "addExtension:")) scene.addExtension_(ext);
      const component = quiet(() => scene.componentForExtension_ofClass_(ext, host));
      if (component) {
        if (!kbPath) { kbPath = cls("UIViewController").alloc().init(); kbPath.setView_(win); }
        quiet(() => component.setValue_forKey_(kbPath, "_firstResponderTrackingSelectionPath"));
        if (has(component, "sceneDidActivate:")) quiet(() => component.sceneDidActivate_(scene));
      }
    } else log("FlankPane: keyboard: no event deferring on this iOS");
    log("FlankPane: keyboard handle reported foreground for", bid);
  });
}
function keyboardDetach() {
  if (!kbHandle || !kbManager) { kbHandle = null; kbManager = null; return; }
  safe("keyboard detach", () => {
    for (const name of ["_externalApplicationSceneHandles", "_externalForegroundApplicationSceneHandles"]) {
      const set = quiet(() => kbManager.valueForKey_(name));
      if (set && has(set, "removeObject:")) set.removeObject_(kbHandle);
    }
    if (has(kbManager, "_removeReportedForegroundExternalApplicationSceneHandle:"))
      kbManager._removeReportedForegroundExternalApplicationSceneHandle_(kbHandle);
  });
  kbHandle = null; kbManager = null;
}
if (RESIDENT) {
  // A touch on a SpringBoard window gives it the keyboard; ours must not take it.
  hook("SBKeyboardFocusCoordinator", "shouldAllowInteractionTrackingKeyboardFocusUpdateForWindow:",
    (self, orig, w) => (win && same(w, win)) ? false : orig(w));
  hook("SpringBoard", "_systemShellAllowsInteractionTrackingKeyboardFocusUpdateForWindow:",
    (self, orig, w) => (win && same(w, win)) ? false : orig(w));
}

// ---- geometry memory (RememberWindowGeometry, per bundle) ----
function storedFrame(bid) {
  if (pref("remember") === false) return null;
  const all = safe("geometry read", () => JSON.parse(String(pref("geometry") || "{}")));
  const f = all && all[bid];
  if (!Array.isArray(f) || f.length !== 4 || f.some(n => !isFinite(n))) return null;
  const [sw, sh] = screenSize();
  const w = Math.min(Math.max(f[2], 200), sw), h = Math.min(Math.max(f[3], 240), sh);
  return [Math.min(Math.max(f[0], -w + 60), sw - 60), Math.min(Math.max(f[1], 0), sh - BAR), w, h];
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
  const [sw, sh] = screenSize();
  const pct = Math.min(98, Math.max(40, Number(pref("width")) || 92)) / 100;
  const w = Math.round(sw * pct);
  const ratios = { "16:9": 9 / 16, "9:16": 16 / 9, "4:3": 3 / 4, "3:4": 4 / 3, "1:1": 1 };
  const ratio = ratios[String(pref("aspect") || "9:16")];
  const h = Math.round(w * (ratio || sh / sw)) + BAR;
  return [Math.round((sw - w) / 2), Math.round(sh * 0.16), w, Math.min(h, Math.round(sh * 0.86))];
}

// ---- the pane ----
function layout() {
  if (!win || !frame) return;
  const [x, y, w, h] = frame, [sw] = screenSize();
  win.setFrame_([x, y, w, h]);
  panel.setFrame_([0, 0, w, h]);
  bar.setFrame_([0, 0, w, BAR]);
  title.setFrame_([12, 0, Math.max(40, w - 96), BAR]);
  grip.setFrame_([w - 34, h - 34, 34, 34]);
  if (content) {
    const cw = w, ch = h - BAR, sceneH = Math.round(sw * ch / cw), k = cw / sw;
    content.setTransform_([1, 0, 0, 1, 0, 0]);
    content.setBounds_([0, 0, sw, sceneH]);
    content.setCenter_([cw / 2, BAR + ch / 2]);
    content.setTransform_([k, 0, 0, k, 0, 0]);   // uniform: scene frame already matches ratio
  }
}
function barButton(titleText, x) {
  const b = cls("UIButton").buttonWithType_(1);
  b.setFrame_([x, 3, 30, 30]);
  b.setAutoresizingMask_(1);
  b.setTitle_forState_(titleText, 0);
  b.setTitleColor_forState_(color("labelColor"), 0);
  bar.addSubview_(b);
  return b;
}
function buildPane() {
  const scene = windowScene();
  if (!scene) { log("FlankPane: no window scene"); return false; }
  const radius = Math.min(60, Math.max(0, Number(pref("cornerRadius")) || 32));
  win = cls("UIWindow").alloc().initWithWindowScene_(scene);
  win.setWindowLevel_(950);
  win.setBackgroundColor_(color("clearColor"));
  win.layer().setShadowRadius_(14.2);              // ShadowRadius native default
  win.layer().setShadowOpacity_(0.35);
  win.layer().setShadowOffset_([0, 6]);
  panel = RESIDENT ? Panel.alloc().initWithFrame_([0, 0, 300, 400])
                   : cls("UIView").alloc().initWithFrame_([0, 0, 300, 400]);
  panel.setBackgroundColor_(color("systemBackgroundColor"));
  panel.setClipsToBounds_(true);
  panel.layer().setCornerRadius_(radius);
  win.addSubview_(panel);

  bar = cls("UIView").alloc().initWithFrame_([0, 0, 300, BAR]);
  bar.setBackgroundColor_(color("secondarySystemBackgroundColor"));
  panel.addSubview_(bar);
  title = cls("UILabel").alloc().initWithFrame_([12, 0, 200, BAR]);
  title.setFont_(cls("UIFont").boldSystemFontOfSize_(14));
  title.setTextColor_(color("labelColor"));
  bar.addSubview_(title);

  grip = cls("UIView").alloc().initWithFrame_([266, 366, 34, 34]);
  grip.setBackgroundColor_(color("tertiarySystemFillColor"));
  grip.layer().setCornerRadius_(10);
  panel.addSubview_(grip);

  if (RESIDENT) {
    barButton("—", 300 - 84).addTarget_action_forControlEvents_(target(), "fp_minimize:", 64);
    barButton("✕", 300 - 42).addTarget_action_forControlEvents_(target(), "fp_close:", 64);
    bar.addGestureRecognizer_(cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(target(), "fp_pan:"));
    grip.addGestureRecognizer_(cls("UIPanGestureRecognizer").alloc().initWithTarget_action_(target(), "fp_resize:"));
  } else {
    grip.setHidden_(true);   // degraded: no wired controls at all, nothing to crash on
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
  if (state === 3 || state === 4) { drag = null; saveFrame(); if (openScene) setForeground(openScene, true); }
}

// Layer-host fallback when no native scene view: only ever remove hosts we added.
function hostLayers() {
  if (!content || !openScene || sceneVC) return;
  safe("host layers", () => {
    const layers = toArray(openScene.layerManager().layers());
    if (layers.length && layers.length === hostedHosts.length) return;
    log("FlankPane: scene layers:", layers.length, "hosted:", hostedHosts.length);
    for (const sub of hostedHosts) safe("remove host", () => sub.removeFromSuperview());
    hostedHosts = [];
    const [sw, sh] = screenSize();
    const sceneH = frame ? Math.round(sw * (frame[3] - BAR) / frame[2]) : sh;
    for (const layer of layers) {
      if (!has(content, "_createHostViewForLayer:")) break;
      const host = content._createHostViewForLayer_(layer);
      if (!host) continue;
      log("FlankPane: layer host", String(quiet(() => host.class()) || "?"));
      host.setFrame_([0, 0, sw, sceneH]);
      content.addSubview_(host);
      hostedHosts.push(host);
    }
  });
}

// ---- sidebar + right-edge trigger (native FlankPane entry) ----
function sidebarApps() {
  const count = Math.min(8, Math.max(1, Number(pref("sidebarCount")) || 6));
  const pinned = String(pref("apps") || "").split(",").map(x => x.trim()).filter(Boolean);
  const recents = String(pref("recents") || "").split(",").map(x => x.trim()).filter(Boolean);
  const running = [];
  safe("running apps", () => {
    const ctrl = cls("SBApplicationController").sharedInstance();
    for (const sel of ["allRunningApplications", "runningApplications"]) {
      if (!has(ctrl, sel)) continue;
      for (const app of toArray(ctrl[sel]())) {
        const bid = has(app, "bundleIdentifier") && quiet(() => app.bundleIdentifier());
        if (bid && String(bid).indexOf("com.apple.springboard") < 0) running.push(String(bid));
      }
      if (running.length) break;
    }
  });
  const list = [...new Set([...pinned, ...recents, ...running])].slice(0, count);
  if (minimizedBid && !list.includes(minimizedBid)) list.unshift(minimizedBid);
  return list.slice(0, 8);
}
function hideSidebar() { sidebarToken++; if (sidebarWin) sidebarWin.setHidden_(true); }
function toggleSidebar() {
  if (sidebarWin && !sidebarWin.isHidden()) hideSidebar(); else showSidebar();
}
function showSidebar() {
  if (!RESIDENT) return;
  if (sidebarWin && !sidebarWin.isHidden()) return;
  const bids = sidebarApps();
  if (!bids.length) { log("FlankPane: sidebar empty; open an app by long-press first"); return; }
  const scene = windowScene(); if (!scene) return;
  const [sw, sh] = screenSize(), rowH = 56, w = 168, h = bids.length * rowH + 12;
  const opacity = Math.min(1, Math.max(0.1, Number(pref("sidebarOpacity")) || 0.4));
  if (!sidebarWin) {
    sidebarWin = cls("UIWindow").alloc().initWithWindowScene_(scene);
    sidebarWin.setWindowLevel_(952);
    sidebarWin.setBackgroundColor_(color("clearColor"));
  }
  for (const sub of toArray(sidebarWin.subviews())) sub.removeFromSuperview();
  sidebarBids = bids;
  const panel = Panel.alloc().initWithFrame_([0, 0, w, h]);
  panel.setBackgroundColor_(color("blackColor").colorWithAlphaComponent_(opacity + 0.35));
  panel.layer().setCornerRadius_(22);
  panel.setClipsToBounds_(true);
  sidebarWin.addSubview_(panel);
  bids.forEach((bid, i) => {
    const btn = cls("UIButton").buttonWithType_(1);
    btn.setFrame_([6, 6 + i * rowH, w - 12, rowH - 6]);
    btn.setTag_(i);
    const name = safe("sidebar name", () =>
      cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid).displayName());
    btn.setTitle_forState_((bid === minimizedBid ? "● " : "") + String(name || bid), 0);
    btn.setTitleColor_forState_(color("whiteColor"), 0);
    btn.setBackgroundColor_(color("whiteColor").colorWithAlphaComponent_(0.14));
    btn.layer().setCornerRadius_(12);
    btn.addTarget_action_forControlEvents_(target(), "fp_sidebarPick:", 64);
    panel.addSubview_(btn);
  });
  sidebarWin.setFrame_([sw - w - 8, Math.max(60, sh - h - 120), w, h]);
  sidebarWin.setHidden_(false);
  const token = ++sidebarToken;
  after(5, () => { if (token === sidebarToken) hideSidebar(); });
}
function showTrigger() {
  if (!RESIDENT || pref("trigger") === false) return;
  const scene = windowScene(); if (!scene) return;
  const [sw, sh] = screenSize();
  const thick = Math.min(24, Math.max(6, Number(pref("triggerThickness")) || 12));
  const len = Math.min(160, Math.max(40, Number(pref("triggerLength")) || 76));
  const y = String(pref("triggerPosition") || "右下角") === "右侧中部"
    ? Math.round(sh * 0.5 - len / 2) : sh - len - 110;
  if (!triggerWin) {
    triggerWin = cls("UIWindow").alloc().initWithWindowScene_(scene);
    triggerWin.setWindowLevel_(951);
    triggerWin.setBackgroundColor_(color("clearColor"));
    const strip = Panel.alloc().initWithFrame_([0, 0, thick + 14, len]);
    strip.setBackgroundColor_(color("secondaryLabelColor").colorWithAlphaComponent_(0.35));
    strip.layer().setCornerRadius_(6);
    strip.setClipsToBounds_(true);
    const swipe = cls("UISwipeGestureRecognizer").alloc().initWithTarget_action_(target(), "fp_trigger:");
    swipe.setDirection_(2);                       // swipe left, one call per swipe
    strip.addGestureRecognizer_(swipe);
    const tap = cls("UITapGestureRecognizer").alloc().initWithTarget_action_(target(), "fp_trigger:");
    strip.addGestureRecognizer_(tap);
    triggerWin.addSubview_(strip);
  }
  triggerWin.setFrame_([sw - thick - 14, y, thick + 14, len]);
  triggerWin.setHidden_(false);
  log("FlankPane: right-edge trigger shown (" + len + "x" + thick + ")");
}

// ---- open / minimize / close ----
function minimizePane() {
  if (!openBid || !win || win.isHidden()) return;
  saveFrame();
  minimizedBid = openBid;
  win.setHidden_(true);
  hideSidebar();
  log("FlankPane: minimized", minimizedBid, "(restore from the sidebar)");
}
function restorePane() {
  if (!minimizedBid || minimizedBid !== openBid) return false;
  minimizedBid = null;
  win.setHidden_(false);
  if (openScene) setForeground(openScene, true);
  log("FlankPane: restored", openBid);
  return true;
}
function closePane() {
  saveFrame();
  keyboardDetach();
  if (keepAlive) { keepAlive(); keepAlive = null; }
  if (openScene) setForeground(openScene, false);   // scene frame back to full screen
  if (sceneVC && has(sceneVC, "invalidate")) safe("invalidate scene vc", () => sceneVC.invalidate());
  sceneVC = null;
  openBid = null; openScene = null; minimizedBid = null; opening = false;
  for (const sub of hostedHosts) safe("remove host", () => sub.removeFromSuperview());
  hostedHosts = [];
  if (content) { safe("remove content", () => content.removeFromSuperview()); content = null; }
  if (win) win.setHidden_(true);
  log("FlankPane: closed");
}
function openPane(bid) {
  if (!enabled || !bid || opening) return;
  if (bid === minimizedBid && restorePane()) return;
  if (openBid === bid && win && !win.isHidden()) { closePane(); return; }
  closePane();                                      // minimize-switch: one pane at a time
  opening = true; diagDone = false;
  frame = storedFrame(bid) || defaultFrame();
  safe("save recent", () => {
    const recents = String(pref("recents") || "").split(",").map(x => x.trim()).filter(x => x && x !== bid);
    recents.unshift(bid);
    if (typeof setPref === "function") setPref("recents", recents.slice(0, 8).join(","));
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
  if (!frame) frame = defaultFrame();
  openBid = bid; openScene = scene;
  setForeground(scene, true);

  // Native scene view first (keyboard works with it); layer hosting as fallback.
  const native = safe("native scene view", () => {
    const handle = findHandle(scene, bid);
    log("FlankPane: scene handle", handle ? String(quiet(() => handle.class()) || "yes") : "none");
    if (!handle || !has(handle, "newSceneViewController")) return null;
    const vc = handle.newSceneViewController();
    if (!vc) return null;
    const [sw, sh] = screenSize();
    const sceneH = Math.round(sw * (frame[3] - BAR) / frame[2]);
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
      if (has(v, "setOcclusionState:inSteadyState:")) v.setOcclusionState_inSteadyState_(0, true);
      if (has(v, "_updateReferenceSize:andOrientation:")) v._updateReferenceSize_andOrientation_([sw, sceneH], 1);
      if (has(v, "setDisplayMode:animationFactory:completion:"))
        v.setDisplayMode_animationFactory_completion_(4, null, null);
      if (has(v, "_refresh")) quiet(() => v._refresh());
    }
    if (has(vc, "setDisplayMode:animationFactory:completion:"))
      vc.setDisplayMode_animationFactory_completion_(4, null, null);
    sceneVC = vc;
    return view;
  });
  if (native) {
    content = native;
  } else {
    log("FlankPane: no native scene view, falling back to layer hosting (keyboard may not appear)");
    const Container = cls("_UISceneLayerHostContainerView");
    if (!Container) { log("FlankPane: _UISceneLayerHostContainerView missing on this iOS"); closePane(); return; }
    if (safe("responds initWithScene:debugDescription:", () => Container.instancesRespondToSelector_("initWithScene:debugDescription:")))
      content = Container.alloc().initWithScene_debugDescription_(scene, "FlankPane");
    else if (safe("responds initWithScene:", () => Container.instancesRespondToSelector_("initWithScene:")))
      content = Container.alloc().initWithScene_(scene);
    if (!content) { log("FlankPane: could not create scene container"); closePane(); return; }
    hostLayers();
  }
  panel.insertSubview_belowSubview_(content, bar);
  panel.bringSubviewToFront_(grip);
  const name = safe("display name", () =>
    cls("SBApplicationController").sharedInstance().applicationWithBundleIdentifier_(bid).displayName());
  title.setText_(String(name || bid));
  layout();
  win.setHidden_(false);
  keyboardAttach(scene, bid);
  if (keepAlive) keepAlive();
  keepAlive = every(3, () => {
    if (!openScene || minimizedBid) return;
    setForeground(openScene, true);
    hostLayers();
  });
  after(1.5, () => { if (openScene && !minimizedBid) safe("relaunch", () =>
    app().launchApplicationWithIdentifier_suspended_(bid, true)); });
  log("FlankPane: window open for", bid, sceneVC ? "(native view)" : "(layer host)");
}

// Keep our scene foreground while the pane is open (low-frequency hook).
hook("FBScene", "updateSettings:withTransitionContext:completion:", (self, orig, settings, ctx, completion) => {
  capture(self);
  if (openScene && !minimizedBid && same(self, openScene) && settings &&
      has(settings, "isForeground") && !settings.isForeground()) {
    const m = safe("force foreground", () => { const c = settings.mutableCopy(); c.setForeground_(true); return c; });
    if (m) { orig(m, ctx, completion); return; }
  }
  orig(settings, ctx, completion);
});

// ---- long-press an icon -> 用浮窗打开 (works in both modes) ----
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
  const targetBid = bid || safe("shortcut bundle", () => item.bundleIdentifierToLaunch());
  if (targetBid) after(0.35, () => openPane(String(targetBid)));
  return true;
}
hook("SBHIconViewApplicationShortcutsContextMenuProvider",
     "shouldActivateApplicationShortcutItem:atIndex:forIconView:",
     (self, orig, item, index, iconView) => handleShortcut(item, null) ? false : orig(item, index, iconView));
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
    if (win && !win.isHidden() && openBid) { frame = defaultFrame(); layout(); saveFrame(); }
  }
  safe("trigger pref", () => {
    if (pref("trigger") === false) { if (triggerWin) triggerWin.setHidden_(true); hideSidebar(); }
    else if (enabled) showTrigger();
  });
});
onSwitch(on => {
  enabled = !!on;
  if (!enabled) {
    closePane(); hideSidebar();
    if (triggerWin) triggerWin.setHidden_(true);
  } else safe("show trigger", showTrigger);
  log("FlankPane:", enabled ? "on" : "off");
});
after(1, () => { if (enabled) safe("show trigger", showTrigger); });

log("FlankPane 0.3.1 loaded on", device.model, "iOS", device.system,
    RESIDENT ? "(resident: trigger strip, sidebar, drag/resize/minimize, keyboard attach on)"
             : "(NOT resident: degraded to long-press/settings open-close only; " +
               "turn on Stay without jinsb in the Log tab gear and re-inject)");
