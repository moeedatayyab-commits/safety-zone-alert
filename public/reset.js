/**
 * Password reset page controller (/reset)
 */

(() => {
  "use strict";

  const {
    $,
    MIN_PASSWORD_LENGTH,
    initPage,
    showMessage,
    setButtonLoading,
    setLoginFlash,
    formatAuthError,
    getSupabaseClient,
    DB_UNREACHABLE_MSG,
  } = window.SZCommon;

  function hasUrlError() {
    const search = (window.location.search || "").toLowerCase();
    const hash = (window.location.hash || "").toLowerCase();
    return (
      search.includes("error=") ||
      hash.includes("error=") ||
      search.includes("error_code=") ||
      hash.includes("error_code=")
    );
  }

  initPage("reset").then(async (ctx) => {
    if (ctx.redirected) return;

    const msgEl = $("reset-message");
    const form = $("form-reset");
    const submitBtn = $("btn-reset-submit");
    const requestLink = $("reset-request-new");
    const supabase = getSupabaseClient();

    if (!supabase || !ctx.dbReachable) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      if (submitBtn) submitBtn.disabled = true;
      return;
    }

    let activeSession = ctx.session;

    if (hasUrlError()) {
      showMessage(
        msgEl,
        "This password reset link is invalid or has expired. Request a new one.",
        true
      );
      if (submitBtn) submitBtn.disabled = true;
      if (requestLink) requestLink.hidden = false;
      return;
    }

    // Listen in case Supabase finishes exchanging a recovery code asynchronously
    supabase.auth.onAuthStateChange((event, session) => {
      if ((event === "PASSWORD_RECOVERY" || event === "SIGNED_IN") && session) {
        activeSession = session;
        if (submitBtn) submitBtn.disabled = false;
        if (requestLink) requestLink.hidden = true;
        showMessage(msgEl, "");
      }
    });

    if (!activeSession) {
      // Allow a brief wait for async URL token exchange
      await new Promise((r) => setTimeout(r, 400));
      const { data } = await supabase.auth.getSession().catch(() => ({ data: null }));
      activeSession = data && data.session ? data.session : null;
    }

    if (!activeSession) {
      showMessage(
        msgEl,
        "This password reset link is invalid or has expired. Request a new one.",
        true
      );
      if (submitBtn) submitBtn.disabled = true;
      if (requestLink) requestLink.hidden = false;
    }

    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!activeSession) {
        showMessage(
          msgEl,
          "This password reset link is invalid or has expired. Request a new one.",
          true
        );
        if (requestLink) requestLink.hidden = false;
        return;
      }

      const newPassword = $("reset-password")?.value || "";
      const repeatPassword = $("reset-password-repeat")?.value || "";

      if (newPassword.length < MIN_PASSWORD_LENGTH) {
        showMessage(
          msgEl,
          `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
          true
        );
        return;
      }
      if (newPassword !== repeatPassword) {
        showMessage(msgEl, "Passwords do not match.", true);
        return;
      }

      setButtonLoading(submitBtn, true, "Updating...");
      showMessage(msgEl, "");
      try {
        const { error } = await supabase.auth.updateUser({ password: newPassword });
        if (error) {
          showMessage(msgEl, formatAuthError(error), true);
          return;
        }
        try {
          await supabase.auth.signOut();
        } catch {
          // Continue to login even if signOut request fails
        }
        setLoginFlash("Password changed. Please log in.");
        window.location.href = "/login";
      } catch (err) {
        showMessage(msgEl, formatAuthError(err), true);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    });
  });
})();
