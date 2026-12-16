/**
 * Help page controller (/help)
 */

(() => {
  "use strict";

  const {
    $,
    TOUR_REPLAY_KEY,
    initPage,
    hasAccessToApp,
    setGuest,
  } = window.SZCommon;

  initPage("help").then((ctx) => {
    if (ctx.redirected) return;

    const btnReplay = $("btn-replay-tour");
    if (btnReplay) {
      btnReplay.addEventListener("click", () => {
        if (!hasAccessToApp()) {
          setGuest(true);
        }
        try {
          sessionStorage.setItem(TOUR_REPLAY_KEY, "1");
        } catch {
          // Ignore storage errors
        }
        window.location.href = "/app";
      });
    }
  });
})();
