/**
 * History page controller (/history)
 */

(() => {
  "use strict";

  const {
    $,
    initPage,
    getAccessToken,
    showMessage,
    DB_UNREACHABLE_MSG,
  } = window.SZCommon;

  let historyEventsCache = [];

  function escapeCsvCell(value) {
    return `"${String(value ?? "").replace(/"/g, '""')}"`;
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = String(text ?? "");
    return div.innerHTML;
  }

  function renderHistoryTable() {
    const tbody = $("history-tbody");
    if (!tbody) return;
    const filter = $("history-filter")?.value || "all";

    const filtered = historyEventsCache.filter((row) => {
      if (filter === "all") return true;
      const person = (row.person_type || "").toLowerCase();
      const isKnown = person.includes("known") || person.includes("owner");
      return filter === "known" ? isKnown : !isKnown;
    });

    if (!filtered.length) {
      const emptyText =
        historyEventsCache.length === 0
          ? "No saved events yet."
          : "No events match this filter.";
      tbody.innerHTML = `<tr><td colspan="5">${emptyText}</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((row) => {
        const dateStr = row.created_at
          ? new Date(row.created_at).toLocaleString()
          : "-";
        const videoTime =
          row.video_time_s != null ? `${Number(row.video_time_s).toFixed(1)}s` : "-";
        return `<tr>
          <td>${escapeHtml(dateStr)}</td>
          <td>${escapeHtml(row.event_time || "-")}</td>
          <td>${escapeHtml(row.person_type || "-")}</td>
          <td>${escapeHtml(row.source || "-")}</td>
          <td>${escapeHtml(videoTime)}</td>
        </tr>`;
      })
      .join("");
  }

  initPage("history").then(async (ctx) => {
    if (ctx.redirected) return;

    const guestNotice = $("history-guest-notice");
    const authContent = $("history-auth-content");
    if (guestNotice) guestNotice.hidden = ctx.loggedIn;
    if (authContent) authContent.hidden = !ctx.loggedIn;

    if (!ctx.loggedIn) return;

    const msgEl = $("history-message");
    const token = getAccessToken();
    if (!token || !ctx.dbReachable) {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
      return;
    }

    showMessage(msgEl, "Loading history...", false);
    try {
      const resp = await fetch("/api/events", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 503 || resp.status === 502) {
        showMessage(msgEl, DB_UNREACHABLE_MSG, true);
        return;
      }
      if (!resp.ok) {
        showMessage(msgEl, data.error || "Could not load history.", true);
        return;
      }
      showMessage(msgEl, "");
      historyEventsCache = Array.isArray(data.events) ? data.events : [];
      renderHistoryTable();
    } catch {
      showMessage(msgEl, DB_UNREACHABLE_MSG, true);
    }

    $("history-filter")?.addEventListener("change", renderHistoryTable);

    $("btn-download-history-csv")?.addEventListener("click", () => {
      const headers = ["created_at", "event_time", "person_type", "source", "video_time_s"];
      const lines = [headers.join(",")];
      historyEventsCache.forEach((row) => {
        lines.push(headers.map((h) => escapeCsvCell(row[h])).join(","));
      });
      const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "safetyzone_history.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  });
})();
