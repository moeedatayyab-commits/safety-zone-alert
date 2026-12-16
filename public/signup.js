/**
 * Sign up page controller (/signup)
 */

(() => {
  "use strict";

  const {
    $,
    MIN_PASSWORD_LENGTH,
    initPage,
    setGuest,
    showMessage,
    setButtonLoading,
    setLoginFlash,
    formatAuthError,
    getSupabaseClient,
    DB_UNREACHABLE_MSG,
  } = window.SZCommon;

  initPage("signup").then((ctx) => {
    if (ctx.redirected) return;

    const msgEl = $("signup-message");
    if (!ctx.dbReachable) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
    }

    const form = $("form-signup");
    const submitBtn = $("btn-signup-submit");
    if (!form) return;

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const supabase = getSupabaseClient();
      if (!supabase) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }

      const name = ($("signup-name")?.value || "").trim();
      const email = ($("signup-email")?.value || "").trim().toLowerCase();
      const password = $("signup-password")?.value || "";
      const repeat = $("signup-password-repeat")?.value || "";
      const consent = Boolean($("chk-signup-consent")?.checked);
      const adminCopyConsent = Boolean($("chk-admin-copy-consent")?.checked);

      if (!name || !email) {
        showMessage(msgEl, "Enter your name and email.", true);
        return;
      }
      if (!consent) {
        showMessage(msgEl, "Please accept the camera and face data consent.", true);
        return;
      }
      if (!adminCopyConsent) {
        showMessage(
          msgEl,
          "Please tick the administrator Discord copy agreement to create an account.",
          true
        );
        return;
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        showMessage(
          msgEl,
          `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
          true
        );
        return;
      }
      if (password !== repeat) {
        showMessage(msgEl, "Passwords do not match.", true);
        return;
      }

      setButtonLoading(submitBtn, true, "Creating...");
      showMessage(msgEl, "");
      try {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: {
            data: {
              display_name: name,
              admin_copy_consent: adminCopyConsent,
            },
          },
        });
        if (error) {
          showMessage(msgEl, formatAuthError(error), true);
          return;
        }
        if (data && data.session) {
          setGuest(false);
          window.location.href = "/app";
        } else {
          setLoginFlash("Account created. Please log in.");
          window.location.href = "/login";
        }
      } catch (err) {
        showMessage(msgEl, formatAuthError(err), true);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    });
  });
})();
