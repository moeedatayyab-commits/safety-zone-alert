/**
 * Forgot password page controller (/forgot)
 */

(() => {
  "use strict";

  const {
    $,
    initPage,
    showMessage,
    setButtonLoading,
    formatAuthError,
    getSupabaseClient,
    DB_UNREACHABLE_MSG,
  } = window.SZCommon;

  initPage("forgot").then((ctx) => {
    if (ctx.redirected) return;

    const msgEl = $("forgot-message");
    if (!ctx.dbReachable) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
    }

    const form = $("form-forgot");
    const submitBtn = $("btn-forgot-submit");
    if (!form) return;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const supabase = getSupabaseClient();
      if (!supabase) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }

      const email = ($("forgot-email")?.value || "").trim().toLowerCase();
      if (!email) {
        showMessage(msgEl, "Enter your email address.", true);
        return;
      }

      setButtonLoading(submitBtn, true, "Sending...");
      showMessage(msgEl, "");
      try {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/reset`,
        });
        if (error) {
          showMessage(msgEl, formatAuthError(error), true);
        } else {
          showMessage(msgEl, "Reset link sent. Check your email inbox.", false);
        }
      } catch (err) {
        showMessage(msgEl, formatAuthError(err), true);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    });
  });
})();
