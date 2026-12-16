/**
 * Safety Zone Alert System - Shared Page Helpers
 *
 * Provides Supabase client initialization (session persisted in localStorage),
 * auth/guest session checks, clean-URL page protection, header and mobile bottom
 * navigation, navigation guard, loading button states, and plain error mapping.
 */

(() => {
  "use strict";

  const GUEST_SESSION_KEY = "guest";
  const OWNER_STORAGE_KEY = "safetyzone_owner_face_v1";
  const TOUR_REPLAY_KEY = "safetyzone_replay_tour";
  const LOGIN_FLASH_KEY = "safetyzone_login_flash";
  const MIN_PASSWORD_LENGTH = 8;
  const CONFIG_TIMEOUT_MS = 6000;
  const DB_UNREACHABLE_MSG = "The database is not reachable. Please try again later.";

  let supabaseClient = null;
  let currentSession = null;
  let currentProfile = null;
  let dbReachable = true;
  let initPromise = null;
  let beforeNavigateGuard = null;

  function $(id) {
    return document.getElementById(id);
  }

  function isGuest() {
    try {
      return sessionStorage.getItem(GUEST_SESSION_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setGuest(enabled) {
    try {
      if (enabled) {
        sessionStorage.setItem(GUEST_SESSION_KEY, "1");
      } else {
        sessionStorage.removeItem(GUEST_SESSION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  function isLoggedIn() {
    return Boolean(currentSession && currentSession.user);
  }

  function hasAccessToApp() {
    return isLoggedIn() || isGuest();
  }

  function getAccessToken() {
    return currentSession && currentSession.access_token
      ? currentSession.access_token
      : null;
  }

  function setLoginFlash(msg) {
    try {
      if (msg) sessionStorage.setItem(LOGIN_FLASH_KEY, msg);
      else sessionStorage.removeItem(LOGIN_FLASH_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  function consumeLoginFlash() {
    try {
      const msg = sessionStorage.getItem(LOGIN_FLASH_KEY) || "";
      sessionStorage.removeItem(LOGIN_FLASH_KEY);
      return msg;
    } catch {
      return "";
    }
  }

  function showMessage(el, text, isError = false) {
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
    el.classList.toggle("hint-error", Boolean(text && isError));
  }

  function setButtonLoading(btn, isLoading, loadingText) {
    if (!btn) return;
    if (isLoading) {
      if (!btn.dataset.idleText) {
        btn.dataset.idleText = btn.textContent;
      }
      btn.disabled = true;
      if (loadingText) btn.textContent = loadingText;
    } else {
      btn.disabled = false;
      if (btn.dataset.idleText) {
        btn.textContent = btn.dataset.idleText;
      }
    }
  }

  function isNetworkOrDbError(errorOrMessage) {
    const msg = String(
      (errorOrMessage && errorOrMessage.message) || errorOrMessage || ""
    ).toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("networkerror") ||
      msg.includes("load failed") ||
      msg.includes("network") ||
      msg.includes("timed out") ||
      msg.includes("timeout") ||
      msg.includes("could not reach") ||
      msg.includes("database is not") ||
      msg.includes("pgrst") ||
      msg.includes("503")
    );
  }

  function formatAuthError(error) {
    if (!error) return "Authentication failed. Try again.";
    const status = Number(error.status || error.statusCode || 0);
    const msg = String(error.message || "").toLowerCase();

    if (msg.includes("invalid login credentials")) {
      return "Wrong email or password.";
    }
    if (msg.includes("email not confirmed")) {
      return "Please confirm your email first.";
    }
    if (
      msg.includes("email rate limit exceeded") ||
      msg.includes("rate limit") ||
      msg.includes("over_email_send_rate_limit") ||
      status === 429
    ) {
      return "Too many emails were sent. Please wait about an hour and try again.";
    }
    if (status === 503 || status === 502 || status === 504) {
      return DB_UNREACHABLE_MSG;
    }
    if (
      msg.includes("failed to fetch") ||
      msg.includes("networkerror") ||
      msg.includes("load failed") ||
      msg.includes("network") ||
      msg.includes("aborterror")
    ) {
      return "Cannot reach the server. Try again.";
    }
    return error.message || "Authentication failed. Try again.";
  }

  async function initSupabase() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
      try {
        const resp = await fetch("/api/config", { signal: controller.signal });
        if (!resp.ok) {
          dbReachable = false;
          return null;
        }
        const cfg = await resp.json();
        if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !window.supabase) {
          dbReachable = false;
          return null;
        }

        // Supabase JS v2 keeps the session in localStorage by default
        supabaseClient = window.supabase.createClient(
          cfg.supabaseUrl,
          cfg.supabaseAnonKey,
          {
            auth: {
              persistSession: true,
              autoRefreshToken: true,
              detectSessionInUrl: true,
            },
          }
        );

        const { data, error } = await supabaseClient.auth.getSession();
        if (error) {
          if (isNetworkOrDbError(error)) {
            dbReachable = false;
          }
          currentSession = null;
        } else {
          currentSession = data ? data.session : null;
        }

        if (currentSession && currentSession.user) {
          setGuest(false);
        }

        supabaseClient.auth.onAuthStateChange((_event, session) => {
          currentSession = session || null;
          if (currentSession && currentSession.user) {
            setGuest(false);
          } else {
            currentProfile = null;
          }
        });

        return supabaseClient;
      } catch (err) {
        console.warn("Supabase initialization warning:", err);
        dbReachable = false;
        return null;
      } finally {
        clearTimeout(timer);
      }
    })();
    return initPromise;
  }

  async function loadProfile() {
    if (!supabaseClient || !currentSession || !currentSession.user) {
      return null;
    }
    try {
      const { data, error } = await supabaseClient
        .from("profiles")
        .select("user_id, display_name, tour_done, admin_copy_consent")
        .eq("user_id", currentSession.user.id)
        .maybeSingle();

      if (error) {
        if (isNetworkOrDbError(error)) dbReachable = false;
        return null;
      }

      if (data) {
        currentProfile = data;
        return currentProfile;
      }

      const meta = currentSession.user.user_metadata || {};
      const defaultName =
        meta.display_name ||
        (currentSession.user.email ? currentSession.user.email.split("@")[0] : "User");
      const adminConsent = Boolean(meta.admin_copy_consent);

      const { error: upsertErr } = await supabaseClient.from("profiles").upsert({
        user_id: currentSession.user.id,
        display_name: defaultName,
        tour_done: false,
        admin_copy_consent: adminConsent,
      });

      if (upsertErr && isNetworkOrDbError(upsertErr)) {
        dbReachable = false;
      }

      currentProfile = {
        user_id: currentSession.user.id,
        display_name: defaultName,
        tour_done: false,
        admin_copy_consent: adminConsent,
      };
      return currentProfile;
    } catch (err) {
      console.warn("Profile load warning:", err);
      dbReachable = false;
      return null;
    }
  }

  function setBeforeNavigateGuard(fn) {
    beforeNavigateGuard = typeof fn === "function" ? fn : null;
  }

  async function navigateWithGuard(targetUrl) {
    if (beforeNavigateGuard) {
      const allowed = await beforeNavigateGuard(targetUrl);
      if (!allowed) return;
    }
    window.location.href = targetUrl;
  }

  function renderHeaderAndNav(activePage) {
    const header = document.querySelector(".page-header");
    if (!header) return;

    const appPages = ["app", "history", "settings", "help"];
    const inAppArea = appPages.includes(activePage);
    const loggedIn = isLoggedIn();
    const guest = isGuest();

    const brandHref = hasAccessToApp() ? "/app" : "/";
    const displayName = loggedIn
      ? (currentProfile && currentProfile.display_name) ||
        (currentSession && currentSession.user && currentSession.user.email) ||
        "Account"
      : guest
      ? "Guest"
      : "";

    const navItems = [
      { id: "app", href: "/app", label: "Dashboard" },
      { id: "history", href: "/history", label: "History" },
      { id: "settings", href: "/settings", label: "Settings" },
      { id: "help", href: "/help", label: "Help" },
    ];

    const showAppNav = inAppArea && (loggedIn || guest);

    const desktopLinksHtml = showAppNav
      ? `<div class="desktop-nav-links">
          ${navItems
            .map((item) => {
              const active = item.id === activePage;
              return `<a href="${item.href}" class="nav-link${
                active ? " is-active-nav" : ""
              }"${active ? ' aria-current="page"' : ""}>${item.label}</a>`;
            })
            .join("")}
        </div>`
      : "";

    const userMenuHtml = showAppNav
      ? `<span class="user-menu" id="user-menu">
          <span class="user-name" id="header-user-name"></span>
          <button type="button" class="nav-btn btn-header-logout" id="btn-logout">${
            loggedIn ? "Logout" : "Log in"
          }</button>
        </span>`
      : activePage === "help"
      ? `<span class="user-menu">
          <a href="/" class="nav-link">Welcome</a>
          <a href="/login" class="nav-link">Log in</a>
        </span>`
      : "";

    header.innerHTML = `
      <div class="header-inner">
        <a href="${brandHref}" class="brand-title" id="brand-link">Safety Zone Alert System</a>
        ${
          showAppNav || activePage === "help"
            ? `<nav class="header-nav" id="header-nav" aria-label="Main navigation">
                ${desktopLinksHtml}
                ${userMenuHtml}
              </nav>`
            : ""
        }
      </div>
    `;

    const userNameEl = $("header-user-name");
    if (userNameEl) userNameEl.textContent = displayName;

    // Mobile bottom navigation bar (4 items, >=44px tap targets)
    let mobileNav = $("mobile-bottom-nav");
    if (showAppNav) {
      if (!mobileNav) {
        mobileNav = document.createElement("nav");
        mobileNav.id = "mobile-bottom-nav";
        mobileNav.className = "mobile-bottom-nav";
        mobileNav.setAttribute("aria-label", "Mobile navigation");
        document.body.appendChild(mobileNav);
      }
      mobileNav.hidden = false;
      mobileNav.innerHTML = navItems
        .map((item) => {
          const active = item.id === activePage;
          return `<a href="${item.href}" class="bottom-nav-link${
            active ? " is-active-nav" : ""
          }"${active ? ' aria-current="page"' : ""}>${item.label}</a>`;
        })
        .join("");
    } else if (mobileNav) {
      mobileNav.hidden = true;
    }

    // Intercept nav link clicks so active camera/detection on /app can prompt & stop cleanly
    header.querySelectorAll("a[href]").forEach((link) => {
      link.addEventListener("click", (e) => {
        if (!beforeNavigateGuard) return;
        e.preventDefault();
        navigateWithGuard(link.getAttribute("href"));
      });
    });

    if (mobileNav) {
      mobileNav.querySelectorAll("a[href]").forEach((link) => {
        link.addEventListener("click", (e) => {
          if (!beforeNavigateGuard) return;
          e.preventDefault();
          navigateWithGuard(link.getAttribute("href"));
        });
      });
    }

    const logoutBtn = $("btn-logout");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        if (beforeNavigateGuard) {
          const allowed = await beforeNavigateGuard(loggedIn ? "/" : "/login");
          if (!allowed) return;
        }
        if (loggedIn && supabaseClient) {
          setButtonLoading(logoutBtn, true, "Logging out...");
          try {
            await supabaseClient.auth.signOut();
          } catch {
            // Proceed with local clear even if offline
          }
          currentSession = null;
          currentProfile = null;
          setGuest(false);
          window.location.href = "/";
        } else {
          setGuest(false);
          window.location.href = "/login";
        }
      });
    }
  }

  /**
   * Protect pages and redirect according to session/guest state:
   * - "app", "history", "settings": require login or guest flag; else redirect to /
   * - "login": logged-in users redirect to /app
   */
  async function initPage(pageName) {
    await initSupabase();

    if (isLoggedIn()) {
      await loadProfile();
    }

    if (pageName === "login" && isLoggedIn()) {
      window.location.replace("/app");
      return { redirected: true };
    }

    if (["app", "history", "settings"].includes(pageName) && !hasAccessToApp()) {
      window.location.replace("/");
      return { redirected: true };
    }

    renderHeaderAndNav(pageName);

    return {
      redirected: false,
      supabase: supabaseClient,
      session: currentSession,
      profile: currentProfile,
      loggedIn: isLoggedIn(),
      guest: isGuest(),
      dbReachable,
    };
  }

  function showDbReachabilityWarning(el) {
    if (!el) return;
    showMessage(el, DB_UNREACHABLE_MSG, true);
  }

  window.SZCommon = {
    GUEST_SESSION_KEY,
    OWNER_STORAGE_KEY,
    TOUR_REPLAY_KEY,
    MIN_PASSWORD_LENGTH,
    DB_UNREACHABLE_MSG,
    $,
    initSupabase,
    initPage,
    loadProfile,
    isGuest,
    setGuest,
    isLoggedIn,
    hasAccessToApp,
    getAccessToken,
    getSupabaseClient: () => supabaseClient,
    getSession: () => currentSession,
    getProfile: () => currentProfile,
    isDbReachable: () => dbReachable,
    setDbReachable: (val) => {
      dbReachable = Boolean(val);
    },
    isNetworkOrDbError,
    showDbReachabilityWarning,
    formatAuthError,
    showMessage,
    setButtonLoading,
    setLoginFlash,
    consumeLoginFlash,
    renderHeaderAndNav,
    setBeforeNavigateGuard,
    navigateWithGuard,
  };
})();
