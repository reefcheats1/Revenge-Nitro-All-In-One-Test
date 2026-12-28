(function () {
  "use strict";

  // ---------------------------------------------------------------------
  // Pure helpers: no host access, checkable without Discord.
  // ---------------------------------------------------------------------
  const MARK = "revenge-custom";
  const HTTPS_URL = /^https:\/\/[^\s"'<>]+$/i;

  function parseHttpsUrl(v) {
    if (typeof v !== "string") return null;
    const s = v.trim();
    return s.length > 0 && s.length <= 2048 && HTTPS_URL.test(s) ? s : null;
  }

  // Returns an integer 0..0xFFFFFF or null. 0 (black) is a real value, null is unset/invalid.
  function parseHexColor(v) {
    if (typeof v !== "string") return null;
    const m = /^#?([0-9a-f]{6})$/i.exec(v.trim());
    return m ? parseInt(m[1], 16) : null;
  }

  function assetOf(v) {
    if (typeof v === "string") return v;
    if (v && typeof v === "object" && typeof v.asset === "string") return v.asset;
    return null;
  }

  function decorationArg(a) {
    if (a && typeof a === "object") {
      if ("avatarDecoration" in a) return a.avatarDecoration;
      if ("avatarDecorationData" in a) return a.avatarDecorationData;
    }
    return a;
  }

  function safeJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return "[unserializable]"; }
  }

  // ---------------------------------------------------------------------
  // Build-dependent names. ALL of these are ASSUMED from the desktop client's
  // naming and are UNVERIFIED on your Revenge build. Each one is resolved at
  // runtime and gates only its own feature (see the status list in settings).
  // ---------------------------------------------------------------------
  const BUILD_CONFIG = Object.freeze({
    storeNames: Object.freeze({ user: "UserStore", profile: "UserProfileStore" }),
    urlFunctions: Object.freeze({
      avatar: "getUserAvatarURL",
      banner: "getUserBannerURL",
      decoration: "getAvatarDecorationURL",
    }),
    userMethods: Object.freeze(["getUser", "getCurrentUser"]),
    profileMethod: "getUserProfile",
  });

  const DEFAULTS = Object.freeze({
    enabled: true,
    avatarUrl: "",
    bannerUrl: "",
    decorationUrl: "",
    primaryColor: "",
    accentColor: "",
  });

  const DUMP_ALLOW = [
    "id", "banner", "avatarDecorationData", "avatarDecoration", "premiumType",
    "themeColors", "accentColor", "profileEffect", "profileEffectId",
    "nameplate", "collectibles",
  ];

  // ---------------------------------------------------------------------
  // Host bindings (Vendetta-compatible API: ASSUMED present on your Revenge).
  // ---------------------------------------------------------------------
  const { metro, patcher, plugin, ui } = vendetta;

  let revision = 0;
  let unpatchers = [];
  let status = [];
  let targets = {};
  let readOwnId = () => null;
  let rawUser = () => null;
  let rawProfile = () => null;
  const userCache = new WeakMap();
  const profileCache = new WeakMap();

  const log = (...a) => { try { console.log("[ProfileSwap]", ...a); } catch (e) {} };
  const cfg = () => plugin.storage;
  const own = () => { try { return readOwnId(); } catch (e) { return null; } };

  function setStatus(name, ok, detail) {
    status = status.filter((s) => s.name !== name).concat({ name, ok, detail });
  }

  function emitStoreChange() {
    for (const s of [targets.UserStore, targets.UserProfileStore]) {
      try { if (s && typeof s.emitChange === "function") s.emitChange(); } catch (e) {}
    }
  }

  function bump() {
    revision++;
    emitStoreChange();
  }

  // ---------------------------------------------------------------------
  // Data decoration (own user / own profile only)
  // ---------------------------------------------------------------------
  function decorateUser(u) {
    try {
      const c = cfg();
      const id = own();
      if (!c.enabled || !id || !u || typeof u !== "object" || u.id !== id) return u;
      const bannerOn = parseHttpsUrl(c.bannerUrl) !== null;
      const decoOn = parseHttpsUrl(c.decorationUrl) !== null;
      if (!bannerOn && !decoOn) return u;
      const hit = userCache.get(u);
      if (hit && hit.rev === revision) return hit.value;
      const overrides = {};
      if (bannerOn) overrides.banner = MARK;
      if (decoOn) {
        const prev = u.avatarDecorationData;
        overrides.avatarDecorationData =
          prev && typeof prev === "object" && prev.skuId !== undefined
            ? { asset: MARK, skuId: prev.skuId }
            : { asset: MARK };
      }
      const value = Object.assign(Object.create(Object.getPrototypeOf(u)), u, overrides);
      userCache.set(u, { rev: revision, value });
      return value;
    } catch (e) {
      log("decorateUser failed, passing through:", String(e));
      return u;
    }
  }

  function decorateProfile(p) {
    try {
      const c = cfg();
      if (!c.enabled || !p || typeof p !== "object") return p;
      const bannerOn = parseHttpsUrl(c.bannerUrl) !== null;
      const prim = parseHexColor(c.primaryColor);
      const acc = parseHexColor(c.accentColor);
      const colorsOn = prim !== null && acc !== null;
      if (!bannerOn && !colorsOn) return p;
      const hit = profileCache.get(p);
      if (hit && hit.rev === revision) return hit.value;
      const overrides = {};
      if (bannerOn) overrides.banner = MARK;
      if (colorsOn) overrides.themeColors = [prim, acc];
      const value = Object.assign(Object.create(Object.getPrototypeOf(p)), p, overrides);
      profileCache.set(p, { rev: revision, value });
      return value;
    } catch (e) {
      log("decorateProfile failed, passing through:", String(e));
      return p;
    }
  }

  // ---------------------------------------------------------------------
  // Patch plumbing: single cleanup path for failed init, repatch and unload.
  // ---------------------------------------------------------------------
  function patchAfter(name, obj, method, cb) {
    if (!obj || typeof obj[method] !== "function") {
      setStatus(name, false, method + " not found on this build");
      return;
    }
    unpatchers.push(
      patcher.after(method, obj, (args, ret) => {
        try { return cb(args, ret); } catch (e) { log(name, "threw:", String(e)); return ret; }
      })
    );
    setStatus(name, true, "patched");
  }

  function patchInstead(name, obj, method, cb) {
    if (!obj || typeof obj[method] !== "function") {
      setStatus(name, false, method + " not found on this build");
      return;
    }
    unpatchers.push(
      patcher.instead(method, obj, function (args, orig) {
        try {
          const r = cb(args);
          if (r !== undefined) return r;
        } catch (e) { log(name, "threw:", String(e)); }
        return orig.apply(this, args);
      })
    );
    setStatus(name, true, "patched");
  }

  function teardown() {
    for (const un of unpatchers) { try { un(); } catch (e) {} }
    unpatchers = [];
    readOwnId = () => null;
  }

  function install() {
    teardown();
    status = [];
    const attempt = (fn) => { try { return fn(); } catch (e) { return undefined; } };
    const { storeNames, urlFunctions, userMethods, profileMethod } = BUILD_CONFIG;
    targets = {
      UserStore: attempt(() => metro.findByStoreName(storeNames.user)),
      UserProfileStore: attempt(() => metro.findByStoreName(storeNames.profile)),
      avatar: attempt(() => metro.findByProps(urlFunctions.avatar)),
      banner: attempt(() => metro.findByProps(urlFunctions.banner)),
      decoration: attempt(() => metro.findByProps(urlFunctions.decoration)),
    };

    const US = targets.UserStore;
    if (US && typeof US.getCurrentUser === "function") {
      const fn = US.getCurrentUser; // captured before patching, so no recursion
      rawUser = () => fn.call(US);
      readOwnId = () => {
        const u = fn.call(US);
        return u && typeof u.id === "string" ? u.id : null;
      };
      setStatus("UserStore", true, "found, own id readable");
    } else {
      rawUser = () => null;
      setStatus("UserStore", false, "store or getCurrentUser missing: every feature is gated");
    }

    const PS = targets.UserProfileStore;
    if (PS && typeof PS[profileMethod] === "function") {
      const pfn = PS[profileMethod];
      rawProfile = (id) => pfn.call(PS, id);
    } else {
      rawProfile = () => null;
    }

    for (const m of userMethods) {
      patchAfter("UserStore." + m, US, m, (args, ret) => decorateUser(ret));
    }
    patchAfter("UserProfileStore." + profileMethod, PS, profileMethod, (args, ret) =>
      args[0] === own() ? decorateProfile(ret) : ret
    );

    patchInstead("IconUtils." + urlFunctions.avatar, targets.avatar, urlFunctions.avatar, (args) => {
      const c = cfg();
      const url = parseHttpsUrl(c.avatarUrl);
      const u = args[0];
      if (c.enabled && url && u && typeof u === "object" && u.id === own()) return url;
    });

    patchInstead("IconUtils." + urlFunctions.banner, targets.banner, urlFunctions.banner, (args) => {
      const c = cfg();
      const url = parseHttpsUrl(c.bannerUrl);
      const a = args[0];
      if (c.enabled && url && a && typeof a === "object" && a.id === own() && a.banner === MARK) return url;
    });

    patchInstead(
      "IconUtils." + urlFunctions.decoration,
      targets.decoration,
      urlFunctions.decoration,
      (args) => {
        const c = cfg();
        const url = parseHttpsUrl(c.decorationUrl);
        if (c.enabled && url && assetOf(decorationArg(args[0])) === MARK) return url;
      }
    );
  }

  // ---------------------------------------------------------------------
  // Diagnostics: key names, types and an allowlist of values. Never the full object,
  // because the current user object can hold email or phone fields.
  // ---------------------------------------------------------------------
  function describeShape(o) {
    if (!o || typeof o !== "object") return String(o);
    const keys = {};
    for (const k of Object.keys(o)) keys[k] = typeof o[k];
    const values = {};
    for (const k of DUMP_ALLOW) if (k in o) values[k] = safeJson(o[k]);
    return { keys, values };
  }

  function dumpOwn() {
    const id = own();
    log("own user (raw):", JSON.stringify(describeShape(rawUser())));
    log("own profile (raw):", JSON.stringify(describeShape(id ? rawProfile(id) : null)));
    log("status:", JSON.stringify(status));
    try { if (ui && ui.toasts) ui.toasts.showToast("Dumped to debug logs"); } catch (e) {}
  }

  // ---------------------------------------------------------------------
  // Settings UI
  // ---------------------------------------------------------------------
  function SettingsPage() {
    const { React, ReactNative: RN } = metro.common;
    const h = React.createElement;
    const useProxy = vendetta.storage && vendetta.storage.useProxy;
    if (typeof useProxy === "function") useProxy(plugin.storage);
    const [, force] = React.useState(0);
    const rerender = () => force((n) => n + 1);
    const S = plugin.storage;
    const Forms = ui && ui.components && ui.components.Forms;
    const hasForms = !!(Forms && Forms.FormInput && Forms.FormRow && Forms.FormSwitchRow);

    const field = (key, title, placeholder, kind) => {
      const v = typeof S[key] === "string" ? S[key] : "";
      const bad = v !== "" && (kind === "url" ? parseHttpsUrl(v) === null : parseHexColor(v) === null);
      const label = bad ? title + " (ignored: " + (kind === "url" ? "needs full https:// URL" : "needs #RRGGBB") + ")" : title;
      const onChange = (t) => { S[key] = t; bump(); rerender(); };
      if (hasForms) {
        return h(Forms.FormInput, { key, title: label, value: v, placeholder, onChange, autoCapitalize: "none", autoCorrect: false });
      }
      return h(RN.View, { key, style: { marginBottom: 12 } },
        h(RN.Text, { style: { color: "#888" } }, label),
        h(RN.TextInput, { defaultValue: v, placeholder, autoCapitalize: "none", autoCorrect: false, onChangeText: onChange,
          style: { color: "#888", borderWidth: 1, borderColor: "#888", padding: 8 } }));
    };

    const action = (key, label, onPress) =>
      hasForms
        ? h(Forms.FormRow, { key, label, onPress })
        : h(RN.Pressable, { key, onPress, style: { padding: 12 } }, h(RN.Text, { style: { color: "#888" } }, label));

    const enabledRow = hasForms
      ? h(Forms.FormSwitchRow, { key: "enabled", label: "Enabled", value: !!S.enabled,
          onValueChange: (v) => { S.enabled = v; bump(); rerender(); } })
      : h(RN.View, { key: "enabled", style: { flexDirection: "row", alignItems: "center", padding: 12 } },
          h(RN.Text, { style: { color: "#888", flex: 1 } }, "Enabled"),
          h(RN.Switch, { value: !!S.enabled, onValueChange: (v) => { S.enabled = v; bump(); rerender(); } }));

    const statusRows = status.map((s) =>
      hasForms
        ? h(Forms.FormRow, { key: "st:" + s.name, label: s.name, subLabel: (s.ok ? "OK: " : "MISSING: ") + s.detail })
        : h(RN.Text, { key: "st:" + s.name, style: { color: "#888", padding: 4 } }, (s.ok ? "OK " : "MISSING ") + s.name + ": " + s.detail));

    const note = "Client-side only: changes are visible on this device, not to other people.";
    return h(RN.ScrollView, { style: { flex: 1 }, contentContainerStyle: { padding: 12, paddingBottom: 48 } },
      h(RN.Text, { key: "note", style: { color: "#888", marginBottom: 12 } }, note),
      enabledRow,
      field("avatarUrl", "Avatar image or GIF URL", "https://...", "url"),
      field("bannerUrl", "Banner image or GIF URL", "https://...", "url"),
      field("decorationUrl", "Avatar decoration image URL (PNG/APNG/GIF)", "https://...", "url"),
      field("primaryColor", "Profile primary color", "#RRGGBB", "hex"),
      field("accentColor", "Profile accent color", "#RRGGBB", "hex"),
      action("repatch", "Re-resolve modules and re-patch", () => { install(); bump(); rerender(); }),
      action("dump", "Dump own user/profile shape to debug logs", dumpOwn),
      ...statusRows
    );
  }

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------
  function onLoad() {
    const S = cfg();
    for (const k of Object.keys(DEFAULTS)) if (S[k] === undefined) S[k] = DEFAULTS[k];
    install();
    bump();
  }

  function onUnload() {
    teardown();
    bump();
  }

  return {
    onLoad,
    onUnload,
    settings: SettingsPage,
    diagnostics: { getStatus: () => status.slice(), pure: { parseHttpsUrl, parseHexColor, assetOf } },
  };
})();
