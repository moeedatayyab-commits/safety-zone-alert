/**
 * Settings page controller (/settings)
 */

(() => {
  "use strict";

  const {
    $,
    OWNER_STORAGE_KEY,
    DB_UNREACHABLE_MSG,
    initPage,
    getAccessToken,
    getSupabaseClient,
    showMessage,
    setButtonLoading,
    renderHeaderAndNav,
    isNetworkOrDbError,
  } = window.SZCommon;

  const MAX_NOTIFY_BYTES = 950 * 1024; // Keep snapshots well under 1 MB

  function updateConsentUI(profile) {
    const statusEl = $("admin-consent-status");
    const btnWithdraw = $("btn-withdraw-admin-consent");
    const btnGrant = $("btn-grant-admin-consent");
    const enabled = Boolean(profile && profile.admin_copy_consent);
    if (statusEl) {
      statusEl.textContent = enabled
        ? "Status: Enabled (alert snapshots are also sent to the administrator's Discord channel)."
        : "Status: Withdrawn (administrator copy is stopped).";
    }
    if (btnWithdraw) btnWithdraw.hidden = !enabled;
    if (btnGrant) btnGrant.hidden = enabled;
  }

  async function buildTestAlertBlob() {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 240;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff6dd";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#ffb703";
    ctx.lineWidth = 4;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);
    ctx.fillStyle = "#2b2118";
    ctx.font = "bold 20px system-ui, Segoe UI, Arial, sans-serif";
    ctx.fillText("Safety Zone Alert System", 28, 70);
    ctx.font = "16px system-ui, Segoe UI, Arial, sans-serif";
    ctx.fillStyle = "#6e6254";
    ctx.fillText("Test alert sent from Settings", 28, 110);
    ctx.fillText(new Date().toLocaleString(), 28, 145);

    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.8)
    );
    if (!blob || blob.size > MAX_NOTIFY_BYTES) {
      return await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.6)
      );
    }
    return blob;
  }

  initPage("settings").then(async (ctx) => {
    if (ctx.redirected) return;

    const guestNotice = $("settings-guest-notice");
    const authContent = $("settings-auth-content");
    if (guestNotice) guestNotice.hidden = ctx.loggedIn;
    if (authContent) authContent.hidden = !ctx.loggedIn;

    if (!ctx.loggedIn) return;

    const msgEl = $("settings-message");
    const supabase = getSupabaseClient();
    const token = getAccessToken();
    let profile = ctx.profile;

    if ($("settings-display-name") && profile) {
      $("settings-display-name").value = profile.display_name || "";
    }
    updateConsentUI(profile);

    if (!ctx.dbReachable || !token) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
    } else {
      try {
        const resp = await fetch("/api/settings/webhook", {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await resp.json().catch(() => ({}));
        const hint = $("webhook-saved-hint");
        if (resp.status === 503 || resp.status === 502) {
          showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        } else if (hint && resp.ok) {
          hint.textContent = data.has_webhook
            ? `Saved webhook ending in ...${data.webhook_last6}`
            : "No webhook saved.";
        }
      } catch {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      }
    }

    const btnSaveName = $("btn-save-name");
    btnSaveName?.addEventListener("click", async () => {
      if (!supabase || !ctx.session) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }
      const name = ($("settings-display-name")?.value || "").trim();
      setButtonLoading(btnSaveName, true, "Saving...");
      showMessage(msgEl, "");
      try {
        const { error } = await supabase
          .from("profiles")
          .upsert({ user_id: ctx.session.user.id, display_name: name });
        if (error) {
          showMessage(
            msgEl,
            isNetworkOrDbError(error) ? DB_UNREACHABLE_MSG : "Could not save display name.",
            true
          );
          return;
        }
        if (profile) profile.display_name = name;
        renderHeaderAndNav("settings");
        showMessage(msgEl, "Display name saved.", false);
      } catch {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      } finally {
        setButtonLoading(btnSaveName, false);
      }
    });

    const btnSaveWebhook = $("btn-save-webhook");
    btnSaveWebhook?.addEventListener("click", async () => {
      const currentToken = getAccessToken();
      if (!currentToken) return;
      const webhookUrl = ($("settings-webhook-url")?.value || "").trim();
      setButtonLoading(btnSaveWebhook, true, "Saving...");
      showMessage(msgEl, "");
      try {
        const resp = await fetch("/api/settings/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${currentToken}`,
          },
          body: JSON.stringify({ webhook_url: webhookUrl }),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 503 || resp.status === 502) {
          showMessage(msgEl, DB_UNREACHABLE_MSG, true);
          return;
        }
        if (!resp.ok) {
          showMessage(msgEl, data.error || "Could not save webhook.", true);
          return;
        }
        if ($("settings-webhook-url")) $("settings-webhook-url").value = "";
        if ($("webhook-saved-hint")) {
          $("webhook-saved-hint").textContent = `Saved webhook ending in ...${data.webhook_last6}`;
        }
        showMessage(msgEl, "Discord webhook saved.", false);
      } catch {
        showMessage(msgEl, "Cannot reach the server. Try again.", true);
      } finally {
        setButtonLoading(btnSaveWebhook, false);
      }
    });

    const btnRemoveWebhook = $("btn-remove-webhook");
    btnRemoveWebhook?.addEventListener("click", async () => {
      const currentToken = getAccessToken();
      if (!currentToken) return;
      setButtonLoading(btnRemoveWebhook, true, "Removing...");
      showMessage(msgEl, "");
      try {
        const resp = await fetch("/api/settings/webhook", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${currentToken}` },
        });
        if (resp.status === 503 || resp.status === 502) {
          showMessage(msgEl, DB_UNREACHABLE_MSG, true);
          return;
        }
        if (!resp.ok) {
          showMessage(msgEl, "Could not remove webhook.", true);
          return;
        }
        if ($("webhook-saved-hint")) $("webhook-saved-hint").textContent = "No webhook saved.";
        showMessage(msgEl, "Webhook removed.", false);
      } catch {
        showMessage(msgEl, "Cannot reach the server. Try again.", true);
      } finally {
        setButtonLoading(btnRemoveWebhook, false);
      }
    });

    const btnTestAlert = $("btn-settings-test-alert");
    btnTestAlert?.addEventListener("click", async () => {
      const currentToken = getAccessToken();
      if (!currentToken) return;
      setButtonLoading(btnTestAlert, true, "Sending...");
      showMessage(msgEl, "");
      try {
        const blob = await buildTestAlertBlob();
        if (!blob) {
          showMessage(msgEl, "Could not create test alert image.", true);
          return;
        }
        const formData = new FormData();
        formData.append("snapshot", blob, "test_alert.jpg");
        formData.append(
          "caption",
          `Test alert from Safety Zone Settings at ${new Date().toLocaleTimeString()}`
        );
        const resp = await fetch("/api/notify", {
          method: "POST",
          headers: { Authorization: `Bearer ${currentToken}` },
          body: formData,
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 503) {
          showMessage(msgEl, DB_UNREACHABLE_MSG, true);
          return;
        }
        if (!resp.ok) {
          showMessage(msgEl, data.error || "Test alert failed.", true);
          return;
        }
        showMessage(msgEl, "Test alert sent. Check your Discord channel.", false);
      } catch {
        showMessage(msgEl, "Cannot reach the server. Try again.", true);
      } finally {
        setButtonLoading(btnTestAlert, false);
      }
    });

    async function setAdminCopyConsent(value, triggerBtn) {
      if (!supabase || !ctx.session) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }
      setButtonLoading(triggerBtn, true, "Updating...");
      showMessage(msgEl, "");
      try {
        const { error } = await supabase
          .from("profiles")
          .upsert({ user_id: ctx.session.user.id, admin_copy_consent: value });
        if (error) {
          showMessage(
            msgEl,
            isNetworkOrDbError(error) ? DB_UNREACHABLE_MSG : "Could not update consent setting.",
            true
          );
          return;
        }
        if (profile) profile.admin_copy_consent = value;
        updateConsentUI(profile);
        showMessage(
          msgEl,
          value
            ? "Administrator alert copy consent enabled."
            : "Consent withdrawn. Administrator copies are stopped immediately.",
          false
        );
      } catch {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      } finally {
        setButtonLoading(triggerBtn, false);
      }
    }

    const btnWithdraw = $("btn-withdraw-admin-consent");
    const btnGrant = $("btn-grant-admin-consent");
    btnWithdraw?.addEventListener("click", () => setAdminCopyConsent(false, btnWithdraw));
    btnGrant?.addEventListener("click", () => setAdminCopyConsent(true, btnGrant));

    $("btn-settings-delete-face")?.addEventListener("click", () => {
      try {
        localStorage.removeItem(OWNER_STORAGE_KEY);
      } catch {
        // Ignore
      }
      showMessage(msgEl, "Face data deleted from this browser.", false);
    });

    const btnDeleteAccount = $("btn-delete-account-data");
    btnDeleteAccount?.addEventListener("click", async () => {
      if (!supabase || !ctx.session) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }
      if (!window.confirm("Delete your saved events and profile data? This cannot be undone.")) {
        return;
      }
      setButtonLoading(btnDeleteAccount, true, "Deleting...");
      showMessage(msgEl, "");
      try {
        const { error: evErr } = await supabase
          .from("events")
          .delete()
          .eq("user_id", ctx.session.user.id);
        const { error: profErr } = await supabase
          .from("profiles")
          .delete()
          .eq("user_id", ctx.session.user.id);
        if (evErr || profErr) {
          showMessage(msgEl, DB_UNREACHABLE_MSG, true);
          return;
        }
        localStorage.removeItem(OWNER_STORAGE_KEY);
        showMessage(msgEl, "Your account data has been deleted.", false);
      } catch {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      } finally {
        setButtonLoading(btnDeleteAccount, false);
      }
    });
  });
})();
