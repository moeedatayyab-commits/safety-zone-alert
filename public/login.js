/**
 * Login page controller (/login)
 */

(() => {
  "use strict";

  const {
    $,
    initPage,
    setGuest,
    showMessage,
    setButtonLoading,
    formatAuthError,
    consumeLoginFlash,
    getSupabaseClient,
    DB_UNREACHABLE_MSG,
  } = window.SZCommon;

  initPage("login").then((ctx) => {
    if (ctx.redirected) return;

    const msgEl = $("login-message");
    const flash = consumeLoginFlash();
    if (flash) {
      showMessage(msgEl, flash, false);
    } else if (!ctx.dbReachable) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
    }

    const form = $("form-login");
    const submitBtn = $("btn-login-submit");
    if (!form) return;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const supabase = getSupabaseClient();
      if (!supabase) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }

      const email = ($("login-email")?.value || "").trim().toLowerCase();
      const password = $("login-password")?.value || "";
      if (!email || !password) {
        showMessage(msgEl, "Enter your email and password.", true);
        return;
      }

      setButtonLoading(submitBtn, true, "Logging in...");
      showMessage(msgEl, "");
      try {
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error) {
          showMessage(msgEl, formatAuthError(error), true);
          return;
        }
        if (data && data.session) {
          setGuest(false);
          window.location.href = "/app";
        } else {
          showMessage(msgEl, "Wrong email or password.", true);
        }
      } catch (err) {
        showMessage(msgEl, formatAuthError(err), true);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    });
  });
})();
